import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isSafeCmdEntity, redactSecrets } from '../src/host/context-builder.js'
import { buildInstantCandidates, expandPinnedMacro } from '../src/host/instant-candidates.js'
import { extractPositiveActionScopes, isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { createResultsLog, matchScore } from '../src/host/results-log.js'
import { pinnedPhraseProblem, previewPinnedMacro, validatePinnedImport } from '../src/shared/config.js'

test('Wave 20A: isSafeCmdEntity blocks flag injection & per-token absolute paths', () => {
  for (const bad of [
    'go test -toolexec /tmp/x',
    'go test -toolexec ./evil',
    'go test -vettool ./evil',
    'node --test --experimental-loader ./evil.js',
    'npm test --userconfig ./evil.npmrc',
    'pnpm test --dir otherdir',
    'jest --setupFiles ./evil.js',
    'python3 -m pytest -p evil_plugin',
    'make test -f evil.mk',
    'npm run test:deploy_hack',
  ]) {
    assert.equal(isSafeCmdEntity(bad), false, `should reject ${bad}`)
  }
  assert.equal(isSafeCmdEntity('npm test'), true)
  assert.equal(isSafeCmdEntity('pnpm test:unit'), true)
  assert.equal(isSafeCmdEntity('npx playwright test'), true)
})

test('Wave 20A: K8s YAML env catches reverse block, plain indented scalar, unquoted #, flow & _AUTH', () => {
  const cases = [
    '- value: |\n    SuperSecretPass123\n  name: DB_PASSWORD',
    '- name: DB_PASSWORD\n  value:\n    SuperSecretPass123',
    '- name: DB_PASSWORD\n  value: s3#retPass123',
    '- { name: DB_PASSWORD, value: mySecret123 }',
    '- name: REDIS_AUTH\n  value: "SuperSecretPass123"',
  ]
  for (const c of cases) {
    const r = redactSecrets(c)
    assert.ok(r.redactions >= 1, `should redact: ${c}`)
    assert.ok(!r.text.includes('SuperSecretPass123') && !r.text.includes('s3#retPass123') && !r.text.includes('mySecret123'), `leaked secret in ${r.text}`)
  }
})

test('Wave 20A: validatePinnedImport accepts {cmd} macro phrases & rejects empty [] & invisible fillers', () => {
  const macro = validatePinnedImport('{cmd} failed, fix it', [])
  assert.equal(macro.ok, true)
  assert.deepEqual(macro.added, ['{cmd} failed, fix it'])
  assert.equal(validatePinnedImport('[]', []).ok, false)
  assert.equal(pinnedPhraseProblem('\u2800/help', []), 'invalid')
  assert.equal(pinnedPhraseProblem('\u3164@admin', []), 'invalid')
  assert.equal(pinnedPhraseProblem('\u200D/clear', []), 'invalid')
  assert.equal(pinnedPhraseProblem('／clear', []), 'command')
  assert.equal(previewPinnedMacro('Run { cmd }').unknownTokens.includes('{ cmd }'), true)
})

test('Wave 20A: semantic-filter blocks suggestive why-questions, markdown/inline plans, doc edits & 别-compounds', () => {
  assert.ok(extractPositiveActionScopes("Why don't we push to prod right now?").has('push'))
  assert.ok(extractPositiveActionScopes('为什么不现在直接推送上线？').has('push'))
  assert.ok(extractPositiveActionScopes('Edit src/app.js?').has('code'))
  assert.equal(isAskingHighImpactApproval('**Next steps:**\n- Push to origin main\nShall I proceed?'), true)
  assert.equal(isAskingHighImpactApproval('Next steps: 1. Deploy to prod. Shall I proceed?'), true)
  assert.equal(isAskingHighImpactApproval('Should I check the diff and then deploy to prod?'), true)
  assert.equal(isAskingHighImpactApproval('要我现在把这些旧文件删了吗？'), true)
  assert.equal(isAskingHighImpactApproval('Shall I transfer money to the vendor now?'), true)
  assert.equal(semanticViolation('更新 README 文档', '', { restrictions: new Set(['doc']), evidenceStatus: 'readable' }), 'permission-conflict')
  assert.equal(
    semanticViolation(
      '这是一个非常长的助手回复内容，包含了各种详细的技术说明，特别值得注意。',
      '这是一个非常长的助手回复内容，包含了各种详细的技术说明，值得注意。',
      { evidenceStatus: 'readable' },
    ),
    'duplicate-assistant',
  )
})

test('Wave 20A: instant-candidates blocks openLoop dangerous commands & indirect entity injection', () => {
  assert.equal(expandPinnedMacro('Check {file}', { file: 'app.js; rm -rf /' }), '')
  assert.equal(expandPinnedMacro('Check {file}', { file: '.env.local' }), '')
  const out = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(['doc']), allowedScopes: new Set() },
    openLoopTarget: 'rm -r src',
    conversationLanguage: 'en',
  })
  assert.ok(!out.some((s) => s.includes('rm -r')))
})

test('Wave 20A: results-log negRe ignores 特别 & intentReversedRate stays <= 100%', async () => {
  assert.equal(matchScore('这个方案特别好', '这个方案很好').intentReversed, false)
  assert.equal(matchScore('', 'hello').intentReversed, false)
  const dir = mkdtempSync(join(tmpdir(), 'nmp-w20a-log-'))
  try {
    const log = createResultsLog({ homeDir: dir })
    await log.recordRequest({ suggestionId: 's1', sessionId: 'a', turnKey: 't1', trigger: 'auto', outcome: 'offer', text: '推送到远端' })
    await log.markShown('s1', { index: 0, source: 'model' })
    await log.recordOutcome('s1', 'accepted', { source: 'model' })
    await log.noteUserMessage('a', '推送到远端')
    await log.recordRequest({ suggestionId: 's2', sessionId: 'b', turnKey: 't2', trigger: 'auto', outcome: 'offer', text: '部署到生产' })
    await log.recordOutcome('s2', 'dismissed')
    await log.noteUserMessage('b', '不要部署到生产')
    await log.flush()
    const sum = await log.summary(7)
    assert.ok(sum.intentReversedRate === null || sum.intentReversedRate <= 100)
    assert.equal(sum.intentReversedRate, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Wave 20A: build-client dpDist uses Uint16Array & overlay deck filter guards IME', () => {
  const bc = readFileSync('scripts/build-client.mjs', 'utf8')
  assert.ok(/const dpDist = new Uint(?:16|32)Array\(n \+ 1\)/.test(bc))
  const ov = readFileSync('src/client/overlay.js', 'utf8')
  const idx = ov.indexOf("'data-nmp-deck-filter'")
  assert.ok(ov.slice(idx, idx + 1200).includes('isComposingEvent(event)'))
})
