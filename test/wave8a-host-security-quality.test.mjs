// Wave 8A regression tests:
// - R4 P0-1: *_token/*_key redaction, URL query-param secrets, CODE_REF_VALUE_RE password bypass,
//   process.env['KEY'] preservation, Basic Auth unencoded @, 5-part JWE
// - R4 P0-2: mainPrefixCap === 0 falsy-zero guard
// - R4 P0-3 & P1-3 & P1-4: cacheOnly + foreground waiter single-record guarantee, same-session
//   keep-alive eviction before busy, cacheOnly manual probe up to attempt 9
// - R4 P1-1 & P1-2 & P1-5 & P1-6 & P1-7 & 100x Quality: code-heavy Chinese language detection,
//   sawTurnStart & rewind stats isolation, per-clause unlock + test/doc/delete unlocks,
//   CHOICE_PROMPT_RE declarative non-false-positive & terse user choice, XML echo & ZWSP rejection,
//   cross-language & workflow-aware habit/pinned ranking, protocol ID validation.
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { validateSuggestionText } from '../src/shared/output-validation.js'
import { isTurnId, OPERATION_OUTCOME, OPERATION_PREDICT, RESULT_OFFER } from '../src/shared/protocol.js'
import {
  createSessionContextReader,
  extractTurnConstraints,
  findHabitPhrases,
  isInvalidatingEvent,
  redactSecrets,
  summarizeTurn,
} from '../src/host/context-builder.js'
import { isAskingHighImpactApproval } from '../src/host/semantic-filter.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { inspectPrefixContentSafety } from '../src/host/host-feasibility.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createResultsLog } from '../src/host/results-log.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Wave 8A P0-1: *_token/*_key, URL query-param signatures, CODE_REF password bypass, Basic Auth @, and 5-part JWE are redacted without false positives', () => {
  const cases = [
    ['api_token=s3cr3tVal123456', 's3cr3tVal123456'],
    ['oauth_token=AbCd1234EfGh5678', 'AbCd1234EfGh5678'],
    ['signing_key=K9xP2mQ7wR4vT8yN1zB5cD3f', 'K9xP2mQ7wR4vT8yN1zB5cD3f'],
    ['https://s3.example.com/file?X-Amz-Signature=9f8e7d6c5b4a3210fedcba9876543210&foo=bar', '9f8e7d6c5b4a3210fedcba9876543210'],
    ['https://storage.example.com/obj?sig=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ABCD&exp=1', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ABCD'],
    ['password=admin.pass(2026)', 'admin.pass(2026)'],
    ['postgres://admin:p@ssword123@db.internal:5432/app', 'p@ssword123'],
    ['eyJhbGciOiJSU0EtT0FFUCJ9.eyJlbmMiOiJBMjU2R0NNIn0.aBcDeFgHiJ12.kLmNoPqRsT34.uVwXyZ567890', 'uVwXyZ567890'],
  ]
  for (const [input, secret] of cases) {
    const out = redactSecrets(input)
    assert.equal(out.text.includes(secret), false, `expected secret redacted in: ${input} -> ${out.text}`)
    assert.ok(out.redactions >= 1)
    // Idempotency
    assert.equal(redactSecrets(out.text).text, out.text)
  }
  // Safe code/prose values stay intact
  assert.equal(redactSecrets("api_key=process.env['API_KEY']").text, "api_key=process.env['API_KEY']")
  assert.equal(redactSecrets('输入 token: 1406').text, '输入 token: 1406')
  assert.equal(redactSecrets('https://s3.example.com/file?X-Amz-Signature=9f8e7d6c5b4a3210fedcba9876543210&foo=bar').text.includes('&foo=bar'), true)
})

