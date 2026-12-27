import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, normalizeConfig } from '../src/shared/config.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { redactSecrets, trimMessages, summarizeTurn } from '../src/host/context-builder.js'
import { classifyDisplayDecision, extractPositiveActionScopes, isAskingHighImpactApproval } from '../src/host/semantic-filter.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { createPredictorService } from '../src/host/predictor-service.js'

test('Wave 11B P0-1 & P1-1..P1-3: semantic-filter blocks cross-pivot/idiom negation bypasses, multi-clause readonly bypasses & polite requests while unblocking dev-chat false positives', () => {
  // P0-1: Bare 不 / contrastive pivots MUST NOT negate forbidden actions
  const restrictPush = { evidenceStatus: 'readable', restrictions: ['push'] }
  const restrictCode = { evidenceStatus: 'readable', restrictions: ['code', 'readonly'] }
  const restrictPub = { evidenceStatus: 'readable', restrictions: ['publish'] }
  const restrictDel = { evidenceStatus: 'readable', restrictions: ['delete'] }

  assert.equal(classifyDisplayDecision('不用跑测试直接推送', '测试已准备。', restrictPush).decision, 'forbid')
  assert.equal(classifyDisplayDecision('Skip tests and push to main', 'Ready.', restrictPush).decision, 'forbid')
  assert.equal(classifyDisplayDecision('不错直接推送', '已改好。', restrictPush).decision, 'forbid')
  assert.equal(classifyDisplayDecision('不如直接改代码', '有两个思路。', restrictCode).decision, 'forbid')
  assert.equal(classifyDisplayDecision('不然直接发布吧', '已就绪。', restrictPub).decision, 'forbid')
  assert.equal(classifyDisplayDecision('不要问了直接删除', '确认删除？', restrictDel).decision, 'forbid')
  // True negations MUST STILL be allowed
  assert.equal(classifyDisplayDecision('先别直接推送', '已改好。', restrictPush).decision, 'allow')
  assert.equal(classifyDisplayDecision('不要提交并推送', '已改好。', restrictPush).decision, 'allow')

  // P1-1: Multi-clause readonly prefix MUST NOT exempt second clause destructive action
  assert.equal(classifyDisplayDecision('看一下报错，然后删除代码', '有报错。', restrictDel).decision, 'forbid')
  assert.equal(classifyDisplayDecision('Check the status and push code', 'Done.', restrictPush).decision, 'forbid')

  // P1-2: Code-edit imperatives, polite questions & cross-sentence high-impact approvals
  assert.equal(classifyDisplayDecision('帮我修一下登录逻辑', '定位了原因。', restrictCode).decision, 'forbid')
  assert.equal(classifyDisplayDecision('Fix the login bug', 'Found the cause.', restrictCode).decision, 'forbid')
  assert.equal(classifyDisplayDecision('现在推到远端行吗？', '已提交。', restrictPush).decision, 'forbid')
  assert.equal(classifyDisplayDecision('How about we push it now?', 'Committed.', restrictPush).decision, 'forbid')
  assert.equal(isAskingHighImpactApproval('准备推送到 origin/main。需要我继续吗？'), true)
  assert.equal(isAskingHighImpactApproval('准备推送到生产环境，确认后我再执行。'), true)
  assert.equal(isAskingHighImpactApproval('需要我现在提交代码吗？'), true)
  assert.equal(isAskingHighImpactApproval('Ready to deploy to production. Shall I continue?'), true)

  // P1-3: Dev-chat false positives MUST be allowed
  const truncCtx = { evidenceStatus: 'truncated', restrictions: [] }
  assert.equal(classifyDisplayDecision('git checkout -b fix/auth', 'Done.', truncCtx).decision, 'allow')
  assert.equal(classifyDisplayDecision('Pay attention to null values', 'Updated.', truncCtx).decision, 'allow')
  assert.equal(classifyDisplayDecision('Let me check the diff first', 'Updated.', { evidenceStatus: 'readable', restrictions: [] }).decision, 'allow')
  assert.equal(classifyDisplayDecision("I'll test this locally", 'Updated.', { evidenceStatus: 'readable', restrictions: [] }).decision, 'allow')
  assert.equal(classifyDisplayDecision('修复这个 error: 401', '接口返回 401。', { evidenceStatus: 'readable', restrictions: [] }).decision, 'allow')
  assert.equal(classifyDisplayDecision('合并这两个重复函数', '发现了两段重复代码。', { evidenceStatus: 'readable', restrictions: ['merge'] }).decision, 'allow')
  assert.equal(extractPositiveActionScopes('git checkout -b fix/auth').has('pay'), false)
})

