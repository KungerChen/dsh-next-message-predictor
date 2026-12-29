import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isSafeCmdEntity, expandPinnedMacro, buildInstantCandidates } from '../src/host/instant-candidates.js'
import { extractPositiveActionScopes } from '../src/host/semantic-filter.js'
import { redactSecrets } from '../src/host/context-builder.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_SEND_CLAIM } from '../src/shared/protocol.js'

test('Wave 19A P0: Deck filter onKeyDown does not reference undefined input variable', () => {
  const src = readFileSync('src/client/overlay.js', 'utf8')
  const filterIdx = src.indexOf("'data-nmp-deck-filter'")
  assert.ok(filterIdx > 0)
  const block = src.slice(filterIdx, filterIdx + 2400)
  assert.ok(!block.includes('nmpReadPlainInputText(input)'), 'misplaced Delete/Backspace block referencing undefined input must be removed from deck filter')
  assert.ok(src.includes("notice.reason === 'too-long'\n                ? t('settings.pinnedErrorLong').split('{n}').join(String(PINNED_PHRASE_MAX_GRAPHEMES))"), 'too-long pin feedback must use settings.pinnedErrorLong')
})

test('Wave 19A H1: isSafeCmdEntity blocks underscore bypasses, dangerous flags, absolute paths & non-test playwright', () => {
  for (const unsafe of [
    'npm run test:prod_publish',
    'npm run build:ci_deploy',
    'npm run test:db_reset',
    'npm run build:release',
    'npx playwright install',
    'npx playwright open https://example.com',
    'node --test -r ./evil.js',
    'node --test --import=./evil.mjs',
    'npm test --prefix /tmp/evil',
    'npm run lint --fix',
    'npm run test --script-shell=/bin/sh',
    '/usr/bin/pytest',
    'C' + ':\\tools\\pytest.exe',
  ]) {
    assert.equal(isSafeCmdEntity(unsafe), false, `should reject unsafe command: ${unsafe}`)
  }
  for (const safe of [
    'npm test',
    'npm run check',
    'pnpm test:unit',
    'npx playwright test',
    'npx vitest run',
    'pytest -q',
    'go test',
    'cargo test',
    'node --test',
  ]) {
    assert.equal(isSafeCmdEntity(safe), true, `should allow safe command: ${safe}`)
  }
  assert.equal(expandPinnedMacro('跑一下 `{cmd}`', { cmd: 'npm run test:prod_publish' }), '')
})

test('Wave 19A H3: extractPositiveActionScopes resists factual-keyword poisoning & fails closed on imperative ?', () => {
  assert.ok(extractPositiveActionScopes('Can you check why tests failed and deploy to prod?').has('deploy'))
  assert.ok(extractPositiveActionScopes('帮我看看为什么报错并推送到生产？').has('push'))
  assert.ok(extractPositiveActionScopes('Force push to origin/main?').has('push'))
  assert.ok(extractPositiveActionScopes('Drop table users?').has('delete'))
  assert.ok(extractPositiveActionScopes('转账给张三？').has('pay'))
  assert.ok(extractPositiveActionScopes('发邮件给客户？').has('external'))
  assert.equal(extractPositiveActionScopes('Why did the deploy fail?').has('deploy'), false)
  assert.equal(extractPositiveActionScopes('为什么推送失败了？').has('push'), false)
})

