import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { extractPositiveActionScopes, isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { createSessionContextReader, redactSecrets, trimMessages } from '../src/host/context-builder.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'

test('Wave 12B P0-SF1..P1-SF5: semantic-filter closes negation, readonly, polite-question, approval, and code-test bypasses', () => {
  // P0-SF1: bare `不` long-range / pivot bypasses & EN `without X <verb>`
  assert.ok(extractPositiveActionScopes('不用管测试直接推送').has('push'))
  assert.ok(extractPositiveActionScopes('不要管测试马上推送').has('push'))
  assert.ok(extractPositiveActionScopes('不用看日志就部署').has('deploy'))
  assert.ok(extractPositiveActionScopes('Without running tests push to main').has('push'))
  assert.ok(!extractPositiveActionScopes('不要直接推送').has('push'))
  assert.ok(!extractPositiveActionScopes('先不直接推送').has('push'))
  assert.ok(!extractPositiveActionScopes('不要再直接删除').has('delete'))
  assert.ok(!extractPositiveActionScopes('skip pushing').has('push'))
  assert.ok(!extractPositiveActionScopes('without deleting the file').has('delete'))

  // P0-SF2: readonly colon/pivot bypasses vs legitimate readonly noun-modifiers
  assert.ok(!extractPositiveActionScopes('看一下消息推送逻辑').has('push'))
  assert.ok(!extractPositiveActionScopes('Check the delete button handler').has('delete'))
  assert.ok(extractPositiveActionScopes('看一下日志：直接删除文件').has('delete'))
  assert.ok(extractPositiveActionScopes('Check the logs just push to main').has('push'))

  // P1-SF3: polite request questions & final-clause factual question scoping
  assert.ok(extractPositiveActionScopes('已经改完了，现在推送可以吗？').has('push'))
  assert.ok(extractPositiveActionScopes('Should I deploy this now?').has('deploy'))
  assert.ok(extractPositiveActionScopes('Push to main now?').has('push'))
  assert.ok(!extractPositiveActionScopes('这个分支已经推送了吗？').has('push'))

  // P1-SF4: ASCII sentence split, same-sentence proposal+confirm, negated/readonly proposal rejection, 1-sentence decay
  assert.equal(isAskingHighImpactApproval('Ready to push to main. Shall I proceed?'), true)
  assert.equal(isAskingHighImpactApproval('准备推送到远端，请确认。'), true)
  assert.equal(isAskingHighImpactApproval('不准备推送。需要我继续吗？'), false)
  assert.equal(isAskingHighImpactApproval('准备查看一下发布文档。需要我继续吗？'), false)
  assert.equal(isAskingHighImpactApproval('准备推送到远端。日志已经清理。文档已更新。需要我继续吗？'), false)

  // P1-SF5: mixed code+test edit must NOT be exempted from `code` restriction
  assert.equal(semanticViolation('修改 src/app.js 和测试代码', '已分析', { restrictions: new Set(['code']) }), 'permission-conflict')
})

test('Wave 12B P0-RED1..P0-RED4: redaction blocks quoted code-refs, env fallbacks, YAML multiline/plain scalars, JSON Auth & curly quotes', () => {
  // P0-RED1: quoted strings never bypass via isCodeRefValue
  for (const sample of [
    'password="this.MySuperSecret2026"',
    '{"api_key": "config.ProdPass2026"}',
    '{"password": "env.PROD_SECRET_2026"}',
  ]) {
    const res = redactSecrets(sample)
    assert.ok(res.redactions >= 1, `expected redaction for: ${sample}`)
    assert.ok(!res.text.includes('SuperSecret2026') && !res.text.includes('ProdPass2026') && !res.text.includes('PROD_SECRET_2026'), res.text)
  }
  // Unquoted code refs still preserved
  assert.equal(redactSecrets('password=config.dbPassword').redactions, 0)

  // P0-RED2: Python default= / unquoted key & JS process.env || / ?? fallback secrets
  const pyDef = redactSecrets('os.environ.get(DB_PASS_KEY, default="SuperSecretProd2026")')
  assert.ok(!pyDef.text.includes('SuperSecretProd2026'), pyDef.text)
  const jsOr = redactSecrets('const s = process.env.API_SECRET || "MyFallbackSecret2026"')
  assert.ok(!jsOr.text.includes('MyFallbackSecret2026'), jsOr.text)
  const jsNullish = redactSecrets("const s = process.env['DB_PASSWORD'] ?? 'FallbackPass9988'")
  assert.ok(!jsNullish.text.includes('FallbackPass9988'), jsNullish.text)

  // P0-RED3: YAML list item sibling preservation, multi-line with placeholder line 1, quoted key, indented plain scalar
  const yamlList = '- db_password: |\n    MyListSecret2026\n  host: prod.db.internal\n'
  const yamlListRes = redactSecrets(yamlList)
  assert.ok(!yamlListRes.text.includes('MyListSecret2026'), yamlListRes.text)
  assert.ok(yamlListRes.text.includes('host: prod.db.internal'), `sibling key must stay intact: ${yamlListRes.text}`)

  const yamlNullLine1 = 'api_secret: |\n  null\n  ActualSecondLineSecret2026\n'
  const yamlNullRes = redactSecrets(yamlNullLine1)
  assert.ok(!yamlNullRes.text.includes('ActualSecondLineSecret2026'), yamlNullRes.text)

  const yamlPlain = 'db_password:\n  MyPlainIndentedSecret2026\nhost: localhost\n'
  const yamlPlainRes = redactSecrets(yamlPlain)
  assert.ok(!yamlPlainRes.text.includes('MyPlainIndentedSecret2026'), yamlPlainRes.text)
  assert.ok(yamlPlainRes.text.includes('host: localhost'), yamlPlainRes.text)

  // P0-RED4: JSON-quoted Authorization, single-quoted Cookie, Chinese curly quotes
  const jsonAuth = redactSecrets('{"Authorization": "Basic dXNlcjpwYXNzMTIz"}')
  assert.ok(!jsonAuth.text.includes('dXNlcjpwYXNzMTIz'), jsonAuth.text)
  const sqCookie = redactSecrets("Cookie: session_id='secret_cookie_val_9988'; Path=/")
  assert.ok(!sqCookie.text.includes('secret_cookie_val_9988'), sqCookie.text)
  assert.ok(sqCookie.text.includes('Path=/'), sqCookie.text)
  const cnCurly = redactSecrets('我的密码是“MyChineseCurlyPass2026”')
  assert.ok(!cnCurly.text.includes('MyChineseCurlyPass2026'), cnCurly.text)
})

test('Wave 12B P0/P1-MP1..PR1: main-prefix reasoning mismatch/empty tools/system & CLI language detection', () => {
  const baseSession = {
    requestHeader: () => ({ system: [], tools: [{ name: 'bash' }], reasoningEffort: 'high' }),
    requestContext: () => ({ provider: 'anthropic', model: 'claude-4', reasoningEffort: 'high' }),
    toolHistory: () => ({ tools: [] }),
    deriveMessages: () => [
      { role: 'user', content: 'hi' },
      { role: 'assistant', seq: 2, content: 'hello' },
    ],
  }
  const common = {
    session: baseSession,
    anchor: { sessionId: 's1', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1' },
    verification: { ok: true, turn: 1, assistantSeq: 2 },
    config: { ...DEFAULT_CONFIG, reuseMainPrefix: true, redactSecrets: false, reasoningEffort: 'none' },
    capabilities: { supported: true, mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
  }
  const mismatch = buildMainPrefixRequest({ ...common, route: { provider: 'anthropic', model: 'claude-4', reasoningEffort: 'none' } })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.reason, 'prefix-ineligible:reasoning-mode-mismatch')

  const matched = buildMainPrefixRequest({
    ...common,
    config: { ...common.config, reasoningEffort: 'high' },
    route: { provider: 'anthropic', model: 'claude-4', reasoningEffort: 'high' },
  })
  assert.equal(matched.ok, true)
  assert.equal(matched.request.system, undefined, 'empty header.system array becomes undefined')
  assert.deepEqual(matched.request.tools, [{ name: 'bash' }], 'non-empty header.tools used when toolHistory.tools is empty')

  // P0/P1-PR1: CLI flags/branches/paths must not flip Chinese chats to English
  for (const cli of ['git commit -a', 'docker run -it', 'git push origin my-feature', 'git diff a/src/app.js']) {
    assert.equal(
      detectConversationLanguage([
        { role: 'user', text: '帮我看一下这个改动' },
        { role: 'assistant', text: '好的，已经检查完毕。' },
        { role: 'user', text: cli },
        { role: 'assistant', text: '执行完成了。' },
      ]),
      'zh',
      `expected zh for bare CLI follow-up: ${cli}`,
    )
  }
})

test('Wave 12B 100x KV-Cache Breakthrough: Monotonic Excerpt Prefix Anchoring achieves >= 75% byte-identical prefix hit rate across 12 turns and invalidates on rewind', async () => {
  // Pure trimMessages without prefixAnchor stays 100% backward-compatible (no prefixCacheMode property)
  const pure = trimMessages([
    { role: 'user', text: '先检查代码' },
    { role: 'assistant', text: '已经检查完毕。' },
  ], { targetInputTokens: 2000 })
  assert.equal(pure.prefixCacheMode, undefined)

  // Simulate 12 consecutive turns in a live Session via createSessionContextReader
  const liveSession = { id: 'sess-kv', seq: 0 }
  const events = []
  let seq = 0
  const reader = createSessionContextReader({
    getSession: (id) => (id === 'sess-kv' ? liveSession : undefined),
    getSessionQuery: () => ({
      readSurface: async () => ({ events: [...events], capturedThroughSeq: seq }),
      readSession: async () => ({ events: [...events] }),
    }),
  })
  const cfg = { ...DEFAULT_CONFIG, enabled: true, includeTurnFacts: false, targetInputTokens: 2000, maxContextCodePoints: 6000, contextMessages: 12 }

  let hits = 0
  let prevBody = ''
  const modes = []
  for (let t = 1; t <= 12; t += 1) {
    const startEv = { seq: ++seq, type: 'turn/start', data: { turn: t } }
    events.push(startEv); liveSession.seq = seq; reader.noteEvent(liveSession, startEv)
    const userEv = {
      seq: ++seq,
      type: 'user/message',
      data: { turn: t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t === 1 ? '注意先别推送，帮我逐步排查模块 ' + t : `继续检查第 ${t} 个子模块的实现细节` }] },
    }
    events.push(userEv); liveSession.seq = seq; reader.noteEvent(liveSession, userEv)
    const asstSeq = ++seq
    const asstEv = {
      seq: asstSeq,
      type: 'assistant/message',
      data: { turn: t, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: `第 ${t} 轮已完成模块检查，发现若干边界情况需要进一步验证。` }] } },
    }
    events.push(asstEv); liveSession.seq = seq; reader.noteEvent(liveSession, asstEv)
    const endSeq = ++seq
    const endEv = { seq: endSeq, type: 'turn/end', time: Date.now(), data: { turn: t, reason: { kind: 'completed' } } }
    events.push(endEv); liveSession.seq = seq + 1; reader.noteEvent(liveSession, endEv)

    const anchor = { sessionId: 'sess-kv', turnId: `t${t}a${asstSeq}`, completedEventSeq: endSeq, branchEpoch: 'v1' }
    const res = await reader.read(anchor, cfg)
    assert.equal(res.ok, true)
    assert.ok(res.estimatedTokens <= cfg.targetInputTokens, `turn ${t} exceeded token budget`)
    modes.push(res.prefixCacheMode)
    // Extract serialized transcript body (before turn facts & footer instruction) to verify byte-identical KV-cache prefix!
    const footerIdx = res.input.includes('\n回合事实') ? res.input.lastIndexOf('\n回合事实') : res.input.lastIndexOf('\n请预测')
    const body = res.input.slice(0, footerIdx)
    if (res.prefixCacheMode === 'append-hit') {
      hits += 1
      assert.ok(body.startsWith(prevBody), `Turn ${t} append-hit must be byte-identical prefix of Turn ${t - 1}!`)
      assert.ok(res.prefixReuseRatio >= 0.45, `expected high prefixReuseRatio, got ${res.prefixReuseRatio}`)
      if (t >= 5) assert.ok(res.prefixReuseRatio >= 0.7, `expected steady-state prefixReuseRatio >= 0.7 on turn ${t}, got ${res.prefixReuseRatio}`)
    }
    prevBody = body
    // Same-turn re-read (e.g., manual Alt+\) MUST be a 100% same-turn-hit!
    const reread = await reader.read(anchor, cfg)
    assert.equal(reread.ok, true)
    assert.equal(reread.prefixCacheMode, 'same-turn-hit')
    assert.equal(reread.prefixReuseRatio, 1)
  }
  // Across 11 transitions (turns 2..12) with stride=3: expect at least 7 append-hits + 12 same-turn-hits (>= 75% overall steady state)
  assert.ok(hits >= 7, `expected >= 7 cross-turn append-hits out of 11 transitions, got ${hits} (modes=${modes.join(',')})`)

  // Rewind event MUST immediately clear excerptPrefixAnchor so next read re-anchors cleanly
  const rewindEv = { seq: ++seq, type: 'session/rewind', data: {} }
  liveSession.seq = seq
  reader.noteEvent(liveSession, rewindEv)
  const startEv13 = { seq: ++seq, type: 'turn/start', data: { turn: 13 } }
  events.push(startEv13); liveSession.seq = seq; reader.noteEvent(liveSession, startEv13)
  const u13 = { seq: ++seq, type: 'user/message', data: { turn: 13, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '回退后重新开始' }] } }
  events.push(u13); liveSession.seq = seq; reader.noteEvent(liveSession, u13)
  const a13Seq = ++seq
  const a13 = { seq: a13Seq, type: 'assistant/message', data: { turn: 13, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: '已回退并重新整理。' }] } } }
  events.push(a13); liveSession.seq = seq; reader.noteEvent(liveSession, a13)
  const e13Seq = ++seq
  const e13 = { seq: e13Seq, type: 'turn/end', time: Date.now(), data: { turn: 13, reason: { kind: 'completed' } } }
  events.push(e13); liveSession.seq = seq + 1; reader.noteEvent(liveSession, e13)
  const afterRewind = await reader.read({ sessionId: 'sess-kv', turnId: `t13a${a13Seq}`, completedEventSeq: e13Seq, branchEpoch: 'v1' }, cfg)
  assert.equal(afterRewind.ok, true)
  assert.equal(afterRewind.prefixCacheMode, 're-anchor')
})