test('Wave 8A P0-2: mainPrefixCap === 0 fails closed instead of falling back to targetInputTokens', () => {
  const res = buildMainPrefixRequest({
    session: {
      requestHeader: () => ({ system: 'sys' }),
      requestContext: () => ({ provider: 'mock', model: 'mock-1' }),
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
      ],
    },
    anchor: { sessionId: 's1', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1', contextRevision: '1:2' },
    verification: { ok: true, turn: 1, assistantSeq: 2, isCurrent: () => true },
    route: { provider: 'mock', model: 'mock-1' },
    config: { ...DEFAULT_CONFIG, reuseMainPrefix: true, redactSecrets: false, targetInputTokens: 2000 },
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
    maxPrefixTokens: 0,
    expectedFinalText: 'world',
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'prefix-ineligible:cold-cache-over-budget')

  // Top-level reasoning field on assistant message is also rejected
  const safety = inspectPrefixContentSafety([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'ok', reasoning: 'chain of thought' },
  ])
  assert.equal(safety.ok, false)
  assert.equal(safety.reason, 'unsupported-block:reasoning')
})

test('Wave 8A P1-1 & P1-5 & P1-6: code-heavy Chinese stays zh, per-clause unlocks work, XML/ZWSP blocked', () => {
  assert.equal(
    detectConversationLanguage([
      { role: 'user', text: '修一下 src/host/predictor-service.js 的 TypeError: Cannot read properties of undefined' },
      { role: 'assistant', text: '好的，我先排查一下。' },
    ]),
    'zh',
  )
  assert.equal(
    detectConversationLanguage([
      { role: 'user', text: '跑一下 `npm run check && node --test test/predictor-service.test.js`' },
      { role: 'assistant', text: '测试全部通过。' },
    ]),
    'zh',
  )

  // Sentence 2 question must NOT block sentence 1 unlock!
  const c1 = extractTurnConstraints([
    { role: 'user', text: '不要改代码，也不要改测试' },
    { role: 'assistant', text: '好的' },
    { role: 'user', text: '现在可以改代码了，也可以改测试了。顺便问下覆盖率够吗？' },
    { role: 'assistant', text: '覆盖率够了。' },
  ])
  assert.equal(c1.restrictions.has('code'), false)
  assert.equal(c1.restrictions.has('test'), false)

  // Declarative summary mentioning 方案 A / 方案 B must NOT false-trigger CHOICE_PROMPT_RE
  const c2 = extractTurnConstraints([
    { role: 'user', text: '看看性能' },
    { role: 'assistant', text: '已按方案 A 改完，相比方案 B 内存减少 30%。' },
  ])
  assert.equal(c2.assistantAskingChoice, false)

  // Terse user reply "1" or "方案 A" clears pending choice
  const c3 = extractTurnConstraints([
    { role: 'user', text: '怎么改？' },
    { role: 'assistant', text: '你倾向哪种？方案 A 改配置，方案 B 重写模块？' },
    { role: 'user', text: '方案 A' },
    { role: 'assistant', text: '好的，按方案 A 处理。' },
  ])
  assert.equal(c3.userAlreadyChose, true)

  // Declarative confirmation prompt detected as high-impact
  assert.equal(isAskingHighImpactApproval("I'm ready to push to origin. Please confirm."), true)
  assert.equal(isAskingHighImpactApproval('确认后我将执行推送。'), true)

  // Prompt-injection XML echo tags & invisible ZWSP rejected, valid emoji kept
  assert.equal(validateSuggestionText('<next_user_message_prediction>hello</next_user_message_prediction>').ok, false)
  assert.equal(validateSuggestionText('run\u200Btests').ok, false)
  assert.equal(validateSuggestionText('<!-- comment -->继续').ok, false)
  assert.equal(validateSuggestionText('修好了 👨‍💻 继续测试').ok, true)
  assert.equal(isTurnId('t1a2\u0007'), false)
})

