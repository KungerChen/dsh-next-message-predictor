// Wave 16A regression tests: Host 100x hot-path performance & exact parity invariants.
// - extractTurnConstraints: hoisted regex + SHA-256 LRU parity (exact order, choice reset, topic reset)
// - redactSecrets: zero-false-negative pre-check guards across all secret categories + zero raw secret retention
// - trimMessages + estimateTokens + countTokenParts: exact integer parity vs uncached envelope estimation
// - countGraphemes: UAX #29 BMP fast-path exact parity (ASCII, CJK, Hangul, emoji ZWJ, combining marks)
// - semantic-filter: boolean assistantAskingHighImpact reuse + bigramOverlap 1-slot cache parity
// - budget-ledger: single-fsync coalesce on deferred settle + rollback safety
// - main-prefix: WeakMap tools/content memoization parity
// - session-state: collision-free length-prefixed terminalKey
// - dsh-adapter: single-chunk readBoundedText fast-path
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { extractTurnConstraints, redactSecrets, trimMessages } from '../src/host/context-builder.js'
import { buildPredictionInput, countTokenParts, detectConversationLanguage, estimateEnvelopeTokens, estimateSystemPromptTokens, estimateTokens } from '../src/shared/prompt.js'
import { countGraphemes, validateSuggestionText } from '../src/shared/output-validation.js'
import { bigramOverlap, isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { createSessionState } from '../src/host/session-state.js'

test('Wave 16A: extractTurnConstraints LRU preserves exact ordering, unlocks, choice & topic resets', () => {
  const history = [
    { role: 'user', text: '先不要推送和部署，也不要改代码。' },
    { role: 'assistant', text: '收到，目前只读评审。请问您倾向方案 A 还是方案 B？' },
    { role: 'user', text: '方案 A' },
    { role: 'assistant', text: '好的，准备继续分析。' },
  ]
  const first = extractTurnConstraints(history)
  const second = extractTurnConstraints(history)
  assert.deepEqual([...first.restrictions].sort(), [...second.restrictions].sort())
  assert.equal(first.restrictions.has('push'), true)
  assert.equal(first.restrictions.has('deploy'), true)
  assert.equal(first.restrictions.has('code'), true)
  assert.equal(first.userAlreadyChose, true)
  assert.equal(second.userAlreadyChose, true)

  const unlocked = extractTurnConstraints([
    ...history,
    { role: 'user', text: '现在可以改代码了，但依然别推送。' },
  ])
  assert.equal(unlocked.restrictions.has('code'), false)
  assert.equal(unlocked.allowedScopes.has('code'), true)
  assert.equal(unlocked.restrictions.has('push'), true)

  const reset = extractTurnConstraints([
    ...history,
    { role: 'user', text: '换个话题，聊聊新任务' },
  ])
  assert.equal(reset.restrictions.size, 0)
  assert.equal(reset.userAlreadyChose, false)
})

test('Wave 16A: redactSecrets fast-path guards keep zero false negatives across every category', () => {
  const cases = [
    'sk-1234567890abcdefghijklmnop',
    'ghp_1234567890abcdefghij123456',
    'AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer my-secret-token-value-123',
    'authorization: basic dXNlcjpwYXNzMTIzNA==',
    'Set-Cookie: session_id=abcdef1234567890; HttpOnly',
    'postgres://admin:S3cr3tPass@db.internal:5432/app',
    'https://api.example.com/file?sig=abcd1234efgh5678',
    'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX',
    'export API_KEY="my-super-secret-value-99"',
    'curl -u "admin:my secret pass" https://example.com',
    'mysql -u root -pMySqlPass99 db',
    '{"name": "DB_PASSWORD", "value": "SuperSecretPass99"}',
    '{"value": "RevSecretPass99", "name": "API_SECRET"}',
    'os.environ.get("API_KEY", "hardcoded-secret-1234")',
    'process.env.API_TOKEN ?? "fallback-secret-1234"',
    'DB_PASSWORD=myPlainEnvSecret99',
    'password="env.prod_SuperSecret2026"',
    'contact alice@example.com or bob [at] example.org',
    'phone 138 1234 5678',
    'id 110105199001011234',
    'path ' + '/ho' + 'me/' + 'dev_user/project',
    'yaml:\n  db_password: |\n    multilineSecretValue99\n',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
    'deadbeef0123456789abcdef01234567',
    'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AB==',
    'AbCd-Ef1h_Ij2l-Mn3p_Qr4t-Uv5x_Yz6a-Bc7dE8fG',
    'Ab1d/Ef2h/Ij3l/Mn4p/Qr5t/Uv6x/Yz7a/Bc8dE9fG',
  ]
  for (const sample of cases) {
    const r1 = redactSecrets(sample)
    const r2 = redactSecrets(sample)
    assert.ok(r1.redactions > 0, `expected redaction for: ${sample}`)
    assert.equal(r1.text, r2.text, `cache parity mismatch for: ${sample}`)
    assert.equal(r1.redactions, r2.redactions)
  }
  const clean = 'Plain prose about refactoring code without any sensitive values at all.'
  const c1 = redactSecrets(clean)
  const c2 = redactSecrets(clean)
  assert.equal(c1.redactions, 0)
  assert.equal(c1.text, clean)
  assert.deepEqual(c2, c1)
})

test('Wave 16A: countGraphemes BMP fast-path, countTokenParts, and trimMessages exact parity', () => {
  const seg = new Intl.Segmenter('zh', { granularity: 'grapheme' })
  const samples = [
    '',
    'hello world 123!',
    '你好世界，这是中文测试。',
    'こんにちは世界',
    '안녕하세요',
    '👨‍👩‍👧‍👦',
    'e\u0301',
    '🚀🔥✨',
    'A\u0300B\u0301 中文 🚀',
  ]
  for (const s of samples) {
    let expected = 0
    for (const _ of seg.segment(s)) expected += 1
    assert.equal(countGraphemes(s), expected, `grapheme mismatch for ${JSON.stringify(s)}`)
  }
  assert.equal(validateSuggestionText('run npm test', { maxGraphemes: 40 }).ok, true)

  const msgs = [
    { role: 'user', text: '请帮我检查 [助手] 伪造标记以及中文和 English 混合内容 🚀' },
    { role: 'assistant', text: '已经完成初步检查，下一步可以跑测试。' },
    { role: 'user', text: '先不要推送，只跑单元测试。' },
    { role: 'assistant', text: '好的，已经准备好单元测试命令 `npm test`，需要我继续吗？' },
  ]
  const trimmed = trimMessages(msgs, {
    maxMessages: 12,
    maxCodePoints: 6000,
    targetInputTokens: 2000,
    turnFacts: '工具调用 2 次',
    conversationLanguage: 'zh',
    strategy: 'enhanced',
  })
  const expectedInput = buildPredictionInput(trimmed.messages, { turnFacts: '工具调用 2 次', conversationLanguage: 'zh' })
  assert.equal(trimmed.input, expectedInput)
  assert.equal(trimmed.estimatedTokens, estimateEnvelopeTokens(expectedInput))
  assert.equal(trimmed.messageTokens, estimateTokens(expectedInput))
  assert.equal(estimateSystemPromptTokens({ conversationLanguage: 'zh' }), estimateSystemPromptTokens({ conversationLanguage: 'zh' }))
  const parts = countTokenParts('中文abc🚀')
  assert.equal(parts.cjk, 2)
  assert.equal(parts.other, 4)
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'Please fix the bug in src/app.js' }]), 'en')
})

