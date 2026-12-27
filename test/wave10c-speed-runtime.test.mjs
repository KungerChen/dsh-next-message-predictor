import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG, normalizeConfig } from '../src/shared/config.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createSessionState, upgradeSessionState } from '../src/host/session-state.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { createSessionContextReader, trimMessages } from '../src/host/context-builder.js'
import { createPredictorService } from '../src/host/predictor-service.js'

test('Wave 10C P1-1 & P2-4: budget-ledger prunes corrupt backups chronologically (ISO + numeric) and settles midnight-crossing reservations on backup.day', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-wave10c-ledger-'))
  const nmpDir = join(dir, 'next-message-predictor')
  let clock = Date.parse('2026-12-27T23:59:50.000Z')
  const ledger = createPersistentLedger({ homeDir: dir, now: () => clock, getTimeZone: () => 'UTC' })
  t.after(async () => {
    await ledger.flush().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  // Reserve on 2026-12-27, advance clock past midnight into 2026-12-28, settle WITHOUT explicit input.day
  const res = await ledger.reserve({
    dispatchKey: 'd-mid',
    turnKey: 't-mid',
    trigger: 'auto',
    estimate: { inputTokens: 100, maxOutputTokens: 50 },
  })
  assert.equal(res.ok, true)
  assert.equal(res.day, '2026-12-27')
  clock = Date.parse('2026-12-28T00:00:10.000Z')
  await ledger.settle({
    reservationId: res.reservationId,
    dispatchKey: 'd-mid',
    usage: { inputTokens: 80, outputTokens: 10 },
    finishKind: 'stop',
  })
  // Re-check 2026-12-27 reservedTokens via a fresh ledger reload at 2026-12-27 clock
  const checker = createPersistentLedger({ homeDir: dir, now: () => Date.parse('2026-12-27T23:59:55.000Z'), getTimeZone: () => 'UTC' })
  await checker.ensureLoaded()
  const snapYesterday = checker.snapshot()
  assert.equal(snapYesterday.reservedTokens, 0, 'midnight-crossing settle must release yesterday reservedTokens')
  assert.equal(snapYesterday.inputTokens, 80)

  // Mixed legacy numeric + ISO corrupt backups: recover(reset) must keep newest 5 chronologically and delete old numeric ones
  await writeFile(join(nmpDir, 'ledger.json'), '{corrupt', 'utf8')
  const oldNumeric = [
    'ledger.json.corrupt-1700000000001-aa',
    'ledger.json.corrupt-1700000000002-bb',
    'ledger.json.corrupt-1700000000003-cc',
  ]
  const newerIso = [
    'ledger.json.corrupt-2026-12-27T01-00-00-000Z-dd',
    'ledger.json.corrupt-2026-12-27T02-00-00-000Z-ee',
    'ledger.json.corrupt-2026-12-27T03-00-00-000Z-ff',
  ]
  for (const name of [...oldNumeric, ...newerIso]) {
    await writeFile(join(nmpDir, name), '{}', 'utf8')
  }
  const corruptLedger = createPersistentLedger({ homeDir: dir, now: () => Date.parse('2026-12-28T05:00:00.000Z'), getTimeZone: () => 'UTC' })
  await corruptLedger.ensureLoaded()
  const rec = await corruptLedger.recover({ mode: 'reset', confirm: true })
  assert.equal(rec.ok, true)
  const remaining = (await readdir(nmpDir)).filter((n) => n.startsWith('ledger.json.corrupt-'))
  assert.equal(remaining.length, 5, 'must prune to MAX_CORRUPT_BACKUPS=5')
  for (const iso of newerIso) {
    assert.ok(remaining.includes(iso), `newer ISO backup must be preserved: ${iso}`)
  }
  assert.ok(remaining.some((n) => n.startsWith('ledger.json.corrupt-2026-12-28T05-00-00-000Z')), 'reset must write ISO-stamped backup')
  assert.equal(remaining.includes(oldNumeric[0]), false, 'oldest numeric backup must be pruned first')
})

test('Wave 10C P1-2: results-log sorts same-ms rotated files numerically (-10 > -2 > -1 > base) so summary never sees false orphans', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-wave10c-results-'))
  const nmpDir = join(dir, 'next-message-predictor')
  const nowMs = Date.parse('2026-12-27T10:00:00.000Z')
  const log = createResultsLog({ homeDir: dir, now: () => nowMs })
  t.after(async () => {
    await log.flush().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })
  await log.recordRequest({
    requestId: 'r0', suggestionId: 'g0', sessionId: 's1', turnKey: 'tk0', trigger: 'auto', outcome: 'offer', text: 'base',
  })
  await log.flush()
  const stamp = '2026-12-27T09-00-00-000Z'
  // Write offer in base file, shown in -2, accepted in -10 (all sharing identical ms stamp!)
  await writeFile(join(nmpDir, `events.${stamp}.jsonl`), `${JSON.stringify({ t: nowMs - 3000, kind: 'request', r: 'rA', s: 'sA', k: 'kA', trigger: 'auto', outcome: 'offer', g: 'gHash1', nm: 1 })}\n`, 'utf8')
  await writeFile(join(nmpDir, `events.${stamp}-2.jsonl`), `${JSON.stringify({ t: nowMs - 2000, kind: 'level', g: 'gHash1', event: 'shown', ev: 'measured' })}\n`, 'utf8')
  await writeFile(join(nmpDir, `events.${stamp}-10.jsonl`), `${JSON.stringify({ t: nowMs - 1000, kind: 'outcome', g: 'gHash1', event: 'accepted', source: 'model', index: 0 })}\n`, 'utf8')
  const sum = await log.summary(7)
  assert.equal(sum.orphanEvents, 0, 'chronological numeric suffix ordering must keep base -> -2 -> -10 in exact order')
  assert.equal(sum.accepted, 1)
})

