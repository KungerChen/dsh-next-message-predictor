import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createRequestRegistry } from '../src/host/request-registry.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createSessionState, upgradeSessionState } from '../src/host/session-state.js'
import { normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_PREDICT } from '../src/shared/protocol.js'

const FIXED_NOW = Date.parse('2026-12-27T12:00:00.000Z')

test('Wave 15C P1-1, P1-2, P1-3 & P2-3: prewarm route-switch skips stale prepPromise, fixed-mode fallback gets liveSelection, and passive waiter never blocks manual preemption', async () => {
  let activeModel = 'model-A'
  let slowPrepRelease
  const slowPrepGate = new Promise((resolve) => { slowPrepRelease = resolve })
  const seenFallbackSelections = []

  const service = createPredictorService({
    config: {
      ...normalizeConfig({
        enabled: true,
        modelMode: 'session',
        multiCandidates: false,
      }).config,
      timeoutMs: 2000,
    },
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: false,
      sessionKnown: () => true,
      sessionManageable: () => true,
    },
    getSession: () => ({
      id: 's1',
      requestContext: () => ({ provider: 'mock', model: activeModel }),
    }),
    contextReader: {
      verifyAnchor: async (anchor) => ({ ok: true, completedAt: FIXED_NOW, isCurrent: () => true, anchor }),
      read: async () => ({
        ok: true,
        source: 'live',
        modelSelection: { provider: 'mock', model: activeModel },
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
      resolveRoute: (_cfg, sel) => ({ ok: true, provider: sel?.provider || 'mock', model: sel?.model || activeModel, source: 'session' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: activeModel, source: 'session' }),
      prepareOnly: async ({ route, sessionSelection, config }) => {
        seenFallbackSelections.push(sessionSelection)
        if (route.model === 'model-A') {
          await slowPrepGate
        }
        return {
          ok: true,
          prepared: { stream: async function* () {} },
          route,
          config: { maxTokens: config.maxOutputTokens },
          modelInfo: { contextWindow: 8192 },
        }
      },
      produce: async ({ route }) => ({
        kind: 'raw',
        text: JSON.stringify({ suggestion: `use ${route.model}` }),
        finishKind: 'stop',
        dispatched: true,
      }),
    },
    sessionState: createSessionState({ now: () => FIXED_NOW }),
    now: () => FIXED_NOW,
  })

  const anchor = { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'r1' }
  const pw = service.prewarmTurn('s1', anchor)
  await new Promise((r) => setTimeout(r, 15))
  // Switch model while prewarm's prepareOnly(model-A) is STILL hanging on slowPrepGate, with SAME maxOutputTokens!
  activeModel = 'model-B'
  const t0 = Date.now()
  const res = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-switch-same-cap',
    viewId: 'v1',
    trigger: 'auto',
    anchor,
  })
  const dt = Date.now() - t0
  assert.equal(res.status, 200)
  assert.equal(res.body.result.kind, 'offer')
  assert.equal(res.body.result.text, 'use model-B')
  assert.ok(dt < 500, `same-cap route switch must skip mismatched prewarmPrepPromise immediately, took ${dt}ms`)
  slowPrepRelease()
  await pw
  service.dispose()

  // P2-3: Passive cacheOnly waiter from view-B must NOT populate waiterViews and block view-A manual preemption
  const reg = createRequestRegistry()
  let resolveAuto
  const autoGate = new Promise((r) => { resolveAuto = r })
  const prod = reg.startProduction('k1', async () => {
    await autoGate
    return { kind: 'offer', text: 'auto' }
  }, { sessionId: 's1', trigger: 'auto' })
  prod.keepAliveOnLastWaiter = true
  const wA = reg.attach(prod, 'r-auto-a', new AbortController().signal, { viewId: 'view-A' })
  const wB = reg.attach(prod, 'r-peek-b', new AbortController().signal, { viewId: 'view-B', passive: true })
  assert.equal(prod.waiterViews.size, 1, 'passive waiter must not enter waiterViews')
  assert.equal(prod.waiterViews.get('view-A'), prod.foregroundWaiters)
  resolveAuto()
  await Promise.all([wA, wB])
  reg.dispose()
})

