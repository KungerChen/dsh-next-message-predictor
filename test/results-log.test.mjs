// O01 持久化结果记录测试（临时目录，无 DSH 运行时）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createResultsLog, hashId, matchScore } from '../src/host/results-log.js'

async function tempHome() {
  return mkdtemp(join(tmpdir(), 'nmp-results-'))
}

function offerInput(overrides) {
  return {
    requestId: 'req-1',
    suggestionId: 'sug-1',
    sessionId: 'session-secret-1',
    turnKey: 'session-secret-1\u0000v1\u0000t1a17',
    trigger: 'auto',
    outcome: 'offer',
    reason: '',
    text: '继续第二项',
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    latencyMs: 1500,
    usage: { inputTokens: 500, outputTokens: 12, reasoningTokens: 0 },
    suggestionGraphemes: 5,
    ...(overrides ?? {}),
  }
}

test('matchScore computes exact, prefix and edit ratio', () => {
  assert.equal(matchScore('继续第二项', '继续第二项').exact, true)
  const prefix = matchScore('继续第二项', '继续第二')
  assert.equal(prefix.exact, false)
  assert.equal(prefix.prefixChars, 4)
  assert.ok(prefix.editRatio < 1)
  assert.equal(matchScore('', 'x').exact, false)
})

test('long matches are bounded and identify conservative scores', () => {
  const unrelated = matchScore('继续', '完全无关'.repeat(2500))
  assert.equal(unrelated.editRatio, 0)
  assert.equal(unrelated.scoreExact, true)
  const long = '🙂'.repeat(5000)
  const near = matchScore(`${long}甲${long}`, `${long}乙${long}`)
  assert.equal(near.scoreExact, true)
  assert.equal(near.prefixChars, 5000)
  assert.equal(near.editRatio, 1 - 1 / 10001)
  const unknown = matchScore('甲乙'.repeat(1000), '乙甲'.repeat(1000))
  assert.equal(unknown.scoreExact, false)
  assert.equal(unknown.editRatio, 0)
  assert.equal(matchScore('🙂甲', '🙂乙').editRatio, 0.5)
  assert.equal(matchScore('', 'x').editRatio, 0)
  assert.equal(matchScore('a'.repeat(400), 'b'.repeat(400)).scoreExact, true)
})

