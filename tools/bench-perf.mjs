// Reproducible Wave 16 performance micro-benchmark (zero external deps, zero local paths).
// Run: node tools/bench-perf.mjs
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSessionContextReader, extractTurnConstraints, redactSecrets, trimMessages } from '../src/host/context-builder.js'
import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { countGraphemes } from '../src/shared/output-validation.js'
import { classifyDisplayDecision, isAskingHighImpactApproval } from '../src/host/semantic-filter.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { buildInstantCandidates } from '../src/host/instant-candidates.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createResultsLog } from '../src/host/results-log.js'

const BASELINE_BUNDLE_BYTES = 655_888

function median(samples) {
  const s = [...samples].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

function bench(name, fn, { warmup = 20, rounds = 11, iters = 1 } = {}) {
  for (let w = 0; w < warmup; w += 1) fn()
  const samples = []
  for (let r = 0; r < rounds; r += 1) {
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < iters; i += 1) fn()
    const ms = Number(process.hrtime.bigint() - t0) / 1e6
    samples.push(ms)
  }
  const medMs = median(samples)
  const opsPerSec = medMs > 0 ? Math.round((iters / medMs) * 1000) : Infinity
  console.log(`${name.padEnd(46)} ${medMs.toFixed(3).padStart(9)} ms  (${String(opsPerSec).padStart(9)} ops/s)`)
  return { name, medMs, opsPerSec }
}

