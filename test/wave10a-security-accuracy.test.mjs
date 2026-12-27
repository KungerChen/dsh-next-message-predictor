// Wave 10A regression tests:
// - R6 P0-1: YAML multiline block scalar redaction (all lines + indent indicators), export O(N) & quoted passphrase redaction,
//   quoted secrets with #/,/;, unclosed [/< NOT_A_SECRET_VALUE tightening, Authorization Token quotes & OAuth params
// - R6 P1-1: mixed CN/EN high-impact approval detection, bare "不改代码/不提交/不推送" constraints, file-targeted code edits, read-only "merge conflict" exemption
// - R6 P1-2: intent-preserving multi-candidate dedup (opposite polarity, different verbs/numbers/commands) + Grounded Specificity Reranker
// - R6 P1-3: chronological tool state machine (git status does not clear test failure; aborted test keeps dirty; non-shell retry clears tool error)
// - R6 P1-4 & P2-1: conflict-free KV-cache system contract, CLI-command language detection, Braille/Hangul blank blocking, habit bare-ack filter
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import { buildSystemPrompt, buildTailPredictionPrompt, detectConversationLanguage } from '../src/shared/prompt.js'
import { validateSuggestionText } from '../src/shared/output-validation.js'
import { OPERATION_PREDICT, RESULT_OFFER } from '../src/shared/protocol.js'
import { createSessionContextReader, extractTurnConstraints, findHabitPhrases, redactSecrets, summarizeTurn } from '../src/host/context-builder.js'
import { isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { createPredictorService } from '../src/host/predictor-service.js'

test('Wave 10A P0-1: redacts YAML multiline blocks, quoted export/special-char secrets, unclosed [/<-prefixed secrets, OAuth/quoted Token & stays O(N)', () => {
  // YAML multiline block scalar: ALL lines redacted, sibling key preserved
  const yaml = 'db_password: |\n  line1SecretPart\n  line2SecretPart\n  line3SecretPart\nhost: db.prod'
  const yamlOut = redactSecrets(yaml)
  assert.equal(yamlOut.text.includes('line1SecretPart'), false)
  assert.equal(yamlOut.text.includes('line2SecretPart'), false)
  assert.equal(yamlOut.text.includes('line3SecretPart'), false)
  assert.ok(yamlOut.text.includes('host: db.prod'))

  const yamlIndent = 'db_password: |2-\n  MySuperSecret2026\nhost: db.prod'
  assert.equal(redactSecrets(yamlIndent).text.includes('MySuperSecret2026'), false)

  // export with quoted passphrase + O(N) performance check
  const expQuoted = redactSecrets('export MY_PASSPHRASE="correct horse battery staple"')
  assert.equal(expQuoted.text.includes('horse'), false)
  assert.equal(expQuoted.text.includes('staple'), false)
  const t0 = performance.now()
  redactSecrets('export ' + 'TOKEN'.repeat(6000) + '!')
  assert.ok(performance.now() - t0 < 50, 'export redaction must remain O(N) without ReDoS')

  // Quoted password with #, comma, semicolon
  for (const [raw, leaked] of [
    ['password="abc#12345678"', '12345678'],
    ['"db_password": "p@ss,word;123#456"', '123#456'],
    ['password=[s3cr3tPass123', 's3cr3tPass123'],
    ['password=<s3cr3tPass123', 's3cr3tPass123'],
    ['Authorization: Token "my-secret-token-123"', 'my-secret-token-123'],
    ['Authorization: OAuth oauth_consumer_key="ck_1234567890", oauth_nonce="nonce_987654321", oauth_verifier="verif_abc12345"', 'ck_1234567890'],
  ]) {
    const out = redactSecrets(raw)
    assert.equal(out.text.includes(leaked), false, `expected secret redacted in: ${raw} -> ${out.text}`)
    assert.equal(redactSecrets(out.text).text, out.text, `expected idempotent redaction for: ${raw}`)
  }
})

test('Wave 10A P1-1 & P2-1: semantic filter handles CN/EN mixed high-impact, bare constraints, file-targeted edits, read-only merge conflict, CLI language & blank chars', () => {
  assert.equal(isAskingHighImpactApproval('现在要执行 git push 吗？'), true)
  assert.equal(isAskingHighImpactApproval('需要我先 merge 这个 PR 吗？'), true)
  assert.equal(isAskingHighImpactApproval('I am ready to push these changes to origin/main. Reply yes to continue.'), true)

  const c = extractTurnConstraints([{ role: 'user', text: '先分析原因，不改代码，不提交，不推送' }])
  assert.equal(c.restrictions.has('code'), true)
  assert.equal(c.restrictions.has('commit'), true)
  assert.equal(c.restrictions.has('push'), true)

  assert.equal(
    semanticViolation('修改 src/auth.js', '分析完毕。', { restrictions: new Set(['code', 'readonly']), evidenceStatus: 'readable' }),
    'permission-conflict',
  )
  assert.equal(
    semanticViolation('Explain the merge conflict in auth.js', 'Ready.', { restrictions: new Set(['merge']), evidenceStatus: 'readable' }),
    null,
  )
  assert.equal(
    semanticViolation('Check why delete failed', 'Ready.', { restrictions: new Set(['delete']), evidenceStatus: 'readable' }),
    null,
  )

  // Bare CLI commands preserve earlier Chinese conversation language
  assert.equal(
    detectConversationLanguage([
      { role: 'user', text: '帮我修一下登录模块的 bug' },
      { role: 'assistant', text: '好的，已经定位问题。' },
      { role: 'user', text: 'git status' },
      { role: 'assistant', text: '工作区有 2 个修改文件。' },
      { role: 'user', text: 'npm run check' },
    ]),
    'zh',
  )

  // Tail prompt does not hardcode "in English"
  const tail = buildTailPredictionPrompt({ conversationLanguage: 'en', stateCue: 'High-impact approval requested.' })
  assert.equal(tail.includes('in English'), false)
  assert.ok(tail.includes('High-impact approval requested.'))

  // Braille blank & Hangul filler rejected as empty
  assert.equal(validateSuggestionText('\u2800\u2800').ok, false)
  assert.equal(validateSuggestionText('\u3164\u3164').ok, false)

  // Habit phrases still return repeated phrases (bare acks are deprioritized in localPhrases)
  const habits = findHabitPhrases(['跑一下全量测试', '跑一下全量测试'], { minCount: 2 })
  assert.deepEqual(habits, ['跑一下全量测试'])
})

test('Wave 10A P1-3: chronological tool state machine isolates test failures from non-test exit-0, preserves dirty on aborted test, and clears retried tool error', () => {
  const liveResults = new Map([
    ['t1', { callId: 't1', tool: 'bash', kind: 'exit-nonzero' }],
    ['g1', { callId: 'g1', tool: 'bash', kind: 'exit-zero' }],
    ['t2', { callId: 't2', tool: 'bash', kind: 'aborted' }],
  ])
  // Failed test followed by `git status` (exit-zero) MUST keep lastErrorUnresolved = true & dirtyAfterLastTest = true
  const s1 = summarizeTurn([
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: 'e1', name: 'edit_file', arguments: {} } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'e1' } } },
    { seq: 4, type: 'tool/call', data: { turn: 1, callId: 't1', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 5, type: 'tool/result', data: { turn: 1, message: { toolCallId: 't1' } } },
    { seq: 6, type: 'tool/call', data: { turn: 1, callId: 'g1', name: 'bash', arguments: { command: 'git status' } } },
    { seq: 7, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'g1' } } },
  ], 1, { liveToolResults: liveResults })
  assert.equal(s1.lastErrorUnresolved, true)
  assert.equal(s1.dirtyAfterLastTest, true)

  // Aborted test MUST NOT clear dirtyAfterLastTest
  const s2 = summarizeTurn([
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: 'e1', name: 'edit_file', arguments: {} } },
    { seq: 3, type: 'tool/call', data: { turn: 1, callId: 't2', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 't2' } } },
  ], 1, { liveToolResults: liveResults })
  assert.equal(s2.dirtyAfterLastTest, true)

  // Cold-read non-shell tool failure followed by clean retry clears lastErrorUnresolved
  const s3 = summarizeTurn([
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: 'e1', name: 'edit_file', arguments: {} } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'e1', isError: true } } },
    { seq: 4, type: 'tool/call', data: { turn: 1, callId: 'e2', name: 'edit_file', arguments: {} } },
    { seq: 5, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'e2', isError: false } } },
  ], 1)
  assert.equal(s3.lastErrorUnresolved, false)
})

