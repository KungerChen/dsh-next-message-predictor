// Wave 9A regression tests:
// - R5 P0-1..P0-3: token/key code-ref exemptions (process.env.DEEPSEEK_API_KEY, this.getSessionToken),
//   URL query-param boundary stops before Chinese/Markdown/quotes, quoted passphrases, YAML multiline,
//   Google ya29. OAuth tokens, Authorization Digest/OAuth, Set-Cookie standard attrs, export TOKEN=
// - R5 P1-1..P1-5: cancelled keep-alive single-delivery recording (no phantom double-record),
//   chronological dirtyAfterLastTest & lastErrorUnresolved, detectConversationLanguage with stack traces,
//   semantic-filter "把改动提交一下", byte-invariant system prompt + multi-candidate semantic dedup,
//   Turn-1 multi-step agenda retention & unfinished-item preservation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import { buildManualSuffix, buildSystemPrompt, detectConversationLanguage } from '../src/shared/prompt.js'
import { OPERATION_PREDICT, OPERATION_RELEASE, RESULT_OFFER } from '../src/shared/protocol.js'
import { createSessionContextReader, redactSecrets, summarizeTurn, trimMessages } from '../src/host/context-builder.js'
import { extractPositiveActionScopes } from '../src/host/semantic-filter.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createResultsLog } from '../src/host/results-log.js'

test('Wave 9A P0-1..P0-3: redaction preserves process.env/config/Chinese/Markdown/Set-Cookie attrs while redacting quoted/YAML/ya29/Digest/export secrets', () => {
  // P0-1: process.env.* & code refs MUST stay untouched
  for (const safe of [
    'api_key=process.env.DEEPSEEK_API_KEY',
    'auth_token=process.env.AUTH_TOKEN',
    'csrf_token = this.getSessionToken()',
    'primary_key: "users_organization_id_idx"',
    'https://example.com/i18n?key=settings.general&auth=google-oauth',
    'Set-Cookie: theme=dark; Domain=staging-app-2026.example.com; Path=/api/v2/conversations/messages',
  ]) {
    const out = redactSecrets(safe)
    assert.equal(out.text, safe, `should not false-redact: ${safe} -> ${out.text}`)
    assert.equal(out.redactions, 0)
  }

  // P0-2: URL query-param stops cleanly before Chinese prose, Markdown ) and quotes
  const zhUrl = redactSecrets('看下 https://s3.example.com/f?sig=12345678，然后跑测试')
  assert.equal(zhUrl.text, '看下 https://s3.example.com/f?sig=[REDACTED]，然后跑测试')
  const mdUrl = redactSecrets('[file](https://s3.example.com/f?sig=12345678)')
  assert.equal(mdUrl.text, '[file](https://s3.example.com/f?sig=[REDACTED])')
  const codeUrl = redactSecrets('fetch("https://api.example.com?token=abc12345")')
  assert.equal(codeUrl.text, 'fetch("https://api.example.com?token=[REDACTED]")')

  // P0-3: quoted passphrases, YAML multiline, ya29., Digest/OAuth, export TOKEN=
  const secrets = [
    ['passphrase="correct horse battery staple"', 'battery'],
    ['db_password: |\n  MySuperSecret2026', 'MySuperSecret2026'],
    ['ya29.a0ARrdaM-9xKp2mQ7wR4vT8yN1zB5cD3fG6hJ8kL', 'a0ARrdaM'],
    ['Authorization: Digest username="m", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"', 'dcd98b7102dd'],
    ['export TOKEN=my_super_secret_val', 'my_super_secret_val'],
  ]
  for (const [raw, secret] of secrets) {
    const out = redactSecrets(raw)
    assert.equal(out.text.includes(secret), false, `expected secret redacted in: ${raw} -> ${out.text}`)
    assert.equal(redactSecrets(out.text).text, out.text, `expected idempotent redaction for: ${raw}`)
  }
})

