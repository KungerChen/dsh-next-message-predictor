import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSessionState, upgradeSessionState } from '../src/host/session-state.js'
import { apply as applyHostPlugin } from '../src/host/index.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { copyFileWithRetry } from '../src/host/atomic-json.js'
import { applyBuildUpdate } from '../src/host/build-integrity.js'
import {
  OPERATION_PREDICT,
  OPERATION_ROUTE_TEST,
} from '../src/shared/protocol.js'
import { normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'

const FIXED_NOW = Date.parse('2026-12-27T12:00:00.000Z')

test('Wave 13C P1-1: upgradeSessionState blocks pre-reload 0.8.0 offer re-registration after invalidateSessionOffers and cleans tracked on accept', () => {
  let clock = FIXED_NOW
  const full = createSessionState({ now: () => clock })
  // Strip post-0.8.0 methods to simulate a real 0.8.0 hot-reload singleton.
  const legacy = {
    snapshot: full.snapshot,
    resumedAt: full.resumedAt,
    changePause: full.changePause,
    registerOffer: full.registerOffer,
    sendableOffer: full.sendableOffer,
    claimSend: full.claimSend,
    finishOffer: full.finishOffer,
    subscribe: full.subscribe,
  }
  const snap0 = legacy.snapshot('s1', 't1')
  const anchor1 = { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 0, contextRevision: 1 }
  assert.equal(legacy.registerOffer({ suggestionId: 'offer-pre', expiresAt: clock + 60000 }, 's1', 't1', snap0, anchor1, 1), true)

  // Hot-reload upgrade
  const upgraded = upgradeSessionState(legacy, { now: () => clock })
  upgraded.invalidateSessionOffers('s1')

  // Pre-reload offer-pre must NOT be resurrected into the new epoch!
  assert.equal(upgraded.registerOffer({ suggestionId: 'offer-pre', expiresAt: clock + 60000 }, 's1', 't1', snap0, anchor1, 1), false)
  assert.equal(upgraded.isOfferValid('offer-pre', 's1'), false)

  // Brand-new offer-post registers cleanly and is removed from tracked on accept
  const anchor2 = { sessionId: 's1', turnId: 't2', completedEventSeq: 4, branchEpoch: 0, contextRevision: 2 }
  const snap2 = upgraded.snapshot('s1', 't2')
  assert.equal(upgraded.registerOffer({ suggestionId: 'offer-post', expiresAt: clock + 60000 }, 's1', 't2', snap2, anchor2, 1), true)
  assert.equal(upgraded.activeOfferCount(), 1)
  assert.equal(upgraded.isOfferValid('offer-post', 's1'), true)

  const finished = upgraded.finishOffer('offer-post', 's1', 'accepted')
  assert.ok(finished !== null)
  assert.equal(upgraded.activeOfferCount(), 0)
})

test('Wave 13C P1-2: post-prepareOnly invalidation aborts before ledger.reserve, and fiber dispose blocks late exclusion/prewarm', async () => {
  // Part A: post-prepareOnly invalidation
  let current = true
  let reserveCalls = 0
  let produceCalls = 0
  let releasePrepare
  const prepareGate = new Promise((resolve) => { releasePrepare = resolve })

  const service = createPredictorService({
    config: normalizeConfig({ enabled: true, modelMode: 'fixed', provider: 'mock', model: 'm1' }).config,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: false,
      sessionKnown: () => true,
      sessionManageable: () => true,
    },
    contextReader: {
      verifyAnchor: async (anchor) => ({ ok: true, completedAt: FIXED_NOW, isCurrent: () => current, anchor }),
      read: async () => ({
        ok: true,
        source: 'live',
        messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }],
        fullMessages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }],
        input: 'U: hi\nA: ok',
        codePoints: 12,
        estimatedTokens: 10,
        conversationLanguage: 'en',
        constraints: { evidenceStatus: 'readable' },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      prepareOnly: async () => {
        await prepareGate
        return { ok: true, prepared: { stream: async function* () {} }, route: { provider: 'mock', model: 'm1', source: 'fixed' }, config: { maxTokens: 128 }, modelInfo: { contextWindow: 8192 } }
      },
      produce: async () => {
        produceCalls += 1
        return { kind: 'raw', text: '{"suggestion":"ok"}', finishKind: 'stop', dispatched: true }
      },
    },
    ledger: {
      ensureLoaded: async () => {},
      hasDispatch: () => false,
      turnCredit: () => true,
      usedTokensToday: () => 0,
      snapshot: () => ({ usedTokens: 0, modelPaused: false }),
      reserve: async () => { reserveCalls += 1; return { ok: true, reservationId: 'r1', reservedTokens: 100 } },
      settle: async () => true,
    },
    sessionState: createSessionState({ now: () => FIXED_NOW }),
    now: () => FIXED_NOW,
  })

  const anchor = { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'rev1' }
  const reqPromise = service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-prep-stale-1',
    viewId: 'v1',
    trigger: 'auto',
    attempt: 0,
    anchor,
  })
  await new Promise((r) => setTimeout(r, 20))
  current = false
  releasePrepare()
  const res = await reqPromise
  assert.equal(res.status, 200)
  assert.equal(res.body.result.kind, 'stale')
  assert.equal(reserveCalls, 0, 'must not touch ledger.reserve after prepareOnly invalidation')
  assert.equal(produceCalls, 0)
  service.dispose()

  // Part B: host fiber dispose prevents late prewarm firing after 50ms
  const listeners = new Map()
  const cleanups = []
  let exclusionRegistrations = 0
  let sessionQueryReads = 0
  const fakeCtx = {
    get(name) {
      if (name === 'connection') return { fetch: { register: () => () => {} } }
      if (name === 'sessionLogDeepSeek') return { registerExclusion: () => { exclusionRegistrations += 1; return () => {} } }
      if (name === 'sessionQuery') return { readSurface: async () => { sessionQueryReads += 1; return null } }
      if (name === 'sessions') return { get: () => ({ id: 's-disp', header: { origin: 'user' } }) }
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }
  applyHostPlugin(fakeCtx, { enabled: true, modelMode: 'fixed', provider: 'mock', model: 'm1' })
  assert.equal(exclusionRegistrations, 1)
  // Trigger turn/end -> schedules 50ms prewarm timer, then immediately dispose all effects
  for (const fn of listeners.get('session/event') ?? []) {
    fn({ id: 's-disp' }, { type: 'turn/end', seq: 5, data: { turnId: 't5', reason: { kind: 'completed' } } })
  }
  for (const cleanup of cleanups) cleanup()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(sessionQueryReads, 0, 'disposed fiber must not fire prewarm timer')
})

