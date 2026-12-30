// Interface languages for dsh-next-message-predictor.
//
// The plugin carries its own dictionaries (src/client/locales/<id>.js) and its
// own translate function, because the language can be chosen in this plugin's
// Settings independently of DSH, and because it ships a language DSH itself
// does not offer. `auto` follows the language DSH is set to.
//
// This file is concatenated into the browser bundle: plain declarations only.

import { LANGUAGE_AUTO, LANGUAGE_IDS } from '../shared/config.js'
import { NMP_LOCALE_DE } from './locales/de.js'
import { NMP_LOCALE_EN } from './locales/en.js'
import { NMP_LOCALE_ES } from './locales/es.js'
import { NMP_LOCALE_FR } from './locales/fr.js'
import { NMP_LOCALE_JA } from './locales/ja.js'
import { NMP_LOCALE_KO } from './locales/ko.js'
import { NMP_LOCALE_PT } from './locales/pt.js'
import { NMP_LOCALE_RU } from './locales/ru.js'
import { NMP_LOCALE_ZH } from './locales/zh.js'

const NMP_RAW_DICTIONARIES = Object.freeze(Object.assign(Object.create(null), {
  zh: NMP_LOCALE_ZH,
  en: NMP_LOCALE_EN,
  ja: NMP_LOCALE_JA,
  ko: NMP_LOCALE_KO,
  es: NMP_LOCALE_ES,
  fr: NMP_LOCALE_FR,
  de: NMP_LOCALE_DE,
  ru: NMP_LOCALE_RU,
  pt: NMP_LOCALE_PT,
}))

const NMP_UNPACKED_CACHE = Object.create(null)
const NMP_PLAIN_CACHE = Object.create(null)

/** Lazy-initialized V5 LZ77 decode tables (122-char NUL-free safe alphabet, 55 SHORT2 + 20 SHORT3 global-rarest ASCII leads). */
function nmpLzTables() {
  if (nmpLzTables._t) return nmpLzTables._t
  const m = new Int16Array(128).fill(-1)
  const p = new Int16Array(128).fill(-1)
  const s2 = new Int8Array(128).fill(-1)
  const s3 = new Int8Array(128).fill(-1)
  const c2 = [2,4,5,6,7,8,9,11,12,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,33,34,38,42,45,47,49,60,62,66,70,73,75,76,78,79,82,85,87,88,89,90,91,93,94,95,126,127]
  const c3 = [35,37,39,43,48,50,51,52,53,54,55,56,57,61,63,64,71,74,81,124]
  for (let i = 0; i < c2.length; i += 1) s2[c2[i]] = i
  for (let i = 0; i < c3.length; i += 1) s3[c3[i]] = i
  let idx = 0
  let pidx = 0
  for (let c = 1; c <= 127; c += 1) {
    if (c === 10 || c === 13 || c === 36 || c === 92 || c === 96) continue
    m[c] = idx++
    if (c >= 32 && c < 127 && s2[c] < 0 && s3[c] < 0) p[c] = pidx++
  }
  return (nmpLzTables._t = [m, p, s2, s3])
}

/** Synchronously decompress a V5 NUL-free UTF-8-aware LZ77-packed locale string (optional parent seed for cross-locale back-references). */
function nmpUnpackLzAll(s, l1, seed = '') {
  const [M, P, S2, S3] = nmpLzTables()
  let out = seed
  const n = s.length
  let i = 0
  while (i < n) {
    const c = s.charCodeAt(i)
    if (c === 1) {
      const next = s.charCodeAt(i + 1)
      if (next < 128 && (next === 1 || next === 3 || S2[next] >= 0 || S3[next] >= 0)) {
        out += s[i + 1]
        i += 2
      } else {
        const code = (P[next] * 122 + M[s.charCodeAt(i + 2)]) * 122 + M[s.charCodeAt(i + 3)]
        const dist = ((code / 17) | 0) + 1
        const len = (code % 17) + 2
        const start = out.length - dist
        for (let k = 0; k < len; k += 1) out += out[start + k]
        i += 4
      }
    } else if (c === 3) {
      const code = (M[s.charCodeAt(i + 1)] * 122 + M[s.charCodeAt(i + 2)]) * 122 + M[s.charCodeAt(i + 3)]
      const dist = ((code / 72) | 0) + 1
      const len = (code % 72) + 19
      const start = out.length - dist
      for (let k = 0; k < len; k += 1) out += out[start + k]
      i += 4
    } else if (c < 128 && S3[c] >= 0) {
      const code = (S3[c] * 122 + M[s.charCodeAt(i + 1)]) * 122 + M[s.charCodeAt(i + 2)]
      const dist = ((code / 17) | 0) + 1
      const len = (code % 17) + 2
      const start = out.length - dist
      for (let k = 0; k < len; k += 1) out += out[start + k]
      i += 3
    } else if (c < 128 && S2[c] >= 0) {
      const code = S2[c] * 122 + M[s.charCodeAt(i + 1)]
      const dist = ((code / 4) | 0) + 1
      const len = (code % 4) + (l1 ? 1 : 2)
      const start = out.length - dist
      for (let k = 0; k < len; k += 1) out += out[start + k]
      i += 2
    } else {
      out += s[i]
      i += 1
    }
  }
  return seed ? out.slice(seed.length) : out
}

