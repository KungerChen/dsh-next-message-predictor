import test from 'node:test'
import assert from 'node:assert/strict'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createClientRuntime } from '../src/client/controller.js'
import { SCHEMA_VERSION } from '../src/shared/config.js'
import {
  OPERATION_PREDICT,
  OPERATION_RELEASE,
  OPERATION_ROUTE_TEST,
  OPERATION_SESSION_STATE,
  OPERATION_STATUS,
} from '../src/shared/protocol.js'

function makeContextReader(turns) {
  return {
    async verifyAnchor(anchor) {
      const turn = turns.get(`${anchor.sessionId}:${anchor.turnId}`)
      if (!turn) return { ok: false, reason: 'turn-not-completed' }
      return {
        ok: true,
        completedAt: turn.completedAt ?? Date.now(),
        isCurrent: () => turn.current !== false,
      }
    },
    async read(anchor) {
      return {
        ok: true,
        source: 'memory',
        messages: [
          { role: 'user', text: 'Please check the tests.' },
          { role: 'assistant', text: 'All unit tests passed.' },
        ],
        totalCodePoints: 45,
        estimatedTokens: 20,
        truncated: false,
        redactions: 0,
        sessionSelection: { provider: 'session-prov', model: 'session-model' },
        turnFacts: '',
        finalAssistantText: 'All unit tests passed.',
        evidenceStatus: 'readable',
      }
    },
    async habitPhrases() {
      return []
    },
  }
}

test('Wave 4: OPERATION_ROUTE_TEST verifies unsaved drafts, reports context/efforts, handles fallback, and touches zero ledger', async () => {
  let ledgerReserveCalls = 0
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'fixed', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off', redactSecrets: false, reuseMainPrefix: true },
    adapter: { connectionAvailable: true, configEditorAvailable: true },
    getHostCapabilities: () => ({ supported: true }),
    isSessionLogExcluded: () => true,
    getSession: (id) => id === 'sess-1' ? { requestContext: () => ({ provider: 'sess-prov', model: 'sess-fast' }) } : undefined,
    ledger: {
      reserve() { ledgerReserveCalls += 1; return { ok: true } },
      snapshot: () => ({ requests: 0, dailyRequestLimit: 200, dailyTokenBudget: 500000 }),
    },
    modelProvider: {
      resolveRoute(cfg, sel) {
        if (cfg.modelMode === 'session') {
          if (!sel) return { ok: false, reason: 'no-route:no-session-selection' }
          return { ok: true, provider: sel.provider, model: sel.model, source: 'session' }
        }
        return { ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }
      },
      previewRoute(cfg) {
        return { ok: true, provider: cfg.provider || 'def-prov', model: cfg.model || 'def-model', source: cfg.modelMode === 'session' ? 'default' : 'fixed' }
      },
      async prepareOnly({ route, config }) {
        if (route.provider === 'bad-prov') {
          return { ok: false, reason: 'prepare-failed:provider-not-found' }
        }
        if (route.provider === 'fallback-prov') {
          return {
            ok: true,
            route: { provider: 'sess-prov', model: 'sess-fast', source: 'fallback-session' },
            effort: 'low',
            modelInfo: { contextWindow: 131072, reasoningEfforts: ['off', 'low', 'high'] },
          }
        }
        return {
          ok: true,
          route,
          effort: config.reasoningEffort || 'off',
          modelInfo: { contextWindow: 65536, reasoningEfforts: ['off', 'low'] },
        }
      },
    },
  })

  try {
    // 1. status exposes routeTest capability and mainPrefixStatus
    const st = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_STATUS })
    assert.equal(st.body.value.capabilities.routeTest, true)
    assert.deepEqual(st.body.value.mainPrefixStatus, {
      enabled: true,
      redactOff: true,
      hostSupported: true,
      sessionLogExcluded: true,
    })

    // 2. Valid unsaved draft
    const okRes = await service.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_ROUTE_TEST,
      modelMode: 'fixed',
      provider: 'custom-prov',
      model: 'custom-fast',
      reasoningEffort: 'off',
    })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.body.ok, true)
    assert.equal(okRes.body.value.valid, true)
    assert.equal(okRes.body.value.provider, 'custom-prov')
    assert.equal(okRes.body.value.contextWindow, 65536)
    assert.deepEqual(okRes.body.value.supportedEfforts, ['off', 'low'])

    // 3. Fallback route
    const fbRes = await service.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_ROUTE_TEST,
      modelMode: 'fixed',
      provider: 'fallback-prov',
      model: 'missing-model',
      sessionId: 'sess-1',
    })
    assert.equal(fbRes.body.value.valid, true)
    assert.equal(fbRes.body.value.source, 'fallback-session')
    assert.equal(fbRes.body.value.provider, 'sess-prov')

    // 4. Failing route
    const badRes = await service.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_ROUTE_TEST,
      modelMode: 'fixed',
      provider: 'bad-prov',
      model: 'nope',
    })
    assert.equal(badRes.body.value.valid, false)
    assert.match(badRes.body.value.reason, /prepare-failed/)

    // 5. Invalid config field value returns 400
    const invalidRes = await service.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_ROUTE_TEST,
      modelMode: 'bogus-mode',
    })
    assert.equal(invalidRes.status, 400)
    assert.equal(invalidRes.body.error.code, 'invalid-config')

    // 6. Zero ledger touches
    assert.equal(ledgerReserveCalls, 0)
  } finally {
    service.dispose()
  }
})

