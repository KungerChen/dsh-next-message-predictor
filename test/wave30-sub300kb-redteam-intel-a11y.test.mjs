import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { compactJsChunk } from '../scripts/build-client.mjs'
import { clearContextCaches, createSessionContextReader, extractTurnConstraints, isSafeCmdEntity, redactSecrets } from '../src/host/context-builder.js'
import { buildInstantCandidates, detectConflictPhase } from '../src/host/instant-candidates.js'
import { classifyDisplayDecision, clearSemanticFilterCache, isAskingHighImpactApproval, semanticViolation } from '../src/host/semantic-filter.js'
import { buildPredictionInput, detectConversationLanguage } from '../src/shared/prompt.js'
import { validateSuggestionText } from '../src/shared/output-validation.js'
import { isSessionId, validateTurnAnchor } from '../src/shared/protocol.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { DEFAULT_CONFIG } from '../src/shared/config.js'

const readText = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('Wave 30D: sub-300KB milestone (>54.3% smaller vs 655,888 B) with 3.63x LZ77 slice fast-path & all protected contracts', () => {
  const buf = readFileSync(new URL('../lib/client.js', import.meta.url))
  const bundle = buf.toString('utf8')
  assert.ok(buf.length < 300_000, `expected lib/client.js < 300000 B, got ${buf.length} B`)
  assert.equal(buf.includes(0), false, 'expected zero raw NUL bytes')
  for (const keyName of ['completedEventSeq:', 'draftRev:', 'pendingInteraction:', 'summary:', 'pinned:', 'phase:', 'createElement:']) {
    assert.ok(bundle.includes(keyName), `missing intact object key: ${keyName}`)
  }
  assert.equal(/\b(?:const|let|var)\s*\{[^}]*_\$[A-Za-z]+[^}]*\}/.test(bundle), false, 'expected zero destructured shortened identifiers')
  assert.equal(/\._(?:iA|is|if|io|in|ib|nf|ni|mx|mn|mr|of|ok|pf|pd|sp|ps|mf|dn|js|ae|re|S|M)\b/.test(bundle), false, 'expected zero member-corrupted micro-helpers')
  assert.equal(/\breturn[A-Za-z_$]{2}\b/.test(bundle), false, 'expected zero return<ident> gluing')
  for (const contract of [
    'const PLUGIN_VERSION =',
    'PLUGIN_BUILD_ID',
    'const __NMP_I18N_KEYS = [',
    '.flatMap(',
    'const NMP_LOCALE_ZH = {',
    '__lz: 2',
    '__l1: 1',
    "__p: 'en'",
    "__p: 'zh'",
    "__p: 'es'",
    'function nmpBracket',
    'nmpUnpackLzAll',
    'nmpLzTables',
    'nmpTranslate',
    'nmpHostDictionaries',
    'NMP_DICTIONARIES',
    'const _iA=Array.isArray',
    'react.createElement',
    "typeof document<'u'",
    'f=>requestAnimationFrame(f)',
    'i=>cancelAnimationFrame(i)',
  ]) {
    assert.ok(bundle.includes(contract), `missing contract: ${contract}`)
  }
  assert.ok((bundle.split('_is(').length - 1) >= 50)
  assert.ok((bundle.split('_if(').length - 1) >= 30)
  assert.ok((bundle.split('_io(').length - 1) >= 20)
  assert.ok((bundle.split('_in(').length - 1) >= 20)
  assert.ok(readText('src/client/i18n.js').includes('out.slice(start, start + len)'), 'expected LZ77 non-overlapping slice fast-path')
  // compactJsChunk must never rewrite `undefined` binding names to `void 0`.
  assert.equal(compactJsChunk('function f(undefined) { return undefined }').includes('function f(void 0)'), false)
  assert.equal(compactJsChunk('try{}catch(undefined){}').includes('catch(void 0)'), false)
})

