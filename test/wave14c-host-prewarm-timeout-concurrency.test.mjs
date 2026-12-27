import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRequestRegistry } from '../src/host/request-registry.js'
import { createSessionState, upgradeSessionState } from '../src/host/session-state.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { createResultsLog } from '../src/host/results-log.js'
import { validateToolPairs, checkPrefixEligibility } from '../src/host/host-feasibility.js'
import { normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_PREDICT } from '../src/shared/protocol.js'

const FIXED_NOW = Date.parse('2026-12-27T12:00:00.000Z')

test('Wave 14C P1-1: passive cacheOnly waiter never locks out keepAlive eviction or manual preemption', async () => {
  const reg = createRequestRegistry({ maxKeepAlive: 1 })
  let aborted1 = false
  const p1 = reg.startProduction('k1', async (sig) => {
    await new Promise((resolve) => { sig.addEventListener('abort', () => { aborted1 = true; resolve() }, { once: true }) })
    return { kind: 'unavailable', reason: 'cancelled' }
  }, { sessionId: 's1', trigger: 'auto' })
  p1.keepAliveOnLastWaiter = true

  const fgAc = new AbortController()
  const passiveAc = new AbortController()
  const fgWait = reg.attach(p1, 'req-fg', fgAc.signal, { viewId: 'vA' })
  const passiveWait = reg.attach(p1, 'req-passive', passiveAc.signal, { passive: true, viewId: 'vB' })

  // Foreground cancels -> foregroundWaiters === 0 while passive waiter is still attached
  fgAc.abort()
  await fgWait
  assert.equal(p1.foregroundWaiters, 0)
  assert.equal(p1.waiters.size, 1)

  // Default eviction protects active passive viewer; allowPassiveOnly eviction frees the slot when foreground would be blocked!
  assert.equal(reg.evictOldestKeepAlive((owner) => owner?.sessionId === 's1'), false)
  const evicted = reg.evictOldestKeepAlive((owner) => owner?.sessionId === 's1', { allowPassiveOnly: true })
  assert.equal(evicted, true)
  const passiveRes = await passiveWait
  assert.equal(passiveRes.reason, 'cancelled')
  assert.equal(aborted1, true)
  reg.dispose()
})

test('Wave 14C P1-2: upgradeSessionState revokes evicted offer send claims and avoids cross-session collateral invalidation', () => {
  let clock = FIXED_NOW
  const full = createSessionState({ now: () => clock, maxActiveOffers: 2048 })
  // Simulate intermediate hot-reload singleton with origIsOfferValid but without invalidateSessionOffers
  const legacy = {
    snapshot: full.snapshot,
    resumedAt: full.resumedAt,
    changePause: full.changePause,
    registerOffer: full.registerOffer,
    isOfferValid: full.isOfferValid,
    sendableOffer: full.sendableOffer,
    claimSend: full.claimSend,
    finishOffer: full.finishOffer,
    subscribe: full.subscribe,
  }
  const snapS2 = legacy.snapshot('s2', 't1')
  const anchorS2 = { sessionId: 's2', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'r1' }
  // Register pre-reload offer on S2 BEFORE upgrade
  assert.equal(legacy.registerOffer({ suggestionId: 'pre-s2', expiresAt: clock + 60000 }, 's2', 't1', snapS2, anchorS2, 1), true)

  const upgraded = upgradeSessionState(legacy, { now: () => clock, maxActiveOffers: 2 })
  // Invalidate unrelated session S1 -> pre-s2 MUST stay valid even when sessionId is omitted!
  upgraded.invalidateSessionOffers('s1')
  assert.equal(upgraded.isOfferValid('pre-s2'), true, 'unrelated S2 pre-reload offer must not be collaterally killed')

  // Register 3 offers on S3 with maxActiveOffers=2 -> oldest offer ('o1') is evicted AND permanently revoked for claimSend!
  const snapS3 = upgraded.snapshot('s3', 't1')
  const a3 = (n) => ({ sessionId: 's3', turnId: `t${n}`, completedEventSeq: n * 2, branchEpoch: 'v1', contextRevision: `r${n}` })
  assert.equal(upgraded.registerOffer({ suggestionId: 'o1', expiresAt: clock + 60000 }, 's3', 't1', snapS3, a3(1), 1), true)
  assert.equal(upgraded.registerOffer({ suggestionId: 'o2', expiresAt: clock + 60000 }, 's3', 't2', snapS3, a3(2), 1), true)
  assert.equal(upgraded.registerOffer({ suggestionId: 'o3', expiresAt: clock + 60000 }, 's3', 't3', snapS3, a3(3), 1), true)
  assert.equal(upgraded.sendableOffer('o1', 's3', snapS3, 1), null, 'evicted offer must never pass sendableOffer')
  assert.equal(upgraded.claimSend('o1', 's3', snapS3, 1), false, 'evicted offer must never pass claimSend')
})