test('Wave 10C P1-3 & P1-4: upgradeSessionState wires epoch-backed invalidateSessionOffers on 0.9.x singletons and MAX_TERMINALS protects accepted turns', () => {
  // Simulate 0.9.x singleton that already had isOfferValid & activeOfferCount but lacked invalidateSessionOffers
  const base = createSessionState({ now: () => 1000 })
  const legacyLike = {
    snapshot: base.snapshot,
    resumedAt: base.resumedAt,
    changePause: base.changePause,
    registerOffer: base.registerOffer,
    isOfferValid: base.isOfferValid,
    activeOfferCount: base.activeOfferCount,
    sendableOffer: base.sendableOffer,
    claimSend: base.claimSend,
    finishOffer: base.finishOffer,
    subscribe: base.subscribe,
  }
  const upgraded = upgradeSessionState(legacyLike, { now: () => 1000 })
  assert.equal(typeof upgraded.invalidateSessionOffers, 'function')
  const snap = upgraded.snapshot('s1', 't1')
  const ok = upgraded.registerOffer({ suggestionId: 'o1', expiresAt: 60000 }, 's1', 't1', snap, { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1' }, 1)
  assert.equal(ok, true)
  assert.equal(upgraded.isOfferValid('o1', 's1'), true)
  upgraded.invalidateSessionOffers('s1')
  assert.equal(upgraded.isOfferValid('o1', 's1'), false, 'upgraded singleton must revoke invalidated session offer')
  assert.equal(upgraded.sendableOffer('o1', 's1', snap, 1), null, 'sendableOffer must also reject invalidated offer')
  assert.equal(upgraded.finishOffer('o1', 's1', 'accepted'), null, 'finishOffer must also reject invalidated offer')

  // MAX_TERMINALS 3-pass eviction protects accepted turns over blank/dismissed ones
  let ts = 1000
  const st = createSessionState({ now: () => ts, maxActiveOffers: 200 })
  const sAcc = st.snapshot('s-acc', 't-acc')
  assert.equal(st.registerOffer({ suggestionId: 'acc-1', expiresAt: ts + 600000 }, 's-acc', 't-acc', sAcc, { sessionId: 's-acc', turnId: 't-acc', completedEventSeq: 2, branchEpoch: 'v1' }, 1), true)
  assert.ok(st.finishOffer('acc-1', 's-acc', 'accepted') !== null)
  // Fill 4096 other blank turns so eviction triggers
  for (let i = 0; i < 4100; i += 1) {
    const sn = st.snapshot(`s-${i}`, `t-${i}`)
    st.registerOffer({ suggestionId: `o-${i}`, expiresAt: ts + 600000 }, `s-${i}`, `t-${i}`, sn, { sessionId: `s-${i}`, turnId: `t-${i}`, completedEventSeq: 2, branchEpoch: 'v1' }, 1)
  }
  assert.equal(st.snapshot('s-acc', 't-acc').terminal, 'accepted', 'accepted turn must be protected over blank terminals at MAX_TERMINALS')
})

test('Wave 10C P1-6 & 100x Speed: model-provider streaming fail-fast aborts prose/oversized/trailing-garbage early while keeping valid & fenced JSON intact with final usage', async () => {
  let chunksPulled = 0
  let streamAborted = false
  const makeProvider = (chunks) => createModelProvider({
    getLlm: () => ({
      async prepareCall({ provider, model }) {
        return {
          config: { maxTokens: 128 },
          model: { provider, id: model, contextWindow: 32000 },
          async *stream({ signal }) {
            for (const c of chunks) {
              if (signal?.aborted) { streamAborted = true; return }
              chunksPulled += 1
              yield c
            }
          },
        }
      },
    }),
  })

  // 1) Non-JSON prose fails fast after >= 8 non-ws chars instead of draining 50 chunks
  chunksPulled = 0
  streamAborted = false
  const proseChunks = [
    { type: 'usage', usage: { inputTokens: 120 } },
    { type: 'text-delta', text: 'Sure, here is my advice:' },
    ...Array.from({ length: 40 }, () => ({ type: 'text-delta', text: ' more prose' })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const proseOut = await makeProvider(proseChunks).produce({
    input: 'hi',
    config: DEFAULT_CONFIG,
    route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(proseOut.kind, 'abstain')
  assert.equal(proseOut.reason, 'output-invalid-json')
  assert.equal(proseOut.usage, undefined, 'aborted fail-fast must NOT report complete usage')
  assert.deepEqual(proseOut.partialUsage, { inputTokens: 120 })
  assert.ok(chunksPulled <= 3, `prose stream must abort immediately, pulled=${chunksPulled}`)

  // 2) Valid JSON stream is NEVER aborted early and receives trailing final usage chunk
  chunksPulled = 0
  const validChunks = [
    { type: 'text-delta', text: '{"suggestion":' },
    { type: 'text-delta', text: '"继续测试"}' },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 14 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const validOut = await makeProvider(validChunks).produce({
    input: 'hi',
    config: DEFAULT_CONFIG,
    route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(validOut.kind, 'raw')
  assert.equal(validOut.text, '{"suggestion":"继续测试"}')
  assert.deepEqual(validOut.usage, { inputTokens: 120, outputTokens: 14 })

  // 3) Trailing prose after balanced JSON aborts early
  chunksPulled = 0
  const trailingChunks = [
    { type: 'text-delta', text: '{"suggestion":"ok"}' },
    { type: 'text-delta', text: ' Hope this helps you today!' },
    ...Array.from({ length: 20 }, () => ({ type: 'text-delta', text: ' extra' })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const trailingOut = await makeProvider(trailingChunks).produce({
    input: 'hi',
    config: DEFAULT_CONFIG,
    route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(trailingOut.kind, 'abstain')
  assert.equal(trailingOut.reason, 'output-invalid-json')
  assert.ok(chunksPulled <= 3)

  // 4) Runaway >8192 char stream aborts early with output-response-too-large
  chunksPulled = 0
  const bigChunks = [
    { type: 'text-delta', text: '{"suggestion":"' },
    ...Array.from({ length: 20 }, () => ({ type: 'text-delta', text: 'a'.repeat(1000) })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const bigOut = await makeProvider(bigChunks).produce({
    input: 'hi',
    config: DEFAULT_CONFIG,
    route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(bigOut.kind, 'abstain')
  assert.equal(bigOut.reason, 'output-response-too-large')
  assert.ok(chunksPulled <= 11)

  // 5) Mid-stream sawToolCall abort reports partialUsage (never complete usage)
  const toolChunks = [
    { type: 'usage', usage: { inputTokens: 50 } },
    { type: 'tool-call-delta', text: 'a' },
    { type: 'tool-call-delta', text: 'b' },
    { type: 'tool-call-delta', text: 'c' },
    { type: 'tool-call-delta', text: 'd' },
  ]
  const toolOut = await makeProvider(toolChunks).produce({
    input: 'hi',
    config: DEFAULT_CONFIG,
    route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(toolOut.kind, 'abstain')
  assert.equal(toolOut.reason, 'tool-call-in-prediction')
  assert.equal(toolOut.usage, undefined)
  assert.deepEqual(toolOut.partialUsage, { inputTokens: 50 })
})

test('Wave 10C P1-5 & P2-3 & 100x Speed: O(N) trimMessages, lastCompletedAnchor, CAS across disposed fiber, and Zero-LLM speculative pre-warm', async () => {
  // 1) O(N) trimMessages on 60-turn conversation stays fast and respects limits
  const longMsgs = []
  for (let i = 0; i < 60; i += 1) {
    longMsgs.push({ role: 'user', text: `第 ${i + 1} 轮用户需求说明：请继续检查模块 src/mod-${i}.js 并保留边界用例。` })
    longMsgs.push({ role: 'assistant', text: `已完成第 ${i + 1} 轮修改，更新了 src/mod-${i}.js 的关键逻辑并验证通过。` })
  }
  const t0 = Date.now()
  const trimmed = trimMessages(longMsgs, { maxMessages: 8, maxCodePoints: 1800, targetInputTokens: 1200, strategy: 'enhanced' })
  const trimMs = Date.now() - t0
  assert.ok(trimmed.messages.length <= 8)
  assert.ok(trimmed.codePoints <= 1800)
  assert.equal(trimmed.messages.at(-1).role, 'assistant')
  assert.ok(trimMs < 250, `trimMessages on 60 turns should be very fast, got ${trimMs}ms`)

  // 2) Zero-LLM speculative pre-warm: 0 read() & 0 prepareOnly() calls during predict!
  const session = { id: 's-prewarm', seq: 4, requestContext: () => ({ provider: 'mock', model: 'm1' }) }
  let readCalls = 0
  let prepareCalls = 0
  let produceCalls = 0
  const events = [
    { seq: 1, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '先修 bug' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model' }, content: [{ type: 'text', text: '已修复 src/auth.js。' }] } } },
    { seq: 3, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const rawReader = createSessionContextReader({
    getSession: (id) => (id === 's-prewarm' ? session : undefined),
    getSessionQuery: () => ({
      readSurface: async () => {
        readCalls += 1
        return { capturedThroughSeq: 3, events }
      },
    }),
  })
  rawReader.noteEvent(session, events[1])
  rawReader.noteEvent(session, events[2])
  const observedAnchor = rawReader.lastCompletedAnchor(session)
  assert.deepEqual(observedAnchor, { sessionId: 's-prewarm', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1' })

  const service = createPredictorService({
    config: normalizeConfig({ ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'mock', model: 'm1' }).config,
    adapter: { connectionAvailable: true, configEditorAvailable: true, sessionManageable: () => true, persistConfig: async (p) => ({ ok: true, config: { ...DEFAULT_CONFIG, ...p } }) },
    contextReader: rawReader,
    getSession: (id) => (id === 's-prewarm' ? session : undefined),
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      prepareOnly: async () => {
        prepareCalls += 1
        return { ok: true, prepared: { config: { maxTokens: 256 }, stream: async function* () {} }, route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' }, plannedRoute: { provider: 'mock', model: 'm1', source: 'fixed' }, config: { maxTokens: 256 }, modelInfo: { contextWindow: 32000 } }
      },
      produce: async (call) => {
        produceCalls += 1
        assert.ok(call.preparedHandle?.ok === true, 'predict must reuse prewarmed preparedHandle')
        return { kind: 'raw', text: '{"suggestion":"跑一下回归测试"}', finishKind: 'stop', dispatched: true, route: call.route, usage: { inputTokens: 100, outputTokens: 8 } }
      },
    },
  })

  // Step A: Pre-warm executes context read + prepareOnly with 0 LLM calls
  const warmed = await service.prewarmTurn('s-prewarm', observedAnchor)
  assert.equal(warmed, true)
  assert.equal(readCalls, 1)
  assert.equal(prepareCalls, 1)
  assert.equal(produceCalls, 0, 'prewarmTurn must NEVER dispatch an LLM call')

  // Step B: Actual predict consumes pre-warm with 0 extra read() & 0 extra prepareOnly() calls!
  const clientAnchor = { ...observedAnchor, contextRevision: '2:2' }
  const snap = (await service.handle({ schemaVersion: 1, operation: 'session.state', sessionId: 's-prewarm', anchor: clientAnchor })).body.value
  const pred = await service.handle({
    schemaVersion: 1,
    operation: 'predict',
    requestId: 'req-prewarm-1',
    viewId: 'view-1',
    trigger: 'auto',
    anchor: clientAnchor,
    sessionVersion: { hostId: snap.hostId, pauseRevision: snap.pauseRevision, turnRevision: snap.turnRevision },
  })
  assert.equal(pred.body.result.kind, 'offer')
  assert.equal(pred.body.result.text, '跑一下回归测试')
  assert.equal(readCalls, 1, 'predict must skip contextReader.read() via prewarm cache')
  assert.equal(prepareCalls, 1, 'predict must skip prepareOnly() via prewarm cache')
  assert.equal(produceCalls, 1)
  assert.equal(service.statusValue().diagnostics.counters.prewarmHits, 1)

  // Step C: invalidateSession clears prewarm & lastCompletedAnchor returns null after turn/start
  rawReader.noteEvent(session, { seq: 4, type: 'turn/start', data: { turn: 2 } })
  assert.equal(rawReader.lastCompletedAnchor(session), null)
  service.invalidateSession('s-prewarm')
  service.dispose()

  // 3) CAS across fiber-disposing config.set: second queued stale write returns 409 config-changed instead of disposed!
  let svc2
  let persistCalls = 0
  svc2 = createPredictorService({
    config: normalizeConfig({ ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 250 }).config,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: true,
      persistConfig: async (patch) => {
        persistCalls += 1
        await new Promise((r) => setTimeout(r, 15))
        svc2.dispose() // Simulate DSH restarting the fiber inside configEditor.edit()!
        return { ok: true, restarted: true, config: { ...DEFAULT_CONFIG, enabled: true, ...patch } }
      },
    },
  })
  const rev0 = svc2.revision
  const w1 = svc2.handle({ schemaVersion: 1, operation: 'config.set', patch: { triggerDelayMs: 400 }, expectedConfigRevision: rev0 })
  const w2 = svc2.handle({ schemaVersion: 1, operation: 'config.set', patch: { triggerDelayMs: 500 }, expectedConfigRevision: rev0 })
  const ac = new AbortController()
  ac.abort()
  const w3 = svc2.handle({ schemaVersion: 1, operation: 'config.set', patch: { triggerDelayMs: 600 }, expectedConfigRevision: rev0 }, ac.signal)
  const [r1, r2, r3] = await Promise.all([w1, w2, w3])
  assert.equal(r1.body.ok, true)
  assert.equal(r2.status, 409, 'second stale CAS write after fiber-disposing write must return 409 config-changed')
  assert.equal(r2.body.error.code, 'config-changed')
  assert.equal(r3.body.ok, false)
  assert.equal(r3.body.error.code, 'cancelled')
  assert.equal(persistCalls, 1)
})
