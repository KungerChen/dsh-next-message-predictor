// Regression tests for Wave 2A Client hardening: B07 retry configRevision, SESSION_FRESH_MS,
// cacheOnly hydration, runningSessions switch-back, pauseAvailable stability, dismiss->predict race,
// stepPreviousCandidate, cancelInflight, composing cleanup, and error code plumbing.
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, OFFER_TTL_MS } from '../src/shared/config.js'
import { createClientRuntime } from '../src/client/controller.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeEnv(overrides = {}) {
  return {
    sessionId: 's1',
    turnId: 't5a12',
    completedEventSeq: 12,
    branchEpoch: 'v1',
    contextRevision: '10:12',
    running: false,
    hasFinalText: true,
    sessionBlank: false,
    sessionRemoved: false,
    awaitingFirstTurn: false,
    canEdit: true,
    canManageSession: true,
    draft: '',
    draftRev: 0,
    occurrencesCount: 0,
    attachmentCount: 0,
    queuedCount: 0,
    claimed: false,
    phase: 'plain',
    composing: false,
    pendingInteraction: false,
    menuOpen: false,
    windowVisible: true,
    windowFocused: true,
    focused: true,
    inputMissing: false,
    ...overrides,
  }
}

test('Wave 2A: B07 retry preserves non-zero configRevision across immediate sync() frames and succeeds', async (t) => {
  let attempts = 0
  const revision = 2876263103 // realistic FNV-1a non-zero hash
  const runtime = createClientRuntime({
    rpc: async (operation, payload) => {
      if (operation === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 0, manualOnly: true },
            configRevision: revision,
            configErrors: [],
            capabilities: { connectionFetch: true, configEditor: true },
            provider: 'mock',
          },
        }
      }
      if (operation === 'predict') {
        if (payload.cacheOnly) return { requestId: payload.requestId, anchor: payload.anchor, configRevision: revision, result: { kind: 'abstain', reason: 'cache-miss' } }
        attempts += 1
        if (attempts === 1) {
          return { requestId: payload.requestId, anchor: payload.anchor, configRevision: revision, result: { kind: 'unavailable', reason: 'busy', retryAfterMs: 30 } }
        }
        return { requestId: payload.requestId, anchor: payload.anchor, configRevision: revision, result: { kind: 'offer', suggestionId: 'sug-retry', text: '重试成功', expiresAt: Date.now() + 60000 } }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()
  const env = makeEnv()
  runtime.sync(env)
  assert.equal(runtime.predictNow().ok, true)
  // Simulate React re-rendering & calling sync() right as retry enters 'waiting'!
  await sleep(10)
  runtime.sync(env)
  await sleep(600)
  assert.equal(attempts, 2, 'retry timer must survive sync() with non-zero configRevision')
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, '重试成功')
})

test('Wave 2A: slow 4s model response is not discarded as stale-view when Host returns matching sessionVersion', async (t) => {
  let clock = 1_700_000_000_000
  const hostId = 'h1'
  const gate = Promise.withResolvers()
  const runtime = createClientRuntime({
    now: () => clock,
    requireSessionState: true,
    rpc: async (operation, payload) => {
      if (operation === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 0, manualOnly: true },
            configRevision: 42,
            configErrors: [],
            capabilities: { connectionFetch: true, sessionState: true, configEditor: true, cachePeek: true },
          },
        }
      }
      if (operation === 'session.state') {
        return { ok: true, value: { sessionId: payload.sessionId, hostId, paused: false, pauseRevision: 0, turnRevision: 0, terminal: '', stateRevision: 0 } }
      }
      if (operation === 'predict') {
        if (payload.cacheOnly) return { requestId: payload.requestId, anchor: payload.anchor, configRevision: 42, sessionVersion: { hostId, pauseRevision: 0, turnRevision: 0 }, result: { kind: 'abstain', reason: 'cache-miss' } }
        await gate.promise
        return {
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 42,
          sessionVersion: { hostId, pauseRevision: 0, turnRevision: 0 },
          result: { kind: 'offer', suggestionId: 'slow-1', text: '慢模型结果', expiresAt: clock + OFFER_TTL_MS },
        }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()
  runtime.sync(makeEnv())
  await sleep(20)
  assert.equal(runtime.predictNow().ok, true)
  await sleep(10)
  // Advance clock by 4500ms while model is generating (old SESSION_FRESH_MS=2000 would have dropped it!).
  clock += 4500
  gate.resolve()
  await sleep(20)
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, '慢模型结果')
})

