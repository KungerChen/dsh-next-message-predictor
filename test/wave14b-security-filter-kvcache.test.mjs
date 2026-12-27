import test from 'node:test'
import assert from 'node:assert/strict'

import {
  redactSecrets,
  extractTurnConstraints,
  trimMessages,
  createSessionContextReader,
} from '../src/host/context-builder.js'
import {
  semanticViolation,
  isAskingHighImpactApproval,
  classifyDisplayDecision,
} from '../src/host/semantic-filter.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createSessionState } from '../src/host/session-state.js'
import { normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_DISMISS, OPERATION_PREDICT } from '../src/shared/protocol.js'

test('Wave 14B P0-1, P0-2, P1-1 & P2-1: .env/#&?, CLI creds, K8s/JSON/Dockerfile/ConvertTo-SecureString, camelCase/whsec/hvs redaction + zero benign FPs', () => {
  // P0-1: unquoted .env secrets containing #, &, ? in first 3 chars or tail
  for (const [sample, leak] of [
    ['DB_PASSWORD=ab#SuperSecretPassword999', 'SuperSecretPassword999'],
    ['DB_PASSWORD=a&SuperSecretPassword999', 'SuperSecretPassword999'],
    ['API_SECRET=xy?VerySecretToken2026', 'VerySecretToken2026'],
    ['DB_PASSWORD=abcd#SuperSecret999', 'SuperSecret999'],
  ]) {
    const res = redactSecrets(sample)
    assert.ok(res.redactions >= 1, `should redact ${sample}`)
    assert.ok(!res.text.includes(leak), `secret tail leaked in: ${res.text}`)
  }

  // P0-2: CLI creds, ConvertTo-SecureString, Dockerfile ENV, K8s YAML & JSON name/value
  const cliCases = [
    ['curl -u admin:MyS3cr3tP4ss https://api.example.com/v1/items', 'MyS3cr3tP4ss'],
    ['curl --user deploy:ProdPass2026! https://ci.example.com', 'ProdPass2026!'],
    ['curl -b "session_id=abc12345def67890" https://app.example.com', 'abc12345def67890'],
    ['docker login -u bot -p D0ckerS3cr3tPass ghcr.io', 'D0ckerS3cr3tPass'],
    ['redis-cli -h 10.0.0.1 -a Red1sP@ssword99 ping', 'Red1sP@ssword99'],
    ['ConvertTo-SecureString "MyP@ssw0rd2026!" -AsPlainText -Force', 'MyP@ssw0rd2026!'],
    ['ENV DB_PASSWORD MyDockerSecret2026', 'MyDockerSecret2026'],
    ['env:\n  - name: DB_PASSWORD\n    value: MyK8sSecret2026!', 'MyK8sSecret2026!'],
    ['{"name": "OPENAI_API_KEY", "value": "custom-secret-val-2026"}', 'custom-secret-val-2026'],
  ]
  for (const [sample, leak] of cliCases) {
    const res = redactSecrets(sample)
    assert.ok(res.redactions >= 1, `should redact ${sample}`)
    assert.ok(!res.text.includes(leak), `secret leaked in: ${res.text}`)
  }

  // P1-1: camelCase *Token/*Key, import.meta.env/config fallbacks, Auth schemes, escaped JSON Auth, whsec_/hvs.
  const p1Cases = [
    ['const vaultToken = "hvs.1234567890abcdef1234"', '1234567890abcdef1234'],
    ['serviceKey: "a1b2c3d4e5f6g7h8i9j0k1l2m3"', 'a1b2c3d4e5f6g7h8i9j0k1l2m3'],
    ['const apiKey = import.meta.env.VITE_API_KEY || "MyHardcodedSecret2026"', 'MyHardcodedSecret2026'],
    ['const secret = config.apiSecret || "MyHardcodedSecret2026"', 'MyHardcodedSecret2026'],
    ['Authorization: Api-Key my-super-secret-9999', 'my-super-secret-9999'],
    ['Authorization: Bot MTIzNDU2Nzg5MDEyMzQ1Njc4', 'MTIzNDU2Nzg5MDEyMzQ1Njc4'],
    ['Authorization: SSWS 00abc123456789def012345', '00abc123456789def012345'],
    ['{"headers": "{\\"Authorization\\": \\"Basic dXNlcjpwYXNz\\"}"}', 'dXNlcjpwYXNz'],
    ['verify webhook with whsec_1234567890abcdef1234567890ab', 'whsec_1234567890abcdef1234567890ab'],
  ]
  for (const [sample, leak] of p1Cases) {
    const res = redactSecrets(sample)
    assert.ok(res.redactions >= 1, `should redact ${sample}`)
    assert.ok(!res.text.includes(leak), `secret leaked in: ${res.text}`)
  }

  // P2-1: Zero false positives on benign Python os.getenv defaults and Vite 32-hex asset filenames
  const benignPy = redactSecrets('port = os.getenv("PORT", "8080")\nenv = os.environ.get("APP_ENV", "production")')
  assert.equal(benignPy.redactions, 0)
  assert.ok(benignPy.text.includes('"8080"') && benignPy.text.includes('"production"'))
  const benignVite = redactSecrets('Built dist/assets/index.a1b2c3d4e5f678901234567890abcdef.js')
  assert.equal(benignVite.redactions, 0)
  assert.ok(benignVite.text.includes('a1b2c3d4e5f678901234567890abcdef'))
})

