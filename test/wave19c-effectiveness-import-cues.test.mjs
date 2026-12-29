import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { validatePinnedImport } from '../src/shared/config.js'
import { createResultsLog } from '../src/host/results-log.js'
import { computeTelemetryInsights } from '../src/client/settings.js'
import { NMP_LOCALE_ZH } from '../src/client/locales/zh.js'
import { NMP_LOCALE_EN } from '../src/client/locales/en.js'
import { NMP_LOCALE_JA } from '../src/client/locales/ja.js'
import { NMP_LOCALE_KO } from '../src/client/locales/ko.js'
import { NMP_LOCALE_ES } from '../src/client/locales/es.js'
import { NMP_LOCALE_FR } from '../src/client/locales/fr.js'
import { NMP_LOCALE_DE } from '../src/client/locales/de.js'
import { NMP_LOCALE_RU } from '../src/client/locales/ru.js'
import { NMP_LOCALE_PT } from '../src/client/locales/pt.js'

const NEW_KEYS = [
  'settings.sourceStats',
  'settings.intentReversed',
  'settings.insightPreferManual',
  'settings.insightPreferManualAction',
  'settings.pinnedImport',
  'settings.pinnedImportHint',
  'settings.pinnedImportBadJson',
  'settings.pinnedImportResult',
]

test('Wave 19C: lib/client.js stays strictly below 460 KB & all 9 locales include the 8 new keys in parity', () => {
  const bytes = statSync('lib/client.js').size
  assert.ok(bytes < 460_000, `expected lib/client.js < 460000 B, got ${bytes} B`)
  const locales = [NMP_LOCALE_ZH, NMP_LOCALE_EN, NMP_LOCALE_JA, NMP_LOCALE_KO, NMP_LOCALE_ES, NMP_LOCALE_FR, NMP_LOCALE_DE, NMP_LOCALE_RU, NMP_LOCALE_PT]
  const refKeys = Object.keys(NMP_LOCALE_ZH)
  for (const key of NEW_KEYS) {
    assert.ok(key in NMP_LOCALE_ZH, `missing ${key} in zh`)
  }
  for (const loc of locales) {
    assert.deepEqual(Object.keys(loc), refKeys)
  }
})

test('Wave 19C: validatePinnedImport enforces 16384 cap, rejects malformed JSON & non-string arrays, supports newline fallback', () => {
  assert.equal(validatePinnedImport('x'.repeat(16385), []).reason, 'too-long')
  assert.equal(validatePinnedImport('[bad json', []).reason, 'bad-json')
  assert.equal(validatePinnedImport('{"not":"array"}', []).reason, 'bad-json')
  assert.equal(validatePinnedImport('["ok", 123]', []).reason, 'bad-json')

  const jsonRes = validatePinnedImport('["Run npm test", "Show git diff", "Run npm test"]', ['Existing phrase'])
  assert.equal(jsonRes.ok, true)
  assert.deepEqual(jsonRes.added, ['Run npm test', 'Show git diff'])
  assert.equal(jsonRes.skipped, 1)

  const lineRes = validatePinnedImport('Check the logs\nSummarize changes\n/slash', [])
  assert.equal(lineRes.ok, true)
  assert.deepEqual(lineRes.added, ['Check the logs', 'Summarize changes'])
  assert.equal(lineRes.skipped, 1)
})

test('Wave 19C: results-log computes sourceStats, triggerStats & intentReversedCount', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmp-w19c-log-'))
  try {
    const log = createResultsLog({ homeDir: dir })
    await log.recordRequest({ suggestionId: 's_auto_1', sessionId: 'sess-1', turnKey: 'k1', trigger: 'auto', outcome: 'offer', text: '推送到远端' })
    await log.markShown('s_auto_1', { index: 0, source: 'model' })
    await log.noteUserMessage('sess-1', '不要推送到远端')
    await log.recordRequest({ suggestionId: 's_man_1', sessionId: 'sess-2', turnKey: 'k2', trigger: 'manual', outcome: 'offer', fallback: true, local: [{ text: '跑一下测试', source: 'pinned' }] })
    await log.markShown('s_man_1', { index: 0, source: 'pinned' })
    await log.recordOutcome('s_man_1', 'accepted', { source: 'pinned' })
    await log.flush()
    const sum = await log.summary(7)
    assert.ok(sum.sourceStats)
    assert.equal(sum.sourceStats.model.shown, 1)
    assert.equal(sum.sourceStats.pinned.shown, 1)
    assert.equal(sum.sourceStats.pinned.accepted, 1)
    assert.equal(sum.triggerStats.auto.offers, 1)
    assert.equal(sum.triggerStats.manual.accepted, 1)
    assert.equal(sum.intentReversedCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Wave 19C: computeTelemetryInsights surfaces preferManual insight when auto lags manual', () => {
  const insights = computeTelemetryInsights(
    {
      requests: 20,
      triggerStats: {
        auto: { offers: 15, shown: 15, accepted: 1 },
        manual: { offers: 5, shown: 5, accepted: 3 },
      },
    },
    null,
    { manualOnly: false, reasoningEffort: 'off' },
  )
  assert.ok(insights.some((i) => i.id === 'preferManual' && i.patch.manualOnly === true))
})

test('Wave 19C: overlay includes Tab kbd cue, wide partial cue & upgrading opacity styling', () => {
  const src = readFileSync('src/client/overlay.js', 'utf8')
  assert.ok(src.includes("'data-nmp-kbd-cue'"))
  assert.ok(src.includes("'data-nmp-partial-cue'"))
  assert.ok(src.includes('assist.upgrading === true ? 0.72 : 1'))
})