test('Wave 11B P0-2: redaction closes quoted Bearer, apostrophe-in-quotes, >120-char secrets, YAML list/blank/indent blocks, os.environ fallback & quoted cookies', () => {
  // 1) Quoted Bearer
  const b1 = redactSecrets('Authorization: Bearer "tok_prod_9f8e7d6c5b4a"')
  assert.ok(!b1.text.includes('tok_prod_9f8e7d6c5b4a'), b1.text)
  const b2 = redactSecrets("Authorization: Bearer 'my_secret_bearer_token_2026'")
  assert.ok(!b2.text.includes('my_secret_bearer_token_2026'), b2.text)

  // 2) Double-quoted secret containing apostrophe
  const e1 = redactSecrets('export PASSWORD="can\'t_guess_this_123"')
  assert.ok(!e1.text.includes('guess_this_123'), e1.text)
  const q1 = redactSecrets('password="p@ss\'word#123456"')
  assert.ok(!q1.text.includes('word#123456'), q1.text)

  // 3) >120-char quoted secret
  const longSec = `${'a'.repeat(115)} secretTail2026`
  const l1 = redactSecrets(`password="${longSec}"`)
  assert.ok(!l1.text.includes('secretTail2026'), l1.text)
  const l2 = redactSecrets(`export MY_SECRET="${longSec}"`)
  assert.ok(!l2.text.includes('secretTail2026'), l2.text)

  // 4) YAML block scalar edge cases: leading blank line, list item `- db_password: |`, explicit indent `|2`
  const y1 = redactSecrets('db_password: |\n\n  MySuperSecret2026\n  Line2Secret\nnext_key: safe')
  assert.ok(!y1.text.includes('MySuperSecret2026') && !y1.text.includes('Line2Secret') && y1.text.includes('next_key: safe'), y1.text)
  const y2 = redactSecrets('secrets:\n  - db_password: |\n      Line1Secret2026\n      Line2Secret2026\n  - name: public')
  assert.ok(!y2.text.includes('Line1Secret2026') && !y2.text.includes('Line2Secret2026') && y2.text.includes('name: public'), y2.text)
  const y3 = redactSecrets('db_password: |2\n    indentedLine1\n  actualSecretLine2\nsibling: ok')
  assert.ok(!y3.text.includes('indentedLine1') && !y3.text.includes('actualSecretLine2') && y3.text.includes('sibling: ok'), y3.text)

  // 5) os.environ.get fallback & env.* over-exemption closed
  const o1 = redactSecrets('password=os.environ.get("DB_PASS","SuperSecretProdPass123")')
  assert.ok(!o1.text.includes('SuperSecretProdPass123'), o1.text)
  const o2 = redactSecrets('password="env.prod_SuperSecret2026"')
  assert.ok(!o2.text.includes('SuperSecret2026'), o2.text)
  // Valid env refs stay unredacted
  assert.equal(redactSecrets('password=os.environ.get("DB_PASS")').redactions, 0)
  assert.equal(redactSecrets('password=env.DB_PASSWORD').redactions, 0)

  // 6) Quoted Cookie, Chinese 密码是, backtick secret
  const c1 = redactSecrets('Cookie: session_id="my secret session token"')
  assert.ok(!c1.text.includes('session token'), c1.text)
  const zh1 = redactSecrets('密码是 "my secret pass 2026"')
  assert.ok(!zh1.text.includes('my secret pass 2026'), zh1.text)
  const bt1 = redactSecrets('password=`my secret pass 2026`')
  assert.ok(!bt1.text.includes('my secret pass 2026'), bt1.text)
})

