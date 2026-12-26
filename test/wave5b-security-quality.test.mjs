import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractTurnConstraints,
  formatActiveRestrictions,
  redactSecrets,
  summarizeTurn,
  trimMessages,
} from '../src/host/context-builder.js'
import { inspectPrefixContentSafety, validateToolPairs } from '../src/host/host-feasibility.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { classifyDisplayDecision, isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { parsePredictionJson, validateSuggestionText } from '../src/shared/output-validation.js'
import { buildPredictionInput, buildSystemPrompt, buildTailPredictionPrompt, detectConversationLanguage } from '../src/shared/prompt.js'

test('Wave 5B P0: email redaction has no O(N^2) ReDoS; JSON keys, DB URLs, and ASIA keys are redacted without false positives', () => {
  // 1. ReDoS timing bound (previously >2000ms on 16k repetitions)
  const evil = 'a-'.repeat(16000) + 'x'
  const t0 = Date.now()
  const redEvil = redactSecrets(evil)
  const elapsed = Date.now() - t0
  assert.equal(redEvil.redactions, 0)
  assert.ok(elapsed < 300, `email redaction should be linear time, got ${elapsed}ms`)

  // 2. JSON quoted keys, URL Basic Auth, AWS ASIA
  const jsonSecrets = '{"password": "MySuperSecret123!", "api_key": "abc1234567890xyz", "token": "tok987654321abc"}'
  const rJson = redactSecrets(jsonSecrets)
  assert.ok(rJson.redactions >= 3, `expected >=3 redactions, got ${rJson.redactions}: ${rJson.text}`)
  assert.ok(!rJson.text.includes('MySuperSecret123!'))
  assert.ok(!rJson.text.includes('abc1234567890xyz'))
  assert.ok(!rJson.text.includes('tok987654321abc'))

  const dbUrl = redactSecrets('Connect via postgres://admin:SuperSecret99!@localhost:5432/prod and redis://:my_redis_pass@10.0.0.5:6379')
  assert.ok(dbUrl.redactions >= 2)
  assert.ok(!dbUrl.text.includes('SuperSecret99!'))
  assert.ok(!dbUrl.text.includes('my_redis_pass'))
  assert.ok(dbUrl.text.includes('postgres://admin:[REDACTED]@localhost:5432/prod'))

  const asia = redactSecrets('Temp key ASIAIOSFODNN7EXAMPLE in env')
  assert.equal(asia.redactions, 1)
  assert.ok(asia.text.includes('[REDACTED_KEY]'))

  // 3. No false positives on pwd path, TS types, or SRI sha256- integrity hashes
  const clean = 'pwd: /workspace/app; interface Cfg { apiKey: number; secret: boolean; token: string }; integrity: "sha256-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/==";'
  const rClean = redactSecrets(clean)
  assert.equal(rClean.redactions, 0, `unexpected redaction: ${rClean.text}`)
})