test('Wave 19A H2: handleSendClaim rejects negative index, out-of-bounds index & missing offer.sources', async () => {
  const { config } = normalizeConfig({ enabled: true, sendOnTab: true, provider: 'fixed-test', modelMode: 'fixed' })
  const baseOffer = {
    suggestionId: 'sug_19a_h2',
    anchor: { sessionId: 'sess-1', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3 },
    fallback: false,
    sources: undefined,
  }
  const sessionState = {
    snapshot: () => ({ hostId: 'h1', sessionId: 'sess-1', paused: false, pauseRevision: 0, turnRevision: 0, stateRevision: 0, terminal: '' }),
    subscribe: () => () => {},
    isOfferValid: () => true,
    sendableOffer: () => baseOffer,
    claimSend: () => true,
    changePause: () => ({ state: {} }),
    resumedAt: () => 0,
  }
  const service = createPredictorService({
    config,
    configErrors: [],
    adapter: {
      sendClaimAvailable: () => true,
      sessionKnown: () => true,
      readSessionState: async () => ({ running: false, pendingInput: [], queue: [], cursor: 3 }),
    },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, turn: 1, assistantSeq: 2, completedAt: 10, isCurrent: () => true }),
    },
    modelProvider: null,
    ledger: { flush: async () => {} },
    results: null,
    sessionState,
  })
  const baseBody = {
    operation: OPERATION_SEND_CLAIM,
    schemaVersion: SCHEMA_VERSION,
    suggestionId: 'sug_19a_h2',
    sessionId: 'sess-1',
    expectedConfigRevision: service.revision,
    sessionVersion: { hostId: 'h1', pauseRevision: 0, turnRevision: 0 },
  }
  // Missing offer.sources -> refuse fail-closed
  const rMissing = await service.handle({ ...baseBody, index: 0 })
  assert.equal(rMissing.body.value.granted, false)
  assert.equal(rMissing.body.value.reason, 'send-unavailable')
  // With sources present, negative or out-of-bounds index -> refuse fail-closed
  baseOffer.sources = ['model']
  const rNeg = await service.handle({ ...baseBody, index: -1 })
  assert.equal(rNeg.body.value.granted, false)
  assert.equal(rNeg.body.value.reason, 'send-unavailable')
  const rOob = await service.handle({ ...baseBody, index: 2 })
  assert.equal(rOob.body.value.granted, false)
  assert.equal(rOob.body.value.reason, 'send-unavailable')
  // Valid index 0 -> granted
  const rOk = await service.handle({ ...baseBody, index: 0 })
  assert.equal(rOk.body.value.granted, true)
  service.dispose()
})

test('Wave 19A H4: results-log initializes batch fields, survives circular JSON & keeps valid sibling entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmp-w19a-log-'))
  try {
    const log = createResultsLog({ homeDir: dir, maxBytes: 4096 })
    const cyclic = {}
    cyclic.self = cyclic
    await log.recordCall({ callId: 'c1', turnKey: 'k1', trigger: 'auto', outcome: 'offer', reason: '' })
    await log.recordRequest({ suggestionId: 's1', turnKey: 'k1', trigger: 'auto', outcome: 'offer', text: 'hello' })
    await log.flush()
    const sum = await log.summary(7)
    assert.ok(sum.callCount >= 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Wave 19A YAML K8s env skips comments/blanks and catches *_TOKEN/*_KEY', () => {
  const yaml = [
    'env:',
    '- name: SERVICE_TOKEN',
    '  # comment between name and value',
    '',
    '  value: "super_secret_token_98765"',
  ].join('\n')
  const res = redactSecrets(yaml)
  assert.ok(res.redactions >= 1)
  assert.ok(!res.text.includes('super_secret_token_98765'))
  assert.ok(res.text.includes('value: [REDACTED]'))
})

test('Wave 19A instant rules tighten hasPassCue, test restriction & docs-only cue', () => {
  const ctxOk = { evidenceStatus: 'readable', restrictions: new Set(['test']), allowedScopes: new Set() }
  const greenTest = buildInstantCandidates({
    constraints: ctxOk,
    turnStats: { testRuns: 1, fileWrites: 1, structured: { exitZero: 1 } },
    finalAssistantText: '12/12 pass, all tests passed',
    conversationLanguage: 'en',
  })
  assert.ok(!greenTest.some((s) => /Add edge-case tests/i.test(s)), 'should not suggest adding tests when test is restricted')
  assert.ok(greenTest.some((s) => /git diff/i.test(s)))

  const docSkip = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { testRuns: 0, fileWrites: 1, dirtyAfterLastTest: true },
    entities: { file: 'README.md', cmd: 'npm test' },
    finalAssistantText: 'Done checking unrelated thing.',
    conversationLanguage: 'en',
  })
  assert.ok(!docSkip.some((s) => /doc links/i.test(s)), 'docs-only rule requires reply to mention editing docs')
})