test('Wave 14C P1-3 & P1-4: two-stage prewarm never blocks manual multi-candidate on slow prepareOnly, respects model switch, and streaming timeout reports unavailable:timeout', async () => {
  let activeModel = 'model-A'
  let prepareCalls = []
  let slowPrepRelease
  const slowPrepGate = new Promise((resolve) => { slowPrepRelease = resolve })

  const service = createPredictorService({
    config: {
      ...normalizeConfig({
        enabled: true,
        modelMode: 'session',
        multiCandidates: true,
        candidateCount: 3,
      }).config,
      timeoutMs: 120,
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
      prepareOnly: async ({ route, config }) => {
        prepareCalls.push({ model: route.model, maxOutputTokens: config.maxOutputTokens })
        if (config.maxOutputTokens < 200) {
          // Simulate slow prewarm prepareOnly(96)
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
      produce: async ({ route, signal }) => {
        if (route.model === 'model-TIMEOUT') {
          await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
          // Standard DSH adapter emits finish:aborted on signal abort -> must map to unavailable:timeout!
          return { kind: 'abstain', reason: 'finish-aborted', finishKind: 'aborted', dispatched: true }
        }
        return { kind: 'raw', text: JSON.stringify({ suggestions: [`use ${route.model}`] }), finishKind: 'stop', dispatched: true }
      },
    },
    sessionState: createSessionState({ now: () => FIXED_NOW }),
    now: () => FIXED_NOW,
  })

  const anchor1 = { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'r1' }
  // Start prewarmTurn (its prepareOnly(96) hangs on slowPrepGate, while contextPromise resolves immediately!)
  const prewarmP = service.prewarmTurn('s1', anchor1)
  await new Promise((r) => setTimeout(r, 15))
  // User switches session model to model-B AND clicks manual multi-candidate (maxOutputTokens >= 200)
  activeModel = 'model-B'
  const t0 = Date.now()
  const resManual = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-manual-fast',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor1,
  })
  const dt = Date.now() - t0
  assert.equal(resManual.status, 200)
  assert.equal(resManual.body.result.kind, 'offer')
  assert.equal(resManual.body.result.text, 'use model-B', 'must use newly switched model-B instead of stale prewarm model-A')
  assert.ok(dt < 1000, `manual multi-candidate must not block on slow prewarm prepareOnly(96), took ${dt}ms`)
  slowPrepRelease()
  await prewarmP

  // P1-4: Streaming timeout reports unavailable:timeout instead of abstain:finish-aborted
  activeModel = 'model-TIMEOUT'
  const anchor2 = { sessionId: 's1', turnId: 't2', completedEventSeq: 4, branchEpoch: 'v1', contextRevision: 'r2' }
  const resTimeout = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-stream-timeout',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor2,
  })
  assert.equal(resTimeout.status, 200)
  assert.equal(resTimeout.body.result.kind, 'unavailable')
  assert.equal(resTimeout.body.result.reason, 'timeout')
  service.dispose()
})

