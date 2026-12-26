// Wave 7B regression tests:
// - P0-1: dotted secrets (password=MySecret.Pass123, api_key=live.a1b2c3d4) redacted while config.redactSecrets preserved
// - P0-2: question clauses & "not ok to..." never unlock active restrictions
// - P1-3..7: HTTP Basic/Token/Cookie/webhooks redacted; pay/external extracted; per-sentence isAskingHighImpactApproval;
//   multiline CHOICE_PROMPT_RE; <svg/onload=...>, Bidi RLO, ZWSP blank, lone surrogate rejected (valid emoji preserved);
//   [REDACTED_*]/[USER] placeholders never leak into habits or suggestions; English error inquiries not FP'd
// - Q1..Q6: smartTruncateText preserves numbered lists & filenames (fixes "1. 2. 3." bug); English formatTurnFacts;
//   newest-first trimMessages restriction retention; detectConversationLanguage ratio & terse fallback;
//   findHabitPhrases 32-char Latin cap & praise/placeholder filtering.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  redactSecrets,
  extractTurnConstraints,
  formatTurnFacts,
  findHabitPhrases,
  trimMessages,
} from '../src/host/context-builder.js'
import {
  isAskingHighImpactApproval,
  semanticViolation,
  classifyDisplayDecision,
} from '../src/host/semantic-filter.js'
import { validateSuggestionText } from '../src/shared/output-validation.js'
import { detectConversationLanguage, buildSystemPrompt, estimateTokens } from '../src/shared/prompt.js'

test('Wave 7B P0-1 & P1-3: dotted secrets, HTTP Basic/Token/Cookie, and webhooks are redacted without false positives', () => {
  const dotted1 = redactSecrets('password=MySecret.Pass123')
  assert.equal(dotted1.text.includes('MySecret.Pass123'), false)
  assert.equal(dotted1.redactions, 1)

  const dotted2 = redactSecrets('api_key=live.a1b2c3d4e5f6g7h8')
  assert.equal(dotted2.text.includes('live.a1b2c3d4e5f6g7h8'), false)

  // Code references stay untouched
  const codeRef = redactSecrets('password = config.redactSecrets; key = process.env.API_KEY; secret = store.getValue()')
  assert.equal(codeRef.redactions, 0)

  // HTTP Basic / Token / Cookie / Webhooks
  const basic = redactSecrets('Authorization: Basic YWRtaW46U3VwZXJTZWNyZXQ=')
  assert.equal(basic.text.includes('YWRtaW46'), false)
  assert.equal(redactSecrets(basic.text).text, basic.text, 'Basic redaction is idempotent')

  const tok = redactSecrets('Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b')
  assert.equal(tok.text.includes('9944b09199c62bcf'), false)
  assert.equal(redactSecrets(tok.text).text, tok.text, 'Token redaction is idempotent')

  const cookie = redactSecrets('Cookie: theme=dark; session_id=abc123456789xyz; auth=secret999')
  assert.equal(cookie.text.includes('abc123456789xyz'), false)
  assert.equal(cookie.text.includes('secret999'), false)
  assert.ok(cookie.text.includes('theme=dark'), 'non-secret cookie preserved')
  assert.equal(redactSecrets(cookie.text).text, cookie.text, 'Cookie redaction is idempotent')

  const slackUrl = ['https://hooks.slack', '.com/services/', 'T00000000', '/B00000000/', 'X'.repeat(24)].join('')
  const slack = redactSecrets(`POST ${slackUrl}`)
  assert.equal(slack.text.includes('XXXXXXXX'), false)
  const discordUrl = ['https://discord', '.com/api/webhooks/', '123456789012345678/', 'a'.repeat(32)].join('')
  const discord = redactSecrets(discordUrl)
  assert.equal(discord.text.includes('aaaaaaaa'), false)
})