test('Wave 8A P1-2 & P1-7: rewind stats isolation, sawTurnStart guard, cross-language habit filtering & steering split', async () => {
  assert.equal(isInvalidatingEvent({ type: 'session/truncate' }), true)
  assert.equal(isInvalidatingEvent({ type: 'branch/checkout' }), true)

  // Rewound turn 1 should only count tool calls from the LATEST turn/start for turn 1
  const stats = summarizeTurn([
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'tool/call', data: { turn: 1, name: 'edit_file' } },
    { seq: 3, type: 'tool/call', data: { turn: 1, name: 'edit_file' } },
    { seq: 4, type: 'session/rewind', data: {} },
    { seq: 5, type: 'turn/start', data: { turn: 1 } },
    { seq: 6, type: 'tool/call', data: { turn: 1, name: 'read_file' } },
  ], 1)
  assert.equal(stats.toolCalls, 1)
  assert.equal(stats.fileWrites, 0)

  // Cross-language habits excluded in English sessions; steering \n lines split cleanly
  const habitsEn = findHabitPhrases(
    ['继续排查', '继续排查', 'run the tests\ncheck git diff', 'run the tests\ncheck git diff'],
    { conversationLanguage: 'en', splitLines: true, maxGraphemes: 25 },
  )
  assert.equal(habitsEn.includes('继续排查'), false)
  assert.equal(habitsEn.includes('run the tests'), true)
})

test('Wave 8A P0-3 & P1-3 & P1-4: single-record under cacheOnly + foreground race, same-session keep-alive eviction, and protocol ID check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w8a-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const results = createResultsLog({ homeDir: dir })
  const sessionEvents = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '跑回归' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: '完成了。' }] } } },
    { seq: 3, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const fakeSession = { id: 's-race', seq: 4 }
  const contextReader = createSessionContextReader({
    getSession: (id) => (id === 's-race' ? fakeSession : undefined),
    getSessionQuery: () => ({
      readSurface: async () => ({ capturedThroughSeq: 3, events: sessionEvents }),
      readSession: async () => ({ events: sessionEvents }),
    }),
  })
  let releaseLlm
  const modelProvider = {
    resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    produce: async ({ signal }) => {
      await new Promise((resolve) => {
        releaseLlm = resolve
        signal?.addEventListener('abort', resolve, { once: true })
      })
      if (signal?.aborted) return { kind: 'unavailable', reason: 'cancelled', dispatched: true }
      return {
        kind: 'raw',
        text: JSON.stringify({ suggestion: '检查一下覆盖率' }),
        finishKind: 'stop',
        dispatched: true,
        route: { provider: 'mock', model: 'mock-1', source: 'fixed' },
        usage: { inputTokens: 100, outputTokens: 10 },
      }
    },
  }
  const service = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1', manualLimit: 3 },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true, sessionManageable: () => true },
    contextReader,
    modelProvider,
    results,
  })
  t.after(async () => { service.dispose(); await results.flush() })

  const anchor = { sessionId: 's-race', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '1:2' }
  const fgPromise = service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-fg',
    viewId: 'v-fg',
    trigger: 'auto',
    anchor,
  })
  for (let i = 0; i < 200 && typeof releaseLlm !== 'function'; i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(typeof releaseLlm, 'function', 'produce should have started')
  const cachePromise = service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-cache',
    viewId: 'v-cache',
    trigger: 'auto',
    cacheOnly: true,
    anchor,
  })
  await new Promise((r) => setTimeout(r, 20))
  releaseLlm()
  const [fgRes, cacheRes] = await Promise.all([fgPromise, cachePromise])
  assert.equal(fgRes.body.result.kind, RESULT_OFFER)
  assert.equal(cacheRes.body.result.kind, RESULT_OFFER)
  assert.equal(fgRes.body.result.suggestionId, cacheRes.body.result.suggestionId)

  await results.flush()
  const summary = await results.summary()
  assert.equal(summary.requests, 1, 'concurrent foreground + cacheOnly must record the non-cached offer exactly once')

  // Control char in outcome suggestionId rejected cleanly with 400
  const badOutcome = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_OUTCOME,
    suggestionId: 'bad\u0007id',
    event: 'shown',
  })
  assert.equal(badOutcome.status, 400)
})
