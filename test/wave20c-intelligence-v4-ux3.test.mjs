import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { buildInstantCandidates } from '../src/host/instant-candidates.js'
import { computeTelemetryInsights } from '../src/client/settings.js'
import { clearContextCaches, createSessionContextReader } from '../src/host/context-builder.js'
import { DEFAULT_CONFIG } from '../src/shared/config.js'

const readText = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('Wave 20C: instant-candidates emits read-only git conflict & clean-diff PR wrap-up cues', () => {
  const conflictEn = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    finalAssistantText: 'Rebase stopped with CONFLICT (content) in src/app.js',
    conversationLanguage: 'en',
  })
  assert.ok(conflictEn.includes('Check git status and resolve conflicts'))

  const conflictRO = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(['readonly']), allowedScopes: new Set() },
    finalAssistantText: '<<<<<<< HEAD\nconst x = 1',
    conversationLanguage: 'zh',
  })
  assert.ok(conflictRO.includes('查看冲突文件'))

  const prClean = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { fileWrites: 1, testRuns: 1, lastErrorUnresolved: false, dirtyAfterLastTest: false, structured: { exitZero: 1 } },
    finalAssistantText: 'All 12/12 tests pass. Ready for a PR.',
    conversationLanguage: 'en',
  })
  assert.ok(prClean.includes('Draft a concise PR summary'))

  const prDirty = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { fileWrites: 1, testRuns: 1, lastErrorUnresolved: true, dirtyAfterLastTest: false, structured: { exitZero: 0, exitNonZero: 1 } },
    finalAssistantText: 'Ready for a PR after fixing error.',
    conversationLanguage: 'en',
  })
  assert.ok(!prDirty.includes('Draft a concise PR summary'))
})

test('Wave 20C: context-builder tail recall picks last match & allows pytest :: node IDs', async () => {
  clearContextCaches()
  const events1 = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run tests' }] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Earlier saw `src/old.js` and TypeError, then FAILED tests/test_auth.py::test_login in `src/new.js`.' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: 1000 },
  ]
  const live1 = { seq: 5, id: 's-20c-recall-1' }
  const reader1 = createSessionContextReader({
    getSession: () => live1,
    getSessionQuery: () => ({
      readSurface: async () => ({ events: events1, capturedThroughSeq: events1.at(-1).seq, inheritedEventCount: 0 }),
      readSession: async () => ({ events: events1 }),
    }),
  })
  reader1.noteEvent(live1, events1[0])
  reader1.noteEvent(live1, events1[3])
  const r1 = await reader1.read({ sessionId: 's-20c-recall-1', turnId: 't1a3', completedEventSeq: 4, branchEpoch: 'v1' }, DEFAULT_CONFIG)
  assert.equal(r1.ok, true)
  assert.equal(r1.contextEntities.error, 'tests/test_auth.py::test_login')
  assert.equal(r1.contextEntities.file, 'src/new.js')

  clearContextCaches()
  const events2 = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Rebase' }] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'First saw ERR_TEST_FAILURE, then CONFLICT (content) in merge.' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: 2000 },
  ]
  const live2 = { seq: 5, id: 's-20c-recall-2' }
  const reader2 = createSessionContextReader({
    getSession: () => live2,
    getSessionQuery: () => ({
      readSurface: async () => ({ events: events2, capturedThroughSeq: events2.at(-1).seq, inheritedEventCount: 0 }),
      readSession: async () => ({ events: events2 }),
    }),
  })
  reader2.noteEvent(live2, events2[0])
  reader2.noteEvent(live2, events2[3])
  const r2 = await reader2.read({ sessionId: 's-20c-recall-2', turnId: 't1a3', completedEventSeq: 4, branchEpoch: 'v1' }, DEFAULT_CONFIG)
  assert.equal(r2.ok, true)
  // Wave 21: conflict markers must NOT overwrite a real recalled error code in contextEntities.error.
  assert.equal(r2.contextEntities.error, 'ERR_TEST_FAILURE')
})

test('Wave 20C: computeTelemetryInsights surfaces undoable intentReversed insight & avoids duplicating preferManual', () => {
  const insights = computeTelemetryInsights(
    { requests: 20, accepted: 12, intentReversedRate: 25 },
    {},
    { manualOnly: false },
  )
  const rev = insights.find((i) => i.id === 'intentReversed')
  assert.ok(rev)
  assert.equal(rev.textKey, 'settings.insightReversed')
  assert.deepEqual(rev.patch, { manualOnly: true })
  assert.equal(rev.params.n, '25')

  const dedup = computeTelemetryInsights(
    {
      requests: 30,
      accepted: 12,
      intentReversedRate: 25,
      triggerStats: { auto: { shown: 20, accepted: 1 }, manual: { shown: 5, accepted: 3 } },
    },
    {},
    { manualOnly: false },
  )
  assert.ok(dedup.some((i) => i.id === 'preferManual'))
  assert.ok(!dedup.some((i) => i.id === 'intentReversed'))

  const manual = computeTelemetryInsights(
    { requests: 20, accepted: 12, intentReversedRate: 25 },
    {},
    { manualOnly: true },
  )
  assert.ok(!manual.some((i) => i.id === 'intentReversed'))
})

test('Wave 20C: overlay, controller, predictor-service & settings source contracts', () => {
  const overlay = readText('src/client/overlay.js')
  assert.match(overlay, /const effectiveDeckIdx = deckRowIndices\.includes\(assist\.candidateIndex\)/u)
  assert.match(overlay, /'data-nmp-deck-filter-count'/u)
  assert.match(overlay, /'data-nmp-upgrading': assist\.upgrading === true \? '' : undefined[\s\S]{0,180}opacity: assist\.upgrading === true \? 0\.72 : 1/u)
  assert.match(overlay, /continuationSuffix\.length >= 18/u)

  const controller = readText('src/client/controller.js')
  assert.match(controller, /const CFG_REV_STORAGE_KEY = 'nmp\.cfg-rev\.v1'/u)
  assert.match(controller, /mergeRecencyJson/u)
  assert.match(controller, /addEventListener\('storage', onStorage\)/u)
  assert.match(controller, /removeEventListener\('storage', onStorage\)/u)

  const service = readText('src/host/predictor-service.js')
  assert.match(service, /const affEntry = recentAcceptedByHash\.get\(hashedKey\)/u)

  const settings = readText('src/client/settings.js')
  assert.match(settings, /src=M:\$\{ratioPart/u)
  assert.match(settings, /t\('settings\.sourceHabit'\)/u)
  assert.match(settings, /t\('settings\.sourcePinned'\)/u)
})

test('Wave 20C: all 9 locales define the 3 new keys consistently', () => {
  const keys = ['settings.insightReversed', 'settings.sourceHabit', 'settings.sourcePinned']
  for (const loc of ['zh', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'ru', 'pt']) {
    const src = readText(`src/client/locales/${loc}.js`)
    for (const k of keys) {
      assert.ok(src.includes(`"${k}":`), `${loc} missing ${k}`)
    }
  }
})