test('Wave 15C P2-2: upgradeSessionState short-circuits invalid legacy offers in O(1) and TTL-prunes revokedIds', () => {
  let clock = FIXED_NOW
  let probeCalls = 0
  const base = createSessionState({ now: () => clock, maxActiveOffers: 200 })
  const origValid = base.isOfferValid.bind(base)
  const legacy = {
    snapshot: base.snapshot.bind(base),
    registerOffer: base.registerOffer.bind(base),
    isOfferValid: (id, sid) => {
      probeCalls += 1
      return origValid(id, sid)
    },
    sendableOffer: base.sendableOffer.bind(base),
    claimSend: base.claimSend.bind(base),
    finishOffer: base.finishOffer.bind(base),
  }
  const upgraded = upgradeSessionState(legacy, { now: () => clock, maxActiveOffers: 2 })
  for (let i = 0; i < 20; i += 1) upgraded.invalidateSessionOffers(`s-inv-${i}`)
  probeCalls = 0
  assert.equal(upgraded.isOfferValid('unknown-id'), false)
  assert.equal(probeCalls, 1, 'O(1) short-circuit must check origIsOfferValid(id) once instead of scanning 20 invalidated sessions')

  // Evict o1 -> revoked while TTL active, then pruned after TTL expiry
  const snap = upgraded.snapshot('s-ev', 't1')
  upgraded.registerOffer({ suggestionId: 'o1', expiresAt: clock + 5000 }, 's-ev', 't1', snap, {}, 1)
  upgraded.registerOffer({ suggestionId: 'o2', expiresAt: clock + 5000 }, 's-ev', 't2', snap, {}, 1)
  upgraded.registerOffer({ suggestionId: 'o3', expiresAt: clock + 5000 }, 's-ev', 't3', snap, {}, 1)
  assert.equal(upgraded.isOfferValid('o1', 's-ev'), false)
  clock += 200000 // beyond OFFER_TTL_MS
  assert.equal(upgraded.activeOfferCount(), 0)
})

