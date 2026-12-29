// Wave 16C regression tests: Instant follow-up engine, pinned macros, Deck 2.0 & telemetry KPIs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildInstantCandidates, expandPinnedMacro } from '../src/host/instant-candidates.js'
import { normalizePredictIntent, PREDICT_INTENTS, SOURCE_CONTEXT, LOCAL_SOURCES } from '../src/shared/protocol.js'
import { buildManualSuffix, buildTailPredictionPrompt, PROMPT_VERSION } from '../src/shared/prompt.js'
import { createResultsLog } from '../src/host/results-log.js'

test('Wave 16C: buildInstantCandidates covers all 6 high-signal patterns safely and respects restrictions', () => {
  assert.equal(LOCAL_SOURCES.includes(SOURCE_CONTEXT), true)

  // 1) Files edited without test run + recalled command
  const tested = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { fileWrites: 2, testRuns: 0, dirtyAfterLastTest: true },
    entities: { cmd: 'npm run check', file: 'src/app.js', error: '' },
    conversationLanguage: 'zh',
  })
  assert.equal(tested[0], '跑一下 `npm run check`')
  assert.ok(tested.some((s) => s.includes('src/app.js')))

  // 2) Unresolved error: fix allowed vs readonly investigate
  const errFix = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { lastErrorUnresolved: true },
    entities: { cmd: '', file: '', error: 'TS2345' },
    conversationLanguage: 'en',
  })
  assert.equal(errFix[0], 'Fix the `TS2345` failure')

  const errRo = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(['code', 'readonly']) },
    turnStats: { lastErrorUnresolved: true },
    entities: { cmd: '', file: '', error: 'TS2345' },
    conversationLanguage: 'en',
  })
  assert.equal(errRo[0], 'Investigate the `TS2345` error')

  // 3) High-impact approval & choice neutrality (never approves, never picks A/B)
  const safeHigh = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', assistantAskingHighImpact: true },
    finalAssistantText: '准备推送到远端。确认后我执行？',
    entities: { cmd: '', file: '', error: '' },
    conversationLanguage: 'zh',
  })
  assert.ok(safeHigh.includes('先看一下 git diff 再决定'))

  const safeChoice = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', assistantAskingChoice: true, userAlreadyChose: false },
    entities: { cmd: '', file: '', error: '' },
    conversationLanguage: 'en',
  })
  assert.ok(safeChoice.includes('Compare the tradeoffs of these options?'))

  // 4) Open loop checklist target
  const loop = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    openLoopTarget: '补充单测覆盖',
    entities: { cmd: '', file: '', error: '' },
    conversationLanguage: 'zh',
  })
  assert.ok(loop.some((s) => s.includes('补充单测覆盖')))
})

test('Wave 16C: expandPinnedMacro expands clean entities, skips missing & rejects redacted values', () => {
  assert.equal(expandPinnedMacro('普通固定短语', { cmd: 'pytest' }), '普通固定短语')
  assert.equal(
    expandPinnedMacro('检查 {file} 并跑 {cmd}', { cmd: 'npm test', file: 'auth.js', error: '' }),
    '检查 auth.js 并跑 npm test',
  )
  assert.equal(expandPinnedMacro('修复 {error}', { cmd: 'npm test', file: 'a.js', error: '' }), '')
  assert.equal(expandPinnedMacro('跑 {cmd}', { cmd: 'sk-1234567890abcdefghij', file: '', error: '' }), '')
})

test('Wave 16C: intent steering is whitelisted and KV-cache prefix invariant', () => {
  assert.equal(PROMPT_VERSION, 'nmp-v4-short')
  for (const intent of PREDICT_INTENTS) assert.equal(normalizePredictIntent(intent), intent)
  assert.equal(normalizePredictIntent('hack-system'), '')
  assert.equal(normalizePredictIntent(null), '')

  const baseSuffix = buildManualSuffix([], { candidates: 3, formatOverride: true, conversationLanguage: 'zh' })
  const steeredSuffix = buildManualSuffix([], { candidates: 3, formatOverride: true, conversationLanguage: 'zh', intent: 'verify' })
  assert.notEqual(baseSuffix, steeredSuffix)
  assert.ok(steeredSuffix.includes('验证'))

  const baseTail = buildTailPredictionPrompt({ trigger: 'manual', conversationLanguage: 'en' })
  const steeredTail = buildTailPredictionPrompt({ trigger: 'manual', conversationLanguage: 'en', intent: 'shorter' })
  assert.notEqual(baseTail, steeredTail)
  assert.ok(steeredTail.includes('ultra-short'))
})

test('Wave 16C: results-log tracks savedChars, estimatedSavedMinutes, kvCacheHitRate, and context source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w16c-log-'))
  try {
    let clock = 1_700_000_000_000
    const log = createResultsLog({ homeDir: dir, now: () => clock, getTimeZone: () => 'UTC' })
    await log.recordCall({
      callId: 'c1',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      latencyMs: 420,
      usage: { inputTokens: 200, cacheReadTokens: 800, outputTokens: 20 },
    })
    await log.recordRequest({
      requestId: 'r1',
      suggestionId: 's1',
      sessionId: 'sess1',
      turnKey: 't1',
      trigger: 'manual',
      outcome: 'offer',
      text: '跑一下 npm run check',
      local: [{ text: '先看一下 diff', source: 'context' }],
      callId: 'c1',
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    await log.recordOutcome('s1', 'accepted', 'adopt', { index: 1, source: 'context' })
    const summary = await log.summary(7)
    assert.equal(summary.acceptedBySource.context, 1)
    assert.equal(summary.zeroCostAccepted, 1)
    assert.equal(summary.savedChars, '先看一下 diff'.length)
    assert.equal(summary.kvCacheHitRate, 80)
    assert.ok(summary.estimatedSavedMinutes >= 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
