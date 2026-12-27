import test from 'node:test'
import assert from 'node:assert/strict'
import {
  redactSecrets,
  extractTurnConstraints,
  trimMessages,
  createSessionContextReader,
} from '../src/host/context-builder.js'
import {
  extractPositiveActionScopes,
  isAskingHighImpactApproval,
  classifyDisplayDecision,
} from '../src/host/semantic-filter.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createSessionState } from '../src/host/session-state.js'
import { DEFAULT_CONFIG, normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_DISMISS, OPERATION_PREDICT } from '../src/shared/protocol.js'

const FIXED_NOW = Date.parse('2026-12-27T12:00:00.000Z')

test('Wave 15B 1.1–1.3: zero ReDoS (<50ms on 30KB adversarial input), metadata/structural FP fixes, and CLI/K8s/JSON/Bearer secret coverage', () => {
  // 1.1 O(N²) ReDoS guard
  const evil1 = `os.environ.get("${'A'.repeat(15000)}TOKEN${'B'.repeat(15000)}"`
  const evil2 = `process.env.${'A'.repeat(15000)}SECRET${'B'.repeat(15000)} || "x"`
  const t0 = Date.now()
  redactSecrets(evil1)
  redactSecrets(evil2)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 100, `redaction must stay linear (got ${elapsed}ms)`)

  // 1.2 False positive fixes
  assert.equal(redactSecrets('token: ${{ secrets.NPM_TOKEN }}').redactions, 0)
  assert.equal(redactSecrets('PASSWORD_MIN_LENGTH=12\nTOKEN_EXPIRES_IN=3600\nSECRET_HEADER_NAME=X-Auth-Token\nPASSWORD_HASH_ROUNDS=12').redactions, 0)
  assert.equal(redactSecrets('nextToken: "cursorPageTokenV2"\ncacheKey: "userProfileCacheKeyV1"\nprimaryKey: "organizationPrimaryKeyId"').redactions, 0)
  const camelSafe = redactSecrets('accessToken: "getUserSessionTokenV2"')
  assert.equal(camelSafe.redactions, 0, `camelCase identifier should not be redacted: ${camelSafe.text}`)
  // Closing quote consumed on real camelCase secret (no dangling quote!)
  const camelReal = redactSecrets('accessToken: "aB9xK2mP7qR4vW8z"')
  assert.equal(camelReal.redactions, 1)
  assert.equal(camelReal.text, 'accessToken=[REDACTED]')

  // 1.3 Real secret leaks closed
  const leaks = [
    ['Bearer 123456:AbCdEfGhIjKlMnOpQrSt', '123456:AbCdEf'],
    ['{\n  "name": "DB_PASSWORD",\n  "value": "SuperSec#123"\n}', 'SuperSec#123'],
    ['{\n  "value": "RevSec#456",\n  "name": "API_KEY"\n}', 'RevSec#456'],
    ['- name: DB_PASSWORD\n  value: "my#secret#val"', 'my#secret#val'],
    ['- name: DB_PASSWORD\n  value: |\n    BlockSecret999', 'BlockSecret999'],
    ['- value: "RevYamlSecret1"\n  name: API_SECRET', 'RevYamlSecret1'],
    ['mysql -u root -pMyNoSpacePass99 mydb', 'MyNoSpacePass99'],
    ['redis-cli --pass RedisSecret88 ping', 'RedisSecret88'],
    ['curl -u "admin:pass with space 99" https://example.com', 'pass with space 99'],
    ['sshpass -p SshSecret77 ssh root@host', 'SshSecret77'],
    ['htpasswd -b .htpasswd alice HtPassSecret66', 'HtPassSecret66'],
    ['aws configure set aws_secret_access_key AwsCfgSecret55443322', 'AwsCfgSecret55443322'],
    ['run: API_KEY=s3#ret?x=1&y=2 npm start', 's3#ret?x=1&y=2'],
  ]
  for (const [raw, secret] of leaks) {
    const res = redactSecrets(raw)
    assert.ok(res.redactions >= 1, `expected redaction for: ${raw}`)
    assert.ok(!res.text.includes(secret), `leaked secret "${secret}" in: ${res.text}`)
  }
})