/** Unescape one packed locale line written by scripts/build-client.mjs. */
function nmpUnescapePacked(line) {
  if (!line.includes('\\')) return line
  return line.replace(/\\([nr\\])/g, (_, ch) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : '\\'))
}

const NMP_PARENT_LOCALES = { en: 1, zh: 1, es: 1 }

/** Lazily decompress one packed locale's raw plain text, recursively resolving optional parent seed `__p` with cycle guard. */
function nmpPlainOf(id, seen) {
  const cached = NMP_PLAIN_CACHE[id]
  if (cached !== undefined) return cached
  if (seen && seen[id]) return ''
  const raw = NMP_RAW_DICTIONARIES[id]
  if (raw && typeof raw.__packed === 'string') {
    let seed = ''
    if (raw.__p) {
      const nextSeen = Object.create(null)
      if (seen) Object.assign(nextSeen, seen)
      nextSeen[id] = 1
      seed = nmpPlainOf(raw.__p, nextSeen)
    }
    const plain = raw.__lz ? nmpUnpackLzAll(raw.__packed, raw.__l1 === 1, seed) : raw.__packed
    if (Object.hasOwn(NMP_PARENT_LOCALES, id)) NMP_PLAIN_CACHE[id] = plain
    return plain
  }
  return undefined
}

/** Lazily hydrate one packed locale dictionary on first access (0-cost for unused languages). */
function nmpDictionaryOf(id) {
  const cached = NMP_UNPACKED_CACHE[id]
  if (cached !== undefined) return cached
  const raw = NMP_RAW_DICTIONARIES[id]
  const plain = nmpPlainOf(id)
  if (typeof plain === 'string' && typeof __NMP_I18N_KEYS !== 'undefined') {
    const lines = plain.split('\n')
    const out = Object.create(null)
    for (let i = 0; i < __NMP_I18N_KEYS.length; i += 1) {
      out[__NMP_I18N_KEYS[i]] = nmpUnescapePacked(lines[i] ?? '')
    }
    NMP_UNPACKED_CACHE[id] = Object.freeze(out)
    return NMP_UNPACKED_CACHE[id]
  }
  NMP_UNPACKED_CACHE[id] = raw
  return raw
}

/** Extract a single key without hydrating the entire locale dictionary (used at startup for DSH host registration). */
function nmpPeekLocaleKey(id, key) {
  const cached = NMP_UNPACKED_CACHE[id]
  if (cached !== undefined) return cached[key]
  const raw = NMP_RAW_DICTIONARIES[id]
  if (key === 'settings.nav' && typeof raw?.__nav === 'string') return raw.__nav
  if (raw && typeof raw.__packed === 'string' && !raw.__lz && typeof __NMP_I18N_KEYS !== 'undefined') {
    const idx = __NMP_I18N_KEYS.indexOf(key)
    if (idx < 0) return undefined
    const packed = raw.__packed
    let pos = 0
    for (let line = 0; line < idx; line += 1) {
      const nl = packed.indexOf('\n', pos)
      if (nl < 0) return undefined
      pos = nl + 1
    }
    const end = packed.indexOf('\n', pos)
    return nmpUnescapePacked(end < 0 ? packed.slice(pos) : packed.slice(pos, end))
  }
  return nmpDictionaryOf(id)?.[key]
}

/** Language id -> dictionary. The ids are LANGUAGE_IDS (src/shared/config.js). */
export const NMP_DICTIONARIES = Object.freeze({
  get zh() { return nmpDictionaryOf('zh') },
  get en() { return nmpDictionaryOf('en') },
  get ja() { return nmpDictionaryOf('ja') },
  get ko() { return nmpDictionaryOf('ko') },
  get es() { return nmpDictionaryOf('es') },
  get fr() { return nmpDictionaryOf('fr') },
  get de() { return nmpDictionaryOf('de') },
  get ru() { return nmpDictionaryOf('ru') },
  get pt() { return nmpDictionaryOf('pt') },
})