async function main() {
  console.log('=== dsh-next-message-predictor Wave 18 Performance Benchmarks ===')
  console.log(`Node ${process.version} · ${process.platform} ${process.arch}`)
  console.log('')

  // Build synthetic 100-turn (200-message) session (~120 KB)
  const messages = []
  for (let t = 0; t < 100; t += 1) {
    messages.push({
      role: 'user',
      text: t === 0
        ? '先不要推送和部署，只评审代码。'
        : `第 ${t} 轮：请检查 src/module_${t % 10}.js 的边界条件，确保逻辑清晰且没有回归风险。`,
    })
    messages.push({
      role: 'assistant',
      text: `已完成第 ${t} 轮分析。`.repeat(12) + ' 检查了相关函数与错误处理，暂无明显问题。',
    })
  }
  const warmLongHistory = messages.map((m) => m.text)
  const secretSample = 'export API_KEY="sk-testsecretkeyvalue123456"\nDB_PASSWORD=myPlainEnvSecret99\ncontact user@example.com'
  const longAssistant = '已完成所有分析与代码检查，相关逻辑已梳理完毕。'.repeat(60) + ' 需要推送到远端吗？'
  const bmpSample = '你好世界，请帮我运行 npm run check 并检查 src/client/overlay.js 边界条件！'
  const segRef = new Intl.Segmenter('zh', { granularity: 'grapheme' })

  bench('extractTurnConstraints (100 turns, warm LRU)', () => extractTurnConstraints(messages), { warmup: 5, rounds: 11, iters: 1 })
  let coldCounter = 0
  bench('extractTurnConstraints (100 turns, cold)', () => {
    coldCounter += 1
    const unique = messages.slice(0, 20).map((m, idx) => ({ role: m.role, text: `${m.text} #${coldCounter}-${idx}` }))
    return extractTurnConstraints(unique)
  }, { warmup: 3, rounds: 7, iters: 1 })

  bench('redactSecrets (200 msgs, warm SHA-256 LRU)', () => {
    for (let i = 0; i < warmLongHistory.length; i += 1) redactSecrets(warmLongHistory[i])
  }, { warmup: 5, rounds: 11, iters: 1 })
  bench('redactSecrets (secret sample, cold-bypass)', () => redactSecrets(secretSample.slice(0, 22)), { warmup: 20, rounds: 11, iters: 100 })
  bench('trimMessages (100 turns, enhanced)', () => trimMessages(messages, {
    maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 2000,
    turnFacts: '工具调用 3 次', conversationLanguage: 'zh', strategy: 'enhanced',
  }), { warmup: 5, rounds: 11, iters: 1 })
  bench('trimMessages (40 turns, tight re-anchor)', () => trimMessages(messages.slice(0, 80), {
    maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 1200,
    turnFacts: '工具调用 2 次', conversationLanguage: 'zh', strategy: 'enhanced',
  }), { warmup: 5, rounds: 11, iters: 1 })

  const graphemeFast = bench('countGraphemes BMP fast-path (10k calls)', () => countGraphemes(bmpSample), { warmup: 2, rounds: 11, iters: 10_000 })
  const graphemeRef = bench('Intl.Segmenter reference (10k calls)', () => {
    let n = 0
    for (const _ of segRef.segment(bmpSample)) n += 1
    return n
  }, { warmup: 2, rounds: 11, iters: 10_000 })
  console.log(`  -> countGraphemes speedup: ${(graphemeRef.medMs / graphemeFast.medMs).toFixed(1)}x`)

  bench('isAskingHighImpactApproval (3k chars)', () => isAskingHighImpactApproval(longAssistant), { warmup: 10, rounds: 11, iters: 100 })
  bench('classifyDisplayDecision (cached bool)', () => classifyDisplayDecision('继续', longAssistant, { assistantAskingHighImpact: false }), { warmup: 10, rounds: 11, iters: 1000 })

  bench('buildInstantCandidates (6 rules + filter)', () => buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', assistantAskingHighImpact: true },
    turnStats: { fileWrites: 2, testRuns: 0, dirtyAfterLastTest: true },
    entities: { cmd: 'npm run check', file: 'src/app.js', error: '' },
    openLoopTarget: '补充单测覆盖',
    finalAssistantText: '准备推送到远端。确认后执行？',
    conversationLanguage: 'zh',
  }), { warmup: 20, rounds: 11, iters: 100 })

  // Live 100-turn contextReader.read() benchmark: cold vs surfaceCache warm hit vs 1-turn delta.
  {
    const session = { id: 'bench-s', seq: 10_000 }
    const makeEv = (t, baseSeq, uText, aText) => [
      { type: 'turn/start', seq: baseSeq, data: { turn: t } },
      { type: 'user/message', seq: baseSeq + 1, data: { turn: t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: uText }] } },
      { type: 'assistant/message', seq: baseSeq + 2, data: { turn: t, message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: aText }] } } },
      { type: 'turn/end', seq: baseSeq + 3, time: Date.now() - 500, data: { turn: t, reason: { kind: 'completed' } } },
    ]
    let events = []
    for (let t = 1; t <= 100; t += 1) {
      events = events.concat(makeEv(t, (t - 1) * 4 + 1, messages[(t - 1) * 2].text, messages[(t - 1) * 2 + 1].text))
    }
    const reader = createSessionContextReader({
      getSession: () => session,
      getSessionQuery: () => ({
        readSurface: async () => ({ events, capturedThroughSeq: events.at(-1).seq, inheritedEventCount: 0 }),
        readSession: async () => ({ events }),
      }),
    })
    for (const ev of events) reader.noteEvent(session, ev)
    const cfg = { ...DEFAULT_CONFIG, redactSecrets: true }
    const anchor100 = { sessionId: 'bench-s', branchEpoch: 'v1', turnId: `t100a${events.at(-2).seq}`, completedEventSeq: events.at(-1).seq, contextRevision: `100:${events.at(-2).seq}` }
    const t0Cold = process.hrtime.bigint()
    await reader.read(anchor100, cfg)
    const coldMs = Number(process.hrtime.bigint() - t0Cold) / 1e6
    const warmSamples = []
    for (let r = 0; r < 11; r += 1) {
      const t0 = process.hrtime.bigint()
      await reader.read(anchor100, cfg)
      warmSamples.push(Number(process.hrtime.bigint() - t0) / 1e6)
    }
    const warmMs = median(warmSamples)
    const turn101 = makeEv(101, 401, '第 101 轮：运行测试验证改动。', '已完成第 101 轮回复。')
    events = events.concat(turn101)
    for (const ev of turn101) reader.noteEvent(session, ev)
    const anchor101 = { sessionId: 'bench-s', branchEpoch: 'v1', turnId: 't101a403', completedEventSeq: 404, contextRevision: '101:403' }
    const t0Delta = process.hrtime.bigint()
    await reader.read(anchor101, cfg)
    const deltaMs = Number(process.hrtime.bigint() - t0Delta) / 1e6
    console.log(`${'contextReader.read 100-turn (cold)'.padEnd(46)} ${coldMs.toFixed(3).padStart(9)} ms`)
    console.log(`${'contextReader.read 100-turn (warm hit)'.padEnd(46)} ${warmMs.toFixed(3).padStart(9)} ms  (${(coldMs / warmMs).toFixed(1)}x vs cold)`)
    console.log(`${'contextReader.read 101-turn (+1 delta)'.padEnd(46)} ${deltaMs.toFixed(3).padStart(9)} ms  (${(coldMs / deltaMs).toFixed(1)}x vs cold)`)
  }

  // Wave 18 benchmarks: 120-turn terse detectConversationLanguage & O(1) handleSessionState
  const terse120 = [{ role: 'user', text: 'Please review the middleware and fix any failing assertion.' }]
  for (let i = 0; i < 120; i += 1) {
    terse120.push({ role: 'assistant', text: `Checked step ${i}. Looks good.` })
    terse120.push({ role: 'user', text: i % 2 === 0 ? 'ok' : 'git status' })
  }
  bench('detectConversationLanguage (120-turn terse)', () => detectConversationLanguage(terse120), { warmup: 10, rounds: 11, iters: 50 })

  {
    const benchAnchor = { sessionId: 'bench-ss', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '4:3' }
    const svc = createPredictorService({
      config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'fixed-test', fakeSuggestion: '继续' },
      adapter: { capabilities: () => ({ connectionFetch: true, sessionStore: true }), sessionManageable: () => true },
      contextReader: {
        verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: Date.now() }),
        read: async () => ({ ok: true, messages: [], fullMessages: [], constraints: { evidenceStatus: 'readable' }, conversationLanguage: 'zh' }),
      },
    })
    const rev = svc.revision
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < 200; i += 1) {
      await svc.handle({ schemaVersion: 1, operation: 'session.state', sessionId: 'bench-ss', anchor: benchAnchor, includeCachedOffer: true, expectedConfigRevision: rev })
    }
    const ssMs = Number(process.hrtime.bigint() - t0) / 1e6 / 200
    console.log(`${'handleSessionState O(1) piggyback (avg/call)'.padEnd(46)} ${ssMs.toFixed(3).padStart(9)} ms  (${String(Math.round(1000 / Math.max(0.001, ssMs))).padStart(9)} ops/s)`)
    svc.dispose()
  }

  // Disk benchmark: coalesced single-fsync reserve() after deferred settle()
  const dir = await mkdtemp(join(tmpdir(), 'nmp-bench-ledger-'))
  try {
    let clock = 1_700_000_000_000
    const ledger = createPersistentLedger({
      homeDir: dir,
      now: () => clock,
      getLimits: () => ({ dailyRequestLimit: 500, dailyTokenBudget: 1_000_000 }),
      getTimeZone: () => 'UTC',
      deferSettlePersist: true,
    })
    const samples = []
    for (let i = 0; i < 10; i += 1) {
      const t0 = process.hrtime.bigint()
      const r = await ledger.reserve({
        dispatchKey: `d${i}`, turnKey: `t${i}`, trigger: 'auto', provider: 'p', model: 'm', configRevision: 1,
        estimate: { inputTokens: 100, maxOutputTokens: 100 },
      })
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      samples.push(ms)
      await ledger.settle({
        dispatchKey: `d${i}`, reservationId: r.reservationId, day: r.day, reservedTokens: r.reservedTokens,
        finishKind: 'stop', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      })
    }
    await ledger.flush()
    console.log(`${'budget-ledger reserve() after deferred settle'.padEnd(46)} ${median(samples).toFixed(3).padStart(9)} ms  (median of 10)`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const bundleBytes = Buffer.byteLength(await readFile(join(process.cwd(), 'lib', 'client.js'), 'utf8'), 'utf8')
  const savedBytes = BASELINE_BUNDLE_BYTES - bundleBytes
  const savedPct = ((savedBytes / BASELINE_BUNDLE_BYTES) * 100).toFixed(1)
  console.log('')
  console.log(`Bundle size: ${bundleBytes.toLocaleString()} B (baseline ${BASELINE_BUNDLE_BYTES.toLocaleString()} B, saved ${savedBytes.toLocaleString()} B / -${savedPct}%)`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
