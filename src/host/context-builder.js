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

import { createHash } from 'node:crypto'
import { buildPredictionInput, countTokenParts, detectConversationLanguage, estimateEnvelopeTokens, estimateSystemPromptTokens, estimateTokens } from '../shared/prompt.js'
import { countGraphemes, normalizePhraseKey, validateSuggestionText } from '../shared/output-validation.js'
import { isAskingHighImpactApproval, isHighImpactSuggestion } from './semantic-filter.js'

/** Zero-allocation Unicode code-point counter (matches Array.from(text).length). */
function countCodePoints(text) {
  let count = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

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
  '(?:(?:api|private|access|auth|hmac|jwt|encrypt(?:ion)?|decrypt(?:ion)?|signing|master|session|client|app|webhook|license|ssh|account)[_-]?key|apikey|secret|password|passwd|passphrase|pwd|credential|(?:db|auth|app|user|admin|smtp|redis)[_-]pass|(?<=[a-z])Pass\\b|(?:access|auth|refresh|session|id|bearer|api|oauth|bot|csrf|xsrf|security|verify|reset|invite|slack|github|gitlab|pat|signing|webhook|app|client)[_-]?token|密码|口令|密钥|秘钥|令牌)'
/** 赋值的值：到空白、引号、分隔标点或汉字为止，至少 4 个字符。 */
const SECRET_VALUE = '[^\\s"\'“”‘’`,;&?#，；。、）)\\u3400-\\u9fff]{4,}'
// Exclude `_`, `.`, `-` in lookbehind, allow JSON/quoted keys (optional closing quote before `:`),
// capture optional opening quote before value so quoted strings never bypass via isCodeRefValue,
// and bound prefix length to prevent O(N^2) ReDoS on long punctuation runs.
const ASSIGNMENT_RE = new RegExp(
  `(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32})(?:\\\\{0,7}["'“”‘’\`])?[ \\t]*(?:[:=：＝\uFE55]|是|为)[ \\t]*(?:(\\\\{0,7}["'“”‘’\`])?)(${SECRET_VALUE})`,
  'giu',
)
/** 赋值右边这些写法不是秘密本身：字面量、占位符、TS/JS 类型名或环境变量引用（仅放行闭合占位符与无硬编码回退值的环境变量读取；2 参硬编码回退值由专用规则先遮蔽）。 */
const NOT_A_SECRET_VALUE =
  /^(?:true|false|null|none|nil|undefined|required|optional|string|number|boolean|object|array|buffer|unknown|any|void|text|hidden|empty|yes|no|\*+|x{3,}|\[REDACTED(?:_[A-Z]+)?\]|\[(?:your|placeholder|secret|token|password|key|value|empty|none|redacted|example|changeme|todo)[^\]\r\n]{0,40}\]|<(?:your|placeholder|secret|token|password|key|value|empty|none|redacted|example|changeme|todo)[^>\r\n]{0,40}>|\$\{\{\s*secrets\.[A-Za-z_]\w*\s*\}\}|\$\{?[A-Za-z_][\w.]*\}?|%[A-Za-z_]\w*%|process\.env(?:\??\.\w+|\[[^\]]*\])|os\.environ(?:\[[A-Za-z0-9_'"-]+\]|\.get\(\s*(?:["'][A-Za-z0-9_.-]+["']|[A-Za-z_][A-Za-z0-9_.]*)\s*\))|os\.getenv\(\s*(?:["'][A-Za-z0-9_.-]+["']|[A-Za-z_][A-Za-z0-9_.]*)\s*\))$/iu

/** 仅描述配置元数据（长度、过期时间、请求头名、哈希轮数、环境变量名等）的键名不是秘密值本身。 */
const SECRET_METADATA_SUFFIX_RE = /(?:_(?:TTL|EXPIRES?(?:_IN|_AT)?|TIMEOUT|LEN(?:GTH)?|ROUNDS|HEADER|HEADER_NAME|TYPE|NAME|FORMAT|ALGO(?:RITHM)?|PATH|FILE|ENV|ENV_VAR|VAR|PREFIX|COUNT|LIMIT|SIZE|ENABLED)|(?:Ttl|Expires?(?:In|At)?|Timeout|Length|Rounds|Header(?:Name)?|Type|Name|Format|Algorithm|Path|File|Env(?:Var)?|Var|Prefix|Count|Limit|Size|Enabled))$/u

/** 结构性/非鉴权 camelCase 标识符名（分页游标、取消令牌、缓存键、排序键、主键等）。 */
const STRUCTURAL_TOKEN_KEY_RE = /^(?:next|prev|previous|page|cursor|cancel|cancellation|continuation|sort|cache|primary|foreign|partition|shard|routing|group|item|row|col|column|index|react|translation|i18n|locale|storage|hotkey|shortcut|map|lookup|composite|join|unique)(?:Token|Key)$/iu

/** 仅放行大小写精确匹配的已知代码根对象属性访问或零参方法调用（如 process.cwd() / store.getValue() / env.DB_PASSWORD），避免漏放 password="env.prod_SuperSecret2026"。 */
const CODE_REF_PROP_RE = /^(?:(?:config|options|opts|settings|params|props|state|ctx|this|self|req|res|process|os|defaults|window|globalThis|import\.meta)\.[a-zA-Z_][a-zA-Z0-9_.]*|env\.[A-Z_][A-Z0-9_]*)$/u
const CODE_REF_CALL_PREFIX_RE = /^(?:(?:config|options|opts|settings|params|props|state|ctx|this|self|req|res|process|os|env|defaults|window|globalThis|import\.meta)\.[a-zA-Z_][a-zA-Z0-9_.]*|[a-z_][a-zA-Z_]*\.[a-z_][a-zA-Z_.]*)\($/u
const CODE_REF_CALL_FULL_RE = /^(?:(?:config|options|opts|settings|params|props|state|ctx|this|self|req|res|process|os|env|defaults|window|globalThis|import\.meta)\.[a-zA-Z_][a-zA-Z0-9_.]*|[a-z_][a-zA-Z_]*\.[a-z_][a-zA-Z_.]*)\(\)$/u
const CODE_REF_SECRET_LOOK_RE = /\d{3,}|(?=[A-Za-z_]*[A-Za-z])(?=(?:[^0-9]*[0-9]){2,})[A-Za-z0-9_]{8,}|(?:super|my|our|real)[_-]?(?:secret|pass(?:word|wd)?|token)\w*|secret[_-]?(?:key|val)\w*|secret\d+|pass(?:word|wd)?\d+|token\d+/iu
const CODE_REF_PASCAL_SECRET_RE = /^[A-Z][a-z]+(?:[A-Z][a-z]+){2,}$/u
function hasSecretCodeSegment(expr) {
  const parts = expr.split('.')
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]
    if (CODE_REF_SECRET_LOOK_RE.test(seg) || CODE_REF_PASCAL_SECRET_RE.test(seg)) return true
    if (seg.length >= 10 && /[a-z]/u.test(seg) && /[A-Z]/u.test(seg) && /[0-9]/u.test(seg)) return true
  }
  return false
}
function isCodeRefValue(value, nextChar) {
  if (CODE_REF_PROP_RE.test(value)) return !hasSecretCodeSegment(value)
  if (CODE_REF_CALL_FULL_RE.test(value) || (CODE_REF_CALL_PREFIX_RE.test(value) && nextChar === ')')) {
    return !hasSecretCodeSegment(value.slice(0, value.indexOf('(')))
  }
  if (value === 'process.env[' && (nextChar === "'" || nextChar === '"')) return true
  return false
}

/**
 * Bearer 后面这些词只是说明文字（“Bearer authentication”），不是令牌本身。
 * 纯字母令牌仍然要遮；这里只排除完整的英文说明词。
 */
const BEARER_PROSE = new Set([
  'authentication', 'authorization', 'token', 'tokens', 'header', 'headers', 'scheme',
  'credential', 'credentials', 'auth', 'access', 'prefix', 'format', 'required', 'invalid', 'expired', 'refresh',
])

/** Set-Cookie / Cookie 标准属性名（不是凭据值）。 */
const COOKIE_STANDARD_ATTRS = new Set([
  'domain', 'path', 'expires', 'max-age', 'samesite', 'priority', 'partitioned', 'secure', 'httponly', 'version',
])