test('Wave 13C P1-3: request-id-reused across concurrent productions returns 400 and never poisons requestMemory', async () => {
  let releaseProd1
  const prod1Gate = new Promise((resolve) => { releaseProd1 = resolve })
  const service = createPredictorService({
    config: normalizeConfig({ enabled: true, modelMode: 'fixed', provider: 'mock', model: 'm1' }).config,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: false,
      sessionKnown: () => true,
      sessionManageable: () => true,
    },
    contextReader: {
      verifyAnchor: async (anchor) => ({ ok: true, completedAt: FIXED_NOW, isCurrent: () => true, anchor }),
      read: async () => ({
        ok: true,
        source: 'live',
        messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }],
        fullMessages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }],
        input: 'U: hi\nA: ok',
        codePoints: 12,
        estimatedTokens: 10,
        conversationLanguage: 'en',
        constraints: { evidenceStatus: 'readable' },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      produce: async () => {
        await prod1Gate
        return { kind: 'raw', text: '{"suggestion":"run tests"}', finishKind: 'stop', dispatched: true }
      },
    },
    sessionState: createSessionState({ now: () => FIXED_NOW }),
    now: () => FIXED_NOW,
  })

  const anchorA = { sessionId: 'sA', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'rev1' }
  const anchorB = { sessionId: 'sB', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'rev1' }
  const p1 = service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'dup-req-id',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchorA,
  })
  await new Promise((r) => setTimeout(r, 15))
  const resDup = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'dup-req-id',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchorB,
  })
  assert.equal(resDup.status, 400)
  assert.equal(resDup.body.error.code, 'request-id-reused')

  releaseProd1()
  const res1 = await p1
  assert.equal(res1.status, 200)
  assert.equal(res1.body.result.kind, 'offer')
  assert.equal(res1.body.result.text, 'run tests')
  service.dispose()
})