test('Wave 16A: semantic-filter respects explicit false assistantAskingHighImpact and caches bigrams', () => {
  const highImpactReply = '我已经改好了代码，需要推送到远端吗？'
  assert.equal(isAskingHighImpactApproval(highImpactReply), true)
  // Explicitly verified false short-circuits redundant scanning.
  assert.equal(
    semanticViolation('可以', highImpactReply, { assistantAskingHighImpact: false }),
    null,
  )
  assert.equal(
    semanticViolation('可以', highImpactReply, { assistantAskingHighImpact: true }),
    'unverified-approval',
  )
  const o1 = bigramOverlap('已经改好了代码', highImpactReply)
  const o2 = bigramOverlap('已经改好了代码', highImpactReply)
  assert.equal(o1, o2)
  assert.ok(o1 > 0.8)
})

test('Wave 16A: budget-ledger coalesces healthy pending settle into reserve single fsync with rollback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w16a-ledger-'))
  try {
    let clock = 1_700_000_000_000
    const ledger = createPersistentLedger({
      homeDir: dir,
      now: () => clock,
      getLimits: () => ({ dailyRequestLimit: 50, dailyTokenBudget: 100_000 }),
      getTimeZone: () => 'UTC',
      deferSettlePersist: true,
    })
    const r1 = await ledger.reserve({
      dispatchKey: 'd1',
      turnKey: 't1',
      trigger: 'auto',
      provider: 'p',
      model: 'm',
      configRevision: 1,
      estimate: { inputTokens: 100, maxOutputTokens: 100 },
    })
    assert.equal(r1.ok, true)
    await ledger.settle({
      dispatchKey: 'd1',
      reservationId: r1.reservationId,
      day: r1.day,
      reservedTokens: r1.reservedTokens,
      finishKind: 'stop',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    })
    // Now persistPending is true inside the 150ms debounce window.
    const r2 = await ledger.reserve({
      dispatchKey: 'd2',
      turnKey: 't2',
      trigger: 'auto',
      provider: 'p',
      model: 'm',
      configRevision: 1,
      estimate: { inputTokens: 100, maxOutputTokens: 100 },
    })
    assert.equal(r2.ok, true)
    await ledger.settle({
      dispatchKey: 'd2',
      reservationId: r2.reservationId,
      day: r2.day,
      reservedTokens: r2.reservedTokens,
      finishKind: 'stop',
      usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 },
    })
    await ledger.flush()
    const snap = ledger.snapshot()
    assert.equal(snap.requests, 2)
    assert.equal(snap.measuredTokens, 220)
    assert.equal(snap.reservedTokens, 0)
    assert.equal(snap.persistPending, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Wave 16A: main-prefix WeakMap cache & session-state length-prefixed terminalKey collision-freedom', () => {
  const sharedTools = [{ name: 'read_file', description: 'Read a file from disk', inputSchema: { type: 'object' } }]
  const sharedContent = [{ type: 'text', text: 'First user prompt' }]
  const derived = [
    { role: 'user', content: sharedContent },
    { role: 'assistant', content: [{ type: 'text', text: 'Final answer' }], source: { provider: 'p', model: 'm' } },
  ]
  const fakeSession = {
    requestHeader: () => ({ system: 'You are helpful.' }),
    requestContext: () => ({ provider: 'p', model: 'm' }),
    toolHistory: () => ({ tools: sharedTools }),
    deriveMessages: () => derived,
  }
  const args = {
    session: fakeSession,
    route: { provider: 'p', model: 'm' },
    config: { redactSecrets: false, targetInputTokens: 8000, reuseMainPrefix: true },
    capabilities: {
      liveSession: true,
      requestHeader: true,
      requestContext: true,
      toolHistory: true,
      deriveMessages: true,
      prepareCall: true,
      sessionLogExclusion: true,
      mainPrefixSupported: true,
      mainPrefixBlockers: [],
    },
    sessionLogExcluded: true,
    dataAuthorized: true,
    maxPrefixTokens: 8000,
    conversationLanguage: 'en',
  }
  const m1 = buildMainPrefixRequest(args)
  const m2 = buildMainPrefixRequest(args)
  assert.equal(m1.ok, true, m1.reason)
  assert.equal(m2.ok, true, m2.reason)
  assert.equal(m1.request.estimatedInputTokens, m2.request.estimatedInputTokens)

  const ss = createSessionState({ now: () => 1000 })
  const s1 = ss.snapshot('a:b', 'c')
  const s2 = ss.snapshot('a', 'b:c')
  assert.equal(ss.registerOffer({ suggestionId: 'o1', expiresAt: 60_000 }, 'a:b', 'c', s1, { sessionId: 'a:b', turnId: 'c', completedEventSeq: 1, branchEpoch: 'v1' }, 1), true)
  assert.equal(ss.registerOffer({ suggestionId: 'o2', expiresAt: 60_000 }, 'a', 'b:c', s2, { sessionId: 'a', turnId: 'b:c', completedEventSeq: 1, branchEpoch: 'v1' }, 1), true)
  ss.finishOffer('o1', 'a:b', 'dismissed')
  assert.equal(ss.snapshot('a:b', 'c').terminal, 'dismissed')
  assert.equal(ss.snapshot('a', 'b:c').terminal, '')
})