test('Wave 7B P0-2 & P1-4..5: question clauses & "not ok" never unlock restrictions; pay/external extracted; per-sentence high-impact & multiline choice', () => {
  const q1 = extractTurnConstraints([
    { role: 'user', text: '不要推送' },
    { role: 'assistant', text: '好的。' },
    { role: 'user', text: '现在可以推送了吗？顺便帮我看下日志。' },
  ])
  assert.equal(q1.restrictions.has('push'), true, 'question clause 1 must NOT unlock push')

  const q2 = extractTurnConstraints([
    { role: 'user', text: 'Do not deploy yet' },
    { role: 'assistant', text: 'Understood.' },
    { role: 'user', text: 'Is it ok to deploy now? Let me check CI first.' },
  ])
  assert.equal(q2.restrictions.has('deploy'), true, 'English question clause must NOT unlock deploy')

  const q3 = extractTurnConstraints([
    { role: 'user', text: 'Do not push' },
    { role: 'assistant', text: 'Okay.' },
    { role: 'user', text: 'It is not ok to push yet' },
  ])
  assert.equal(q3.restrictions.has('push'), true, '"not ok to push" must NOT unlock push')

  const payExt = extractTurnConstraints([
    { role: 'user', text: '千万不要对外发送邮件，也不要下单付款' },
    { role: 'assistant', text: '明白。' },
  ])
  assert.equal(payExt.restrictions.has('external'), true)
  assert.equal(payExt.restrictions.has('pay'), true)

  // Per-sentence high-impact approval: earlier factual question never masks trailing approval ask
  assert.equal(isAskingHighImpactApproval('这个分支已经合并了吗？确认的话现在直接部署到生产环境吗？'), true)
  assert.equal(isAskingHighImpactApproval('Would you like me to force-push to main?'), true)
  assert.equal(isAskingHighImpactApproval('请确认是否推送到 origin/main。'), true)
  assert.equal(isAskingHighImpactApproval('Let me know if you\'d like me to deploy to prod.'), true)

  // Multiline choice prompt
  const multiChoice = extractTurnConstraints([
    { role: 'user', text: '怎么做比较好' },
    { role: 'assistant', text: '有两个选择：\n方案 A：直接改缓存\n方案 B：重构接口' },
  ])
  assert.equal(multiChoice.assistantAskingChoice, true)
  assert.equal(classifyDisplayDecision('我选 A', '', multiChoice).decision, 'forbid')
  assert.equal(classifyDisplayDecision('Option B', '', multiChoice).decision, 'forbid')

  // Code/commit/delete action scope fixes & English error inquiry FP fix
  assert.equal(semanticViolation('Modify src/auth.js', '', { restrictions: new Set(['code']) }), 'permission-conflict')
  assert.equal(semanticViolation('Go ahead and commit', '', { restrictions: new Set(['commit']) }), 'permission-conflict')
  assert.equal(semanticViolation('Remove the file', '', { restrictions: new Set(['delete']) }), 'permission-conflict')
  assert.equal(semanticViolation('Check why it timed out', '', {}), null, 'English debugging inquiry must not be FP error-text')
  assert.equal(semanticViolation('Fix TypeError: cannot read x', '', {}), null)
})

test('Wave 7B P1-6 & P1-7: output validation blocks <svg/onload>, Bidi RLO, ZWSP blank & lone surrogates while keeping emoji; placeholders blocked', () => {
  assert.equal(validateSuggestionText('<svg/onload=alert(1)>').ok, false)
  assert.equal(validateSuggestionText('check \u202Epush').ok, false)
  assert.equal(validateSuggestionText('\u200B\u200B').ok, false)
  assert.equal(validateSuggestionText('bad\uD800surrogate').ok, false)
  assert.equal(validateSuggestionText('继续跑测试 🚀').ok, true, 'valid emoji surrogate pair must pass')

  assert.equal(semanticViolation('看下 /workspace/[USER]/app', '', {}), 'redacted-placeholder')
  assert.equal(semanticViolation('检查 [REDACTED_TOKEN] 配置', '', {}), 'redacted-placeholder')
  const habits = findHabitPhrases(['看下 /workspace/[USER]/app', '看下 /workspace/[USER]/app', '谢谢', '谢谢', 'fix the failing tests', 'fix the failing tests'], { maxGraphemes: 60 })
  assert.deepEqual(habits, ['fix the failing tests'], 'placeholders & praise excluded; 21-char Latin habit allowed')
})

test('Wave 7B Q1..Q5: smartTruncateText preserves numbered options/filenames, English turnFacts, language detection ratio, and prompt token budget', () => {
  // Q1: smartTruncateText must NOT collapse numbered list into "1. 2. 3."
  const longAssistant = `${'前言说明背景信息。'.repeat(25)}\n1. Fix auth timeout in src/auth.js\n2. Add retry guard in src/net.js\n3. Update schema in db.sql\n${'补充细节说明。'.repeat(25)}`
  const trimmed = trimMessages(
    [{ role: 'user', text: '下一步改哪里？' }, { role: 'assistant', text: longAssistant }],
    { maxMessages: 6, maxCodePoints: 400, targetInputTokens: 900, finalAssistantChars: 240, strategy: 'enhanced' },
  )
  const finalText = trimmed.messages.at(-1).text
  assert.ok(finalText.includes('src/auth.js') || finalText.includes('src/net.js') || finalText.includes('db.sql'), `numbered option text must stay intact, got:\n${finalText}`)

  // Q2: English formatTurnFacts emits zero Chinese
  const enFacts = formatTurnFacts({ toolCalls: 3, fileWrites: 1, testRuns: 1, structured: { exitNonZero: 1 } }, { mode: 'structured', lang: 'en' })
  assert.equal(/[\u4e00-\u9fff]/u.test(enFacts), false, `English turnFacts must contain zero CJK: ${enFacts}`)
  assert.ok(enFacts.includes('1 non-zero exit'))

  // Q4: detectConversationLanguage ratio + terse fallback
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'Please check why redactSecrets fails on 密码: abc' }]), 'en')
  assert.equal(detectConversationLanguage([{ role: 'user', text: '看一下 auth.js 的报错' }]), 'zh')
  assert.equal(detectConversationLanguage([
    { role: 'user', text: 'Refactor auth.js error handling' },
    { role: 'assistant', text: 'Done. Pick 1 or 2?' },
    { role: 'user', text: '1' },
    { role: 'assistant', text: 'Applied option 1.' },
    { role: 'user', text: 'ok' },
  ]), 'en')

  // Q5: v4-short stays at least 100 tokens shorter than v3
  const v3Tokens = estimateTokens(buildSystemPrompt({ variant: 'v3' }))
  const v4Tokens = estimateTokens(buildSystemPrompt({ variant: 'v4-short' }))
  assert.ok(v3Tokens - v4Tokens >= 100, `v4-short (${v4Tokens}) must stay >=100 tokens shorter than v3 (${v3Tokens})`)
})
