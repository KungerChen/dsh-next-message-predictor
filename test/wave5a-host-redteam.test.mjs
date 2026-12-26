import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createSessionState } from '../src/host/session-state.js'
import { sanitizeReasonCode } from '../src/host/usage-accounting.js'
import { SCHEMA_VERSION } from '../src/shared/config.js'
import {
  OPERATION_DISMISS,
  OPERATION_PREDICT,
  OPERATION_RELEASE,
  OPERATION_ROUTE_TEST,
  OPERATION_SESSION_STATE,
  OPERATION_STATUS,
} from '../src/shared/protocol.js'

function makeTurnsReader(turns) {
  return {
    async verifyAnchor(anchor) {
      const entry = turns.get(`${anchor.sessionId}:${anchor.turnId}`)
      if (!entry) return { ok: false, reason: 'turn-not-completed' }
      return {
        ok: true,
        completedAt: entry.completedAt ?? Date.now(),
        isCurrent: () => entry.current !== false,
      }
    },
    async read(anchor) {
      return {
        ok: true,
        source: 'memory',
        messages: [
          { role: 'user', text: 'Run tests' },
          { role: 'assistant', text: 'Tests passed.' },
        ],
        fullMessages: [
          { role: 'user', text: 'Run tests' },
          { role: 'assistant', text: 'Tests passed.' },
        ],
        codePoints: 25,
        estimatedTokens: 15,
        truncated: false,
        redactions: 0,
        modelSelection: { provider: 'mock', model: 'mock-1' },
        turnFacts: '',
        constraints: { evidenceStatus: 'readable' },
      }
    },
    async habitPhrases() {
      throw new Error('should not call habitPhrases when fullMessages is already in memory')
    },
  }
}

test('Wave 5A: waiterless keep-alive never blocks manual click on same session or Turn 2; maxKeepAlive enforced at detach time', async () => {
  const turns = new Map([
    ['s1:t1', { completedAt: Date.now(), current: true }],
    ['s1:t2', { completedAt: Date.now(), current: true }],
    ['s2:t1', { completedAt: Date.now(), current: true }],
    ['s3:t1', { completedAt: Date.now(), current: true }],
    ['s4:t1', { completedAt: Date.now(), current: true }],
  ])
  const pendingResolvers = []
  let abortedCount = 0
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1', reasoningEffort: 'off', multiCandidates: false },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true },
    contextReader: makeTurnsReader(turns),
    modelProvider: {
      resolveRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      previewRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      async produce({ signal }) {
        await new Promise((resolve, reject) => {
          const entry = { resolve, reject }
          pendingResolvers.push(entry)
          signal?.addEventListener('abort', () => {
            abortedCount += 1
            reject(new Error('aborted'))
          }, { once: true })
        })
        return { kind: 'raw', text: '{"suggestion":"继续下一步"}', finishKind: 'stop', route: { provider: 'mock', model: 'mock-1', source: 'fixed' }, usage: { inputTokens: 10, outputTokens: 5 } }
      },
    },
  })

  try {
    const getVer = async (sid, turnId, seq) => {
      const anchor = { sessionId: sid, branchEpoch: 'b0', turnId, completedEventSeq: seq, contextRevision: 'r1' }
      const ss = (await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_SESSION_STATE, sessionId: sid, anchor })).body.value
      return { anchor, sessionVersion: { hostId: ss.hostId, pauseRevision: ss.pauseRevision, turnRevision: ss.turnRevision } }
    }

    // 1. Start 3 concurrent tasks across s1 (auto), s2 (auto), s3 (manual)
    const v1 = await getVer('s1', 't1', 1)
    const v2 = await getVer('s2', 't1', 1)
    const v3 = await getVer('s3', 't1', 1)
    const p1 = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'r1', viewId: 'v', ...v1, expectedConfigRevision: service.revision, trigger: 'auto' })
    const p2 = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'r2', viewId: 'v', ...v2, expectedConfigRevision: service.revision, trigger: 'auto' })
    const p3 = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'r3', viewId: 'v', ...v3, expectedConfigRevision: service.revision, trigger: 'manual' })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(pendingResolvers.length, 3)

    // 2. All 3 waiters detach -> maxKeepAlive=2 enforced AT DETACH TIME, so 3rd MUST abort!
    const rel1 = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_RELEASE, requestId: 'r1' })
    const rel2 = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_RELEASE, requestId: 'r2' })
    const rel3 = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_RELEASE, requestId: 'r3' })
    assert.equal(rel1.body.value.aborted, false)
    assert.equal(rel2.body.value.aborted, false)
    assert.equal(rel3.body.value.aborted, true, '3rd waiterless keep-alive must be aborted at detach time')
    await Promise.all([p1, p2, p3])

    // 3. Manual click on s1 (same turn) MUST preempt waiterless auto keep-alive on s1 (no 'busy'!)
    const pManualS1 = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'r1-man', viewId: 'v', ...v1, expectedConfigRevision: service.revision, trigger: 'manual' })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(pendingResolvers.length, 4, 'manual click preempted waiterless auto keep-alive on s1')
    pendingResolvers[3].resolve()
    const manualRes = await pManualS1
    assert.equal(manualRes.body.result.kind, 'offer')

    // 4. invalidateSession cancels remaining keep-alive on s2 immediately
    service.invalidateSession('s2')
    await new Promise((r) => setTimeout(r, 15))
    assert.ok(abortedCount >= 3)
  } finally {
    service.dispose()
  }
})