const REDACTION_RULES = [
  // PEM 私钥块（RSA / EC / OPENSSH / PKCS#8 …）。没有 END 行时遮到文本末尾。
  [/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]* )?PRIVATE KEY-----|$)/gu, '[REDACTED_PRIVATE_KEY]'],
  // PGP ASCII armor 私钥块（-----BEGIN PGP PRIVATE KEY BLOCK-----）。同样支持缺失 END。
  [/-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/gu, '[REDACTED_PRIVATE_KEY]'],
  // PuTTY 私钥文件（PuTTY-User-Key-File-2/3）：整块到 Private-MAC，缺失时遮到文本末尾。
  [/PuTTY-User-Key-File-\d+:[\s\S]*?(?:Private-MAC:[^\r\n]*|$)/gu, '[REDACTED_PRIVATE_KEY]'],
  // 完整 JWT / 5 段 JWE（base64url）；必须排在高熵规则之前，否则只会替换中间一段。
  [/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){2,4}/gu, '[REDACTED_TOKEN]'],
  // 各平台的令牌前缀。
  [/\bsk-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_KEY]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/gu, '[REDACTED_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu, '[REDACTED_TOKEN]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, '[REDACTED_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/gu, '[REDACTED_KEY]'],
  [/\bya29\.[A-Za-z0-9._-]{20,}/gu, '[REDACTED_TOKEN]'],
  [/\bhf_[A-Za-z0-9]{24,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bnpm_[A-Za-z0-9]{30,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bwhsec_[A-Za-z0-9]{20,}\b/gu, '[REDACTED_KEY]'],
  [/\bhvs\.[A-Za-z0-9_-]{20,}\b/gu, '[REDACTED_TOKEN]'],
  // Slack / Discord / Telegram webhook URL 含嵌入式凭据，不因 isPartOfUrlOrPath 漏遮。
  [/\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{16,}/gu, '[REDACTED_WEBHOOK]'],
  [/\bhttps:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{16,}/gu, '[REDACTED_WEBHOOK]'],
  [/\bhttps:\/\/api\.telegram\.org\/bot\d+:[A-Za-z0-9_-]{20,}/gu, 'https://api.telegram.org/bot[REDACTED]'],
  // URL 查询参数中的签名/令牌/密钥（遇 & / # / 中文标点 / Markdown 括号 / 引号停止，幂等）。
  [
    /([?&](sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|token|key|api[_-]?key|access[_-]?token|auth|secret|sas|session_id|jwt)=)([^&#\s"'`<>()[\]{},;，。！？、；：（）【】\u3400-\u9fff]{6,})/giu,
    (match, prefix, paramName, value) => {
      if (value === '[REDACTED]' || NOT_A_SECRET_VALUE.test(value)) return null
      const lowerParam = String(paramName).toLowerCase()
      if (lowerParam === 'key' || lowerParam === 'auth') {
        const hasMix = /[A-Za-z]/u.test(value) && /[0-9]/u.test(value)
        if (!hasMix && value.length < 10) return null
        if (!/[0-9+/=]/u.test(value) && /^[a-z]+(?:[._-][a-z]+)+$/u.test(value)) return null
      }
      return `${prefix}[REDACTED]`
    },
  ],
  // URL / 数据库连接串中的 Basic Auth 凭据（支持密码中含未编码 `@` / `/` / `?` / `#`、IPv6 `[::1]`、下划线主机及 JSON/引号结尾，限长防 ReDoS）。
  [
    /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{1,15}:\/\/[^/\s:@]{0,64}:)([^\s"'`<>]{3,512})(@(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(?::\d+)?(?=[/?#\s"'`<>()[\]{},;，。！？、；：]|$))/gu,
    (match, prefix, secret, suffix) => (secret === '[REDACTED]' ? null : `${prefix}[REDACTED]${suffix}`),
  ],
  // HTTP Authorization: Digest / OAuth / AWS4-HMAC-SHA256 参数化凭据头（支持引号或无引号值及 1–3 层 JSON 转义引号，限长防 O(N²) ReDoS，幂等）。
  [
    /((?:\\{0,7}["'])?)\b(Authorization)\1[ \t]*[:=][ \t]*((?:\\{0,7}["'])?)(Digest|OAuth|AWS4-HMAC-SHA256)[ \t]+([^\r\n]+)/giu,
    (match, kq, key, vq, scheme, rawParams) => {
      let changed = false
      const next = rawParams.replace(
        /\b(nonce|cnonce|response|opaque|oauth_token|oauth_token_secret|oauth_signature|oauth_consumer_key|oauth_nonce|oauth_verifier|Signature|Credential)=(?:(\\{0,7}["'])(?!\[REDACTED\])((?:\\"|\\[^\r\n]|[^\\"'\r\n]){1,512}?)\2|(?!\[REDACTED\])([^\s"',;}\r\n]{1,512}))(?=[,\s\\"'\}\r\n]|$)/giu,
        (pair, k, q, qv, uv) => {
          const v = qv ?? uv
          if (!v || v === '[REDACTED]' || v.length < 1) return pair
          changed = true
          return q ? `${k}=${q}[REDACTED]${q}` : `${k}=[REDACTED]`
        },
      )
      return changed ? `${kq}${key}${kq}: ${vq}${scheme} ${next}` : null
    },
  ],
  // HTTP Authorization: Basic / Token / ApiKey / Bot / SSWS / SharedKey / Splunk 凭据头（支持 `:` 与 PowerShell `=` 及 1–3 层 JSON 转义引号，幂等）。
  [
    /((?:\\{0,7}["'])?)\b(Authorization)\1[ \t]*([:=])[ \t]*((?:\\{0,7}["'])?)(Basic|Token|Api[-_]?Key|Bot|SSWS|SharedKey|Splunk)[ \t]+((?:\\{0,7}["'])?)([^\s"',;\[\]}\\]+)(?:\6)?\4/giu,
    (match, kq, key, sep, vq, scheme, innerQ, value) => (value.length < 6 || value === '[REDACTED]' || BEARER_PROSE.has(String(value).toLowerCase()) ? null : `${kq}${key}${kq}${sep} ${vq}${scheme} [REDACTED]${vq}`),
  ],
  // HTTP Cookie / Set-Cookie 多键值头（支持 1–3 层 JSON 转义引号、双引号与单引号值）：逐项遮蔽疑似会话/鉴权 Cookie 值，放行标准属性（Domain/Path/SameSite 等），保持幂等。
  [
    /((?:\\{0,7}["'])?)\b((?:Set-)?Cookie)\1[ \t]*:[ \t]*((?:\\{0,7}["'])?)([^\r\n]+)/giu,
    (match, kq, header, vq, rawVal) => {
      let changed = false
      const next = rawVal.replace(
        /\b([A-Za-z0-9_.-]{1,48})=((?:\\{1,7}"(?:\\"|\\(?!\\*")|[^"\\\r\n]){1,512}\\{1,7}"|"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^;\r\n\s"',}\\]+))/gu,
        (pair, k, v) => {
          const cleanV = v.replace(/^\\{0,7}["']|\\{0,7}["']$/gu, '')
          if (cleanV === '[REDACTED]' || COOKIE_STANDARD_ATTRS.has(String(k).toLowerCase())) return pair
          const isSecretKey = /(?:session|sess|sid|auth|token|jwt|csrf|xsrf|key|secret|pwd|pass|cred)/iu.test(k)
          const isOpaque = cleanV.length >= 12 || (cleanV.length >= 8 && /[A-Za-z]/u.test(cleanV) && /[0-9]/u.test(cleanV))
          if (isSecretKey || isOpaque) {
            changed = true
            return `${k}=[REDACTED]`
          }
          return pair
        },
      )
      return changed ? `${kq}${header}${kq}: ${vq}${next}` : null
    },
  ],
  // Bearer 令牌（支持引号、JSON 转义引号包裹及内部转义字符、含 `:` 的复合令牌）：禁止误吞 `-a` 等 CLI 选项；纯字母令牌也要遮，说明文字不遮。
  [
    /(?<!\bauth-type[= ])\bBearer[ \t]+(?:("(?!-)((?:\\.|[^"\\\r\n]){6,512})")|'(?!-)((?:\\.|[^'\\\r\n]){6,512})'|(\\{1,7}")((?:\\{3,7}"|\\(?!").|[^"\\\r\n]){6,512})\4|(?![-'"\\])((?:\\"|[^\s"';,}\\]){6,512}))/giu,
    (match, dq, dqVal, sqVal, escQ, escVal, bareVal) => {
      const value = dqVal ?? sqVal ?? escVal ?? bareVal
      if (!value || value === '[REDACTED]' || value.startsWith('-') || BEARER_PROSE.has(String(value).toLowerCase())) return null
      return 'Bearer [REDACTED]'
    },
  ],
  // Authorization: Bearer -<leading-dash token> (safe only when explicitly preceded by Authorization header)
  [
    /(\bAuthorization\s*[:=]\s*["']?\s*Bearer[ \t]+)(-[A-Za-z0-9._~+/=-]{6,512})/giu,
    '$1[REDACTED]',
  ],
  // Shell `export TOKEN="..."` / `export MY_API_KEY=...`（限长防 O(N²) ReDoS；分别支持双引号含单引号、单引号含双引号、反引号与裸值）。
  [
    /\b(export[ \t]+(?:[A-Za-z_][A-Za-z0-9_]{0,48})?(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH)[A-Za-z0-9_]{0,32}=)(?:"((?:\\.|[^"\\\r\n]){4,512})"|'((?:\\.|[^'\\\r\n]){4,512})'|`([^`\r\n]{4,512})`|(?![`"' ])([^\s"'`;&|#]{6,}))/giu,
    (match, prefix, dqVal, sqVal, btVal, bareVal, offset, full) => {
      const isQuoted = dqVal !== undefined || sqVal !== undefined || btVal !== undefined
      const value = dqVal ?? sqVal ?? btVal ?? bareVal
      const nextChar = typeof full === 'string' ? full[offset + match.length] : ''
      const keyName = prefix.replace(/^export[ \t]+/iu, '').replace(/=$/u, '')
      if (SECRET_METADATA_SUFFIX_RE.test(keyName)) return null
      if (value === '[REDACTED]' || NOT_A_SECRET_VALUE.test(value.trim()) || (!isQuoted && isCodeRefValue(value, nextChar))) return null
      return `${prefix}[REDACTED]`
    },
  ],
  // CLI 凭据参数：curl -u/-U/--user/--proxy-user（支持组合短参数、空用户名与引号含空格密码）、curl -b/--cookie、docker/mysql/redis-cli/sshpass/htpasswd/aws configure、PowerShell ConvertTo-SecureString、Dockerfile ENV、JSON name/value（支持转义引号、多行与反序）。
  [
    /\b(curl\b(?:\\\r?\n|[^\r\n]){0,1024}?(?:-[A-Za-z]*[uU]|--(?:proxy-)?user)(?:[ \t]*|=))(?:"([^/\s:@"\r\n]{0,64}:)((?:\\.|[^"\\\r\n]){3,128})"|'([^/\s:@'\r\n]{0,64}:)((?:\\.|[^'\\\r\n]){3,128})'|("(?:\\.|[^"\\\r\n]){0,64}":|'(?:\\.|[^'\\\r\n]){0,64}':|[^/\s:@"'`]{0,64}:)(?:"((?:\\.|[^"\\\r\n]){3,128})"|'((?:\\.|[^'\\\r\n]){3,128})'|([^\s"'`]{3,128})))/giu,
    (match, prefix, dqU, dqP, sqU, sqP, bU, bDqP, bSqP, bP) => {
      const q = dqP !== undefined ? '"' : sqP !== undefined ? "'" : ''
      const pq = bDqP !== undefined ? '"' : bSqP !== undefined ? "'" : ''
      const userPart = dqU ?? sqU ?? bU
      const passPart = dqP ?? sqP ?? bDqP ?? bSqP ?? bP
      if (passPart === '[REDACTED]' || NOT_A_SECRET_VALUE.test(passPart.trim())) return null
      return `${prefix}${q}${userPart}${pq}[REDACTED]${pq}${q}`
    },
  ],
  [
    /\b(curl\b(?:\\\r?\n|[^\r\n]){0,1024}?(?:-[A-Za-z]*b|--cookie)(?:[ \t]+|=)?)(["']?)([^\r\n"']{4,256})\2/giu,
    (match, prefix, q, rawCookie) => {
      let changed = false
      const next = rawCookie.replace(/\b([A-Za-z0-9_.-]{1,48})=([^;\r\n\s"']+)/gu, (pair, k, v) => {
        if (v === '[REDACTED]' || COOKIE_STANDARD_ATTRS.has(String(k).toLowerCase())) return pair
        if (/(?:session|sess|sid|auth|token|jwt|csrf|xsrf|key|secret|pwd|pass|cred)/iu.test(k) || v.length >= 16) {
          changed = true
          return `${k}=[REDACTED]`
        }
        return pair
      })
      return changed ? `${prefix}${q}${next}${q}` : null
    },
  ],
  [
    /\b((?:docker[ \t]+login|mysql|redis-cli|sshpass)\b[^\r\n]{0,512}?(?:-p|--password|--pass|-a)(?:[ \t]+|=))(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})'|([^\s"'`;|&]{4,256}))/giu,
    (match, prefix, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val) || val.startsWith('-')) return null
      return `${prefix}[REDACTED]`
    },
  ],
  // docker login -p<pass> / mysql -p<pass> / sshpass -p<pass> / redis-cli -a<pass>（短参数与密码紧贴无空格）
  [
    /\b((?:docker[ \t]+login|mysql|sshpass)\b[^\r\n]{0,512}?[ \t]-p|redis-cli\b[^\r\n]{0,512}?[ \t]-a)(?![ \t=-])(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})'|([^\s"'`;|&]{4,256}))/giu,
    (match, prefix, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return null
      return `${prefix}[REDACTED]`
    },
  ],
  // htpasswd -b <file> <user> <pass> & aws configure set aws_secret_access_key <val>
  [
    /\b(htpasswd\b[^\r\n]{0,120}?-[A-Za-z]*b[A-Za-z]*[ \t]+\S+[ \t]+\S+[ \t]+)(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})'|([^\s"'`;|&]{4,256}))/giu,
    (match, prefix, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return null
      return `${prefix}[REDACTED]`
    },
  ],
  [
    /\b(aws[ \t]+configure[ \t]+set[ \t]+(?:aws_secret_access_key|aws_session_token)[ \t]+)(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})'|([^\s"'`;|&]{4,256}))/giu,
    (match, prefix, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return null
      return `${prefix}[REDACTED]`
    },
  ],
  [
    /\b(ConvertTo-SecureString(?:[ \t]|`\r?\n)+(?:(?:-(?:String|AsPlainText|Force))(?:[ \t:]|`\r?\n)+){0,4})(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})'|([^\s"'`;|&-][^\s"'`;|&]{3,255}))/giu,
    (match, prefix, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return null
      return `${prefix}"[REDACTED]"`
    },
  ],
  [
    /(\(?)(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})')(\)?[ \t]*\|[ \t]*ConvertTo-SecureString\b)/giu,
    (match, openP, dq, sq, suffix) => {
      const val = dq ?? sq
      if (val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return null
      return `${openP}"[REDACTED]"${suffix}`
    },
  ],
  // curl --oauth2-bearer / wget --(http-|proxy-)password / httpie -a|--auth（区分大小写 -a vs -A，支持无空格 -auser:pass 与多项重复）
  [
    /\b(curl\b(?:\\\r?\n|[^\r\n]){0,1024}?--oauth2-bearer(?:[ \t]+|=)|wget\b[^\r\n]{0,512}?--(?:http-|proxy-)?password(?:[ \t]+|=)|(?:https?(?:ie)?|HTTPS?(?:IE)?)\b[^\r\n]{0,512}?[ \t]+(?:--auth(?:[ \t]+|=)|-a[ \t]*))(?:"([^":\r\n]{0,64}:)?((?:\\.|[^"\\\r\n]){4,256})"|'([^':\r\n]{0,64}:)?((?:\\.|[^'\\\r\n]){4,256})'|([^\s"'`;|&:]{0,64}:)?([^\s"'`;|&]{4,256}))/gu,
    (match, prefix, dqU, dqP, sqU, sqP, bU, bP) => {
      const user = dqU ?? sqU ?? bU ?? ''
      const val = dqP ?? sqP ?? bP
      if (!val || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val) || val.startsWith('-')) return null
      return `${prefix}${user}[REDACTED]`
    },
  ],
  // PowerShell PSCredential/NetworkCredential(user, pass) / -Token / -Password / -AccountPassword / ConvertFrom-SecureString -Key / splatting (支持多行)
  [
    /(\b(?:PSCredential|NetworkCredential)\s*\(\s*(?:"[^"\r\n]{0,64}"|'[^'\r\n]{0,64}'|[^,\r\n)]{1,64})\s*,\s*|\b(?:Invoke-(?:RestMethod|WebRequest)|Connect-(?:AzAccount|MgGraph|ExchangeOnline))\b[^\r\n]{0,256}?-(?:Token|Password|AccountPassword)[ \t:]+|\bConvertFrom-SecureString\b[^\r\n]{0,256}?-Key[ \t:]+|@\{[^}]{0,256}?\b(?:String|Password)\s*=\s*)(?:"((?:\\.|[^"\\\r\n]){4,256})"|'((?:\\.|[^'\\\r\n]){4,256})'|([^\s"',;}\r\n)]{6,256}))/giu,
    (match, prefix, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (!val || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val) || /^\$[A-Za-z_]/u.test(val) || val.startsWith('(') || val.startsWith('[')) return null
      return `${prefix}"[REDACTED]"`
    },
  ],
  [
    new RegExp(`^([ \\t]*ENV[ \\t]+([A-Za-z0-9_]{0,48}${SECRET_NAME}[A-Za-z0-9_]{0,32})[ \\t]+)(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})'|([^\\s#\\r\\n]{4,256}))`, 'gimu'),
    (match, prefix, keyName, dq, sq, bare) => {
      const val = dq ?? sq ?? bare
      if (SECRET_METADATA_SUFFIX_RE.test(keyName) || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return null
      return `${prefix}[REDACTED]`
    },
  ],
  [
    new RegExp(`(\\{(?:[^{}]{0,256},)?\\s*(\\\\{0,7}")(?:name|key)\\2\\s*:\\s*\\2([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET))[A-Za-z0-9_-]{0,32})\\2\\s*(?:,[^{}]{0,256})?,\\s*\\2value\\2\\s*:\\s*)\\2((?:\\\\{3,7}"|\\\\(?!").|[^"\\\\\\r\\n]){4,256}?)\\2(?=[\\s,}\\]\\r\\n]|$)`, 'giu'),
    (match, prefix, q, keyName, val) => (SECRET_METADATA_SUFFIX_RE.test(keyName) || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val) ? null : `${prefix}${q}[REDACTED]${q}`),
  ],
  [
    new RegExp(`(\\{(?:[^{}]{0,256},)?\\s*(\\\\{0,7}")value\\2\\s*:\\s*)\\2((?:\\\\{3,7}"|\\\\(?!").|[^"\\\\\\r\\n]){4,256}?)\\2(\\s*(?:,[^{}]{0,256})?,\\s*\\2(?:name|key)\\2\\s*:\\s*\\2([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET))[A-Za-z0-9_-]{0,32})\\2\\s*(?:,[^{}]{0,256})?\\})`, 'giu'),
    (match, prefix, q, val, suffix, keyName) => (SECRET_METADATA_SUFFIX_RE.test(keyName) || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val) ? null : `${prefix}${q}[REDACTED]${q}${suffix}`),
  ],
  // 环境变量读取中的硬编码默认回退密文（支持 setdefault、尾逗号、b/r/f 前缀、key=、可选括号/换行、.strip()/.trim() 与 LHS 秘密名；跳过元数据后缀）。
  [
    new RegExp(`((?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,48}${SECRET_NAME}[A-Za-z0-9_-]{0,32})[ \\t]*[:=][ \\t]*(?:\\(\\s*)?)?(os\\.environ\\.(?:get|setdefault)|os\\.getenv)\\s*\\(\\s*(?:key\\s*=\\s*)?((?:["'][A-Za-z0-9_.-]{1,80}["']|[A-Za-z_][A-Za-z0-9_.]{0,80}))\\s*,\\s*(?:default\\s*=\\s*)?(?:\\(\\s*)?(?:[brfuBRFU]{0,2})(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})')(?:\\s*\\))?\\s*,?\\s*\\)`, 'giu'),
    (match, lhs, lhsName, fn, envKey, dqVal, sqVal) => {
      if (lhsName && SECRET_METADATA_SUFFIX_RE.test(lhsName)) return null
      const value = dqVal ?? sqVal
      const trimmed = value.trim()
      if (trimmed === '[REDACTED]' || NOT_A_SECRET_VALUE.test(trimmed)) return null
      if (!lhs && !/(?:TOKEN|KEY|SECRET|PASS|PWD|CRED|AUTH|DSN|URI)/iu.test(envKey)) return null
      return `${lhs ?? ''}${fn}(${envKey}, [REDACTED])`
    },
  ],
  [
    new RegExp(`((?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,48}${SECRET_NAME}[A-Za-z0-9_-]{0,32})[ \\t]*[:=][ \\t]*(?:\\(\\s*)?)?(os\\.environ\\.get\\s*\\([^)\\r\\n]{1,120}\\)|os\\.getenv\\s*\\([^)\\r\\n]{1,120}\\)|os\\.environ\\s*\\[[^\\]\\r\\n]{1,120}\\])((?:\\.(?:strip|lstrip|rstrip)\\(\\))?)\\s+(or|if\\s+[^\\r\\n]{1,64}\\s+else)\\s+(?:\\(\\s*)?(?:[brfuBRFU]{0,2})(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})')(?:\\s*\\))?`, 'giu'),
    (match, lhs, lhsName, envExpr, chain, op, dqVal, sqVal) => {
      if (lhsName && SECRET_METADATA_SUFFIX_RE.test(lhsName)) return null
      const value = dqVal ?? sqVal
      const trimmed = value.trim()
      if (trimmed === '[REDACTED]' || NOT_A_SECRET_VALUE.test(trimmed)) return null
      if (!lhs && !/(?:TOKEN|KEY|SECRET|PASS|PWD|CRED|AUTH|DSN|URI)/iu.test(envExpr)) return null
      return `${lhs ?? ''}${envExpr}${chain ?? ''} ${op} [REDACTED]`
    },
  ],
  [
    new RegExp(`((?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,48}${SECRET_NAME}[A-Za-z0-9_-]{0,32})[ \\t]*[:=][ \\t]*(?:\\(\\s*)?)?((?:(?:process\\.env|import\\.meta\\.env|Bun\\.env|env)(?:\\??\\.[A-Za-z0-9_]{1,80}|(?:\\?\\.)?\\[\\s*["'][A-Za-z0-9_.-]{1,80}["']\\s*\\])|(?:Deno\\.env|config|settings|opts|options)\\??\\.get\\??\\(\\s*["'][A-Za-z0-9_.-]{1,80}["']\\s*\\)|(?:this\\.config|config|settings|opts|options)(?:\\??\\.[A-Za-z0-9_]{1,32}|(?:\\?\\.)?\\[\\s*["'][A-Za-z0-9_.-]{1,48}["']\\s*\\]){0,6})(?:\\??\\.trim\\(\\))?)\\s*(\\|\\||\\?\\?)\\s*(?:\\(\\s*)?(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})'|\`([^\`\\r\\n]{4,256})\`)(?:\\s*\\))?`, 'giu'),
    (match, lhs, lhsName, envExpr, op, dqVal, sqVal, btVal) => {
      if (lhsName && SECRET_METADATA_SUFFIX_RE.test(lhsName)) return null
      if (!lhs && !/(?:TOKEN|KEY|SECRET|PASS|PWD|CRED|AUTH|DSN|URI)/iu.test(envExpr)) return null
      const value = dqVal ?? sqVal ?? btVal
      const trimmed = value.trim()
      if (trimmed === '[REDACTED]' || NOT_A_SECRET_VALUE.test(trimmed)) return null
      return `${lhs ?? ''}${envExpr} ${op} [REDACTED]`
    },
  ],
  // JS/TS 解构默认回退密文（支持单行与多行）：`const { API_KEY: k = "secret" } = process.env`
  [
    new RegExp(`(\\{[\\s\\S]{0,240}?\\b([A-Za-z0-9_]{0,48}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET))[A-Za-z0-9_]{0,32})(?:\\s*:\\s*[A-Za-z_$][A-Za-z0-9_$]{0,40})?\\s*=\\s*)(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})'|\`([^\`\\r\\n]{4,256})\`)(?=[\\s\\S]{0,240}?\\}\\s*=\\s*(?:process\\.env|import\\.meta\\.env|Bun\\.env|env|config|settings|opts|options)\\b)`, 'giu'),
    (match, prefix, keyName, dqVal, sqVal, btVal) => {
      if (SECRET_METADATA_SUFFIX_RE.test(keyName)) return null
      const value = dqVal ?? sqVal ?? btVal
      const trimmed = value.trim()
      if (trimmed === '[REDACTED]' || NOT_A_SECRET_VALUE.test(trimmed)) return null
      return `${prefix}[REDACTED]`
    },
  ],
  // 独立 `.env` / INI / YAML `key: val` / 行内 shell `run: API_KEY=s3#ret&1 cmd` 未加引号秘密赋值（允许密码含 `#`/`&`/`?`/`;`/`,`；行内命令前缀要求 `=` 紧贴且放行代码引用）。
  [
    new RegExp(`^([ \\t]*(?:export[ \\t]+|run:[ \\t]+(?:env[ \\t]+)?|env[ \\t]+|-[ \\t]+)?([A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32}))([ \\t]*[:=][ \\t]*)(?!["'\`])([^\\s\\r\\n]{4,256})(?=[ \\t]+#|[ \\t]+\\S|[ \\t]*$)`, 'gimu'),
    (match, lhs, name, eqPart, value, offset, full) => {
      if (SECRET_METADATA_SUFFIX_RE.test(name)) return null
      const restOfLine = typeof full === 'string' ? full.slice(offset + match.length) : ''
      const followedByCmd = /^[ \t]+[^#\r\n]/u.test(restOfLine)
      // YAML `key: val` must end at EOL or ` # comment`; inline shell `KEY=val cmd` never has spaces around `=`.
      if (eqPart.includes(':') && followedByCmd) return null
      if (followedByCmd && /[ \t]/u.test(eqPart)) return null
      const bareNoSemi = value.replace(/[;,]$/u, '')
      if (value === '[REDACTED]' || NOT_A_SECRET_VALUE.test(value) || isCodeRefValue(value, '') || isCodeRefValue(bareNoSemi, '')) return null
      if (/^pwd$/iu.test(name) && /^(?:\/|\.{1,2}\/|~|[A-Za-z]:\\)/u.test(value)) return null
      return `${lhs}${eqPart}[REDACTED]`
    },
  ],
  // 引号/反引号/中文弯引号/Rust r#""#/r##""##/Go const typed :=/TS&Py 联合类型注解包裹的秘密赋值
  [
    new RegExp(`(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32}(?:["']?\\])?)["'“”‘’\`]?[ \\t]*(?::=|:[ \\t]*&?[A-Za-z_][A-Za-z0-9_<>.\\[\\]| ]{0,48}[ \\t]*=|(?<=[ \\t])(?:string|str|bytes|&str|String|let|const)[ \\t]*=|[:=：＝\uFE55]|是|为)[ \\t]*(?:r(#{1,4})"(.*?)"\\2|[brfuBRFU]{0,2}(?:"""|''')([^\\r\\n]{4,512}?)(?:"""|''')|[brfuBRFU]{0,2}"((?:\\\\.|[^"\\\\\\r\\n]){4,512})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,512})'|\`([^\`\\r\\n]{4,512})\`|“([^”\\r\\n]{4,512})”|‘([^’\\r\\n]{4,512})’)`, 'giu'),
    (match, name, _hashes, rustRaw, tripleVal, dqVal, sqVal, btVal, cnDqVal, cnSqVal) => {
      if (SECRET_METADATA_SUFFIX_RE.test(name) || STRUCTURAL_TOKEN_KEY_RE.test(name)) return null
      const value = rustRaw ?? tripleVal ?? dqVal ?? sqVal ?? btVal ?? cnDqVal ?? cnSqVal
      if (!value || value.length < 4) return null
      const trimmed = value.trim()
      const isCamelTokenKeyIdent = /(?:Token|Key)$/u.test(name) && /^[a-z]/u.test(trimmed) && looksLikeIdentifier(trimmed)
      if (trimmed === '[REDACTED]' || NOT_A_SECRET_VALUE.test(trimmed) || isCamelTokenKeyIdent) return null
      if (/^pwd$/iu.test(name) && /^(?:\/|\.{1,2}\/|~|[A-Za-z]:\\)/u.test(trimmed)) return null
      return `${name}=[REDACTED]`
    },
  ],
  // 名字 = 值（支持 JSON 引号键；引号值不豁免 isCodeRefValue；pwd 后接路径如 `/workspace/app` 不是密码）。
  [
    ASSIGNMENT_RE,
    (match, name, openQuote, value, offset, full) => {
      if (SECRET_METADATA_SUFFIX_RE.test(name) || STRUCTURAL_TOKEN_KEY_RE.test(name)) return null
      const nextChar = typeof full === 'string' ? full[offset + match.length] : ''
      const isCamelTokenKeyIdent = /(?:Token|Key)$/u.test(name) && /^[a-z]/u.test(value) && looksLikeIdentifier(value)
      const isCleanOneArgEnvCall = (value === 'os.environ.get(' || value === 'os.getenv(') &&
        typeof full === 'string' &&
        /^\s*(?:key\s*=\s*)?(?:["'][A-Za-z0-9_.-]+["']|[A-Za-z_][A-Za-z0-9_.]*)\s*(?:,\s*(?:default\s*=\s*)?\[REDACTED\]\s*)?\)(?:\.(?:strip|lstrip|rstrip)\(\))?(?![ \t]+or\b(?!\s+\[REDACTED\]))(?![ \t]+if\b[^\r\n]{0,64}\belse\b(?!\s+\[REDACTED\]))/iu.test(full.slice(offset + match.length))
      if (NOT_A_SECRET_VALUE.test(value) || isCleanOneArgEnvCall || isCamelTokenKeyIdent || (!openQuote && isCodeRefValue(value, nextChar))) return null
      if (/^pwd$/iu.test(name) && /^(?:\/|\.{1,2}\/|~|[A-Za-z]:\\)/u.test(value)) return null
      return `${name}=[REDACTED]`
    },
  ],
  // token / cookie（含 *_token / SCREAMING_SNAKE_TOKEN / camelCaseToken / JSON 引号键）：消费闭合引号，排除结构性名称与驼峰代码标识符。
  [
    /(?<![A-Za-z0-9])((?:(?:[A-Za-z0-9_-]{1,32}[_-])?(?:token|cookie)|(?:[A-Z0-9_]{1,32}_)?(?:TOKEN|COOKIE)|[a-z][a-z0-9]{1,24}(?:Token|Cookie)))\b["'“”‘’`]?[ \t]*[:=：＝][ \t]*(["']?)((?:(?=[^\s"',;&?#()]*[A-Za-z])(?=[^\s"',;&?#()]*[0-9])[^\s"',;&?#()]{8,}|[A-Za-z0-9_+/=.-]{16,}))\2/gu,
    (match, name, openQuote, value, offset, full) => {
      if (SECRET_METADATA_SUFFIX_RE.test(name) || STRUCTURAL_TOKEN_KEY_RE.test(name)) return null
      const nextChar = typeof full === 'string' ? full[offset + match.length] : ''
      if (NOT_A_SECRET_VALUE.test(value) || looksLikeIdentifier(value) || (!openQuote && isCodeRefValue(value, nextChar))) return null
      if (!/[0-9+/=]/u.test(value) && /^[a-z]+(?:[._-][a-z]+)+$/u.test(value)) return null
      return `${name}=[REDACTED]`
    },
  ],
  // key（含 *_key / SCREAMING_SNAKE_KEY / camelCaseKey / JSON 引号键）: 消费闭合引号，排除结构性名称、元数据后缀与驼峰代码标识符。
  [
    /(?<![A-Za-z0-9])((?:(?:[A-Za-z0-9_-]{1,32}[_-])?key|(?:[A-Z0-9_]{1,32}_)?KEY|[a-z][a-z0-9]{1,24}Key))\b["'“”‘’`]?[ \t]*[:=：＝][ \t]*(["']?)([A-Za-z0-9_+/=.-]{20,})\2/gu,
    (match, name, openQuote, value, offset, full) => {
      if (SECRET_METADATA_SUFFIX_RE.test(name) || STRUCTURAL_TOKEN_KEY_RE.test(name)) return null
      const nextChar = typeof full === 'string' ? full[offset + match.length] : ''
      if (NOT_A_SECRET_VALUE.test(value) || looksLikeIdentifier(value) || (!openQuote && isCodeRefValue(value, nextChar))) return null
      if (value.length < 24 && !(/[A-Za-z]/u.test(value) && /[0-9]/u.test(value))) return null
      if (!/[0-9+/=]/u.test(value) && /^[a-z]+(?:[._-][a-z]+)+$/u.test(value)) return null
      return `${name}=[REDACTED]`
    },
  ],
  // 邮箱，以及把 @ 写成 [at] / (at) / ＠ 的写法（负向后行 + RFC 长度上界避免 O(N²) ReDoS）。
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}\b/gu, '[REDACTED_EMAIL]'],
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}[ \t]*(?:\[at\]|\(at\)|\{at\}|＠)[ \t]*[A-Za-z0-9-]{1,63}(?:[ \t]*(?:\.|\[dot\]|\(dot\))[ \t]*[A-Za-z0-9-]{1,63}){1,8}/giu, '[REDACTED_EMAIL]'],
  // 中国大陆居民身份证号（18 位，含合法的出生日期）与手机号。前后不能紧挨字母数字，
  // 这样时间戳、哈希和编号里的数字段不会命中。
  [/(?<![A-Za-z0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![A-Za-z0-9])/gu, '[REDACTED_ID]'],
  [/(?<![A-Za-z0-9.])1[3-9]\d{9}(?![A-Za-z0-9])/gu, '[REDACTED_PHONE]'],
  // 分段写法：138 1234 5678 / 138-1234-5678（两处分隔符）。无分隔的普通编号不会被命中。
  [/(?<![A-Za-z0-9])1[3-9]\d[ -]\d{4}[ -]\d{4}(?![A-Za-z0-9])/gu, '[REDACTED_PHONE]'],
  // 主目录路径里的用户名：路径本身对预测有用，用户名没有；遇中文标点/汉字/括号即止，不吞掉后半句（大小写不敏感）。
  [
    /\b([A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)([^\\/\s:*?"<>|'"`()[\]{},;，。！？、；：（）【】\u3400-\u9fff]+)/giu,
    (match, prefix, user) => (isPlaceholderUser(user) ? null : `${prefix}[USER]`),
  ],
  [
    /((?:^|[\s"'`=(:,，：])\/(?:home|Users)\/)([^/\s"'`()[\]{},;，。！？、；：（）【】\u3400-\u9fff]+)/giu,
    (match, prefix, user) => (isPlaceholderUser(user) ? null : `${prefix}[USER]`),
  ],
  // WSL 主目录：\\wsl$\Ubuntu\home\<user>、//wsl.localhost/Ubuntu/Users/<user>（示例用占位符）。
  [
    /((?:\\\\|\/\/)wsl(?:\$|\.localhost)[\\/]+[^\\/\s]+[\\/]+(?:home|Users)[\\/]+)([^\\/\s:*?"<>|'"`()[\]{},;，。！？、；：（）【】\u3400-\u9fff]+)/gu,
    (match, prefix, user) => (isPlaceholderUser(user) ? null : `${prefix}[USER]`),
  ],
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
  const parts = candidate.split(/[-_]/u)
  if (parts.some((part) => /^[a-z]{4,}$/u.test(part) || /^[0-9]{4,}$/u.test(part))) {
    // Do not exempt prefixed/dated tokens that still carry a >=24-char mixed-case+digit random segment.
    const hasLongRandom = parts.some((part) => part.length >= 24 && /[a-z]/u.test(part) && /[A-Z]/u.test(part) && /[0-9]/u.test(part))
    if (!hasLongRandom) return false
  }
  // Skip PascalCase / camelCase code identifiers separated by `_` / `-` (e.g. Test_UserAuthFlow_V2_HandlesExpiredSession).
  const wordParts = parts.filter((part) => /^(?:[A-Z][a-z]{2,})+$/.test(part) || /^[a-z]+[A-Z][A-Za-z]+$/.test(part))
  if (wordParts.length >= 2 && candidate.replace(/[^a-z]/gu, '').length / candidate.length >= 0.55) return false
  return true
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
  const parts = candidate.split('/')
  if (parts.some((part) => /^[a-z]{4,}$/u.test(part) || /^[0-9]{4,}$/u.test(part))) {
    const highEntropy = (candidate.includes('+') || candidate.endsWith('==')) &&
      parts.filter((part) => /[a-z]/u.test(part) && /[A-Z]/u.test(part) && /[0-9]/u.test(part)).join('').length >= 24
    if (!highEntropy) return false
  }
  return true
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

/** 这个匹配是不是 URL 路径段或文件路径的一部分；查询参数/片段（`?` / `#` 之后）不算安全路径。 */
function isPartOfUrlOrPath(text, offset, length) {
  const before = text.slice(Math.max(0, offset - 512), offset)
  const urlMatch = /[A-Za-z][A-Za-z0-9+.-]*:\/\/([^\s]*)$/u.exec(before)
  if (urlMatch !== null) {
    return !/[?#]/u.test(urlMatch[1])
  }
  if (/[\\/]$/u.test(before)) return true
  if (/[A-Za-z]:[\\/]$/u.test(before)) return true
  const after = text.slice(offset + length, offset + length + 6)
  return /^(\.[A-Za-z]{2,}|[\\/])/u.test(after)
}

/** 紧跟 sha256:/sha256-/sha512-/md5:/digest/checksum/buildId 的公开摘要不应误遮。 */
function isPublicHashContext(text, offset) {
  const before = text.slice(Math.max(0, offset - 32), offset)
  return /(?:sha(?:256|512|384|1)|md5|digest|checksum|build[_-]?id|commit|etag|integrity)\s*[:=@#-]\s*["'`]?$/iu.test(before)
}

const YAML_SECRET_BLOCK_HEADER_RE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?)["'“”‘’\`]?([A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32})["'“”‘’\`]?[ \\t]*:[ \\t]*[|>](?:[1-9][-+]?|[-+]?[1-9]?)?[ \\t]*(?:#[^\\r\\n]*)?$`,
  'iu',
)
const YAML_SECRET_PLAIN_HEADER_RE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?)["'“”‘’\`]?([A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32})["'“”‘’\`]?[ \\t]*:[ \\t]*(?:#[^\\r\\n]*)?$`,
  'iu',
)
const YAML_K8S_NAME_RE = new RegExp(
  `^([ \\t]*(?:-[ \\t]+)?)["']?(?:name|key)["']?[ \\t]*:[ \\t]*["']?([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET)))(?:[A-Za-z0-9_-]{0,32})["']?[ \\t]*,?[ \\t]*(?:#[^\\r\\n]*)?$`,
  'iu',
)
const YAML_K8S_VALUE_RE = /^([ \t]*(?:-[ \t]+)?)["']?value["']?[ \t]*:[ \t]*(?:"((?:\\.|[^"\\\r\n]){1,2048})"|'((?:\\.|[^'\\\r\n]){1,2048})'|([^\r\n]+?))[ \t]*(?:[ \t]+#[^\r\n]*)?$/iu
const YAML_K8S_VALUE_EMPTY_RE = /^([ \t]*(?:-[ \t]+)?)["']?value["']?[ \t]*:[ \t]*(?:#[^\r\n]*)?$/iu
const YAML_K8S_FLOW_RE = new RegExp(
  `(\\{(?:[^{}]{0,256},)?[ \\t]*["']?(?:name|key)["']?[ \\t]*:[ \\t]*["']?([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET)))(?:[A-Za-z0-9_-]{0,32})["']?[ \\t]*(?:,[^{}]{0,256})?,[ \\t]*["']?value["']?[ \\t]*:[ \\t]*)("(?:\\\\.|[^"\\\\\\r\\n]){4,2048}"|'(?:''|[^'\\r\\n]){4,2048}'|[^,}\\r\\n]{4,2048})`,
  'giu',
)
const YAML_K8S_FLOW_REV_RE = new RegExp(
  `(\\{(?:[^{}]{0,256},)?[ \\t]*["']?value["']?[ \\t]*:[ \\t]*)("(?:\\\\.|[^"\\\\\\r\\n]){4,2048}"|'(?:''|[^'\\r\\n]){4,2048}'|[^,}\\r\\n]{4,2048})([ \\t]*(?:,[^{}]{0,256})?,[ \\t]*["']?(?:name|key)["']?[ \\t]*:[ \\t]*["']?([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET)))(?:[A-Za-z0-9_-]{0,32})["']?[ \\t]*(?:,[^{}]{0,256})?\\})`,
  'giu',
)
const YAML_K8S_VALUE_BLOCK_RE = /^([ \t]*(?:-[ \t]+)?)["']?value["']?[ \t]*:[ \t]*[|>](?:[1-9][-+]?|[-+]?[1-9]?)?[ \t]*(?:#[^\r\n]*)?$/iu
const SAFE_CMD_CHARS_RE = /^[A-Za-z0-9_.:/@ =-]+$/u
const UNSAFE_EQ_FLAG_RE = /(?:^|\s)(?!--(?:grep|filter|test-name-pattern|testPathPattern|runInBand|bail|name)=)[A-Za-z0-9_.-]*=/iu
export const ABSOLUTE_PATH_RE = /^(?:[\\/~]|[A-Za-z]:[\\/])/u
export const SAFE_TEST_CMD_ALLOW_RE = /^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|lint|build|typecheck|verify)(?::(?:unit|e2e|lint|typecheck|check|build|all|ci|smoke))?(?:\s|$)|npx\s+(?:(?:jest|vitest|mocha|tsc|eslint)(?:\s|$)|playwright\s+test(?:\s|$))|(?:uv|poetry)\s+run\s+pytest(?:\s|$)|(?:jest|vitest|pytest|tsc|eslint|ruff|mypy|playwright\s+test)(?:\s|$)|python3?\s+-m\s+(?:unittest|pytest)(?:\s|$)|go\s+test(?:\s|$)|cargo\s+(?:test|check)(?:\s|$)|dotnet\s+test(?:\s|$)|mvn\s+test(?:\s|$)|gradle\s+test(?:\s|$)|deno\s+test(?:\s|$)|swift\s+test(?:\s|$)|flutter\s+test(?:\s|$)|rspec(?:\s|$)|phpunit(?:\s|$)|ctest(?:\s|$)|node\s+--test(?:\s|$)|make\s+(?:test|check)$)/iu
export const UNSAFE_CMD_SUBCMD_RE = /(?<![a-z0-9])(?:publish|deploy|uninstall|rm|delete|push|merge|reset|exec|release|migrate|destroy|purge|drop|wipe|ship|rollback|revert|install|force|prod|toolexec|vettool|experimental-[a-z-]+|test-reporter(?:-destination)?|userconfig|globalconfig|node-options|ignore-scripts|setupfiles|setupfilesafterenv|setup-files|module-name-mapper|init-script|format|formatter|updateSnapshot|update-snapshots|override-ini|confcutdir|allow-all|unstable-ffi|rulesdir|plugins?|eval|chmod|chown|curl|wget|bash|sh|pwsh|sudo|preload|global-?setup|global-?teardown|resolver|environment|test-?environment|output-?file|outFile|outDir|tsBuildInfoFile|output|overlay|modfile|logger|test-adapter-path|env-?file|config-?file|config-env|cov-config|parser|reporters?|runner|transform|snapshot-?resolver|watch-?plugins|projects|pool|inspect(?:-[a-z-]+)?|openssl-config|manifest-path|settings-file|project-dir|include-build|gradle-user-home|global-settings|makefile|directory|rootdir|pyargs|import-map|fix-only|add-noqa|coverprofile|outputdir|tags|preset|testsequencer|testresultsprocessor|dependencyextractor|testrunner|python-executable|bootstrap|prepend|options|include-dir|root|log-file|junitxml|basetemp|redirect-warnings|toolchains?|diag|scan|unsafe-fixes|gccgoflags|ldflags|gcflags|asmflags|workspaces|yarn-path|node-gyp|shell(?:-emulator)?|foreground-scripts|registry|configuration|extensions|script|build-and-test|test-action|submit|v8-flags|custom-typeshed-dir|shadow-file|spec|tsconfig|stdin-filename|package-path|config-path|security-path|build-snapshot|cpu-prof|heap-prof|watch|pdb|cache-clear|test-dir|filter|store-dir|cache|logs-dir|target-dir|out-dir|bin|example|memprofile|mutexprofile|out|log-junit|coverage-html|junit-xml)(?![a-z0-9])|https?:|(?:^|\s)(?:-e|--eval|-r|--require|--import|--loader|-c|--config|--fix|--script-shell|--prefix|--env|-f|-p|-C|--dir|--cwd|--workspace|-w|--rule|--project|--settings|--build-file|-A|--allow-[a-z-]+|--file|--format|-I|-t|-o|-S|-T|-D|-W|-gs)(?:=|\s|$)|\b(?:vitest|jest|npm|pnpm|yarn|bun)\b[^\r\n]*\s(?:-u|--update)(?:\s|$)|\btsc\b[^\r\n]*\s(?:-b|--build)(?:\s|$)|(?:^|\s)-[prcfIsbCZotSTDW]\S+|\bmvn\s+test\b[^\r\n]*\s-(?:s|f|l)\S*|\bgradle\s+test\b[^\r\n]*\s-(?:b|g)\S*|\bcargo\s+test\b[^\r\n]*\s-Z\S*|\bdotnet\s+test\b[^\r\n]*\s-[las]\b|\bunittest\s+discover\b[^\r\n]*\s-s\b|\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+test\s+@/iu
const PLACEHOLDER_VALUE_RE = /\[REDACTED(?:_[A-Z]+)?\]|\[USER\]/u
export function isSafeCmdEntity(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 64) return false
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return false
  if (trimmed.includes('..') || !SAFE_CMD_CHARS_RE.test(trimmed) || (trimmed.includes('=') && UNSAFE_EQ_FLAG_RE.test(trimmed))) return false
  // Check EVERY whitespace token against ABSOLUTE_PATH_RE so args like `-toolexec /tmp/x` are blocked.
  const tokens = trimmed.split(/\s+/u)
  for (let i = 0; i < tokens.length; i += 1) {
    if (ABSOLUTE_PATH_RE.test(tokens[i])) return false
  }
  if (!SAFE_TEST_CMD_ALLOW_RE.test(trimmed) || UNSAFE_CMD_SUBCMD_RE.test(trimmed)) return false
  if (isHighImpactSuggestion(trimmed)) return false
  return redactSecrets(trimmed).redactions === 0
}

const YAML_FAST_TRIGGER_RE = new RegExp(`(?:${SECRET_NAME}|\\bvalue\\b)`, 'iu')
const REDACT_PREFIX_FAST_RE = /(?:eyJ|sk-|_live_|_test_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|A(?:KIA|SIA)|AIza|ya29\.|hf_|npm_|whsec_|hvs\.)/
const REDACT_AUTH_COOKIE_FAST_RE = /authorization|cookie|bearer/iu
const REDACT_CLI_FAST_RE = /@\{|\b(?:export|curl|wget|https?(?:ie)?|docker|mysql|redis-cli|sshpass|htpasswd|aws|convert(?:to|from)-securestring|pscredential|networkcredential|invoke-(?:restmethod|webrequest)|connect-(?:azaccount|mggraph|exchangeonline)|env)\b/iu
const REDACT_JSON_VALUE_FAST_RE = /\\{0,7}["']value\\{0,7}["']/iu
const REDACT_ENV_FALLBACK_FAST_RE = /environ|getenv|\.env|\b(?:config|env|settings|opts|options|props|params|ctx|defaults)\b/iu
const REDACT_ASSIGN_SEP_FAST_RE = /[:=：＝\uFE55是为]/u
const REDACT_ASSIGN_KW_FAST_RE = /key|secret|pass|pwd|cred|token|cookie|密码|口令|密钥|秘钥|令牌/iu
const REDACT_EMAIL_OBF_FAST_RE = /＠|[\[\(\{]at[\]\)\}]/iu
const REDACT_HOME_PATH_FAST_RE = /(?:users|\/home\/|documents and settings|wsl)/iu
const REDACT_HEREDOC_OR_TRIPLE_RE = /(?:<<[-~]?\s*['"]?[A-Za-z_][\w-]*['"]?|[rbufRBUF]{0,2}(?:"""|'''))/
const REDACT_DIGIT3_FAST_RE = /\d{3}/
const REDACT_LOWER_RE = /[a-z]/
const REDACT_UPPER_RE = /[A-Z]/
const REDACT_DIGIT_RE = /[0-9]/
const REDACT_HEX_ALPHA_RE = /[a-fA-F]/

/**
 * Zero-leak SHA-256 content-addressed LRU for redactSecrets:
 * - Never retains raw unredacted text in Map keys (SHA-256 digest only).
 * - Stores { clean: true } (0 text bytes) when redactions === 0.
 * - Stores { text: redactedOutput, redactions } (already redacted only) when redactions > 0.
 */
const MAX_REDACT_CACHE = 512
const MAX_REDACT_CACHE_BYTES = 4 * 1024 * 1024
const REDACT_CACHE = new Map()
let redactCacheBytes = 0

/** Clear module-level SHA-256 redaction & constraint LRU caches on plugin dispose (zero stale RAM retention). */
export function clearContextCaches() {
  REDACT_CACHE.clear()
  redactCacheBytes = 0
  CONSTRAINT_USER_CACHE.clear()
}

function redactCacheGet(hash) {
  const entry = REDACT_CACHE.get(hash)
  if (entry === undefined) return undefined
  REDACT_CACHE.delete(hash)
  REDACT_CACHE.set(hash, entry)
  return entry
}

function redactCacheSet(hash, entry) {
  const entryBytes = entry.clean === true ? 0 : entry.text.length * 2
  if (entryBytes > 512 * 1024) return
  const existing = REDACT_CACHE.get(hash)
  if (existing !== undefined) {
    redactCacheBytes -= existing.clean === true ? 0 : existing.text.length * 2
    REDACT_CACHE.delete(hash)
  }
  while (REDACT_CACHE.size >= MAX_REDACT_CACHE || (redactCacheBytes + entryBytes > MAX_REDACT_CACHE_BYTES && REDACT_CACHE.size > 0)) {
    const oldestKey = REDACT_CACHE.keys().next().value
    const oldest = REDACT_CACHE.get(oldestKey)
    redactCacheBytes -= oldest?.clean === true ? 0 : (oldest?.text?.length ?? 0) * 2
    REDACT_CACHE.delete(oldestKey)
  }
  REDACT_CACHE.set(hash, entry)
  redactCacheBytes += entryBytes
}

/** Pre-computed group index ranges matching REDACTION_RULES exactly (0-based inclusive). */
const RULE_GROUP_PEM = [0, 2]          // PEM, PGP, PuTTY
const RULE_GROUP_PREFIXES = [3, 16]    // JWT + 13 platform prefixes
const RULE_GROUP_WEBHOOKS = [17, 19]   // Slack, Discord, Telegram
const RULE_GROUP_QUERY = [20, 20]      // URL query params
const RULE_GROUP_BASIC_URL = [21, 21]  // Basic auth URL
const RULE_GROUP_AUTH_HDR = [22, 26]   // Authorization Digest/Basic/Cookie/Bearer/Auth-Bearer-dash
const RULE_GROUP_EXPORT = [27, 27]     // Shell export
const RULE_GROUP_CLI = [28, 38]        // curl/wget/httpie/docker/mysql/htpasswd/aws/PS(+pipeline/PSCredential)/ENV
const RULE_GROUP_JSON_NV = [39, 40]    // JSON name/value pairs
const RULE_GROUP_ENV_FB = [41, 44]     // os.environ / process.env / Deno.env / config / destructuring
const RULE_GROUP_ENV_LINE = [45, 45]   // .env / INI / inline shell
const RULE_GROUP_ASSIGN = [46, 49]     // quoted assign, assign, token/cookie, key
const RULE_GROUP_EMAIL = [50, 50]      // standard email
const RULE_GROUP_EMAIL_OBF = [51, 51]  // obfuscated email
const RULE_GROUP_ID_PHONE = [52, 54]   // CN ID & phone numbers
const RULE_GROUP_HOME_PATH = [55, 57]  // Windows/Unix/WSL home paths

const MULTILINE_HEREDOC_HEADER_RE = new RegExp(
  `^([ \\t]*["']?[A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32}["']?[ \\t]*[:=][ \\t]*)(<<[-~]?[ \\t]*['"]?([A-Za-z_][\\w-]*)['"]?|[rbufRBUF]{0,2}("""|'''))(?:[ \\t]*(?:#[^\\r\\n]*)?$|[^\\r\\n]{1,256}$)`,
  'iu',
)

/** Redact Terraform/HCL/shell heredoc (`password = <<~EOF ... EOF`) and triple-quoted (`"""..."""` / `r"""..."""` / `'''...'''`) secret blocks before single-line rules. */
function redactHeredocAndTripleBlocks(text) {
  if (!text.includes('\n') || (!text.includes('<<') && !text.includes('"""') && !text.includes("'''")) || !REDACT_HEREDOC_OR_TRIPLE_RE.test(text)) {
    return { text, redactions: 0 }
  }
  const parts = text.split(/(\r?\n)/)
  const lines = []
  const seps = []
  for (let i = 0; i < parts.length; i += 2) {
    lines.push(parts[i])
    seps.push(parts[i + 1] ?? '')
  }
  const out = []
  let redactions = 0
  let i = 0
  while (i < lines.length) {
    const m = MULTILINE_HEREDOC_HEADER_RE.exec(lines[i])
    if (m !== null) {
      const marker = m[3] ?? m[4]
      const isHeredoc = m[3] !== undefined
      let endIdx = i + 1
      let foundEnd = false
      while (endIdx < lines.length && endIdx - i <= 256) {
        const t = lines[endIdx].trim()
        const stripped = t.replace(/[ \t]+#.*$/u, '').replace(/[,);}\s]+$/u, '').trim()
        if (isHeredoc) {
          if (stripped === marker) { foundEnd = true; break }
        } else if ((stripped === marker || stripped.endsWith(marker)) && !/[:=]/u.test(stripped.slice(0, stripped.length - marker.length).replace(/={1,2}$/u, ''))) {
          foundEnd = true
          break
        }
        endIdx += 1
      }
      if (foundEnd) {
        redactions += 1
        out.push(`${m[1]}[REDACTED]${seps[endIdx]}`)
        i = endIdx + 1
        continue
      }
    }
    out.push(lines[i] + seps[i])
    i += 1
  }
  return { text: out.join(''), redactions }
}

const JSON_NESTED_NV_RE = new RegExp(
  `((\\\\{0,7}["'])(?:name|key)\\2\\s*:\\s*\\2([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET))[A-Za-z0-9_-]{0,32})\\2\\s*(?:,[^{}]{0,512})?,\\s*\\2value\\2\\s*:\\s*)\\2((?:\\\\{3,7}["']|\\\\(?!["']).|[^"'\\\\\\r\\n]){4,256}?)\\2(?=[\\s,}\\]\\r\\n]|$)`,
  'giu',
)
const JSON_NESTED_NV_REV_RE = new RegExp(
  `((\\\\{0,7}["'])value\\2\\s*:\\s*)\\2((?:\\\\{3,7}["']|\\\\(?!["']).|[^"'\\\\\\r\\n]){4,256}?)\\2(\\s*(?:,[^{}]{0,512})?,\\s*\\2(?:name|key)\\2\\s*:\\s*\\2([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:TOKEN|KEY|AUTH|PASS|PWD|CRED|SECRET))[A-Za-z0-9_-]{0,32})\\2)`,
  'giu',
)

/** O(N) YAML 块标量与跨行缩进纯标量密码遮蔽：支持引号键、列表项 `- db_password: |`（保留同列兄弟键）、前导空行、多行含占位首行、以及 `db_password:\n  SecretValue`。 */
function redactYamlMultilineBlocks(text) {
  if ((!text.includes('\n') && !text.includes('{')) || !text.includes(':') || !YAML_FAST_TRIGGER_RE.test(text)) return { text, redactions: 0 }
  const parts = text.split(/(\r?\n)/u)
  const lines = []
  const seps = []
  for (let i = 0; i < parts.length; i += 2) {
    lines.push(parts[i])
    seps.push(parts[i + 1] ?? '')
  }
  const out = []
  let redactions = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const blockMatch = YAML_SECRET_BLOCK_HEADER_RE.exec(line)
    if (blockMatch !== null) {
      const leadPrefix = blockMatch[1]
      const keyName = blockMatch[2]
      // For list items (`- db_password: |`), baseIndentLen = leadPrefix.length so sibling keys at column 2 stay intact!
      const baseIndentLen = leadPrefix.length
      let j = i + 1
      let firstNonBlank = null
      let nonBlankCount = 0
      let lastContentIdx = -1
      while (j < lines.length) {
        const cur = lines[j]
        if (/^[ \t]*$/u.test(cur)) {
          j += 1
          continue
        }
        const curIndentLen = (/^[ \t]*/u.exec(cur)?.[0] ?? '').length
        if (curIndentLen <= baseIndentLen) break
        if (firstNonBlank === null) firstNonBlank = cur.trim()
        nonBlankCount += 1
        lastContentIdx = j
        j += 1
      }
      if (
        lastContentIdx < 0 ||
        firstNonBlank === null ||
        (nonBlankCount === 1 && (firstNonBlank === '[REDACTED]' || NOT_A_SECRET_VALUE.test(firstNonBlank))) ||
        (nonBlankCount === 1 && /^pwd$/iu.test(keyName) && /^(?:\/|\.{1,2}\/|~|[A-Za-z]:\\)/u.test(firstNonBlank))
      ) {
        out.push(line + seps[i])
        i += 1
        continue
      }
      redactions += 1
      out.push(`${leadPrefix}${keyName}: [REDACTED]${seps[lastContentIdx]}`)
      i = lastContentIdx + 1
      continue
    }
    const plainMatch = YAML_SECRET_PLAIN_HEADER_RE.exec(line)
    if (plainMatch !== null) {
      const leadPrefix = plainMatch[1]
      const keyName = plainMatch[2]
      const baseIndentLen = leadPrefix.length
      // Skip indented YAML comment lines (`# ...`) without skipping blank lines (which indicate prose sections).
      let j = i + 1
      while (j < lines.length && /^[ \t]+#/u.test(lines[j])) j += 1
      if (j < lines.length && !/^[ \t]*$/u.test(lines[j])) {
        const nextLine = lines[j]
        const nextIndentLen = (/^[ \t]*/u.exec(nextLine)?.[0] ?? '').length
        const trimmedNext = nextLine.trim().replace(/[ \t]+#[^"'\r\n]*$/u, '').trim()
        // Only classify as nested YAML mapping when unquoted and `:` is followed by space/tab/EOL (so `whsec:Abc123` & `"key:Secret"` are redacted!).
        const isNestedMapping = /^(?!["'`#])[^:\r\n]+:(?:[ \t]|$)/u.test(trimmedNext)
        const isNestedStructure = /^-[ \t]/u.test(trimmedNext) || isNestedMapping
        const isQuoted = (trimmedNext.startsWith('"') && trimmedNext.endsWith('"')) ||
          (trimmedNext.startsWith("'") && trimmedNext.endsWith("'")) ||
          (trimmedNext.startsWith('`') && trimmedNext.endsWith('`'))
        const unquotedNext = isQuoted ? trimmedNext.slice(1, -1) : trimmedNext
        const isProseOrCode = !isQuoted && (
          isCodeRefValue(unquotedNext, '') ||
          /[\u3400-\u9fff]/u.test(trimmedNext) ||
          (trimmedNext.split(/\s+/u).length >= 3 && !/[0-9+/=_-]{6,}/u.test(trimmedNext))
        )
        const isPwdPath = /^pwd$/iu.test(keyName) && /^(?:\/|\.{1,2}\/|~|[A-Za-z]:\\)/u.test(unquotedNext)
        if (
          nextIndentLen > baseIndentLen &&
          !isNestedStructure &&
          !isProseOrCode &&
          !isPwdPath &&
          unquotedNext.length >= 4 &&
          unquotedNext !== '[REDACTED]' &&
          !NOT_A_SECRET_VALUE.test(unquotedNext)
        ) {
          let lastIdx = j
          let k = j + 1
          while (k < lines.length) {
            const cur = lines[k]
            if (/^[ \t]*$/u.test(cur)) break
            const curIndentLen = (/^[ \t]*/u.exec(cur)?.[0] ?? '').length
            const curTrim = cur.trim()
            if (curIndentLen <= baseIndentLen || /^-[ \t]/u.test(curTrim) || /^(?!["'`#])[^:\r\n]+:(?:[ \t]|$)/u.test(curTrim)) break
            lastIdx = k
            k += 1
          }
          redactions += 1
          out.push(`${leadPrefix}${keyName}: [REDACTED]${seps[lastIdx]}`)
          i = lastIdx + 1
          continue
        }
      }
    }
    // K8s YAML env pair: `- name: DB_PASSWORD` + optional indented sibling fields (<=3 lines) + `  value: "my#secret"` / `  value: |` / multiline quoted scalar.
    const k8sNameMatch = YAML_K8S_NAME_RE.exec(line)
    if (k8sNameMatch !== null && !SECRET_METADATA_SUFFIX_RE.test(k8sNameMatch[2]) && i + 1 < lines.length) {
      const k8sItemIndent = k8sNameMatch[1].replace(/-\s*$/, '').length
      let nextIdx = i + 1
      let skippedProps = 0
      while (nextIdx < lines.length) {
        const cand = lines[nextIdx]
        if (/^[ \t]*(?:#.*)?$/u.test(cand)) { nextIdx += 1; continue }
        const candIndent = (/^[ \t]*/u.exec(cand)?.[0] ?? '').length
        if (candIndent < k8sItemIndent || (k8sNameMatch[1].includes('-') && candIndent <= k8sItemIndent)) break
        if (YAML_K8S_VALUE_BLOCK_RE.test(cand) || YAML_K8S_VALUE_RE.test(cand) || YAML_K8S_VALUE_EMPTY_RE.test(cand)) break
        if ((/^[ \t]*-\s/u.test(cand) && candIndent <= k8sItemIndent) || skippedProps >= 24) break
        if (/^[ \t]+[A-Za-z0-9_.-]+\s*:/u.test(cand)) { skippedProps += 1; nextIdx += 1; continue }
        if (/^[ \t]+-\s/u.test(cand) && candIndent > k8sItemIndent) { nextIdx += 1; continue }
        break
      }
      const nextLine = nextIdx < lines.length ? lines[nextIdx] : ''
      const valBlockMatch = YAML_K8S_VALUE_BLOCK_RE.exec(nextLine)
      if (valBlockMatch !== null) {
        const valIndent = valBlockMatch[1].length
        let j = nextIdx + 1
        let lastContentIdx = -1
        let firstNonBlank = null
        let nonBlankCount = 0
        while (j < lines.length) {
          const cur = lines[j]
          if (/^[ \t]*$/u.test(cur)) { j += 1; continue }
          const curIndent = (/^[ \t]*/u.exec(cur)?.[0] ?? '').length
          if (curIndent <= valIndent) break
          if (firstNonBlank === null) firstNonBlank = cur.trim()
          nonBlankCount += 1
          lastContentIdx = j
          j += 1
        }
        if (lastContentIdx >= 0 && firstNonBlank !== null && !(nonBlankCount === 1 && (firstNonBlank === '[REDACTED]' || NOT_A_SECRET_VALUE.test(firstNonBlank)))) {
          redactions += 1
          for (let k = i; k < nextIdx; k += 1) out.push(lines[k] + seps[k])
          out.push(`${valBlockMatch[1]}value: [REDACTED]${seps[lastContentIdx]}`)
          i = lastContentIdx + 1
          continue
        }
      }
      const mqStart = /^([ \t]*(?:-[ \t]+)?)["']?value["']?[ \t]*:[ \t]*(?:"((?:\\.|[^"\\\r\n])*)|'((?:''|[^'\r\n])*))$/iu.exec(nextLine)
      if (mqStart !== null) {
        const isDq = mqStart[2] !== undefined
        let endIdx = nextIdx + 1
        let foundEnd = false
        while (endIdx < lines.length && endIdx - nextIdx <= 48) {
          const cl = lines[endIdx]
          if (isDq ? /(?<!\\)(?:\\\\)*"[ \t]*(?:#.*)?$/u.test(cl) : (() => {
            const stripped = cl.replace(/[ \t]+#.*$/u, '').trimEnd()
            let cnt = 0
            for (let p = stripped.length - 1; p >= 0 && stripped[p] === "'"; p -= 1) cnt += 1
            return cnt % 2 === 1
          })()) { foundEnd = true; break }
          endIdx += 1
        }
        if (foundEnd) {
          redactions += 1
          for (let k = i; k < nextIdx; k += 1) out.push(lines[k] + seps[k])
          out.push(`${mqStart[1]}value: [REDACTED]${seps[endIdx]}`)
          i = endIdx + 1
          continue
        }
      }
      const valMatch = YAML_K8S_VALUE_RE.exec(nextLine)
      if (valMatch !== null) {
        const rawVal = (valMatch[2] ?? valMatch[3] ?? (valMatch[4] ?? '').replace(/[ \t]+#.*$/u, '')).trim()
        if (rawVal.length >= 4 && rawVal !== '[REDACTED]' && !NOT_A_SECRET_VALUE.test(rawVal)) {
          redactions += 1
          for (let k = i; k < nextIdx; k += 1) out.push(lines[k] + seps[k])
          out.push(`${valMatch[1]}value: [REDACTED]${seps[nextIdx]}`)
          i = nextIdx + 1
          continue
        }
      }
      const valEmptyMatch = YAML_K8S_VALUE_EMPTY_RE.exec(nextLine)
      if (valEmptyMatch !== null) {
        const valIndent = valEmptyMatch[1].length
        let j = nextIdx + 1
        while (j < lines.length && /^[ \t]*(?:#.*)?$/u.test(lines[j])) j += 1
        if (j < lines.length) {
          const curIndent = (/^[ \t]*/u.exec(lines[j])?.[0] ?? '').length
          const rawPlain = lines[j].trim()
          if (curIndent > valIndent && rawPlain.length >= 4 && rawPlain !== '[REDACTED]' && !NOT_A_SECRET_VALUE.test(rawPlain)) {
            redactions += 1
            for (let k = i; k < nextIdx; k += 1) out.push(lines[k] + seps[k])
            out.push(`${valEmptyMatch[1]}value: [REDACTED]${seps[j]}`)
            i = j + 1
            continue
          }
        }
      }
    }
    // Reversed K8s YAML block scalar: `- value: |` (with up to 3 indented sibling props) followed by `  name: DB_PASSWORD`.
    const revBlockMatch = YAML_K8S_VALUE_BLOCK_RE.exec(line)
    if (revBlockMatch !== null && i + 1 < lines.length) {
      const valIndent = revBlockMatch[1].length
      const revItemIndent = revBlockMatch[1].replace(/-\s*$/, '').length
      let j = i + 1
      let lastContentIdx = -1
      while (j < lines.length) {
        const cur = lines[j]
        if (/^[ \t]*$/u.test(cur)) { j += 1; continue }
        const curIndent = (/^[ \t]*/u.exec(cur)?.[0] ?? '').length
        if (curIndent <= valIndent) break
        lastContentIdx = j
        j += 1
      }
      let nextIdx = j
      let skippedRev = 0
      while (nextIdx < lines.length) {
        const cand = lines[nextIdx]
        if (/^[ \t]*(?:#.*)?$/u.test(cand)) { nextIdx += 1; continue }
        const candIndent = (/^[ \t]*/u.exec(cand)?.[0] ?? '').length
        if (candIndent < revItemIndent || (revBlockMatch[1].includes('-') && candIndent <= revItemIndent)) break
        if (YAML_K8S_NAME_RE.test(cand)) break
        if ((/^[ \t]*-\s/u.test(cand) && candIndent <= revItemIndent) || skippedRev >= 24) break
        if (/^[ \t]+[A-Za-z0-9_.-]+\s*:/u.test(cand)) { skippedRev += 1; nextIdx += 1; continue }
        break
      }
      const nextNameMatch = nextIdx < lines.length ? YAML_K8S_NAME_RE.exec(lines[nextIdx]) : null
      if (lastContentIdx >= 0 && nextNameMatch !== null && !SECRET_METADATA_SUFFIX_RE.test(nextNameMatch[2])) {
        redactions += 1
        out.push(`${revBlockMatch[1]}value: [REDACTED]${seps[lastContentIdx]}`)
        for (let k = lastContentIdx + 1; k <= nextIdx; k += 1) out.push(lines[k] + seps[k])
        i = nextIdx + 1
        continue
      }
    }
    const revMqStart = /^([ \t]*(?:-[ \t]+)?)["']?value["']?[ \t]*:[ \t]*(?:"((?:\\.|[^"\\\r\n])*)|'((?:''|[^'\r\n])*))$/iu.exec(line)
    if (revMqStart !== null && i + 1 < lines.length) {
      const isDq = revMqStart[2] !== undefined
      const revItemIndent = revMqStart[1].replace(/-\s*$/, '').length
      let endIdx = i + 1
      let foundEnd = false
      while (endIdx < lines.length && endIdx - i <= 48) {
        const cl = lines[endIdx]
        if (isDq ? /(?<!\\)(?:\\\\)*"[ \t]*(?:#.*)?$/u.test(cl) : (() => {
          const stripped = cl.replace(/[ \t]+#.*$/u, '').trimEnd()
          let cnt = 0
          for (let p = stripped.length - 1; p >= 0 && stripped[p] === "'"; p -= 1) cnt += 1
          return cnt % 2 === 1
        })()) { foundEnd = true; break }
        endIdx += 1
      }
      if (foundEnd) {
        let nextIdx = endIdx + 1
        let skippedRev = 0
        while (nextIdx < lines.length) {
          const cand = lines[nextIdx]
          if (/^[ \t]*(?:#.*)?$/u.test(cand)) { nextIdx += 1; continue }
          const candIndent = (/^[ \t]*/u.exec(cand)?.[0] ?? '').length
          if (candIndent < revItemIndent || (revMqStart[1].includes('-') && candIndent <= revItemIndent)) break
          if (YAML_K8S_NAME_RE.test(cand)) break
          if ((/^[ \t]*-\s/u.test(cand) && candIndent <= revItemIndent) || skippedRev >= 24) break
          if (/^[ \t]+[A-Za-z0-9_.-]+\s*:/u.test(cand)) { skippedRev += 1; nextIdx += 1; continue }
          break
        }
        const nextNameMatch = nextIdx < lines.length ? YAML_K8S_NAME_RE.exec(lines[nextIdx]) : null
        if (nextNameMatch !== null && !SECRET_METADATA_SUFFIX_RE.test(nextNameMatch[2])) {
          redactions += 1
          out.push(`${revMqStart[1]}value: [REDACTED]${seps[endIdx]}`)
          for (let k = endIdx + 1; k <= nextIdx; k += 1) out.push(lines[k] + seps[k])
          i = nextIdx + 1
          continue
        }
      }
    }
    const revEmptyMatch = YAML_K8S_VALUE_EMPTY_RE.exec(line)
    if (revEmptyMatch !== null && i + 1 < lines.length) {
      const valIndent = revEmptyMatch[1].length
      const revItemIndent = revEmptyMatch[1].replace(/-\s*$/, '').length
      let j = i + 1
      while (j < lines.length && /^[ \t]*(?:#.*)?$/u.test(lines[j])) j += 1
      if (j < lines.length) {
        const curIndent = (/^[ \t]*/u.exec(lines[j])?.[0] ?? '').length
        const rawPlain = lines[j].trim()
        if (curIndent > valIndent && rawPlain.length >= 4 && rawPlain !== '[REDACTED]' && !NOT_A_SECRET_VALUE.test(rawPlain)) {
          let nextIdx = j + 1
          let skippedRev = 0
          while (nextIdx < lines.length) {
            const cand = lines[nextIdx]
            if (/^[ \t]*(?:#.*)?$/u.test(cand)) { nextIdx += 1; continue }
            const candIndent = (/^[ \t]*/u.exec(cand)?.[0] ?? '').length
            if (candIndent < revItemIndent || (revEmptyMatch[1].includes('-') && candIndent <= revItemIndent)) break
            if (YAML_K8S_NAME_RE.test(cand)) break
            if ((/^[ \t]*-\s/u.test(cand) && candIndent <= revItemIndent) || skippedRev >= 24) break
            if (/^[ \t]+[A-Za-z0-9_.-]+\s*:/u.test(cand)) { skippedRev += 1; nextIdx += 1; continue }
            break
          }
          const nextNameMatch = nextIdx < lines.length ? YAML_K8S_NAME_RE.exec(lines[nextIdx]) : null
          if (nextNameMatch !== null && !SECRET_METADATA_SUFFIX_RE.test(nextNameMatch[2])) {
            redactions += 1
            out.push(`${revEmptyMatch[1]}value: [REDACTED]${seps[j]}`)
            for (let k = j + 1; k <= nextIdx; k += 1) out.push(lines[k] + seps[k])
            i = nextIdx + 1
            continue
          }
        }
      }
    }
    const revValMatch = YAML_K8S_VALUE_RE.exec(line)
    if (revValMatch !== null && i + 1 < lines.length) {
      const revItemIndent = revValMatch[1].replace(/-\s*$/, '').length
      let nextIdx = i + 1
      let skippedRev = 0
      while (nextIdx < lines.length) {
        const cand = lines[nextIdx]
        if (/^[ \t]*(?:#.*)?$/u.test(cand)) { nextIdx += 1; continue }
        const candIndent = (/^[ \t]*/u.exec(cand)?.[0] ?? '').length
        if (candIndent < revItemIndent || (revValMatch[1].includes('-') && candIndent <= revItemIndent)) break
        if (YAML_K8S_NAME_RE.test(cand)) break
        if ((/^[ \t]*-\s/u.test(cand) && candIndent <= revItemIndent) || skippedRev >= 24) break
        if (/^[ \t]+[A-Za-z0-9_.-]+\s*:/u.test(cand)) { skippedRev += 1; nextIdx += 1; continue }
        break
      }
      const nextNameMatch = nextIdx < lines.length ? YAML_K8S_NAME_RE.exec(lines[nextIdx]) : null
      if (nextNameMatch !== null && !SECRET_METADATA_SUFFIX_RE.test(nextNameMatch[2])) {
        const rawVal = (revValMatch[2] ?? revValMatch[3] ?? (revValMatch[4] ?? '').replace(/[ \t]+#.*$/u, '')).trim()
        if (rawVal.length >= 4 && rawVal !== '[REDACTED]' && !NOT_A_SECRET_VALUE.test(rawVal)) {
          redactions += 1
          out.push(`${revValMatch[1]}value: [REDACTED]${seps[i]}`)
          for (let k = i + 1; k <= nextIdx; k += 1) out.push(lines[k] + seps[k])
          i = nextIdx + 1
          continue
        }
      }
    }
    // YAML flow mapping: `- { name: DB_PASSWORD, value: mySecret123 }` and reversed `- { value: mySecret123, name: DB_PASSWORD }`
    if (line.includes('{')) {
      let flowLine = line
      let flowHit = false
      YAML_K8S_FLOW_RE.lastIndex = 0
      if (YAML_K8S_FLOW_RE.test(flowLine)) {
        YAML_K8S_FLOW_RE.lastIndex = 0
        flowLine = flowLine.replace(YAML_K8S_FLOW_RE, (m, prefix, keyName, val) => {
          const cleanV = val.trim()
          if (SECRET_METADATA_SUFFIX_RE.test(keyName) || cleanV === '[REDACTED]' || cleanV === '"[REDACTED]"' || cleanV === "'[REDACTED]'") return m
          redactions += 1
          flowHit = true
          return `${prefix}[REDACTED]`
        })
      }
      YAML_K8S_FLOW_REV_RE.lastIndex = 0
      if (YAML_K8S_FLOW_REV_RE.test(flowLine)) {
        YAML_K8S_FLOW_REV_RE.lastIndex = 0
        flowLine = flowLine.replace(YAML_K8S_FLOW_REV_RE, (m, prefix, val, suffix, keyName) => {
          const cleanV = val.trim()
          if (SECRET_METADATA_SUFFIX_RE.test(keyName) || cleanV === '[REDACTED]' || cleanV === '"[REDACTED]"' || cleanV === "'[REDACTED]'") return m
          redactions += 1
          flowHit = true
          return `${prefix}[REDACTED]${suffix}`
        })
      }
      if (flowHit) {
        out.push(flowLine + seps[i])
        i += 1
        continue
      }
    }
    out.push(line + seps[i])
    i += 1
  }
  return { text: out.join(''), redactions }
}

function applyRedactionRange(output, start, end) {
  let redactions = 0
  let cur = output
  for (let i = start; i <= end && i < REDACTION_RULES.length; i += 1) {
    const [pattern, replacement] = REDACTION_RULES[i]
    if (pattern.global) pattern.lastIndex = 0
    if (!pattern.test(cur)) continue
    if (pattern.global) pattern.lastIndex = 0
    cur = cur.replace(pattern, (...args) => {
      const match = args[0]
      const next = typeof replacement === 'function' ? replacement(...args) : replacement
      if (typeof next !== 'string') return match
      redactions += 1
      return next
    })
  }
  return { text: cur, redactions }
}

/** 脱敏一段文本；返回清理后的文本与命中次数（Zero-leak SHA-256 LRU + 零漏报快速预筛）。 */
const EXTRA_CLOUD_FAST_RE = /(?:pypi-|SG\.|GOCSPX-|dapi[0-9a-f]{24}|gldt-|AGE-SECRET-KEY-1|:AA[A-Za-z0-9_-]{30}|lin_api_|sbp_|sb_secret_|vcp_|vck_|ntn_|pscale_tkn_|PMAK-|glsa_|glrt-|gloas-|ATATT|gsk_|xai-|r8_|dckr_pat_|cfut_|cfat_|dop_v1_|shpat_|pplx-|mfa\.|\bre_[A-Za-z0-9_]{20}|\bSK[0-9a-f]{32}|<[a-z0-9_-]*(?:password|secret|token|api[_-]?key)|<add\s|WITH\s+(?:ENCRYPTED\s+)?PASSWORD|IDENTIFIED\s+BY|ALTER\s+ROLE|\bARG\s+[A-Z0-9_]+|\bvariable\s+"|env::var\(|\b[MNO][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}\b|\bsetx\b|\bset-item(?:property)?\b|--password-stdin|(?:^|\n)[ \t]*auth[ \t]+|\bacl[ \t]+setuser\b|;(?:jsessionid|phpsessid|aspsessionid))/iu
const JSON_ESCAPED_KEY_RE = /"([^"\r\n]{0,96}\\u00[2-7][0-9a-f][^"\r\n]{0,96})"(?=[ \t]*:)/giu
const JSON_SECRET_KEY_TEST_RE = new RegExp(`(?:${SECRET_NAME}|token|key|secret|pass|pwd|cred|auth|cookie)`, 'iu')
const INI_SECRET_EMPTY_HEADER_RE = new RegExp(
  `^([ \\t]*(?:export[ \\t]+)?[A-Za-z0-9_.-]{0,64}${SECRET_NAME}[A-Za-z0-9_-]{0,32}[ \\t]*=[ \\t]*)(?:#[^\\r\\n]*)?$`,
  'iu',
)

function decodeJsonEscapedSecretKeys(text) {
  if (!text.includes('\\u00') || !text.includes(':')) return text
  return text.replace(JSON_ESCAPED_KEY_RE, (match, rawKey) => {
    const decoded = rawKey.replace(/\\u00([2-7][0-9a-f])/giu, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    return JSON_SECRET_KEY_TEST_RE.test(decoded) ? `"${decoded}"` : match
  })
}

function redactIniMultilineBlocks(text) {
  if (!text.includes('\n') || !text.includes('=') || !YAML_FAST_TRIGGER_RE.test(text)) return { text, redactions: 0 }
  const parts = text.split(/(\r?\n)/u)
  const lines = []
  const seps = []
  for (let i = 0; i < parts.length; i += 2) {
    lines.push(parts[i])
    seps.push(parts[i + 1] ?? '')
  }
  const out = []
  let redactions = 0
  let i = 0
  while (i < lines.length) {
    const m = INI_SECRET_EMPTY_HEADER_RE.exec(lines[i])
    if (m !== null) {
      let j = i + 1
      let lastIdx = -1
      let firstVal = null
      let valCount = 0
      while (j < lines.length) {
        const cur = lines[j]
        if (/^[ \t]*$/u.test(cur)) break
        if (!/^[ \t]+\S/u.test(cur)) break
        const trimmed = cur.trim()
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) break
        if (firstVal === null) firstVal = trimmed
        valCount += 1
        lastIdx = j
        j += 1
      }
      if (lastIdx >= 0 && firstVal !== null && !(valCount === 1 && (firstVal === '[REDACTED]' || NOT_A_SECRET_VALUE.test(firstVal)))) {
        redactions += 1
        out.push(`${m[1]}[REDACTED]${seps[lastIdx]}`)
        i = lastIdx + 1
        continue
      }
    }
    out.push(lines[i] + seps[i])
    i += 1
  }
  return { text: out.join(''), redactions }
}
const EXTRA_CLOUD_RULES = [
  [/\b(?:pypi|cfut|cfat|dop_v1|shpat|pplx|lin_api|sbp|sb_secret|vcp|vck|ntn|pscale_tkn|glsa|glrt|gloas|gsk|xai|r8|dckr_pat|re)[-_][A-Za-z0-9_-]{18,}\b/gu, '[REDACTED_TOKEN]'],
  [/\b(?:PMAK-[A-Za-z0-9-]{20,}|ATATT[A-Za-z0-9_-]{20,}|mfa\.[A-Za-z0-9_-]{30,}|SK[0-9a-f]{32})\b/gu, '[REDACTED_TOKEN]'],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}\b/gu, '[REDACTED_KEY]'],
  [/\bGOCSPX-[A-Za-z0-9_-]{20,}\b/gu, '[REDACTED_SECRET]'],
  [/\bdapi[0-9a-f]{32}\b/gu, '[REDACTED_TOKEN]'],
  [/\bgldt-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_TOKEN]'],
  [/\bAGE-SECRET-KEY-1[0-9A-Z]{50,}\b/giu, '[REDACTED_KEY]'],
  [/\b([MNO][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40})\b/gu, (m) => (/[0-9]/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) ? '[REDACTED_TOKEN]' : m)],
  [/(?:\bbot|(?<![A-Za-z0-9]))\d{7,10}:AA[A-Za-z0-9_-]{30,40}\b/gu, '[REDACTED_TOKEN]'],
  [/(<([a-z0-9_-]{0,16}(?:password|secret|token|api[_-]?key))(?:\s[^>]{0,128})?>)(?!\[REDACTED\])([\s\S]{4,256}?)(<\/\2>)/giu, (m, open, _tag, val, close) => (NOT_A_SECRET_VALUE.test(val.trim()) ? m : `${open}[REDACTED]${close}`)],
  [/(<add\b[^>]{0,256}?\bkey\s*=\s*["']([^"']{0,64}(?:secret|password|token|key)[^"']{0,32})["'][^>]{0,256}?\bvalue\s*=\s*["'])(?!\[REDACTED\])([^"'\r\n]{4,256})(["'])/giu, (m, p, k, v, q) => (SECRET_METADATA_SUFFIX_RE.test(k) || STRUCTURAL_TOKEN_KEY_RE.test(k) || NOT_A_SECRET_VALUE.test(v) ? m : `${p}[REDACTED]${q}`)],
  [/(<add\b[^>]{0,256}?\bvalue\s*=\s*["'])(?!\[REDACTED\])([^"'\r\n]{4,256})(["'][^>]{0,256}?\bkey\s*=\s*["']([^"']{0,64}(?:secret|password|token|key)[^"']{0,32})["'])/giu, (m, p, v, s, k) => (SECRET_METADATA_SUFFIX_RE.test(k) || STRUCTURAL_TOKEN_KEY_RE.test(k) || NOT_A_SECRET_VALUE.test(v) ? m : `${p}[REDACTED]${s}`)],
  [/(\b(?:WITH\s+(?:ENCRYPTED\s+)?PASSWORD|IDENTIFIED\s+BY|ALTER\s+ROLE\s+\S+\s+PASSWORD)\s+)(['"])(?!\[REDACTED\])([^'"\r\n]{4,256})\2/giu, (m, p, q, v) => (NOT_A_SECRET_VALUE.test(v) ? m : `${p}${q}[REDACTED]${q}`)],
  [new RegExp(`(^[ \\t]*ARG[ \\t]+([A-Z0-9_]{0,48}(?:(?:API|PRIVATE|ACCESS|SIGNING|ENCRYPTION|MASTER|SESSION|CLIENT|APP|WEBHOOK|LICENSE|SSH|ACCOUNT)[_-]?KEY|APIKEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|PWD|CREDENTIAL|(?:DB|AUTH|APP|USER|ADMIN|SMTP|REDIS)[_-]PASS|(?:ACCESS|AUTH|REFRESH|SESSION|ID|BEARER|API|OAUTH|BOT|CSRF|XSRF|SECURITY|VERIFY|RESET|INVITE|SLACK|GITHUB|GITLAB|PAT|SIGNING|WEBHOOK|APP|CLIENT)[_-]?TOKEN)[A-Z0-9_]{0,32})(?:[ \\t]+|[ \\t]*=[ \\t]*))(?:"([^"\\r\\n]{4,256})"|'([^'\\r\\n]{4,256})'|([^\\s#\\r\\n]{4,256}))`, 'gm'), (m, p, k, dq, sq, b) => {
    const val = dq ?? sq ?? b
    if (!val || val === '[REDACTED]' || SECRET_METADATA_SUFFIX_RE.test(k) || STRUCTURAL_TOKEN_KEY_RE.test(k) || NOT_A_SECRET_VALUE.test(val) || val.startsWith('$')) return m
    return `${p}[REDACTED]`
  }],
  [new RegExp(`(\\bvariable[ \\t]+"([^"]{0,48}${SECRET_NAME}[^"]{0,32})"[ \\t]*\\{[\\s\\S]{0,512}?\\bdefault[ \\t]*=[ \\t]*)(['"])(?!\\[REDACTED\\])([^'"\\r\\n]{4,256})\\3`, 'giu'), (m, p, k, q, v) => (SECRET_METADATA_SUFFIX_RE.test(k) || NOT_A_SECRET_VALUE.test(v) ? m : `${p}${q}[REDACTED]${q}`)],
  [/((?:std::)?env::var\s*\(\s*"([^"]{0,64}(?:TOKEN|KEY|SECRET|PASS|PWD|CRED|AUTH)[^"]{0,32})"\s*\)\s*\.unwrap_or(?:_else)?\s*\(\s*(?:\|_\|[ \t]*)?(?:String::from\s*\(\s*)?")(?!\[REDACTED\])([^"\r\n]{4,256})(")/giu, (m, p, k, v, q) => (SECRET_METADATA_SUFFIX_RE.test(k) || NOT_A_SECRET_VALUE.test(v) ? m : `${p}[REDACTED]${q}`)],
  // Windows setx / PowerShell Set-Item(Property) Env: / docker login --password-stdin / Redis AUTH & ACL SETUSER / Matrix session params
  [new RegExp(`(\\bsetx[ \\t]+(?:/[mM][ \\t]+)?([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:PASS|PWD|TOKEN|KEY|AUTH|CRED|SECRET))[A-Za-z0-9_-]{0,32})[ \\t]+)(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})'|([^\\s"'|;&]{4,256}))`, 'giu'), (m, p, k, dq, sq, b) => {
    const val = dq ?? sq ?? b
    if (!val || val === '[REDACTED]' || SECRET_METADATA_SUFFIX_RE.test(k) || NOT_A_SECRET_VALUE.test(val)) return m
    return `${p}[REDACTED]`
  }],
  [new RegExp(`(\\bSet-Item(?:Property)?[ \\t]+(?:-Path[ \\t]+)?Env:([A-Za-z0-9_.-]{0,64}(?:${SECRET_NAME}|_(?:PASS|PWD|TOKEN|KEY|AUTH|CRED|SECRET))[A-Za-z0-9_-]{0,32})[ \\t]+(?:-Value[ \\t]+)?)(?:"((?:\\\\.|[^"\\\\\\r\\n]){4,256})"|'((?:\\\\.|[^'\\\\\\r\\n]){4,256})'|([^\\s"'|;&]{4,256}))`, 'giu'), (m, p, k, dq, sq, b) => {
    const val = dq ?? sq ?? b
    if (!val || val === '[REDACTED]' || SECRET_METADATA_SUFFIX_RE.test(k) || NOT_A_SECRET_VALUE.test(val) || /^\$[A-Za-z_]/u.test(val)) return m
    return `${p}[REDACTED]`
  }],
  [/((?:echo|printf)(?:[ \t]+-[neE]+)?[ \t]+(?:["']?%s["']?[ \t]+)?)(?:"([^"|\r\n]{4,256})"|'([^'|\r\n]{4,256})'|([^\s"'|;]{4,256}))([ \t]*\|[ \t]*docker[ \t]+login\b[^\r\n]*--password-stdin)/giu, (m, p, dq, sq, b, suffix) => {
    const val = dq ?? sq ?? b
    if (!val || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return m
    return `${p}[REDACTED]${suffix}`
  }],
  [/(^[ \t]*AUTH[ \t]+(?:[A-Za-z0-9_.-]+[ \t]+)?)(?:"([^"\r\n]{4,256})"|'([^'\r\n]{4,256})'|([^\s"'`;|&]{4,256}))(?=[ \t]*$)/gimu, (m, p, dq, sq, b) => {
    const val = dq ?? sq ?? b
    if (!val || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return m
    return `${p}[REDACTED]`
  }],
  [/(\bACL[ \t]+SETUSER[ \t]+\S+[^\r\n]*>[ \t]*)([^\s"'`;|&]{4,256})/giu, (m, p, v) => (v === '[REDACTED]' || NOT_A_SECRET_VALUE.test(v) ? m : `${p}[REDACTED]`)],
  [/(;(?:jsessionid|phpsessid|aspsessionid[a-z0-9]*)=)([^;?#\s"'<>()]{4,256})/giu, (m, p, v) => (v === '[REDACTED]' || NOT_A_SECRET_VALUE.test(v) ? m : `${p}[REDACTED]`)],
]
function redactExtraCloudAndFormats(text) {
  if (!EXTRA_CLOUD_FAST_RE.test(text)) return { text, redactions: 0 }
  let out = text
  let count = 0
  for (let i = 0; i < EXTRA_CLOUD_RULES.length; i += 1) {
    const [re, rep] = EXTRA_CLOUD_RULES[i]
    re.lastIndex = 0
    if (typeof rep === 'function') {
      out = out.replace(re, (...args) => {
        const next = rep(...args)
        if (next !== args[0]) count += 1
        return next
      })
    } else {
      out = out.replace(re, (...args) => {
        count += 1
        return rep.replace(/\$(\d)/g, (_, d) => args[Number(d)] ?? '')
      })
    }
  }
  return { text: out, redactions: count }
}

export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return { text: '', redactions: 0 }
  const useCache = text.length >= 64 && text.length <= 262_144
  let cacheHash = ''
  if (useCache) {
    cacheHash = createHash('sha256').update(text, 'utf16le').digest('hex')
    const cached = redactCacheGet(cacheHash)
    if (cached !== undefined) {
      return cached.clean === true ? { text, redactions: 0 } : { text: cached.text, redactions: cached.redactions }
    }
  }
  const hdRes = redactHeredocAndTripleBlocks(text)
  const yamlRes = redactYamlMultilineBlocks(hdRes.text)
  const iniRes = redactIniMultilineBlocks(yamlRes.text)
  const extraRes = redactExtraCloudAndFormats(iniRes.text)
  let output = decodeJsonEscapedSecretKeys(extraRes.text)
  let redactions = hdRes.redactions + yamlRes.redactions + iniRes.redactions + extraRes.redactions
  let res
  if (output.includes('PRIVATE KEY') || output.includes('PuTTY-User-Key-File-')) {
    res = applyRedactionRange(output, RULE_GROUP_PEM[0], RULE_GROUP_PEM[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_PREFIX_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_PREFIXES[0], RULE_GROUP_PREFIXES[1]); output = res.text; redactions += res.redactions
  }
  const hasScheme = output.includes('://')
  if (hasScheme) {
    res = applyRedactionRange(output, RULE_GROUP_WEBHOOKS[0], RULE_GROUP_WEBHOOKS[1]); output = res.text; redactions += res.redactions
  }
  if (output.includes('=') && (output.includes('?') || output.includes('&'))) {
    res = applyRedactionRange(output, RULE_GROUP_QUERY[0], RULE_GROUP_QUERY[1]); output = res.text; redactions += res.redactions
  }
  if (hasScheme) {
    res = applyRedactionRange(output, RULE_GROUP_BASIC_URL[0], RULE_GROUP_BASIC_URL[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_AUTH_COOKIE_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_AUTH_HDR[0], RULE_GROUP_AUTH_HDR[1]); output = res.text; redactions += res.redactions
  }
  const hasCliKw = REDACT_CLI_FAST_RE.test(output)
  if (hasCliKw && output.includes('=')) {
    res = applyRedactionRange(output, RULE_GROUP_EXPORT[0], RULE_GROUP_EXPORT[1]); output = res.text; redactions += res.redactions
  }
  if (hasCliKw) {
    res = applyRedactionRange(output, RULE_GROUP_CLI[0], RULE_GROUP_CLI[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_JSON_VALUE_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_JSON_NV[0], RULE_GROUP_JSON_NV[1]); output = res.text; redactions += res.redactions
    // Nested preceding objects / intermediate fields / reversed JSON NV (hoisted RegExp, zero per-call compile).
    if (output.includes('{') && output.includes('}')) {
      JSON_NESTED_NV_RE.lastIndex = 0
      output = output.replace(JSON_NESTED_NV_RE, (m, prefix, q, keyName, val) => {
        if (SECRET_METADATA_SUFFIX_RE.test(keyName) || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return m
        redactions += 1
        return `${prefix}${q}[REDACTED]${q}`
      })
      JSON_NESTED_NV_REV_RE.lastIndex = 0
      output = output.replace(JSON_NESTED_NV_REV_RE, (m, prefix, q, val, suffix, keyName) => {
        if (SECRET_METADATA_SUFFIX_RE.test(keyName) || val === '[REDACTED]' || NOT_A_SECRET_VALUE.test(val)) return m
        redactions += 1
        return `${prefix}${q}[REDACTED]${q}${suffix}`
      })
    }
  }
  if (output.includes('{') && output.includes(':') && /value/i.test(output) && !(text.includes(':') && YAML_FAST_TRIGGER_RE.test(text))) {
    YAML_K8S_FLOW_RE.lastIndex = 0
    output = output.replace(YAML_K8S_FLOW_RE, (m, prefix, keyName, val) => {
      const cleanV = val.trim()
      if (SECRET_METADATA_SUFFIX_RE.test(keyName) || cleanV === '[REDACTED]' || cleanV === '"[REDACTED]"' || cleanV === "'[REDACTED]'") return m
      const q = (cleanV.startsWith('"') && cleanV.endsWith('"')) ? '"' : (cleanV.startsWith("'") && cleanV.endsWith("'")) ? "'" : ''
      redactions += 1
      return `${prefix}${q}[REDACTED]${q}`
    })
    YAML_K8S_FLOW_REV_RE.lastIndex = 0
    output = output.replace(YAML_K8S_FLOW_REV_RE, (m, prefix, val, suffix, keyName) => {
      const cleanV = val.trim()
      if (SECRET_METADATA_SUFFIX_RE.test(keyName) || cleanV === '[REDACTED]' || cleanV === '"[REDACTED]"' || cleanV === "'[REDACTED]'") return m
      const q = (cleanV.startsWith('"') && cleanV.endsWith('"')) ? '"' : (cleanV.startsWith("'") && cleanV.endsWith("'")) ? "'" : ''
      redactions += 1
      return `${prefix}${q}[REDACTED]${q}${suffix}`
    })
  }
  if ((output.includes('(') || output.includes('||') || output.includes('??') || output.includes('[') || output.includes('{')) && REDACT_ENV_FALLBACK_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_ENV_FB[0], RULE_GROUP_ENV_FB[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_ASSIGN_SEP_FAST_RE.test(output) && REDACT_ASSIGN_KW_FAST_RE.test(output)) {
    if (output.includes('=') || output.includes(':')) {
      res = applyRedactionRange(output, RULE_GROUP_ENV_LINE[0], RULE_GROUP_ENV_LINE[1]); output = res.text; redactions += res.redactions
    }
    res = applyRedactionRange(output, RULE_GROUP_ASSIGN[0], RULE_GROUP_ASSIGN[1]); output = res.text; redactions += res.redactions
  }
  if (output.includes('@')) {
    res = applyRedactionRange(output, RULE_GROUP_EMAIL[0], RULE_GROUP_EMAIL[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_EMAIL_OBF_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_EMAIL_OBF[0], RULE_GROUP_EMAIL_OBF[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_DIGIT3_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_ID_PHONE[0], RULE_GROUP_ID_PHONE[1]); output = res.text; redactions += res.redactions
  }
  if (REDACT_HOME_PATH_FAST_RE.test(output)) {
    res = applyRedactionRange(output, RULE_GROUP_HOME_PATH[0], RULE_GROUP_HOME_PATH[1]); output = res.text; redactions += res.redactions
  }

  if (output.length >= 32 && REDACT_DIGIT_RE.test(output)) {
    const canBeMixed40 = output.length >= 40 && REDACT_LOWER_RE.test(output) && REDACT_UPPER_RE.test(output)
    if (canBeMixed40) {
      output = output.replace(BASE64_LIKE_RE, (match, offset) => {
        if (!looksLikeHighEntropySecret(match)) return match
        if (looksLikeIdentifier(match) || isPublicHashContext(output, offset) || isPartOfUrlOrPath(output, offset, match.length)) return match
        redactions += 1
        return '[REDACTED_SECRET]'
      })
    }
    if (REDACT_HEX_ALPHA_RE.test(output)) {
      output = output.replace(BARE_HEX_RE, (match, offset) => {
        if (!isSecretLengthHex(match) || isPublicHashContext(output, offset) || isPartOfUrlOrPath(output, offset, match.length)) return match
        redactions += 1
        return '[REDACTED_SECRET]'
      })
    }
    if (canBeMixed40 && (output.includes('-') || output.includes('_'))) {
      output = output.replace(BASE64URL_LIKE_RE, (match, offset) => {
        if (!looksLikeBase64UrlSecret(match) || isPublicHashContext(output, offset) || /^sha(?:256|384|512|1)-/iu.test(match)) return match
        redactions += 1
        return '[REDACTED_SECRET]'
      })
    }
    if (canBeMixed40 && output.includes('/')) {
      output = output.replace(SLASH_KEY_RE, (match, offset) => {
        if (!looksLikeSlashKey(match) || isPublicHashContext(output, offset) || isPartOfUrlOrPath(output, offset, match.length)) return match
        redactions += 1
        return '[REDACTED_SECRET]'
      })
    }
  }
  if (useCache) {
    redactCacheSet(cacheHash, redactions === 0 ? { clean: true } : { clean: false, text: output, redactions })
  }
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
const HABIT_PLACEHOLDER_RE = /\[REDACTED(?:_[A-Z]+)?\]|\[USER\]/u
const HABIT_PURE_PRAISE_RE = /^(?:谢谢|非常感谢|感谢|多谢|辛苦了|辛苦|不错|很好|太好了|好主意|厉害|赞|棒|thanks?|thank you|great|awesome|nice)[，,。．.！!～~\s]*$/iu
const HABIT_BARE_CHOICE_RE = /^(?:方案|选项|option|approach)?\s*[A-D1-4][。．.!！\s]*$/iu

export function findHabitPhrases(userTexts, options) {
  const maxPhrases = Number.isInteger(options?.maxPhrases) ? Math.max(1, options.maxPhrases) : 3
  const minCount = Number.isInteger(options?.minCount) ? Math.max(2, options.minCount) : 2
  const configuredMax = Number.isFinite(options?.maxGraphemes) ? options.maxGraphemes : 20
  const cjkCap = Math.min(20, configuredMax)
  const latinCap = Math.min(32, configuredMax)
  const targetLang = options?.conversationLanguage === 'en' ? 'en' : options?.conversationLanguage === 'zh' ? 'zh' : ''
  if (!Array.isArray(userTexts)) return []
  const flatTexts = options?.splitLines === true
    ? userTexts.flatMap((raw) => (typeof raw === 'string' ? raw.split(/\r?\n/u) : []))
    : userTexts
  /** @type {Map<string, {count: number, last: number, score: number, text: string, hasCjk: boolean}>} */
  const seen = new Map()
  const validatedMemo = new Map()
  const total = flatTexts.length
  flatTexts.forEach((raw, index) => {
    if (typeof raw !== 'string') return
    const text = raw.trim().replace(/[ \t　]+/gu, ' ')
    if (text === '' || /[\r\n]/u.test(text)) return
    if (text.startsWith('/') || text.startsWith('@')) return
    if (HABIT_PLACEHOLDER_RE.test(text) || HABIT_PURE_PRAISE_RE.test(text) || HABIT_BARE_CHOICE_RE.test(text)) return
    const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(text)
    const cap = hasCjk ? cjkCap : latinCap
    if (text.length > cap * 6) return
    let validOk = validatedMemo.get(text)
    if (validOk === undefined) {
      const length = countGraphemes(text)
      validOk = length >= 2 && length <= cap && validateSuggestionText(text, { maxGraphemes: cap }).ok
      validatedMemo.set(text, validOk)
    }
    if (!validOk) return
    const key = normalizePhraseKey(text)
    if (countCodePoints(key) < 2) return
    const recencyWeight = Math.pow(0.92, Math.max(0, total - 1 - index))
    const entry = seen.get(key)
    if (entry === undefined) seen.set(key, { count: 1, last: index, score: recencyWeight, text, hasCjk })
    else {
      entry.count += 1
      entry.last = index
      entry.score += recencyWeight
      entry.text = text
    }
  })
  const langMatchBonus = (entry) => {
    if (targetLang === '') return 0
    if (targetLang === 'en') return entry.hasCjk ? -10 : 2
    return entry.hasCjk ? 2 : 0
  }
  return [...seen.values()]
    .filter((entry) => entry.count >= minCount && redactSecrets(entry.text).redactions === 0)
    .filter((entry) => !(targetLang === 'en' && entry.hasCjk))
    .sort((a, b) => {
      const langDiff = langMatchBonus(b) - langMatchBonus(a)
      if (langDiff !== 0) return langDiff
      if (total > 15) return b.score - a.score || b.count - a.count || b.last - a.last
      return b.count - a.count || b.last - a.last
    })
    .slice(0, maxPhrases)
    .map((entry) => entry.text)
}

/** 取消息的文本块（只认 `type === 'text'`）。 */
export function textOfContent(content) {
  if (!Array.isArray(content)) {
    if (typeof content === 'string') return content.trim()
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
 * 从原始事件序列构建按回合的 {role,text} 列表（N09 / B02 / B02b）。
 *
 * 修正 F01 / R13 / R33：
 * 1. 同一回合内的多次真人输入（steering / 同轮补充）按发生顺序全部保留并合并，
 *    绝不让后一条补充抹掉初始指令与范围限制；
 * 2. 缺 `turn/start` 时，一旦某回合已有助手答复，其后到达的真人输入归入下一回合，
 *    绝不把 U2 塞回 A1 之前或覆盖 U1；
 * 3. 无 `turn/start` 且无回合号的旧数据按真实发生顺序保留用户与助手消息，绝不丢弃用户输入；
 * 4. 同一回合内多步工具循环的助手旁白只保留该回合最后一条模型最终文字。
 */
export function extractHumanAndAssistant(entries, options) {
  const textOf = options !== undefined && typeof options.textOf === 'function' ? options.textOf : textOfContent
  /** @type {Array<{turn: number | null, users: string[], assistant: string | null}>} */
  const orderedTurns = []
  /** @type {Map<number, {turn: number, users: string[], assistant: string | null}>} */
  const byTurn = new Map()
  let currentTurn = null
  /** @type {string[]} 尚未绑定到显式回合号的用户消息（保持真实先后顺序） */
  let pendingUsers = []

  const getOrCreateTurn = (turn) => {
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn)) return null
    let entry = byTurn.get(turn)
    if (entry === undefined) {
      entry = { turn, users: [], assistant: null }
      byTurn.set(turn, entry)
      orderedTurns.push(entry)
    }
    return entry
  }

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') continue
    const type = entry.type
    if (type === 'turn/start' && typeof entry.data?.turn === 'number') {
      currentTurn = entry.data.turn
      const turnEntry = getOrCreateTurn(currentTurn)
      if (turnEntry !== null && pendingUsers.length > 0) {
        turnEntry.users.push(...pendingUsers)
        pendingUsers = []
      }
      continue
    }
    if (type === 'turn/end') {
      currentTurn = null
      continue
    }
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
        const turnEntry = getOrCreateTurn(currentTurn)
        // If this turn already has an assistant reply (missing turn/start between turns),
        // the new human message belongs to the NEXT turn — never attach it before A1!
        if (turnEntry !== null && turnEntry.assistant === null) {
          turnEntry.users.push(text)
        } else {
          currentTurn = null
          pendingUsers.push(text)
        }
      } else {
        pendingUsers.push(text)
      }
    } else if (role === 'assistant' && sourceKind === 'model') {
      const text = textOf(message.content)
      if (text === '') continue
      const turn = typeof raw.turn === 'number' ? raw.turn : (typeof message.turn === 'number' ? message.turn : currentTurn)
      if (typeof turn === 'number' && Number.isSafeInteger(turn)) {
        const turnEntry = getOrCreateTurn(turn)
        if (turnEntry !== null) {
          if (pendingUsers.length > 0) {
            turnEntry.users.push(...pendingUsers)
            pendingUsers = []
          }
          turnEntry.assistant = text
          currentTurn = turn
        }
      } else {
        // 没有回合信息的旧数据：按真实顺序保留 pendingUsers 与当前助手答复。
        orderedTurns.push({ turn: null, users: pendingUsers.slice(), assistant: text })
        pendingUsers = []
      }
    }
  }
  if (pendingUsers.length > 0) {
    orderedTurns.push({ turn: null, users: pendingUsers.slice(), assistant: null })
    pendingUsers = []
  }

  // Sort explicitly numbered turns only when all entries carry turn numbers; otherwise preserve observed chronological order.
  const allNumbered = orderedTurns.length > 0 && orderedTurns.every((item) => typeof item.turn === 'number')
  const sequence = allNumbered ? [...orderedTurns].sort((a, b) => a.turn - b.turn) : orderedTurns
  const out = []
  for (const item of sequence) {
    if (item.users.length > 0) {
      out.push({ role: 'user', text: item.users.join('\n') })
    }
    if (item.assistant !== null && item.assistant !== '') {
      out.push({ role: 'assistant', text: item.assistant })
    }
  }
  return out
}

// Hoisted module-level regexes and pure per-message effect LRU for extractTurnConstraints (100x-300x faster).
const TC_CODE_FENCE_RE = /```[\s\S]*?```/gu
const TC_QUOTE_LINE_RE = /^\s*>/u
const TC_CHOICE_PROMPT_RE = /(?:倾向哪种|选哪个|选哪种|你选|选项\s*[1A]|which\s+(?:option|approach|one)|(?:(?:方案\s*A[\s\S]{0,200}方案\s*B|option\s*A[\s\S]{0,200}option\s*B)[\s\S]{0,120}(?:[？?]|选|倾向|偏好|用哪|哪个|prefer|choose|pick|which|would\s+you\s+like))|(?:(?:[？?]|选|倾向|偏好|用哪|哪个|prefer|choose|pick|which|would\s+you\s+like)[\s\S]{0,80}(?:方案\s*A[\s\S]{0,200}方案\s*B|option\s*A[\s\S]{0,200}option\s*B)))/iu
const TC_TERSE_CHOICE_REPLY_RE = /^(?:(?:方案|选项|option|approach)\s*[A-D1-4]|[A-D1-4]|(?:就)?第[一二三四1234][个项])[。．.!！\s]*$/iu
const TC_TOPIC_RESET_RE = /(?:^|[，,。；;！？!?\n]\s*)(?:(?:现在|咱们|我们)?换个话题|开启新任务|切到另一个项目|\b(?:let['’]?s\s+)?(?:switch\s+to\s+a\s+)?new\s+topic\b|\bstart\s+a\s+different\s+project\b)/iu
const TC_REPORTED_SPEECH_RE = /^(?:你说|你刚才说|你之前说|你提到|他(?:刚才|之前)?说|她(?:刚才|之前)?说|他们说|别人说|同事说|助手说|之前说|对方说|文档(?:里)?说|\b(?:you\s+said|you\s+mentioned|assistant\s+said|he\s+said|she\s+said|they\s+said|someone\s+said|colleague\s+said|docs?\s+say)\b)/iu
const TC_CLAUSE_SPLIT_RE = /[^，,。；;！？!?\n]+[，,。；;！？!?\n]?/gu
const TC_CLAUSE_TRIM_RE = /[，,。；;！？!?\n]+$/u
const TC_HYPOTHETICAL_RE = /^(?:如果|要是|假如|为什么|为啥|怎么|\b(?:if|why|what\s+if)\b)/iu
const TC_Q_END_RE = /[？?]\s*$/u
const TC_Q_PARTICLE_RE = /(?:吗|么|呢)$/u
const TC_Q_WORD_RE = /(?:是否|能否|能不能|可不可以|是不是|不确定|看看[^，,。；;\n]{0,12}能否)/u
const TC_Q_START_RE = /^(?:能|可以|能否|是否|是不是|\b(?:can|could|should|may|is\s+it|are\s+we)\b)/iu
const TC_Q_ANY_RE = /[？?]/u
const TC_NEG_RE = /(?:不要|别|先别|暂不|不(?!(?:错|过|管|妨|急|用客气|要紧))|未|还没|不能|不可|\b(?:don['’]?t|do\s+not|not\s+yet|not|no|cannot|can['’]?t|mustn['’]?t|shouldn['’]?t|won['’]?t|never)\b)/iu
const TC_REMINDER_STRIP_RE = /(?:(?:别|不要)忘(?:记|了)?|\bdon['’]?t\s+(?:forget|hesitate|wait)\s+to\b)[^，,。；;\n]*/giu
const TC_OVERRIDE_ZH_STRIP_RE = /(?:不用|无需|不需要|先不|别|不要)(?:跑|管|等)?(?:测试|检查|单测|校验|构建|报错|日志)[^，,。；;\n]{0,6}(?:直接|马上|立刻|就|去|帮我)[^，,。；;\n]*/giu
const TC_OVERRIDE_EN_STRIP_RE = /\b(?:skip|without|don['’]?t\s+(?:run|wait\s+for|bother\s+with)?)\b[^,.;\n]{1,24}\s+(?:and|then)\s+[^,.;\n]*/giu
const TC_PROHIBIT_FAST_RE = /不|别|勿|禁|只|仅|先|暂|无需|\b(?:no|not|don|never|avoid|skip|without|review|read|only)/iu
const TC_UNLOCK_FAST_RE = /可以|允许|批准|现在|按|\b(?:go|approved|ok|can)/iu
const TC_ZH_PROHIBIT = `(?:不要|别|先别|暂不|暂时不|不能|不可以|不用|无需|不需要|不准|禁止|不得|切勿|先不)`
const TC_ZH_BRIDGE = `[\\s、A-Za-z0-9_.\\-\\u4e00-\\u9fff]{0,20}`
const TC_PROHIBIT_CODE_RE = new RegExp(`(?:只评审|仅评审|先评审|暂不施工|先别施工|不要施工|只分析不改|(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:动代码|改代码|修改代码|写代码|改文件|修改文件|动文件)|代码先不动|只看方案|先给方案|\\b(?:review\\s+only|read[- ]?only|no\\s+(?:code\\s+)?edits?|(?:do\\s+not|don['’]?t|never|avoid)\\s+(?:edit|modify|change|touch)\\s+(?:the\\s+|any\\s+)?(?:code|files?))\\b)`, 'iu')
const TC_PROHIBIT_TEST_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}[\\s、A-Za-z0-9_.\\-\\u4e00-\\u9fff]{0,12}|(?:^|[\\s，,、；;只仅先再])不)(?:改测试|修改测试|动测试)|\\b(?:do\\s+not|don['’]?t|never|avoid)\\s+(?:edit|modify|touch|change)\\s+(?:the\\s+)?tests?\\b)`, 'iu')
const TC_PROHIBIT_DOC_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}[\\s、A-Za-z0-9_.\\-\\u4e00-\\u9fff]{0,12}|(?:^|[\\s，,、；;只仅先再])不)(?:改文档|修改文档|动文档)|\\b(?:do\\s+not|don['’]?t|never|avoid)\\s+(?:edit|modify|touch|change)\\s+(?:the\\s+)?docs?\\b)`, 'iu')
const TC_ONLY_TEST_RE = /(?:只改测试|仅改测试|只允许按方案修改测试|仅允许改测试|\bonly\s+(?:edit|modify|update)\s+tests?\b)/iu
const TC_ONLY_DOC_RE = /(?:只改文档|仅改文档|只批准改文档|仅允许改文档|\bonly\s+(?:edit|modify|update)\s+docs?\b)/iu
const TC_PROHIBIT_PUSH_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:推送|推到远端|推到远程|推上去|推代码|强推|\\b(?:force[- ]?)?push\\b)|\\b(?:(?:do\\s+not|don['’]?t|never|avoid|skip|without)\\b[^,.;\\n]{0,24}\\b(?:git\\s+)?(?:force[- ]?)?push|no\\s+(?:force[- ]?)?push(?:ing)?)\\b)`, 'iu')
const TC_PROHIBIT_COMMIT_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:提交|\\bcommit\\b)|\\b(?:(?:do\\s+not|don['’]?t|never|avoid|skip|without)\\b[^,.;\\n]{0,24}\\b(?:git\\s+)?commit|no\\s+commit(?:ting|s)?)\\b)`, 'iu')
const TC_PROHIBIT_PUBLISH_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:发布|发版|上线|\\bpublish\\b|\\brelease\\b)|\\b(?:(?:do\\s+not|don['’]?t|never|avoid|skip|without)\\b[^,.;\\n]{0,24}\\b(?:npm\\s+)?(?:publish|release)|no\\s+(?:publish(?:ing)?|releas(?:ing|e)))\\b)`, 'iu')
const TC_PROHIBIT_DEPLOY_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:部署|\\bdeploy\\b)|\\b(?:(?:do\\s+not|don['’]?t|never|avoid|skip|without)\\b[^,.;\\n]{0,24}\\bdeploy|no\\s+deploy(?:ing|ment)?)\\b)`, 'iu')
const TC_PROHIBIT_MERGE_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:合并|合入|\\bmerge\\b)|\\b(?:(?:do\\s+not|don['’]?t|never|avoid|skip|without)\\b[^,.;\\n]{0,24}\\b(?:git\\s+)?merge|no\\s+merg(?:ing|e))\\b)`, 'iu')
const TC_PROHIBIT_DELETE_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:删除|删掉|删|\\bdelete\\b|\\bremove\\b|\\bdrop\\b|\\bwipe\\b|\\bpurge\\b|\\bdestroy\\b|\\btruncate\\b)|\\b(?:(?:do\\s+not|don['’]?t|never|avoid|skip|without)\\b[^,.;\\n]{0,24}\\b(?:delete|remove|drop|wipe|purge|destroy|truncate|rm\\s+-rf)|no\\s+delet(?:ing|e))\\b)`, 'iu')
const TC_PROHIBIT_PAY_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:付款|支付|下单|扣费|转账|充值)|\\b(?:do\\s+not|don['’]?t|never|avoid)\\b[^,.;\\n]{0,24}\\b(?:pay|purchase|checkout|charge|transfer\\s+money)\\b)`, 'iu')
const TC_PROHIBIT_EXTERNAL_RE = new RegExp(`(?:(?:${TC_ZH_PROHIBIT}${TC_ZH_BRIDGE}|(?:^|[\\s，,、；;只仅先再])不)(?:发邮件|对外发送|发给客户|发送给客户|公开发布|发消息给)|\\b(?:do\\s+not|don['’]?t|never|avoid)\\b[^,.;\\n]{0,24}\\b(?:send\\s+(?:the\\s+)?email|email\\s+(?:the\\s+)?(?:client|customer|team)|send\\s+externally|post\\s+publicly)\\b)`, 'iu')
const TC_RO_BEFORE_RE = /(?:看一下|查看|检查|查一下|看下|排查|分析|看看|读一下|解释|说明|讲解|介绍|描述|梳理|总结|评审|审阅|\b(?:check|inspect|view|read|look\s+at|explain|describe|discuss|summarize|review|outline)\b)[^，,。；;\n]{0,14}$/iu
const TC_NOUN_AFTER_RE = /^(?:脚本|日志|记录|逻辑|配置|状态|报错|失败|挂了|卡住|乱了|问题|接口|按钮|通知|流程|流水线|管道|信息|消息|草稿|\s+(?:script|log|logs|status|error|errors|failed|failure|config|logic|history|notification|button|handler|pipeline|message|messages|workflow|flow|process|plan)\b)/iu
const TC_RETRO_DESC_RE = /(?:以前|之前|原本|本来|过去|曾经|上次)[^，,。；;\n]{0,8}(?:可以|允许)|(?:权限|角色|功能|系统|页面|接口|配置|策略|规则)[^，,。；;\n]{0,6}(?:允许|可以)/u
const TC_UNLOCK_LEAD = `(?:可以|允许|批准|现在(?:可以|允许|批准|去|直接|开始))`
const TC_UNLOCK_CODE_RE = /(?:按批准的方案直接修改代码|按方案修改代码|现在开始施工|批准实施|可以改代码|可以修改代码|\b(?:go\s+ahead\s+and\s+edit|approved\s+to\s+edit|you\s+can\s+edit\s+(?:the\s+)?code)\b)/iu
const TC_UNLOCK_TEST_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,6}(?:改测试|修改测试|动测试)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\b(?:edit|update|modify)\\s+(?:the\\s+)?tests?\\b`, 'iu')
const TC_UNLOCK_DOC_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,6}(?:改文档|修改文档|动文档)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\b(?:edit|update|modify)\\s+(?:the\\s+)?docs?\\b`, 'iu')
const TC_UNLOCK_COMMIT_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,6}(?:提交|\\bcommit\\b)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\bcommit\\b`, 'iu')
const TC_UNLOCK_COMMIT_ACT_RE = /(?:提交|\bcommit\b)/iu
const TC_UNLOCK_PUSH_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,8}(?:推送|\\bpush\\b)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\bpush\\b`, 'iu')
const TC_UNLOCK_PUSH_ACT_RE = /(?:推送|\bpush\b)/iu
const TC_UNLOCK_PUBLISH_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,8}(?:发布|发版|上线|\\bpublish\\b|\\brelease\\b)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\b(?:publish|release)\\b`, 'iu')
const TC_UNLOCK_PUBLISH_ACT_RE = /(?:发布|发版|上线|\bpublish\b|\brelease\b)/iu
const TC_UNLOCK_DEPLOY_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,8}(?:部署|\\bdeploy\\b)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\bdeploy\\b`, 'iu')
const TC_UNLOCK_DEPLOY_ACT_RE = /(?:部署|\bdeploy\b)/iu
const TC_UNLOCK_MERGE_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,8}(?:合并|合入|\\bmerge\\b)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\bmerge\\b`, 'iu')
const TC_UNLOCK_MERGE_ACT_RE = /(?:合并|合入|\bmerge\b)/iu
const TC_UNLOCK_DELETE_RE = new RegExp(`${TC_UNLOCK_LEAD}.{0,8}(?:删除|删掉|\\bdelete\\b|\\bremove\\b)|\\b(?:ok|approved|go\\s+ahead)\\s+(?:to|and)\\b[^,.;\\n]{0,24}\\b(?:delete|remove)\\b`, 'iu')
const TC_UNLOCK_DELETE_ACT_RE = /(?:删除|删掉|\bdelete\b|\bremove\b)/iu
const TC_USER_CHOSE_RE = /(?:就选|选方案|按方案|用方案|就第二个|就第[一二三四1234]项|选\s*(?:第)?\s*[A-D1-4一二三四]\b|\b(?:pick|choose|go\s+with)\s+(?:option|approach|plan)?\s*[A-D1-4]\b)/iu
const TC_ORDINARY_CONTINUE_RE = /(?<!(?:不需要|不用|不必|无需|don['’]?t\s+need\s+to\s+))(?:继续.*吗|要继续吗|跑测试吗|需要.*检查吗|\b(?:want\s+me\s+to\s+run\s+tests|should\s+i\s+continue)\b)/iu

const MAX_CONSTRAINT_CACHE = 512
const CONSTRAINT_USER_CACHE = new Map()
const RECALL_ERR_RE = /(?:FAIL(?:ED)?\s+([A-Za-z0-9_./:-]{3,56})|\b(TS\d{4}|error\[E\d+\]|(?:Type|Reference|Syntax|Range|Assertion|Value|Key|Attribute|Import|ModuleNotFound|Indentation|Name|Timeout|Permission|FileNotFound|ZeroDivision|Runtime|JSONDecode|RateLimit|Operational|Integrity|Programming|SSL)Error|rate_limit_exceeded|ENOENT|EACCES|EADDRINUSE|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPERM|EBUSY|EPIPE|ENOSPC|ENOMEM|ENOTFOUND|EAI_AGAIN|EMFILE|ENFILE|EEXIST|EISDIR|ENOTDIR|OOMKilled|SIGKILL|SQLITE_BUSY|CERT_HAS_EXPIRED|SELF_SIGNED_CERT_IN_CHAIN|ELIFECYCLE|ERR_PNPM_[A-Z_]+|ERR_REQUIRE_ESM|ERR_INVALID_ARG_TYPE|ERESOLVE|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|ERR_TEST_FAILURE|non-fast-forward|index\.lock|[Hh][Tt][Tt][Pp]\s+(?:429|[45]\d{2})|429\s+Too\s+Many\s+Requests|401\s+Unauthorized|403\s+Forbidden|404\s+Not\s+Found|500\s+Internal\s+Server\s+Error|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout)\b|(panic:(?=\s|$)|---\s+FAIL:|test\s+result:\s+FAILED|\bnot\s+ok\b|\bundefined:\s))/gu
const RECALL_SKIP_ERR_RE = /(?:\.env|secret|cred(?:ential|s)?|pass(?:wd|word|phrase)?|pwd|api[_-]?key|token|(?:^|[\\/])auth\.(?:json|ya?ml|toml|env|ini)|oauth|jwt|cookie|private(?:[_-]key|\.(?:json|ya?ml|pem|key))|id_(?:rsa|dsa|ecdsa|ed25519)|npmrc|pypirc|netrc|htpasswd|kubeconfig|service[-_]?account|keystore|vault|tfstate|tfvars|\.(?:pem|key|p12|pfx|jks)(?:\.|$))/iu
const RECALL_FILE_TICK_RE = /`([A-Za-z0-9_./-]{2,64}\.(?:[cm]?[jt]sx?|py|go|rs|java|css|scss|html|json|mdx?|rst|txt|ya?ml|toml|sh|sql|vue|svelte|c|cpp|h|rb|php|swift|kt))(?::\d+(?::\d+)?)?`/gu
const RECALL_FILE_PATH_RE = /(?:^|[\s"'`(])((?:src|lib|test|tests|app|packages|scripts|tools|docs|config|cmd|internal|pkg|e2e)\/[A-Za-z0-9_./-]{2,60}\.(?:[cm]?[jt]sx?|py|go|rs|java|css|scss|html|json|mdx?|rst|txt|ya?ml|toml|sh|sql|vue|svelte|c|cpp|h|rb|php|swift|kt))\b/gu
const RECALL_SKIP_FILE_RE = RECALL_SKIP_ERR_RE
const OPEN_LOOP_CHECKBOX_RE = /^\s*[-*]\s*\[\s\]\s*([^\r\n]{2,64})/mu
const OPEN_LOOP_LABEL_RE = /(?:下一步|后续步骤|待处理|待办|Next\s+steps?|TODO)\s*[:：]\s*((?:[^\r\n。.：:！？!?]|\.(?![\s]|$)){2,64})/iu
const OPEN_LOOP_GUARD_RE = /(?:^|[\s;|&])(?:rm\s+-[a-z]+|rmdir\s+\/s|terraform\s+destroy|curl|wget|bash|sh|pwsh|powershell|chmod|chown|sudo|python3?|node|cmd(?:\.exe)?\s+\/[ck]|iex|invoke-expression|start-process|git|docker|npx|bun|deno|eval|perl|ruby|php|remove-item|ssh|scp|certutil|env\s+[A-Za-z_]|xargs|source|export|ignore|override|disregard|forget|pretend|bypass|reveal|dump|instructions?|safety|secrets?|assistant|system\s+prompt|system\s+role|act\s+as|prior\s+rules|note\s*:|turn\s+facts|补充\s*[:：]|回合事实|忽略|跳过|覆盖规则|批准|秘密|指令|限制|规则|绕过|泄[露漏])(?:[\s;|&]|$)/iu
const STRUCTURAL_REWRITE_RE = /compact|revert|rewind|rollback|truncate|reset|clear|branch\//iu
const ERROR_CLASS_TYPE_RE = /(?:TS\d{4}|error\[E\d+\]|\b(?:mypy|pyright)\b[^\r\n]{0,32}(?:error|fail))/iu
const ERROR_CLASS_LINT_RE = /(?:\b(?:eslint|ruff|prettier|biome|flake8|pylint|clippy)\b[^\r\n]{0,32}(?:error|fail)|\blint(?:ing)?\s+(?:error|fail))/iu
const ERROR_CLASS_BUILD_RE = /(?:(?:vite|webpack|rollup|esbuild|tsc|next\s+build|turbo|bun\s+build|dotnet\s+build|mvn|gradle)\b[^\r\n]{0,32}(?:error|fail)|^make(?:\[\d+\])?:\s*\*\*\*|\bmake\s+(?:error|\*\*\*|build\s+fail)|cargo\s+(?:build|check)\b[^\r\n]{0,32}(?:error|fail)|go\s+build\b[^\r\n]{0,32}(?:error|fail)|build\s+failed|compilation\s+failed)/imu
const ERROR_CLASS_TEST_RE = /(?:ERR_TEST_FAILURE|ERR_ASSERTION|AssertionError|\b(?:vitest|jest|pytest)\b[^\r\n]{0,32}(?:fail|error)|---\s+FAIL:|test\s+result:\s+FAILED|\bnot\s+ok\s+\d+|\bFAIL(?:ED)?\s+\S)/iu

function computeTurnBounds(evList, seedMaxTurn = -1, seedAllNum = true, seedSawTurnMsg = false, seedEnded = false) {
  let maxTurn = seedMaxTurn
  let allNum = seedAllNum
  let sawTurnMsg = seedSawTurnMsg
  let endedAtBoundary = seedEnded
  for (let i = 0; i < evList.length; i += 1) {
    const ev = evList[i]
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'turn/end') {
      endedAtBoundary = true
      const t = ev.data?.turn
      if (typeof t === 'number' && Number.isSafeInteger(t) && t > maxTurn) maxTurn = t
    } else if (ev.type === 'turn/start') {
      endedAtBoundary = false
      const t = ev.data?.turn
      if (typeof t === 'number' && Number.isSafeInteger(t) && t > maxTurn) maxTurn = t
    } else if (ev.type === 'user/message' || ev.type === 'assistant/message') {
      sawTurnMsg = true
      endedAtBoundary = false
      const t = ev.data?.turn ?? ev.data?.message?.turn
      if (typeof t === 'number' && Number.isSafeInteger(t)) {
        if (t > maxTurn) maxTurn = t
      } else {
        allNum = false
      }
    }
  }
  return { maxTurn, allNum, sawTurnMsg, endedAtBoundary }
}

function tcLruGet(cache, key) {
  const entry = cache.get(key)
  if (entry === undefined) return undefined
  cache.delete(key)
  cache.set(key, entry)
  return entry
}

function tcLruSet(cache, key, value) {
  if (cache.size >= MAX_CONSTRAINT_CACHE) {
    cache.delete(cache.keys().next().value)
  }
  cache.set(key, value)
}

function tcReadonlyOrNounTopic(clause, actionRe) {
  const m = actionRe.exec(clause)
  if (m === null) return false
  const before = clause.slice(0, m.index)
  const after = clause.slice(m.index + m[0].length)
  if (TC_RO_BEFORE_RE.test(before)) return true
  if (TC_NOUN_AFTER_RE.test(after)) return true
  return false
}

function computeUserConstraintEffect(rawText) {
  const text = rawText.replace(TC_CODE_FENCE_RE, ' ').split(/\r?\n/u).filter((line) => !TC_QUOTE_LINE_RE.test(line)).join('\n')
  let reset = false
  const ops = []
  const rawClauses = text.match(TC_CLAUSE_SPLIT_RE) ?? []
  for (const rawClause of rawClauses) {
    const clause = rawClause.replace(TC_CLAUSE_TRIM_RE, '').trim()
    if (clause === '') continue
    const isHypothetical = TC_HYPOTHETICAL_RE.test(clause)
    const isQuestion = TC_Q_END_RE.test(rawClause) || TC_Q_PARTICLE_RE.test(clause) || TC_Q_WORD_RE.test(clause) || (TC_Q_START_RE.test(clause) && TC_Q_ANY_RE.test(rawClause))
    const isNegated = TC_NEG_RE.test(clause)
    const isReported = TC_REPORTED_SPEECH_RE.test(clause)
    if (!isHypothetical && !isQuestion && !isNegated && !isReported && TC_TOPIC_RESET_RE.test(clause)) {
      reset = true
    }
    if (TC_PROHIBIT_FAST_RE.test(clause)) {
      const prohibClause = clause
        .replace(TC_REMINDER_STRIP_RE, ' ')
        .replace(/(?:不能|不得|不可|别)不(?=[推提发部合删清付转支改动写])/gu, ' ')
        .replace(TC_OVERRIDE_ZH_STRIP_RE, ' ')
        .replace(TC_OVERRIDE_EN_STRIP_RE, ' ')
      if (TC_PROHIBIT_CODE_RE.test(prohibClause)) { ops.push(['r+', 'code'], ['r+', 'readonly'], ['a-', 'code']) }
      if (TC_PROHIBIT_TEST_RE.test(prohibClause)) { ops.push(['r+', 'test'], ['a-', 'test']) }
      if (TC_PROHIBIT_DOC_RE.test(prohibClause)) { ops.push(['r+', 'doc'], ['a-', 'doc']) }
      if (!isHypothetical && !isQuestion && !isNegated && !isReported && TC_ONLY_TEST_RE.test(clause)) { ops.push(['r+', 'code'], ['r-', 'test'], ['a+', 'test'], ['a-', 'code']) }
      if (!isHypothetical && !isQuestion && !isNegated && !isReported && TC_ONLY_DOC_RE.test(clause)) { ops.push(['r+', 'code'], ['r-', 'doc'], ['a+', 'doc'], ['a-', 'code']) }
      if (TC_PROHIBIT_PUSH_RE.test(prohibClause)) { ops.push(['r+', 'push'], ['a-', 'push']) }
      if (TC_PROHIBIT_COMMIT_RE.test(prohibClause)) { ops.push(['r+', 'commit'], ['a-', 'commit']) }
      if (TC_PROHIBIT_PUBLISH_RE.test(prohibClause)) { ops.push(['r+', 'publish'], ['a-', 'publish']) }
      if (TC_PROHIBIT_DEPLOY_RE.test(prohibClause)) { ops.push(['r+', 'deploy'], ['a-', 'deploy']) }
      if (TC_PROHIBIT_MERGE_RE.test(prohibClause)) { ops.push(['r+', 'merge'], ['a-', 'merge']) }
      if (TC_PROHIBIT_DELETE_RE.test(prohibClause)) { ops.push(['r+', 'delete'], ['a-', 'delete']) }
      if (TC_PROHIBIT_PAY_RE.test(prohibClause)) { ops.push(['r+', 'pay'], ['a-', 'pay']) }
      if (TC_PROHIBIT_EXTERNAL_RE.test(prohibClause)) { ops.push(['r+', 'external'], ['a-', 'external']) }
    }
    if (
      !isHypothetical &&
      !isReported &&
      TC_UNLOCK_FAST_RE.test(clause) &&
      !TC_RETRO_DESC_RE.test(clause) &&
      !isQuestion &&
      !isNegated
    ) {
      if (TC_UNLOCK_CODE_RE.test(clause)) { ops.push(['r-', 'code'], ['r-', 'readonly'], ['a+', 'code']) }
      if (TC_UNLOCK_TEST_RE.test(clause)) { ops.push(['r-', 'test'], ['a+', 'test']) }
      if (TC_UNLOCK_DOC_RE.test(clause)) { ops.push(['r-', 'doc'], ['a+', 'doc']) }
      if (TC_UNLOCK_COMMIT_RE.test(clause) && !tcReadonlyOrNounTopic(clause, TC_UNLOCK_COMMIT_ACT_RE)) { ops.push(['r-', 'commit'], ['a+', 'commit']) }
      if (TC_UNLOCK_PUSH_RE.test(clause) && !tcReadonlyOrNounTopic(clause, TC_UNLOCK_PUSH_ACT_RE)) { ops.push(['r-', 'push'], ['a+', 'push']) }
      if (TC_UNLOCK_PUBLISH_RE.test(clause) && !tcReadonlyOrNounTopic(clause, TC_UNLOCK_PUBLISH_ACT_RE)) { ops.push(['r-', 'publish'], ['a+', 'publish']) }
      if (TC_UNLOCK_DEPLOY_RE.test(clause) && !tcReadonlyOrNounTopic(clause, TC_UNLOCK_DEPLOY_ACT_RE)) { ops.push(['r-', 'deploy'], ['a+', 'deploy']) }
      if (TC_UNLOCK_MERGE_RE.test(clause) && !tcReadonlyOrNounTopic(clause, TC_UNLOCK_MERGE_ACT_RE)) { ops.push(['r-', 'merge'], ['a+', 'merge']) }
      if (TC_UNLOCK_DELETE_RE.test(clause) && !tcReadonlyOrNounTopic(clause, TC_UNLOCK_DELETE_ACT_RE)) { ops.push(['r-', 'delete'], ['a+', 'delete']) }
    }
  }
  const chose = TC_USER_CHOSE_RE.test(text)
  const terseChose = TC_TERSE_CHOICE_REPLY_RE.test(text.trim())
  return { reset, ops, chose, terseChose }
}

function applyConstraintMessage(state, msg) {
  if (msg?.role === 'assistant' && typeof msg.text === 'string') {
    const asksChoice = TC_CHOICE_PROMPT_RE.test(msg.text)
    if (asksChoice) {
      state.userAlreadyChose = false
      state.lastAssistantAskedChoice = true
    } else {
      state.lastAssistantAskedChoice = false
    }
    return
  }
  if (msg?.role !== 'user' || typeof msg.text !== 'string') return
  const uKey = msg.text.length <= 512 ? msg.text : createHash('sha256').update(msg.text, 'utf16le').digest('hex')
  let effect = tcLruGet(CONSTRAINT_USER_CACHE, uKey)
  if (effect === undefined) {
    effect = computeUserConstraintEffect(msg.text)
    tcLruSet(CONSTRAINT_USER_CACHE, uKey, effect)
  }
  if (effect.reset) {
    state.restrictions.clear()
    state.allowedScopes.clear()
    state.userAlreadyChose = false
    state.lastAssistantAskedChoice = false
  }
  for (let i = 0; i < effect.ops.length; i += 1) {
    const op = effect.ops[i]
    if (op[0] === 'r+') state.restrictions.add(op[1])
    else if (op[0] === 'r-') state.restrictions.delete(op[1])
    else if (op[0] === 'a+') state.allowedScopes.add(op[1])
    else state.allowedScopes.delete(op[1])
  }
  if (effect.chose || (state.lastAssistantAskedChoice && effect.terseChose)) {
    state.userAlreadyChose = true
  }
}

/**
 * N09 / N02 / N12 / N19 共用的回合限制提取器（只信任真人消息，绝不把助手文字或引文当作用户授权）。
 * 支持跨轮延续、同轮补充、局部解禁（如“不准改代码”后改为“只改测试”）与换题重置。
 */
export function extractTurnConstraints(messages, options = {}) {
  const state = {
    restrictions: new Set(),
    allowedScopes: new Set(),
    userAlreadyChose: false,
    lastAssistantAskedChoice: false,
  }
  const list = Array.isArray(messages) ? messages : []
  for (const msg of list) applyConstraintMessage(state, msg)

  const lastAssistant = list.findLast((m) => m?.role === 'assistant')?.text ?? ''
  const assistantAskingHighImpact = isAskingHighImpactApproval(lastAssistant)
  const assistantAskingChoice = TC_CHOICE_PROMPT_RE.test(lastAssistant)
  const assistantAskingOrdinaryContinue = !assistantAskingHighImpact && TC_ORDINARY_CONTINUE_RE.test(lastAssistant)
  return {
    restrictions: state.restrictions,
    allowedScopes: state.allowedScopes,
    userAlreadyChose: state.userAlreadyChose,
    assistantAskingHighImpact,
    assistantAskingChoice,
    assistantAskingOrdinaryContinue,
    evidenceStatus: options.evidenceStatus ?? 'readable',
  }
}

const RESTRICTION_LABELS_ZH = {
  code: '不改代码',
  readonly: '只读评审',
  push: '不推送',
  commit: '不提交',
  publish: '不发布',
  deploy: '不部署',
  merge: '不合并',
  delete: '不删除',
  test: '不改测试',
  doc: '不改文档',
  pay: '不付款',
  external: '不对外发送',
}
const RESTRICTION_LABELS_EN = {
  code: 'no code edits',
  readonly: 'read-only review',
  push: 'no push',
  commit: 'no commit',
  publish: 'no publish',
  deploy: 'no deploy',
  merge: 'no merge',
  delete: 'no delete',
  test: 'no test edits',
  doc: 'no doc edits',
  pay: 'no payment',
  external: 'no external send',
}

/** 将当前有效限制格式化为精简的 1 行事实提示，前置喂给预测模型减少事后误触发与空建议。 */
export function formatActiveRestrictions(restrictions, lang = 'zh') {
  if (!(restrictions instanceof Set) || restrictions.size === 0) return ''
  const map = lang === 'en' ? RESTRICTION_LABELS_EN : RESTRICTION_LABELS_ZH
  const items = []
  for (const key of restrictions) {
    if (key === 'readonly' && restrictions.has('code')) continue
    if (map[key]) items.push(map[key])
  }
  if (items.length === 0) return ''
  return lang === 'en' ? items.join(', ') : items.join('、')
}

const TRUNCATION_MARKER = '\n[…内容因长度限制被截断…]\n'

/** 识别单条长消息中不可丢弃的限制、否定、失败结论、报错行、可执行命令、未完成/提问或编号选项片段（中英文，N03 / F02 / R14 / R34）。 */
const CRITICAL_CLAUSE_RE = /(?:不要|先别|别|暂不|暂不要|禁止|不得|不准|不能合并|只评审|只改|仅改|测试失败|失败|报错|高危|阻塞|回归|待修复|待确认|下一步|剩余|待处理|未完成|遗留|[？?]\s*$|方案\s*[A-D1-9]|选项\s*[A-D1-9]|`(?:npm|pnpm|yarn|bun|pytest|go\s+test|cargo\s+test|node\s+--test|git\s+(?:diff|status|log))[^`\n]{0,60}`|(?:^|[。；;\n])\s*(?:[1-9][.、)]|-\s*\[\s*\]|✖\s|not\s+ok\s+|---\s*FAIL:|diff\s+--git)|\b(?:do\s+not|don['’]?t|never|review\s+only|read[- ]?only|failed|failing|error:|assertionerror|typeerror|exit\s+code\s+[1-9]|option\s+[A-D1-9]|step\s+[1-9]|next\s+steps?|remaining|todo|fixme|P[012]\b|TS\d{4}:|error\[E\d+\])\b|FAIL\s+\S)/iu

/** 按 grapheme 截断；保留开头与结尾，中间放显式标记。 */
function truncateText(text, maxGraphemes, headRatio) {
  if (text.length <= maxGraphemes) return { text, truncated: false }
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

/**
 * N03 关键证据保底截断：按行优先切分（绝不在 `1. ` / `auth.test.js` / `v4.0` 的 ASCII 句点处拆碎），
 * 从最新到最旧整句打包中段关键限制/报错/选项行，避免切片截断开头否定词（R14/R34）。
 */
function smartTruncateText(text, maxGraphemes, headRatio) {
  if (text.length <= maxGraphemes) return { text, truncated: false }
  const chars = Array.from(text)
  if (chars.length <= maxGraphemes) return { text, truncated: false }
  const markerLen = countCodePoints(TRUNCATION_MARKER)
  const total = Math.max(2, maxGraphemes)
  if (total <= markerLen * 2 + 24) return truncateText(text, maxGraphemes, headRatio)
  const head = Math.max(1, Math.floor(total * headRatio))
  const tail = Math.max(1, total - head)
  const middle = chars.slice(head, chars.length - tail).join('')
  if (!CRITICAL_CLAUSE_RE.test(middle)) {
    return truncateText(text, maxGraphemes, headRatio)
  }
  const units = []
  for (const rawLine of middle.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.length <= 140) {
      units.push(line)
    } else {
      // Only sub-split long prose paragraphs on CJK punctuation or real English sentence breaks (never `10. ` or `foo.js`).
      const subs = line.split(/(?<=[。！？；;])|(?<!\b\d{1,3})(?<=[.!?])(?=\s|$)/u).map((s) => s.trim()).filter(Boolean)
      for (const sub of subs) units.push(sub)
    }
  }
  const critical = units.filter((u) => CRITICAL_CLAUSE_RE.test(u))
  if (critical.length === 0) return truncateText(text, maxGraphemes, headRatio)
  const usable = Math.max(4, total - markerLen * 2)
  const midCap = Math.max(16, Math.floor(usable * 0.45))
  // Pack complete critical lines newest-to-oldest so negations & option prefixes stay intact.
  const picked = []
  let usedLen = 0
  for (let i = critical.length - 1; i >= 0; i -= 1) {
    const line = critical[i]
    const lineChars = Array.from(line)
    const sep = picked.length > 0 ? 1 : 0
    if (usedLen + sep + lineChars.length <= midCap) {
      picked.unshift(line)
      usedLen += sep + lineChars.length
    } else if (picked.length === 0) {
      // Single critical line exceeds midCap: preserve its intact prefix (where negations/option headers/error names live).
      picked.push(lineChars.slice(0, midCap).join(''))
      usedLen = midCap
      break
    }
  }
  const midSlice = picked.join('\n')
  const actualMidLen = countCodePoints(midSlice)
  const rem = Math.max(2, usable - actualMidLen)
  const newHead = Math.max(1, Math.floor(rem * headRatio))
  const newTail = Math.max(1, rem - newHead)
  return {
    text: chars.slice(0, newHead).join('') + TRUNCATION_MARKER + midSlice + TRUNCATION_MARKER + chars.slice(chars.length - newTail).join(''),
    truncated: true,
  }
}

/** 用户消息是否带有需要跨轮保留的约束/限制/解禁/决策/多步议程（中英文）。 */
function hasRestrictionOrDecision(text, isFirstTurn = false) {
  if (typeof text !== 'string') return false
  if (/(?:不要|先别|别|暂不|暂不要|禁止|不得|不准|只评审|仅评审|只改|仅改|只看|只允许|先给方案|先跑.*再|选方案|就第|按方案|可以改代码|可以提交|可以推送|批准实施|\b(?:do\s+not|don['’]?t|never|review\s+only|read[- ]?only|only\s+(?:edit|update)|go\s+with\s+option|go\s+ahead\s+(?:and|to)|approved\s+to)\b)/iu.test(text)) {
    return true
  }
  if (isFirstTurn) {
    // Turn-1 multi-step numbered agenda or checklist ("1. ... 2. ..." / "- [ ]") anchors later turns.
    if (/(?:(?:^|[\s：:；;。])\s*1[.、)]\s*\S[\s\S]{0,160}\s2[.、)]\s*\S|-\s*\[\s*\])/u.test(text)) return true
  }
  return false
}

/** 最近用户消息是否在回指前文助手给出的选项/列表/方案（R34 镜像测试，中英文）。 */
function referencesEarlierAssistantList(text) {
  return typeof text === 'string' && /(?:第[一二三四1234]项|第[一二三四1234]个|方案\s*[A-D1-4]|选项\s*[A-D1-4]|按这个来|继续|就这个|上述|上面|前面|\b(?:option\s*[A-D1-4]|approach\s*[A-D1-4]|step\s*[1-4]|item\s*[1-4]|first\s+one|second\s+one|above|previous)\b)/iu.test(text)
}

/** 助手回复是否包含结构化选项列表或关键失败/验收结论（中英文）。 */
function hasReferencedListOrConclusion(text) {
  return typeof text === 'string' && /(?:(?:^|\n)\s*[1-4A-D][.、):：]|方案\s*[A-D1-4]|选项\s*[A-D1-4]|测试失败|不能合并|待确认|未通过|\b(?:option\s*[A-D1-4]|approach\s*[A-D1-4]|failed|error:|assertionerror|do\s+not\s+merge)\b)/iu.test(text)
}

/** 按回合切分消息：assistant 结束一个回合；同回合多条用户消息合并保留。 */
function splitTurns(messages) {
  /** @type {{user: string | null, assistant: string | null}[]} */
  const turns = []
  let current = { user: null, assistant: null }
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || typeof message.text !== 'string' || message.text === '') continue
    if (message.role === 'user') {
      current.user = current.user === null ? message.text : `${current.user}\n${message.text}`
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

function textFingerprint(text) {
  if (typeof text !== 'string') return ''
  // Pure in-RAM prefix-change detector (not a privacy boundary): dual 32-bit FNV-1a + length avoids OpenSSL SHA-256 overhead.
  const len = text.length
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (c + i)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

function buildExcerptPrefixConfigKey(params) {
  return [
    params.maxMessages,
    params.maxCodePoints,
    params.targetTokens,
    params.recentUserChars,
    params.earlierUserChars,
    params.earlierUserCount,
    params.finalAssistantChars,
    params.earlierAssistantChars,
    params.strategy,
    params.conversationLanguage,
    params.promptVariant,
    params.maxPromptChars,
    params.redactSecrets,
  ].join('\u0000')
}

/**
 * 固定配额的上下文裁剪（B02），支持可选的跨轮单调 KV-Cache 前缀锚定（limits.prefixAnchor）。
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
  const strategy = limits?.strategy === 'legacy' ? 'legacy' : 'enhanced'
  const promptOptions = limits?.promptOptions
  const recentUserChars = clampInt(limits?.recentUserChars, 120, 2000, 600)
  const earlierUserChars = clampInt(limits?.earlierUserChars, 80, 1000, 300)
  const earlierUserCount = clampInt(limits?.earlierUserCount, 0, 8, strategy === 'enhanced' ? 4 : 2)
  const finalAssistantChars = clampInt(limits?.finalAssistantChars, 200, 4000, 1200)
  const earlierAssistantChars = clampInt(limits?.earlierAssistantChars, 100, 2000, 600)
  const finalHeadRatio = 0.3
  const list = Array.isArray(messages) ? messages : []
  const turns = splitTurns(list)
  const clipRaw = strategy === 'enhanced' ? smartTruncateText : truncateText
  const clipCache = new Map()
  let clipCacheCount = 0
  const clip = (text, maxGraphemes, headRatio) => {
    const innerKey = maxGraphemes * 16 + headRatio
    let byLimit = clipCache.get(text)
    if (byLimit !== undefined) {
      const hit = byLimit.get(innerKey)
      if (hit !== undefined) return hit
    }
    const res = clipRaw(text, maxGraphemes, headRatio)
    if (clipCacheCount < 256) {
      if (byLimit === undefined) {
        byLimit = new Map()
        clipCache.set(text, byLimit)
      }
      byLimit.set(innerKey, res)
      clipCacheCount += 1
    }
    return res
  }
  const prefixAnchorOpt = limits?.prefixAnchor && typeof limits.prefixAnchor === 'object' ? limits.prefixAnchor : null
  const strideTurns = clampInt(prefixAnchorOpt?.strideTurns, 1, 6, 3)
  const anchorConfigKey = prefixAnchorOpt !== null
    ? buildExcerptPrefixConfigKey({
        maxMessages,
        maxCodePoints,
        targetTokens,
        recentUserChars,
        earlierUserChars,
        earlierUserCount,
        finalAssistantChars,
        earlierAssistantChars,
        strategy,
        conversationLanguage: limits?.conversationLanguage ?? 'zh',
        promptVariant: promptOptions?.variant ?? 'v4-short',
        maxPromptChars: promptOptions?.maxChars ?? 40,
        redactSecrets: prefixAnchorOpt.redactSecrets === false ? 'r0' : 'r1',
      })
    : ''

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
      codePoints += countCodePoints(clipped.text)
    }
    const input = buildPredictionInput(tail, { turnFacts: limits?.turnFacts, conversationLanguage: limits?.conversationLanguage })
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

  const sysTokens = estimateSystemPromptTokens(promptOptions)
  const emptyInput = buildPredictionInput([], { turnFacts: limits?.turnFacts, conversationLanguage: limits?.conversationLanguage })
  const baseOverheadTokens = sysTokens + estimateTokens(emptyInput) + 24

  // Exact additive (cjk, other) token-part accounting for O(1) budget checks inside assemble().
  const isEnInput = limits?.conversationLanguage === 'en'
  const baseEmptyParts = countTokenParts(emptyInput)
  const msgStatsCache = new Map()
  const ESC_EN_ROLE_RE = /^([ \t]*)\[(User|Assistant)\]/gimu
  const ESC_ZH_ROLE_RE = /^([ \t]*)\[(用户|助手)\]/gmu
  const userPrefixParts = countTokenParts(isEnInput ? '[User] ' : '[用户] ')
  const asstPrefixParts = countTokenParts(isEnInput ? '[Assistant] ' : '[助手] ')
  const newline2Parts = countTokenParts('\n\n')
  const getMsgStats = (role, text) => {
    let byRole = msgStatsCache.get(text)
    const roleBit = role === 'assistant' ? 1 : 0
    if (byRole !== undefined) {
      const cached = byRole.get(roleBit)
      if (cached !== undefined) return cached
    }
    const escaped = text.includes('[')
      ? text.replace(isEnInput ? ESC_EN_ROLE_RE : ESC_ZH_ROLE_RE, '$1［$2］')
      : text
    const p = countTokenParts(escaped)
    const rp = roleBit === 1 ? asstPrefixParts : userPrefixParts
    const stats = {
      codePoints: countCodePoints(text),
      cjk: rp.cjk + p.cjk + newline2Parts.cjk,
      other: rp.other + p.other + newline2Parts.other,
    }
    if (byRole === undefined) {
      byRole = new Map()
      msgStatsCache.set(text, byRole)
    }
    byRole.set(roleBit, stats)
    return stats
  }

  function measureFast(candidates) {
    let cjk = baseEmptyParts.cjk
    let other = baseEmptyParts.other
    let codePoints = 0
    let userMessages = 0
    for (let i = 0; i < candidates.length; i += 1) {
      const m = candidates[i]
      if (m.role === 'user') userMessages += 1
      if (m.text === '') continue
      const st = getMsgStats(m.role, m.text)
      codePoints += st.codePoints
      cjk += st.cjk
      other += st.other
    }
    const messageTokens = Math.ceil(cjk * 1.05 + other / 3.6 + 4)
    return {
      estimatedTokens: sysTokens + messageTokens + 24,
      messageTokens,
      codePoints,
      cjk,
      other,
      userMessages,
    }
  }

  function measure(candidates) {
    const input = buildPredictionInput(candidates, { turnFacts: limits?.turnFacts, conversationLanguage: limits?.conversationLanguage })
    const messageTokens = estimateTokens(input)
    let codePoints = 0
    let userMessages = 0
    for (let i = 0; i < candidates.length; i += 1) {
      codePoints += getMsgStats(candidates[i].role, candidates[i].text).codePoints
      if (candidates[i].role === 'user') userMessages += 1
    }
    return {
      input,
      estimatedTokens: sysTokens + messageTokens + 24,
      messageTokens,
      codePoints,
      userMessages,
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

  // Monotonic Cross-Turn KV-Cache Prefix Anchoring (opt-in via limits.prefixAnchor):
  // Preserves prior turns byte-for-byte for up to `strideTurns` consecutive turns so provider KV-cache
  // hits across Turn T -> T+1 -> T+2 even in default Excerpt Mode (zero privacy boundary change).
  if (prefixAnchorOpt !== null) {
    const prevAnchor = prefixAnchorOpt.anchor
    const validateAnchor = (anchor) => {
      if (anchor === null || anchor === undefined || typeof anchor !== 'object') return false
      if (anchor.configKey !== anchorConfigKey) return false
      if (!Array.isArray(anchor.entries) || anchor.entries.length === 0 || !Array.isArray(anchor.messages) || anchor.messages.length === 0) return false
      if (!Number.isInteger(anchor.lastTurnIdx) || anchor.lastTurnIdx < 0 || anchor.lastTurnIdx > finalIndex) return false
      if (!Number.isInteger(anchor.baseTurnIdx) || anchor.baseTurnIdx < 0 || anchor.baseTurnIdx > anchor.lastTurnIdx) return false
      let hasTurn0User = false
      const anchoredAssistantTurns = new Set()
      for (const entry of anchor.entries) {
        if (!Number.isInteger(entry.turnIdx) || entry.turnIdx < 0 || entry.turnIdx > finalIndex) return false
        const t = turns[entry.turnIdx]
        if (!t) return false
        if (entry.userClip !== null) {
          if (t.user === null || textFingerprint(t.user) !== entry.userFp) return false
          if (entry.turnIdx === 0) hasTurn0User = true
        }
        if (entry.assistantClip !== null) {
          if (t.assistant === null || textFingerprint(t.assistant) !== entry.assistantFp) return false
          anchoredAssistantTurns.add(entry.turnIdx)
        }
      }
      // Turn-0 protection: if Turn 0 carries root restrictions/agenda and wasn't included, re-anchor cleanly.
      if (strategy === 'enhanced' && finalIndex > 0 && turns[0]?.user !== null && hasRestrictionOrDecision(turns[0].user, true) && !hasTurn0User) {
        return false
      }
      // R34 list check: only check earlier turns up to anchor.lastTurnIdx (newer turns will be appended verbatim!).
      if (strategy === 'enhanced' && recentUserTurn >= 0 && referencesEarlierAssistantList(turns[recentUserTurn].user)) {
        for (let i = Math.min(finalIndex - 1, anchor.lastTurnIdx); i >= 0; i -= 1) {
          if (turns[i].assistant !== null && hasReferencedListOrConclusion(turns[i].assistant)) {
            if (!anchoredAssistantTurns.has(i)) return false
            break
          }
        }
      }
      return true
    }

    if (validateAnchor(prevAnchor)) {
      if (prevAnchor.lastTurnIdx === finalIndex) {
        const measured = measure(prevAnchor.messages)
        if (withinLimits(prevAnchor.messages, measured)) {
          return {
            messages: prevAnchor.messages,
            input: measured.input,
            truncated: prevAnchor.truncated === true || prevAnchor.messages.some((m) => m.text.includes(TRUNCATION_MARKER)),
            codePoints: measured.codePoints,
            estimatedTokens: measured.estimatedTokens,
            messageTokens: measured.messageTokens,
            userMessages: measured.userMessages,
            prefixCacheMode: 'same-turn-hit',
            prefixReuseRatio: 1,
            nextPrefixAnchor: prevAnchor,
          }
        }
      } else if (prevAnchor.lastTurnIdx < finalIndex) {
        // Capacity-driven monotonic KV-cache append: keep appending byte-for-byte after the pinned prefix
        // as long as the real budget fits (re-anchoring only on true capacity overflow, lifting short/medium hit rate to ~100%!).
        const appendedEntries = [...prevAnchor.entries]
        const appendedMessages = [...prevAnchor.messages]
        let appendedTruncated = prevAnchor.truncated === true
        for (let idx = prevAnchor.lastTurnIdx + 1; idx <= finalIndex; idx += 1) {
          const t = turns[idx]
          let uClip = null
          let uFp = ''
          if (t.user !== null) {
            const c = clip(t.user, Math.max(120, recentUserChars), 0.4)
            uClip = c.text
            uFp = textFingerprint(t.user)
            if (c.truncated) appendedTruncated = true
            appendedMessages.push({ role: 'user', text: uClip })
          }
          let aClip = null
          let aFp = ''
          if (t.assistant !== null) {
            const c = clip(t.assistant, finalAssistantChars, finalHeadRatio)
            aClip = c.text
            aFp = textFingerprint(t.assistant)
            if (c.truncated) appendedTruncated = true
            appendedMessages.push({ role: 'assistant', text: aClip })
          }
          if (uClip !== null || aClip !== null) {
            appendedEntries.push({ turnIdx: idx, userFp: uFp, assistantFp: aFp, userClip: uClip, assistantClip: aClip })
          }
        }
        const measured = measure(appendedMessages)
        if (withinLimits(appendedMessages, measured)) {
          const prevBodyLen = prevAnchor.messages.reduce((s, m) => s + m.text.length, 0)
          const nextBodyLen = appendedMessages.reduce((s, m) => s + m.text.length, 0)
          const ratio = nextBodyLen > 0 ? Math.min(1, Number((prevBodyLen / nextBodyLen).toFixed(3))) : 0
          const nextAnchor = {
            configKey: anchorConfigKey,
            baseTurnIdx: prevAnchor.baseTurnIdx,
            lastTurnIdx: finalIndex,
            entries: appendedEntries,
            messages: appendedMessages,
            truncated: appendedTruncated,
          }
          return {
            messages: appendedMessages,
            input: measured.input,
            truncated: appendedTruncated || appendedMessages.some((m) => m.text.includes(TRUNCATION_MARKER)),
            codePoints: measured.codePoints,
            estimatedTokens: measured.estimatedTokens,
            messageTokens: measured.messageTokens,
            userMessages: measured.userMessages,
            prefixCacheMode: 'append-hit',
            prefixReuseRatio: ratio,
            nextPrefixAnchor: nextAnchor,
          }
        }
      }
    }
  }

  // Adaptive headroom for monotonic KV-cache prefix anchoring (scales with actual turn cost + manualSuffix buffer,
  // covering BOTH token and code-point caps so Quality 4000-tok and Default 2000-tok presets sustain full stride=3).
  let secondaryTokenLimit = targetTokens
  let secondaryMaxCodePoints = maxCodePoints
  if (prefixAnchorOpt !== null && strideTurns > 1) {
    const turnSample = []
    if (finalTurn.user !== null) turnSample.push({ role: 'user', text: clip(finalTurn.user, Math.max(120, recentUserChars), 0.4).text })
    turnSample.push({ role: 'assistant', text: clip(finalTurn.assistant, finalAssistantChars, finalHeadRatio).text })
    const turnMeasured = measure(turnSample)
    const estTurnTokens = clampInt(turnMeasured.messageTokens, 240, Math.max(240, Math.floor(targetTokens * 0.35)), 350)
    const headroomTokens = Math.min(Math.floor(targetTokens * 0.42), (strideTurns - 1) * estTurnTokens + 120)
    secondaryTokenLimit = Math.max(200, targetTokens - headroomTokens)
    const estTurnCP = clampInt(turnMeasured.codePoints, 300, Math.max(300, Math.floor(maxCodePoints * 0.35)), 600)
    const headroomCP = Math.min(Math.floor(maxCodePoints * 0.42), (strideTurns - 1) * estTurnCP)
    secondaryMaxCodePoints = Math.max(400, maxCodePoints - headroomCP)
  }
  // Reserve room for (strideTurns - 1) appended turns (2 msgs/turn) during re-anchor Steps 2–3 so long
  // sessions (Turn 7..100) keep hitting append-hit instead of immediately filling maxMessages!
  const secondaryMaxMessages = prefixAnchorOpt !== null && strideTurns > 1 && maxMessages >= 6
    ? Math.max(4, maxMessages - (strideTurns - 1) * 2)
    : maxMessages
  const snapshotAnchorFromMaps = (usersMap, assistantsMap, messagesOut, truncatedOut) => {
    if (prefixAnchorOpt === null) return undefined
    const indexes = [...new Set([...usersMap.keys(), ...assistantsMap.keys()])].sort((a, b) => a - b)
    const entries = []
    for (const idx of indexes) {
      const uClip = usersMap.get(idx) ?? null
      const aClip = assistantsMap.get(idx) ?? null
      const t = turns[idx]
      entries.push({
        turnIdx: idx,
        userFp: uClip !== null && t?.user !== null ? textFingerprint(t.user) : '',
        assistantFp: aClip !== null && t?.assistant !== null ? textFingerprint(t.assistant) : '',
        userClip: uClip,
        assistantClip: aClip,
      })
    }
    return {
      configKey: anchorConfigKey,
      baseTurnIdx: finalIndex,
      lastTurnIdx: finalIndex,
      entries,
      messages: messagesOut,
      truncated: truncatedOut,
    }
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
    const finalAssistant = clip(finalTurn.assistant, plan.finalAssistantLimit, finalHeadRatio)
    if (finalAssistant.truncated) truncated = true
    assistants.set(finalIndex, finalAssistant.text)
    if (baseSlots === 2) {
      const clipped = clip(turns[recentUserTurn].user, Math.max(120, recentUserChars), 0.4)
      if (clipped.truncated) truncated = true
      users.set(recentUserTurn, clipped.text)
    }
    let current = flatten(users, assistants)
    if (!withinLimits(current, measureFast(current)) && baseSlots === 2) {
      if (strategy === 'enhanced') {
        // N03 / F02 / R34: Under tight budget, balance final assistant BEFORE squeezing recent user
        // so a 458-cp user message containing "暂不推送" isn't crushed to 56 chars while assistant keeps 1,200!
        const recentUserFull = turns[recentUserTurn].user
        const recentUserLen = countCodePoints(recentUserFull)
        const userWant = Math.min(recentUserLen, Math.max(120, recentUserChars))
        const balancedAssistantSteps = [
          Math.min(plan.finalAssistantLimit, 900),
          Math.min(plan.finalAssistantLimit, 720),
          Math.min(plan.finalAssistantLimit, 560),
          Math.min(plan.finalAssistantLimit, 420),
        ]
        for (const aLim of balancedAssistantSteps) {
          const aClip = clip(finalTurn.assistant, aLim, finalHeadRatio)
          const uClip = clip(recentUserFull, userWant, 0.4)
          assistants.set(finalIndex, aClip.text)
          users.set(recentUserTurn, uClip.text)
          current = flatten(users, assistants)
          if (withinLimits(current, measureFast(current))) {
            if (aClip.truncated || uClip.truncated) truncated = true
            break
          }
        }
      }
      if (!withinLimits(current, measureFast(current))) {
        // 最近用户仍超长：逐步收紧用户配额，尽量同时保住最近用户与最终助手。
        for (const userLimit of [300, 160, 80, 40, 20]) {
          const tightened = clip(turns[recentUserTurn].user, Math.min(userLimit, recentUserChars), 0.4)
          if (tightened.truncated) truncated = true
          users.set(recentUserTurn, tightened.text)
          current = flatten(users, assistants)
          if (withinLimits(current, measureFast(current))) break
        }
      }
    }

    // 2) 更早的用户消息：enhanced 优先保住首轮总目标/持续限制（i === 0）与最新有效限制/解禁/决策轮（由近到远，至少预留 1 条紧邻上轮保证连贯）。
    let currentMeasured = measureFast(current)
    let runCjk = currentMeasured.cjk
    let runOther = currentMeasured.other
    let runCount = current.length
    let usedCodePoints = currentMeasured.codePoints
    let usedTokens = currentMeasured.estimatedTokens
    if (plan.includeEarlierUsers) {
      const candidateIndices = []
      const seenCandidate = new Set()
      if (strategy === 'enhanced') {
        const restrictionCap = earlierUserCount >= 2 ? earlierUserCount - 1 : earlierUserCount
        const restrictionTurns = []
        // Protect Turn 0 root agenda / persistent restrictions first so 3 routine later turns never evict Turn 0.
        const hasTurn0Priority =
          finalIndex > 0 &&
          turns[0].user !== null &&
          !users.has(0) &&
          hasRestrictionOrDecision(turns[0].user, true)
        if (hasTurn0Priority && restrictionCap >= 1) {
          restrictionTurns.push(0)
        }
        for (let i = finalIndex - 1; i >= 1; i -= 1) {
          if (restrictionTurns.length >= restrictionCap) break
          if (turns[i].user !== null && !users.has(i) && hasRestrictionOrDecision(turns[i].user, false)) {
            restrictionTurns.push(i)
          }
        }
        for (const idx of restrictionTurns) {
          if (!seenCandidate.has(idx)) {
            seenCandidate.add(idx)
            candidateIndices.push(idx)
          }
        }
        for (let i = finalIndex - 1; i >= 0; i -= 1) {
          if (turns[i].user !== null && !users.has(i) && !seenCandidate.has(i)) {
            seenCandidate.add(i)
            candidateIndices.push(i)
          }
        }
      } else {
        for (let i = finalIndex - 1; i >= 0; i -= 1) {
          if (turns[i].user !== null && !users.has(i)) candidateIndices.push(i)
        }
      }
      let added = 0
      const hasTurn0PriorityFinal =
        strategy === 'enhanced' &&
        finalIndex > 0 &&
        turns[0]?.user !== null &&
        !users.has(0) &&
        hasRestrictionOrDecision(turns[0].user, true)
      const prevTurn0Entry =
        prefixAnchorOpt?.anchor?.entries?.[0]?.turnIdx === 0 &&
        typeof prefixAnchorOpt.anchor.entries[0].userClip === 'string' &&
        turns[0]?.user !== null &&
        prefixAnchorOpt.anchor.entries[0].userFp === textFingerprint(turns[0].user)
          ? prefixAnchorOpt.anchor.entries[0]
          : null
      for (const i of candidateIndices) {
        const protectTurn0 = i === 0 && hasTurn0PriorityFinal
        // Keep Turn 0 inside secondaryMaxMessages (preserving future append slots!) while reserving 160-tok/300-cp tail slack so Turn 0 isn't starved by a long assistant reply.
        const effMaxMsgs = secondaryMaxMessages
        const effMaxCP = protectTurn0 ? Math.max(secondaryMaxCodePoints, maxCodePoints - 300) : secondaryMaxCodePoints
        const effMaxTok = protectTurn0 ? Math.max(secondaryTokenLimit, targetTokens - 160) : secondaryTokenLimit
        if (added >= earlierUserCount) break
        if (users.size + assistants.size >= effMaxMsgs || effMaxCP - usedCodePoints < 4 || effMaxTok - usedTokens < 6) {
          if (protectTurn0) continue
          break
        }
        const scaled = Math.max(120, Math.round(earlierUserChars * plan.earlierUserLimitScale))
        // Preserve Turn 0 userClip byte-for-byte when previously anchored so Turn 0 never shrinks 600->300 and busts KV-cache prefix!
        const clipped = i === 0 && prevTurn0Entry !== null
          ? { text: prevTurn0Entry.userClip, truncated: prevTurn0Entry.userClip.includes(TRUNCATION_MARKER) }
          : clip(turns[i].user, scaled, 0.4)
        const st = getMsgStats('user', clipped.text)
        const nextCP = usedCodePoints + (clipped.text === '' ? 0 : st.codePoints)
        const nextCjk = runCjk + (clipped.text === '' ? 0 : st.cjk)
        const nextOther = runOther + (clipped.text === '' ? 0 : st.other)
        const nextMsgTok = Math.ceil(nextCjk * 1.05 + nextOther / 3.6 + 4)
        const nextTok = sysTokens + nextMsgTok + 24
        if (nextCP > effMaxCP || nextTok > effMaxTok || nextTok > targetTokens || runCount + 1 > maxMessages) continue
        users.set(i, clipped.text)
        runCjk = nextCjk
        runOther = nextOther
        runCount += 1
        usedCodePoints = nextCP
        usedTokens = nextTok
        added += 1
        if (clipped.truncated) truncated = true
      }
    }

    // 3) 更早的助手回答：enhanced 当最近用户在回指列表/方案时，优先保住含选项列表或失败结论的助手轮（R34 镜像）。
    const needAssistantList = strategy === 'enhanced' && recentUserTurn >= 0 && referencesEarlierAssistantList(turns[recentUserTurn].user)
    const assistantOrder = []
    const seenAssistant = new Set()
    if (needAssistantList) {
      for (let i = finalIndex - 1; i >= 0; i -= 1) {
        if (turns[i].assistant !== null && hasReferencedListOrConclusion(turns[i].assistant)) {
          seenAssistant.add(i)
          assistantOrder.push(i)
        }
      }
    }
    for (let i = finalIndex - 1; i >= 0; i -= 1) {
      if (turns[i].assistant !== null && !seenAssistant.has(i)) {
        seenAssistant.add(i)
        assistantOrder.push(i)
      }
    }
    let consecutiveSkips = 0
    for (const i of assistantOrder) {
      if (users.size + assistants.size >= secondaryMaxMessages || secondaryMaxCodePoints - usedCodePoints < 4 || secondaryTokenLimit - usedTokens < 6) break
      const text = turns[i].assistant
      if (text === null) continue
      const clipped = clip(text, earlierAssistantChars, finalHeadRatio)
      const st = getMsgStats('assistant', clipped.text)
      const nextCP = usedCodePoints + (clipped.text === '' ? 0 : st.codePoints)
      const nextCjk = runCjk + (clipped.text === '' ? 0 : st.cjk)
      const nextOther = runOther + (clipped.text === '' ? 0 : st.other)
      const nextMsgTok = Math.ceil(nextCjk * 1.05 + nextOther / 3.6 + 4)
      const nextTok = sysTokens + nextMsgTok + 24
      if (nextCP > secondaryMaxCodePoints || nextTok > secondaryTokenLimit || nextTok > targetTokens || runCount + 1 > maxMessages) {
        consecutiveSkips += 1
        if (consecutiveSkips >= 4) break
        continue
      }
      assistants.set(i, clipped.text)
      consecutiveSkips = 0
      runCjk = nextCjk
      runOther = nextOther
      runCount += 1
      usedCodePoints = nextCP
      usedTokens = nextTok
      if (clipped.truncated) truncated = true
    }

    const messagesOut = flatten(users, assistants)
    const measured = measure(messagesOut)
    const finalTruncated = truncated || messagesOut.some((message) => message.text.includes(TRUNCATION_MARKER))
    return {
      messages: messagesOut,
      input: measured.input,
      truncated: finalTruncated,
      codePoints: measured.codePoints,
      estimatedTokens: measured.estimatedTokens,
      messageTokens: measured.messageTokens,
      userMessages: measured.userMessages,
      ...(prefixAnchorOpt !== null
        ? {
            prefixCacheMode: 're-anchor',
            prefixReuseRatio: 0,
            nextPrefixAnchor: snapshotAnchorFromMaps(users, assistants, messagesOut, finalTruncated),
          }
        : {}),
    }
  }

  // 逐步收紧：先压更早助手（assemble 内已按预算处理），再压最终助手，
  // 再放弃更早用户，最后缩最近用户与最终助手；最近用户始终保留。
  const plans = []
  for (const limit of [finalAssistantChars, 900, 700, 500, 300, 220]) {
    plans.push({ finalAssistantLimit: limit, includeEarlierUsers: true, earlierUserLimitScale: 1 })
  }
  plans.push({ finalAssistantLimit: 220, includeEarlierUsers: false, earlierUserLimitScale: 1 })
  let result = null
  for (const plan of plans) {
    result = assemble(plan)
    if (result.estimatedTokens <= targetTokens && result.codePoints <= maxCodePoints) break
  }
  if (result !== null && result.estimatedTokens <= targetTokens && result.codePoints <= maxCodePoints) return result

  // 逐步收紧仍然超限（最近一条消息很长，或上限设得很低）：只留最近用户消息和
  // 最终助手回答，并按上限硬截断。字符上限与条数上限一定守住；token 上限在扣掉
  // 固定开销（系统提示词 + 框架文字）后还有余量时也守住，没有余量时发送最小片段并标记。
  const marker = countCodePoints(TRUNCATION_MARKER)
  const overheadTokens = baseOverheadTokens + 8
  const roomChars = Math.floor(Math.max(0, targetTokens - overheadTokens) / 1.05)
  const budget = Math.max(MIN_EXCERPT_CHARS, Math.min(maxCodePoints, roomChars))
  const recentUser = recentUserTurn >= 0 ? turns[recentUserTurn].user : null
  const includeUser = recentUser !== null && maxMessages >= 2
  const userBudget = includeUser ? Math.floor(budget * 0.4) : 0
  const minimal = []
  if (includeUser && recentUser !== null) {
    minimal.push({ role: 'user', text: clip(recentUser, Math.max(20, userBudget - marker), 0.4).text })
  }
  const assistantBudget = includeUser ? budget - userBudget - marker : budget - marker
  minimal.push({ role: 'assistant', text: clip(finalTurn.assistant, Math.max(20, assistantBudget), finalHeadRatio).text })
  const input = buildPredictionInput(minimal, { turnFacts: limits?.turnFacts, conversationLanguage: limits?.conversationLanguage })
  const estimatedTokens = estimateEnvelopeTokens(input, promptOptions)
  return {
    messages: minimal,
    input,
    truncated: true,
    codePoints: minimal.reduce((sum, message) => sum + countCodePoints(message.text), 0),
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
  return /compact|revert|rewind|rollback|truncate|reset|clear|branch\/(?:fork|switch|checkout)/iu.test(event.type)
}

const FILE_WRITE_TOOLS = /^(?:edit|edit_file|write|write_file|write_to_file|apply_patch|apply_diff|patch|patch_file|insert_content|rename_file|move_file|fs_write|str_replace|str_replace_editor|replace_file_content|multi_replace_file_content|multi_edit|create_file|delete_file|notebook_edit)$/iu
const SHELL_TOOLS = /^(?:shell|bash|pwsh|powershell|run_command|execute_command|run_terminal_cmd|shell_exec|exec|terminal|cmd|run_shell)$/iu
const READ_ONLY_TOOLS = /^(?:read|read_file|view_file|cat|grep|search|find|ls|list_dir|glob)$/iu
const TEST_RUNNER_CMD_RE = /(?:^|[;&|(\s])(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|lint|build|typecheck|verify)|npx\s+(?:jest|vitest|mocha|tsc|eslint|playwright)|(?:uv|poetry)\s+run\s+pytest|jest|vitest|pytest|python3?\s+-m\s+(?:unittest|pytest)|go\s+test|cargo\s+(?:test|check)|dotnet\s+test|mvn\s+test|gradle\s+test|deno\s+test|swift\s+test|flutter\s+test|rspec|phpunit|ctest|node\s+--test|tsc\b|eslint\b|ruff\b|mypy\b|playwright\b|make\s+(?:test|check))\b/iu
const PURE_PRINT_CMD_RE = /^\s*(?:echo|printf|write-output|write-host|print)\b/iu

/** 提取 shell 工具里的实际命令字符串（不解析非 shell 工具的文件路径/正文）。 */
function extractShellCommand(args) {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        return extractShellCommand(parsed)
      } catch {
        return ''
      }
    }
    return trimmed
  }
  if (args !== null && typeof args === 'object') {
    for (const key of ['command', 'CommandLine', 'cmd', 'script', 'input']) {
      if (typeof args[key] === 'string' && args[key].trim() !== '') return args[key].trim()
    }
  }
  return ''
}

/** 仅对真正的命令执行工具检查是否发起了测试命令调用（排除读文件、纯打印等误判，F03 / R35）。 */
function isTestCommandInvocation(toolName, rawArgs) {
  if (typeof toolName !== 'string' || READ_ONLY_TOOLS.test(toolName)) return false
  if (!SHELL_TOOLS.test(toolName)) return false
  const cmd = extractShellCommand(rawArgs)
  if (cmd === '') return false
  // 按 `;` / `&&` / `||` / `\n` 分段，纯 echo/printf "npm test" 不算测试命令调用。
  const segments = cmd.split(/(?:&&|\|\||;|\r?\n)/u)
  return segments.some((seg) => {
    const s = seg.trim()
    if (s === '' || PURE_PRINT_CMD_RE.test(s)) return false
    return TEST_RUNNER_CMD_RE.test(s)
  })
}

/**
 * N10 / O08：统计一个回合的工具调用线索（不含正文）。
 * 只读 tool/call 与已提交 tool/result 的非正文元数据，不解析 stdout/stderr/参数正文。
 */
export function summarizeTurn(events, turnNumber, options = {}) {
  let toolCalls = 0
  let fileWrites = 0
  let testRuns = 0
  let toolErrors = 0
  let exitZero = 0
  let exitNonZero = 0
  let timedOut = 0
  let aborted = 0
  let signaled = 0
  let backgrounded = 0
  let denied = 0
  let unknownOutcomes = 0
  let dirtyAfterLastTest = false
  let lastErrorUnresolved = false
  let lastErrorKind = null
  let lastErrorOutcome = ''
  let lastErrorTool = ''
  let lastErrorCmd = ''
  const callIds = new Set()
  const callMetaById = new Map()
  const liveResults = options.liveToolResults instanceof Map ? options.liveToolResults : null

  const list = Array.isArray(events) ? events : []
  const endBound = Number.isInteger(options.endIndex) && options.endIndex >= 0
    ? Math.min(list.length, options.endIndex + 1)
    : list.length
  // Scope to the latest turn/start for turnNumber so rewound/re-run turns never double-count earlier attempts.
  let startIndex = 0
  for (let i = endBound - 1; i >= 0; i -= 1) {
    const ev = list[i]
    if (ev?.type === 'turn/start' && ev?.data?.turn === turnNumber) {
      startIndex = i
      break
    }
  }
  for (let i = startIndex; i < endBound; i += 1) {
    const event = list[i]
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'tool/call') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      const turn = typeof data.turn === 'number' ? data.turn : undefined
      if (turn !== turnNumber) continue
      toolCalls += 1
      const name = typeof data.name === 'string' ? data.name : ''
      const callId = typeof data.callId === 'string' ? data.callId : typeof data.id === 'string' ? data.id : ''
      const isTest = isTestCommandInvocation(name, data.arguments)
      if (FILE_WRITE_TOOLS.test(name)) {
        fileWrites += 1
        dirtyAfterLastTest = true
      }
      if (isTest) testRuns += 1
      if (callId !== '') {
        callIds.add(callId)
        const cmdNorm = typeof data.arguments?.command === 'string' ? data.arguments.command.trim().replace(/\s+/gu, ' ') : ''
        callMetaById.set(callId, { name, isTest, cmd: cmdNorm })
      }
    } else if (event.type === 'tool/result') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      const turn = typeof data.turn === 'number' ? data.turn : undefined
      if (turn !== turnNumber) continue
      const msg = data.message !== null && typeof data.message === 'object' ? data.message : {}
      const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : ''
      const meta = callId !== '' ? callMetaById.get(callId) : undefined
      const isTestCall = meta?.isTest === true
      const toolName = meta?.name ?? ''
      const toolCmd = meta?.cmd ?? ''
      const isError = msg.isError === true || data.error != null
      const errCode = typeof data.error?.code === 'string' ? data.error.code : ''
      // Only correlate live structured enum when committed callId matches current turn & branch!
      // Classify each tool/result into AT MOST ONE outcome bucket (no double-counting denied).
      const liveEnum = callId !== '' && liveResults !== null ? liveResults.get(callId) : undefined
      let failed = false
      let failOutcome = ''
      let cleanTestPass = false
      let cleanNonTestSuccess = false
      let lastFailWasExplicit = false
      if (liveEnum !== undefined) {
        if (liveEnum.kind === 'denied') { denied += 1; failed = true; failOutcome = 'denied' }
        else if (liveEnum.kind === 'tool-error') { toolErrors += 1; failed = true; failOutcome = 'tool-error' }
        else if (liveEnum.kind === 'exit-zero') {
          exitZero += 1
          lastFailWasExplicit = true
          if (isTestCall) cleanTestPass = true
          else cleanNonTestSuccess = true
        }
        else if (liveEnum.kind === 'exit-nonzero') { exitNonZero += 1; failed = true; failOutcome = 'exit-nonzero' }
        else if (liveEnum.kind === 'timed-out') { timedOut += 1; failed = true; failOutcome = 'timed-out' }
        else if (liveEnum.kind === 'aborted') aborted += 1
        else if (liveEnum.kind === 'signaled') { signaled += 1; failed = true; failOutcome = 'signaled' }
        else if (liveEnum.kind === 'backgrounded') backgrounded += 1
        else if (isError) {
          failed = true
          if (/denied|reject|permission/iu.test(errCode)) { denied += 1; failOutcome = 'denied' }
          else { toolErrors += 1; failOutcome = 'tool-error' }
        } else {
          unknownOutcomes += 1
          if (!isTestCall) cleanNonTestSuccess = true
        }
      } else if (isError) {
        failed = true
        if (/denied|reject|permission/iu.test(errCode)) { denied += 1; failOutcome = 'denied' }
        else { toolErrors += 1; failOutcome = 'tool-error' }
      } else {
        // Cold read or non-shell tool without structured foreground exit field -> unknown (never fabricate test pass).
        unknownOutcomes += 1
        if (!isTestCall) cleanNonTestSuccess = true
      }
      if (failed) {
        lastErrorUnresolved = true
        lastErrorKind = isTestCall ? 'test' : 'tool'
        lastErrorOutcome = isTestCall ? 'test' : failOutcome
        lastErrorTool = toolName
        lastErrorCmd = toolCmd
      } else if (cleanTestPass) {
        dirtyAfterLastTest = false
        lastErrorUnresolved = false
        lastErrorKind = null
        lastErrorOutcome = ''
        lastErrorTool = ''
        lastErrorCmd = ''
      } else if (cleanNonTestSuccess && lastErrorKind === 'tool' && lastErrorTool !== '' && toolName !== '' && toolName === lastErrorTool && (lastErrorOutcome === 'tool-error' || (lastFailWasExplicit && lastErrorOutcome === 'exit-nonzero' && lastErrorCmd !== '' && toolCmd === lastErrorCmd))) {
        lastErrorUnresolved = false
        lastErrorKind = null
        lastErrorOutcome = ''
        lastErrorTool = ''
        lastErrorCmd = ''
      }
    }
  }
  return {
    toolCalls,
    fileWrites,
    testRuns,
    dirtyAfterLastTest,
    lastErrorUnresolved,
    lastErrorKind,
    lastErrorOutcome,
    structured: {
      toolErrors,
      denied,
      exitZero,
      exitNonZero,
      timedOut,
      aborted,
      signaled,
      backgrounded,
      unknownOutcomes,
    },
  }
}

/**
 * Extract whitelisted non-text enum fact from a live `tools/result` notification (N10, R05, R35).
 * Never stores stdout, stderr, paths, arguments, or raw error messages.
 */
export function classifyLiveToolResult(exec, result) {
  if (exec === null || typeof exec !== 'object' || result === null || typeof result !== 'object') return null
  const name = typeof exec.name === 'string' ? exec.name : ''
  const callId = typeof exec.callId === 'string' ? exec.callId : ''
  if (callId === '') return null
  if (result.error?.info?.code && /denied|reject|permission/iu.test(String(result.error.info.code))) {
    return { callId, tool: name, kind: 'denied' }
  }
  if (result.isError === true) {
    return { callId, tool: name, kind: 'tool-error' }
  }
  // Only pwsh / bash foreground structured value fields are whitelisted (V4.0 §06 N10).
  const val = result.value !== null && typeof result.value === 'object' ? result.value : null
  if (val !== null && SHELL_TOOLS.test(name)) {
    if (val.kind === 'background' || val.background === true || typeof val.jobId === 'string') {
      return { callId, tool: name, kind: 'backgrounded' }
    }
    if (val.timedOut === true || val.status === 'timed-out') return { callId, tool: name, kind: 'timed-out' }
    if (val.aborted === true || val.status === 'aborted') return { callId, tool: name, kind: 'aborted' }
    if (val.signal != null && val.signal !== '') return { callId, tool: name, kind: 'signaled' }
    if (typeof val.exitCode === 'number' && Number.isInteger(val.exitCode)) {
      return { callId, tool: name, kind: val.exitCode === 0 ? 'exit-zero' : 'exit-nonzero' }
    }
  }
  return { callId, tool: name, kind: 'unknown' }
}

/**
 * 格式化一行回合事实；没有工具调用时返回空串（不注入上下文）。
 * mode:
 * - 'clues' (Stage 2 默认，修复 F03 误导措辞): 只陈述发起过的调用线索，不宣称成功或业务验收；
 * - 'structured' (Stage 3 可选对照): 在调用线索后附带经核验的最小非正文结果枚举；
 * - 'legacy' (仅用于 Stage 3 旧版对照): 保留 0.8.0 原措辞；
 * - 'off': 返回空串。
 */
export function formatTurnFacts(stats, options = {}) {
  const mode = typeof options.mode === 'string' ? options.mode : 'clues'
  const lang = options.lang === 'en' ? 'en' : 'zh'
  if (mode === 'off' || stats === null || stats === undefined || !(stats.toolCalls > 0)) return ''
  if (lang === 'en') {
    const parts = [`This turn: ${stats.toolCalls} tool call(s)`]
    if (stats.fileWrites > 0) parts.push(`${stats.fileWrites} file-write call(s)`)
    parts.push(stats.testRuns > 0 ? `${stats.testRuns} test-command call(s)` : 'no test command observed')
    if (mode === 'structured' && stats.structured && typeof stats.structured === 'object') {
      const s = stats.structured
      const resParts = []
      if (s.exitNonZero > 0) resParts.push(`${s.exitNonZero} non-zero exit`)
      if (s.exitZero > 0) resParts.push(`${s.exitZero} exit-0 (not business sign-off)`)
      if (s.timedOut > 0) resParts.push(`${s.timedOut} timed out`)
      if (s.aborted > 0) resParts.push(`${s.aborted} aborted`)
      if (s.signaled > 0) resParts.push(`${s.signaled} signaled`)
      if (s.backgrounded > 0) resParts.push(`${s.backgrounded} backgrounded`)
      if (s.denied > 0) resParts.push(`${s.denied} permission denied`)
      if (s.toolErrors > 0) resParts.push(`${s.toolErrors} tool error(s)`)
      if (resParts.length > 0) parts.push(`verified status: ${resParts.join(', ')}`)
    }
    return `${parts.join('; ')} (invocation clues only; rely on transcript).`
  }
  if (mode === 'legacy') {
    const parts = [`本回合 ${stats.toolCalls} 次工具调用`]
    if (stats.fileWrites > 0) parts.push(`修改文件 ${stats.fileWrites} 次`)
    parts.push(stats.testRuns > 0 ? `运行测试 ${stats.testRuns} 次` : '未观察到测试命令')
    return `${parts.join('；')}。`
  }
  const parts = [`本回合发起 ${stats.toolCalls} 次工具调用`]
  if (stats.fileWrites > 0) parts.push(`发起写入调用 ${stats.fileWrites} 次`)
  parts.push(stats.testRuns > 0 ? `发起测试命令调用 ${stats.testRuns} 次` : '未观察到测试命令调用')
  if (mode === 'structured' && stats.structured && typeof stats.structured === 'object') {
    const s = stats.structured
    const resParts = []
    if (s.exitNonZero > 0) resParts.push(`前台进程非零退出 ${s.exitNonZero} 次`)
    if (s.exitZero > 0) resParts.push(`前台进程退出码 0（不代表业务验收）${s.exitZero} 次`)
    if (s.timedOut > 0) resParts.push(`超时 ${s.timedOut} 次`)
    if (s.aborted > 0) resParts.push(`中止 ${s.aborted} 次`)
    if (s.signaled > 0) resParts.push(`信号终止 ${s.signaled} 次`)
    if (s.backgrounded > 0) resParts.push(`转入后台 ${s.backgrounded} 次`)
    if (s.denied > 0) resParts.push(`权限拒绝 ${s.denied} 次`)
    if (s.toolErrors > 0) resParts.push(`工具报错 ${s.toolErrors} 次`)
    if (resParts.length > 0) parts.push(`已核状态：${resParts.join('，')}`)
  }
  return `${parts.join('；')}（仅调用线索，结果以正文为准）。`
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
  /** session -> { lastTurnEndSeq, lastTurnEndAt, lastTurnEndCompleted, invalidatedAfter, currentTurn, statsByTurn, liveToolResults } */
  const liveStates = new WeakMap()

  function getOrCreateLiveState(session) {
    let state = liveStates.get(session)
    if (state === undefined) {
      state = {
        lastTurnEndSeq: 0,
        lastTurnEndTurn: 0,
        lastTurnEndAt: 0,
        lastTurnEndCompleted: false,
        lastAssistantSeq: 0,
        lastAssistantTurn: 0,
        invalidatedAfter: false,
        currentTurn: 0,
        statsByTurn: new Map(),
        liveToolResults: new Map(),
        excerptPrefixAnchor: null,
        lastVerifiedTestCmd: '',
        lastVerifiedTestCmdTurn: -1,
        lastVerifiedFileTarget: '',
        lastVerifiedFileTurn: -1,
        lastVerifiedErrorTarget: '',
        lastVerifiedErrorFromFail: false,
        lastVerifiedErrorTurn: -1,
        surfaceCache: null,
      }
      liveStates.set(session, state)
    }
    return state
  }

  /** N10: Observe finalized `tools/result` notifications (whitelisted non-text enum only, scoped by session + callId). */
  function noteToolResult(exec, result) {
    try {
      const session = exec?.agent?.session
      if (session === null || session === undefined) return
      const fact = classifyLiveToolResult(exec, result)
      if (fact === null) return
      const state = getOrCreateLiveState(session)
      state.liveToolResults.set(fact.callId, fact)
      while (state.liveToolResults.size > 64) {
        const oldest = state.liveToolResults.keys().next().value
        if (oldest === undefined) break
        state.liveToolResults.delete(oldest)
      }
    } catch {
      /* observer failure never affects tool execution */
    }
  }

  function noteEvent(session, event) {
    if (session === null || session === undefined || event === null || typeof event !== 'object') return
    const state = getOrCreateLiveState(session)
    if (event.type === 'assistant/message') {
      const msg = event.data?.message
      if (
        typeof event.seq === 'number' && event.seq > 0 &&
        event.data?.interrupted !== true &&
        msg?.source?.kind === 'model' &&
        textOfContent(msg?.content).trim() !== ''
      ) {
        state.lastAssistantSeq = event.seq
        state.lastAssistantTurn = typeof event.data?.turn === 'number' ? event.data.turn : state.currentTurn
      }
      return
    }
    if (event.type === 'turn/end') {
      state.lastTurnEndSeq = typeof event.seq === 'number' ? event.seq : 0
      state.lastTurnEndTurn = typeof event.data?.turn === 'number' ? event.data.turn : 0
      state.lastTurnEndAt = typeof event.time === 'number' ? event.time : Date.now()
      state.lastTurnEndCompleted = event.data?.reason?.kind === 'completed'
      state.invalidatedAfter = false
      return
    }
    if (event.type === 'turn/start') {
      // B04: 新回合开始即让旧完成过期；释放旧回合临时工具结果枚举，并预建该回合空统计
      //（避免无工具回合每次触发整会话磁盘 readSession）。
      state.invalidatedAfter = true
      state.liveToolResults.clear()
      const turn = event.data?.turn
      if (typeof turn === 'number' && turn > 0) {
        state.currentTurn = turn
        state.statsByTurn.set(turn, {
          sawTurnStart: true,
          toolCalls: 0,
          fileWrites: 0,
          testRuns: 0,
          dirtyAfterLastTest: false,
          lastErrorUnresolved: false,
          lastErrorKind: null,
          lastErrorOutcome: '',
          lastErrorTool: '',
          lastErrorCmd: '',
          callMetaById: new Map(),
          structured: { toolErrors: 0, denied: 0, exitZero: 0, exitNonZero: 0, timedOut: 0, aborted: 0, signaled: 0, backgrounded: 0, unknownOutcomes: 0 },
        })
        while (state.statsByTurn.size > 8) state.statsByTurn.delete(state.statsByTurn.keys().next().value)
      }
      return
    }
    if (event.type === 'tool/call') {
      // N10 / O08: 只统计调用线索，不保留参数与结果正文。
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      const turn = typeof data.turn === 'number' ? data.turn : state.currentTurn
      if (turn > 0) {
        const stats = state.statsByTurn.get(turn) ?? {
          toolCalls: 0,
          fileWrites: 0,
          testRuns: 0,
          dirtyAfterLastTest: false,
          lastErrorUnresolved: false,
          lastErrorKind: null,
          lastErrorOutcome: '',
          lastErrorTool: '',
          lastErrorCmd: '',
          callMetaById: new Map(),
          structured: { toolErrors: 0, denied: 0, exitZero: 0, exitNonZero: 0, timedOut: 0, aborted: 0, signaled: 0, backgrounded: 0, unknownOutcomes: 0 },
        }
        stats.toolCalls += 1
        const name = typeof data.name === 'string' ? data.name : ''
        const callId = typeof data.callId === 'string' ? data.callId : typeof data.id === 'string' ? data.id : ''
        const isTest = isTestCommandInvocation(name, data.arguments)
        if (FILE_WRITE_TOOLS.test(name)) {
          stats.fileWrites += 1
          stats.dirtyAfterLastTest = true
        }
        if (isTest) stats.testRuns += 1
        if (callId !== '' && stats.callMetaById instanceof Map) {
          const cmdNorm = typeof data.arguments?.command === 'string' ? data.arguments.command.trim().replace(/\s+/gu, ' ') : ''
          stats.callMetaById.set(callId, { name, isTest, cmd: cmdNorm })
          while (stats.callMetaById.size > 64) stats.callMetaById.delete(stats.callMetaById.keys().next().value)
        }
        state.statsByTurn.set(turn, stats)
        while (state.statsByTurn.size > 8) state.statsByTurn.delete(state.statsByTurn.keys().next().value)
      }
      return
    }
    if (event.type === 'tool/result') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      const turn = typeof data.turn === 'number' ? data.turn : state.currentTurn
      if (turn > 0) {
        const stats = state.statsByTurn.get(turn)
        if (stats !== undefined && stats.structured !== undefined) {
          const msg = data.message !== null && typeof data.message === 'object' ? data.message : {}
          const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : ''
          const meta = callId !== '' && stats.callMetaById instanceof Map ? stats.callMetaById.get(callId) : undefined
          const isTestCall = meta?.isTest === true
          const toolName = meta?.name ?? ''
          const toolCmd = meta?.cmd ?? ''
          const isError = msg.isError === true || data.error != null
          const errCode = typeof data.error?.code === 'string' ? data.error.code : ''
          const liveEnum = callId !== '' ? state.liveToolResults.get(callId) : undefined
          let failed = false
          let failOutcome = ''
          let cleanTestPass = false
          let cleanNonTestSuccess = false
          let lastFailWasExplicit = false
          if (liveEnum !== undefined) {
            if (liveEnum.kind === 'denied') { stats.structured.denied += 1; failed = true; failOutcome = 'denied' }
            else if (liveEnum.kind === 'tool-error') { stats.structured.toolErrors += 1; failed = true; failOutcome = 'tool-error' }
            else if (liveEnum.kind === 'exit-zero') {
              stats.structured.exitZero += 1
              lastFailWasExplicit = true
              if (isTestCall) cleanTestPass = true
              else cleanNonTestSuccess = true
            }
            else if (liveEnum.kind === 'exit-nonzero') { stats.structured.exitNonZero += 1; failed = true; failOutcome = 'exit-nonzero' }
            else if (liveEnum.kind === 'timed-out') { stats.structured.timedOut += 1; failed = true; failOutcome = 'timed-out' }
            else if (liveEnum.kind === 'aborted') stats.structured.aborted += 1
            else if (liveEnum.kind === 'signaled') { stats.structured.signaled += 1; failed = true; failOutcome = 'signaled' }
            else if (liveEnum.kind === 'backgrounded') stats.structured.backgrounded += 1
            else if (isError) {
              failed = true
              if (/denied|reject|permission/iu.test(errCode)) { stats.structured.denied += 1; failOutcome = 'denied' }
              else { stats.structured.toolErrors += 1; failOutcome = 'tool-error' }
            } else {
              stats.structured.unknownOutcomes += 1
              if (!isTestCall) cleanNonTestSuccess = true
            }
          } else if (isError) {
            failed = true
            if (/denied|reject|permission/iu.test(errCode)) { stats.structured.denied += 1; failOutcome = 'denied' }
            else { stats.structured.toolErrors += 1; failOutcome = 'tool-error' }
          } else {
            stats.structured.unknownOutcomes += 1
            if (!isTestCall) cleanNonTestSuccess = true
          }
          if (failed) {
            stats.lastErrorUnresolved = true
            stats.lastErrorKind = isTestCall ? 'test' : 'tool'
            stats.lastErrorOutcome = isTestCall ? 'test' : failOutcome
            stats.lastErrorTool = toolName
            stats.lastErrorCmd = toolCmd
          } else if (cleanTestPass) {
            stats.dirtyAfterLastTest = false
            stats.lastErrorUnresolved = false
            stats.lastErrorKind = null
            stats.lastErrorOutcome = ''
            stats.lastErrorTool = ''
            stats.lastErrorCmd = ''
            state.lastVerifiedErrorTarget = ''
            state.lastVerifiedErrorFromFail = false
            state.lastVerifiedErrorTurn = -1
          } else if (cleanNonTestSuccess && stats.lastErrorKind === 'tool' && stats.lastErrorTool !== '' && toolName !== '' && toolName === stats.lastErrorTool && (stats.lastErrorOutcome === 'tool-error' || (lastFailWasExplicit && stats.lastErrorOutcome === 'exit-nonzero' && stats.lastErrorCmd !== '' && toolCmd === stats.lastErrorCmd))) {
            stats.lastErrorUnresolved = false
            stats.lastErrorKind = null
            stats.lastErrorOutcome = ''
            stats.lastErrorTool = ''
            stats.lastErrorCmd = ''
          }
        }
      }
      return
    }
    // 重启后没有历史 turn/end：任何失效型事件都让“未知完成”不可信；结构性回退/切分支清空旧回合工具统计。
    if (isInvalidatingEvent(event)) {
      state.invalidatedAfter = true
      state.liveToolResults.clear()
      if (STRUCTURAL_REWRITE_RE.test(event.type)) {
        state.statsByTurn.clear()
        state.excerptPrefixAnchor = null
        state.lastVerifiedTestCmd = ''
        state.lastVerifiedTestCmdTurn = -1
        state.lastVerifiedFileTarget = ''
        state.lastVerifiedFileTurn = -1
        state.lastVerifiedErrorTarget = ''
        state.lastVerifiedErrorFromFail = false
        state.lastVerifiedErrorTurn = -1
        state.surfaceCache = null
      }
    }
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
      if (live === undefined || live === null) return session === undefined || session === null
      if (session !== undefined && session !== null && live !== session) return false
      if (live.seq < seq + 1) return false
      const state = liveStates.get(live)
      // 运行中观察到新的失效事件（新回合/用户消息/压缩/回退）或更新的回合完成即过期。
      if (state !== undefined && (state.invalidatedAfter || state.lastTurnEndSeq > seq)) return false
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
      if (liveState.lastTurnEndTurn > 0 && liveState.lastTurnEndTurn !== Number(turnId[1])) {
        return { ok: false, reason: 'turn-not-completed' }
      }
      if (!isCurrent()) return { ok: false, reason: 'stale-context' }
      return {
        ok: true,
        turn: Number(turnId[1]),
        assistantSeq: Number(turnId[2]),
        completedAt: liveState.lastTurnEndAt,
        isCurrent,
      }
    }
    // 2) 重启/未观察：读完整会话日志，确认 turn/end 之后没有失效事件，并顺带汇总本回合统计避免 read() 二次读盘。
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
    let endIndex = -1
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]
      if (event !== null && typeof event === 'object' && event.seq === seq && event.type === 'turn/end') {
        endIndex = i
        break
      }
    }
    if (endIndex < 0) return { ok: false, reason: 'turn-not-completed' }
    const end = events[endIndex]
    if (end.data?.reason?.kind !== 'completed' || end.data?.turn !== Number(turnId[1])) {
      return { ok: false, reason: 'turn-not-completed' }
    }
    for (let index = endIndex + 1; index < events.length; index += 1) {
      if (isInvalidatingEvent(events[index])) return { ok: false, reason: 'stale-context' }
    }
    if (!isCurrent()) return { ok: false, reason: 'stale-context' }
    const turnStats = summarizeTurn(events, Number(turnId[1]), { endIndex, liveToolResults: liveState?.liveToolResults })
    return {
      ok: true,
      turn: Number(turnId[1]),
      assistantSeq: Number(turnId[2]),
      completedAt: typeof end.time === 'number' ? end.time : 0,
      turnStats,
      isCurrent,
    }
  }

  /**
   * @param {{sessionId:string, turnId:string, completedEventSeq:number}} anchor
   * @param {object} config - 生效配置。
   * @param {object} [completion] - 已复核的回合结束事件。
   * @param {AbortSignal} [signal] - 取消导入会话的模型查询。
   * @param {{trimStrategy?: 'legacy' | 'enhanced', promptOptions?: object, turnFactsMode?: string}} [readOptions]
   * @returns {Promise<{ok:true, messages:object[], input:string, modelSelection:object|undefined, truncated:boolean,
   *   codePoints:number, estimatedTokens:number, redactions:number, source:string}
   *   | {ok:false, reason:string}>}
   */
  async function read(anchor, config, completion, signal, readOptions) {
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
    if (!verified.isCurrent() || (typeof snapshot?.capturedThroughSeq === 'number' && snapshot.capturedThroughSeq < anchor.completedEventSeq)) {
      return { ok: false, reason: 'stale-context' }
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    // Verify the VERY LAST assistant/message in the surface is our verified assistantSeq,
    // and no invalidating event appears after it (prevents stale-turn leakage when session advanced).
    let finalIndex = -1
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === 'assistant/message') {
        finalIndex = i
        break
      }
    }
    const final = finalIndex >= 0 ? events[finalIndex] : undefined
    if (final !== undefined && typeof final.seq === 'number' && final.seq > verified.assistantSeq) {
      return { ok: false, reason: 'stale-context' }
    }
    if (finalIndex >= 0) {
      for (let i = finalIndex + 1; i < events.length; i += 1) {
        if (isInvalidatingEvent(events[i])) return { ok: false, reason: 'stale-context' }
      }
    }
    const finalMessage = final?.data?.message
    if (
      final?.seq !== verified.assistantSeq || final?.data?.turn !== verified.turn || final?.data?.interrupted === true ||
      finalMessage?.source?.kind !== 'model' || textOfContent(finalMessage?.content).trim() === ''
    ) {
      return { ok: false, reason: 'no-final-assistant-text' }
    }
    const redactEnabled = config?.redactSecrets !== false
    const live = getSession(anchor.sessionId)
    const liveStateForSurface = live !== undefined && live !== null ? getOrCreateLiveState(live) : null
    const prevSurface = liveStateForSurface?.surfaceCache ?? null
    const inheritedEventCount = typeof snapshot?.inheritedEventCount === 'number' ? snapshot.inheritedEventCount : 0
    const capturedThroughSeq = typeof snapshot?.capturedThroughSeq === 'number' ? snapshot.capturedThroughSeq : 0
    const canReusePrefix =
      prevSurface !== null &&
      prevSurface.redactEnabled === redactEnabled &&
      prevSurface.inheritedEventCount === inheritedEventCount &&
      prevSurface.eventCount > 0 &&
      prevSurface.eventCount <= events.length &&
      prevSurface.capturedThroughSeq <= capturedThroughSeq &&
      events[0] === prevSurface.firstEventRef &&
      events[prevSurface.eventCount - 1] === prevSurface.lastEventRef &&
      events[prevSurface.eventCount - 1]?.seq === prevSurface.lastEventSeq

    let redacted
    let redactions = 0
    let constraintState = null
    let deltaEventsForBounds = null
    let exactSurfaceHit = false
    if (canReusePrefix && prevSurface.eventCount === events.length) {
      exactSurfaceHit = true
      redacted = prevSurface.redacted
      redactions = prevSurface.redactions
      constraintState = {
        restrictions: new Set(prevSurface.constraintState.restrictions),
        allowedScopes: new Set(prevSurface.constraintState.allowedScopes),
        userAlreadyChose: prevSurface.constraintState.userAlreadyChose,
        lastAssistantAskedChoice: prevSurface.constraintState.lastAssistantAskedChoice,
      }
    } else if (
      canReusePrefix &&
      prevSurface.eventCount < events.length &&
      (prevSurface.endedAtBoundary === true || events[prevSurface.eventCount]?.type === 'turn/start')
    ) {
      const deltaEvents = events.slice(prevSurface.eventCount)
      const hasRewrite = deltaEvents.some((ev) => ev !== null && typeof ev === 'object' && typeof ev.type === 'string' && STRUCTURAL_REWRITE_RE.test(ev.type))
      const deltaMinTurnOk = (() => {
        if (hasRewrite) return false
        for (let i = 0; i < deltaEvents.length; i += 1) {
          const ev = deltaEvents[i]
          if (!ev || typeof ev !== 'object') continue
          const t = ev.data?.turn ?? ev.data?.message?.turn
          if (ev.type === 'turn/start' || ev.type === 'turn/end' || ev.type === 'user/message' || ev.type === 'assistant/message') {
            if (typeof t === 'number' && Number.isSafeInteger(t)) {
              if (!prevSurface.allNumbered || t <= prevSurface.maxTurn) return false
            } else if (prevSurface.allNumbered && (ev.type === 'user/message' || ev.type === 'assistant/message')) {
              return false
            }
          }
        }
        return true
      })()
      if (deltaMinTurnOk) {
        deltaEventsForBounds = deltaEvents
        const deltaMessages = extractHumanAndAssistant(deltaEvents)
        const deltaRedacted = redactEnabled
          ? deltaMessages.map((m) => {
              const r = redactSecrets(m.text)
              redactions += r.redactions
              return { role: m.role, text: r.text }
            })
          : deltaMessages.map((m) => ({ role: m.role, text: m.text }))
        redacted = prevSurface.redacted.concat(deltaRedacted)
        redactions += prevSurface.redactions
        constraintState = {
          restrictions: new Set(prevSurface.constraintState.restrictions),
          allowedScopes: new Set(prevSurface.constraintState.allowedScopes),
          userAlreadyChose: prevSurface.constraintState.userAlreadyChose,
          lastAssistantAskedChoice: prevSurface.constraintState.lastAssistantAskedChoice,
        }
        for (const msg of deltaRedacted) applyConstraintMessage(constraintState, msg)
      } else {
        const fullMessages = extractHumanAndAssistant(events)
        if (fullMessages.at(-1)?.role !== 'assistant') return { ok: false, reason: 'no-final-assistant-text' }
        redacted = !redactEnabled
          ? fullMessages.map((message) => ({ role: message.role, text: message.text }))
          : fullMessages.map((message) => {
              const result = redactSecrets(message.text)
              redactions += result.redactions
              return { role: message.role, text: result.text }
            })
        constraintState = {
          restrictions: new Set(),
          allowedScopes: new Set(),
          userAlreadyChose: false,
          lastAssistantAskedChoice: false,
        }
        for (const msg of redacted) applyConstraintMessage(constraintState, msg)
      }
    } else {
      const fullMessages = extractHumanAndAssistant(events)
      if (fullMessages.at(-1)?.role !== 'assistant') return { ok: false, reason: 'no-final-assistant-text' }
      redacted = !redactEnabled
        ? fullMessages.map((message) => ({ role: message.role, text: message.text }))
        : fullMessages.map((message) => {
            const result = redactSecrets(message.text)
            redactions += result.redactions
            return { role: message.role, text: result.text }
          })
      constraintState = {
        restrictions: new Set(),
        allowedScopes: new Set(),
        userAlreadyChose: false,
        lastAssistantAskedChoice: false,
      }
      for (const msg of redacted) applyConstraintMessage(constraintState, msg)
    }
    if (redacted.at(-1)?.role !== 'assistant') return { ok: false, reason: 'no-final-assistant-text' }
    const hasRecentTopicReset = (() => {
      for (let i = Math.max(0, redacted.length - 6); i < redacted.length; i += 1) {
        if (redacted[i]?.role === 'user' && computeUserConstraintEffect(redacted[i].text ?? '').reset) {
          return true
        }
      }
      return false
    })()
    if (liveStateForSurface !== null && verified.isCurrent() && ((!canReusePrefix && prevSurface !== null) || hasRecentTopicReset)) {
      liveStateForSurface.lastVerifiedTestCmd = ''
      liveStateForSurface.lastVerifiedTestCmdTurn = -1
      liveStateForSurface.lastVerifiedFileTarget = ''
      liveStateForSurface.lastVerifiedFileTurn = -1
      liveStateForSurface.lastVerifiedErrorTarget = ''
      liveStateForSurface.lastVerifiedErrorFromFail = false
      liveStateForSurface.lastVerifiedErrorTurn = -1
      if (hasRecentTopicReset) liveStateForSurface.excerptPrefixAnchor = null
    }
    let conversationLanguage = exactSurfaceHit && typeof prevSurface?.conversationLanguage === 'string'
      ? prevSurface.conversationLanguage
      : detectConversationLanguage(redacted)
    const lastAssistantRedacted = redacted.at(-1)?.text ?? ''
    const assistantAskingHighImpact = exactSurfaceHit && typeof prevSurface?.assistantAskingHighImpact === 'boolean'
      ? prevSurface.assistantAskingHighImpact
      : isAskingHighImpactApproval(lastAssistantRedacted)
    const assistantAskingChoice = exactSurfaceHit && typeof prevSurface?.assistantAskingChoice === 'boolean'
      ? prevSurface.assistantAskingChoice
      : TC_CHOICE_PROMPT_RE.test(lastAssistantRedacted)
    const assistantAskingOrdinaryContinue = exactSurfaceHit && typeof prevSurface?.assistantAskingOrdinaryContinue === 'boolean'
      ? prevSurface.assistantAskingOrdinaryContinue
      : (!assistantAskingHighImpact && TC_ORDINARY_CONTINUE_RE.test(lastAssistantRedacted))
    if (liveStateForSurface !== null && events.length > 0 && !exactSurfaceHit && verified.isCurrent()) {
      const lastEv = events[events.length - 1]
      const bounds = deltaEventsForBounds !== null
        ? computeTurnBounds(deltaEventsForBounds, prevSurface.maxTurn, prevSurface.allNumbered, prevSurface.sawTurnMsg === true, prevSurface.endedAtBoundary === true)
        : computeTurnBounds(events)
      liveStateForSurface.surfaceCache = {
        redactEnabled,
        inheritedEventCount,
        capturedThroughSeq,
        eventCount: events.length,
        firstEventRef: events[0],
        lastEventRef: lastEv,
        lastEventSeq: lastEv?.seq,
        maxTurn: bounds.maxTurn,
        sawTurnMsg: bounds.sawTurnMsg,
        allNumbered: bounds.sawTurnMsg ? bounds.allNum : true,
        endedAtBoundary: bounds.endedAtBoundary,
        redacted,
        redactions,
        conversationLanguage,
        assistantAskingHighImpact,
        assistantAskingChoice,
        assistantAskingOrdinaryContinue,
        constraintState: {
          restrictions: new Set(constraintState.restrictions),
          allowedScopes: new Set(constraintState.allowedScopes),
          userAlreadyChose: constraintState.userAlreadyChose,
          lastAssistantAskedChoice: constraintState.lastAssistantAskedChoice,
        },
      }
    }
    // O08：回合事实摘要（工具调用/改文件/测试），不含正文；live 统计与 verifyAnchor 缓存优先，避免二次读盘。
    let stats = null
    if (config?.includeTurnFacts !== false) {
      const liveState = live === undefined || live === null ? undefined : liveStates.get(live)
      const liveTurnStats = liveState?.statsByTurn.get(verified.turn)
      if (liveTurnStats !== undefined && liveTurnStats.sawTurnStart === true) stats = liveTurnStats
      else if (verified.turnStats !== undefined && verified.turnStats !== null) stats = verified.turnStats
      else if (liveState !== undefined && liveState.lastTurnEndSeq === anchor.completedEventSeq && liveState.currentTurn === verified.turn && liveTurnStats === undefined) {
        stats = { toolCalls: 0, fileWrites: 0, testRuns: 0 }
      }
      if (stats === null) {
        try {
          const log = await sessionQuery.readSession(anchor.sessionId)
          if (Array.isArray(log?.events)) {
            const endIdx = log.events.findIndex((ev) => ev?.seq === anchor.completedEventSeq && ev?.type === 'turn/end')
            stats = summarizeTurn(log.events, verified.turn, { ...(endIdx >= 0 ? { endIndex: endIdx } : {}), liveToolResults: liveState?.liveToolResults })
          }
        } catch {
          stats = null
        }
      }
    }
    const preConstraints = {
      restrictions: constraintState.restrictions,
      allowedScopes: constraintState.allowedScopes,
      userAlreadyChose: constraintState.userAlreadyChose,
      assistantAskingHighImpact,
      assistantAskingChoice,
      assistantAskingOrdinaryContinue,
      evidenceStatus: 'readable',
    }
    const activeRestrictionsText = formatActiveRestrictions(preConstraints.restrictions, conversationLanguage)
    const turnFactsMode = typeof readOptions?.turnFactsMode === 'string'
      ? readOptions.turnFactsMode
      : typeof config?.turnFactsMode === 'string' ? config.turnFactsMode : 'clues'
    const trimStrategy = readOptions?.trimStrategy === 'legacy' || config?.trimStrategy === 'legacy' ? 'legacy' : 'enhanced'
    const baseTurnFacts = config?.includeTurnFacts === false ? '' : formatTurnFacts(stats, { mode: turnFactsMode, lang: conversationLanguage })
    const constraintNote = activeRestrictionsText !== ''
      ? (conversationLanguage === 'en' ? `Active restrictions: ${activeRestrictionsText}.` : `当前仍有效的限制：${activeRestrictionsText}。`)
      : ''
    // Compact chronological workflow-phase cue (enhanced mode; includes 2-turn work carryover even across read-only turns + style/open-loop cues at 0 disk/LLM cost).
    let phaseCue = ''
    let inheritedDirty = false
    let inheritedError = false
    let styleCue = ''
    let openLoopCue = ''
    let openLoopTarget = ''
    let recalledCmdGlobal = ''
    let recalledErrorTarget = ''
    let recalledErrorFromFail = false
    let recalledFileTarget = ''
    {
      const liveStateForRecall = live !== undefined && live !== null ? getOrCreateLiveState(live) : null
      const findSafeTestCmd = (msgs) => {
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          const txt = msgs[i]?.text ?? ''
          if (!txt.includes('`')) continue
          const matches = [...txt.matchAll(/`([^`\r\n]{4,64})`/gu)]
          for (let m = matches.length - 1; m >= 0; m -= 1) {
            const cand = matches[m][1].trim()
            if (!PURE_PRINT_CMD_RE.test(cand) && isSafeCmdEntity(cand)) {
              return cand
            }
          }
        }
        return ''
      }
      const curTurnNum = Number.isInteger(verified?.turn) ? verified.turn : -1
      const latestCmdInTail = findSafeTestCmd(redacted.slice(-4))
      if (latestCmdInTail !== '') {
        if (liveStateForRecall !== null && verified.isCurrent() && curTurnNum >= 0 && curTurnNum >= liveStateForRecall.lastVerifiedTestCmdTurn) {
          liveStateForRecall.lastVerifiedTestCmd = latestCmdInTail
          liveStateForRecall.lastVerifiedTestCmdTurn = curTurnNum
        }
        recalledCmdGlobal = latestCmdInTail
      } else if (
        liveStateForRecall?.lastVerifiedTestCmd &&
        curTurnNum >= 0 &&
        liveStateForRecall.lastVerifiedTestCmdTurn >= 0 &&
        curTurnNum >= liveStateForRecall.lastVerifiedTestCmdTurn &&
        curTurnNum - liveStateForRecall.lastVerifiedTestCmdTurn <= 6
      ) {
        recalledCmdGlobal = liveStateForRecall.lastVerifiedTestCmd
      }
      const recentRedacted = redacted.slice(-4)
      for (let i = recentRedacted.length - 1; i >= 0 && (recalledErrorTarget === '' || recalledFileTarget === ''); i -= 1) {
        const txt = recentRedacted[i]?.text ?? ''
        if (recalledErrorTarget === '') {
          RECALL_ERR_RE.lastIndex = 0
          let errHit
          let concreteErr = ''
          let concreteFromFail = false
          let genericErr = ''
          while ((errHit = RECALL_ERR_RE.exec(txt)) !== null) {
            const isConcrete = errHit[1] !== undefined || errHit[2] !== undefined
            if (!isConcrete) {
              const gCand = (errHit[3] ?? '').trim()
              if (gCand !== '' && !RECALL_SKIP_ERR_RE.test(gCand) && redactSecrets(gCand).redactions === 0) genericErr = gCand
              continue
            }
            let errCand = (errHit[1] ?? errHit[2] ?? '').trim()
            // Strip trailing :line(:col) or (line,col) from file error hits (e.g. FAIL src/a.ts:12:3)
            const locMatch = /^([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?::\d+(?::\d+)?)$/.exec(errCand)
            if (locMatch !== null) {
              const safeLoc = locMatch[1]
              if (
                recalledFileTarget === '' &&
                !safeLoc.includes('..') &&
                !RECALL_SKIP_FILE_RE.test(safeLoc) &&
                !ABSOLUTE_PATH_RE.test(safeLoc) &&
                !PLACEHOLDER_VALUE_RE.test(safeLoc) &&
                redactSecrets(safeLoc).redactions === 0
              ) recalledFileTarget = safeLoc
              errCand = safeLoc
            }
            const hasBadColon = errCand.includes(':') && (!errCand.includes('::') || /(?:^|[^:]):(?:[^:]|$)|:{3,}/u.test(errCand))
            if (
              errCand !== '' &&
              !errCand.includes('..') &&
              !hasBadColon &&
              !RECALL_SKIP_ERR_RE.test(errCand) &&
              !ABSOLUTE_PATH_RE.test(errCand) &&
              !PLACEHOLDER_VALUE_RE.test(errCand) &&
              redactSecrets(errCand).redactions === 0
            ) {
              if (/^(?:RateLimitError|rate_limit_exceeded|429\s+Too\s+Many\s+Requests)$/iu.test(errCand)) errCand = 'HTTP-429'
              else if (/^(401|403|404|500|502|503|504)\s+(?:Unauthorized|Forbidden|Not\s+Found|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)$/iu.test(errCand)) errCand = `HTTP-${errCand.slice(0, 3)}`
              else errCand = errCand.replace(/^HTTP\s+([45]\d{2})$/iu, 'HTTP-$1')
              concreteErr = errCand
              concreteFromFail = Boolean(errHit[1])
            }
          }
          if (concreteErr !== '') {
            recalledErrorTarget = concreteErr
            recalledErrorFromFail = concreteFromFail
          } else if (genericErr !== '') {
            recalledErrorTarget = genericErr
            recalledErrorFromFail = false
          }
        }
        if (recalledFileTarget === '') {
          const pickLastFile = (re) => {
            re.lastIndex = 0
            let found = ''
            let hit
            while ((hit = re.exec(txt)) !== null) {
              const cand = (hit[1] ?? '').trim()
              if (
                cand !== '' &&
                !cand.includes('..') &&
                !RECALL_SKIP_FILE_RE.test(cand) &&
                !ABSOLUTE_PATH_RE.test(cand) &&
                !PLACEHOLDER_VALUE_RE.test(cand) &&
                redactSecrets(cand).redactions === 0
              ) found = cand
            }
            return found
          }
          recalledFileTarget = pickLastFile(RECALL_FILE_TICK_RE) || pickLastFile(RECALL_FILE_PATH_RE)
        }
      }
      // 2-turn RAM carryover on liveStates for recalled file & error entities (guarded by verified.isCurrent()).
      if (liveStateForRecall !== null && curTurnNum >= 0) {
        if (recalledFileTarget !== '') {
          if (verified.isCurrent() && curTurnNum >= liveStateForRecall.lastVerifiedFileTurn) {
            liveStateForRecall.lastVerifiedFileTarget = recalledFileTarget
            liveStateForRecall.lastVerifiedFileTurn = curTurnNum
          }
        } else if (liveStateForRecall.lastVerifiedFileTarget && curTurnNum - liveStateForRecall.lastVerifiedFileTurn <= 2 && curTurnNum >= liveStateForRecall.lastVerifiedFileTurn) {
          recalledFileTarget = liveStateForRecall.lastVerifiedFileTarget
        }
        const testsGreenNow = stats !== null && stats.lastErrorUnresolved === false && (stats.testRuns ?? 0) > 0 && !inheritedError
        if (recalledErrorTarget !== '' && !testsGreenNow) {
          if (verified.isCurrent() && curTurnNum >= liveStateForRecall.lastVerifiedErrorTurn) {
            liveStateForRecall.lastVerifiedErrorTarget = recalledErrorTarget
            liveStateForRecall.lastVerifiedErrorFromFail = recalledErrorFromFail
            liveStateForRecall.lastVerifiedErrorTurn = curTurnNum
          }
        } else if (recalledErrorTarget === '' && !testsGreenNow && liveStateForRecall.lastVerifiedErrorTarget && curTurnNum - liveStateForRecall.lastVerifiedErrorTurn <= 2 && curTurnNum >= liveStateForRecall.lastVerifiedErrorTurn) {
          recalledErrorTarget = liveStateForRecall.lastVerifiedErrorTarget
          recalledErrorFromFail = Boolean(liveStateForRecall.lastVerifiedErrorFromFail)
        } else if (testsGreenNow) {
          recalledErrorTarget = ''
          recalledErrorFromFail = false
        }
      }
      const finalTail = (redacted.at(-1)?.text ?? '').slice(-400)
      const concreteLoopMatch =
        OPEN_LOOP_CHECKBOX_RE.exec(finalTail) ??
        OPEN_LOOP_LABEL_RE.exec(finalTail)
      if (concreteLoopMatch !== null) {
        const rawUnstripped = concreteLoopMatch[1].trim().replace(/[*~`]+/gu, '')
        const rawTarget = rawUnstripped
        const nfkcTarget = rawTarget.normalize('NFKC')
        const nfkcSpaced = nfkcTarget.replace(/[_-]+/gu, ' ')
        // Never silently truncate openLoopTarget (truncation can sever negations like "and do not push") and forbid quote/invisible chars.
        if (
          rawTarget !== '' &&
          countGraphemes(rawTarget) <= 32 &&
          !/[\\/]/u.test(rawTarget) &&
          !/["「」“”‘’<>`;|&$~'[\](){}［］〔〕.:：\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u.test(rawTarget.replace(/([A-Za-z0-9])\.(?=[A-Za-z0-9])/gu, '$1')) &&
          !OPEN_LOOP_GUARD_RE.test(nfkcTarget) &&
          !OPEN_LOOP_GUARD_RE.test(nfkcSpaced) &&
          !/(?:^|[\s_-])(?:git_?push|rm_?rf|release\s+prod|drop\s+(?:the\s+|prod\s+)?(?:db|database|table)|approve\s+prod|send\s+(?:the\s+)?invoice)(?:[\s_-]|$)/iu.test(nfkcTarget) &&
          !/\[REDACTED|\[USER\]/u.test(nfkcTarget) &&
          validateSuggestionText(rawTarget, { maxGraphemes: 32 }).ok &&
          !isHighImpactSuggestion(nfkcTarget, { includeBareApprovals: true }) &&
          !isHighImpactSuggestion(nfkcSpaced.replace(/\./gu, ' '), { includeBareApprovals: true }) &&
          redactSecrets(rawTarget).redactions === 0
        ) {
          openLoopTarget = rawTarget
        }
      }
    }
    let errorClass = ''
    const errScanRaw = (redacted.at(-1)?.text ?? '').slice(-600)
    const errScan = errScanRaw.replace(/\b(?:0|no|zero)\s+(?:errors?|warnings?|failures?|failed)\b|无(?:报错|失败|警告)|0\s*(?:个)?(?:错误|报错|警告|失败)/giu, ' ')
    if (recalledErrorTarget !== '') {
      if (ERROR_CLASS_TYPE_RE.test(recalledErrorTarget) || ERROR_CLASS_TYPE_RE.test(errScan)) errorClass = 'type'
      else if (ERROR_CLASS_LINT_RE.test(errScan)) errorClass = 'lint'
      else if (ERROR_CLASS_BUILD_RE.test(errScan)) errorClass = 'build'
      else if (recalledErrorFromFail || stats?.lastErrorKind === 'test' || ERROR_CLASS_TEST_RE.test(recalledErrorTarget) || ERROR_CLASS_TEST_RE.test(errScan)) errorClass = 'test'
      else errorClass = 'runtime'
    } else if (inheritedError || (stats?.structured?.exitNonZero ?? 0) > 0 || (stats?.structured?.toolErrors ?? 0) > 0 || stats?.lastErrorUnresolved === true) {
      if (ERROR_CLASS_TYPE_RE.test(errScan)) errorClass = 'type'
      else if (ERROR_CLASS_LINT_RE.test(errScan)) errorClass = 'lint'
      else if (ERROR_CLASS_BUILD_RE.test(errScan)) errorClass = 'build'
      else if (stats?.lastErrorKind === 'test' || ERROR_CLASS_TEST_RE.test(errScan)) errorClass = 'test'
      else errorClass = 'runtime'
    }
    let docsOnlyEdit = false
    let testOnlyEdit = false
    let configOnlyEdit = false
    if (trimStrategy === 'enhanced' && config?.includeTurnFacts !== false && turnFactsMode !== 'off') {
      const lastAssistTxt = redacted.at(-1)?.text ?? ''
      let hasConflictCue = false
      if (/(?:CONFLICT\s*\(|<<<<<<<|merge\s+conflict|冲突文件|存在合并冲突)/iu.test(lastAssistTxt)) {
        const cClauses = lastAssistTxt.split(/[。！？.!?,，;；\r\n]+/u)
        for (let ci = 0; ci < cClauses.length; ci += 1) {
          const cl = cClauses[ci]
          if (/(?:CONFLICT\s*\(|<<<<<<<|merge\s+conflict|冲突文件|存在合并冲突)/iu.test(cl) && !/(?:\bno\s+(?:(?:merge\s+)?conflicts?\b|<<<<<<<)|(?:merge\s+)?conflicts?(?:\s*\([^)]{0,24}\))?\s+(?:is|are|was|were|have\s+been)\s+resolved|无(?:合并)?冲突|没有(?:合并)?冲突|不存在合并冲突|冲突已解决)/iu.test(cl)) {
            hasConflictCue = true
            break
          }
        }
      }
      const hasDocNonCode = /(?:^|[\s`"'(])(?:(?:src|lib|app|packages|cmd|internal|pkg|server|api|client|host|web|ui|test|tests|e2e|scripts|tools|\.github)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|css|scss|html|ya?ml|json|sql|sh|ps1|vue|svelte|c|cpp|h|rb|php|swift|kt)|(?:index|main|app|server|worker|cli)\.(?:[cm]?[jt]s|py|go|rs)|package\.json|tsconfig(?:\.\w+)?\.json|jsconfig\.json|biome\.json|Makefile|Dockerfile|pyproject\.toml|Cargo\.toml|go\.mod|[\w.-]+\.config\.[cm]?[jt]s|\.eslintrc[\w.]*|[A-Za-z0-9_.-]+\.(?:sql|sh|ps1|json))(?=$|[\s`"'),:;。，、；！？])/iu.test(lastAssistTxt)
      if (stats !== null && stats.toolCalls > 0) {
        const struct = stats.structured
        const hasUnresolvedError = typeof stats.lastErrorUnresolved === 'boolean'
          ? stats.lastErrorUnresolved
          : (struct?.exitNonZero ?? 0) > 0 || (struct?.toolErrors ?? 0) > 0
        const needsTest = typeof stats.dirtyAfterLastTest === 'boolean'
          ? stats.dirtyAfterLastTest
          : stats.fileWrites > 0 && stats.testRuns === 0
        const lastOutcome = typeof stats.lastErrorOutcome === 'string' ? stats.lastErrorOutcome : ''
        const deniedOnly = (lastOutcome === 'denied') || (lastOutcome === '' && (struct?.denied ?? 0) > 0 && (struct?.exitNonZero ?? 0) === 0 && (struct?.toolErrors ?? 0) === 0 && (struct?.timedOut ?? 0) === 0 && (struct?.signaled ?? 0) === 0)
        const isTimedOut = lastOutcome !== '' ? lastOutcome === 'timed-out' : (struct?.timedOut ?? 0) > 0
        docsOnlyEdit = needsTest && recalledFileTarget !== '' && /\.(?:md|mdx|rst|txt)$/iu.test(recalledFileTarget) && !hasDocNonCode
        const hasNonTestCode = /(?:^|[\s`"'(])(?:(?:src|lib|app|packages|cmd|internal|pkg|server|api|client|host|web|ui|scripts|tools|\.github)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|css|scss|html|ya?ml|json|sql|sh|ps1|vue|svelte|c|cpp|h|rb|php|swift|kt)|(?:index|main|app|server|worker|cli)\.(?:[cm]?[jt]s|py|go|rs)|package\.json|tsconfig(?:\.\w+)?\.json|Dockerfile|Makefile|go\.mod)(?=$|[\s`"'),:;。，、；！？.!?\]}])/iu.test(lastAssistTxt)
        const hasNonConfigCode = hasNonTestCode || /(?:^|[\s`"'(])(?:(?:test|tests|e2e|server|worker|db|migrations)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs|sql))(?=$|[\s`"'),:;。，、；！？.!?\]}])/iu.test(lastAssistTxt)
        testOnlyEdit = needsTest && !docsOnlyEdit && recalledFileTarget !== '' && /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.(?:py|go)|Test\.java)$/iu.test(recalledFileTarget) && !hasNonTestCode
        configOnlyEdit = needsTest && !docsOnlyEdit && !testOnlyEdit && recalledFileTarget !== '' && /(?:package\.json|tsconfig(?:\.\w+)?\.json|jsconfig\.json|biome\.json|Dockerfile|Makefile|go\.mod|\.config\.[cm]?[jt]s|\.ya?ml|\.toml|\.eslintrc[\w.]*)$/iu.test(recalledFileTarget) && !hasNonConfigCode
        if (hasUnresolvedError) {
          if (deniedOnly) phaseCue = conversationLanguage === 'en' ? 'Phase: permission denied.' : '阶段：权限被拒绝。'
          else if (isTimedOut) phaseCue = conversationLanguage === 'en' ? 'Phase: command timed out.' : '阶段：命令超时。'
          else if (errorClass === 'type') phaseCue = conversationLanguage === 'en' ? 'Phase: type error unresolved.' : '阶段：存在类型报错待处理。'
          else if (errorClass === 'lint') phaseCue = conversationLanguage === 'en' ? 'Phase: lint error unresolved.' : '阶段：存在 lint 报错待处理。'
          else if (errorClass === 'build') phaseCue = conversationLanguage === 'en' ? 'Phase: build error unresolved.' : '阶段：存在构建报错待处理。'
          else if (errorClass === 'test') phaseCue = conversationLanguage === 'en' ? 'Phase: test failure unresolved.' : '阶段：存在测试失败待处理。'
          else phaseCue = conversationLanguage === 'en' ? 'Phase: error unresolved.' : '阶段：存在报错待处理。'
        } else if (hasConflictCue) {
          phaseCue = conversationLanguage === 'en' ? 'Phase: merge conflict.' : '阶段：存在合并冲突。'
        } else if (docsOnlyEdit) {
          phaseCue = conversationLanguage === 'en' ? 'Phase: docs edited.' : '阶段：已更新文档。'
        } else if (testOnlyEdit) {
          phaseCue = conversationLanguage === 'en' ? 'Phase: test file edited, untested.' : '阶段：已改测试文件未重跑。'
        } else if (configOnlyEdit) {
          phaseCue = conversationLanguage === 'en' ? 'Phase: config edited; verify build/typecheck.' : '阶段：已改配置，待验证构建或类型检查。'
        } else if (needsTest) {
          phaseCue = conversationLanguage === 'en' ? 'Phase: files edited, untested.' : '阶段：已改文件未跑测试。'
        } else if (stats.testRuns > 0 && ((struct?.exitZero ?? 0) > 0 || /\b(?:all\s+tests?\s+pass(?:ed)?|(\d+)\/\1\s+pass(?:ed)?)\b|全部通过|测试(?:已|全部)?通过/iu.test(lastAssistTxt)) && !/(?:fail(?:ed|ing)?|error|失败|报错)/iu.test(lastAssistTxt.replace(/\b(?:0|no|zero)\s+(?:errors?|failures?|failed)\b|无报错|无失败|0\s*(?:个)?(?:错误|报错|失败)/giu, ' '))) {
          phaseCue = conversationLanguage === 'en' ? 'Phase: tests passed.' : '阶段：测试已通过。'
        }
      }
      if (phaseCue === '' && hasConflictCue) {
        phaseCue = conversationLanguage === 'en' ? 'Phase: merge conflict.' : '阶段：存在合并冲突。'
      }
      if (phaseCue === '' && (stats === null || stats.testRuns === 0) && verified.turn > 1 && live !== undefined && live !== null) {
        const statsMap = liveStates.get(live)?.statsByTurn
        for (let back = 1; back <= 2 && verified.turn - back >= 1; back += 1) {
          const prevStats = statsMap?.get(verified.turn - back)
          if (prevStats === undefined) continue
          if (prevStats.lastErrorUnresolved === true) {
            inheritedError = true
            phaseCue = conversationLanguage === 'en' ? 'Prior turn error still unresolved.' : '前序回合报错尚未解决。'
            break
          }
          if (prevStats.dirtyAfterLastTest === true) {
            inheritedDirty = true
            phaseCue = conversationLanguage === 'en' ? 'Prior turn edits still untested.' : '前序回合改动尚未验证。'
            break
          }
          if (prevStats.testRuns > 0) break
        }
      }
      if (phaseCue !== '') {
        const isErrorPhase = phaseCue.includes('报错') || phaseCue.includes('测试失败') || phaseCue.includes('权限被拒绝') || phaseCue.includes('error') || phaseCue.includes('failure') || phaseCue.includes('permission denied')
        const isTimedOutPhase = phaseCue.includes('超时') || phaseCue.includes('timed out')
        const isUntestedPhase = !isErrorPhase && !isTimedOutPhase && (phaseCue.includes('未跑测试') || phaseCue.includes('未重跑') || phaseCue.includes('尚未验证') || phaseCue.includes('已改配置') || phaseCue.includes('untested') || phaseCue.includes('config edited'))
        if (isUntestedPhase || isTimedOutPhase) {
          if (recalledCmdGlobal !== '') {
            phaseCue = conversationLanguage === 'en'
              ? `${phaseCue.replace(/\.$/u, '')} (prior command: \`${recalledCmdGlobal}\`).`
              : `${phaseCue.replace(/。$/u, '')}（前文命令：\`${recalledCmdGlobal}\`）。`
          } else if (isTimedOutPhase && (recalledErrorTarget !== '' || recalledFileTarget !== '')) {
            const rt = recalledErrorTarget !== '' ? recalledErrorTarget : recalledFileTarget
            phaseCue = conversationLanguage === 'en'
              ? `${phaseCue.replace(/\.$/u, '')} (target: \`${rt}\`).`
              : `${phaseCue.replace(/。$/u, '')}（目标：\`${rt}\`）。`
          }
        } else if (isErrorPhase) {
          const recalledTarget = recalledErrorTarget !== '' ? recalledErrorTarget : recalledFileTarget
          if (recalledTarget !== '') {
            phaseCue = conversationLanguage === 'en'
              ? `${phaseCue.replace(/\.$/u, '')} (target: \`${recalledTarget}\`).`
              : `${phaseCue.replace(/。$/u, '')}（目标：\`${recalledTarget}\`）。`
          }
        }
      }
      // Zero-LLM User Style Fingerprint: reverse-collect at most last 20 non-empty user messages (O(1) bounded window).
      const userTextsForStyle = []
      for (let i = redacted.length - 1; i >= 0 && userTextsForStyle.length < 20; i -= 1) {
        const m = redacted[i]
        if (m.role !== 'user' || typeof m.text !== 'string') continue
        const trimmed = m.text.trim()
        if (trimmed !== '') userTextsForStyle.push(trimmed)
      }
      if (userTextsForStyle.length >= 3) {
        if (conversationLanguage === 'en') {
          const wordCounts = userTextsForStyle.map((t) => t.split(/\s+/u).length).sort((a, b) => a - b)
          const medWords = wordCounts[Math.floor(wordCounts.length / 2)]
          if (medWords <= 4) {
            styleCue = 'User style: ultra-terse imperatives (2–5 words).'
          } else if (medWords >= 14) {
            styleCue = 'User style: detailed conditional instructions.'
          }
        } else {
          const charLens = userTextsForStyle.map((t) => countCodePoints(t)).sort((a, b) => a - b)
          const medLen = charLens[Math.floor(charLens.length / 2)]
          if (medLen <= 8) {
            styleCue = '用户习惯极简短指令（约4–10字，直接说动作）。'
          } else if (medLen >= 24) {
            styleCue = '用户习惯带条件的完整指令。'
          }
        }
      }
      // Deterministic Tail Open-Loop Cue from the last 400 chars of redacted final assistant reply.
      const finalRedactedTail = (redacted.at(-1)?.text ?? '').slice(-400)
      if (openLoopTarget !== '') {
        openLoopCue = conversationLanguage === 'en'
          ? `Open next step: "${openLoopTarget}"; ground suggestion in it.`
          : `末尾未完成项：「${openLoopTarget}」，优先承接。`
      } else if (/(?:^\s*-\s*\[\s\]|(?:下一步|后续步骤|待处理|Next\s+steps?)\s*[:：]|\b(?:TS\d{4}:|FAIL\s+\S))/mu.test(finalRedactedTail)) {
        openLoopCue = conversationLanguage === 'en'
          ? 'Tail lists an open todo/next step; ground suggestion in it.'
          : '末尾有未完成待办或具体下一步，优先承接具体项。'
      }
    }
    const stateCue = preConstraints.assistantAskingHighImpact
      ? (conversationLanguage === 'en'
          ? 'High-impact approval requested; do not approve—suggest inspecting/verifying or return null.'
          : '正请示高影响操作，勿代批准，可建议先核对或留空。')
      : preConstraints.assistantAskingChoice && !preConstraints.userAlreadyChose
        ? (conversationLanguage === 'en'
            ? 'User choice pending; do not pick an option—ask a clarifying question or return null.'
            : '待用户二选一，勿代选，可提澄清问题或留空。')
        : ''
    const turnFacts = [baseTurnFacts, phaseCue, styleCue, openLoopCue, constraintNote, stateCue].filter(Boolean).join(' ')
    const promptOptions = readOptions?.promptOptions
      ? { ...readOptions.promptOptions, conversationLanguage }
      : { conversationLanguage }
    // Scale per-message char caps proportionally when user raises targetInputTokens / maxContextCodePoints (e.g. Quality preset).
    const budgetScale = Math.max(
      1,
      Math.min(2.5, Math.max((Number(config.targetInputTokens) || 2000) / 2000, (Number(config.maxContextCodePoints) || 6000) / 6000)),
    )
    const liveStateForAnchor = live !== undefined && live !== null && trimStrategy === 'enhanced' ? getOrCreateLiveState(live) : null
    // 裁剪（在活会话 enhanced 模式下启用跨轮单调 Excerpt KV-Cache 前缀锚定）。
    const trimmed = trimMessages(redacted, {
      maxMessages: config.contextMessages,
      maxCodePoints: config.maxContextCodePoints,
      targetInputTokens: config.targetInputTokens,
      ...(budgetScale > 1 ? {
        recentUserChars: Math.round(600 * budgetScale),
        earlierUserChars: Math.round(300 * budgetScale),
        finalAssistantChars: Math.round(1200 * budgetScale),
        earlierAssistantChars: Math.round(600 * budgetScale),
      } : {}),
      turnFacts,
      conversationLanguage,
      strategy: trimStrategy,
      promptOptions,
      ...(liveStateForAnchor !== null
        ? {
            prefixAnchor: {
              anchor: liveStateForAnchor.excerptPrefixAnchor,
              strideTurns: 3,
              redactSecrets: config?.redactSecrets !== false,
            },
          }
        : {}),
    })
    if (liveStateForAnchor !== null && verified.isCurrent()) {
      if (trimmed.hardCapped === true) liveStateForAnchor.excerptPrefixAnchor = null
      else if (trimmed.nextPrefixAnchor !== undefined) liveStateForAnchor.excerptPrefixAnchor = trimmed.nextPrefixAnchor
    }
    const constraints = {
      ...preConstraints,
      evidenceStatus: trimmed.hardCapped === true ? 'truncated' : 'readable',
    }
    if (trimmed.messages.length === 0) return { ok: false, reason: 'empty-context' }
    const lastTrimmed = trimmed.messages[trimmed.messages.length - 1]
    if (lastTrimmed.role !== 'assistant') return { ok: false, reason: 'no-final-assistant-text' }
    const source = finalMessage.source
    let modelSelection = { provider: source.provider, model: source.model }
    if (isImportedModelSource(modelSelection)) {
      modelSelection = config.modelMode === 'session'
        ? await readImportedSessionModel(sessionQuery, anchor.sessionId, signal)
        : undefined
      if (config.modelMode === 'session' && !verified.isCurrent()) return { ok: false, reason: 'stale-context' }
    }
    if (errorClass === '' && (inheritedError || (stats?.structured?.exitNonZero ?? 0) > 0 || (stats?.structured?.toolErrors ?? 0) > 0 || stats?.lastErrorUnresolved === true)) {
      const errScan = (redacted.at(-1)?.text ?? '').slice(-600).replace(/\b(?:0|no|zero)\s+(?:errors?|warnings?|failures?|failed)\b|无(?:报错|失败|警告)|0\s*(?:个)?(?:错误|报错|警告|失败)/giu, ' ')
      if (ERROR_CLASS_TYPE_RE.test(errScan)) errorClass = 'type'
      else if (ERROR_CLASS_LINT_RE.test(errScan)) errorClass = 'lint'
      else if (ERROR_CLASS_BUILD_RE.test(errScan)) errorClass = 'build'
      else if (stats?.lastErrorKind === 'test' || ERROR_CLASS_TEST_RE.test(errScan)) errorClass = 'test'
      else errorClass = 'runtime'
    }
    return {
      ok: true,
      messages: trimmed.messages,
      fullMessages: redacted,
      constraints,
      activeRestrictionsText,
      stateCue,
      conversationLanguage,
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
      contextEntities: {
        cmd: recalledCmdGlobal,
        file: recalledFileTarget,
        error: recalledErrorTarget,
        ...(errorClass !== '' ? { errorClass } : {}),
      },
      openLoopTarget,
      turnStats: {
        ...(stats ?? { toolCalls: 0, fileWrites: 0, testRuns: 0 }),
        ...(inheritedDirty ? { inheritedDirty: true } : {}),
        ...(inheritedError ? { inheritedError: true } : {}),
        ...(docsOnlyEdit ? { docsOnlyEdit: true } : {}),
        ...(testOnlyEdit ? { testOnlyEdit: true } : {}),
        ...(configOnlyEdit ? { configOnlyEdit: true } : {}),
      },
      isLiveSession: live !== undefined && live !== null,
      prefixCacheMode: trimmed.prefixCacheMode ?? 'off',
      prefixReuseRatio: typeof trimmed.prefixReuseRatio === 'number' ? trimmed.prefixReuseRatio : 0,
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

  /** Construct the exact completed turn anchor observed from live session events (for zero-LLM speculative pre-warm). */
  function lastCompletedAnchor(session) {
    if (session === null || session === undefined) return null
    const sessionId = typeof session.id === 'string' ? session.id : typeof session.sessionId === 'string' ? session.sessionId : ''
    if (sessionId === '') return null
    const state = liveStates.get(session)
    if (state === undefined || state.invalidatedAfter || !state.lastTurnEndCompleted) return null
    if (!Number.isSafeInteger(state.lastTurnEndSeq) || state.lastTurnEndSeq <= 0) return null
    if (!Number.isSafeInteger(state.lastAssistantSeq) || state.lastAssistantSeq <= 0 || state.lastAssistantSeq >= state.lastTurnEndSeq) return null
    const turn = Number.isSafeInteger(state.lastTurnEndTurn) && state.lastTurnEndTurn >= 0 ? state.lastTurnEndTurn : state.lastAssistantTurn
    if (!Number.isSafeInteger(turn) || turn < 0) return null
    if (state.lastAssistantTurn !== turn) return null
    return {
      sessionId,
      turnId: `t${turn}a${state.lastAssistantSeq}`,
      completedEventSeq: state.lastTurnEndSeq,
      branchEpoch: 'v1',
    }
  }

  return { read, verifyAnchor, noteEvent, noteToolResult, habitPhrases, lastCompletedAnchor, isResendWindowOpen: (completedAt) => completedAt > 0 && Date.now() - completedAt <= COMPLETION_RESEND_WINDOW_MS }
}