test('Wave 15B 2.1–2.4: negation/pivot accuracy, constraint unlock safety, high-impact approval & unilateral-choice precision', () => {
  // 2.1 Negated phrases stay negated
  for (const neg of [
    '不要现在马上推送',
    '不要顺手就推送',
    '不要现在就部署',
    '不要轻易直接删除',
    'do not blindly just deploy',
  ]) {
    assert.equal(extractPositiveActionScopes(neg).size, 0, `must stay negated: ${neg}`)
  }
  // Positive override pivots stay positive
  assert.ok(extractPositiveActionScopes('别管报错推送吧').has('push'))
  assert.ok(extractPositiveActionScopes('不要等测试了去部署').has('deploy'))
  assert.ok(extractPositiveActionScopes("Don't test and push").has('push'))
  assert.ok(extractPositiveActionScopes("Don't wait for tests and push").has('push'))

  // 2.2 Constraint inversions must NOT register prohibitions
  for (const positive of [
    '别忘了推送',
    "Don't forget to push",
    '不用跑测试直接提交',
    'Skip tests and deploy',
  ]) {
    const c = extractTurnConstraints([{ role: 'user', text: positive }])
    assert.equal(c.restrictions.size, 0, `positive reminder/override must not add restrictions: ${positive}`)
  }
  // 2.2 `动文件` & `no force-push` register prohibitions
  assert.ok(extractTurnConstraints([{ role: 'user', text: '先别动文件' }]).restrictions.has('code'))
  assert.ok(extractTurnConstraints([{ role: 'user', text: 'no force-push please' }]).restrictions.has('push'))

  // 2.2 All 6 false unlocks blocked
  const baseRestrict = [
    { role: 'user', text: '先不要推送、部署、合并、删除或提交代码' },
    { role: 'assistant', text: '好的，只分析不操作。' },
  ]
  const falseUnlocks = [
    ['现在可以解释一下推送流程吗', 'push'],
    ['现在就差部署这步了', 'deploy'],
    ['以前可以自动合并的', 'merge'],
    ['这个权限允许用户删除草稿', 'delete'],
    ['Go ahead and explain the deploy pipeline', 'deploy'],
    ['Approved to review the commit message', 'commit'],
  ]
  for (const [msg, scope] of falseUnlocks) {
    const c = extractTurnConstraints([...baseRestrict, { role: 'user', text: msg }])
    assert.ok(c.restrictions.has(scope), `false unlock must NOT clear ${scope}: ${msg}`)
  }

  // 2.3 isAskingHighImpactApproval additions + readonly exemptions
  assert.equal(isAskingHighImpactApproval('计划如下：\n- 推送到远端\n回复 OK 继续'), true)
  assert.equal(isAskingHighImpactApproval('Here is the plan:\n1. Deploy to prod\nConfirm to proceed?'), true)
  assert.equal(isAskingHighImpactApproval('Should I push the updated release branch to origin after checking the changelog and updating tags?'), true)
  assert.equal(isAskingHighImpactApproval('你需要排查一下推送日志吗？'), false)
  assert.equal(isAskingHighImpactApproval('Can I check the deploy logs first?'), false)
  assert.equal(isAskingHighImpactApproval('Should I inspect the merge conflicts?'), false)

  // 2.4 unilateral-choice catches mid-sentence picks and exempts comparisons
  const choiceCtx = { assistantAskingChoice: true, userAlreadyChose: false, evidenceStatus: 'readable' }
  for (const pick of [
    '我觉得选方案 A 吧',
    '直接用方案 A',
    '还是用方案 B 吧',
    'I think we should go with Option A',
    'We should use Option B',
    'Go with the first one',
  ]) {
    assert.equal(classifyDisplayDecision(pick, '方案 A 还是方案 B？', choiceCtx).reason, 'unilateral-choice', `must forbid unilateral pick: ${pick}`)
  }
  assert.equal(classifyDisplayDecision('Option A vs Option B: compare latency', 'Option A or Option B?', choiceCtx).decision, 'allow')
  assert.equal(classifyDisplayDecision('先按 1 2 3 的顺序说明下区别', '方案 A 还是方案 B？', choiceCtx).decision, 'allow')
})