test('Wave 5A: cacheOnly prioritizes manual over auto, survives turn-dismissed, and never pollutes events or suggestionDispatches', async () => {
  const turns = new Map([['s1:t1', { completedAt: Date.now(), current: true }]])
  let callNum = 0
  const recordedRequests = []
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1', reasoningEffort: 'off', multiCandidates: false },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true },
    contextReader: makeTurnsReader(turns),
    results: {
      recordRequest(entry) { recordedRequests.push(entry); return Promise.resolve() },
      recordOutcome() { return Promise.resolve() },
      markShown() { return Promise.resolve() },
    },
    modelProvider: {
      resolveRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      previewRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      async produce() {
        callNum += 1
        const text = callNum === 1 ? '自动建议' : '手动新建议'
        return { kind: 'raw', text: JSON.stringify({ suggestion: text }), finishKind: 'stop', route: { provider: 'mock', model: 'mock-1', source: 'fixed' }, usage: { inputTokens: 10, outputTokens: 5 } }
      },
    },
  })

  try {
    const anchor = { sessionId: 's1', branchEpoch: 'b0', turnId: 't1', completedEventSeq: 1, contextRevision: 'r1' }
    const ss1 = (await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_SESSION_STATE, sessionId: 's1', anchor })).body.value
    const ver1 = { hostId: ss1.hostId, pauseRevision: ss1.pauseRevision, turnRevision: ss1.turnRevision }

    // 1. Auto offer
    const autoOut = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'auto-1', viewId: 'v', anchor, sessionVersion: ver1, expectedConfigRevision: service.revision, trigger: 'auto' })
    assert.equal(autoOut.body.result.text, '自动建议')

    // 2. Dismiss auto offer -> state.terminal becomes 'dismissed'
    const dis = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_DISMISS, suggestionId: autoOut.body.result.suggestionId, sessionId: 's1' })
    const ver2 = { hostId: dis.body.value.sessionState.hostId, pauseRevision: dis.body.value.sessionState.pauseRevision, turnRevision: dis.body.value.sessionState.turnRevision }

    // 3. Manual offer after dismiss
    const manOut = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'man-1', viewId: 'v', anchor, sessionVersion: ver2, expectedConfigRevision: service.revision, trigger: 'manual' })
    assert.equal(manOut.body.result.text, '手动新建议')
    const countBeforePeek = recordedRequests.length

    // 4. cacheOnly peek (trigger: 'auto') MUST hydrate '手动新建议' even though terminal === 'dismissed' and NOT bloat recordedRequests!
    const peekOut = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'peek-1', viewId: 'v', anchor, sessionVersion: ver2, expectedConfigRevision: service.revision, trigger: 'auto', cacheOnly: true })
    assert.equal(peekOut.body.result.kind, 'offer')
    assert.equal(peekOut.body.result.text, '手动新建议')
    assert.equal(recordedRequests.length, countBeforePeek, 'cacheOnly peek must not write duplicate request rows')
  } finally {
    service.dispose()
  }
})