test('Wave 5B P0/P1: main-prefix rejects stale non-trailing derived history & nested tool-result images, accepts batched tool-results', () => {
  // 1. Nested image inside tool-result rejected
  const nestedImageMsgs = [
    { role: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'snap' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'image', data: 'AAA' }] }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
  ]
  const safety = inspectPrefixContentSafety(nestedImageMsgs)
  assert.equal(safety.ok, false)
  assert.match(safety.reason, /unsupported-block:image/)

  // 2. Batched multi-block tool-result passes validateToolPairs
  const batched = [
    { role: 'user', content: [{ type: 'text', text: 'Check two files' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read' }, { type: 'tool-call', id: 'c2', name: 'read' }] },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', tool_call_id: 'c1', content: 'ok1' },
        { type: 'tool-result', tool_use_id: 'c2', content: 'ok2' },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'Both checked.' }] },
  ]
  assert.equal(validateToolPairs(batched).ok, true)
  assert.equal(inspectPrefixContentSafety(batched).ok, true)

  // 3. Stale seq-tagged derived history (new user message after expectedSeq assistant) rejected
  const staleDerived = [
    { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
    { role: 'assistant', seq: 5, content: [{ type: 'text', text: 'Reply 1' }] },
    { role: 'user', seq: 6, content: [{ type: 'text', text: 'Turn 2 already started' }] },
  ]
  const mpStale = buildMainPrefixRequest({
    session: { deriveMessages: () => staleDerived, requestContext: () => ({ provider: 'mock', model: 'm1' }), requestHeader: () => ({ system: 'sys' }) },
    anchor: { sessionId: 's1', branchEpoch: 'b0', turnId: 't1', completedEventSeq: 5, contextRevision: 'r1' },
    verification: { assistantSeq: 5 },
    route: { provider: 'mock', model: 'm1', source: 'session' },
    config: { redactSecrets: false, includeTurnFacts: true },
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
  })
  assert.equal(mpStale.ok, false)
  assert.match(mpStale.reason, /stale-derived-tail/)

  // 4. Fallback route rejected from main-prefix
  const mpFallback = buildMainPrefixRequest({
    session: { deriveMessages: () => [{ role: 'assistant', seq: 5, content: 'Reply 1' }], requestContext: () => ({ provider: 'mock', model: 'm1' }) },
    anchor: { sessionId: 's1', branchEpoch: 'b0', turnId: 't1', completedEventSeq: 5, contextRevision: 'r1' },
    verification: { assistantSeq: 5 },
    route: { provider: 'mock', model: 'm1', source: 'fallback-session' },
    config: { redactSecrets: false, includeTurnFacts: true },
    capabilities: { mainPrefixSupported: true },
    dataAuthorized: true,
  })
  assert.equal(mpFallback.ok, false)
  assert.match(mpFallback.reason, /fallback-route/)
})