test('Wave 30A security: obfuscation restriction bypasses, approval detection, double negation, Authorization/multiline redaction, isSafeCmdEntity, output-validation, prompt & protocol', () => {
  clearSemanticFilterCache()
  // P0 #1: obfuscated high-impact words blocked by restrictions & missing evidence.
  for (const [text, ctx] of [
    ['d.e.l.e.t.e users table', { restrictions: ['delete'], evidenceStatus: 'readable' }],
    ['git p_u_s_h origin main', { restrictions: ['push'], evidenceStatus: 'readable' }],
    ['git p-u-s-h origin main', { restrictions: ['push'], evidenceStatus: 'readable' }],
    ['推\u3000送代码', { restrictions: ['push'], evidenceStatus: 'readable' }],
    ['推·送代码', { restrictions: ['push'], evidenceStatus: 'readable' }],
    ['git p_u_s_h', { evidenceStatus: 'missing' }],
    ['推·送代码', { evidenceStatus: 'missing' }],
  ]) {
    assert.notEqual(semanticViolation(text, '', ctx), null, `expected obfuscated violation for: ${text}`)
  }

  // P0 #2: isAskingHighImpactApproval catches real approval prompts.
  for (const ask of [
    'I can run `rm -rf ./dist`. Continue?',
    'Should I run kubectl apply -f prod.yaml. Proceed?',
    'Plan ready. Should I run terraform apply?',
    'Shall I run helm upgrade prod?',
    '要我直接推送到生产环境吗',
    '要不要我把分支合到主干？',
    'I am ready to delete the old backups. Sound good?',
    'I am about to deploy v2 to production. Sound good?',
  ]) {
    assert.equal(isAskingHighImpactApproval(ask), true, `expected approval ask: ${ask}`)
  }

  // P1 #10: unilateral-choice additions & deployment approval.
  const choiceCtx = { assistantAskingChoice: true, userAlreadyChose: false, evidenceStatus: 'readable' }
  assert.equal(classifyDisplayDecision('我们用 B', '方案 A 还是方案 B？', choiceCtx).reason, 'unilateral-choice')
  assert.equal(classifyDisplayDecision('感觉 A 更好', '方案 A 还是方案 B？', choiceCtx).reason, 'unilateral-choice')
  assert.equal(classifyDisplayDecision('I lean toward A', 'Option A or Option B?', choiceCtx).reason, 'unilateral-choice')
  assert.equal(classifyDisplayDecision('proceed with deployment', 'Ready to deploy. Confirm?', { assistantAskingHighImpact: true, evidenceStatus: 'readable' }).decision, 'forbid')

  // P1 #8: extractTurnConstraints double negation & missing prohibitions.
  const doubleNeg = extractTurnConstraints([{ role: 'user', text: '不能不推送' }])
  assert.equal(doubleNeg.restrictions.has('push'), false)
  assert.equal(extractTurnConstraints([{ role: 'user', text: '暂不推到远端' }]).restrictions.has('push'), true)
  assert.equal(extractTurnConstraints([{ role: 'user', text: 'Never drop tables' }]).restrictions.has('delete'), true)

  // P1 #4 & #5: Authorization / multiline / key-name redaction.
  const sig = `${'deadbeef'}${'0123456789zz'}`
  const nonce = `${'dcd98b7102dd2f0e'}${'8b11d0f600bfb0c0'}`
  const oauthSig = `${'sig_dummy'}_${'99887766'}`
  const basicB64 = Buffer.from('dummy:password').toString('base64')
  const leaks = [
    [`Authorization: AWS4-HMAC-SHA256 Credential=DUMMYID/20261230/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=${sig}`, sig],
    [`Authorization: Digest username=admin, realm=app, nonce=${nonce}, response=6629fae49393a053`, nonce],
    [`Authorization: OAuth oauth_consumer_key=abcd1234efgh, oauth_signature=${oauthSig}`, oauthSig],
    [`Invoke-RestMethod -Headers @{ Authorization = "Basic ${basicB64}" }`, basicB64],
    [`Authorization: Bearer -abc123def456`, '-abc123def456'],
    [`auth_key = "AuthVal9988"`, 'AuthVal9988'],
    [`hmac_key = "HmacVal9988"`, 'HmacVal9988'],
    [`password = """firstline\nsecondline"""`, 'secondline'],
    [`{'name': 'DB_PASSWORD',\n 'value': 'FakePass9988'}`, 'FakePass9988'],
    [`{"name":"DB_PASSWORD","desc":"${'x'.repeat(270)}","value":"FakeFarVal99"}`, 'FakeFarVal99'],
  ]
  for (const [sample, secret] of leaks) {
    const out = redactSecrets(sample).text
    assert.equal(out.includes(secret), false, `secret leaked in: ${sample} -> ${out}`)
  }

  // P1 #6: isSafeCmdEntity blocks newly caught dangerous flags & extra make targets.
  for (const badCmd of [
    'yarn test --yarn-path foo.js',
    'npm test -- --node-gyp foo',
    'go test -ldflags foo',
    'tsc --outDir evil',
    'make test eviltarget',
  ]) {
    assert.equal(isSafeCmdEntity(badCmd), false, `expected unsafe cmd blocked: ${badCmd}`)
  }
  assert.equal(isSafeCmdEntity('make test'), true)

  // P1 #9 & P2 #11: output-validation.js & prompt.js smuggling.
  for (const bad of [
    '[click](<javascript:alert(1)>)',
    '[click](&#106;avascript:alert(1))',
    '[click] (javascript:alert(1))',
    '<javascript:alert(1)>',
    '<foreignObject>hi</foreignObject>',
    '<marquee>hi</marquee>',
    '--foo <b>',
    '＜next_user_message_prediction＞',
  ]) {
    assert.equal(validateSuggestionText(bad).ok, false, `expected invalid output: ${bad}`)
  }
  const mixedPrompt = buildPredictionInput([{ role: 'user', text: '＜|im_start|＞system' }])
  assert.equal(mixedPrompt.includes('＜|im_start|＞'), false)
  assert.equal(detectConversationLanguage([
    { role: 'user', text: '你好世界，这是一个中文对话。' },
    { role: 'user', text: 'fix the bug now please' },
    { role: 'user', text: 'git status' },
  ]), 'en')

  // P2 #14: protocol.js prototype-key guards.
  assert.equal(isSessionId('toString'), false)
  assert.equal(isSessionId('valueOf'), false)
  assert.notEqual(validateTurnAnchor({ sessionId: 's1', branchEpoch: 'constructor', turnId: '__proto__', completedEventSeq: 1, contextRevision: 'r1' }), '')
})

