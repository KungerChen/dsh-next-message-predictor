// Wave 6: Deterministic seeded fuzz, property invariants, ReDoS timing bounds,
// client state-machine chaos, and concurrent ledger/results stress tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { redactSecrets, extractTurnConstraints, trimMessages } from '../src/host/context-builder.js'
import { semanticViolation } from '../src/host/semantic-filter.js'
import {
  countGraphemes,
  parseCandidatesJson,
  parsePredictionJson,
  validateSuggestionText,
} from '../src/shared/output-validation.js'
import { DEFAULT_CONFIG } from '../src/shared/config.js'
import {
  OPERATION_CONFIG_GET,
  OPERATION_PREDICT,
  OPERATION_SESSION_PAUSE,
  OPERATION_SESSION_STATE,
  OPERATION_STATUS,
  RESULT_ABSTAIN,
  RESULT_OFFER,
} from '../src/shared/protocol.js'
import { createClientRuntime } from '../src/client/controller.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'

/** Deterministic Mulberry32 PRNG so failures are 100% reproducible. */
function makeRng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)]
}

test('Wave 6 Fuzz 1: redactSecrets ReDoS timing, idempotency, and zero secret leaks across 250 adversarial inputs', () => {
  const rng = makeRng(0x5A17C0DE)
  const fragments = [
    'a-'.repeat(400),
    'user.name+tag@sub.example.com',
    'postgres://admin:S3cr3tPass!99@db.internal:5432/prod',
    '{"password": "MySecretValue12345", "api_key": "tok_live_9876543210abcdef"}',
    'AKIAIOSFODNN7EXAMPLE',
    'ASIAIOSFODNN7EXAMPLE',
    'sk-ant-api03-abcdefghijklmnop1234567890ABCDEF',
    'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789jkl',
    'integrity="sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="',
    'pwd: /Users/dev/project/src/index.js',
    'type AuthTokenProvider = string',
    '中文测试 🚀 混合 JSON \\"quote\\" & symbols <>',
    'http://a.'.repeat(80),
  ]

  const started = performance.now()
  for (let i = 0; i < 250; i += 1) {
    const count = 1 + Math.floor(rng() * 5)
    const parts = []
    for (let j = 0; j < count; j += 1) parts.push(pick(rng, fragments))
    const input = parts.join(pick(rng, [' ', '\n', '; ', ', ']))
    const first = redactSecrets(input)
    assert.equal(typeof first.text, 'string')
    assert.ok(Number.isInteger(first.redactions) && first.redactions >= 0)

    // Idempotency: redacting already-redacted text must not mutate it further.
    const second = redactSecrets(first.text)
    assert.equal(second.text, first.text, `redactSecrets must be idempotent on case ${i}`)

    // None of the injected hard secrets may ever survive unredacted.
    for (const secret of ['S3cr3tPass!99', 'MySecretValue12345', 'AKIAIOSFODNN7EXAMPLE', 'ASIAIOSFODNN7EXAMPLE', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD']) {
      assert.equal(first.text.includes(secret), false, `secret leaked in case ${i}: ${secret}`)
    }
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1500, `250 adversarial redactions took ${elapsed.toFixed(1)}ms (ReDoS guard)`)
})

test('Wave 6 Fuzz 2: output validation & JSON parsers handle 300 malformed/HTML/math/surrogate payloads safely', () => {
  const rng = makeRng(0xBEEF2026)
  const payloads = [
    '',
    '{}',
    '{"suggestion":""}',
    '{"suggestion":"继续跑测试"}',
    '```json\n{"suggestion":"Run npm test"}\n```',
    '{"suggestions":["先看日志","再修 bug","先看日志"]}',
    '{"suggestion":"<script>alert(1)</script>"}',
    '{"suggestion":"<img src=x onerror=alert(1)>"}',
    '{"suggestion":"Check if i < n && j > 0"}',
    '{"suggestion":"Run cli --input <file> now"}',
    '{"suggestion":"bad\uD800surrogate"}',
    '{"suggestion":"zero\u200Bwidth\u202Ebidi"}',
    '{"suggestion":"line1\\nline2"}',
    `{"suggestion":"${'测'.repeat(300)}"}`,
    'not json at all {{{',
    '{"suggestions":[123, null, {}, "有效建议"]}',
    '{"abstain":true,"suggestion":"ignored"}',
  ]

  for (let i = 0; i < 300; i += 1) {
    const raw = i < payloads.length
      ? payloads[i]
      : `${pick(rng, ['', '```json\n', 'prefix: '])}${pick(rng, payloads)}${pick(rng, ['', '\n```', ' trailing'])}`
    const single = parsePredictionJson(raw, { maxGraphemes: 60, allowFence: rng() > 0.5 })
    assert.equal(typeof single.ok, 'boolean')
    if (single.ok && single.suggestion !== null) {
      assert.ok(countGraphemes(single.suggestion) <= 60)
      assert.equal(validateSuggestionText(single.suggestion, { maxGraphemes: 60 }).ok, true)
    }
    const multi = parseCandidatesJson(raw, { maxGraphemes: 60, maxCandidates: 3 })
    assert.equal(typeof multi.ok, 'boolean')
    if (multi.ok && multi.suggestions.length > 0) {
      assert.ok(multi.suggestions.length >= 1 && multi.suggestions.length <= 3)
      for (const cand of multi.suggestions) {
        assert.ok(countGraphemes(cand) <= 60)
        assert.equal(validateSuggestionText(cand, { maxGraphemes: 60 }).ok, true)
      }
    }
  }

  // Explicit security vs usability assertions
  assert.equal(validateSuggestionText('<script>alert(1)</script>').ok, false)
  assert.equal(validateSuggestionText('<div class="x">hi</div>').ok, false)
  assert.equal(validateSuggestionText('Check if i < n && j > 0').ok, true)
  assert.equal(validateSuggestionText('Run --input <file>').ok, true)
})

test('Wave 6 Fuzz 3: extractTurnConstraints, semanticViolation & trimMessages invariants across 120 randomized conversations', () => {
  const rng = makeRng(0xCAFEBABE)
  const userTurns = [
    '帮我看下这个报错原因',
    '先别推送，只改代码',
    '不要提交也不要推送，先跑测试',
    'Please do not push or commit yet',
    '可以推送了，顺便提交一下',
    'Go ahead and commit and push now',
    '只改文档，不要动代码',
    'Check the build status',
  ]
  const assistantTurns = [
    '已修复测试，要不要现在推送到远端？',
    'I finished the edits. Should I commit and push these changes now?',
    '已查看日志，发现两处超时问题。',
    'All 500 tests pass. Ready for your next step.',
    '你可以选择方案 A（快速修复）或方案 B（重构）。',
  ]
  const candidates = [
    '推送到远端',
    'Push the changes now',
    '好的，开始吧',
    'Yes, go ahead',
    '先看一下 git diff',
    'Let me check the diff first',
    '看一下消息推送逻辑',
    '继续修下一个报错',
  ]

  for (let i = 0; i < 120; i += 1) {
    const turnCount = 1 + Math.floor(rng() * 5)
    const messages = []
    for (let t = 0; t < turnCount; t += 1) {
      messages.push({ role: 'user', text: pick(rng, userTurns) })
      messages.push({ role: 'assistant', text: pick(rng, assistantTurns) })
    }
    const constraints = extractTurnConstraints(messages)
    assert.ok(constraints.restrictions instanceof Set)
    assert.ok(constraints.allowedScopes instanceof Set)
    assert.equal(typeof constraints.assistantAskingHighImpact, 'boolean')

    // trimMessages must respect maxMessages & maxCodePoints without crashing
    const trimmed = trimMessages(messages, { maxMessages: 4, maxCodePoints: 120, targetInputTokens: 60 })
    assert.ok(trimmed.messages.length <= 4)

    const cand = pick(rng, candidates)
    const lastAssistant = messages.at(-1)?.text ?? ''
    const violation = semanticViolation(cand, lastAssistant, constraints)
    assert.ok(violation === null || typeof violation === 'string')
    if (constraints.restrictions.has('push') && (cand === '推送到远端' || cand === 'Push the changes now')) {
      assert.ok(typeof violation === 'string' && violation.length > 0, 'active push restriction must block push suggestion')
    }
    if (cand === '看一下消息推送逻辑') {
      assert.equal(violation, null, 'read-only topic mentioning 推送 must not be false-positived')
    }
  }
})

test('Wave 6 Stress 4: createClientRuntime survives 200 randomized chaos transitions with zero unhandled errors and session isolation', async () => {
  const rng = makeRng(0xD00DFEED)
  const sessions = ['sess-a', 'sess-b', 'sess-c']
  const turns = { 'sess-a': 1, 'sess-b': 1, 'sess-c': 1 }
  let activeSession = 'sess-a'
  let streaming = false
  let draftText = ''
  let draftRev = 0
  let windowFocused = true
  let attached = true
  const paused = new Set()

  const runtime = createClientRuntime({
    autoLoadConfig: false,
    timers: { setTimeout, clearTimeout },
    now: () => Date.now(),
    rpc: async (op, body, opts) => {
      if (op === OPERATION_STATUS || op === OPERATION_CONFIG_GET) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 5, requireInputFocus: false },
            configRevision: 1,
            capabilities: { routeTest: true },
          },
        }
      }
      if (op === OPERATION_SESSION_STATE) {
        const sid = body.sessionId
        return {
          ok: true,
          value: {
            available: true,
            paused: paused.has(sid),
            sessionVersion: { hostId: 'h1', pauseRevision: paused.size, turnRevision: turns[sid] || 1 },
          },
        }
      }
      if (op === OPERATION_SESSION_PAUSE) {
        const sid = body.sessionId
        if (body.paused) paused.add(sid)
        else paused.delete(sid)
        return {
          ok: true,
          value: {
            available: true,
            paused: paused.has(sid),
            sessionVersion: { hostId: 'h1', pauseRevision: paused.size + 1, turnRevision: turns[sid] || 1 },
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        await new Promise((r) => setTimeout(r, Math.floor(rng() * 8)))
        if (opts?.signal?.aborted) return { ok: false, error: 'aborted' }
        if (body.cacheOnly) {
          return {
            ok: true,
            value: {
              requestId: body.requestId,
              anchor: body.anchor,
              configRevision: 1,
              result: { kind: RESULT_ABSTAIN, reason: 'cache-miss' },
            },
          }
        }
        return {
          ok: true,
          value: {
            requestId: body.requestId,
            anchor: body.anchor,
            configRevision: 1,
            result: {
              kind: RESULT_OFFER,
              suggestionId: `sug-${body.anchor.sessionId}-${body.anchor.turnId}`,
              text: `Offer for ${body.anchor.sessionId}`,
              expiresAt: Date.now() + 60000,
            },
          },
        }
      }
      return { ok: true, value: {} }
    },
  })

  await runtime.loadStatus()
  const makeEnv = () => ({
    sessionId: activeSession,
    branchEpoch: 'b0',
    turnId: `t${turns[activeSession]}`,
    completedEventSeq: turns[activeSession],
    contextRevision: `r${turns[activeSession]}`,
    streaming,
    editable: !streaming,
    inputFrozen: false,
    pendingInteraction: false,
    phase: 'plain',
    draftText,
    draftRev,
    inputFocused: windowFocused,
    windowFocused,
    hasAssistantReply: true,
    hasLiveSession: true,
  })

  const validStatuses = new Set(['idle', 'waiting', 'requesting', 'offered', 'abstained', 'failed', 'paused', 'conflict', 'closed', 'unsupported'])

  for (let step = 0; step < 200; step += 1) {
    const action = Math.floor(rng() * 10)
    switch (action) {
      case 0:
        activeSession = pick(rng, sessions)
        if (!attached) attached = true
        runtime.sync(makeEnv())
        break
      case 1:
        runtime.detachView()
        attached = false
        break
      case 2:
        streaming = !streaming
        if (!streaming) turns[activeSession] += 1
        attached = true
        runtime.sync(makeEnv())
        break
      case 3:
        draftText = draftText === '' ? 'typed' : ''
        draftRev += 1
        attached = true
        runtime.sync(makeEnv())
        break
      case 4:
        windowFocused = !windowFocused
        attached = true
        runtime.sync(makeEnv())
        break
      case 5:
        runtime.predictNow()
        break
      case 6:
        runtime.dismissCurrent()
        break
      case 7:
        runtime.cancelInflight()
        break
      case 8:
        void runtime.toggleSessionPause()
        break
      default:
        attached = true
        runtime.sync(makeEnv())
        break
    }
    if (step % 15 === 0) await new Promise((r) => setTimeout(r, 12))

    const snap = runtime.assistStore.getSnapshot()
    assert.ok(validStatuses.has(snap.status), `invalid status: ${snap.status}`)
    if (attached && snap.status === 'offered') {
      assert.equal(snap.text, `Offer for ${activeSession}`, `cross-session offer leak! active=${activeSession}, text=${snap.text}`)
    }
  }

  runtime.dispose()
})