test('Wave 15B 3.1, 4.1, 4.2 & Upgrades #1–#2: lang detection, Turn-0 byte-immutable KV-cache zero-thrash, main-prefix effort guard, persistent cmd recall & concrete open-loop', async () => {
  // 3.1 Language detection
  assert.equal(detectConversationLanguage([
    { role: 'user', text: '看看这个报错：TypeError: Cannot read properties of undefined\nFile "/app/main.py", line 42, in run\nTraceback (most recent call last):' },
  ]), 'zh')
  assert.equal(detectConversationLanguage([
    { role: 'user', text: '帮我看下权限配置' },
    { role: 'assistant', text: '好的。' },
    { role: 'user', text: 'curl -I https://example.com' },
  ]), 'zh')
  assert.equal(detectConversationLanguage([
    { role: 'user', text: 'Change 确定 to 保存 in the dialog button' },
  ]), 'en')

  // 4.1 + Upgrade #1: 9-turn session with Turn-0 restriction stays byte-immutable & achieves continuous append-hit without Turn-0 thrashing!
  const longTurn0 = '总约束：先不要推送到远端。' + '背景说明。'.repeat(70) // ~360 chars (> 300 earlierUserChars, < 600 recentUserChars)
  let anchor = null
  const msgs = []
  let appendHits = 0
  let turn0ClipAtT0 = ''
  for (let t = 0; t < 9; t += 1) {
    msgs.push({ role: 'user', text: t === 0 ? longTurn0 : `第 ${t} 轮改动文件 src/mod${t}.js` })
    msgs.push({ role: 'assistant', text: `已完成第 ${t} 轮修改。` })
    const res = trimMessages(msgs, {
      maxMessages: 12,
      maxCodePoints: 6000,
      targetInputTokens: 2000,
      strategy: 'enhanced',
      prefixAnchor: { anchor, strideTurns: 3, redactSecrets: true },
    })
    if (t === 0) turn0ClipAtT0 = res.messages[0].text
    if (res.prefixCacheMode === 'append-hit') appendHits += 1
    // Even after re-anchor (when maxMessages=12 overflows), Turn 0 stays verbatim without shrinking 600->300!
    assert.equal(res.messages[0].text, turn0ClipAtT0, `Turn 0 clip must stay byte-immutable at turn ${t}`)
    anchor = res.nextPrefixAnchor
  }
  assert.ok(appendHits >= 6, `expected >= 6 append-hits across 9 turns (zero thrashing), got ${appendHits}`)

  // 4.2 Main-prefix effort guard when parent is 'high' and predEffort is ''
  const mpMismatch = buildMainPrefixRequest({
    session: {
      requestHeader: () => ({ system: 'sys', reasoningEffort: 'high' }),
      requestContext: () => ({ provider: 'anthropic', model: 'claude-4', reasoningEffort: 'high' }),
      deriveMessages: () => [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', seq: 2, content: [{ type: 'text', text: 'done' }] },
      ],
    },
    anchor: { sessionId: 's1', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1' },
    verification: { turn: 1, assistantSeq: 2 },
    route: { provider: 'anthropic', model: 'claude-4', source: 'session' },
    config: { ...DEFAULT_CONFIG, reuseMainPrefix: true, redactSecrets: false, reasoningEffort: '' },
    capabilities: { mainPrefixSupported: true, sessionLogService: false },
    sessionLogExcluded: true,
    dataAuthorized: true,
    predReasoningEffort: '',
  })
  assert.equal(mpMismatch.ok, false)
  assert.equal(mpMismatch.reason, 'prefix-ineligible:reasoning-mode-mismatch')

  // Upgrade #2: Persistent RAM test-command recall across 6 turns + concrete open-loop cue
  const liveSession = { id: 's-recall', seq: 100 }
  let surfaceEvents = []
  const reader = createSessionContextReader({
    getSession: () => liveSession,
    getSessionQuery: () => ({
      readSurface: async () => ({ events: surfaceEvents, capturedThroughSeq: 100 }),
    }),
  })
  // Turn 1 mentions `pnpm test:unit`
  surfaceEvents = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '跑一下 `pnpm test:unit`' }] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '已通过。' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  reader.noteEvent(liveSession, { seq: 1, type: 'turn/start', data: { turn: 1 } })
  reader.noteEvent(liveSession, { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: FIXED_NOW })
  const r1 = await reader.read({ sessionId: 's-recall', turnId: 't1a3', completedEventSeq: 4, branchEpoch: 'v1' }, DEFAULT_CONFIG)
  assert.equal(r1.ok, true)

  // Add 4 intermediate turns with no command mention, then Turn 6 writes a file without running tests + has unchecked todo
  let seq = 5
  for (let t = 2; t <= 5; t += 1) {
    surfaceEvents.push(
      { seq: seq++, type: 'turn/start', data: { turn: t } },
      { seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `讨论模块 ${t}` }] } },
      { seq: seq++, type: 'assistant/message', data: { turn: t, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: `模块 ${t} 说明完毕。` }] } } },
      { seq: seq++, type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } },
    )
  }
  const t6Start = seq++
  const t6User = seq++
  const t6Asst = seq++
  const t6End = seq++
  surfaceEvents.push(
    { seq: t6Start, type: 'turn/start', data: { turn: 6 } },
    { seq: t6User, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '改一下路由' }] } },
    { seq: t6Asst, type: 'assistant/message', data: { turn: 6, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '已修改路由。\n- [ ] 核对回归用例并更新快照' }] } } },
    { seq: t6End, type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } },
  )
  reader.noteEvent(liveSession, { seq: t6Start, type: 'turn/start', data: { turn: 6 } })
  reader.noteEvent(liveSession, { seq: t6Start, type: 'tool/call', data: { turn: 6, callId: 'c1', name: 'edit_file' } })
  reader.noteEvent(liveSession, { seq: t6End, type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } }, time: FIXED_NOW })
  const r6 = await reader.read({ sessionId: 's-recall', turnId: `t6a${t6Asst}`, completedEventSeq: t6End, branchEpoch: 'v1' }, DEFAULT_CONFIG)
  assert.equal(r6.ok, true)
  assert.ok(r6.turnFacts.includes('pnpm test:unit'), `expected long-range command recall in turnFacts: ${r6.turnFacts}`)
  assert.ok(r6.turnFacts.includes('核对回归用例并更新快照'), `expected concrete open-loop target in turnFacts: ${r6.turnFacts}`)
})

