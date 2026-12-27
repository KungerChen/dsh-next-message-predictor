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

/** Unescape one packed locale line written by scripts/build-client.mjs. */
function nmpUnescapePacked(line) {
  if (!line.includes('\\')) return line
  return line.replace(/\\([nr\\])/g, (_, ch) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : '\\'))
}

/** Lazily hydrate one packed locale dictionary on first access (0-cost for unused languages). */
function nmpDictionaryOf(id) {
  const cached = NMP_UNPACKED_CACHE[id]
  if (cached !== undefined) return cached
  const raw = NMP_RAW_DICTIONARIES[id]
  if (raw && typeof raw.__packed === 'string' && typeof __NMP_I18N_KEYS !== 'undefined') {
    const lines = raw.__packed.split('\n')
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
  if (raw && typeof raw.__packed === 'string' && typeof __NMP_I18N_KEYS !== 'undefined') {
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
  return raw?.[key]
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