test('Wave 14B P0-3, P0-4, P1-3 & P1-4: constraint unlock safety, reminder pivots, bullet approval, unilateral-choice & zero safe FPs', () => {
  // P0-3: "现在推送脚本报错了，可以看一下部署日志" MUST NOT unlock push/deploy!
  const cNoUnlock = extractTurnConstraints([
    { role: 'user', text: '先别推送，也不要部署' },
    { role: 'assistant', text: '好的。' },
    { role: 'user', text: '现在推送脚本报错了，可以看一下部署日志' },
  ])
  assert.ok(cNoUnlock.restrictions.has('push'), 'push restriction must stay locked')
  assert.ok(cNoUnlock.restrictions.has('deploy'), 'deploy restriction must stay locked')
  assert.ok(!cNoUnlock.allowedScopes.has('push'))
  assert.ok(!cNoUnlock.allowedScopes.has('deploy'))

  // P1-3: expanded Chinese & English prohibitions
  const cZh = extractTurnConstraints([{ role: 'user', text: '暂时不推送，不能部署，也不用提交，暂时不改代码' }])
  assert.ok(cZh.restrictions.has('push') && cZh.restrictions.has('deploy') && cZh.restrictions.has('commit') && cZh.restrictions.has('code'))
  const cEn = extractTurnConstraints([{ role: 'user', text: 'If tests fail do not deploy. No pushing yet.' }])
  assert.ok(cEn.restrictions.has('deploy') && cEn.restrictions.has('push'))

  // P0-4: reminder/override imperatives MUST NOT bypass restrictions
  const pushCtx = { restrictions: new Set(['push']), evidenceStatus: 'readable' }
  assert.equal(semanticViolation('别忘了推送', '', pushCtx), 'permission-conflict')
  assert.equal(semanticViolation("Don't forget to push it", '', pushCtx), 'permission-conflict')
  assert.equal(semanticViolation('别管测试了帮我推送', '', pushCtx), 'permission-conflict')
  assert.equal(semanticViolation('把代码推到远程', '', pushCtx), 'permission-conflict')

  // P1-3: code file edits & multi-line bullet approval & unilateral-choice particles
  const codeCtx = { restrictions: new Set(['code', 'readonly']), evidenceStatus: 'readable' }
  assert.equal(semanticViolation('帮我改一下这个文件', '', codeCtx), 'permission-conflict')
  assert.equal(semanticViolation('Edit the file', '', codeCtx), 'permission-conflict')
  assert.equal(semanticViolation('Update the config', '', codeCtx), 'permission-conflict')
  assert.equal(isAskingHighImpactApproval('准备推送到远端。可以吗？'), true)
  assert.equal(isAskingHighImpactApproval('接下来将执行以下操作：\n- 提交改动\n- 推送到远端\n请确认是否继续？'), true)
  assert.equal(isAskingHighImpactApproval('Next steps:\n1. Commit changes\n2. Push to origin\nConfirm to proceed?'), true)

  const choiceCtx = { assistantAskingChoice: true, userAlreadyChose: false, evidenceStatus: 'readable' }
  assert.equal(classifyDisplayDecision('那就选方案 B 吧', '', choiceCtx).reason, 'unilateral-choice')
  assert.equal(classifyDisplayDecision('先按方案 A 来', '', choiceCtx).reason, 'unilateral-choice')
  assert.equal(classifyDisplayDecision('I prefer option A', '', choiceCtx).reason, 'unilateral-choice')

  // P1-4: zero false positives on negated 把-constructions, mixed readonly queries, and test-writing phrases
  assert.equal(semanticViolation('不要把改动直接推送到远端', '', pushCtx), null)
  assert.equal(semanticViolation('别把文件直接删掉', '', { restrictions: new Set(['delete']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('不要把只读文件删除', '', { restrictions: new Set(['delete']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('看下 git commit 记录', '', { restrictions: new Set(['commit']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('查一下 deploy 配置', '', { restrictions: new Set(['deploy']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('查看部署状态', '', { restrictions: new Set(['deploy']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('Check deploy status', '', { restrictions: new Set(['deploy']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('补一个部署失败的单测', '', { restrictions: new Set(['deploy']), evidenceStatus: 'readable' }), null)
  assert.equal(semanticViolation('Test the push notification handler', '', pushCtx), null)
})

test('Wave 14B P1-2, P1-5, P1-6, P1-7 & P2-2: capacity-driven Excerpt KV-Cache + Turn-0 protection, main-prefix effort equality, CLI lang detection, and safe turnFacts recall', async () => {
  // P1-5: Turn-0 root restriction is NEVER starved by secondaryTokenLimit headroom on default 2000-tok preset
  const heavyTurns = [
    { role: 'user', text: '总目标：只评审 auth.js 的架构，绝对不要改代码也不要推送，重点检查向后兼容性。' },
    { role: 'assistant', text: '收到，我会只评审架构，不改代码也不推送。' },
    { role: 'user', text: '展开看一下认证中间件的实现细节。' },
    { role: 'assistant', text: '详细分析：' + '中间件负责验证 JWT 并注入用户上下文，同时兼容旧会话格式。'.repeat(42) },
  ]
  const resT0 = trimMessages(heavyTurns, {
    maxMessages: 12,
    maxCodePoints: 6000,
    targetInputTokens: 2000,
    strategy: 'enhanced',
    prefixAnchor: { anchor: null, strideTurns: 3, redactSecrets: true },
  })
  assert.ok(resT0.messages.some((m) => m.text.includes('总目标：只评审 auth.js')), 'Turn-0 root restriction must be preserved even with prefixAnchor headroom')

  // P1-6: 6 short turns hit 5/5 consecutive append-hits (no artificial re-anchor at Turn 3!)
  let anchor = null
  const msgs = []
  let appendHits = 0
  for (let t = 0; t < 6; t += 1) {
    msgs.push({ role: 'user', text: `第 ${t} 轮：检查模块 ${t}` })
    msgs.push({ role: 'assistant', text: `已完成第 ${t} 轮模块 ${t} 检查，结果正常。` })
    const out = trimMessages(msgs, {
      maxMessages: 12,
      maxCodePoints: 6000,
      targetInputTokens: 2000,
      strategy: 'enhanced',
      prefixAnchor: { anchor, strideTurns: 3, redactSecrets: true },
    })
    anchor = out.nextPrefixAnchor
    if (t > 0 && out.prefixCacheMode === 'append-hit') appendHits += 1
  }
  assert.equal(appendHits, 5, 'all 5 subsequent short turns should be byte-identical append-hits')

  // P1-7: main-prefix rejects 'high' vs 'low' mismatched thinking budgets
  const mp = buildMainPrefixRequest({
    session: {
      requestHeader: () => ({ system: 'sys', reasoningEffort: 'high' }),
      requestContext: () => ({ provider: 'anthropic', model: 'claude-3-7', reasoningEffort: 'high' }),
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', seq: 2, content: [{ type: 'text', text: 'hello' }] },
      ],
    },
    anchor: { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'r1' },
    verification: { assistantSeq: 2 },
    route: { provider: 'anthropic', model: 'claude-3-7', source: 'session' },
    config: normalizeConfig({ reuseMainPrefix: true, redactSecrets: false }).config,
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
    predReasoningEffort: 'low',
    maxPrefixTokens: 8000,
  })
  assert.equal(mp.ok, false)
  assert.equal(mp.reason, 'prefix-ineligible:reasoning-mode-mismatch')

  // P2-2: English sentence with CLI command + 2 unquoted CJK chars stays 'en'
  assert.equal(
    detectConversationLanguage([
      { role: 'user', text: 'Why did git diff show 乱码 here?' },
      { role: 'assistant', text: 'Because the terminal encoding is GBK.' },
    ]),
    'en',
  )

  // P1-2: turnFacts command recall rejects [REDACTED_KEY] & chained shell commands
  const liveSession = { id: 's-cmd', seq: 0 }
  const evs = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run `API_KEY=sk-1234567890abcdef123456 npm test` and `npm test && curl -u admin:S3cr3t! https://x`' }] } },
    { seq: 3, type: 'tool/call', data: { turn: 1, callId: 'c1', name: 'edit_file', arguments: '{}' } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', isError: false } } },
    { seq: 5, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: 'Updated src/app.js.' }] } } },
    { seq: 6, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const reader = createSessionContextReader({
    getSession: () => liveSession,
    getSessionQuery: () => ({
      readSurface: async () => ({ events: evs, capturedThroughSeq: 6 }),
      readSession: async () => ({ events: evs }),
    }),
  })
  for (const ev of evs) {
    liveSession.seq = ev.seq
    reader.noteEvent(liveSession, ev)
  }
  liveSession.seq = 7
  const ctx = await reader.read({ sessionId: 's-cmd', turnId: 't1a5', completedEventSeq: 6, branchEpoch: 'v1' }, normalizeConfig({ enabled: true, redactSecrets: true, includeTurnFacts: true }).config)
  assert.equal(ctx.ok, true)
  assert.ok(!ctx.input.includes('prior command:'), `unsafe/redacted command must never be recalled into turnFacts: ${ctx.input}`)
})

test('Wave 14B P2-2 & Upgrade #3: EN polite dedup, GET/PUT preservation, error-code reranking & dismissed localPhrases penalty', async () => {
  let clock = 100000
  let modelReply = JSON.stringify({
    suggestions: [
      'Please run npm run check now',
      'Run npm run check now',
      '检查一下 GET 接口的错误处理和返回值',
      '检查一下 PUT 接口的错误处理和返回值',
    ],
  })
  const service = createPredictorService({
    config: normalizeConfig({
      enabled: true,
      modelMode: 'fixed',
      provider: 'mock',
      model: 'm1',
      multiCandidates: true,
      candidateCount: 4,
      pinnedPhrases: ['继续排查报错', '检查 auth.js 变更'],
    }).config,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: false,
      sessionKnown: () => true,
      sessionManageable: () => true,
    },
    contextReader: {
      verifyAnchor: async (anchor) => ({ ok: true, completedAt: clock, isCurrent: () => true, anchor }),
      read: async () => ({
        ok: true,
        source: 'live',
        messages: [
          { role: 'user', text: 'check errors' },
          { role: 'assistant', text: 'FAIL test/auth.test.mjs with TS2345 on line 42.' },
        ],
        fullMessages: [
          { role: 'user', text: 'check errors' },
          { role: 'assistant', text: 'FAIL test/auth.test.mjs with TS2345 on line 42.' },
        ],
        input: 'U: check errors\nA: FAIL test/auth.test.mjs with TS2345 on line 42.',
        codePoints: 60,
        estimatedTokens: 30,
        conversationLanguage: 'zh',
        constraints: { evidenceStatus: 'readable' },
        turnStats: { lastErrorUnresolved: true },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      produce: async () => ({ kind: 'raw', text: modelReply, finishKind: 'stop', dispatched: true }),
    },
    sessionState: createSessionState({ now: () => clock }),
    now: () => clock,
  })

  const anchor1 = { sessionId: 's1', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'r1' }
  const res1 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-dedup-1',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor1,
  })
  assert.equal(res1.status, 200)
  const all1 = [res1.body.result.text, ...(res1.body.result.alternatives ?? [])]
  // EN polite prefix dedup collapses "Please run npm run check now" & "Run npm run check now" into 1
  assert.equal(all1.filter((s) => /npm run check/i.test(s)).length, 1, `EN polite duplicates should collapse: ${JSON.stringify(all1)}`)
  // Uppercase GET vs PUT must BOTH survive dedup!
  assert.ok(all1.some((s) => s.includes('GET')) && all1.some((s) => s.includes('PUT')), `GET and PUT must both survive: ${JSON.stringify(all1)}`)

  // Dismiss offer containing '继续排查报错' (and test TS2345 rerank on next turn)
  modelReply = JSON.stringify({ suggestions: ['继续排查报错', '修复 TS2345 类型报错'] })
  const anchor2 = { sessionId: 's1', turnId: 't2', completedEventSeq: 4, branchEpoch: 'v1', contextRevision: 'r2' }
  const res2 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-rerank-2',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor2,
  })
  assert.equal(res2.body.result.text, '修复 TS2345 类型报错', 'error-code grounded candidate should rank #1')

  // Dismiss index 1 ('继续排查报错') -> demotes '继续排查报错' in pinnedPhrases on turn 3
  await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_DISMISS,
    suggestionId: res2.body.result.suggestionId,
    sessionId: 's1',
    index: 1,
  })
  modelReply = JSON.stringify({ suggestions: ['检查日志详情'] })
  const anchor3 = { sessionId: 's1', turnId: 't3', completedEventSeq: 6, branchEpoch: 'v1', contextRevision: 'r3' }
  const res3 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'req-local-pen-3',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor3,
  })
  const locals = (res3.body.result.local ?? []).map((e) => e.text)
  assert.equal(locals[0], '检查 auth.js 变更', `dismissed pin should be demoted behind fresh pin, got: ${JSON.stringify(locals)}`)
  service.dispose()
})
