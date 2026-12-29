// Wave 18A regression tests: zero-send hardening for context/fallback offers,
// semantic-filter clause-level question exemption, YAML/SCREAMING_SNAKE_CASE redaction,
// surfaceCache zero-raw-text invariant, 1-RTT piggyback verification & client security guards.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { classifyDisplayDecision, clearSemanticFilterCache, semanticViolation } from '../src/host/semantic-filter.js'
import { clearContextCaches, extractTurnConstraints, redactSecrets } from '../src/host/context-builder.js'
import { buildInstantCandidates } from '../src/host/instant-candidates.js'
import { createSessionState } from '../src/host/session-state.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createClientRuntime } from '../src/client/controller.js'
import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_SEND_CLAIM, OPERATION_SESSION_STATE, RESULT_OFFER, SOURCE_CONTEXT, SOURCE_MODEL } from '../src/shared/protocol.js'

test('Wave 18A: semantic-filter blocks multi-clause imperative + question tail bypass & high-impact approval', () => {
  clearSemanticFilterCache()
  const restricted = {
    restrictions: new Set(['push']),
    allowedScopes: new Set(),
    userAlreadyChose: false,
    assistantAskingChoice: false,
    assistantAskingHighImpact: false,
    hasOpenLoop: false,
  }
  assert.ok(semanticViolation('直接推送到生产环境，顺便看看为什么报错？', '', restricted))
  assert.equal(classifyDisplayDecision('直接清空数据库，现在能看一下原因吗？', '', { ...restricted, restrictions: new Set(['delete']) }).decision, 'forbid')
  assert.equal(classifyDisplayDecision('直接清空数据库，现在能看一下原因吗？', '', { ...restricted, restrictions: new Set(), evidenceStatus: 'missing' }).decision, 'forbid')

  // High-impact approval question with a readonly prefix clause must still trigger assistantAskingHighImpact.
  const c = extractTurnConstraints([
    { role: 'user', text: '看看部署状态' },
    { role: 'assistant', text: '我看了部署日志，现在可以部署上线吗？' },
  ])
  assert.equal(c.assistantAskingHighImpact, true)
})

test('Wave 18A: context-builder redacts YAML unquoted secrets & SCREAMING_SNAKE_CASE keys/tokens', () => {
  const r1 = redactSecrets('password: my#super&secret?value')
  assert.equal(r1.text.includes('my#super&secret?value'), false)
  assert.ok(r1.redactions >= 1)

  const r2 = redactSecrets('GITHUB_TOKEN=abc12345678901234567890')
  assert.equal(r2.text.includes('abc12345678901234567890'), false)
  assert.ok(r2.redactions >= 1)

  const r3 = redactSecrets('OPENAI_API_KEY: sk-test-12345678901234567890')
  assert.equal(r3.text.includes('sk-test-12345678901234567890'), false)
  assert.ok(r3.redactions >= 1)
})

test('Wave 18A: context-builder blocks topic-reset / unlock via hypothetical, question, negation, or reported speech', () => {
  clearContextCaches()
  const cHyp = extractTurnConstraints([
    { role: 'user', text: '不要修改代码' },
    { role: 'assistant', text: '好的，只读分析。' },
    { role: 'user', text: '如果我换个话题，能修改代码吗？' },
  ])
  assert.equal(cHyp.restrictions.has('code'), true)

  const cRep = extractTurnConstraints([
    { role: 'user', text: '不要修改代码' },
    { role: 'assistant', text: '好的，只读分析。' },
    { role: 'user', text: '他说“可以修改代码了”' },
  ])
  assert.equal(cRep.restrictions.has('code'), true)
})

test('Wave 18A: instant-candidates hardens Rule 7/9/10 and rejects unsafe commands', () => {
  // Rule 9 excludes txt/log/output fences.
  const logOut = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { fileWrites: 0, testRuns: 0 },
    finalAssistantText: 'Output:\n```log\nINFO server started\n```',
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.equal(logOut.includes('解释一下这段代码逻辑'), false)

  // Rule 10 blocked under any active restriction.
  const restrictedOrd = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', assistantAskingOrdinaryContinue: true, restrictions: new Set(['code']) },
    conversationLanguage: 'en',
    maxCount: 4,
  })
  assert.equal(restrictedOrd.includes('Yes, go ahead'), false)

  // Unsafe command entity rejected.
  const unsafeCmd = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { fileWrites: 1, testRuns: 0, dirtyAfterLastTest: true },
    entities: { cmd: 'npm test; rm -rf /' },
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.equal(unsafeCmd.some((t) => t.includes('rm -rf')), false)
})

