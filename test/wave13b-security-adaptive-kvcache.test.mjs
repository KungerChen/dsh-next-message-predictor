import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { extractPositiveActionScopes, isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { createSessionContextReader, extractTurnConstraints, redactSecrets } from '../src/host/context-builder.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'

test('Wave 13B P0-1..P0-3 & P1-4: YAML plain-scalar colon/comment/prose/codeRef/pwd, JSON Cookie & Digest, Python or & JS ?. fallbacks', () => {
  // P0-1: colon inside secret, quoted colon secret, and YAML comment before plain scalar
  for (const sample of [
    'webhook_secret:\n  whsec:Abc123456789\n',
    'api_key:\n  "key:SuperSecret12345"\n',
    'db_password:\n  # note: prod secret\n  SuperSecretPass99\n',
  ]) {
    const res = redactSecrets(sample)
    assert.ok(res.redactions >= 1, `expected redaction for: ${sample}`)
    assert.ok(!res.text.includes('Abc123456789') && !res.text.includes('SuperSecret12345') && !res.text.includes('SuperSecretPass99'), res.text)
  }

  // P0-2: JSON-quoted Cookie & Authorization Digest
  const jsonCookie = redactSecrets('{"Cookie": "theme=dark; JSESSIONID=Abc123456789; Path=/"}')
  assert.ok(!jsonCookie.text.includes('Abc123456789'), jsonCookie.text)
  assert.ok(jsonCookie.text.includes('theme=dark') && jsonCookie.text.includes('Path=/'), jsonCookie.text)
  const jsonDigest = redactSecrets('{"Authorization": "Digest username=\\"admin\\", nonce=\\"dcd98b7102dd2f0e\\", response=\\"6629fae49393a053\\""}')
  assert.ok(!jsonDigest.text.includes('dcd98b7102dd2f0e') && !jsonDigest.text.includes('6629fae49393a053'), jsonDigest.text)

  // P0-3: Python `or "secret"` & JS `process.env?.KEY || "secret"`
  const pyOr = redactSecrets('db_password = os.getenv("DB_PASS") or "HardcodedSecret99"')
  assert.ok(!pyOr.text.includes('HardcodedSecret99'), pyOr.text)
  const jsOpt = redactSecrets('const api_key = process.env?.API_KEY || "HardcodedSecret99"')
  assert.ok(!jsOpt.text.includes('HardcodedSecret99'), jsOpt.text)

  // P1-4: Normal prose, code refs, and pwd paths MUST NOT be destroyed by YAML plain-scalar rule
  for (const safe of [
    '密码:\n  这里说一下密码重置流程，先检查数据库表\n  然后再发验证邮件',
    '- password:\n    Check the login flow and update tests',
    'api_key:\n  config.apiKey',
    'pwd:\n  /workspace/dsh-next-message-predictor',
  ]) {
    const res = redactSecrets(safe)
    assert.equal(res.redactions, 0, `expected 0 false-positive redactions for:\n${safe}\ngot:\n${res.text}`)
  }
})

test('Wave 13B P1-6..P1-10 & P2-15: bullet-list approval, negated EN approval, negation pivots, readonly prefixes, question unlock, main-prefix effort, CLI language', () => {
  // P1-6: bullet list doesn't reset proposal; negated EN doesn't false-positive
  assert.equal(isAskingHighImpactApproval('准备推送并发布到生产环境，变更包括：\n- 修复登录超时\n- 更新版本号\n请确认是否继续？'), true)
  assert.equal(isAskingHighImpactApproval('I am not ready to deploy yet. Let us continue debugging.'), false)

  // P1-7: negation pivots & readonly prefixes & polite questions & English test exemption
  assert.ok(!extractPositiveActionScopes('不要马上推送').has('push'))
  assert.ok(!extractPositiveActionScopes("don't just push it").has('push'))
  assert.ok(!extractPositiveActionScopes('不要顺便推送').has('push'))
  assert.ok(!extractPositiveActionScopes('勿直接推送').has('push'))
  assert.ok(!extractPositiveActionScopes('为什么直接推送失败了？').has('push'))
  assert.ok(extractPositiveActionScopes('现在推送到 origin/main 可以吗？').has('push'))
  assert.ok(!extractPositiveActionScopes('先看一下消息推送逻辑').has('push'))
  assert.ok(!extractPositiveActionScopes('Can you explain why the deploy failed?').has('deploy'))
  assert.equal(semanticViolation('Fix auth.test.js', 'Checked', { restrictions: new Set(['code']) }), null)

  // P1-8 & P2-15: interrogative without ? never unlocks; positive 不错 does unlock
  const c1 = extractTurnConstraints([
    { role: 'user', text: '先别推送' },
    { role: 'assistant', text: '好的' },
    { role: 'user', text: '你帮我看看现在是否可以推送' },
  ])
  assert.ok(c1.restrictions.has('push'), 'interrogative 是否可以推送 must NOT unlock push')
  const c2 = extractTurnConstraints([
    { role: 'user', text: '先别改代码' },
    { role: 'assistant', text: '好的，这是方案' },
    { role: 'user', text: '方案不错可以修改代码' },
  ])
  assert.ok(!c2.restrictions.has('code'), 'positive 不错 must not block code unlock')

  // P1-9: predReasoningEffort from preparedHandle overrides empty config.reasoningEffort
  const sess = {
    requestHeader: () => ({ system: 'sys', reasoningEffort: 'high' }),
    requestContext: () => ({ provider: 'anthropic', model: 'claude-4', reasoningEffort: 'high' }),
    deriveMessages: () => [{ role: 'user', content: 'hi' }, { role: 'assistant', seq: 2, content: 'ok' }],
  }
  const mp = buildMainPrefixRequest({
    session: sess,
    anchor: { sessionId: 's', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1' },
    verification: { ok: true, turn: 1, assistantSeq: 2 },
    route: { provider: 'anthropic', model: 'claude-4' },
    config: { ...DEFAULT_CONFIG, reuseMainPrefix: true, redactSecrets: false, reasoningEffort: '' },
    capabilities: { supported: true, mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
    predReasoningEffort: 'none',
  })
  assert.equal(mp.ok, false)
  assert.equal(mp.reason, 'prefix-ineligible:reasoning-mode-mismatch')

  // P1-10: quoted CLI args stay zh; English with short quoted CJK stays en
  assert.equal(detectConversationLanguage([
    { role: 'user', text: '帮我看一下这个改动' },
    { role: 'assistant', text: '好的' },
    { role: 'user', text: 'git commit -m "fix the bug"' },
    { role: 'assistant', text: '已提交' },
    { role: 'user', text: 'npm run test -- --grep "not found"' },
    { role: 'assistant', text: '已运行' },
  ]), 'zh')
  assert.equal(detectConversationLanguage([
    { role: 'user', text: "Fix the typo in '登录' button" },
    { role: 'assistant', text: 'Updated the button label.' },
  ]), 'en')
})

test('Wave 13B P1-5 & Upgrades 1-2: Adaptive Excerpt KV-Cache sustains >= 60% append-hits on 4000-tok Quality preset + recalls redacted test command in turnFacts', async () => {
  const liveSession = { id: 'sess-q', seq: 0 }
  const events = []
  let seq = 0
  const reader = createSessionContextReader({
    getSession: (id) => (id === 'sess-q' ? liveSession : undefined),
    getSessionQuery: () => ({
      readSurface: async () => ({ events: [...events], capturedThroughSeq: seq }),
      readSession: async () => ({ events: [...events] }),
    }),
  })
  const qualityCfg = { ...DEFAULT_CONFIG, enabled: true, includeTurnFacts: true, targetInputTokens: 4000, maxContextCodePoints: 12000, contextMessages: 16 }

  let hits = 0
  const modes = []
  const pad = '这里是一段较长的代码审查分析内容用于模拟真实高质量档位的大回合上下文消耗。'.repeat(12)
  for (let t = 1; t <= 9; t += 1) {
    const startEv = { seq: ++seq, type: 'turn/start', data: { turn: t } }
    events.push(startEv); liveSession.seq = seq; reader.noteEvent(liveSession, startEv)
    const userEv = {
      seq: ++seq,
      type: 'user/message',
      data: { turn: t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t === 1 ? '修改后记得跑 `npm run check` 验证' : `继续检查第 ${t} 个模块，${pad.slice(0, 120)}` }] },
    }
    events.push(userEv); liveSession.seq = seq; reader.noteEvent(liveSession, userEv)
    if (t === 2) {
      const tc = { seq: ++seq, type: 'tool/call', data: { turn: t, callId: 'c1', name: 'edit_file', arguments: '{}' } }
      events.push(tc); liveSession.seq = seq; reader.noteEvent(liveSession, tc)
      const tr = { seq: ++seq, type: 'tool/result', data: { turn: t, message: { toolCallId: 'c1', isError: false } } }
      events.push(tr); liveSession.seq = seq; reader.noteEvent(liveSession, tr)
    }
    const asstSeq = ++seq
    const asstEv = {
      seq: asstSeq,
      type: 'assistant/message',
      data: { turn: t, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: `第 ${t} 轮已完成分析：${pad}` }] } },
    }
    events.push(asstEv); liveSession.seq = seq; reader.noteEvent(liveSession, asstEv)
    const endSeq = ++seq
    const endEv = { seq: endSeq, type: 'turn/end', time: Date.now(), data: { turn: t, reason: { kind: 'completed' } } }
    events.push(endEv); liveSession.seq = seq + 1; reader.noteEvent(liveSession, endEv)

    const res = await reader.read({ sessionId: 'sess-q', turnId: `t${t}a${asstSeq}`, completedEventSeq: endSeq, branchEpoch: 'v1' }, qualityCfg)
    assert.equal(res.ok, true)
    assert.ok(res.estimatedTokens <= qualityCfg.targetInputTokens)
    modes.push(res.prefixCacheMode)
    if (res.prefixCacheMode === 'append-hit') hits += 1
    if (t === 2) {
      assert.ok(res.turnFacts.includes('`npm run check`'), `expected recalled test command in turnFacts, got: ${res.turnFacts}`)
    }
  }
  assert.ok(hits >= 5, `expected >= 5 append-hits on 4000-tok Quality preset across 8 transitions, got ${hits} (modes=${modes.join(',')})`)
})
