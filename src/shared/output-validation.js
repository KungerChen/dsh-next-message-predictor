// Shared output acceptance for a model-produced or fixed suggestion.
//
// Both the P1 fixed provider and the future P2 model provider must pass their
// candidate through this module before the Host can return an offer. The rules
// follow the design's acceptance list: a complete single-line user-visible
// message or an abstain, never a repaired or truncated fragment.
// This file is concatenated into the browser bundle: plain declarations only.

const GRAPHEME_SEGMENTER =
  typeof Intl === 'object' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
    : null

// Exclude NFD Japanese combining voiced/semi-voiced marks (\u3099, \u309A, \uFF9E, \uFF9F).
const SIMPLE_GRAPHEME_RE = /^[\u0020-\u007E\u3000-\u3098\u309B-\u30FF\u3400-\u9FFF\uAC00-\uD7A3\uFF00-\uFF9D\uFFA0-\uFFEF]*$/u

/** Count user-visible grapheme clusters (never split emoji or CJK extensions). */
export function countGraphemes(text) {
  if (typeof text !== 'string' || text === '') return 0
  if (SIMPLE_GRAPHEME_RE.test(text)) return text.length
  if (GRAPHEME_SEGMENTER !== null) {
    let count = 0
    for (const _ of GRAPHEME_SEGMENTER.segment(text)) count += 1
    return count
  }
  return Array.from(text).length
}