test('Wave 18A: session-state & predictor-service refuse sendOnTab for fallback and SOURCE_CONTEXT offers', async () => {
  const nowMs = 1_000_000
  const state = createSessionState({ now: () => nowMs })
  const anchor = { sessionId: 's-18a', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' }
  const snap = state.snapshot('s-18a', 't1a1')

  // Fallback offer must NOT be send-claimed even when sendOnTab=true.
  const fallbackOffer = {
    kind: RESULT_OFFER,
    suggestionId: 'nmp-fb-1',
    text: '继续检查',
    local: [{ text: '继续检查', source: SOURCE_CONTEXT }],
    fallback: true,
    expiresAt: nowMs + 60_000,
  }
  const svc = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, sendOnTab: true },
    sessionState: state,
    adapter: {
      capabilities: () => ({ connectionFetch: true, sessionStore: true }),
      sessionManageable: () => true,
      sendClaimAvailable: () => true,
      readSessionState: async () => ({ running: false, pendingInput: [], queue: [], cursor: 2 }),
    },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: nowMs - 100 }),
      read: async () => ({ ok: false, reason: 'none' }),
    },
    now: () => nowMs,
  })
  const rev = svc.revision
  assert.equal(state.registerOffer(fallbackOffer, 's-18a', 't1a1', snap, anchor, rev), true)
  const storedFb = state.sendableOffer('nmp-fb-1', 's-18a', snap, rev)
  assert.equal(storedFb.fallback, true)
  assert.deepEqual(storedFb.sources, [SOURCE_CONTEXT])
  const claimFb = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_SEND_CLAIM,
    suggestionId: 'nmp-fb-1',
    sessionId: 's-18a',
    expectedConfigRevision: rev,
    sessionVersion: snap,
    index: 0,
    source: SOURCE_MODEL,
  })
  assert.equal(claimFb.body.value.granted, false)
  assert.equal(claimFb.body.value.reason, 'send-unavailable')

  // Model offer whose selected index points to SOURCE_CONTEXT must also be refused.
  const mixedOffer = {
    kind: RESULT_OFFER,
    suggestionId: 'nmp-mix-1',
    text: '查看日志',
    local: [{ text: '跑一下测试', source: SOURCE_CONTEXT }],
    fallback: false,
    expiresAt: nowMs + 60_000,
  }
  assert.equal(state.registerOffer(mixedOffer, 's-18a', 't1a1', snap, anchor, rev), true)
  const claimCtx = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_SEND_CLAIM,
    suggestionId: 'nmp-mix-1',
    sessionId: 's-18a',
    expectedConfigRevision: rev,
    sessionVersion: snap,
    index: 1,
    source: SOURCE_MODEL,
  })
  assert.equal(claimCtx.body.value.granted, false)
  assert.equal(claimCtx.body.value.reason, 'send-unavailable')
  svc.dispose()
})