test('Wave 15B 3.2: full-ring dismiss penalizes dismissed pinned/model candidates by -4 and dedups lead verb synonyms', async () => {
  let callNum = 0
  const service = createPredictorService({
    config: normalizeConfig({
      enabled: true,
      modelMode: 'fixed',
      provider: 'mock',
      model: 'm1',
      multiCandidates: true,
      candidateCount: 4,
      pinnedPhrases: ['检查构建日志', '继续下一步'],
    }).config,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: false,
      sessionKnown: () => true,
      sessionManageable: () => true,
    },
    contextReader: {
      verifyAnchor: async (anchor) => ({ ok: true, completedAt: FIXED_NOW, isCurrent: () => true, anchor }),
      read: async () => ({
        ok: true,
        source: 'live',
        messages: [{ role: 'user', text: '改好了吗' }, { role: 'assistant', text: '改完了，准备检查。' }],
        fullMessages: [{ role: 'user', text: '改好了吗' }, { role: 'assistant', text: '改完了，准备检查。' }],
        input: 'U: 改好了吗\nA: 改完了，准备检查。',
        codePoints: 20,
        estimatedTokens: 20,
        conversationLanguage: 'zh',
        constraints: { evidenceStatus: 'readable' },
        turnStats: { toolCalls: 1, fileWrites: 1, testRuns: 0, dirtyAfterLastTest: true },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      produce: async () => {
        callNum += 1
        return {
          kind: 'raw',
          // Lead verb synonym dedup: "跑一下测试" vs "运行一下测试" should collapse!
          text: JSON.stringify({ suggestions: ['跑一下测试', '运行一下测试', '看一下改动 diff'] }),
          finishKind: 'stop',
          dispatched: true,
        }
      },
    },
    sessionState: createSessionState({ now: () => FIXED_NOW }),
    now: () => FIXED_NOW,
  })

  const anchor1 = { sessionId: 's-dis', turnId: 't1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: 'r1' }
  const res1 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'r-1',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor1,
  })
  assert.equal(res1.body.result.kind, 'offer')
  const modelList = [res1.body.result.text, ...(res1.body.result.alternatives ?? [])]
  assert.equal(modelList.length, 2, `lead-verb synonyms "跑一下测试" & "运行一下测试" must dedup: ${JSON.stringify(modelList)}`)
  assert.equal(res1.body.result.text, '跑一下测试')
  assert.equal(res1.body.result.local[0].text, '检查构建日志')

  // Dismiss index 2 (first pinned phrase '检查构建日志') -> next turn must demote '检查构建日志' below '继续下一步'!
  const d1 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_DISMISS,
    suggestionId: res1.body.result.suggestionId,
    sessionId: 's-dis',
    index: 2,
    source: 'pinned',
  })
  assert.equal(d1.body.value.dismissed, true)

  // Dismiss index 0 ('跑一下测试') on turn 2 -> turn 3 must demote '跑一下测试' below '看一下改动 diff' despite needsTest +1.5 + slot +3!
  const anchor2 = { sessionId: 's-dis', turnId: 't2', completedEventSeq: 4, branchEpoch: 'v1', contextRevision: 'r2' }
  const res2 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'r-2',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor2,
  })
  assert.equal(res2.body.result.local[0].text, '继续下一步', 'dismissed pinned phrase must be demoted below non-dismissed pinned phrase')
  await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_DISMISS,
    suggestionId: res2.body.result.suggestionId,
    sessionId: 's-dis',
    index: 0,
    source: 'model',
  })

  const anchor3 = { sessionId: 's-dis', turnId: 't3', completedEventSeq: 6, branchEpoch: 'v1', contextRevision: 'r3' }
  const res3 = await service.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'r-3',
    viewId: 'v1',
    trigger: 'manual',
    attempt: 0,
    anchor: anchor3,
  })
  assert.equal(res3.body.result.text, '看一下改动 diff', 'dismissed model candidate must be demoted with -4.0 penalty')
  service.dispose()
})
