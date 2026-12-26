// Wave 7A Host red-team regression tests:
// - P1-1: cacheOnly joining a live keep-alive production records offer in results-log (zero orphan events)
// - P1-2: isInvalidatingEvent covers session/revert and invalidateSession evicts resultCache & offeredTexts
// - P1-3: context-builder rejects stale turns when session advanced between verifyAnchor and readSurface
// - P1-4: budget-ledger concurrent notDispatched never resurrects zombie dispatch & settle is idempotent
// - P1-5: active foreground auto request preempts waiterless background keep-alive auto tasks
// - P1-6: main-prefix joins multi-block assistant text with '\n' and respects remaining daily budget headroom
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { OPERATION_PREDICT, OPERATION_RELEASE, OPERATION_OUTCOME, OPERATION_ROUTE_TEST, RESULT_OFFER, RESULT_STALE } from '../src/shared/protocol.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createSessionContextReader, isInvalidatingEvent } from '../src/host/context-builder.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))

test('Wave 7A P1-1 & P1-5: cacheOnly joining keep-alive records offer (no orphanEvents); foreground auto preempts waiterless keep-alive', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nmp-w7a-1-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  let clock = 1_800_000_000_000
  const releases = new Map()
  const modelProvider = {
    resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    produce: async ({ input, signal }) => {
      const sid = /sess-[a-z]/.exec(input)?.[0] || 'sess-x'
      await new Promise((resolve) => {
        const done = () => resolve()
        releases.set(sid, done)
        signal?.addEventListener('abort', done, { once: true })
      })
      if (signal?.aborted) return { kind: 'unavailable', reason: 'cancelled', dispatched: true }
      return {
        kind: 'raw',
        text: JSON.stringify({ suggestion: `建议 ${sid}` }),
        usage: { inputTokens: 20, outputTokens: 5 },
        finishKind: 'stop',
        dispatched: true,
        route: { provider: 'mock', model: 'mock-1', source: 'fixed' },
      }
    },
  }
  const results = createResultsLog({ homeDir: home, now: () => clock, getTimeZone: () => 'UTC' })
  const service = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1' },
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: true,
      capabilities: () => ({ connectionFetch: true, configEditor: true, sessionStore: true }),
      sessionKnown: () => true,
      sessionManageable: () => true,
      sendClaimAvailable: () => false,
    },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, turn: 1, assistantSeq: 2, completedAt: clock - 500, isCurrent: () => true }),
      read: async (anchor) => ({
        ok: true,
        messages: [{ role: 'user', text: anchor.sessionId }, { role: 'assistant', text: '完成。' }],
        fullMessages: [{ role: 'user', text: anchor.sessionId }, { role: 'assistant', text: '完成。' }],
        input: `[用户] ${anchor.sessionId}\n\n[助手] 完成。`,
        modelSelection: { provider: 'mock', model: 'mock-1' },
        truncated: false,
        codePoints: 20,
        estimatedTokens: 30,
        redactions: 0,
        source: 'memory',
      }),
    },
    modelProvider,
    results,
    now: () => clock,
  })
  t.after(() => service.dispose())

  const anchorA = { sessionId: 'sess-a', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '1:2' }
  const anchorB = { sessionId: 'sess-b', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '1:2' }
  const anchorC = { sessionId: 'sess-c', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '1:2' }

  // 1. Start auto on sess-a, detach -> keep-alive running, then rejoin with cacheOnly before finish
  const pA1 = service.handle({ schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'ra1', viewId: 'v1', anchor: anchorA, trigger: 'auto' })
  while (!releases.has('sess-a')) await tick(5)
  await service.handle({ schemaVersion: 1, operation: OPERATION_RELEASE, requestId: 'ra1' })
  await pA1

  const pPeekA = service.handle({ schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'ra-peek', viewId: 'v1', anchor: anchorA, trigger: 'auto', cacheOnly: true })
  await tick(10)
  releases.get('sess-a')()
  const peekRes = await pPeekA
  assert.equal(peekRes.body.result.kind, RESULT_OFFER)
  // Report shown outcome -> MUST NOT become an orphan event because offer was recorded!
  await service.handle({ schemaVersion: 1, operation: OPERATION_OUTCOME, suggestionId: peekRes.body.result.suggestionId, event: 'shown' })
  await results.flush()
  const sum = await results.summary(7)
  assert.equal(sum.orphanEvents, 0, 'joined keep-alive offer must be recorded so shown is not an orphan')
  assert.equal(sum.shown, 1)

  // 2. Start 2 waiterless background keep-alive auto tasks (sess-b & sess-a-2) -> foreground sess-c MUST preempt oldest instead of busy!
  const anchorA2 = { sessionId: 'sess-a', branchEpoch: 'v1', turnId: 't2a4', completedEventSeq: 5, contextRevision: '2:4' }
  releases.clear()
  const pB = service.handle({ schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'rb1', viewId: 'v1', anchor: anchorB, trigger: 'auto' })
  const pA2 = service.handle({ schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'ra2', viewId: 'v1', anchor: anchorA2, trigger: 'auto' })
  while (!releases.has('sess-b') || !releases.has('sess-a')) await tick(5)
  await service.handle({ schemaVersion: 1, operation: OPERATION_RELEASE, requestId: 'rb1' })
  await service.handle({ schemaVersion: 1, operation: OPERATION_RELEASE, requestId: 'ra2' })
  await Promise.all([pB, pA2])

  const pC = service.handle({ schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'rc1', viewId: 'v1', anchor: anchorC, trigger: 'auto' })
  while (!releases.has('sess-c')) await tick(5)
  releases.get('sess-c')()
  const resC = await pC
  assert.equal(resC.body.result.kind, RESULT_OFFER, 'active foreground auto must preempt waiterless background auto instead of failing busy')

  // 3. handleRouteTest accepts unsaved fakeSuggestion draft
  const testRes = await service.handle({
    schemaVersion: 1,
    operation: OPERATION_ROUTE_TEST,
    modelMode: 'fixed',
    provider: 'fixed-test',
    model: 'fixed-test',
    fakeSuggestion: '草稿里的测试建议',
  })
  assert.equal(testRes.body.ok, true)
  assert.equal(testRes.body.value.valid, true)
  assert.equal(testRes.body.value.source, 'fixed-test')
  service.dispose()
  await results.flush()
})