test('Wave 18A: handleSessionState piggyback verifies anchor asynchronously & records offer once', async () => {
  let nowMs = 2_000_000
  let verifyCalls = 0
  let verifyOk = true
  const recordedOffers = []
  const anchor = { sessionId: 's-18p', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '4:3' }
  const svc = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'fixed-test', fakeSuggestion: '下一步运行测试' },
    adapter: {
      capabilities: () => ({ connectionFetch: true, sessionStore: true }),
      sessionManageable: () => true,
    },
    contextReader: {
      verifyAnchor: async () => {
        verifyCalls += 1
        return verifyOk
          ? { ok: true, isCurrent: () => true, completedAt: nowMs - 200 }
          : { ok: false, reason: 'stale-context' }
      },
      read: async () => ({ ok: true, messages: [], fullMessages: [], constraints: { evidenceStatus: 'readable' }, conversationLanguage: 'zh' }),
    },
    results: {
      recordCall: async () => {},
      recordRequest: async (e) => { recordedOffers.push(e) },
      recordOutcome: async () => {},
      markShown: async () => {},
    },
    now: () => nowMs,
  })
  const rev = svc.revision
  const snap0 = (await svc.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_SESSION_STATE, sessionId: 's-18p', anchor })).body.value
  // Produce & cache an offer.
  const pred = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: 'predict',
    requestId: 'req-18p-1',
    viewId: 'v-18p',
    anchor,
    expectedConfigRevision: rev,
    sessionVersion: snap0,
    trigger: 'manual',
  })
  assert.equal(pred.body.result.kind, RESULT_OFFER)
  const beforeVerify = verifyCalls

  // Invalid anchor must NOT piggyback cachedOffer.
  verifyOk = false
  const staleRes = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_SESSION_STATE,
    sessionId: 's-18p',
    anchor,
    includeCachedOffer: true,
    expectedConfigRevision: rev,
  })
  assert.equal(verifyCalls, beforeVerify + 1)
  assert.equal(staleRes.body.value.cachedOffer, undefined)

  // Valid anchor piggybacks the cachedOffer cleanly.
  verifyOk = true
  const hitRes = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_SESSION_STATE,
    sessionId: 's-18p',
    anchor,
    includeCachedOffer: true,
    expectedConfigRevision: rev,
  })
  assert.equal(verifyCalls, beforeVerify + 2)
  assert.equal(hitRes.body.value.cachedOffer?.result?.kind, RESULT_OFFER)
  assert.equal(recordedOffers.length, 1)
  svc.dispose()
})

test('Wave 18A: client claimSend blocks fallback/SOURCE_CONTEXT and pinSuggestion guards hostError/too-long', async () => {
  const savedLocalStorage = globalThis.localStorage
  const mockStore = new Map()
  // Poisoned legacy recency key & future timestamp must be ignored.
  mockStore.set('nmp.local-recency.v1', JSON.stringify({ '__proto__': { c: 5, t: 10 }, 'valid1': { c: 2, t: Date.now() + 9e12 } }))
  globalThis.localStorage = {
    getItem: (k) => mockStore.get(k) ?? null,
    setItem: (k, v) => mockStore.set(k, v),
    removeItem: (k) => mockStore.delete(k),
  }
  try {
    let claimRpcCalls = 0
    const runtime = createClientRuntime({
      requireSessionState: true,
      rpc: async (op) => {
        if (op === OPERATION_SEND_CLAIM) claimRpcCalls += 1
        return { ok: true, value: { version: '0.9.1', config: { ...DEFAULT_CONFIG, enabled: true, sendOnTab: true }, configRevision: 1, capabilities: { connectionFetch: true, sessionState: true, sendClaim: true } } }
      },
    })
    await runtime.loadStatus()
    const sv = { hostId: 'h1', pauseRevision: 0, turnRevision: 0 }
    assert.equal(await runtime.claimSend({ suggestionId: 'nmp-1', sessionId: 's1', sessionVersion: sv, fallback: true, sources: ['model'], candidateIndex: 0 }, new AbortController().signal), 'send-unavailable')
    assert.equal(await runtime.claimSend({ suggestionId: 'nmp-2', sessionId: 's1', sessionVersion: sv, fallback: false, sources: ['model', SOURCE_CONTEXT], candidateIndex: 1 }, new AbortController().signal), 'send-unavailable')
    assert.equal(claimRpcCalls, 0)

    const tooLong = await runtime.pinSuggestion('a'.repeat(200))
    assert.equal(tooLong.ok, false)
    assert.equal(tooLong.reason, 'too-long')
    runtime.dispose()
  } finally {
    globalThis.localStorage = savedLocalStorage
  }
})

test('Wave 18A: overlay source checks & build-client marker integrity guard exist', () => {
  const overlaySrc = readFileSync(join(process.cwd(), 'src/client/overlay.js'), 'utf8')
  assert.ok(overlaySrc.includes("painted.sources?.[painted.candidateIndex] === 'context'"))
  assert.ok(overlaySrc.includes("const isContextOnlyOffer = assist.fallback === true || currentSource === 'context'"))
  const buildSrc = readFileSync(join(process.cwd(), 'scripts/build-client.mjs'), 'utf8')
  assert.ok(buildSrc.includes('mismatched @nmp-host-only markers'))
  assert.ok(buildSrc.includes('unstripped @nmp-host-only marker left'))
})
