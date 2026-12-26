// Regression tests for hot-reload singleton upgrades and session-switch offer preservation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG, OFFER_TTL_MS } from '../src/shared/config.js'
import { createClientRuntime } from '../src/client/controller.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createSessionState, sessionStateForHost, upgradeSessionState } from '../src/host/session-state.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('hot-reload: 0.8.0 sessionState singleton without isOfferValid upgrades cleanly and never fails 2nd manual click', async (t) => {
  let clock = Date.now()
  const base = createSessionState({ now: () => clock })
  // Simulate a 0.8.0 singleton inherited across hot-reload (no isOfferValid / activeOfferCount).
  const legacy = {
    snapshot: base.snapshot,
    resumedAt: base.resumedAt,
    changePause: base.changePause,
    registerOffer: base.registerOffer,
    sendableOffer: base.sendableOffer,
    claimSend: base.claimSend,
    finishOffer: base.finishOffer,
    subscribe: base.subscribe,
  }
  // Preserve existing pause state from before hot-reload.
  const initSnap = legacy.snapshot('s1', '')
  legacy.changePause('s1', '', true, initSnap.hostId, 0)
  legacy.changePause('s1', '', false, initSnap.hostId, 1)

  const profileDir = join(tmpdir(), `nmp-hot-reload-test-${Date.now()}`)
  const sym = Symbol.for('dsh-next-message-predictor.session-stores.v1')
  const stores = globalThis[sym] ??= { profiles: new Map(), connections: new WeakMap() }
  stores.profiles.set(profileDir, legacy)
  t.after(() => stores.profiles.delete(profileDir))

  const upgraded = sessionStateForHost({}, profileDir)
  assert.equal(upgraded, legacy, 'preserves the same singleton identity and hostId')
  assert.equal(typeof upgraded.isOfferValid, 'function')
  assert.equal(typeof upgraded.activeOfferCount, 'function')
  assert.equal(upgraded.snapshot('s1', '').pauseRevision, 2, 'keeps pre-reload pauseRevision')

  let modelCalls = 0
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'main', multiCandidates: false },
    adapter: { connectionAvailable: true, sessionKnown: () => true },
    sessionState: upgraded,
    now: () => clock,
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: clock - 100 }),
      read: async () => ({
        ok: true,
        source: 'memory',
        messages: [{ role: 'user', text: '帮我查一下' }, { role: 'assistant', text: '已经查好了，接下来要做哪一步？' }],
        fullMessages: [{ role: 'user', text: '帮我查一下' }, { role: 'assistant', text: '已经查好了，接下来要做哪一步？' }],
        input: '用户: 帮我查一下\n助手: 已经查好了，接下来要做哪一步？',
        codePoints: 40,
        estimatedTokens: 30,
        truncated: false,
        redactions: 0,
        constraints: { evidenceStatus: 'readable' },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-flash', source: 'main' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-flash', source: 'main' }),
      prepareOnly: async ({ route }) => ({ ok: true, route, config: { maxTokens: 128 }, modelInfo: { contextWindow: 32000 } }),
      produce: async ({ route }) => {
        modelCalls += 1
        return {
          kind: 'raw',
          text: JSON.stringify({ suggestions: [`建议方案${modelCalls}`] }),
          route,
          finishKind: 'stop',
          usage: { inputTokens: 30, outputTokens: 12 },
        }
      },
    },
  })
  t.after(service.dispose)

  const anchor = { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' }
  const snap = upgraded.snapshot('s1', 'v1\u00002')
  // 1st, 2nd, and 3rd manual clicks on the SAME turn must all succeed (no internal-error!).
  const r1 = await service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'm1', viewId: 'v1', anchor, trigger: 'manual', attempt: 0, sessionVersion: snap })
  assert.equal(r1.body.result.kind, 'offer')
  assert.equal(r1.body.result.text, '建议方案1')
  assert.equal(upgraded.isOfferValid(r1.body.result.suggestionId), true)

  const r2 = await service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'm2', viewId: 'v1', anchor, trigger: 'manual', attempt: 1, sessionVersion: snap })
  assert.equal(r2.body.result.kind, 'offer', `2nd manual click failed: ${JSON.stringify(r2.body.result)}`)
  assert.equal(r2.body.result.text, '建议方案2')

  const r3 = await service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'm3', viewId: 'v1', anchor, trigger: 'manual', attempt: 2, sessionVersion: snap })
  assert.equal(r3.body.result.kind, 'offer', `3rd manual click failed: ${JSON.stringify(r3.body.result)}`)
  assert.equal(r3.body.result.text, '建议方案3')
  assert.equal(modelCalls, 3)

  // Upgraded isOfferValid still enforces expiry and pause.
  const upgradedWithClock = upgradeSessionState({
    snapshot: base.snapshot,
    registerOffer: base.registerOffer,
  }, { now: () => clock })
  upgradedWithClock.registerOffer({ suggestionId: 'exp-1', expiresAt: clock + 1000 }, 's1', 'v1\u00002', snap)
  assert.equal(upgradedWithClock.isOfferValid('exp-1'), true)
  clock += 1000
  assert.equal(upgradedWithClock.isOfferValid('exp-1'), false)
})