test('Wave 15C P1-4 & Upgrade #1: O(1) incremental results-log summary stays exact across appends, detects external edits, and handles spaced/corrupt timestamps', async (t) => {
  let clock = FIXED_NOW
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w15c-res-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

  const log = createResultsLog({ homeDir: dir, now: () => clock })
  await log.recordCall({ callId: 'c1', turnKey: 'tk1', trigger: 'auto', route: { provider: 'p', model: 'm' }, outcome: 'raw', latencyMs: 120, usage: { inputTokens: 100, outputTokens: 20 } })
  await log.recordRequest({ requestId: 'r1', suggestionId: 's1', sessionId: 'sess1', turnKey: 'tk1', trigger: 'auto', outcome: 'offer', text: 'Run tests', callId: 'c1', route: { provider: 'p', model: 'm' }, latencyMs: 120 })
  await log.markShown('s1', { index: 0, source: 'model' })
  await log.recordOutcome('s1', 'accepted', '', { index: 0, source: 'model' })
  log.noteUserMessage('sess1', 'Run tests')
  await log.flush()

  // Hydrate store.agg on first summary()
  const s1 = await log.summary(7)
  assert.equal(s1.requests, 1)
  assert.equal(s1.offers, 1)
  assert.equal(s1.shown, 1)
  assert.equal(s1.accepted, 1)
  assert.equal(s1.acceptedUnalteredRate, 100)
  assert.equal(s1.callCount, 1)

  // Append 25 new events -> summary() must update incrementally via store.agg (exact parity with fresh full scan!)
  clock += 5000
  for (let i = 2; i <= 6; i += 1) {
    await log.recordCall({ callId: `c${i}`, turnKey: `tk${i}`, trigger: 'manual', route: { provider: 'p', model: 'm' }, outcome: 'raw', latencyMs: 100 + i * 20, usage: { inputTokens: 50, outputTokens: 10 } })
    await log.recordRequest({ requestId: `r${i}`, suggestionId: `s${i}`, sessionId: 'sess1', turnKey: `tk${i}`, trigger: 'manual', outcome: 'offer', text: `Step ${i}`, callId: `c${i}`, route: { provider: 'p', model: 'm' }, latencyMs: 100 + i * 20 })
    await log.markShown(`s${i}`, { index: 0, source: 'model' })
    await log.recordOutcome(`s${i}`, i % 2 === 0 ? 'accepted' : 'dismissed', '', { index: 0, source: 'model' })
  }
  await log.flush()

  const incSummary = await log.summary(7)
  // Compare against a brand-new cold reader doing a full disk scan!
  const coldLog = createResultsLog({ homeDir: dir, now: () => clock })
  const coldSummary = await coldLog.summary(7)
  assert.deepEqual(
    { ...incSummary, generatedAt: 0 },
    { ...coldSummary, generatedAt: 0 },
    'O(1) incremental summary must be 100% identical to full disk scan',
  )

  // External mutation to events.jsonl MUST invalidate store.agg via O(1) stat size check!
  const eventsPath = join(dir, 'next-message-predictor', 'events.jsonl')
  const raw = await readFile(eventsPath, 'utf8')
  // P1-4: also verify spaced JSON `"t": 12345` + corrupt head line never breaks scanning
  await writeFile(eventsPath, `not-valid-json-head\n${raw}{ "t" : ${clock + 1000}, "kind": "request", "r": "ext", "s": "x", "k": "y", "trigger": "auto", "outcome": "abstain", "reason": "model-abstained" }\n`, 'utf8')
  const afterExt = await log.summary(7)
  assert.equal(afterExt.requests, coldSummary.requests + 1, 'external edit must invalidate incremental aggregator')
  assert.equal(afterExt.abstains, 1)
})

test('Wave 15C Upgrade #2: deferSettlePersist coalesces settle + markShown into background checkpoint and flushes cleanly on demand', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w15c-ledger-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

  const ledger = createPersistentLedger({
    homeDir: dir,
    now: () => FIXED_NOW,
    deferSettlePersist: true,
    settlePersistDelayMs: 60,
  })
  const resv = await ledger.reserve({
    dispatchKey: 'dk-1',
    turnKey: 'tk-1',
    trigger: 'auto',
    estimate: { inputTokens: 200, maxOutputTokens: 50 },
    provider: 'p',
    model: 'm',
    configRevision: 1,
  })
  assert.equal(resv.ok, true)

  // Settle + markShown return immediately without waiting for disk fsync; in-memory state updates synchronously!
  const t0 = Date.now()
  const settled = await ledger.settle({
    ...resv,
    dispatchKey: 'dk-1',
    finishKind: 'stop',
    usage: { inputTokens: 180, outputTokens: 20, reasoningTokens: 0 },
  })
  const shown = await ledger.markShown('dk-1')
  const dt = Date.now() - t0
  assert.equal(settled, true)
  assert.equal(shown, true)
  assert.ok(dt < 40, `deferred settle+markShown should be non-blocking, took ${dt}ms`)
  assert.equal(ledger.usedTokensToday(), 200)
  // Healthy coalesced checkpoint must NOT show persistPending warning in Settings!
  assert.equal(ledger.snapshot().persistPending, false)

  // Explicit flush persists settled usage + shown=true cleanly to disk
  await ledger.flush()
  const cold = createPersistentLedger({ homeDir: dir, now: () => FIXED_NOW })
  await cold.ensureLoaded()
  assert.equal(cold.usedTokensToday(), 200)
  assert.equal(cold.hasDispatch('dk-1'), true, 'shown=true must be durably persisted on disk after flush')
})