test('Wave 5A: mainPrefixStatus reads real mainPrefixSupported/sessionLogService, handleRouteTest reads prep.config.reasoningEffort & info.reasoning.efforts, sanitizeReasonCode preserves unsupported-reasoning-effort', async () => {
  assert.equal(sanitizeReasonCode('prepare-failed:unsupported-reasoning-effort:ultra'), 'unsupported-reasoning-effort')
  assert.equal(sanitizeReasonCode('timeout'), 'timeout')
  assert.equal(sanitizeReasonCode('route-unavailable'), 'route-unavailable')
  assert.equal(sanitizeReasonCode('no-route'), 'no-route')

  const service = createPredictorService({
    config: { enabled: true, modelMode: 'fixed', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off', redactSecrets: false, reuseMainPrefix: true, fakeSuggestion: '' },
    adapter: { connectionAvailable: true, configEditorAvailable: true, sessionManageable: (id) => id === 'sess-ok' },
    getHostCapabilities: () => ({ mainPrefixSupported: true, sessionLogService: false }),
    isSessionLogExcluded: () => false,
    modelProvider: {
      resolveRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      previewRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      async prepareOnly({ route }) {
        return {
          ok: true,
          route,
          config: { reasoningEffort: 'low', maxTokens: 96 },
          modelInfo: { contextWindow: 131072, reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } },
        }
      },
    },
  })

  try {
    const st = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_STATUS })
    assert.deepEqual(st.body.value.mainPrefixStatus, {
      enabled: true,
      redactOff: true,
      hostSupported: true,
      sessionLogExcluded: true,
    })

    const rt = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_ROUTE_TEST, modelMode: 'fixed', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
    assert.equal(rt.body.value.valid, true)
    assert.equal(rt.body.value.effort, 'low')
    assert.deepEqual(rt.body.value.supportedEfforts, ['off', 'low', 'high'])

    // Explicit fixed-test with empty fakeSuggestion must report invalid
    const ft = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_ROUTE_TEST, modelMode: 'fixed', provider: 'fixed-test', model: 'fixed' })
    assert.equal(ft.body.value.valid, false)
    assert.equal(ft.body.value.reason, 'no-test-suggestion-configured')

    // Invalid sessionId returns 400
    const badSid = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_ROUTE_TEST, sessionId: '../escape' })
    assert.equal(badSid.status, 400)
  } finally {
    service.dispose()
  }
})

test('Wave 5A: budget-ledger late notDispatched settle never wipes newer settled retry; session-state same-turn eviction never self-cancels', async () => {
  // 1. budget-ledger late notDispatched after newer retry already settled
  const home = await mkdtemp(join(tmpdir(), 'nmp-w5a-'))
  try {
    const ledger = createPersistentLedger({ homeDir: home, getLimits: () => ({ dailyRequestLimit: 100, dailyTokenBudget: 100000 }) })
    const r1 = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 100, maxOutputTokens: 50 }, trigger: 'auto', turnKey: 't1' })
    const r2 = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 100, maxOutputTokens: 50 }, trigger: 'auto', turnKey: 't1' })
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    // r2 finishes and settles FIRST
    await ledger.settle({ ...r2, dispatchKey: 'k1', finishKind: 'stop', usage: { inputTokens: 80, outputTokens: 10 } })
    await ledger.markShown('k1')
    // r1's late notDispatched settle runs AFTER r2 settled -> MUST NOT delete k1!
    await ledger.settle({ ...r1, dispatchKey: 'k1', notDispatched: true })
    assert.equal(ledger.hasDispatch('k1'), true, 'late notDispatched settle must not wipe newer settled retry')
    assert.equal(ledger.snapshot().reservedTokens, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }

  // 2. session-state same-turn eviction at limit=2 must NOT bump turnRevision or fire listener for incoming turn
  let listenerCalls = 0
  const state = createSessionState({ maxActiveOffers: 2 })
  state.subscribe(() => { listenerCalls += 1 })
  const s1t1 = state.snapshot('s1', 't1')
  const s2t1 = state.snapshot('s2', 't1')
  const exp = Date.now() + 60000
  assert.equal(state.registerOffer({ suggestionId: 'o1', expiresAt: exp }, 's1', 't1', s1t1, {}, 1), true)
  assert.equal(state.registerOffer({ suggestionId: 'o2', expiresAt: exp }, 's2', 't1', s2t1, {}, 1), true)
  // 3rd offer is on (s1, t1) -> evicts o1 (same turn!), MUST NOT fire listener or bump s1/t1 turnRevision!
  assert.equal(state.registerOffer({ suggestionId: 'o3', expiresAt: exp }, 's1', 't1', s1t1, {}, 1), true)
  assert.equal(listenerCalls, 0)
  assert.equal(state.snapshot('s1', 't1').turnRevision, s1t1.turnRevision)
  assert.equal(state.isOfferValid('o3', 's1'), true)
})