test('Wave 9A P1-3 & P1-5 & 100x Quality: chronological tool state, stack-trace language detection, commit scope & Turn-1 agenda pinning', () => {
  // Self-recovered error: fail test -> edit -> pass test => lastErrorUnresolved=false, dirtyAfterLastTest=false
  const liveResults = new Map([
    ['c1', { callId: 'c1', tool: 'bash', kind: 'exit-nonzero' }],
    ['c3', { callId: 'c3', tool: 'bash', kind: 'exit-zero' }],
  ])
  const recovered = summarizeTurn([
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: 'c1', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1' } } },
    { seq: 4, type: 'tool/call', data: { turn: 1, callId: 'c2', name: 'edit_file', arguments: {} } },
    { seq: 5, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c2' } } },
    { seq: 6, type: 'tool/call', data: { turn: 1, callId: 'c3', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 7, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c3' } } },
  ], 1, { liveToolResults: liveResults })
  assert.equal(recovered.lastErrorUnresolved, false)
  assert.equal(recovered.dirtyAfterLastTest, false)

  // Post-test edit sets dirtyAfterLastTest=true even though testRuns > 0
  const postEdit = summarizeTurn([
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: 'c3', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c3' } } },
    { seq: 4, type: 'tool/call', data: { turn: 1, callId: 'c4', name: 'edit_file', arguments: {} } },
  ], 1, { liveToolResults: liveResults })
  assert.equal(postEdit.dirtyAfterLastTest, true)

  // Stack trace & terse mixed Chinese stay 'zh'
  assert.equal(
    detectConversationLanguage([{
      role: 'user',
      text: '帮我修一下：\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal\n  at Context.test (file.js:12:3)\n  at async Test.run',
    }]),
    'zh',
  )
  assert.equal(detectConversationLanguage([{ role: 'user', text: '看 API error handling' }]), 'zh')

  // Object-fronted Chinese commit detected
  assert.equal(extractPositiveActionScopes('把改动提交一下').has('commit'), true)

  // Turn-1 multi-step agenda survives later turns in trimMessages
  const turns = [
    { role: 'user', text: '今天做两件事：1. 修 auth bug 2. 更新 CHANGELOG' },
    { role: 'assistant', text: '好的，开始第一步。' },
    { role: 'user', text: '看一下第一步进度' },
    { role: 'assistant', text: '第一步已定位。' },
    { role: 'user', text: '修好了吗' },
    { role: 'assistant', text: 'auth bug 已修复。' },
    { role: 'user', text: '测试过了吗' },
    { role: 'assistant', text: '测试全部通过。' },
  ]
  const trimmed = trimMessages(turns, { maxMessages: 6, maxCodePoints: 1200, targetInputTokens: 1500, strategy: 'enhanced' })
  assert.ok(trimmed.messages.some((m) => m.text.includes('更新 CHANGELOG')), 'Turn-1 numbered agenda should be preserved')

  // Manual suffix carries formatOverride for KV-cache-friendly system prompt invariance
  const suffix = buildManualSuffix([], { candidates: 3, formatOverride: true, conversationLanguage: 'zh' })
  assert.ok(suffix.includes('"suggestions"'))
  assert.equal(buildSystemPrompt({ variant: 'v4-short', candidates: 1 }), buildSystemPrompt({ variant: 'v4-short' }))
})

test('Wave 9A P1-1 & 100x Quality: cancelled keep-alive never phantom-records offer and multi-candidate near-paraphrases are deduplicated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w9a-'))
  const results = createResultsLog({ homeDir: dir })
  const sessionEvents = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '跑测试' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock-1' }, content: [{ type: 'text', text: '已完成修改。' }] } } },
    { seq: 3, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const fakeSession = { id: 's-w9a', seq: 4 }
  const contextReader = createSessionContextReader({
    getSession: (id) => (id === 's-w9a' ? fakeSession : undefined),
    getSessionQuery: () => ({
      readSurface: async () => ({ capturedThroughSeq: 3, events: sessionEvents }),
      readSession: async () => ({ events: sessionEvents }),
    }),
  })
  let releaseLlm
  let callIndex = 0
  const modelProvider = {
    resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-1', source: 'fixed' }),
    produce: async ({ signal }) => {
      callIndex += 1
      if (callIndex === 1) {
        await new Promise((resolve) => {
          releaseLlm = resolve
          signal?.addEventListener('abort', resolve, { once: true })
        })
        if (signal?.aborted) return { kind: 'unavailable', reason: 'cancelled', dispatched: true }
        return {
          kind: 'raw',
          text: JSON.stringify({ suggestion: '跑一下全量回归测试' }),
          finishKind: 'stop',
          dispatched: true,
          route: { provider: 'mock', model: 'mock-1', source: 'fixed' },
          usage: { inputTokens: 80, outputTokens: 12 },
        }
      }
      // Call 2 (manual multi-candidate): #1 and #2 are near-paraphrases, #3 is genuinely distinct
      return {
        kind: 'raw',
        text: JSON.stringify({ suggestions: ['跑一下全量回归测试', '跑一下全量回归测试吧', '查看刚才的 git diff'] }),
        finishKind: 'stop',
        dispatched: true,
        route: { provider: 'mock', model: 'mock-1', source: 'fixed' },
        usage: { inputTokens: 80, outputTokens: 20 },
      }
    },
  }
  const service = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'mock', model: 'mock-1', multiCandidates: true, candidateCount: 3 },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true, sessionManageable: () => true },
    contextReader,
    modelProvider,
    results,
  })
  t.after(async () => {
    service.dispose()
    await results.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const anchor = { sessionId: 's-w9a', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '1:2' }
  // 1. Start auto, detach (keep-alive runs to completion), NEVER return -> 0 phantom offers!
  const pAuto = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'req-ka-1', viewId: 'v1', trigger: 'auto', anchor })
  for (let i = 0; i < 200 && typeof releaseLlm !== 'function'; i += 1) await new Promise((r) => setTimeout(r, 10))
  await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_RELEASE, requestId: 'req-ka-1' })
  await pAuto
  releaseLlm()
  await new Promise((r) => setTimeout(r, 40))
  await results.flush()
  const sumBefore = await results.summary()
  assert.equal(sumBefore.offers, 0, 'undelivered cancelled keep-alive must not inflate offers count')

  // 2. Manual multi-candidate deduplicates near-paraphrase ("跑一下全量回归测试" vs "跑一下全量回归测试吧")
  const manualRes = await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_PREDICT, requestId: 'req-man-1', viewId: 'v1', trigger: 'manual', attempt: 0, anchor })
  assert.equal(manualRes.body.result.kind, RESULT_OFFER)
  assert.equal(manualRes.body.result.text, '跑一下全量回归测试')
  assert.deepEqual(manualRes.body.result.alternatives, ['查看刚才的 git diff'])
})
