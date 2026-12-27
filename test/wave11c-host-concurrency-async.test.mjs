import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'

import { DEFAULT_CONFIG, normalizeConfig } from '../src/shared/config.js'
import { createRequestRegistry } from '../src/host/request-registry.js'
import { createSessionState, upgradeSessionState } from '../src/host/session-state.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { computeBuildId, computeBuildIdAsync } from '../src/host/build-integrity.js'
import { createPredictorService } from '../src/host/predictor-service.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('Wave 11C P1-1: passive cacheOnly waiter never keeps undispatched production alive and is never evicted mid-wait once dispatched', async () => {
  const reg = createRequestRegistry({ maxKeepAlive: 2 })
  let aborted1 = false
  let releaseProd1
  const p1 = reg.startProduction('k1', (sig) => new Promise((r) => {
    if (sig.aborted) { aborted1 = true; r({ kind: 'unavailable', reason: 'cancelled' }); return }
    sig.addEventListener('abort', () => { aborted1 = true; r({ kind: 'unavailable', reason: 'cancelled' }) })
    releaseProd1 = r
  }), { sessionId: 's1', trigger: 'auto' })
  const fgAbort = new AbortController()
  const fgWaiter = reg.attach(p1, 'req-fg', fgAbort.signal, { viewId: 'vA' })
  const passiveWaiter = reg.attach(p1, 'req-cache', undefined, { passive: true, viewId: 'vB' })
  await Promise.resolve() // let startProduction runner mount its abort listener
  // Foreground leaves BEFORE LLM dispatch (keepAliveOnLastWaiter === false) -> MUST abort p1 AND cancel passive waiter!
  fgAbort.abort()
  const [rFg, rPassive] = await Promise.all([fgWaiter, passiveWaiter])
  assert.equal(p1.abort.signal.aborted, true)
  assert.equal(aborted1, true, 'undispatched production must abort when last foreground waiter leaves despite passive waiter')
  assert.equal(rFg.reason, 'cancelled')
  assert.equal(rPassive.reason, 'cancelled')
  void releaseProd1

  // Part B: Dispatched keep-alive with an active passive cacheOnly viewer MUST NOT be evicted by evictOldestKeepAlive
  let aborted2 = false
  let resolveProd2
  const p2 = reg.startProduction('k2', (sig) => new Promise((r) => {
    sig.addEventListener('abort', () => { aborted2 = true; r({ kind: 'unavailable', reason: 'cancelled' }) })
    resolveProd2 = r
  }), { sessionId: 's2', trigger: 'auto' })
  p2.keepAliveOnLastWaiter = true
  const passiveViewer = reg.attach(p2, 'req-cache-2', undefined, { passive: true, viewId: 'vC' })
  await Promise.resolve()
  assert.equal(reg.evictOldestKeepAlive(), false, 'must NOT evict production with an active passive viewer waiting on screen')
  assert.equal(aborted2, false)
  resolveProd2({ kind: 'offer', text: '继续' })
  const rViewer = await passiveViewer
  assert.equal(rViewer.kind, 'offer')
  reg.dispose()
})