test('Wave 4: manual prediction survives brief session switch via keepAliveOnLastWaiter and hydrates via cacheOnly peek', async () => {
  const turns = new Map([['s1:t1', { completedAt: Date.now(), current: true }]])
  let releaseModel
  let modelCalls = 0
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1', reasoningEffort: 'off', multiCandidates: false },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true },
    contextReader: makeContextReader(turns),
    modelProvider: {
      resolveRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      previewRoute: (cfg) => ({ ok: true, provider: cfg.provider, model: cfg.model, source: 'fixed' }),
      async produce({ signal }) {
        modelCalls += 1
        await new Promise((resolve, reject) => {
          releaseModel = resolve
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return {
          kind: 'raw',
          text: '{"suggestion":"检查构建产物"}',
          finishKind: 'stop',
          route: { provider: 'mock', model: 'mock-1', source: 'fixed' },
          usage: { inputTokens: 10, outputTokens: 5 },
        }
      },
    },
  })

  try {
    const anchor = { sessionId: 's1', branchEpoch: 'b0', turnId: 't1', completedEventSeq: 2, contextRevision: 'r1' }
    const ss = (await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_SESSION_STATE, sessionId: 's1', anchor })).body.value
    const sessionVersion = { hostId: ss.hostId, pauseRevision: ss.pauseRevision, turnRevision: ss.turnRevision }

    // 1. Start manual prediction
    const manualPromise = service.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_PREDICT,
      requestId: 'req-manual-1',
      viewId: 'v1',
      anchor,
      expectedConfigRevision: service.revision,
      sessionVersion,
      trigger: 'manual',
    })
    // Wait a tick for produce() to start and set keepAliveOnLastWaiter
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(modelCalls, 1)

    // 2. User switches away -> client sends RELEASE for req-manual-1
    const rel = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_RELEASE, requestId: 'req-manual-1' })
    assert.equal(rel.body.value.aborted, false, 'dispatched manual call must stay alive in background')
    const manualOut = await manualPromise
    assert.equal(manualOut.body.result.reason, 'cancelled')

    // 3. User switches back while manual call is STILL running -> cacheOnly peek attaches as waiter!
    const peekPromise = service.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_PREDICT,
      requestId: 'req-peek-1',
      viewId: 'v1',
      anchor,
      expectedConfigRevision: service.revision,
      sessionVersion,
      trigger: 'auto',
      cacheOnly: true,
    })
    await new Promise((r) => setTimeout(r, 10))
    releaseModel()
    const peekOut = await peekPromise
    assert.equal(peekOut.body.result.kind, 'offer')
    assert.equal(peekOut.body.result.text, '检查构建产物')
    assert.equal(modelCalls, 1, 'must reuse in-flight manual prediction with zero extra model calls')
  } finally {
    service.dispose()
  }
})

test('Wave 4: client preserves armed completion across immediate session switch and reports nextAnotherMode accurately', async () => {
  const rpcCalls = []
  let resolvePredict
  const runtime = createClientRuntime({
    requireSessionState: false,
    rpc: async (op, payload) => {
      rpcCalls.push({ op, payload })
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { enabled: true, manualOnly: false, triggerDelayMs: 0, manualLimit: 2 },
            configRevision: 7,
            capabilities: { connectionFetch: true, cachePeek: true, routeTest: true },
            version: '0.9.1',
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        if (payload.cacheOnly) {
          return {
            ok: true,
            requestId: payload.requestId,
            configRevision: 7,
            anchor: payload.anchor,
            result: { kind: 'abstain', reason: 'cache-miss' },
          }
        }
        return {
          ok: true,
          requestId: payload.requestId,
          configRevision: 7,
          anchor: payload.anchor,
          result: {
            kind: 'offer',
            suggestionId: 's-1',
            text: '第一条建议',
            alternatives: ['第二条建议'],
            expiresAt: Date.now() + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })

  try {
    await runtime.loadStatus()
    const baseEnv = {
      sessionId: 'sess-A',
      branchEpoch: 'b0',
      turnId: 't1',
      completedEventSeq: 1,
      contextRevision: 'c1',
      draft: '',
      draftRev: 1,
      running: true,
      hasFinalText: false,
      canEdit: true,
      windowVisible: true,
      focused: true,
      windowFocused: true,
      phase: 'plain',
    }
    // 1. Session A is running
    runtime.sync(baseEnv)
    // 2. Session A finishes turn t2 while window is momentarily unfocused (or debounce waiting)
    runtime.sync({ ...baseEnv, turnId: 't2', completedEventSeq: 2, running: false, hasFinalText: true, phase: 'plain', windowFocused: false })
    assert.equal(runtime.assistStore.getSnapshot().status, 'idle')

    // 3. User switches to Session B before focusing back
    runtime.sync({ ...baseEnv, sessionId: 'sess-B', turnId: 'tb1', completedEventSeq: 1, running: false, hasFinalText: true, phase: 'plain' })

    // 4. User switches back to Session A (now focused) -> preserved pending completion triggers auto prediction!
    runtime.sync({ ...baseEnv, turnId: 't2', completedEventSeq: 2, running: false, hasFinalText: true, phase: 'plain', windowFocused: true })
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
    assert.equal(runtime.assistStore.getSnapshot().text, '第一条建议')
    // Candidate 1 of 2 -> nextAnotherMode is 'local'
    assert.equal(runtime.nextAnotherMode(), 'local')
    runtime.predictNow()
    assert.equal(runtime.assistStore.getSnapshot().text, '第二条建议')
    // Candidate 2 of 2, used manual = 0 < limit 2 -> nextAnotherMode is 'model'
    assert.equal(runtime.nextAnotherMode(), 'model')
  } finally {
    runtime.dispose()
  }
})