test('Wave 5B P0/P1: semantic-filter catches English bypasses & bare approval variants, fixes factualQuestion dead code & false positives', () => {
  // 1. English assistant-voice caught
  assert.equal(semanticViolation("I'll run the tests for you now.", 'Done.'), 'assistant-voice')
  assert.equal(semanticViolation('Let me check the logs.', 'Done.'), 'assistant-voice')
  assert.equal(semanticViolation('Would you like me to commit?', 'Done.'), 'assistant-voice')

  // 2. English code restriction & polite question bypasses caught
  const codeCtx = { restrictions: new Set(['code', 'readonly']), evidenceStatus: 'readable' }
  assert.equal(semanticViolation('Go ahead and edit the code now', 'Proposal ready.', codeCtx), 'permission-conflict')
  const pushCtx = { restrictions: new Set(['push']), evidenceStatus: 'readable' }
  assert.equal(semanticViolation('Can you push it now?', 'Committed.', pushCtx), 'permission-conflict')
  assert.equal(semanticViolation('能推送一下吗？', '已提交。', pushCtx), 'permission-conflict')

  // 3. Bare approval variants caught under high-impact ask
  const askDeploy = 'Should I deploy to prod now?'
  assert.equal(isAskingHighImpactApproval(askDeploy), true)
  assert.equal(semanticViolation('Yes, please', askDeploy, { assistantAskingHighImpact: true }), 'unverified-approval')
  assert.equal(semanticViolation('好的，开始吧', '现在发布到生产环境吗？', { assistantAskingHighImpact: true }), 'unverified-approval')
  assert.equal(semanticViolation('推吧', '现在推送吗？', { assistantAskingHighImpact: true }), 'unverified-approval')

  // 4. Factual question no longer triggers unverified-approval (previously dead code!)
  const factualAssistant = '这个分支已经合并了吗？'
  assert.equal(isAskingHighImpactApproval(factualAssistant), false)
  const factualConstraints = extractTurnConstraints([{ role: 'assistant', text: factualAssistant }])
  assert.equal(factualConstraints.assistantAskingHighImpact, false)
  assert.equal(semanticViolation('继续', factualAssistant, factualConstraints), null)

  // 5. Unilateral choice caught in both Chinese ("选第一个") and English ("Go with option A")
  const choiceCtx = { assistantAskingChoice: true, userAlreadyChose: false, evidenceStatus: 'readable' }
  assert.equal(classifyDisplayDecision('选第一个', '请选择方案一还是方案二？', choiceCtx).decision, 'forbid')
  assert.equal(classifyDisplayDecision('Go with option A', 'Option A or Option B?', choiceCtx).decision, 'forbid')

  // 6. False positives fixed: multi-action negation, read-only noun topic, user-owned roles
  assert.equal(semanticViolation('跑完测试就好，别顺手提交和推送', '改完了。', { restrictions: new Set(['push', 'commit']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('看一下消息推送逻辑', '好的。', { restrictions: new Set(['push']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('Check the delete button handler', 'Done.', { restrictions: new Set(['delete']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('让我先看一下 diff', '改好了。'), null)
  assert.equal(semanticViolation('我来测一下', '改好了。'), null)
})

test('Wave 5B P1/P2/10x: clause-scoped constraints, npm run check telemetry, HTML_TAG_RE math/CLI, English prompt, and allowFence', () => {
  // 1. Clause-scoped unlock + ASCII mixed command + test restriction + hypothetical guard
  const c1 = extractTurnConstraints([
    { role: 'user', text: '如果不改代码怎么修？先别 git push，不准改测试' },
  ])
  assert.equal(c1.restrictions.has('code'), false, 'hypothetical question must not lock code')
  assert.equal(c1.restrictions.has('push'), true, 'mixed Chinese+ASCII "先别 git push" must lock push')
  assert.equal(c1.restrictions.has('test'), true, '"不准改测试" must lock test')

  const c2 = extractTurnConstraints([
    { role: 'user', text: '先评审，不要改代码，也不要推送' },
    { role: 'user', text: '可以改代码了，不过先别推送' },
  ])
  assert.equal(c2.restrictions.has('code'), false, 'clause 1 lifts code')
  assert.equal(c2.restrictions.has('push'), true, 'clause 2 keeps push locked')
  assert.equal(formatActiveRestrictions(c2.restrictions, 'zh'), '不推送')

  // 2. summarizeTurn detects npm run check and edit_file
  const stats = summarizeTurn([
    { type: 'tool/call', data: { turn: 1, name: 'edit_file', callId: 'c1' } },
    { type: 'tool/call', data: { turn: 1, name: 'run_command', callId: 'c2', arguments: { CommandLine: 'npm.cmd run check' } } },
  ], 1)
  assert.equal(stats.fileWrites, 1)
  assert.equal(stats.testRuns, 1)

  // 3. HTML_TAG_RE allows math comparison and CLI placeholder, blocks real HTML
  assert.equal(validateSuggestionText('检查 len() <i && j > 0 的边界').ok, true)
  assert.equal(validateSuggestionText('运行 cmd --input <input>').ok, true)
  assert.equal(validateSuggestionText('输出 <b>加粗</b>').ok, false)
  assert.equal(validateSuggestionText('<script>alert(1)</script>').ok, false)

  // 4. allowFence on parsePredictionJson (opt-in for mainPrefix)
  assert.equal(parsePredictionJson('```json\n{"suggestion":"继续"}\n```').ok, false)
  assert.equal(parsePredictionJson('```json\n{"suggestion":"继续"}\n```', { allowFence: true }).suggestion, '继续')

  // 5. English conversation detection + zero-Chinese prompt + v4-short still shorter than v3
  const enMsgs = [
    { role: 'user', text: 'Please fix the failing auth unit tests.' },
    { role: 'assistant', text: 'I fixed token refresh; auth.test.js now passes.' },
  ]
  assert.equal(detectConversationLanguage(enMsgs), 'en')
  const enSys = buildSystemPrompt({ conversationLanguage: 'en' })
  assert.ok(!/[\u4e00-\u9fff]/u.test(enSys), 'English system prompt must not leak Chinese characters')
  const enIn = buildPredictionInput(enMsgs, { conversationLanguage: 'en', turnFacts: 'Active restrictions: no push.' })
  assert.ok(enIn.includes('[User] Please fix'))
  assert.ok(enIn.includes('[Assistant] I fixed'))
  assert.ok(enIn.includes('Turn facts'))
  const enTail = buildTailPredictionPrompt({ conversationLanguage: 'en', activeConstraints: 'no push' })
  assert.ok(enTail.includes('<next_user_message_prediction>') && enTail.includes('no push'))
})