test('Wave 11C P1-2: upgradeSessionState prevents duplicate-register capacity eviction, offer resurrection, and omitted-sessionId invalidation bypass', () => {
  const base = createSessionState({ now: () => 1000, maxActiveOffers: 2 })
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
  // Register O0 BEFORE upgrade (simulating pre-reload offer)
  const snap0 = legacyLike.snapshot('s0', 't0')
  const anchor0 = { sessionId: 's0', turnId: 't0', completedEventSeq: 2, branchEpoch: 'v1' }
  assert.equal(legacyLike.registerOffer({ suggestionId: 'o0-pre', expiresAt: 60000 }, 's0', 't0', snap0, anchor0, 1), true)

  const upgraded = upgradeSessionState(legacyLike, { now: () => 1000, maxActiveOffers: 2 })
  const snap1 = upgraded.snapshot('s1', 't1')
  const snap2 = upgraded.snapshot('s2', 't2')
  const anchor1 = { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1' }
  const anchor2 = { sessionId: 's2', turnId: 't2', completedEventSeq: 2, branchEpoch: 'v1' }
  assert.equal(upgraded.registerOffer({ suggestionId: 'o1', expiresAt: 60000 }, 's1', 't1', snap1, anchor1, 1), true)
  assert.equal(upgraded.registerOffer({ suggestionId: 'o2', expiresAt: 60000 }, 's2', 't2', snap2, anchor2, 1), true)
  // Duplicate registerOffer(o2) at capacity=2 MUST NOT evict o1!
  assert.equal(upgraded.registerOffer({ suggestionId: 'o2', expiresAt: 60000 }, 's2', 't2', snap2, anchor2, 1), true)
  assert.equal(upgraded.isOfferValid('o1', 's1'), true, 'duplicate registerOffer at capacity must not evict o1')

  // Invalidate s1 -> racing re-registerOffer(o1) MUST NOT resurrect o1!
  upgraded.invalidateSessionOffers('s1')
  assert.equal(upgraded.registerOffer({ suggestionId: 'o1', expiresAt: 60000 }, 's1', 't1', snap1, anchor1, 1), false, 'invalidated offer must never resurrect')
  assert.equal(upgraded.isOfferValid('o1', 's1'), false)
  // Pre-reload offer with omitted sessionId must also be conservatively invalidated once invalidation ran
  assert.equal(upgraded.isOfferValid('o0-pre'), false, 'omitted sessionId check must not bypass invalidation for pre-reload offer')
  // Post-reload offer on unrelated session s2 remains valid!
  assert.equal(upgraded.isOfferValid('o2'), true, 'unrelated post-reload session offer must remain valid')
})

test('Wave 11C P2-2 & Upgrade 2: fenced streaming fail-fast aborts trailing prose/newline-less header early, and zero-retry fallbackOnly skips repeating failed primary', async () => {
  let chunksPulled = 0
  const makeProv = (chunks) => createModelProvider({
    getLlm: () => ({
      async prepareCall({ provider, model }) {
        return {
          config: { maxTokens: 128 },
          model: { provider, id: model, contextWindow: 32000 },
          async *stream({ signal }) {
            for (const c of chunks) {
              if (signal?.aborted) return
              chunksPulled += 1
              yield c
            }
          },
        }
      },
    }),
  })

  // 1) Fenced JSON followed by runaway explanation aborts early
  chunksPulled = 0
  const fencedRunaway = [
    { type: 'text-delta', text: '```json\n{"suggestion":"运行测试"}\n```' },
    { type: 'text-delta', text: '\nHere is why I chose this suggestion for you:' },
    ...Array.from({ length: 20 }, () => ({ type: 'text-delta', text: ' more text' })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out1 = await makeProv(fencedRunaway).produce({
    input: 'hi', config: DEFAULT_CONFIG, route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(out1.kind, 'abstain')
  assert.equal(out1.reason, 'output-invalid-json')
  assert.ok(chunksPulled <= 3)

  // 2) Valid fenced JSON does NOT abort early and receives final usage
  const fencedValid = [
    { type: 'text-delta', text: '```json\n{"suggestion":"继续"}\n```' },
    { type: 'usage', usage: { inputTokens: 80, outputTokens: 9 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out2 = await makeProv(fencedValid).produce({
    input: 'hi', config: DEFAULT_CONFIG, route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(out2.kind, 'raw')
  assert.deepEqual(out2.usage, { inputTokens: 80, outputTokens: 9 })

  // 3) Newline-less prose starting with ``` aborts early
  chunksPulled = 0
  const badFenceHeader = [
    { type: 'text-delta', text: '```I think the user will ask about auth' },
    ...Array.from({ length: 15 }, () => ({ type: 'text-delta', text: ' more' })),
  ]
  const out3 = await makeProv(badFenceHeader).produce({
    input: 'hi', config: DEFAULT_CONFIG, route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' },
  })
  assert.equal(out3.kind, 'abstain')
  assert.equal(out3.reason, 'output-invalid-json')
  assert.ok(chunksPulled <= 2)

  // 4) Zero-retry fallbackOnly: eager fail on primary marks fallbackEligible, fallbackOnly jumps straight to session fallback (1 primary + 1 fallback, NOT 2 primary!)
  const preparedCalls = []
  const fbProv = createModelProvider({
    getLlm: () => ({
      async prepareCall({ provider, model }) {
        preparedCalls.push(`${provider}/${model}`)
        if (provider === 'bad-prov') throw new Error('provider not found')
        return { config: { maxTokens: 128 }, model: { provider, id: model, contextWindow: 32000 }, stream: async function* () {} }
      },
    }),
  })
  const eager = await fbProv.prepareOnly({
    route: { ok: true, provider: 'bad-prov', model: 'm0', source: 'fixed' },
    sessionSelection: { provider: 'good-prov', model: 'm1' },
    config: DEFAULT_CONFIG,
    allowFallback: false,
  })
  assert.equal(eager.ok, false)
  assert.equal(eager.fallbackEligible, true)
  const fallback = await fbProv.prepareOnly({
    route: { ok: true, provider: 'bad-prov', model: 'm0', source: 'fixed' },
    sessionSelection: { provider: 'good-prov', model: 'm1' },
    config: DEFAULT_CONFIG,
    allowFallback: true,
    fallbackOnly: true,
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.route.provider, 'good-prov')
  assert.deepEqual(preparedCalls, ['bad-prov/m0', 'good-prov/m1'], 'fallbackOnly must never retry failed primary route a second time')
})

test('Wave 11C Upgrade 1 & P2-1: computeBuildIdAsync matches computeBuildId byte-for-byte, and OPERATION_STATUS uses localBuildAsync', async () => {
  const syncId = computeBuildId(REPO_ROOT)
  const asyncId = await computeBuildIdAsync(REPO_ROOT)
  assert.equal(asyncId, syncId, 'async build ID must match sync build ID byte-for-byte')

  let asyncBuildCalled = 0
  const service = createPredictorService({
    config: normalizeConfig({ ...DEFAULT_CONFIG, enabled: true }).config,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: false,
      localBuild: () => { throw new Error('sync localBuild should not be called when localBuildAsync exists') },
      localBuildAsync: async ({ fresh }) => {
        asyncBuildCalled += 1
        return { runningId: asyncId, installedId: asyncId, state: 'current', canApply: false, reason: '', freshSeen: fresh }
      },
    },
  })
  const res = await service.handle({ schemaVersion: 1, operation: 'status', fresh: true })
  assert.equal(res.body.ok, true)
  assert.equal(asyncBuildCalled, 1)
  assert.equal(res.body.value.localBuild.state, 'current')
  assert.equal(res.body.value.localBuild.freshSeen, true)
  service.dispose()
})