const CONTROL_RE = /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u2800\u3164\uFE00-\uFE0E\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u
const STRAY_VS16_RE = /(?:(?<!\p{Emoji_Presentation}|\p{Extended_Pictographic}|[\u2600-\u27BF#*0-9])\uFE0F|(?<=[#*0-9])\uFE0F(?!\u20E3)|(?<![#*0-9]\uFE0F?)\u20E3)/u
const STRAY_ZWJ_RE = /(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})/u
const ZALGO_RE = /\p{M}{4,}/u
const MARKDOWN_UNSAFE_RE = /!\[[^\]]*\]\s*[\(\[]|\]\s*\(\s*<?(?:(?:javascript|data|vbscript|file):|java&#|&#x?[0-9a-f]+;?(?:avascript)?|javascript&#)|<(?:javascript|data|vbscript|file):/iu
const UNSAFE_SCHEME_PREFIX_RE = /^(?:javascript|data|vbscript|file):/iu
const ZERO_WIDTH_BLANK_RE = /[\u200B\u200C\u200D\u2060\u2800\u3164\uFE00-\uFE0F\s]+/gu
const PROTOCOL_MARKER_RE = /[<＜][|｜][^|｜]*[|｜][>＞]|<<\/?SYS>>|\[\/?INST\]|<!\[CDATA\[|<!--|<\?|[<＜]\s*\/?\s*(?:next_user_message_prediction|system|assistant|user|developer|tool_call|tool_result|function_calls|invoke|thinking|reasoning|instructions|prompt|rules|math|mtext)\b(?:[^>＞]*[>＞]|(?=\s|$))/iu
// Match actual HTML/XML markup tags (including HTML5 `<svg/onload=...>` slash attribute separators,
// unclosed high-risk tags, fullwidth `<`/`>` tags, and custom elements with `on*=` handlers)
// without rejecting TypeScript generics (`Promise<string>`), boolean comparisons (`len() <i && j > 0`),
// or CLI placeholders (`--input <input>`).
const HTML_TAG_NAMES = 'a|abbr|address|article|aside|audio|b|base|bdi|bdo|blockquote|body|br|button|canvas|caption|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|meta|meter|nav|noscript|object|ol|optgroup|option|output|p|param|picture|pre|progress|q|rp|rt|ruby|s|samp|script|section|select|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|u|ul|var|video|wbr|foreignObject|marquee|animate|set|keygen|isindex'
const CLI_PLACEHOLDER_TAGS = 'input|output|var|title|label|data|cite|code|time|link|meta|source|track|param|base'
const HIGH_RISK_UNCLOSED_RE = /(?<![A-Za-z0-9_])[<＜]\s*\/?\s*(?:script|svg|img|iframe|object|embed|style|form|body|details|next_user_message_prediction|system|assistant|user|developer|tool_call|tool_result)\b(?=\s|$|[>＞/])/iu
const CUSTOM_EVENT_TAG_RE = /(?<![A-Za-z0-9_])[<＜][a-z][\w-]*[\s/]+[^>＞]*\bon[a-z]+\s*=/iu
const HTML_TAG_RE = new RegExp(
  `(?<![A-Za-z0-9_])(?:[<＜]\\/(?:${HTML_TAG_NAMES})\\s*[>＞]|[<＜](?:${HTML_TAG_NAMES})(?:[\\s/]+[A-Za-z_:][\\w:.-]*(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<＞>\`&|]+))?)+\\s*(?:\\/?>|／?＞|$)|(?<!(?:--[A-Za-z0-9_-]{1,32}\\s))[<＜](?:${CLI_PLACEHOLDER_TAGS})\\s*\\/?[>＞]|[<＜](?!(?:${CLI_PLACEHOLDER_TAGS})\\s*\\/?[>＞])(?:${HTML_TAG_NAMES})\\s*\\/?[>＞])`,
  'iu',
)

function decodeEntitiesAndPercent(raw) {
  let s = raw
    .replace(/&#x([0-9a-f]{1,6});?/giu, (_m, hex) => {
      const cp = parseInt(hex, 16)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d{1,7});?/gu, (_m, dec) => {
      const cp = parseInt(dec, 10)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
  if (s.includes('%')) {
    s = s.replace(/%([0-9a-f]{2})/giu, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
  }
  return s
}

function hasUnsafeMarkdownLink(text) {
  if (MARKDOWN_UNSAFE_RE.test(text)) return true
  if (!text.includes(']') || !text.includes('(')) return false
  let i = 0
  while (i < text.length) {
    const close = text.indexOf(']', i)
    if (close === -1) break
    let j = close + 1
    while (j < text.length && /\s/u.test(text[j])) j += 1
    if (text[j] === '(') {
      let k = j + 1
      while (k < text.length && /\s/u.test(text[k])) k += 1
      if (text[k] === '<') k += 1
      let end = text.indexOf(')', k)
      if (end === -1) end = text.length
      const destRaw = text.slice(k, Math.min(end, k + 128))
      const decoded = decodeEntitiesAndPercent(destRaw)
        .replace(/[\s\u00A0\\]+/gu, '')
        .replace(/：/gu, ':')
      if (UNSAFE_SCHEME_PREFIX_RE.test(decoded)) return true
    }
    i = close + 1
  }
  return false
}

/** Reject lone UTF-16 surrogates while preserving valid surrogate pairs (e.g. emoji 🚀). */
function hasLoneSurrogate(text) {
  if (typeof text.isWellFormed === 'function') return !text.isWellFormed()
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xDC00 || next > 0xDFFF) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true
    }
  }
  return false
}

/* @nmp-host-only-start */
/** Unwrap ONLY a clean full-response markdown JSON fence (and optional UTF-8 BOM). */
function unwrapJsonEnvelope(raw) {
  const cleaned = raw.replace(/^\uFEFF/u, '').trim()
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(cleaned)
  return fenced !== null ? fenced[1].trim() : cleaned
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** O(N) top-level JSON object duplicate-key detector (normalizes `\uXXXX` escapes via JSON.parse). */
function hasDuplicateTopLevelJsonKeys(text) {
  let i = 0
  const len = text.length
  while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i += 1
  if (i >= len || text[i] !== '{') return false
  i += 1
  const seen = new Set()
  let depth = 1
  let expectKey = true
  while (i < len && depth > 0) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i += 1; continue }
    if (ch === '"') {
      const start = i
      i += 1
      while (i < len) {
        const c = text[i]
        if (c === '\\') { i += 2; continue }
        if (c === '"') { i += 1; break }
        i += 1
      }
      if (depth === 1 && expectKey) {
        let key
        try {
          key = JSON.parse(text.slice(start, i))
        } catch {
          return false
        }
        if (seen.has(key)) return true
        seen.add(key)
        expectKey = false
      }
      continue
    }
    if (ch === '{' || ch === '[') { depth += 1; i += 1; continue }
    if (ch === '}' || ch === ']') { depth -= 1; i += 1; continue }
    if (depth === 1 && ch === ',') { expectKey = true; i += 1; continue }
    i += 1
  }
  return false
}

/**
 * 严格解析模型输出（方案 §七 结果验收 1-5）：
 * - 只有完整正常结束的响应才进入解析（调用方保证 finish.kind === 'stop'）；
 * - 根对象只允许 `suggestion`，类型为 string 或 null；
 * - JSON 解析失败、字段多余、类型错误、多行、控制字符、HTML/协议标记、
 *   超过 grapheme 上限全部弃权；不做“取第一行/剥引号/截断”式修复。
 * @returns {{ok:true, suggestion: string | null} | {ok:false, reason: string}}
 */
export function parsePredictionJson(raw, options) {
  const maxGraphemes =
    options !== undefined && typeof options.maxGraphemes === 'number' ? options.maxGraphemes : 160
  if (typeof raw !== 'string') return { ok: false, reason: 'response-not-string' }
  const text = options?.allowFence === true ? unwrapJsonEnvelope(raw) : raw.replace(/^\uFEFF/u, '').trim()
  if (text === '') return { ok: false, reason: 'empty-response' }
  if (text.length > 8192) return { ok: false, reason: 'response-too-large' }
  if (hasDuplicateTopLevelJsonKeys(text)) return { ok: false, reason: 'duplicate-keys' }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'root-not-object' }
  const keys = Object.keys(parsed)
  if (keys.length !== 1 || keys[0] !== 'suggestion') return { ok: false, reason: 'unexpected-fields' }
  if (parsed.suggestion === null) return { ok: true, suggestion: null }
  if (typeof parsed.suggestion !== 'string') return { ok: false, reason: 'suggestion-not-string' }
  const validated = validateSuggestionText(parsed.suggestion, { maxGraphemes })
  if (!validated.ok) return { ok: false, reason: validated.reason }
  return { ok: true, suggestion: validated.text }
}

/**
 * 多条候选的严格解析。接受两种根对象：
 *   {"suggestions":["…","…"]}（数组，只含字符串）或 {"suggestion": string | null}。
 * 每一条都按单条的规则校验；不合格的那一条被丢弃（不修复、不截断），重复的去掉。
 * 全部不合格视为解析失败；空数组或 null 视为弃权。
 * @returns {{ok:true, suggestions: string[]} | {ok:false, reason: string}}
 */
export function parseCandidatesJson(raw, options) {
  const maxGraphemes =
    options !== undefined && typeof options.maxGraphemes === 'number' ? options.maxGraphemes : 160
  const maxCandidates =
    options !== undefined && Number.isInteger(options.maxCandidates) ? Math.max(1, options.maxCandidates) : 3
  if (typeof raw !== 'string') return { ok: false, reason: 'response-not-string' }
  const text = unwrapJsonEnvelope(raw)
  if (text === '') return { ok: false, reason: 'empty-response' }
  if (text.length > 8192) return { ok: false, reason: 'response-too-large' }
  if (hasDuplicateTopLevelJsonKeys(text)) return { ok: false, reason: 'duplicate-keys' }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'root-not-object' }
  const keys = Object.keys(parsed)
  if (keys.length !== 1 || (keys[0] !== 'suggestion' && keys[0] !== 'suggestions')) return { ok: false, reason: 'unexpected-fields' }
  if (keys[0] === 'suggestion') {
    const single = parsePredictionJson(text, { maxGraphemes })
    if (!single.ok) return single
    return { ok: true, suggestions: single.suggestion === null ? [] : [single.suggestion] }
  }
  const list = parsed.suggestions
  if (list === null) return { ok: true, suggestions: [] }
  if (!Array.isArray(list)) return { ok: false, reason: 'suggestions-not-array' }
  if (list.length > 10) return { ok: false, reason: 'too-many-suggestions' }
  if (list.some((entry) => entry !== null && typeof entry !== 'string')) return { ok: false, reason: 'suggestion-not-string' }
  const strings = list.filter((entry) => typeof entry === 'string')
  if (strings.length === 0) return { ok: true, suggestions: [] }
  const accepted = []
  const seenKeys = new Set()
  let firstReason = ''
  for (const entry of strings) {
    const validated = validateSuggestionText(entry, { maxGraphemes })
    if (!validated.ok) {
      if (firstReason === '') firstReason = validated.reason
      continue
    }
    const key = normalizePhraseKey(validated.text) || validated.text
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      accepted.push(validated.text)
    }
    if (accepted.length >= maxCandidates) break
  }
  if (accepted.length === 0) return { ok: false, reason: firstReason || 'empty' }
  return { ok: true, suggestions: accepted }
}
/* @nmp-host-only-end */

/**
 * Comparison key for the user's own phrases (session habit phrases and pinned
 * phrases): surrounding whitespace, runs of spaces, trailing statement punctuation
 * and letter case do not make two phrases different. Question marks (? / ？) are
 * preserved so a question ("提交并推送？") is never merged with an imperative command
 * ("提交并推送") (V4.0 N19, R45).
 */
export function normalizePhraseKey(text) {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim().replace(/[ \t　]+/gu, ' ')
  const isQuestion = /[？?][。．.！!～~，,、；;：:\s]*$/u.test(trimmed)
  const core = trimmed.replace(/[。．.！!？?～~，,、；;：:\s]+$/u, '').toLowerCase()
  return isQuestion && core !== '' ? `${core}?` : core
}

const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null

/** UTF-8 size of a string in bytes (Node and browsers alike). */
export function utf8ByteLength(text) {
  if (typeof text !== 'string' || text === '') return 0
  if (TEXT_ENCODER !== null) return TEXT_ENCODER.encode(text).length
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

export function validateSuggestionText(raw, options) {
  const maxGraphemes =
    options !== undefined && typeof options.maxGraphemes === 'number' ? options.maxGraphemes : 160
  if (typeof raw !== 'string') return { ok: false, reason: 'non-string' }
  const text = raw.trim()
  if (text === '' || text.replace(ZERO_WIDTH_BLANK_RE, '') === '') return { ok: false, reason: 'empty' }
  // U+2028 / U+2029 / U+0085 也是换行：只查 \r\n 会放过“看起来一行、实际多行”的输出。
  if (/[\r\n\u0085\u2028\u2029]/u.test(text)) return { ok: false, reason: 'multiline' }
  if (CONTROL_RE.test(text) || STRAY_VS16_RE.test(text) || STRAY_ZWJ_RE.test(text) || ZALGO_RE.test(text) || hasLoneSurrogate(text)) return { ok: false, reason: 'control-character' }
  if (PROTOCOL_MARKER_RE.test(text)) return { ok: false, reason: 'protocol-marker' }
  if (((text.includes('<') || text.includes('＜')) && (HTML_TAG_RE.test(text) || HIGH_RISK_UNCLOSED_RE.test(text) || CUSTOM_EVENT_TAG_RE.test(text))) || (((text.includes(']') && text.includes('(')) || text.includes('![') || text.includes('<')) && hasUnsafeMarkdownLink(text))) return { ok: false, reason: 'html-tag' }
  // A long payload is rejected, never truncated: truncation can cut a negation,
  // an object, or a qualifier out of the candidate.
  if (countGraphemes(text) > maxGraphemes) return { ok: false, reason: 'too-long' }
  if (text.length > 1024 && utf8ByteLength(text) > 4096) {
    return { ok: false, reason: 'too-many-bytes' }
  }
  return { ok: true, text }
}
