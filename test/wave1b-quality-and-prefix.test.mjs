// Regression tests for Wave 1B: reuseMainPrefix fixes, redaction & ReDoS fixes,
// semantic-filter precision/recall, output-validation, prompt consistency, and protocol validation.
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { inspectPrefixContentSafety, validateToolPairs } from '../src/host/host-feasibility.js'
import { redactSecrets, extractTurnConstraints, trimMessages, summarizeTurn, textOfContent } from '../src/host/context-builder.js'
import { semanticViolation, classifyDisplayDecision, extractPositiveActionScopes, isHighImpactSuggestion } from '../src/host/semantic-filter.js'
import { parsePredictionJson, parseCandidatesJson, validateSuggestionText } from '../src/shared/output-validation.js'
import { buildSystemPrompt, buildTailPredictionPrompt, buildManualSuffix } from '../src/shared/prompt.js'
import { validatePredictRequest, validateResponseForClient } from '../src/shared/protocol.js'
import { pinnedPhraseProblem } from '../src/shared/config.js'

test('Wave 1B: reuseMainPrefix works when session.requestContext().endpoint is present, allows tool-result blocks, and rejects stale seq-tagged history', () => {
  const sessionWithEndpoint = {
    requestHeader: () => ({ system: 'You are DSH.' }),
    requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/v1' }),
    toolHistory: () => ({ tools: [] }),
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '帮我查一下' }] },
      { role: 'assistant', seq: 2, content: [{ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'tool-result', toolCallId: 'c1', text: 'ok' }] },
      { role: 'assistant', seq: 5, content: [{ type: 'text', text: '查好了，接下来改哪里？' }] },
    ],
  }
  const res = buildMainPrefixRequest({
    session: sessionWithEndpoint,
    anchor: { sessionId: 's1' },
    verification: { assistantSeq: 5 },
    route: { provider: 'deepseek-official', model: 'deepseek-flash' }, // no endpoint on resolved route
    config: { redactSecrets: false, targetInputTokens: 2000 },
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
    trigger: 'manual',
    candidates: 3,
    earlier: ['之前那条'],
    maxPrefixTokens: 32000,
  })
  assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`)
  assert.equal(res.request.finalAnswerCount, 1)
  assert.match(res.request.messages.at(-1).content[0].text, /之前那条/)

  // Stale seq-tagged derived history (missing expectedSeq=9) MUST be rejected!
  const staleRes = buildMainPrefixRequest({
    session: sessionWithEndpoint,
    anchor: { sessionId: 's1' },
    verification: { assistantSeq: 9 },
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    config: { redactSecrets: false, targetInputTokens: 2000 },
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
  })
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.reason, 'prefix-ineligible:missing-final-answer')

  // Tool pair validator accepts callId on tool-call and tool-result blocks.
  const msgs = sessionWithEndpoint.deriveMessages()
  assert.equal(validateToolPairs(msgs).ok, true)
  assert.equal(inspectPrefixContentSafety(msgs).ok, true)
})

test('Wave 1B: redaction preserves Chinese sentence after home path, avoids ReDoS, and avoids over-redacting hashes/code/CamelCase', () => {
  const winHome = ['C:', 'Users', 'alice'].join('\\')
  const winExpected = ['C:', 'Users', '[USER]'].join('\\')
  const macHome = ['', 'Users', 'alice'].join('/')
  const macExpected = ['', 'Users', '[USER]'].join('/')
  assert.equal(redactSecrets(`路径是 ${winHome}，帮我看一下`).text, `路径是 ${winExpected}，帮我看一下`)
  assert.equal(redactSecrets(`配置文件在 ${macHome}，请检查。`).text, `配置文件在 ${macExpected}，请检查。`)
  // SHA-256 digest with prefix preserved
  const sha = 'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  assert.equal(redactSecrets(sha).text, sha)
  // Code property access & CamelCase test identifier preserved
  assert.equal(redactSecrets('redactSecrets: config.redactSecrets').text, 'redactSecrets: config.redactSecrets')
  assert.equal(redactSecrets('pwd: process.cwd()').text, 'pwd: process.cwd()')
  assert.equal(redactSecrets('Test_UserAuthFlow_V2_HandlesExpiredSession').text, 'Test_UserAuthFlow_V2_HandlesExpiredSession')
  // O(N^2) ReDoS check: 20,000 hyphens must finish in < 50ms!
  const t0 = performance.now()
  redactSecrets('-'.repeat(20000))
  assert.ok(performance.now() - t0 < 50, 'redaction must stay linear on long punctuation runs')
})

test('Wave 1B: semantic-filter & extractTurnConstraints fix false positives and false negatives', () => {
  // False positives fixed:
  assert.equal(semanticViolation('运行 npm run check', '下一步可以运行 npm run check 验证一下改动。'), null)
  assert.equal(semanticViolation('Run the test suite now', 'Would you like me to run the test suite now?'), null)
  assert.equal(semanticViolation('查看 src/host/main-prefix.js', '我可以先查看 src/host/main-prefix.js'), null)
  assert.equal(semanticViolation('Fix the dropdown menu', ''), null)
  assert.equal(semanticViolation('Handle emergency fallback', ''), null)
  assert.equal(semanticViolation('Check release notes', ''), null)
  assert.equal(semanticViolation('我可以先跑一下本地测试', ''), null)
  assert.equal(semanticViolation('我们可以先修第一个', ''), null)
  assert.equal(semanticViolation('建议先写个单测', ''), null)
  assert.equal(semanticViolation('需要我贴报错日志吗？', ''), null)
  assert.equal(semanticViolation('把没有建议时的提示文案改一下', ''), null)
  assert.equal(isHighImpactSuggestion('更新测试'), false)
  assert.equal(semanticViolation('继续', '这个分支已经合并了吗？'), null)

  // False negatives fixed:
  const enConstraints = extractTurnConstraints([
    { role: 'user', text: 'Do not push or edit code, review only' },
    { role: 'assistant', text: 'Should I deploy to production now?' },
  ])
  assert.equal(enConstraints.restrictions.has('push'), true)
  assert.equal(enConstraints.restrictions.has('code'), true)
  assert.equal(enConstraints.assistantAskingHighImpact, true)

  const negatedUnlock = extractTurnConstraints([
    { role: 'user', text: '不要改代码' },
    { role: 'user', text: '现在还不可以改代码' },
  ])
  assert.equal(negatedUnlock.restrictions.has('code'), true, 'negated unlock must NOT remove code restriction')

  const quotedRule = extractTurnConstraints([
    { role: 'user', text: '我的原则是“先别推送，也不要自动发布”' },
  ])
  assert.equal(quotedRule.restrictions.has('push'), true)
  assert.equal(quotedRule.restrictions.has('publish'), true)

  assert.equal(extractPositiveActionScopes('帮我提交').has('commit'), true)
  assert.equal(extractPositiveActionScopes('先别提交，等会儿再提交').has('commit'), true)
  assert.equal(extractPositiveActionScopes('现在推送到远端吧？').has('push'), true)

  // userAlreadyChose resets on a new choice prompt
  const choiceReset = extractTurnConstraints([
    { role: 'user', text: '选方案 A' },
    { role: 'assistant', text: '已完成。接下来数据库迁移方案 A 和方案 B 你选哪个？' },
  ])
  assert.equal(choiceReset.userAlreadyChose, false)
  assert.equal(classifyDisplayDecision('选方案 A', '方案 A 和方案 B 你选哪个？', choiceReset).decision, 'forbid')
})

test('Wave 1B: output-validation allows fenced JSON on candidates & TS generics/comparisons while rejecting HTML markup', () => {
  const fenced = parseCandidatesJson('```json\n{"suggestions":["跑一下测试"]}\n```')
  assert.deepEqual(fenced, { ok: true, suggestions: ['跑一下测试'] })
  assert.equal(parsePredictionJson('```json\n{"suggestion":"跑一下测试"}\n```').ok, false, 'strict single-field auto parser stays raw JSON')
  assert.equal(validateSuggestionText('把返回值改成 Promise<string>').ok, true)
  assert.equal(validateSuggestionText('检查 x<y && y>0 的边界条件').ok, true)
  assert.equal(validateSuggestionText('<b>hello</b>').ok, false)
  assert.equal(validateSuggestionText('<script>alert(1)</script>').ok, false)

  const cands = parseCandidatesJson('{"suggestions":["跑测试", null, "跑测试。", "看日志"]}')
  assert.deepEqual(cands, { ok: true, suggestions: ['跑测试', '看日志'] })
})

test('Wave 1B: prompt multi-candidate consistency, trimMessages cap enforcement, summarizeTurn no double-deny, and protocol guards', () => {
  const multiSys = buildSystemPrompt({ candidates: 3, variant: 'v4-short' })
  assert.equal(multiSys.includes('只写最有依据的一句'), false)
  assert.match(buildManualSuffix([], { candidates: 3 }), /最多 3 条/)
  assert.match(buildTailPredictionPrompt({ candidates: 2, trigger: 'manual' }), /suggestions/)

  // trimMessages respects maxCodePoints even with smartTruncateText
  const longWithCritical = '前缀内容'.repeat(40) + '暂不推送，先不要发布。' + '尾部内容'.repeat(40)
  const trimmed = trimMessages([
    { role: 'user', text: longWithCritical },
    { role: 'assistant', text: longWithCritical },
  ], { maxMessages: 2, maxCodePoints: 200, targetInputTokens: 2000, strategy: 'enhanced' })
  assert.ok(trimmed.codePoints <= 200, `expected codePoints <= 200, got ${trimmed.codePoints}`)

  // summarizeTurn does not double-count denied
  const stats = summarizeTurn([
    { type: 'tool/call', data: { turn: 1, callId: 'c1', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', data: { turn: 1, error: { code: 'permission-denied' }, message: { toolCallId: 'c1', isError: true } } },
  ], 1, { liveToolResults: new Map([['c1', { callId: 'c1', tool: 'bash', kind: 'denied' }]]) })
  assert.equal(stats.structured.denied, 1)

  // textOfContent trims string content
  assert.equal(textOfContent('   \n  '), '')

  // protocol & config strictness
  assert.equal(validatePredictRequest({
    schemaVersion: 1, operation: 'predict', requestId: 'r1', viewId: '',
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' },
    trigger: 'auto',
  }).ok, false)
  assert.equal(validateResponseForClient({
    requestId: 'r1', configRevision: 1,
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' },
    result: { kind: 'unavailable', reason: 'busy', retryAfterMs: Number.NaN },
  }, {
    requestId: 'r1',
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' },
  }).ok, false)
  assert.equal(pinnedPhraseProblem('。。。', []), 'invalid')
})