test('noteUserMessage persists long-message score and precision without content', async () => {
  const home = await tempHome()
  try {
    const log = createResultsLog({ homeDir: home })
    await log.recordRequest(offerInput({ text: '继续' }))
    await log.markShown('sug-1')
    const result = log.noteUserMessage('session-secret-1', '完全无关'.repeat(2500))
    assert.equal(result.matched, true)
    assert.equal(result.editRatio, 0)
    assert.equal(result.scoreExact, true)
    await log.flush()
    const content = await readFile(log.filePath, 'utf8')
    const line = content.trim().split('\n').map(JSON.parse).find((entry) => entry.kind === 'match')
    assert.equal(line.edit, 0)
    assert.equal(line.editExact, true)
    assert.ok(!content.includes('完全无关'))
    assert.ok(!content.includes('继续'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('unknown candidate keeps the best score marked as a lower bound', async () => {
  const home = await tempHome()
  try {
    const log = createResultsLog({ homeDir: home })
    const message = '乙甲'.repeat(1000)
    await log.recordRequest(offerInput({ text: '甲乙'.repeat(1000), alternatives: ['乙'] }))
    await log.markShown('sug-1')
    const result = log.noteUserMessage('session-secret-1', message)
    assert.equal(result.matched, true)
    assert.equal(result.scoreExact, false)
    await log.flush()
    const records = (await readFile(log.filePath, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(records.find((entry) => entry.kind === 'match').editExact, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('request + shown + accepted + match writes privacy-safe lines and summary', async () => {
  const home = await tempHome()
  try {
    let clock = 1_800_000_000_000
    const log = createResultsLog({ homeDir: home, now: () => clock, getTimeZone: () => 'UTC' })
    await log.recordRequest(offerInput())
    await log.markShown('sug-1')
    await log.recordOutcome('sug-1', 'accepted')
    clock += 10_000
    const match = log.noteUserMessage('session-secret-1', '继续第二项')
    assert.equal(match.matched, true)
    assert.equal(match.exact, true)
    await log.flush()
    const summary = await log.summary(7)
    assert.equal(summary.requests, 1)
    assert.equal(summary.offers, 1)
    assert.equal(summary.shown, 1)
    assert.equal(summary.accepted, 1)
    assert.equal(summary.showRate, 100)
    assert.equal(summary.acceptRate, 100)
    assert.equal(summary.acceptedUnalteredRate, 100)
    assert.equal(summary.latencyP50, 1500)
    assert.equal(summary.tokenDays.length, 1)
    assert.equal(summary.tokenDays[0].input, 500)
    // 落盘行不得包含建议正文、会话 id、request/suggestion id 原文
    const dir = join(home, 'next-message-predictor')
    const names = await readdir(dir)
    assert.ok(names.includes('events.jsonl'))
    const text = await readFile(join(dir, 'events.jsonl'), 'utf8')
    assert.ok(!text.includes('继续第二项'))
    assert.ok(!text.includes('session-secret-1'))
    assert.ok(!text.includes('sug-1'))
    assert.ok(!text.includes('req-1'))
    assert.ok(text.includes(hashId('sug-1')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('abstain reasons and latency percentiles are summarised', async () => {
  const home = await tempHome()
  try {
    const log = createResultsLog({ homeDir: home, now: () => 1_800_000_000_000, getTimeZone: () => 'UTC' })
    for (let i = 0; i < 10; i += 1) {
      await log.recordRequest(offerInput({ requestId: `r-${i}`, suggestionId: '', outcome: 'abstain', reason: 'model-abstained', latencyMs: 100 + i * 10, text: undefined }))
    }
    await log.flush()
    const summary = await log.summary(7)
    assert.equal(summary.requests, 10)
    assert.equal(summary.abstains, 10)
    assert.equal(summary.abstainReasons[0].reason, 'model-abstained')
    assert.equal(summary.abstainReasons[0].count, 10)
    assert.equal(summary.latencyP50, 140)
    assert.equal(summary.latencyP95, 190)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('rotation creates an archived events file and keeps writing', async () => {
  const home = await tempHome()
  try {
    const log = createResultsLog({ homeDir: home, now: () => 1_800_000_000_000, getTimeZone: () => 'UTC', maxBytes: 600 })
    for (let i = 0; i < 5; i += 1) {
      await log.recordRequest(offerInput({ requestId: `r-${i}`, suggestionId: `s-${i}`, text: `x${i}` }))
    }
    await log.flush()
    const names = await readdir(join(home, 'next-message-predictor'))
    const archived = names.filter((name) => /^events\..+\.jsonl$/u.test(name))
    assert.ok(archived.length >= 1, `expected archived rotation file, got ${names.join(',')}`)
    assert.ok(names.includes('events.jsonl'))
    const summary = await log.summary(7)
    assert.equal(summary.requests, 5)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('old archived files are pruned by mtime', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await writeFile(join(dir, 'events.2000-01-01T00-00-00-000Z.jsonl'), '{}\n', 'utf8').catch(async () => {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'events.2000-01-01T00-00-00-000Z.jsonl'), '{}\n', 'utf8')
    })
    const old = new Date('2000-01-01T00:00:00Z')
    await utimes(join(dir, 'events.2000-01-01T00-00-00-000Z.jsonl'), old, old)
    const log = createResultsLog({ homeDir: home, now: () => 1_800_000_000_000, getTimeZone: () => 'UTC' })
    await log.recordRequest(offerInput())
    await log.flush()
    // cleanup 为异步触发，给事件循环一个机会
    await new Promise((resolve) => setTimeout(resolve, 50))
    const names = await readdir(dir)
    assert.ok(!names.includes('events.2000-01-01T00-00-00-000Z.jsonl'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('messages from another session or unseen offers do not match', async () => {
  const home = await tempHome()
  try {
    const log = createResultsLog({ homeDir: home, now: () => 1_800_000_000_000, getTimeZone: () => 'UTC' })
    await log.recordRequest(offerInput())
    // 未 shown 的建议不参与匹配
    assert.equal(log.noteUserMessage('session-secret-1', '继续第二项').matched, false)
    await log.markShown('sug-1')
    assert.equal(log.noteUserMessage('other-session', '继续第二项').matched, false)
    assert.equal(log.noteUserMessage('session-secret-1', '继续第二项').matched, true)
    // 已匹配的建议不会被第二条消息再次匹配
    assert.equal(log.noteUserMessage('session-secret-1', '继续第二项').matched, false)
    await log.flush()
    const summary = await log.summary(7)
    assert.equal(summary.acceptedUnalteredRate, null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

const FIXED_NOW = Date.parse('2026-11-17T00:00:00Z')

function requestLine(index, extra) {
  return JSON.stringify({
    t: FIXED_NOW - 60000 + index,
    kind: 'request',
    r: 'r' + index,
    s: 'h',
    k: 'h',
    trigger: 'auto',
    outcome: 'abstain',
    reason: 'model-abstained',
    ...(extra ?? {}),
  })
}

test('summary marks truncation at the 50000-line boundary and keeps the newest record', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'events.jsonl')
    const build = (count) => Array.from({ length: count }, (_, index) => requestLine(index, index === count - 1 ? { outcome: 'unavailable', reason: 'newest-sentinel' } : undefined)).join('\n') + '\n'
    await writeFile(file, build(50000), 'utf8')
    const whole = await createResultsLog({ homeDir: home, now: () => FIXED_NOW }).summary(7)
    assert.equal(whole.partial, false)
    assert.equal(whole.scannedLines, 50000)
    assert.equal(whole.droppedLines, 0)
    assert.equal(whole.incomplete, false)
    assert.equal(whole.unavailable, 1)
    await writeFile(file, build(50001), 'utf8')
    const truncated = await createResultsLog({ homeDir: home, now: () => FIXED_NOW }).summary(7)
    assert.equal(truncated.partial, true)
    assert.equal(truncated.droppedLines, 1)
    assert.equal(truncated.unavailable, 1, 'the newest record is kept, the oldest dropped')
    assert.equal(truncated.incomplete, true)
    assert.equal(truncated.requests, 50000)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('summary reports unreadable files and unlinked events instead of pretending completeness', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(join(dir, 'events.2026-11-16T00-00-00-000Z.jsonl'), { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), [
      JSON.stringify({ t: FIXED_NOW - 5000, kind: 'request', outcome: 'offer', g: 'g1', nm: 1, s: 'h', k: 'h', trigger: 'auto' }),
      JSON.stringify({ t: FIXED_NOW - 4000, kind: 'level', g: 'g1', event: 'shown' }),
      JSON.stringify({ t: FIXED_NOW - 3000, kind: 'outcome', g: 'g-orphan', event: 'accepted' }),
    ].join('\n') + '\n', 'utf8')
    const summary = await createResultsLog({ homeDir: home, now: () => FIXED_NOW }).summary(7)
    assert.equal(summary.unreadableFiles, 1)
    assert.equal(summary.orphanEvents, 1)
    assert.equal(summary.partial, false)
    assert.equal(summary.incomplete, true)
    assert.equal(summary.requests, 1)
    assert.equal(summary.offers, 1)
    assert.equal(summary.shown, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a failing rotation logs once, reports the state and recovers when the file frees up', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const stamp = new Date(FIXED_NOW).toISOString().replace(/[:.]/g, '-')
    const blocker = join(dir, 'events.' + stamp + '.jsonl')
    await mkdir(blocker, { recursive: true })
    const logs = []
    let instant = FIXED_NOW
    const log = createResultsLog({ homeDir: home, now: () => instant, maxBytes: 2048, logger: (line) => logs.push(line) })
    for (let index = 0; index < 120; index += 1) {
      log.recordRequest({ requestId: 'r' + index, sessionId: 's', turnKey: 't', trigger: 'auto', outcome: 'abstain', reason: 'model-abstained' })
    }
    await log.flush()
    assert.ok((await stat(join(dir, 'events.jsonl'))).size > 2048)
    assert.ok((await stat(join(dir, 'events.jsonl'))).size <= 4096)
    assert.equal(logs.filter((line) => line.includes('results rotate failed')).length, 1, 'repeat warnings are rate limited')
    assert.equal((await log.summary(7)).rotationFailing, true)
    await rm(blocker, { recursive: true, force: true })
    instant += 10 * 60 * 1000 // D04=B: recovery waits for the bounded retry interval.
    log.recordRequest({ requestId: 'after', sessionId: 's', turnKey: 't', trigger: 'auto', outcome: 'abstain', reason: 'model-abstained' })
    await log.flush()
    assert.ok(logs.some((line) => line.includes('results rotate recovered')))
    assert.equal((await log.summary(7)).rotationFailing, false)
    assert.ok((await readdir(dir)).some((name) => name.startsWith('events.') && name !== 'events.jsonl'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a deleted active file ends a paused rotation and recording resumes without a restart', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const stamp = new Date(FIXED_NOW).toISOString().replace(/[:.]/g, '-')
    const blocker = join(dir, 'events.' + stamp + '.jsonl')
    await mkdir(blocker, { recursive: true })
    let instant = FIXED_NOW
    const log = createResultsLog({ homeDir: home, now: () => instant, maxBytes: 2048 })
    for (let index = 0; index < 120; index += 1) {
      log.recordRequest({ requestId: 'r' + index, sessionId: 's', turnKey: 't', trigger: 'auto', outcome: 'abstain', reason: 'model-abstained' })
    }
    await log.flush()
    assert.equal((await log.summary(7)).recordingPaused, true)
    // PRIVACY 的“清除统计记录”做法：删除活动文件，不重启 Host。
    await rm(blocker, { recursive: true, force: true })
    await rm(join(dir, 'events.jsonl'), { force: true })
    instant += 10 * 60 * 1000 + 1
    log.recordRequest({ requestId: 'after-delete', sessionId: 's', turnKey: 't', trigger: 'auto', outcome: 'abstain', reason: 'model-abstained' })
    await log.flush()
    const summary = await log.summary(7)
    assert.equal(summary.recordingPaused, false, 'recording resumes on the first write after the bounded retry')
    assert.equal(summary.rotationFailing, false)
    assert.equal(summary.recordingGaps, true, 'the gap before recording resumed is still reported')
    assert.ok((await stat(join(dir, 'events.jsonl'))).size > 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a matched suggestion keeps sources for late outcomes but drops its candidate text', async () => {
  const home = await tempHome()
  try {
    const log = createResultsLog({ homeDir: home, now: () => FIXED_NOW })
    await log.recordRequest(offerInput())
    await log.markShown('sug-1')
    assert.equal(log._pending, undefined, 'the readable-text production export is gone')
    const match = log.noteUserMessage('session-secret-1', '继续第二项')
    assert.equal(match.matched, true)
    // 匹配后晚到的“采纳了第几条、来源”仍能记对
    await log.recordOutcome('sug-1', 'accepted', '', { index: 0, source: 'model' })
    await log.flush()
    const summary = await log.summary(7)
    assert.equal(summary.accepted, 1)
    assert.equal(summary.acceptedBySource.model, 1)
    const text = await readFile(join(home, 'next-message-predictor', 'events.jsonl'), 'utf8')
    assert.equal(text.includes('继续第二项'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('summary on 60000 lines no longer blocks the event loop for seconds', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const rows = []
    for (let index = 0; index < 60000; index += 1) rows.push(requestLine(index))
    await writeFile(join(dir, 'events.jsonl'), rows.join('\n') + '\n', 'utf8')
    const log = createResultsLog({ homeDir: home, now: () => FIXED_NOW, getTimeZone: () => 'Asia/Shanghai' })
    // 等待方式：总结结束后再让挂起的 100ms 定时器跑一次（审计 070-02-d3 的经验：
    // 在 await 续体里 clearInterval 会抢在挂起回调之前，测不到真实阻塞）。
    let done = false
    let maxDelay = 0
    let expected = Date.now() + 100
    const tick = () => {
      const nowMs = Date.now()
      maxDelay = Math.max(maxDelay, nowMs - expected)
      expected = nowMs + 100
      if (!done) setTimeout(tick, 100)
    }
    setTimeout(tick, 100)
    const started = Date.now()
    const summary = await log.summary(7)
    const elapsed = Date.now() - started
    done = true
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(summary.requests, 50000)
    assert.equal(summary.incomplete, true)
    // 修复前基线：总耗时约 3.4 s、最大连续阻塞约 3.2 s。阈值放宽，避免把墙钟硬门槛
    // 写成跨机器断言；它只拦“回到秒级阻塞”的回归。
    assert.ok(elapsed < 4000, 'summary took ' + elapsed + ' ms')
    assert.ok(maxDelay < 500, 'the event loop was blocked for ' + maxDelay + ' ms')
    console.log('[perf] 60000 lines summary elapsed=' + elapsed + 'ms maxDelay=' + maxDelay + 'ms')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

const SHARED_RESULTS = Symbol.for('dsh-next-message-predictor.results-stores.v1')

test('idle retention releases candidate text after two hours without any further request or message', async () => {
  const home = await tempHome()
  let fakeNow = 1700000000000
  const timers = []
  const log = createResultsLog({
    homeDir: home,
    now: () => fakeNow,
    shareWithinProcess: true,
    schedule: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer },
  })
  try {
    const store = globalThis[SHARED_RESULTS].get(log.filePath)
    log.recordRequest(offerInput())
    assert.equal(store.pending.size, 1)
    assert.equal(timers.length, 1)
    assert.equal(timers[0].delay, 2 * 60 * 60 * 1000)
    // 一小时后：尚未过期，保留并重新武装到剩余的到期时间。
    fakeNow += 60 * 60 * 1000
    timers.shift().fn()
    assert.equal(store.pending.size, 1)
    assert.equal(timers.length, 1)
    assert.equal(timers[0].delay, 60 * 60 * 1000)
    // 过期边界之后：没有新请求、没有用户消息，仅由闲置定时器释放正文。
    fakeNow += 60 * 60 * 1000 + 1
    timers.shift().fn()
    assert.equal(store.pending.size, 0)
    assert.equal(store.pruneTimer, undefined)
  } finally {
    await log.flush()
    await rm(home, { recursive: true, force: true })
  }
})

test('the idle timer is shared by instances of one file and survives a settings reload', async () => {
  const home = await tempHome()
  let fakeNow = 1700000000000
  const timers = []
  const schedule = (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer }
  const first = createResultsLog({ homeDir: home, now: () => fakeNow, shareWithinProcess: true, schedule })
  try {
    const store = globalThis[SHARED_RESULTS].get(first.filePath)
    first.recordRequest(offerInput())
    assert.equal(timers.length, 1)
    // 保存设置会重新 apply：新实例共用状态，不重置保留期，也不建第二个定时器。
    const second = createResultsLog({ homeDir: home, now: () => fakeNow, shareWithinProcess: true, schedule })
    assert.equal(timers.length, 1)
    assert.equal(store.pending.size, 1)
    fakeNow += 2 * 60 * 60 * 1000 + 1
    timers.shift().fn()
    assert.equal(store.pending.size, 0)
    await second.flush()
  } finally {
    await first.flush()
    await rm(home, { recursive: true, force: true })
  }
})

test('idle retention keeps unexpired candidates matchable and late outcomes attributable', async () => {
  const home = await tempHome()
  let fakeNow = 1700000000000
  const timers = []
  const log = createResultsLog({
    homeDir: home,
    now: () => fakeNow,
    shareWithinProcess: true,
    schedule: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer },
  })
  try {
    const store = globalThis[SHARED_RESULTS].get(log.filePath)
    log.recordRequest(offerInput())
    log.markShown('sug-1')
    // 采纳发生在半小时后：仍在保留期内，来源仍能归属。
    fakeNow += 30 * 60 * 1000
    log.recordOutcome('sug-1', 'accepted', '', { index: 0, source: 'model' })
    assert.equal(store.pending.get('sug-1').accepted.source, 'model')
    // 一小时后用户发来消息：未过期，仍能匹配并写入分数。
    fakeNow += 60 * 60 * 1000
    const matched = log.noteUserMessage('session-secret-1', '继续第二项')
    assert.equal(matched.matched, true)
    // 匹配后正文已收缩为来源元数据（既有行为），且不会因闲置清理再次丢失。
    assert.equal(store.pending.get('sug-1').ring.every((entry) => entry.text === undefined), true)
    await log.flush()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('idle prune also enforces the 200-entry cap', async () => {
  const home = await tempHome()
  const timers = []
  const log = createResultsLog({
    homeDir: home,
    shareWithinProcess: true,
    schedule: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer },
  })
  try {
    const store = globalThis[SHARED_RESULTS].get(log.filePath)
    for (let i = 0; i < 201; i += 1) log.recordRequest(offerInput({ suggestionId: `s${i}`, requestId: `r${i}` }))
    // 容量清理在写入前执行：同一批最多保留 MAX_PENDING（200）条，写入当次可到 201。
    assert.equal(store.pending.size, 201)
    log.recordRequest(offerInput({ suggestionId: 's201', requestId: 'r201' }))
    assert.equal(store.pending.size, 201)
    assert.equal(store.pending.has('s0'), false)
    assert.equal(store.pending.has('s201'), true)
    await log.flush()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('the default idle timer is unrefed and does not keep the process alive', async () => {
  const home = await tempHome()
  const log = createResultsLog({ homeDir: home, shareWithinProcess: true, now: () => 1700000000000 })
  try {
    const store = globalThis[SHARED_RESULTS].get(log.filePath)
    log.recordRequest(offerInput())
    const timer = store.pruneTimer
    assert.ok(timer !== undefined)
    assert.equal(typeof timer.hasRef, 'function')
    assert.equal(timer.hasRef(), false)
    clearTimeout(timer)
  } finally {
    await log.flush()
    await rm(home, { recursive: true, force: true })
  }
})