test('hot-reload: 0.8.0 sharedResultsStore without recordedCalls and legacy pending entry upgrades cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-results-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'next-message-predictor', 'events.jsonl')
  const sym = Symbol.for('dsh-next-message-predictor.results-stores.v1')
  const stores = globalThis[sym] instanceof Map ? globalThis[sym] : (globalThis[sym] = new Map())
  // Simulate 0.8.0 shared store (no recordedCalls, pending entry without shownIndices/firstShownCandidate).
  const legacyPending = new Map([
    ['legacy-sug', { hash: 'abcdef0123456789', ring: [{ text: '继续', source: 'model' }], sessionId: 's1', turnKey: 'k1', at: Date.now(), shown: false, disposition: null, accepted: null, matched: false }],
  ])
  stores.set(filePath, {
    pending: legacyPending,
    bytes: -1,
    writeCount: 0,
    summaryCache: null,
    queue: Promise.resolve(),
    lastCleanup: 0,
    initialized: false,
    rotateFailed: false,
    rotateFailures: 0,
    lastRotateFailureLog: 0,
  })
  t.after(() => stores.delete(filePath))

  const log = createResultsLog({ homeDir: dir, shareWithinProcess: true })
  await log.recordCall({
    callId: 'call-after-reload-1',
    turnKey: 'k1',
    trigger: 'manual',
    route: { provider: 'mock', model: 'mock-flash' },
    outcome: 'raw',
    latencyMs: 120,
    usage: { inputTokens: 100, outputTokens: 20 },
  })
  await log.markShown('legacy-sug', { index: 0, source: 'model', evidence: 'measured' })
  const text = await readFile(filePath, 'utf8')
  const rows = text.trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(rows.some((r) => r.kind === 'call' && r.provider === 'mock'), 'recordCall must write call record after hot-reload')
  assert.ok(rows.some((r) => r.kind === 'level' && r.event === 'shown' && r.ev === 'measured'), 'markShown must work on legacy pending entry')
})

test('hot-reload: legacy shared ledger store backfills reserveBackups and modelPaused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-ledger-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'next-message-predictor', 'ledger.json')
  const sym = Symbol.for('dsh-next-message-predictor.ledger-stores.v2')
  const stores = globalThis[sym] instanceof Map ? globalThis[sym] : (globalThis[sym] = new Map())
  stores.set(filePath, {
    state: { schemaVersion: 2, dispatches: {}, turns: {}, budgetDays: {}, updatedAt: 0 },
    loaded: true,
    loadPromise: null,
    mutations: Promise.resolve(),
    loadState: 'ok',
    loadError: '',
  })
  t.after(() => stores.delete(filePath))

  const ledger = createPersistentLedger({ homeDir: dir, shareWithinProcess: true })
  const res = await ledger.reserve({
    dispatchKey: 'd1',
    turnKey: 't1',
    trigger: 'manual',
    estimate: { inputTokens: 100, maxOutputTokens: 50 },
    provider: 'mock',
    model: 'mock-flash',
    configRevision: 1,
  })
  assert.equal(res.ok, true)
  const settled = await ledger.settle({ ...res, dispatchKey: 'd1', notDispatched: true })
  assert.equal(settled, true)
})