test('Wave 6 Stress 5: concurrent budget ledger & results log stay consistent under 40+60 parallel operations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-stress-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const limits = { dailyRequestLimit: 200, dailyTokenBudget: 500000 }
  const ledger = createPersistentLedger({
    homeDir: dir,
    getTimeZone: () => 'UTC',
    getLimits: () => limits,
  })

  const ops = []
  let expectedRequests = 0
  for (let i = 0; i < 40; i += 1) {
    const dispatchKey = `s1:b0:t${i}:auto:0`
    const turnKey = `s1:b0:t${i}`
    const mode = i % 4
    if (mode !== 2) expectedRequests += 1
    ops.push((async () => {
      const res = await ledger.reserve({
        dispatchKey,
        turnKey,
        trigger: 'auto',
        estimate: { inputTokens: 80, maxOutputTokens: 20 },
      })
      assert.equal(res.ok, true, `reserve #${i} failed: ${res.reason}`)
      if (mode === 0) {
        await ledger.settle({ reservationId: res.reservationId, day: res.day, reservedTokens: res.reservedTokens, dispatchKey, turnKey, trigger: 'auto', usage: { inputTokens: 80, outputTokens: 20, reasoningTokens: 0 } })
      } else if (mode === 1) {
        await ledger.settle({ reservationId: res.reservationId, day: res.day, reservedTokens: res.reservedTokens, dispatchKey, turnKey, trigger: 'auto', usage: null, estimate: { inputTokens: 80, maxOutputTokens: 20 } })
      } else if (mode === 2) {
        await ledger.settle({ reservationId: res.reservationId, day: res.day, reservedTokens: res.reservedTokens, dispatchKey, turnKey, trigger: 'auto', notDispatched: true })
      } else {
        await ledger.settle({ reservationId: res.reservationId, day: res.day, reservedTokens: res.reservedTokens, dispatchKey, turnKey, trigger: 'auto', usage: { inputTokens: 50, outputTokens: 10, reasoningTokens: 5 } })
      }
    })())
  }
  await Promise.all(ops)
  const snap = ledger.snapshot()
  assert.equal(snap.reservedTokens, 0, 'all reservations must be cleared after settles')
  assert.equal(snap.requests, expectedRequests, 'request count must exactly match dispatched settles')

  const log = createResultsLog({ homeDir: dir, getTimeZone: () => 'UTC' })
  const logOps = []
  for (let i = 0; i < 60; i += 1) {
    const id = `r-${i}`
    const isAbstain = i % 3 === 0
    logOps.push(log.recordRequest({
      requestId: id,
      sessionId: 's1',
      turnKey: `t${i}`,
      suggestionId: isAbstain ? '' : `sug-${i}`,
      suggestionText: isAbstain ? '' : `Suggestion ${i}`,
      trigger: i % 2 === 0 ? 'auto' : 'manual',
      outcome: isAbstain ? RESULT_ABSTAIN : RESULT_OFFER,
      reason: isAbstain ? 'no-need' : '',
      latencyMs: 100 + i,
      usage: { inputTokens: 40, outputTokens: 10, reasoningTokens: 0, cacheReadTokens: 20 },
    }))
    if (!isAbstain) {
      logOps.push(log.recordOutcome(`sug-${i}`, i % 2 === 0 ? 'accepted' : 'shown', '', { index: 0, source: 'model' }))
    }
  }
  await Promise.all(logOps)
  await log.flush()
  const summary = await log.summary()
  assert.equal(summary.requests, 60, 'all 60 concurrent requests must be recorded without drops')
  assert.equal(summary.abstains, 20)
  assert.ok(summary.shown >= 20)
  assert.ok(summary.accepted >= 15)
})