/** Each language under its own name, as the language list shows it. */
export const NMP_LANGUAGE_NAMES = Object.freeze({
  zh: '简体中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  ru: 'Русский',
  pt: 'Português',
})

/** Used when nothing else can be resolved, and for a key a dictionary lacks. */
export const NMP_FALLBACK_LANGUAGE = 'en'

/** The languages DSH itself offers; only these are registered with its locale service. */
export const NMP_HOST_LANGUAGES = Object.freeze(['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])

/**
 * Key added to the dictionaries registered with DSH: its translation is the
 * language id, so asking DSH for it tells which language DSH is showing.
 */
export const NMP_LANGUAGE_PROBE_KEY = 'meta.language'

/** Whether a value is one of the shipped language ids. */
export function nmpIsLanguage(value) {
  return typeof value === 'string' && LANGUAGE_IDS.includes(value)
}

/** A language tag (`pt-BR`, `zh_CN`, `EN`) -> a shipped language id, or ''. */
export function nmpMatchLanguage(tag) {
  if (typeof tag !== 'string') return ''
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0]
  return nmpIsLanguage(primary) ? primary : ''
}

/**
 * The language to show.
 * @param {string} setting - the `language` option: `auto` or a language id.
 * @param {Array<string | null | undefined>} [hints] - language tags to follow
 *   in `auto` mode, most trusted first (DSH's language, `<html lang>`, the
 *   browser's language).
 */
export function nmpResolveLanguage(setting, hints) {
  if (setting !== LANGUAGE_AUTO && nmpIsLanguage(setting)) return setting
  for (const hint of Array.isArray(hints) ? hints : []) {
    const match = nmpMatchLanguage(hint)
    if (match !== '') return match
  }
  return NMP_FALLBACK_LANGUAGE
}

/** One text in one language; falls back to English, then to the key itself. */
export function nmpTranslate(language, key) {
  const dictionary = nmpDictionaryOf(nmpIsLanguage(language) ? language : NMP_FALLBACK_LANGUAGE)
  const text = dictionary[key]
  if (typeof text === 'string') return text
  const fallback = nmpDictionaryOf(NMP_FALLBACK_LANGUAGE)[key]
  return typeof fallback === 'string' ? fallback : key
}

/**
 * The translate function the components use. `t(key)` reads the language at
 * call time, so a re-render after a language change shows the new language;
 * `t.language()` names it.
 * @param {() => string} getLanguage
 */
export function nmpCreateTranslator(getLanguage) {
  const current = () => {
    try {
      const language = getLanguage()
      if (nmpIsLanguage(language)) return language
    } catch {
      /* fall through to the fallback language */
    }
    return NMP_FALLBACK_LANGUAGE
  }
  const t = (key) => nmpTranslate(current(), key)
  t.language = current
  return t
}

/** The minimal dictionaries handed to DSH's locale service (nav label + probe key only, zero full-locale hydration at startup). */
export function nmpHostDictionaries() {
  const out = {}
  for (const id of NMP_HOST_LANGUAGES) {
    out[id] = {
      'settings.nav': nmpPeekLocaleKey(id, 'settings.nav') ?? '',
      [NMP_LANGUAGE_PROBE_KEY]: id,
    }
  }
  return out
}

/** A detail appended to a sentence: full-width brackets in Chinese and Japanese. */
export function nmpBracket(language, text) {
  if (typeof text !== 'string' || text === '') return ''
  return language === 'zh' || language === 'ja' ? `（${text}）` : ` (${text})`
}

/** Last language option the Host reported, so a page load starts in it. */
const NMP_LANGUAGE_MEMO_KEY = 'dsh-next-message-predictor.language'
export function nmpReadLanguageMemo() {
  try {
    const value = globalThis.localStorage?.getItem(NMP_LANGUAGE_MEMO_KEY)
    return value === LANGUAGE_AUTO || nmpIsLanguage(value) ? value : LANGUAGE_AUTO
  } catch {
    return LANGUAGE_AUTO
  }
}
export function nmpWriteLanguageMemo(setting) {
  try {
    if (setting === LANGUAGE_AUTO || !nmpIsLanguage(setting)) globalThis.localStorage?.removeItem(NMP_LANGUAGE_MEMO_KEY)
    else globalThis.localStorage?.setItem(NMP_LANGUAGE_MEMO_KEY, setting)
  } catch {
    /* storage unavailable: the page starts in the language DSH is set to */
  }
}