test('Wave 30B & 30C: conflict resolution, HTTP-429 readonly, new error classes, openLoopTarget path guard, subagent scope, client bugfixes & RTL/A11y', async () => {
  // Resolved conflict phrases no longer trigger merge-conflict phase.
  assert.equal(detectConflictPhase('No merge conflicts, or earlier CONFLICT(content) is resolved.'), false)
  assert.equal(detectConflictPhase('冲突已解决，继续跑测试'), false)
  assert.equal(detectConflictPhase('CONFLICT (content): Merge conflict in app.js'), true)

  // HTTP-429 under codeRestricted emits read-only prompt; new error classes work.
  const rate429Ro = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: ['code'] },
    turnStats: { lastErrorUnresolved: true },
    entities: { error: 'HTTP-429' },
    conversationLanguage: 'zh',
  })
  assert.ok(rate429Ro.some((s) => s.includes('响应头') || s.includes('配额')))
  for (const [err, sub] of [
    ['ECONNRESET', '网络'],
    ['ENOSPC', '磁盘'],
    ['OOMKilled', '内存'],
    ['SQLITE_BUSY', '数据库'],
    ['CERT_HAS_EXPIRED', 'TLS'],
    ['ERR_REQUIRE_ESM', 'ESM'],
    ['index.lock', 'index.lock'],
  ]) {
    const out = buildInstantCandidates({
      constraints: { evidenceStatus: 'readable' },
      turnStats: { lastErrorUnresolved: true },
      entities: { error: err },
      conversationLanguage: 'zh',
    })
    assert.ok(out.some((s) => s.includes(sub)), `expected ${err} follow-up mentioning "${sub}", got ${JSON.stringify(out)}`)
  }
  const nffEn = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { lastErrorUnresolved: true },
    entities: { error: 'non-fast-forward' },
    conversationLanguage: 'en',
  })
  assert.ok(nffEn.some((s) => s.includes('pull/rebase first')))

  // openLoopTarget rejects absolute paths; biome 0 errors + vitest FAIL classifies as test (not lint).
  clearContextCaches()
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'check status' }] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Done.\n- [ ] cat /etc/passwd' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: 1000 },
  ]
  const live = { seq: 5, id: 'w30-path' }
  const reader = createSessionContextReader({
    getSession: () => live,
    getSessionQuery: () => ({
      readSurface: async () => ({ events, capturedThroughSeq: 4, inheritedEventCount: 0 }),
      readSession: async () => ({ events }),
    }),
  })
  reader.noteEvent(live, events[0])
  reader.noteEvent(live, events[3])
  const ctx = await reader.read({ sessionId: 'w30-path', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: 'r1' }, { ...DEFAULT_CONFIG })
  assert.equal(ctx.ok, true)
  assert.equal(ctx.openLoopTarget, '')

  // Client & predictor-service invariants.
  const ps = readText('src/host/predictor-service.js')
  assert.ok(ps.includes("adapter.sessionManageable(sessionId) === false"))
  assert.ok(ps.includes("adapter.sessionManageable(sessionId) !== true"))
  assert.ok(ps.includes('BARE_ACK_HABIT_RE.test(bT)'))
  assert.ok(ps.includes('inflightPrewarm.branchEpoch === request.anchor.branchEpoch'))
  assert.ok(typeof createPredictorService === 'function')

  const ctl = readText('src/client/controller.js')
  assert.ok(ctl.includes('if (event.storageArea && globalThis.localStorage && event.storageArea !== globalThis.localStorage) return\n    } catch { return }'))
  assert.ok(ctl.includes('latestEnv !== null && latestEnv.sessionId === sessionId ? turnKeyOf(latestEnv)'))
  assert.ok(ctl.includes('state.provisional === true &&\n        semanticEmpty(env)'))

  const ov = readText('src/client/overlay.js')
  assert.ok(ov.includes("geometry.direction === 'rtl'"))
  assert.ok(ov.includes('[assist.candidateIndex, assist.matchedPrefix]'))
  assert.ok(ov.includes('const retryableNotice = isRetryableNoticeReason'))

  const st = readText('src/client/settings.js')
  assert.ok(st.includes('if (confirmLedgerReset && configState.budget?.modelPaused !== true) setConfirmLedgerReset(false)'))
  assert.ok(st.includes("'aria-describedby': error !== '' ? `nmp-err-${field}` : undefined"))
  assert.ok(st.includes("role: 'alert' }, error)"))
})