test('Wave 14C P1-7 & P2-1: validateToolPairs supports toolCallId/tool_call_id, and checkStreamValidity rejects ```python fences & trailing whitespace loops in O(1)', async () => {
  // P1-7: toolCallId & tool_call_id on assistant tool-call blocks
  const pairRes = validateToolPairs([
    { role: 'user', content: [{ type: 'text', text: 'check' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tc-1' }, { type: 'tool-call', tool_call_id: 'tc-2' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'tc-1' }, { type: 'tool-result', tool_call_id: 'tc-2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  ])
  assert.equal(pairRes.ok, true)
  assert.equal(pairRes.toolCalls, 2)

  // includeTurnFacts: false rejects tool-result blocks too
  const elig = checkPrefixEligibility({
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    route: { provider: 'p', model: 'm' },
    parentRoute: { provider: 'p', model: 'm' },
    messages: [{ role: 'tool-result', content: [{ type: 'tool-result', toolCallId: 'x' }] }],
    config: { includeTurnFacts: false },
    dataAuthorized: true,
    redactionNeeded: false,
  })
  assert.equal(elig.eligible, false)
  assert.equal(elig.reason, 'turn-facts-disabled')

  // P2-1: first-chunk ```python\n{...} fails fast; trailing whitespace > 128 after } fails fast
  let yieldedPy = 0
  const mpPy = createModelProvider({
    getLlm: () => ({
      prepareCall: async (opts) => ({
        config: { maxTokens: opts.maxTokens },
        stream: async function* () {
          yieldedPy += 1
          yield { type: 'text-delta', text: '```python\n{"suggestion":"x"}\n```' }
          yieldedPy += 1
          yield { type: 'text-delta', text: 'more' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    }),
  })
  const resPy = await mpPy.produce({ input: 't', config: { maxOutputTokens: 64 }, route: { ok: true, provider: 'p', model: 'm', source: 'fixed' } })
  assert.equal(resPy.kind, 'abstain')
  assert.equal(resPy.reason, 'output-invalid-json')
  assert.equal(yieldedPy, 1, 'should fail-fast on first chunk with invalid ```python fence')

  let yieldedTrail = 0
  const mpTrail = createModelProvider({
    getLlm: () => ({
      prepareCall: async (opts) => ({
        config: { maxTokens: opts.maxTokens },
        stream: async function* () {
          yield { type: 'text-delta', text: '{"suggestion":"ok"}' }
          for (let i = 0; i < 300; i += 1) {
            yieldedTrail += 1
            yield { type: 'text-delta', text: ' ' }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    }),
  })
  const resTrail = await mpTrail.produce({ input: 't', config: { maxOutputTokens: 64 }, route: { ok: true, provider: 'p', model: 'm', source: 'fixed' } })
  assert.equal(resTrail.kind, 'abstain')
  assert.equal(resTrail.reason, 'output-invalid-json')
  assert.ok(yieldedTrail <= 135, `expected O(1) fail-fast near 129 trailing spaces, got ${yieldedTrail}`)
})

test('Wave 14C P1-5, P1-6 & P2-3: results-log ignores out-of-window oversized lines, survives clock-skew tail without dropping in-window head, and noteSendClaim does not pollute shown/accepted', async () => {
  const home = await mkdtemp(join(tmpdir(), 'nmp-wave14c-res-'))
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const oldTs = FIXED_NOW - 10 * 24 * 60 * 60 * 1000
    const lines = []
    // 1) In-window head record (5 lines)
    for (let i = 0; i < 5; i += 1) {
      lines.push(JSON.stringify({ t: FIXED_NOW - 5000 + i * 100, kind: 'request', outcome: 'abstain', reason: 'head', s: 'h', k: 'h', trigger: 'auto' }))
    }
    // 2) Out-of-window oversized line (> 4096 chars) -> must NOT trigger partial: true!
    lines.push(JSON.stringify({ t: oldTs, kind: 'request', outcome: 'abstain', reason: 'x'.repeat(4200), s: 'h', k: 'h', trigger: 'auto' }))
    // 3) 80 out-of-window tail lines (simulating clock skew) -> must NOT drop the 5 in-window head lines!
    for (let i = 0; i < 80; i += 1) {
      lines.push(JSON.stringify({ t: oldTs + i * 1000, kind: 'request', outcome: 'abstain', reason: 'skew', s: 'h', k: 'h', trigger: 'auto' }))
    }
    await writeFile(join(dir, 'events.jsonl'), lines.join('\n') + '\n', 'utf8')

    const log = createResultsLog({ homeDir: home, now: () => FIXED_NOW })
    const s = await log.summary(7)
    assert.equal(s.partial, false, 'out-of-window oversized line must not set partial:true')
    assert.equal(s.droppedLines, 0)
    assert.equal(s.requests, 5, 'clock-skew old tail must not hide in-window head records')

    // P2-3: noteSendClaim does not falsely claim accepted when submit fails and user sends different text
    await log.recordRequest({
      sessionId: 's-claim',
      turnKey: 'tk1',
      suggestionId: 'sug-claim-1',
      trigger: 'auto',
      outcome: 'offer',
      text: 'run tests',
      alternatives: ['check diff'],
    })
    log.noteSendClaim('sug-claim-1', { index: 0, source: 'model' })
    // User submit failed, user rewrote and sent something unrelated (not shown yet -> should NOT falsely match as accepted!)
    const mUnrelated = log.noteUserMessage('s-claim', 'something completely different')
    assert.equal(mUnrelated.matched, false, 'unshown failed sendClaim with rewritten text must not falsely match')
    // When exact claimed text IS sent via send-on-Tab before accepted RPC arrives, it matches immediately!
    const mExact = log.noteUserMessage('s-claim', 'run tests')
    assert.equal(mExact.matched, true)
    assert.equal(mExact.exact, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