function makeCoordinatedFixture({ pauseRevision = 0, failNextState = false } = {}) {
  const calls = []
  let clock = 1_700_000_000_000
  const hostId = 'host-1'
  const sessions = {
    s1: { paused: false, pauseRevision, turnRevision: 0, terminal: '', stateRevision: pauseRevision },
    s2: { paused: false, pauseRevision: 0, turnRevision: 0, terminal: '', stateRevision: 0 },
  }
  let failStateOnce = failNextState
  let serial = 0
  const runtime = createClientRuntime({
    now: () => clock,
    requireSessionState: true,
    rpc: async (operation, payload) => {
      calls.push({ operation, payload })
      if (operation === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 0, manualOnly: true },
            configRevision: 1,
            configErrors: [],
            capabilities: { connectionFetch: true, sessionState: true, configEditor: true },
            diagnostics: { counters: {} },
            provider: 'mock',
          },
        }
      }
      if (operation === 'session.state') {
        if (failStateOnce) {
          failStateOnce = false
          throw new Error('timeout')
        }
        const s = sessions[payload.sessionId] ?? { paused: false, pauseRevision: 0, turnRevision: 0, terminal: '', stateRevision: 0 }
        return { ok: true, value: { sessionId: payload.sessionId, hostId, ...s } }
      }
      if (operation === 'predict') {
        serial += 1
        const s = sessions[payload.anchor.sessionId]
        return {
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 1,
          sessionVersion: { hostId, pauseRevision: s.pauseRevision, turnRevision: s.turnRevision },
          result: { kind: 'offer', suggestionId: `sug-${serial}`, text: `预测建议-${serial}`, expiresAt: clock + OFFER_TTL_MS },
        }
      }
      return { ok: true, value: {} }
    },
  })
  return {
    runtime,
    calls,
    sessions,
    advance: (ms) => { clock += ms },
    failNextStateOnce: () => { failStateOnce = true },
  }
}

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

test('session switch: coordinated offer survives switch-back even when pauseRevision > 0, history hydrates progressively, and nodes.length drifts', async (t) => {
  const f = makeCoordinatedFixture({ pauseRevision: 4 })
  t.after(() => f.runtime.dispose())
  await f.runtime.loadStatus()

  const envA = makeEnv({ sessionId: 's1', turnId: 't5a12', completedEventSeq: 12, contextRevision: '10:12' })
  const envB = makeEnv({ sessionId: 's2', turnId: 't2a4', completedEventSeq: 4, contextRevision: '4:4' })

  f.runtime.sync(envA)
  await sleep(20)
  assert.equal(f.runtime.predictNow().ok, true)
  await sleep(20)
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(f.runtime.assistStore.getSnapshot().text, '预测建议-1')

  // Leave Session A -> Session B.
  f.runtime.detachView('s1')
  f.runtime.sync(envB)
  await sleep(20)
  assert.notEqual(f.runtime.assistStore.getSnapshot().text, '预测建议-1')

  // Return to Session A with realistic multi-frame hydration:
  // 1) Empty nodes (turnId: ''), 2) earlier turn (completedEventSeq: 6), 3) final turn with nodes.length drifted (9:12 instead of 10:12).
  f.runtime.detachView('s2')
  f.runtime.sync(makeEnv({ sessionId: 's1', turnId: '', completedEventSeq: 0, contextRevision: '0:0', hasFinalText: false }))
  await sleep(15)
  f.runtime.sync(makeEnv({ sessionId: 's1', turnId: 't2a6', completedEventSeq: 6, contextRevision: '5:6' }))
  await sleep(15)
  f.runtime.sync(makeEnv({ sessionId: 's1', turnId: 't5a12', completedEventSeq: 12, contextRevision: '9:12', draftRev: 2 }))
  await sleep(25)

  const state = f.runtime.assistStore.getSnapshot()
  assert.equal(state.status, 'offered', 'cached offer must restore after session switch with pauseRevision > 0 and progressive hydration')
  assert.equal(state.text, '预测建议-1')
  assert.equal(state.offerDraftRev, 2)
  assert.equal(f.calls.filter((c) => c.operation === 'predict').length, 1, 'no duplicate model request')
  assert.equal(f.calls.filter((c) => c.operation === 'outcome' && c.payload.event === 'closed').length, 0, 'no spurious closed outcome')
})