test('Wave 2A: pauseAvailable stays true across turn transitions within same session; detachView resets composing; Esc cancels in-flight; Shift steps backward', async (t) => {
  const hostId = 'h1'
  const gate = Promise.withResolvers()
  const runtime = createClientRuntime({
    requireSessionState: true,
    rpc: async (operation, payload) => {
      if (operation === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 0, manualOnly: true },
            configRevision: 10,
            configErrors: [],
            capabilities: { connectionFetch: true, sessionState: true, configEditor: true, cachePeek: true },
          },
        }
      }
      if (operation === 'session.state') {
        return { ok: true, value: { sessionId: payload.sessionId, hostId, paused: false, pauseRevision: 0, turnRevision: 0, terminal: '', stateRevision: 0 } }
      }
      if (operation === 'config.set') {
        return { ok: false, error: { code: 'config-editor-unavailable', message: 'this composition cannot persist plugin config' } }
      }
      if (operation === 'predict') {
        if (payload.cacheOnly) return { requestId: payload.requestId, anchor: payload.anchor, configRevision: 10, sessionVersion: { hostId, pauseRevision: 0, turnRevision: 0 }, result: { kind: 'abstain', reason: 'cache-miss' } }
        await gate.promise
        return {
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 10,
          sessionVersion: { hostId, pauseRevision: 0, turnRevision: 0 },
          result: { kind: 'offer', suggestionId: 'ring-1', text: 'A', alternatives: ['B', 'C'], expiresAt: Date.now() + 60000 },
        }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()

  // saveConfig returns error.code (not English message) for localized lookup!
  const saved = await runtime.saveConfig({ enabled: true })
  assert.equal(saved.ok, false)
  assert.equal(saved.error, 'config-editor-unavailable')

  runtime.sync(makeEnv({ turnId: 't5a12', completedEventSeq: 12 }))
  await sleep(20)
  assert.equal(runtime.sessionStore.getSnapshot().pauseAvailable, true)
  // Moving to a new turn in the SAME session sets available=false transiently, but keeps pauseAvailable=true!
  runtime.sync(makeEnv({ turnId: 't6a15', completedEventSeq: 15, contextRevision: '12:15' }))
  assert.equal(runtime.sessionStore.getSnapshot().pauseAvailable, true)
  await sleep(20)

  // Esc cancels an in-flight prediction immediately.
  assert.equal(runtime.predictNow().ok, true)
  assert.equal(runtime.assistStore.getSnapshot().status, 'requesting')
  assert.equal(runtime.cancelInflight(), true)
  assert.equal(runtime.assistStore.getSnapshot().status, 'idle')

  // Forward and backward candidate cycling.
  gate.resolve()
  assert.equal(runtime.predictNow().ok, true)
  await sleep(20)
  assert.equal(runtime.assistStore.getSnapshot().text, 'A')
  assert.equal(runtime.stepPreviousCandidate(), true)
  assert.equal(runtime.assistStore.getSnapshot().text, 'C')
  assert.equal(runtime.stepPreviousCandidate(), true)
  assert.equal(runtime.assistStore.getSnapshot().text, 'B')

  // detachView resets composing so IME never gets stuck across session switch.
  runtime.noteComposing(true)
  assert.equal(runtime.signalsStore.getSnapshot().composing, true)
  runtime.detachView('s1')
  assert.equal(runtime.signalsStore.getSnapshot().composing, false)
})

test('Wave 2A: cacheOnly Host peek hydrates offer finished in background when switching back to a session', async (t) => {
  const hostId = 'h1'
  const calls = []
  const runtime = createClientRuntime({
    requireSessionState: true,
    rpc: async (operation, payload) => {
      calls.push({ operation, payload })
      if (operation === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 0, manualOnly: true },
            configRevision: 7,
            configErrors: [],
            capabilities: { connectionFetch: true, sessionState: true, configEditor: true, cachePeek: true },
          },
        }
      }
      if (operation === 'session.state') {
        return { ok: true, value: { sessionId: payload.sessionId, hostId, paused: false, pauseRevision: 0, turnRevision: 0, terminal: '', stateRevision: 0 } }
      }
      if (operation === 'predict' && payload.cacheOnly === true) {
        return {
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 7,
          sessionVersion: { hostId, pauseRevision: 0, turnRevision: 0 },
          result: { kind: 'offer', suggestionId: 'bg-1', text: '后台已完成预测', expiresAt: Date.now() + 60000 },
        }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()
  runtime.sync(makeEnv({ sessionId: 's1', turnId: 't5a12', completedEventSeq: 12 }))
  await sleep(30)
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, '后台已完成预测')
  assert.equal(calls.filter((c) => c.operation === 'predict' && c.payload.cacheOnly === true).length, 1)
})
