// Host 侧权威上下文读取与构建。
//
// 数据来源（只读，绝不写入会话）：
// - 首选 `ctx.sessionQuery.readSurface(sessionId)`：折叠后的当前模型面，可读冷会话，
//   返回 { events, capturedThroughSeq, inheritedEventCount }；
// - 回合结束事实来自 session/event，冷会话或重载前的回合用 readSession 复核。
//
// 过滤规则（方案 §七 / P0 契约 §1.3）：
// - 人类输入：`role:'user'` 且 `source.kind === 'user'`（同时覆盖本地与 user-rpc）；
// - 助手最终文本：`role:'assistant'` 且 `source.kind === 'model'`，只取 `type:'text'` 块；
// - 排除 runtime-context / tool / reasoning / skill-catalog / system / developer 等。
//
// 上限：条数、码点、估算 token；敏感信息先脱敏。所有截断显式标记。

import { estimateEnvelopeTokens, estimateTokens, buildPredictionInput } from '../shared/prompt.js'
import { normalizePhraseKey, validateSuggestionText } from '../shared/output-validation.js'

/**
 * 发送前遮蔽（保守；基于规则，不保证识别所有敏感信息，见 docs/PRIVACY.md）。
 *
 * 分四层，按顺序执行：
 * 1. 格式固定的秘密：PEM 私钥块、JWT、各平台令牌前缀、Bearer；
 * 2. “名字 = 值”形式的赋值：名字里含 password / secret / token / 密码 等的标识符
 *    （`aws_secret_access_key`、`DB_PASSWORD`、`我的密码`），分隔符认半角与全角
 *    的冒号、等号，以及“是 / 为”；
 * 3. 个人信息：邮箱（含 `[at]` 写法）、身份证号、手机号、主目录路径里的用户名；
 * 4. 看起来像密钥的高熵长串。
 *
 * 每条规则是 [正则, 替换]；替换可以是字符串，也可以是函数（收到与
 * String.prototype.replace 相同的参数，返回 null 表示“这一处不算，保持原样”）。
 */

/** 名字里出现这些词的标识符，被当作“存放秘密的名字”。 */
const SECRET_NAME =
  '(?:api[_-]?key|apikey|secret|private[_-]?key|access[_-]?key|password|passwd|passphrase|pwd|credential|(?:access|auth|refresh|session|id|bearer)[_-]?token|密码|口令|密钥|秘钥|令牌)'
/** 赋值的值：到空白、引号、分隔标点或汉字为止，至少 4 个字符。 */
const SECRET_VALUE = '[^\\s"\'“”‘’`,;，；。、）)\\u3400-\\u9fff]{4,}'
const ASSIGNMENT_RE = new RegExp(
  `(?<![A-Za-z0-9])([A-Za-z0-9_.-]*${SECRET_NAME}[A-Za-z0-9_-]*)[ \\t]*(?:[:=：＝]|是|为)[ \\t]*["'“”‘’\`]?(${SECRET_VALUE})`,
  'giu',
)
/** 赋值右边这些写法不是秘密本身：字面量、占位符、对环境变量的引用。 */
const NOT_A_SECRET_VALUE =
  /^(?:true|false|null|none|nil|undefined|required|optional|string|text|hidden|empty|yes|no|\*+|x{3,}|<[^>]*>?|\[[^\]]*\]?|\$\{?[A-Za-z_][\w.]*\}?|%[A-Za-z_]\w*%|process\.env\.\w+|os\.environ.*|env\..*)$/iu

/**
 * Bearer 后面这些词只是说明文字（“Bearer authentication”），不是令牌本身。
 * 纯字母令牌仍然要遮；这里只排除完整的英文说明词。
 */
const BEARER_PROSE = new Set([
  'authentication', 'authorization', 'token', 'tokens', 'header', 'headers', 'scheme',
  'credential', 'credentials', 'auth', 'access', 'prefix', 'format', 'required', 'invalid', 'expired', 'refresh',
])