test('session switch: transient nodes=[] frame before unmount and empty draftRev bump do not destroy or close the offer', async (t) => {
  const f = makeCoordinatedFixture({ pauseRevision: 0 })
  t.after(() => f.runtime.dispose())
  await f.runtime.loadStatus()

  const envA = makeEnv({ sessionId: 's1', turnId: 't5a12', completedEventSeq: 12, contextRevision: '10:12', draftRev: 0 })
  f.runtime.sync(envA)
  await sleep(20)
  assert.equal(f.runtime.predictNow().ok, true)
  await sleep(20)
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'offered')

  // Empty draftRev bump (e.g. composer normalized empty draft) must keep offer alive.
  f.runtime.sync(makeEnv({ ...envA, draftRev: 1 }))
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(f.runtime.assistStore.getSnapshot().offerDraftRev, 1)

  // Transient nodes=[] before sessionId changes to s2 must save offer instead of reporting closed.
  f.runtime.sync(makeEnv({ ...envA, turnId: '', completedEventSeq: 0, contextRevision: '0:0', hasFinalText: false }))
  f.runtime.detachView('s1')
  f.runtime.sync(makeEnv({ sessionId: 's2', turnId: 't1a2', completedEventSeq: 2, contextRevision: '2:2' }))
  await sleep(20)

  // Switch back to s1 -> offer restores!
  f.runtime.detachView('s2')
  f.runtime.sync(makeEnv({ ...envA, draftRev: 0 }))
  await sleep(25)
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(f.runtime.assistStore.getSnapshot().text, '预测建议-1')
  assert.equal(f.calls.filter((c) => c.operation === 'outcome' && c.payload.event === 'closed').length, 0)
})

test('session switch: transient session-state-unavailable recovers offer when Host confirms unchanged version, but drops it if paused', async (t) => {
  const f = makeCoordinatedFixture({ pauseRevision: 2 })
  t.after(() => f.runtime.dispose())
  await f.runtime.loadStatus()

  const envA = makeEnv({ sessionId: 's1' })
  f.runtime.sync(envA)
  await sleep(20)
  assert.equal(f.runtime.predictNow().ok, true)
  await sleep(20)
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'offered')

  // Transient RPC timeout on refreshSessionState hides offer safely without losing cache.
  f.failNextStateOnce()
  await f.runtime.refreshSessionState()
  assert.notEqual(f.runtime.assistStore.getSnapshot().status, 'offered', 'must hide while uncoordinated')

  // Next successful poll with identical pauseRevision restores the offer!
  await f.runtime.refreshSessionState()
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(f.runtime.assistStore.getSnapshot().text, '预测建议-1')

  // If Host paused in the meantime, offer must NOT restore.
  f.sessions.s1.paused = true
  f.sessions.s1.pauseRevision = 3
  f.sessions.s1.stateRevision = 3
  await f.runtime.refreshSessionState()
  assert.equal(f.runtime.assistStore.getSnapshot().status, 'paused')
})