test('Wave 10A P1-2 & 100x Accuracy: intent-preserving dedup keeps distinct verbs/polarity & Grounded Specificity Reranker promotes entity-anchored candidates', async () => {
  const sessionEvents = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '检查 auth.js' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: '已修改 `src/auth.js`，可以运行 `npm run test` 验证。' }] } } },
    { seq: 3, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const fakeSession = { id: 's-w10a', seq: 4 }
  const contextReader = createSessionContextReader({
    getSession: (id) => (id === 's-w10a' ? fakeSession : undefined),
    getSessionQuery: () => ({
      readSurface: async () => ({ capturedThroughSeq: 3, events: sessionEvents }),
      readSession: async () => ({ events: sessionEvents }),
    }),
  })
  const modelProvider = {
    resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    produce: async () => ({
      kind: 'raw',
      // #1 is bare generic "继续", #2 and #3 share filename with distinct verbs/commands!
      text: JSON.stringify({ suggestions: ['继续', '跑下 npm run test', '看下 src/auth.js'] }),
      finishKind: 'stop',
      dispatched: true,
      route: { provider: 'mock', model: 'mock-1', source: 'fixed' },
      usage: { inputTokens: 80, outputTokens: 20 },
    }),
  }
  const service = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1', multiCandidates: true, candidateCount: 3 },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true, sessionManageable: () => true },
    contextReader,
    modelProvider,
  })
  const anchor = { sessionId: 's-w10a', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '1:2' }
  const res = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'req-w10a-1', viewId: 'v1', trigger: 'manual', attempt: 0, anchor })
  assert.equal(res.body.result.kind, RESULT_OFFER)
  // Grounded entity candidate promoted above bare "继续" AND distinct verb candidates preserved!
  assert.equal(res.body.result.text, '跑下 npm run test')
  assert.ok(res.body.result.alternatives.includes('看下 src/auth.js'))
  assert.ok(buildSystemPrompt({ variant: 'v4-short' }).includes('多条数组格式'))
  service.dispose()
})