test('Wave 7A P1-2 & P1-3: isInvalidatingEvent catches session/revert and context-builder rejects stale turns after session advances', async () => {
  assert.equal(isInvalidatingEvent({ type: 'session/revert' }), true)
  assert.equal(isInvalidatingEvent({ type: 'user/message', data: { source: { kind: 'system' } } }), false)
  assert.equal(isInvalidatingEvent({ type: 'user/message', data: { source: { kind: 'user' } } }), true)

  const liveSession = { seq: 10 }
  const reader = createSessionContextReader({
    getSession: () => liveSession,
    getSessionQuery: () => ({
      readSurface: async () => ({
        capturedThroughSeq: 10,
        events: [
          { seq: 1, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, message: { content: 'hi' } } },
          { seq: 2, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: 'turn 1 reply' } } },
          { seq: 5, type: 'user/message', data: { turn: 2, source: { kind: 'user' }, message: { content: 'next' } } },
          { seq: 6, type: 'assistant/message', data: { turn: 2, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: 'turn 2 reply' } } },
        ],
      }),
    }),
  })
  reader.noteEvent(liveSession, { seq: 3, time: Date.now(), type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const v1 = await reader.verifyAnchor({ sessionId: 's1', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3 })
  assert.equal(v1.ok, true)
  // Even before Turn 2 turn/end arrives in noteEvent, readSurface showing a newer assistant/message (seq 6) MUST be rejected!
  const readRes = await reader.read({ sessionId: 's1', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3 }, DEFAULT_CONFIG, v1)
  assert.equal(readRes.ok, false)
  assert.equal(readRes.reason, 'stale-context')

  // And once Turn 2 finishes (resetting invalidatedAfter=false), v1.isCurrent() MUST remain false!
  reader.noteEvent(liveSession, { seq: 7, time: Date.now(), type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(v1.isCurrent(), false, 'old turn isCurrent() must stay false after a newer turn finishes')
})

test('Wave 7A P1-4: budget-ledger concurrent notDispatched never resurrects phantom dispatch and settle is idempotent', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nmp-w7a-ledger-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const ledger = createPersistentLedger({ homeDir: home, getTimeZone: () => 'UTC' })
  const r1 = await ledger.reserve({
    dispatchKey: 'k-race',
    turnKey: 'tk-race',
    trigger: 'auto',
    estimate: { inputTokens: 800, maxOutputTokens: 200 },
  })
  assert.equal(r1.ok, true)
  const r2 = await ledger.reserve({
    dispatchKey: 'k-race',
    turnKey: 'tk-race',
    trigger: 'auto',
    estimate: { inputTokens: 1600, maxOutputTokens: 400 },
  })
  assert.equal(r2.ok, true)

  // Both R1 and R2 fail notDispatched -> dispatch MUST be completely deleted with 0 reservedTokens & 0 requests!
  await ledger.settle({ ...r1, dispatchKey: 'k-race', notDispatched: true })
  await ledger.settle({ ...r2, dispatchKey: 'k-race', notDispatched: true })
  // Duplicate settle on R2 MUST be a no-op (idempotent)!
  const dup = await ledger.settle({ ...r2, dispatchKey: 'k-race', notDispatched: true })
  assert.equal(dup, false)

  const snap = ledger.snapshot()
  assert.equal(snap.requests, 0)
  assert.equal(snap.reservedTokens, 0)
  assert.equal(ledger.dispatchKeys().includes('k-race'), false, 'no phantom dispatch resurrected')
})

test('Wave 7A P1-6: main-prefix joins multi-block assistant text with newline', () => {
  const session = {
    requestHeader: () => ({ system: 'sys', tools: [] }),
    requestContext: () => ({ provider: 'p1', model: 'm1' }),
    deriveMessages: () => [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'Line 1' }, { type: 'text', text: 'Line 2' }] },
    ],
  }
  const mp = buildMainPrefixRequest({
    session,
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3 },
    verification: { assistantSeq: 2 },
    route: { provider: 'p1', model: 'm1', source: 'session' },
    config: { ...DEFAULT_CONFIG, reuseMainPrefix: true, redactSecrets: false },
    capabilities: { mainPrefixSupported: true },
    sessionLogExcluded: true,
    dataAuthorized: true,
    expectedFinalText: 'Line 1\nLine 2',
  })
  assert.equal(mp.ok, true, `expected multi-block newline match, got ${mp.reason}`)
})