const REDACTION_RULES = [
  // PEM 私钥块（RSA / EC / OPENSSH / PKCS#8 …）。没有 END 行时遮到文本末尾。
  [/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]* )?PRIVATE KEY-----|$)/gu, '[REDACTED_PRIVATE_KEY]'],
  // PGP ASCII armor 私钥块（-----BEGIN PGP PRIVATE KEY BLOCK-----）。同样支持缺失 END。
  [/-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/gu, '[REDACTED_PRIVATE_KEY]'],
  // PuTTY 私钥文件（PuTTY-User-Key-File-2/3）：整块到 Private-MAC，缺失时遮到文本末尾。
  [/PuTTY-User-Key-File-\d+:[\s\S]*?(?:Private-MAC:[^\r\n]*|$)/gu, '[REDACTED_PRIVATE_KEY]'],
  // 完整 JWT（三段 base64url）；必须排在高熵规则之前，否则只会替换中间一段。
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, '[REDACTED_TOKEN]'],
  // 各平台的令牌前缀。
  [/\bsk-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_KEY]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/gu, '[REDACTED_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/gu, '[REDACTED_KEY]'],
  [/\bhf_[A-Za-z0-9]{24,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/gu, '[REDACTED_TOKEN]'],
  // Bearer 令牌：纯字母令牌也要遮，但“Bearer authentication”这类说明文字不是令牌。
  [/\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/giu, (match, value) => (BEARER_PROSE.has(String(value).toLowerCase()) ? null : 'Bearer [REDACTED]')],
  // 名字 = 值。保留名字，只遮值。
  [ASSIGNMENT_RE, (match, name, value) => (NOT_A_SECRET_VALUE.test(value) ? null : `${name}=[REDACTED]`)],
  // token / cookie：值要么 ≥8 位且同时含字母和数字，要么是 ≥16 位的不透明串。
  // 因此“输入 token: 1406”这类用量数字和“token=deepseek”这类短词不会被替换。
  [
    /\b(token|cookie)\b[ \t]*[:=：＝][ \t]*["']?(?:(?=[^\s"',;]*[A-Za-z])(?=[^\s"',;]*[0-9])[^\s"',;]{8,}|[A-Za-z0-9_+/=.-]{16,})/giu,
    (match, name) => `${name}=[REDACTED]`,
  ],
  // key: 后面跟一长串不透明字符。
  [/(?<![A-Za-z0-9_])(key)[ \t]*[:=：＝][ \t]*["']?[A-Za-z0-9_+/=.-]{24,}/giu, (match, name) => `${name}=[REDACTED]`],
  // 邮箱，以及把 @ 写成 [at] / (at) / ＠ 的写法。
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '[REDACTED_EMAIL]'],
  [/\b[A-Za-z0-9._%+-]+[ \t]*(?:\[at\]|\(at\)|\{at\}|＠)[ \t]*[A-Za-z0-9-]+(?:[ \t]*(?:\.|\[dot\]|\(dot\))[ \t]*[A-Za-z0-9-]+)+/giu, '[REDACTED_EMAIL]'],
  // 中国大陆居民身份证号（18 位，含合法的出生日期）与手机号。前后不能紧挨字母数字，
  // 这样时间戳、哈希和编号里的数字段不会命中。
  [/(?<![A-Za-z0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![A-Za-z0-9])/gu, '[REDACTED_ID]'],
  [/(?<![A-Za-z0-9.])1[3-9]\d{9}(?![A-Za-z0-9])/gu, '[REDACTED_PHONE]'],
  // 分段写法：138 1234 5678 / 138-1234-5678（两处分隔符）。无分隔的普通编号不会被命中。
  [/(?<![A-Za-z0-9])1[3-9]\d[ -]\d{4}[ -]\d{4}(?![A-Za-z0-9])/gu, '[REDACTED_PHONE]'],
  // 主目录路径里的用户名：路径本身对预测有用，用户名没有。
  [
    /\b([A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)([^\\/\s:*?"<>|]+)/gu,
    (match, prefix, user) => (isPlaceholderUser(user) ? null : `${prefix}[USER]`),
  ],
  [/((?:^|[\s"'`=(:,，：])\/(?:home|Users)\/)([^/\s"'`]+)/gu, (match, prefix, user) => (isPlaceholderUser(user) ? null : `${prefix}[USER]`)],
  // WSL 主目录：\\wsl$\Ubuntu\home\<user>、//wsl.localhost/Ubuntu/Users/<user>（示例用占位符）。
  [/((?:\\\\|\/\/)wsl(?:\$|\.localhost)[\\/]+[^\\/\s]+[\\/]+(?:home|Users)[\\/]+)([^\\/\s:*?"<>|]+)/gu, (match, prefix, user) => (isPlaceholderUser(user) ? null : `${prefix}[USER]`)],
]

/** 路径里的这一段已经是占位符或公共目录，不需要遮。 */
function isPlaceholderUser(user) {
  return /^(?:\[USER\]|<[^>]*>|\$\{?\w+\}?|%\w+%|~|Public|Shared|Default|All Users)$/iu.test(user)
}

/**
 * 高熵不透明串（B03）：只把“看起来像 base64/API token”的长串当秘密。
 * - 不含路径分隔符、连字符、下划线，因此路径、会话号、UUID、提交号、
 *   GitHub 文件网址不会被误伤；
 * - 要求同时含大写、小写与数字，排除纯十六进制提交号与普通英文长词；
 * - 明确的密钥前缀规则（sk-/ghp_/xox/AKIA/Bearer/key= 等）仍然优先。
 */
const BASE64_LIKE_RE = /[A-Za-z0-9+]{40,}={0,2}/gu

function looksLikeHighEntropySecret(candidate) {
  if (typeof candidate !== 'string' || candidate.length < 40) return false
  return /[a-z]/u.test(candidate) && /[A-Z]/u.test(candidate) && /[0-9]/u.test(candidate)
}

/**
 * 裸十六进制串：32 位（常见 API key / MD5）或 ≥48 位当秘密；
 * 40 位是 git 提交号，放行；更短的是短提交号或普通 id，也放行。
 * 前后不能紧挨字母数字，UUID 的各段（最长 12 位）不会命中。
 */
const BARE_HEX_RE = /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/gu

function isSecretLengthHex(candidate) {
  if (candidate.length !== 32 && candidate.length < 48) return false
  return /[a-fA-F]/u.test(candidate) && /[0-9]/u.test(candidate)
}

/**
 * 含 `-` / `_` 的 base64url 令牌。前后不能是路径、网址或文件名的一部分；
 * 任何一段是普通单词（≥4 位纯小写）或纯数字（≥4 位）就放行，
 * 这样 `memory-system-s1-v2-20261108-Council` 一类的目录名不会被误伤。
 */
const BASE64URL_LIKE_RE = /(?<![A-Za-z0-9_\/\\.:-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_\/\\.-])/gu

function looksLikeBase64UrlSecret(candidate) {
  if (!/[-_]/u.test(candidate)) return false
  if (!(/[a-z]/u.test(candidate) && /[A-Z]/u.test(candidate) && /[0-9]/u.test(candidate))) return false
  return !candidate.split(/[-_]/u).some((part) => /^[a-z]{4,}$/u.test(part) || /^[0-9]{4,}$/u.test(part))
}

/**
 * 含 `/` 的裸长密钥（如 AWS secret 本体）：base64 字符集、≥40 位、同时含大小写与数字。
 * 前后不能是路径/URL/已遮蔽标记的一部分；路径反例（每段是 ≥4 位纯小写或纯数字）放行。
 */
const SLASH_KEY_RE = /(?<![A-Za-z0-9+/_.:\\/-])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/gu

function looksLikeSlashKey(candidate) {
  if (typeof candidate !== 'string' || candidate.length < 40) return false
  if (!candidate.includes('/')) return false
  if (!(/[a-z]/u.test(candidate) && /[A-Z]/u.test(candidate) && /[0-9]/u.test(candidate))) return false
  return !candidate.split('/').some((part) => /^[a-z]{4,}$/u.test(part) || /^[0-9]{4,}$/u.test(part))
}

/**
 * 普通驼峰/长标识符（如 getUserProfileByOrganizationIdForTenant12345）：
 * - 按驼峰拆成词与数字后，至少三段字母词，其中一段 ≥5 位、至少三段 ≥3 位；
 * - 数字只允许至多两段：一段可在词中间（合计 ≤8 位），末尾一段 ≤12 位；
 * - 小写字母占多数（驼峰标识符通常约 65% 以上，随机 base64 串约 42%）。
 * 这样“看起来像随机密钥”的长串仍按高熵规则遮蔽，而普通代码标识符不被误伤。
 */
function looksLikeIdentifier(candidate) {
  if (typeof candidate !== 'string' || !/^[A-Za-z0-9]+$/u.test(candidate)) return false
  const tokens = candidate.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/gu) ?? []
  const words = tokens.filter((token) => /^[A-Za-z]+$/u.test(token))
  if (words.length < 3 || !words.some((word) => word.length >= 5) ||
    words.filter((word) => word.length >= 3).length < 3) return false
  const digitIndices = tokens
    .map((token, index) => (/^[0-9]+$/u.test(token) ? index : -1))
    .filter((index) => index >= 0)
  if (digitIndices.length > 2) return false
  const trailing = digitIndices.at(-1) === tokens.length - 1 ? tokens.at(-1).length : 0
  const internal = digitIndices
    .filter((index) => index !== tokens.length - 1)
    .reduce((total, index) => total + tokens[index].length, 0)
  if (internal > 8 || trailing > 12) return false
  return candidate.replace(/[^a-z]/gu, '').length / candidate.length >= 0.6
}

/** 这个匹配是不是 URL 或文件路径的一部分；是就不要当秘密（避免破坏链接与路径）。 */
function isPartOfUrlOrPath(text, offset, length) {
  const before = text.slice(Math.max(0, offset - 80), offset)
  if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*$/u.test(before)) return true
  if (/[\\/:]$/u.test(before)) return true
  if (/[A-Za-z]:[\\/]$/u.test(before)) return true
  const after = text.slice(offset + length, offset + length + 6)
  return /^(\.[A-Za-z]{2,}|[\\/])/u.test(after)
}

/** 脱敏一段文本；返回清理后的文本与命中次数。 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return { text: '', redactions: 0 }
  let output = text
  let redactions = 0
  for (const [pattern, replacement] of REDACTION_RULES) {
    output = output.replace(pattern, (...args) => {
      const match = args[0]
      // 函数形式自己决定替换成什么；返回 null 表示这一处不是秘密。
      const next = typeof replacement === 'function' ? replacement(...args) : replacement
      if (typeof next !== 'string') return match
      redactions += 1
      return next
    })
  }
  output = output.replace(BASE64_LIKE_RE, (match, offset) => {
    if (!looksLikeHighEntropySecret(match)) return match
    // 普通驼峰标识符与 URL/路径段不是秘密。
    if (looksLikeIdentifier(match) || isPartOfUrlOrPath(output, offset, match.length)) return match
    redactions += 1
    return '[REDACTED_SECRET]'
  })
  output = output.replace(BARE_HEX_RE, (match) => {
    if (!isSecretLengthHex(match)) return match
    redactions += 1
    return '[REDACTED_SECRET]'
  })
  output = output.replace(BASE64URL_LIKE_RE, (match) => {
    if (!looksLikeBase64UrlSecret(match)) return match
    redactions += 1
    return '[REDACTED_SECRET]'
  })
  output = output.replace(SLASH_KEY_RE, (match, offset) => {
    if (!looksLikeSlashKey(match) || isPartOfUrlOrPath(output, offset, match.length)) return match
    redactions += 1
    return '[REDACTED_SECRET]'
  })
  return { text: output, redactions }
}

/**
 * 常说的话：用户在这次对话里说过至少两次的短句。
 *
 * 依据：真实会话回放里，建议和用户真实下一条完全一致的唯一一例，就是用户重复
 * 说过的短跟进（真实会话回放，见 docs/OPTIMIZATION-BATCH3.md）。
 * 它们不代替模型的建议，而是排在模型建议之后，切换可达（本机生成，不发给模型）。
 *
 * 规则：
 * - 只看单行、2–20 个字的消息；斜杠指令（/xxx）和 @ 开头的不算；
 * - 和模型建议一样过 validateSuggestionText（控制字符、标记、行分隔符）；
 * - 比较时忽略首尾空白、连续空格、结尾标点和英文大小写（normalizePhraseKey）；
 * - 出现次数 ≥ minCount 才算；按“次数多、最近说过”排序；
 * - 显示用最近一次的原话；含疑似密钥（脱敏会改动它）的不要。
 *
 * @param {string[]} userTexts - 按时间顺序的用户消息原文。
 * @param {{maxPhrases?: number, minCount?: number, maxGraphemes?: number}} [options]
 * @returns {string[]} 最多 maxPhrases 条，最值得给的在前。
 */
export function findHabitPhrases(userTexts, options) {
  const maxPhrases = Number.isInteger(options?.maxPhrases) ? Math.max(1, options.maxPhrases) : 3
  const minCount = Number.isInteger(options?.minCount) ? Math.max(2, options.minCount) : 2
  const maxGraphemes = Math.min(20, Number.isFinite(options?.maxGraphemes) ? options.maxGraphemes : 20)
  if (!Array.isArray(userTexts)) return []
  /** @type {Map<string, {count: number, last: number, text: string}>} */
  const seen = new Map()
  userTexts.forEach((raw, index) => {
    if (typeof raw !== 'string') return
    const text = raw.trim().replace(/[ \t　]+/gu, ' ')
    if (text === '' || /[\r\n]/u.test(text)) return
    if (text.startsWith('/') || text.startsWith('@')) return
    const length = Array.from(text).length
    if (length < 2 || length > maxGraphemes) return
    // The same acceptance rules as a model suggestion (control characters,
    // markup, protocol markers, line separators); a phrase failing them is never offered.
    if (!validateSuggestionText(text, { maxGraphemes }).ok) return
    const key = normalizePhraseKey(text)
    if (Array.from(key).length < 2) return
    const entry = seen.get(key)
    if (entry === undefined) seen.set(key, { count: 1, last: index, text })
    else {
      entry.count += 1
      entry.last = index
      entry.text = text
    }
  })
  return [...seen.values()]
    .filter((entry) => entry.count >= minCount && redactSecrets(entry.text).redactions === 0)
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, maxPhrases)
    .map((entry) => entry.text)
}

/** 取消息的文本块（只认 `type === 'text'`）。 */
export function textOfContent(content) {
  if (!Array.isArray(content)) {
    if (typeof content === 'string') return content
    return ''
  }
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * 从原始事件序列构建按回合的 {role,text} 列表（B02/B02b）。
 *
 * 同一回合内的助手文本只保留最后一条：工具循环里每一步的旁白不再各占一条
 * 上下文名额；用户在同一回合的多次输入（steering）只保留最后一条作为该回合
 * 的请求。输出顺序按回合升序，用户消息在其助手消息之前。
 */
export function extractHumanAndAssistant(entries, options) {
  const textOf = options !== undefined && typeof options.textOf === 'function' ? options.textOf : textOfContent
  /** @type {Map<number, {users: string[], assistant: string | null}>} */
  const turns = new Map()
  let currentTurn = null
  /** @type {string[]} 还没找到所属回合的用户消息（surface 可能不含 turn/start） */
  let pendingUsers = []
  const turnFor = (turn) => {
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn)) return null
    let entry = turns.get(turn)
    if (entry === undefined) {
      entry = { users: [], assistant: null }
      turns.set(turn, entry)
    }
    return entry
  }
  const flushPending = (turn) => {
    if (pendingUsers.length === 0) return
    const entry = turnFor(turn)
    if (entry !== null) entry.users.push(...pendingUsers)
    pendingUsers = []
  }
  /** 没有回合号的旧数据各占一个键（排在所有真实回合之前，保持先后顺序）。 */
  let legacyIndex = 0
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') continue
    const type = entry.type
    if (type === 'turn/start' && typeof entry.data?.turn === 'number') {
      currentTurn = entry.data.turn
      continue
    }
    if (type === 'turn/end') continue
    const raw = entry.data !== undefined && entry.data !== null ? entry.data : entry
    const message = type === 'assistant/message' && raw.message !== null && typeof raw.message === 'object'
      ? raw.message
      : raw
    const role = typeof message.role === 'string' ? message.role : type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : ''
    const source = message.source !== null && typeof message.source === 'object' ? message.source : undefined
    const sourceKind = source !== undefined && typeof source.kind === 'string' ? source.kind : ''
    if (role === 'user' && sourceKind === 'user') {
      const text = textOf(message.content)
      if (text === '') continue
      if (currentTurn !== null) {
        const turn = turnFor(currentTurn)
        turn?.users.push(text)
      } else {
        pendingUsers.push(text)
      }
    } else if (role === 'assistant' && sourceKind === 'model') {
      const text = textOf(message.content)
      if (text === '') continue
      const turn = typeof raw.turn === 'number' ? raw.turn : (typeof message.turn === 'number' ? message.turn : currentTurn)
      flushPending(turn)
      if (typeof turn === 'number') {
        const turnEntry = turnFor(turn)
        if (turnEntry !== null) turnEntry.assistant = text
        currentTurn = turn
      } else {
        // 没有回合信息的旧数据：退化为顺序列表。
        turns.set(Number.MIN_SAFE_INTEGER + legacyIndex, { users: [], assistant: text })
        legacyIndex += 1
      }
    }
  }
  flushPending(currentTurn)
  const out = []
  for (const turn of [...turns.keys()].sort((a, b) => a - b)) {
    const entry = turns.get(turn)
    if (entry === undefined) continue
    if (entry.users.length > 0) out.push({ role: 'user', text: entry.users[entry.users.length - 1] })
    if (entry.assistant !== null && entry.assistant !== '') out.push({ role: 'assistant', text: entry.assistant })
  }
  if (out.length === 0 && pendingUsers.length > 0) {
    for (const text of pendingUsers) out.push({ role: 'user', text })
  }
  return out
}

const TRUNCATION_MARKER = '\n[…内容因长度限制被截断…]\n'

/** 按 grapheme 截断；保留开头与结尾，中间放显式标记。 */
function truncateText(text, maxGraphemes, headRatio) {
  const chars = Array.from(text)
  if (chars.length <= maxGraphemes) return { text, truncated: false }
  const total = Math.max(2, maxGraphemes)
  const head = Math.max(1, Math.floor(total * headRatio))
  const tail = Math.max(1, total - head)
  return {
    text: chars.slice(0, head).join('') + TRUNCATION_MARKER + chars.slice(chars.length - tail).join(''),
    truncated: true,
  }
}

/** 按回合切分消息：assistant 结束一个回合；同一回合的多条助手只保留最后一条。 */
function splitTurns(messages) {
  /** @type {{user: string | null, assistant: string | null}[]} */
  const turns = []
  let current = { user: null, assistant: null }
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || typeof message.text !== 'string' || message.text === '') continue
    if (message.role === 'user') {
      current.user = message.text
    } else if (message.role === 'assistant') {
      current.assistant = message.text
      turns.push(current)
      current = { user: null, assistant: null }
    }
  }
  if (current.user !== null || current.assistant !== null) turns.push(current)
  return turns
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/**
 * 固定配额的上下文裁剪（B02）。
 *
 * 配额（字符数，grapheme）：
 * - 最近 1 条用户消息必留，上限 600；更早再留 2 条用户消息，各上限 300；
 * - 最终助手回答上限 1200，超长按头 30% + 尾 70% 截断（结尾的“下一步/要不要我继续”最关键）；
 * - 剩余 token 预算才给更早回合的助手回答（每条上限 600，从近到远）；
 * - 同一回合内只保留最后一条助手文本（extractHumanAndAssistant 已按回合折叠）。
 *
 * 绝不为了 token 目标丢掉最近用户消息：预算不足时先压缩更早助手、再压缩
 * 最终助手、再压缩更早用户；最近用户消息保底保留。
 */
export function trimMessages(messages, limits) {
  const maxMessages = clampInt(limits?.maxMessages, 1, 40, 12)
  const maxCodePoints = clampInt(limits?.maxCodePoints, 200, 100000, 6000)
  const targetTokens = clampInt(limits?.targetInputTokens, 100, 1000000, 2000)
  const recentUserChars = clampInt(limits?.recentUserChars, 120, 2000, 600)
  const earlierUserChars = clampInt(limits?.earlierUserChars, 80, 1000, 300)
  const earlierUserCount = clampInt(limits?.earlierUserCount, 0, 8, 2)
  const finalAssistantChars = clampInt(limits?.finalAssistantChars, 200, 4000, 1200)
  const earlierAssistantChars = clampInt(limits?.earlierAssistantChars, 100, 2000, 600)
  const finalHeadRatio = 0.3
  const list = Array.isArray(messages) ? messages : []
  const turns = splitTurns(list)

  let finalIndex = -1
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].assistant !== null) {
      finalIndex = i
      break
    }
  }
  // 没有助手文本：退化为按尾巴保留（不会发生在生产路径，但保持函数健壮）。
  if (finalIndex < 0) {
    const tail = []
    let codePoints = 0
    for (let i = turns.length - 1; i >= 0 && tail.length < maxMessages; i -= 1) {
      const text = turns[i].user ?? turns[i].assistant
      if (text === null) continue
      const clipped = truncateText(text, i === turns.length - 1 ? recentUserChars : earlierUserChars, 0.5)
      tail.unshift({ role: turns[i].user === null ? 'assistant' : 'user', text: clipped.text })
      codePoints += Array.from(clipped.text).length
    }
    const input = buildPredictionInput(tail, { turnFacts: limits?.turnFacts })
    return {
      messages: tail,
      input,
      truncated: tail.some((message) => message.text.includes(TRUNCATION_MARKER)),
      codePoints,
      estimatedTokens: estimateEnvelopeTokens(input),
      messageTokens: estimateTokens(input),
      userMessages: tail.filter((message) => message.role === 'user').length,
    }
  }

  const finalTurn = turns[finalIndex]
  /** 最近的用户消息所在回合：最终回合自己有就用它，否则往前找最近的。 */
  let recentUserTurn = finalTurn.user === null ? -1 : finalIndex
  if (recentUserTurn < 0) {
    for (let i = finalIndex - 1; i >= 0; i -= 1) {
      if (turns[i].user !== null) {
        recentUserTurn = i
        break
      }
    }
  }

  function measure(candidates) {
    const input = buildPredictionInput(candidates, { turnFacts: limits?.turnFacts })
    return {
      input,
      estimatedTokens: estimateEnvelopeTokens(input),
      messageTokens: estimateTokens(input),
      codePoints: candidates.reduce((sum, message) => sum + Array.from(message.text).length, 0),
      userMessages: candidates.filter((message) => message.role === 'user').length,
    }
  }

  /** 把“回合 -> 用户/助手文本”铺平成按回合升序的消息序列。 */
  function flatten(users, assistants) {
    const indexes = [...new Set([...users.keys(), ...assistants.keys()])].sort((a, b) => a - b)
    const output = []
    for (const index of indexes) {
      const user = users.get(index)
      if (user !== undefined) output.push({ role: 'user', text: user })
      const assistant = assistants.get(index)
      if (assistant !== undefined) output.push({ role: 'assistant', text: assistant })
    }
    return output
  }

  function withinLimits(candidates, measured) {
    return measured.estimatedTokens <= targetTokens && measured.codePoints <= maxCodePoints && candidates.length <= maxMessages
  }

  /**
   * 按计划组装：先给最近用户消息与最终助手回答安排名额，再在条数、码点与 token
   * 预算内由近到远补更早消息。所有返回路径都遵守 maxMessages；最近用户与最终助手
   * 在固定开销允许的范围内保底保留。
   * @param {{finalAssistantLimit:number, includeEarlierUsers:boolean, earlierUserLimitScale:number}} plan
   */
  function assemble(plan) {
    /** @type {Map<number, string>} */
    const users = new Map()
    /** @type {Map<number, string>} */
    const assistants = new Map()
    let truncated = false
    // 1) 保底名额：最近用户 + 最终助手；maxMessages === 1 时只留助手（结果必须以助手结尾）。
    const baseSlots = maxMessages >= 2 && recentUserTurn >= 0 ? 2 : 1
    const finalAssistant = truncateText(finalTurn.assistant, plan.finalAssistantLimit, finalHeadRatio)
    if (finalAssistant.truncated) truncated = true
    assistants.set(finalIndex, finalAssistant.text)
    if (baseSlots === 2) {
      const clipped = truncateText(turns[recentUserTurn].user, Math.max(120, recentUserChars), 0.4)
      if (clipped.truncated) truncated = true
      users.set(recentUserTurn, clipped.text)
    }
    let current = flatten(users, assistants)
    if (!withinLimits(current, measure(current)) && baseSlots === 2) {
      // 最近用户太长：逐步收紧用户配额，尽量同时保住最近用户与最终助手。
      // 都不行时不在这里丢掉用户，交给下面的硬截断分支按 token/码点切分。
      for (const userLimit of [300, 160, 80, 40, 20]) {
        const tightened = truncateText(turns[recentUserTurn].user, Math.min(userLimit, recentUserChars), 0.4)
        if (tightened.truncated) truncated = true
        users.set(recentUserTurn, tightened.text)
        current = flatten(users, assistants)
        if (withinLimits(current, measure(current))) break
      }
    }

    // 2) 更早的用户消息：由近到远，受条数、码点与 token 预算约束。
    if (plan.includeEarlierUsers) {
      let added = 0
      for (let i = finalIndex - 1; i >= 0 && added < earlierUserCount; i -= 1) {
        if (turns[i].user === null || users.has(i)) continue
        const scaled = Math.max(120, Math.round(earlierUserChars * plan.earlierUserLimitScale))
        const clipped = truncateText(turns[i].user, scaled, 0.4)
        users.set(i, clipped.text)
        const candidate = flatten(users, assistants)
        if (!withinLimits(candidate, measure(candidate))) {
          users.delete(i)
          continue
        }
        added += 1
        if (clipped.truncated) truncated = true
      }
    }

    // 3) 更早的助手回答：在剩余名额与预算内由近到远加入。
    for (let i = finalIndex - 1; i >= 0; i -= 1) {
      const text = turns[i].assistant
      if (text === null) continue
      const clipped = truncateText(text, earlierAssistantChars, finalHeadRatio)
      assistants.set(i, clipped.text)
      const candidate = flatten(users, assistants)
      if (!withinLimits(candidate, measure(candidate))) {
        assistants.delete(i)
        continue
      }
      if (clipped.truncated) truncated = true
    }

    const messagesOut = flatten(users, assistants)
    const measured = measure(messagesOut)
    return {
      messages: messagesOut,
      input: measured.input,
      truncated: truncated || messagesOut.some((message) => message.text.includes(TRUNCATION_MARKER)),
      codePoints: measured.codePoints,
      estimatedTokens: measured.estimatedTokens,
      messageTokens: measured.messageTokens,
      userMessages: measured.userMessages,
    }
  }

  // 逐步收紧：先压更早助手（assemble 内已按预算处理），再压最终助手，
  // 再放弃更早用户，最后缩最近用户与最终助手；最近用户始终保留。
  const plans = []
  for (const limit of [finalAssistantChars, 900, 700, 500, 300, 220]) {
    plans.push({ finalAssistantLimit: limit, includeEarlierUsers: true, earlierUserLimitScale: 1 })
  }
  for (const limit of [300, 220]) {
    plans.push({ finalAssistantLimit: limit, includeEarlierUsers: false, earlierUserLimitScale: 1 })
  }
  for (const limit of [220]) {
    plans.push({ finalAssistantLimit: limit, includeEarlierUsers: false, earlierUserLimitScale: 0.6 })
  }
  let result = assemble(plans[0])
  for (const plan of plans) {
    result = assemble(plan)
    if (result.estimatedTokens <= targetTokens && result.codePoints <= maxCodePoints) break
  }
  if (result.estimatedTokens <= targetTokens && result.codePoints <= maxCodePoints) return result

  // 逐步收紧仍然超限（最近一条消息很长，或上限设得很低）：只留最近用户消息和
  // 最终助手回答，并按上限硬截断。字符上限与条数上限一定守住；token 上限在扣掉
  // 固定开销（系统提示词 + 框架文字）后还有余量时也守住，没有余量时发送最小片段并标记。
  const marker = Array.from(TRUNCATION_MARKER).length
  const overheadTokens = estimateEnvelopeTokens(buildPredictionInput([], { turnFacts: limits?.turnFacts })) + 8
  const roomChars = Math.floor(Math.max(0, targetTokens - overheadTokens) / 1.05)
  const budget = Math.max(MIN_EXCERPT_CHARS, Math.min(maxCodePoints, roomChars))
  const recentUser = recentUserTurn >= 0 ? turns[recentUserTurn].user : null
  const includeUser = recentUser !== null && maxMessages >= 2
  const userBudget = includeUser ? Math.floor(budget * 0.4) : 0
  const minimal = []
  if (includeUser && recentUser !== null) {
    minimal.push({ role: 'user', text: truncateText(recentUser, Math.max(20, userBudget - marker), 0.4).text })
  }
  const assistantBudget = includeUser ? budget - userBudget - marker : budget - marker
  minimal.push({ role: 'assistant', text: truncateText(finalTurn.assistant, Math.max(20, assistantBudget), finalHeadRatio).text })
  const input = buildPredictionInput(minimal, { turnFacts: limits?.turnFacts })
  const estimatedTokens = estimateEnvelopeTokens(input)
  return {
    messages: minimal,
    input,
    truncated: true,
    codePoints: minimal.reduce((sum, message) => sum + Array.from(message.text).length, 0),
    estimatedTokens,
    messageTokens: estimateTokens(input),
    userMessages: minimal.filter((message) => message.role === 'user').length,
    hardCapped: true,
    // 上限比固定开销还低：最小片段也超限。调用方据此在诊断里说明。
    overBudget: estimatedTokens > targetTokens,
  }
}
/** 硬截断时至少保留这么多字符（最近用户消息 + 最终助手回答合计）。 */
const MIN_EXCERPT_CHARS = 160

const COMPLETION_RESEND_WINDOW_MS = 30 * 60 * 1000
const DEEPSEEK_EXPORT_SOURCE = 'deepseek-chat-export'

function isImportedModelSource(selection) {
  return selection?.provider === DEEPSEEK_EXPORT_SOURCE && selection.model === DEEPSEEK_EXPORT_SOURCE
}

/**
 * 回合结束后是否出现“让旧上下文失效”的事件（B04）。
 * 标题、选模型、权限、投递回执、作业结算不算；只有新回合、用户新输入、
 * 压缩/回退/分支切换才算。
 */
export function isInvalidatingEvent(event) {
  if (event === null || typeof event !== 'object' || typeof event.type !== 'string') return false
  if (event.type === 'turn/start') return true
  if (event.type === 'user/message') {
    const source = event.data !== null && typeof event.data === 'object' ? event.data.source : undefined
    return source !== null && typeof source === 'object' && source.kind === 'user'
  }
  return /compact|rewind|rollback|branch\/fork|branch\/switch/u.test(event.type)
}

const FILE_WRITE_TOOLS = /^(edit|write|apply_patch|patch|str_replace|multi_edit|create_file|delete_file)$/iu
const TEST_COMMAND_RE = /(npm test|pnpm test|yarn test|bun test|jest|vitest|pytest|go test|cargo test|dotnet test|mvn test|gradle test|node --test)/iu

/**
 * O08：统计一个回合的工具事实（不含正文）。只读 tool/call 的事件字段，
 * 不读取/不输出工具参数与结果正文。
 */
export function summarizeTurn(events, turnNumber) {
  let toolCalls = 0
  let fileWrites = 0
  let testRuns = 0
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.type !== 'tool/call') continue
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    if (turn !== turnNumber) continue
    toolCalls += 1
    const name = typeof data.name === 'string' ? data.name : ''
    if (FILE_WRITE_TOOLS.test(name)) fileWrites += 1
    const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
    if (TEST_COMMAND_RE.test(args) || /test/iu.test(name)) testRuns += 1
  }
  return { toolCalls, fileWrites, testRuns }
}

/** 格式化一行回合事实；没有工具调用时返回空串（不注入上下文）。 */
export function formatTurnFacts(stats) {
  if (stats === null || stats === undefined || !(stats.toolCalls > 0)) return ''
  const parts = [`本回合 ${stats.toolCalls} 次工具调用`]
  if (stats.fileWrites > 0) parts.push(`修改文件 ${stats.fileWrites} 次`)
  parts.push(stats.testRuns > 0 ? `运行测试 ${stats.testRuns} 次` : '未观察到测试命令')
  return `${parts.join('；')}。`
}

/** 读取完成回合的权威上下文。 */
export function createSessionContextReader(options) {
  const getSessionQuery = options && typeof options.getSessionQuery === 'function' ? options.getSessionQuery : () => undefined
  const getSession = options && typeof options.getSession === 'function' ? options.getSession : () => undefined
  const getDefaultModel = options?.getDefaultModel

  // Imported answers carry a source label. DSH's model projection supplies the
  // next real route for the Session, including a selection made after import.
  async function readImportedSessionModel(query, sessionId, signal) {
    if (typeof query.observeSession !== 'function') return undefined
    let observation
    try {
      observation = await query.observeSession(sessionId, { signal })
      const next = observation.projections?.values?.modelSelection?.next
      const selection = next === null ? getDefaultModel?.() : next
      return isImportedModelSource(selection) ? undefined : selection
    } catch {
      return undefined
    } finally {
      observation?.[Symbol.dispose]()
    }
  }
  /** session -> { lastTurnEndSeq, lastTurnEndAt, lastTurnEndCompleted, invalidatedAfter, currentTurn, statsByTurn } */
  const liveStates = new WeakMap()

  function noteEvent(session, event) {
    if (session === null || session === undefined || event === null || typeof event !== 'object') return
    let state = liveStates.get(session)
    if (state === undefined) {
      state = {
        lastTurnEndSeq: 0,
        lastTurnEndAt: 0,
        lastTurnEndCompleted: false,
        invalidatedAfter: false,
        currentTurn: 0,
        statsByTurn: new Map(),
      }
      liveStates.set(session, state)
    }
    if (event.type === 'turn/end') {
      state.lastTurnEndSeq = typeof event.seq === 'number' ? event.seq : 0
      state.lastTurnEndAt = typeof event.time === 'number' ? event.time : Date.now()
      state.lastTurnEndCompleted = event.data?.reason?.kind === 'completed'
      state.invalidatedAfter = false
      return
    }
    if (event.type === 'turn/start') {
      // B04: 新回合开始即让旧完成过期；同时记录当前回合，用于 O08 工具统计。
      state.invalidatedAfter = true
      const turn = event.data?.turn
      if (typeof turn === 'number') state.currentTurn = turn
      return
    }
    if (event.type === 'tool/call') {
      // O08: 只统计次数/工具类别，不保留参数与结果正文。
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      const turn = typeof data.turn === 'number' ? data.turn : state.currentTurn
      if (turn > 0) {
        const stats = state.statsByTurn.get(turn) ?? { toolCalls: 0, fileWrites: 0, testRuns: 0 }
        stats.toolCalls += 1
        const name = typeof data.name === 'string' ? data.name : ''
        if (FILE_WRITE_TOOLS.test(name)) stats.fileWrites += 1
        const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
        if (TEST_COMMAND_RE.test(args) || /test/iu.test(name)) stats.testRuns += 1
        state.statsByTurn.set(turn, stats)
        while (state.statsByTurn.size > 8) state.statsByTurn.delete(state.statsByTurn.keys().next().value)
      }
      return
    }
    // 重启后没有历史 turn/end：任何失效型事件都让“未知完成”不可信。
    if (isInvalidatingEvent(event)) state.invalidatedAfter = true
  }

  /**
   * 校验完成回合（B04）：允许 turn/end 之后出现标题/选模型/权限/回执/作业结算等
   * 非失效事件；只要出现新回合、用户新输入或压缩/回退才算过期。
   * @returns {Promise<{ok:true, turn:number, assistantSeq:number, completedAt:number, isCurrent:()=>boolean}|{ok:false, reason:string}>}
   */
  async function verifyAnchor(anchor) {
    const seq = anchor?.completedEventSeq
    const turnId = /^t(0|[1-9]\d*)a(0|[1-9]\d*)$/.exec(anchor?.turnId)
    if (!Number.isSafeInteger(seq) || seq <= 0 || turnId === null || Number(turnId[2]) >= seq || anchor.branchEpoch !== 'v1') {
      return { ok: false, reason: 'unverified-completion' }
    }
    const session = getSession(anchor.sessionId)
    const isCurrent = () => {
      const live = getSession(anchor.sessionId)
      if (session === undefined || session === null) return live === undefined || live === null || live === session || live.seq >= seq + 1
      if (live !== session || live.seq < seq + 1) return false
      const state = liveStates.get(live)
      // 运行中观察到新的失效事件（新回合/用户消息/压缩/回退）即过期。
      if (state !== undefined && state.invalidatedAfter) return false
      return true
    }
    // 1) 插件运行中见过的 turn/end：快速路径。
    const liveState = session === undefined || session === null ? undefined : liveStates.get(session)
    if (liveState !== undefined && liveState.lastTurnEndSeq > seq) {
      // 已经看到更新的回合结束：该锚点必然过期。
      return { ok: false, reason: 'stale-context' }
    }
    if (liveState !== undefined && liveState.lastTurnEndSeq === seq) {
      if (!liveState.lastTurnEndCompleted) return { ok: false, reason: 'turn-not-completed' }
      if (!isCurrent()) return { ok: false, reason: 'stale-context' }
      return {
        ok: true,
        turn: Number(turnId[1]),
        assistantSeq: Number(turnId[2]),
        completedAt: liveState.lastTurnEndAt,
        isCurrent,
      }
    }
    // 2) 重启/未观察：读完整会话日志，确认 turn/end 之后没有失效事件。
    const query = getSessionQuery()
    if (typeof query?.readSession !== 'function') {
      return { ok: false, reason: session === undefined || session === null ? 'unknown-session' : 'unverified-completion' }
    }
    let snapshot
    try {
      snapshot = await query.readSession(anchor.sessionId)
    } catch {
      return { ok: false, reason: 'unverified-completion' }
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    const endIndex = events.findIndex((event) => event !== null && typeof event === 'object' && event.seq === seq && event.type === 'turn/end')
    if (endIndex < 0) return { ok: false, reason: 'turn-not-completed' }
    const end = events[endIndex]
    if (end.data?.reason?.kind !== 'completed' || end.data?.turn !== Number(turnId[1])) {
      return { ok: false, reason: 'turn-not-completed' }
    }
    for (let index = endIndex + 1; index < events.length; index += 1) {
      if (isInvalidatingEvent(events[index])) return { ok: false, reason: 'stale-context' }
    }
    if (!isCurrent()) return { ok: false, reason: 'stale-context' }
    return {
      ok: true,
      turn: Number(turnId[1]),
      assistantSeq: Number(turnId[2]),
      completedAt: typeof end.time === 'number' ? end.time : 0,
      isCurrent,
    }
  }

  /**
   * @param {{sessionId:string, turnId:string, completedEventSeq:number}} anchor
   * @param {object} config - 生效配置。
   * @param {object} [completion] - 已复核的回合结束事件。
   * @param {AbortSignal} [signal] - 取消导入会话的模型查询。
   * @returns {Promise<{ok:true, messages:object[], input:string, modelSelection:object|undefined, truncated:boolean,
   *   codePoints:number, estimatedTokens:number, redactions:number, source:string}
   *   | {ok:false, reason:string}>}
   */
  async function read(anchor, config, completion, signal) {
    const verified = completion ?? await verifyAnchor(anchor)
    if (!verified.ok) return verified
    const sessionQuery = getSessionQuery()
    if (typeof sessionQuery?.readSurface !== 'function') return { ok: false, reason: 'context-unavailable' }
    let snapshot
    try {
      snapshot = await sessionQuery.readSurface(anchor.sessionId)
    } catch {
      return { ok: false, reason: 'context-read-failed' }
    }
    if (!verified.isCurrent() || snapshot?.capturedThroughSeq < anchor.completedEventSeq) {
      return { ok: false, reason: 'stale-context' }
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    const final = events.findLast((event) => event?.type === 'assistant/message')
    const finalMessage = final?.data?.message
    if (
      final?.seq !== verified.assistantSeq || final?.data?.turn !== verified.turn || final?.data?.interrupted === true ||
      finalMessage?.source?.kind !== 'model' || textOfContent(finalMessage?.content).trim() === ''
    ) {
      return { ok: false, reason: 'no-final-assistant-text' }
    }
    const messages = extractHumanAndAssistant(events)
    if (messages.at(-1)?.role !== 'assistant') return { ok: false, reason: 'no-final-assistant-text' }
    // 脱敏。
    let redactions = 0
    // config.redactSecrets === false：用户在设置页确认过风险后关闭遮蔽，原样发送。
    const redacted = config?.redactSecrets === false
      ? messages.map((message) => ({ role: message.role, text: message.text }))
      : messages.map((message) => {
          const result = redactSecrets(message.text)
          redactions += result.redactions
          return { role: message.role, text: result.text }
        })
    // O08：回合事实摘要（工具调用/改文件/测试），不含正文；live 统计优先，冷会话读日志。
    let stats = null
    const live = getSession(anchor.sessionId)
    const liveState = live === undefined || live === null ? undefined : liveStates.get(live)
    if (liveState !== undefined && liveState.statsByTurn.has(verified.turn)) stats = liveState.statsByTurn.get(verified.turn)
    if (stats === null) {
      try {
        const log = await sessionQuery.readSession(anchor.sessionId)
        if (Array.isArray(log?.events)) stats = summarizeTurn(log.events, verified.turn)
      } catch {
        stats = null
      }
    }
    const turnFacts = config?.includeTurnFacts === false ? '' : formatTurnFacts(stats)
    // 裁剪。
    const trimmed = trimMessages(redacted, {
      maxMessages: config.contextMessages,
      maxCodePoints: config.maxContextCodePoints,
      targetInputTokens: config.targetInputTokens,
      turnFacts,
    })
    if (trimmed.messages.length === 0) return { ok: false, reason: 'empty-context' }
    const lastTrimmed = trimmed.messages[trimmed.messages.length - 1]
    if (lastTrimmed.role !== 'assistant') return { ok: false, reason: 'no-final-assistant-text' }
    const source = finalMessage.source
    let modelSelection = { provider: source.provider, model: source.model }
    if (config.modelMode === 'session' && isImportedModelSource(modelSelection)) {
      modelSelection = await readImportedSessionModel(sessionQuery, anchor.sessionId, signal)
      if (!verified.isCurrent()) return { ok: false, reason: 'stale-context' }
    }
    return {
      ok: true,
      messages: trimmed.messages,
      input: trimmed.input,
      modelSelection,
      truncated: trimmed.truncated,
      codePoints: trimmed.codePoints,
      estimatedTokens: trimmed.estimatedTokens,
      // 硬截断与超预算的真实标记必须传到调用方（诊断/设置页据此说明）。
      hardCapped: trimmed.hardCapped === true,
      overBudget: trimmed.overBudget === true,
      redactions,
      turnFacts,
      turnStats: stats ?? { toolCalls: 0, fileWrites: 0, testRuns: 0 },
      source: 'sessionQuery.readSurface',
    }
  }

  /**
   * 常说的话：从当前会话里用户自己发过的消息中找出重复的短句（见 findHabitPhrases）。
   * 只读、不落盘、不发给任何模型。读不到会话时返回空数组。
   */
  async function habitPhrases(anchor, options) {
    const sessionQuery = getSessionQuery()
    if (sessionQuery === undefined || sessionQuery === null || typeof sessionQuery.readSurface !== 'function') return []
    let snapshot
    try {
      snapshot = await sessionQuery.readSurface(anchor.sessionId)
    } catch {
      return []
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    const userTexts = []
    for (const event of events) {
      if (event?.type !== 'user/message') continue
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      if (data.source?.kind !== 'user') continue
      const text = textOfContent(data.content)
      if (text.trim() !== '') userTexts.push(text)
    }
    return findHabitPhrases(userTexts, options)
  }

  return { read, verifyAnchor, noteEvent, habitPhrases, isResendWindowOpen: (completedAt) => completedAt > 0 && Date.now() - completedAt <= COMPLETION_RESEND_WINDOW_MS }
}