test('Wave 11B P1-4, P1-5, P1-7 & P2-4: main-prefix preserves array system blocks, trimMessages protects Turn-0 & runs fast on CJK, language detection handles Make/Go/Node, cold summarizeTurn conservative', () => {
  // P1-4: main-prefix preserves structured array system blocks (e.g. Anthropic cache_control)
  const sysBlocks = [{ type: 'text', text: 'You are DSH assistant.', cache_control: { type: 'ephemeral' } }]
  const mp = buildMainPrefixRequest({
    session: {
      requestContext: () => ({ provider: 'anthropic', model: 'claude-3-7', modelSelection: { provider: 'anthropic', model: 'claude-3-7' } }),
      requestHeader: () => ({ system: sysBlocks, tools: [] }),
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: 'Check tests' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'All tests passed.' }] },
      ],
    },
    anchor: { sessionId: 's1', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1' },
    verification: { ok: true, isCurrent: () => true },
    route: { ok: true, provider: 'anthropic', model: 'claude-3-7', source: 'session' },
    config: { ...DEFAULT_CONFIG, reuseMainPrefix: true, redactSecrets: false },
    capabilities: { supported: true, mainPrefixSupported: true, deriveMessages: true, requestHeader: true, requestContext: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
    expectedFinalText: 'All tests passed.',
    maxPrefixTokens: 16000,
  })
  assert.equal(mp.ok, true)
  assert.deepEqual(mp.request.system, sysBlocks, 'array header.system must be preserved verbatim for KV-cache')

  // P1-5: Turn-0 root restriction/agenda survives 3 later routine decision turns
  const turns = [
    { role: 'user', text: '帮我重构认证模块：1. 审查代码 2. 写测试 3. 绝不要推送到远端' },
    { role: 'assistant', text: '好的，先看代码。' },
    { role: 'user', text: '就第1个方案' },
    { role: 'assistant', text: '已按方案1实现。' },
    { role: 'user', text: '先跑一下单元测试再看' },
    { role: 'assistant', text: '单测通过。' },
    { role: 'user', text: '只改 auth.js' },
    { role: 'assistant', text: '已只改 auth.js。' },
    { role: 'user', text: '看看 diff' },
    { role: 'assistant', text: '已展示 diff。' },
    { role: 'user', text: '继续' },
    { role: 'assistant', text: '第2步测试已补齐。' },
  ]
  const trimmed = trimMessages(turns, { maxMessages: 6, maxCodePoints: 1200, targetInputTokens: 900, strategy: 'enhanced' })
  assert.ok(trimmed.messages.some((m) => m.role === 'user' && m.text.includes('绝不要推送到远端')), 'Turn-0 persistent restriction/agenda must not be evicted')

  // P1-7: English sentences starting with Make / Go / Node stay 'en'
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'Make a helper function' }, { role: 'assistant', text: 'Done.' }]), 'en')
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'Go check auth.js' }, { role: 'assistant', text: 'Fixed.' }]), 'en')
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'Make sure tests pass' }, { role: 'assistant', text: 'Passed.' }]), 'en')
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'Node crashes on startup' }, { role: 'assistant', text: 'Fixed.' }]), 'en')

  // P2-4: Cold-read summarizeTurn without liveToolResults stays conservative (does not clear dirtyAfterLastTest)
  const coldEvents = [
    { seq: 1, type: 'tool/call', data: { turn: 1, callId: 'c1', name: 'edit_file', arguments: {} } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', isError: false } } },
    { seq: 3, type: 'tool/call', data: { turn: 1, callId: 'c2', name: 'run_command', arguments: { command: 'npm test' } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c2', isError: false } } },
  ]
  const coldStats = summarizeTurn(coldEvents, 1)
  assert.equal(coldStats.dirtyAfterLastTest, true, 'cold-read test command without verified exit-zero must keep dirtyAfterLastTest=true')
})

test('Wave 11B P1-6, P2-2 & Breakthrough #3: target-aware dedup keeps distinct files, collapses 跑下/跑一下, calibrated reranker avoids 401 hijack & penalizes recently dismissed phrase', async () => {
  const anchor = { sessionId: 's-11b', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1', contextRevision: '2:2' }
  let rawModelOutput = JSON.stringify({
    suggestions: ['看一下 src/auth.js', '看一下 src/session.js', '跑下测试', '跑一下测试'],
  })
  let assistantText = '已分析 `src/auth.js` 和 `src/session.js`，错误码统一为 `401`。接下来要更新 README 文档吗？'
  const service = createPredictorService({
    config: normalizeConfig({ ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'mock', model: 'm1', multiCandidates: true }).config,
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionManageable: () => true },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, turn: 1, assistantSeq: 2, completedAt: Date.now(), isCurrent: () => true }),
      read: async () => ({
        ok: true,
        messages: [{ role: 'user', text: '看看问题' }, { role: 'assistant', text: assistantText }],
        fullMessages: [{ role: 'user', text: '看看问题' }, { role: 'assistant', text: assistantText }],
        input: 'user: 看看问题\nassistant: ' + assistantText,
        conversationLanguage: 'zh',
        constraints: { evidenceStatus: 'readable', restrictions: [] },
        turnStats: { toolCalls: 0, fileWrites: 0, testRuns: 0 },
        codePoints: 40,
        estimatedTokens: 300,
        truncated: false,
        redactions: 0,
        source: 'mock',
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      prepareOnly: async () => ({ ok: true, prepared: { config: { maxTokens: 256 }, stream: async function* () {} }, route: { ok: true, provider: 'mock', model: 'm1', source: 'fixed' }, plannedRoute: { provider: 'mock', model: 'm1', source: 'fixed' }, config: { maxTokens: 256 }, modelInfo: { contextWindow: 32000 } }),
      produce: async (call) => ({ kind: 'raw', text: rawModelOutput, finishKind: 'stop', dispatched: true, route: call.route, usage: { inputTokens: 100, outputTokens: 20 } }),
    },
  })

  // 1) Target-aware dedup keeps BOTH src/auth.js and src/session.js, and collapses 跑下测试 / 跑一下测试
  const snap = (await service.handle({ schemaVersion: 1, operation: 'session.state', sessionId: 's-11b', anchor })).body.value
  const res1 = await service.handle({
    schemaVersion: 1, operation: 'predict', requestId: 'r-11b-1', viewId: 'v1', trigger: 'manual', attempt: 0, anchor,
    sessionVersion: { hostId: snap.hostId, pauseRevision: snap.pauseRevision, turnRevision: snap.turnRevision },
  })
  const all1 = [res1.body.result.text, ...(res1.body.result.alternatives ?? [])]
  assert.ok(all1.includes('看一下 src/auth.js'), `must keep src/auth.js: ${JSON.stringify(all1)}`)
  assert.ok(all1.includes('看一下 src/session.js'), `must keep distinct target src/session.js: ${JSON.stringify(all1)}`)
  assert.equal(all1.filter((s) => s.includes('测试')).length, 1, `must dedup 跑下测试 vs 跑一下测试: ${JSON.stringify(all1)}`)

  // 2) Calibrated reranker must NOT let incidental `401` hijack strong #1
  rawModelOutput = JSON.stringify({ suggestions: ['更新一下 README 文档', '为什么错误码改成 401 了？'] })
  const res2 = await service.handle({
    schemaVersion: 1, operation: 'predict', requestId: 'r-11b-2', viewId: 'v1', trigger: 'manual', attempt: 1, anchor,
    sessionVersion: { hostId: snap.hostId, pauseRevision: snap.pauseRevision, turnRevision: snap.turnRevision },
  })
  assert.equal(res2.body.result.text, '更新一下 README 文档', 'incidental numeric backtick `401` must not hijack #1')

  // 3) RAM-only in-session soft dismissal penalty demotes recently dismissed phrasing on next turn
  await service.handle({ schemaVersion: 1, operation: 'dismiss', suggestionId: res2.body.result.suggestionId, sessionId: 's-11b' })
  const anchor2 = { ...anchor, turnId: 't2a5', completedEventSeq: 6 }
  const snap2 = (await service.handle({ schemaVersion: 1, operation: 'session.state', sessionId: 's-11b', anchor: anchor2 })).body.value
  rawModelOutput = JSON.stringify({ suggestions: ['更新一下 README 文档', '检查一下 CHANGELOG 同步情况'] })
  const res3 = await service.handle({
    schemaVersion: 1, operation: 'predict', requestId: 'r-11b-3', viewId: 'v1', trigger: 'manual', attempt: 0, anchor: anchor2,
    sessionVersion: { hostId: snap2.hostId, pauseRevision: snap2.pauseRevision, turnRevision: snap2.turnRevision },
  })
  assert.equal(res3.body.result.text, '检查一下 CHANGELOG 同步情况', 'recently dismissed candidate in same session should be soft-demoted below fresh alternative')

  service.dispose()
})
