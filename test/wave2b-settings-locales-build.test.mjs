// Regression tests for Wave 2B: 9-locale parity & reason coverage, Settings UI fixes,
// and cross-platform CRLF/LF buildId determinism.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NMP_LOCALE_ZH } from '../src/client/locales/zh.js'
import { NMP_LOCALE_EN } from '../src/client/locales/en.js'
import { NMP_LOCALE_JA } from '../src/client/locales/ja.js'
import { NMP_LOCALE_KO } from '../src/client/locales/ko.js'
import { NMP_LOCALE_ES } from '../src/client/locales/es.js'
import { NMP_LOCALE_FR } from '../src/client/locales/fr.js'
import { NMP_LOCALE_DE } from '../src/client/locales/de.js'
import { NMP_LOCALE_RU } from '../src/client/locales/ru.js'
import { NMP_LOCALE_PT } from '../src/client/locales/pt.js'
import { nmpLookupCode } from '../src/client/labels.js'
import { computeBuildId } from '../src/host/build-integrity.js'

const ALL_LOCALES = {
  zh: NMP_LOCALE_ZH,
  en: NMP_LOCALE_EN,
  ja: NMP_LOCALE_JA,
  ko: NMP_LOCALE_KO,
  es: NMP_LOCALE_ES,
  fr: NMP_LOCALE_FR,
  de: NMP_LOCALE_DE,
  ru: NMP_LOCALE_RU,
  pt: NMP_LOCALE_PT,
}

test('Wave 2B: all 9 locales have exact key parity, all new reason codes, and zero dead countSendCalls key', () => {
  const baseKeys = Object.keys(NMP_LOCALE_ZH).sort()
  assert.equal(baseKeys.includes('settings.countSendCalls'), false, 'orphaned key must be removed')
  const requiredReasons = [
    'config-write-failed',
    'invalid-config',
    'disposed',
    'bad-request',
    'request-too-large',
    'unknown-operation',
    'status-unavailable',
    'tool-call-in-prediction',
    'route-missing',
    'invalid-json:HTTP 502',
    'route-unavailable',
    'no-route',
    'no-current-offer',
    'no-context-reader',
    'cache-miss',
  ]
  for (const [lang, dict] of Object.entries(ALL_LOCALES)) {
    const keys = Object.keys(dict).sort()
    assert.deepEqual(keys, baseKeys, `${lang} locale keys must match zh`)
    const t = (key) => dict[key] ?? key
    for (const reason of requiredReasons) {
      const text = nmpLookupCode(t, 'reason', reason)
      assert.ok(text.length > 0 && text !== reason, `${lang} must translate reason "${reason}" (got "${text}")`)
    }
    assert.ok(dict['settings.routeFallbackSession']?.length > 0, `${lang} routeFallbackSession`)
    assert.ok(dict['settings.tokensReasoning']?.length > 0, `${lang} tokensReasoning`)
    assert.ok(dict['settings.tokensCacheRead']?.length > 0, `${lang} tokensCacheRead`)
    assert.ok(dict['settings.mainPrefixSavedInactive']?.length > 0, `${lang} mainPrefixSavedInactive`)
  }
})

test('Wave 2B: computeBuildId normalizes CRLF and LF identically across Windows and Linux', async (t) => {
  const dirLf = await mkdtemp(join(tmpdir(), 'nmp-buildid-lf-'))
  const dirCrlf = await mkdtemp(join(tmpdir(), 'nmp-buildid-crlf-'))
  t.after(() => Promise.all([rm(dirLf, { recursive: true, force: true }), rm(dirCrlf, { recursive: true, force: true })]))

  const files = {
    'package.json': '{"name":"x","version":"1.0.0"}\n',
    'cordis.patch.yml': 'plugins:\n  - x\n',
    'lib/index.js': 'export const a = 1\n',
    'icon.svg': '<svg></svg>\n',
    'scripts/build-client.mjs': 'console.log(1)\n',
    'src/client/a.js': 'const x = 1\nconst y = 2\n',
    'src/host/b.js': 'export const b = 2\n',
    'src/shared/c.js': 'export const c = 3\n',
    'locale/en.yml': 'hello: world\n',
  }
  for (const [rel, content] of Object.entries(files)) {
    for (const [root, body] of [[dirLf, content], [dirCrlf, content.replace(/\n/g, '\r\n')]]) {
      const full = join(root, ...rel.split('/'))
      await mkdir(join(full, '..'), { recursive: true })
      await writeFile(full, body, 'utf8')
    }
  }
  assert.equal(computeBuildId(dirLf), computeBuildId(dirCrlf), 'CRLF and LF checkouts must produce identical buildId')
})