test('Wave 13C P2-1: model-provider preserves usage on clean tool-calls finish, returns cancelled on aborted prepareOnly, and fail-fasts leading whitespace DoS', async () => {
  // 1) Clean finishKind: 'tool-calls' keeps authoritative usage
  const mp1 = createModelProvider({
    getLlm: () => ({
      prepareCall: async (opts) => ({
        config: { maxTokens: opts.maxTokens },
        stream: async function* () {
          yield { type: 'tool-call', name: 'bash', args: '{}' }
          yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 18 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        },
      }),
    }),
  })
  const outTool = await mp1.produce({
    input: 'test',
    config: { maxOutputTokens: 128 },
    route: { ok: true, provider: 'p1', model: 'm1', source: 'fixed' },
  })
  assert.equal(outTool.kind, 'abstain')
  assert.equal(outTool.reason, 'tool-call-in-prediction')
  assert.deepEqual(outTool.usage, { inputTokens: 120, outputTokens: 18 })
  assert.equal(outTool.partialUsage, undefined)

  // 2) prepareOnly catches AbortError and returns cancelled
  const ac = new AbortController()
  const mp2 = createModelProvider({
    getLlm: () => ({
      prepareCall: async (_opts, sig) => {
        ac.abort()
        if (sig?.aborted) throw new Error('DOMException: AbortError')
        return null
      },
    }),
  })
  const prepRes = await mp2.prepareOnly({
    route: { ok: true, provider: 'p1', model: 'm1', source: 'fixed' },
    config: { maxOutputTokens: 128 },
    signal: ac.signal,
  })
  assert.equal(prepRes.ok, false)
  assert.equal(prepRes.reason, 'cancelled')

  // 3) Leading whitespace > 128 chars fails fast without scanning full stream
  let yielded = 0
  const mp3 = createModelProvider({
    getLlm: () => ({
      prepareCall: async (opts) => ({
        config: { maxTokens: opts.maxTokens },
        stream: async function* () {
          for (let i = 0; i < 300; i += 1) {
            yielded += 1
            yield { type: 'text-delta', text: ' ' }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    }),
  })
  const outWs = await mp3.produce({
    input: 'test',
    config: { maxOutputTokens: 128 },
    route: { ok: true, provider: 'p1', model: 'm1', source: 'fixed' },
  })
  assert.equal(outWs.kind, 'abstain')
  assert.equal(outWs.reason, 'output-invalid-json')
  assert.ok(yielded <= 135, `expected fail-fast near 129 spaces, got ${yielded}`)
})

test('Wave 13C P2-2 & Perf #2: results-log ignores out-of-window lines without false partial and coalesces concurrent summary()', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nmp-wave13c-results-'))
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const oldTs = FIXED_NOW - 10 * 24 * 60 * 60 * 1000
    const lines = []
    // 200 out-of-window lines followed by 10 in-window lines
    for (let i = 0; i < 200; i += 1) {
      lines.push(JSON.stringify({ t: oldTs + i * 1000, kind: 'request', outcome: 'abstain', reason: 'old', s: 'h', k: 'h', trigger: 'auto' }))
    }
    for (let i = 0; i < 10; i += 1) {
      lines.push(JSON.stringify({ t: FIXED_NOW - (10 - i) * 1000, kind: 'request', outcome: 'abstain', reason: 'recent', s: 'h', k: 'h', trigger: 'auto' }))
    }
    await writeFile(join(dir, 'events.jsonl'), lines.join('\n') + '\n', 'utf8')
    const log = createResultsLog({ homeDir: home, now: () => FIXED_NOW })
    const [s1, s2] = await Promise.all([log.summary(7), log.summary(7)])
    assert.equal(s1.partial, false)
    assert.equal(s1.droppedLines, 0)
    assert.equal(s1.requests, 10)
    assert.equal(s1.scannedLines, 10, 'out-of-window lines must not inflate scannedLines or partial')
    assert.equal(s1, s2, 'concurrent summary() calls should coalesce and return the same result object')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Wave 13C P2-3, P2-4 & Perf #3-#5: copyFileWithRetry, ledger usedTokensToday/snapshot, async applyBuildUpdate, routeTest abort, prewarm eagerAbort', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nmp-wave13c-misc-'))
  try {
    // 1) copyFileWithRetry
    const src = join(home, 'a.json')
    const dst = join(home, 'b.json')
    await writeFile(src, '{"ok":true}\n', 'utf8')
    await copyFileWithRetry(src, dst)
    assert.equal(await readFile(dst, 'utf8'), '{"ok":true}\n')

    // 2) ledger usedTokensToday() & single-pass snapshot()
    const ledger = createPersistentLedger({ homeDir: home, now: () => FIXED_NOW })
    const res1 = await ledger.reserve({
      dispatchKey: 'd1',
      turnKey: 't1',
      trigger: 'auto',
      estimate: { inputTokens: 300, maxOutputTokens: 100 },
    })
    assert.equal(res1.ok, true)
    assert.equal(ledger.usedTokensToday(), 400)
    const snap = ledger.snapshot()
    assert.equal(snap.usedTokens, 400)
    assert.equal(snap.dispatches, 1)
    assert.equal(snap.unshownDispatches, 1)
    assert.equal(snap.inflightDispatches, 1)

    // 3) async applyBuildUpdate
    let reconciled = false
    const err = await applyBuildUpdate({
      hmr: {
        runExclusive: async (fn) => fn(),
        reconcileProfile: async () => { reconciled = true; return { pending: [], warnings: [] } },
      },
      inspect: async () => ({ state: 'update-available', installedId: 'a'.repeat(64), canApply: true }),
      entryId: 'dsh-next-message-predictor',
      targetBuildId: 'a'.repeat(64),
    })
    assert.equal(err, '')
    assert.equal(reconciled, true)

    // 4) handleRouteTest caller signal aborts immediately even when prepareOnly hangs
    let eagerSignalObserved = null
    const service = createPredictorService({
      config: normalizeConfig({ enabled: true, modelMode: 'fixed', provider: 'mock', model: 'm1' }).config,
      adapter: {
        connectionAvailable: true,
        configEditorAvailable: false,
        sessionKnown: () => true,
        sessionManageable: () => true,
      },
      contextReader: {
        verifyAnchor: async (anchor) => ({ ok: true, completedAt: FIXED_NOW, isCurrent: () => true, anchor }),
        read: async () => ({ ok: false, reason: 'context-empty' }),
      },
      modelProvider: {
        resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
        previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
        prepareOnly: ({ signal }) => {
          eagerSignalObserved = signal
          return new Promise(() => {}) // intentionally hangs
        },
        produce: async () => ({ kind: 'abstain', reason: 'unused' }),
      },
      sessionState: createSessionState({ now: () => FIXED_NOW }),
      now: () => FIXED_NOW,
    })

    const rtAc = new AbortController()
    const t0 = Date.now()
    const rtPromise = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_ROUTE_TEST }, rtAc.signal)
    setTimeout(() => rtAc.abort(), 25)
    const rtRes = await rtPromise
    const dt = Date.now() - t0
    assert.equal(rtRes.status, 200)
    assert.equal(rtRes.body.value.valid, false)
    assert.equal(rtRes.body.value.reason, 'cancelled')
    assert.ok(dt < 1000, `expected immediate abort on routeTest, took ${dt}ms`)

    // 5) prewarmTurn aborts child eagerAbort when contextReader.read returns ok:false
    eagerSignalObserved = null
    const okPrewarm = await service.prewarmTurn('s1', { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'rev1' })
    assert.equal(okPrewarm, false)
    assert.equal(eagerSignalObserved?.aborted, true, 'prewarmTurn must abort abandoned eager prepareOnly')
    service.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
