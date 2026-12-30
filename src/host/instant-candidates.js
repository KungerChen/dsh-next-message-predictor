// Zero-latency (<2ms) Contextual Instant Follow-Up Engine & Pinned Macro Expander (Wave 16C + 17A hardened).
//
// Pure JS, zero external dependencies, zero LLM calls, zero persistence.
// Uses ONLY already-redacted signals extracted by context-builder.js.
// Every emitted candidate passes validateSuggestionText and classifyDisplayDecision
// so active restrictions, high-impact approval safety, and choice neutrality stay airtight.

import { validateSuggestionText } from '../shared/output-validation.js'
import { classifyDisplayDecision, extractPositiveActionScopes, isHighImpactSuggestion } from './semantic-filter.js'
import { ABSOLUTE_PATH_RE, SAFE_TEST_CMD_ALLOW_RE, UNSAFE_CMD_SUBCMD_RE, isSafeCmdEntity, redactSecrets } from './context-builder.js'

export { ABSOLUTE_PATH_RE, SAFE_TEST_CMD_ALLOW_RE, UNSAFE_CMD_SUBCMD_RE, isSafeCmdEntity }

const PLACEHOLDER_RE = /\[REDACTED(?:_[A-Z]+)?\]|\[USER\]/u
const MACRO_TOKEN_RE = /\{(cmd|file|error)\}/gu

const SAFE_ENTITY_FILE_RE = /^[A-Za-z0-9_./-]+$/u
const SAFE_ENTITY_ERR_RE = /^[A-Za-z0-9_.:/-]+$/u
const SENSITIVE_ENTITY_RE = /(?:\.env|secret|cred(?:ential|s)?|pass(?:wd|word|phrase)?|pwd|api[_-]?key|token|(?:^|[\\/])auth\.(?:json|ya?ml|toml|env|ini)|oauth|jwt|cookie|private(?:[_-]key|\.(?:json|ya?ml|pem|key))|id_(?:rsa|dsa|ecdsa|ed25519)|npmrc|pypirc|netrc|htpasswd|kubeconfig|service[-_]?account|keystore|vault|tfstate|tfvars|\.(?:pem|key|p12|pfx|jks)(?:\.|$))/iu
const OPEN_LOOP_DANGEROUS_RE = /(?:^|[\s;|&])(?:rm\s+-[a-z]+|curl|wget|bash|sh|pwsh|powershell|chmod|chown|sudo|python3?|node|cmd(?:\.exe)?\s+\/c|iex|npx|bun|deno|eval|perl|ruby|php|remove-item|ssh|scp|certutil|env\s+[A-Za-z_]|xargs|source|export)(?:[\s;|&]|$)/iu

function isSafePathOrErrorEntity(value, kind = 'error') {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 64) return false
  if (PLACEHOLDER_RE.test(trimmed) || SENSITIVE_ENTITY_RE.test(trimmed)) return false
  if (trimmed.includes('..') || ABSOLUTE_PATH_RE.test(trimmed)) return false
  if (!(kind === 'file' ? SAFE_ENTITY_FILE_RE : SAFE_ENTITY_ERR_RE).test(trimmed)) return false
  if (!validateSuggestionText(trimmed, { maxGraphemes: 64 }).ok) return false
  return redactSecrets(trimmed).redactions === 0
}

const CLEAN_ENTITIES_CACHE = new WeakMap()

function cleanEntitiesOf(raw) {
  if (raw === null || typeof raw !== 'object') return { cmd: '', file: '', error: '' }
  const cached = CLEAN_ENTITIES_CACHE.get(raw)
  if (cached !== undefined) return cached
  const cleaned = {
    cmd: isSafeCmdEntity(raw.cmd) ? raw.cmd.trim() : '',
    file: isSafePathOrErrorEntity(raw.file, 'file') ? raw.file.trim() : '',
    error: isSafePathOrErrorEntity(raw.error, 'error') ? raw.error.trim() : '',
  }
  CLEAN_ENTITIES_CACHE.set(raw, cleaned)
  return cleaned
}

/**
 * Expand `{cmd}`, `{file}`, and `{error}` macros in a user's pinned phrase.
 * - Plain strings without macros pass through untouched.
 * - If any referenced placeholder lacks a clean entity for this turn, returns '' (skip silently).
 * - Never leaks raw `{cmd}` / `{file}` / `{error}` or redacted/injected values.
 */
export function expandPinnedMacro(template, rawEntities) {
  if (typeof template !== 'string' || template === '') return ''
  if (!template.includes('{')) return template
  const entities = cleanEntitiesOf(rawEntities)
  let missing = false
  let matchedAny = false
  const expanded = template.replace(MACRO_TOKEN_RE, (_m, key) => {
    matchedAny = true
    const val = entities[key]
    if (!val) {
      missing = true
      return ''
    }
    return val
  })
  if (missing) return ''
  if (!matchedAny) return template
  return expanded.trim()
}

const CONFLICT_PRESENT_RE = /(?:CONFLICT\s*\(|<<<<<<<|merge\s+conflict|冲突文件|存在合并冲突)/iu
const CONFLICT_NEGATED_RE = /(?:\bno\s+(?:(?:merge\s+)?conflicts?\b|<<<<<<<)|(?:merge\s+)?conflicts?(?:\s*\([^)]{0,24}\))?\s+(?:is|are|was|were|have\s+been)\s+resolved|无(?:合并)?冲突|没有(?:合并)?冲突|不存在合并冲突|冲突已解决)/iu

/** Shared merge-conflict phase detector (single source of truth across instant-candidates, context-builder & predictor-service; evaluates negation per clause). */
export function detectConflictPhase(text) {
  if (typeof text !== 'string' || text === '') return false
  if (!CONFLICT_PRESENT_RE.test(text)) return false
  const clauses = text.split(/[。！？.!?,，;；\r\n]+/u)
  for (let i = 0; i < clauses.length; i += 1) {
    const c = clauses[i]
    if (CONFLICT_PRESENT_RE.test(c) && !CONFLICT_NEGATED_RE.test(c)) return true
  }
  return false
}

/**
 * Synthesize 1–3 ultra-relevant instant follow-up suggestions from redacted turn facts.
 * Strictly zero-send (treated as local `SOURCE_CONTEXT` candidates).
 * Fails closed when `constraints.evidenceStatus !== 'readable'`.
 */
export function buildInstantCandidates(input) {
  const {
    constraints,
    turnStats,
    entities: rawEntities,
    openLoopTarget = '',
    finalAssistantText = '',
    conversationLanguage = 'zh',
    maxChars = 60,
    maxCount = 3,
  } = input ?? {}

  const ctx = constraints !== null && typeof constraints === 'object' ? constraints : { evidenceStatus: 'missing' }
  if (ctx.evidenceStatus !== 'readable') return []

  const lang = conversationLanguage === 'en' ? 'en' : 'zh'
  const entities = cleanEntitiesOf(rawEntities)
  const restrictions = ctx.restrictions instanceof Set
    ? ctx.restrictions
    : new Set(Array.isArray(ctx.restrictions) ? ctx.restrictions : [])
  const allowedScopes = ctx.allowedScopes instanceof Set
    ? ctx.allowedScopes
    : new Set(Array.isArray(ctx.allowedScopes) ? ctx.allowedScopes : [])
  const codeRestricted = (restrictions.has('code') || restrictions.has('readonly')) && !allowedScopes.has('code')

  const hasError = turnStats
    ? (turnStats.inheritedError === true || (typeof turnStats.lastErrorUnresolved === 'boolean' ? turnStats.lastErrorUnresolved : ((turnStats.structured?.exitNonZero ?? 0) > 0 || (turnStats.structured?.toolErrors ?? 0) > 0)))
    : false
  const needsTest = turnStats
    ? (turnStats.inheritedDirty === true || (typeof turnStats.dirtyAfterLastTest === 'boolean' ? turnStats.dirtyAfterLastTest : turnStats.fileWrites > 0 && turnStats.testRuns === 0))
    : false

  const rawProposals = []

  // 1) Unresolved error / non-zero exit (class-specific type/lint/build/test, respects readonly/no-code restrictions).
  const assistantTextEarly = typeof finalAssistantText === 'string' ? finalAssistantText : ''
  const errClass = typeof rawEntities?.errorClass === 'string' ? rawEntities.errorClass : ''
  if (detectConflictPhase(assistantTextEarly)) {
    rawProposals.push(
      codeRestricted
        ? (lang === 'en' ? 'Inspect the conflicting files' : '查看冲突文件')
        : (lang === 'en' ? 'Check git status and resolve conflicts' : '先看 git status 并排查冲突'),
    )
  }
  if (hasError) {
    const struct = turnStats?.structured
    const lastOutcome = typeof turnStats?.lastErrorOutcome === 'string' ? turnStats.lastErrorOutcome : ''
    const deniedOnly = (lastOutcome === 'denied') || (lastOutcome === '' && (struct?.denied ?? 0) > 0 && (struct?.exitNonZero ?? 0) === 0 && (struct?.toolErrors ?? 0) === 0 && (struct?.timedOut ?? 0) === 0 && (struct?.signaled ?? 0) === 0)
    const isTimedOut = lastOutcome !== '' ? lastOutcome === 'timed-out' : (struct?.timedOut ?? 0) > 0
    if (deniedOnly) {
      rawProposals.push(lang === 'en' ? 'Try an alternative without that permission' : '换个不需要该权限的方案')
    } else if (isTimedOut && (lastOutcome === 'timed-out' || !entities.error)) {
      rawProposals.push(lang === 'en' ? 'Check why the command timed out' : '排查命令超时的原因')
    } else if (entities.error) {
      if (/^HTTP-429$/iu.test(entities.error)) {
        rawProposals.push(codeRestricted
          ? (lang === 'en' ? 'Check rate-limit headers and quota' : '排查限流响应头和配额')
          : (lang === 'en' ? 'Check rate limits and retry with backoff' : '排查限流原因并加退避重试'))
      } else if (/^HTTP-5\d{2}$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check upstream service for \`${entities.error}\`` : `排查 \`${entities.error}\` 服务端异常`)
      } else if (/^HTTP-401$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check auth credentials or token expiration' : '检查鉴权凭据或令牌是否过期')
      } else if (/^HTTP-403$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check access permissions for this endpoint' : '检查该接口的访问权限')
      } else if (/^HTTP-404$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check the request path or resource URL' : '检查请求路径或资源地址是否存在')
      } else if (/^EADDRINUSE$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check which process occupies the port' : '排查哪个进程占用了端口')
      } else if (/^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check connectivity for \`${entities.error}\`` : `排查网络连接或超时（\`${entities.error}\`）`)
      } else if (/^ENOENT$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check the missing file or path' : '检查缺失的文件或路径')
      } else if (/^(?:EACCES|EPERM)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check file or directory permissions (\`${entities.error}\`)` : `排查文件或目录权限（\`${entities.error}\`）`)
      } else if (/^EBUSY$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check which process is locking the file' : '检查哪个进程占用了该文件或资源')
      } else if (/^(?:ENOSPC)$/iu.test(entities.error)) {
        rawProposals.push(codeRestricted
          ? (lang === 'en' ? 'Check disk space usage' : '检查磁盘空间占用')
          : (lang === 'en' ? 'Check disk space and clean temp artifacts' : '检查磁盘空间并清理临时产物'))
      } else if (/^(?:ENOMEM|OOMKilled|SIGKILL)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check memory usage for \`${entities.error}\`` : `排查内存占用或 OOM（\`${entities.error}\`）`)
      } else if (/^(?:ENOTFOUND|EAI_AGAIN)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check DNS resolution and hostname (\`${entities.error}\`)` : `排查 DNS 解析或域名配置（\`${entities.error}\`）`)
      } else if (/^(?:EMFILE|ENFILE)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check open file descriptors limit (\`${entities.error}\`)` : `排查文件句柄数上限或泄漏（\`${entities.error}\`）`)
      } else if (/^(?:EEXIST|EISDIR|ENOTDIR)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check the target path type (\`${entities.error}\`)` : `检查目标路径类型或是否已存在（\`${entities.error}\`）`)
      } else if (/^TimeoutError$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check why the operation timed out' : '排查操作超时的原因')
      } else if (/^JSONDecodeError$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check the JSON format or response body' : '检查 JSON 格式或接口响应内容')
      } else if (/^SyntaxError$/iu.test(entities.error)) {
        rawProposals.push(codeRestricted
          ? (lang === 'en' ? 'Inspect the syntax error around the failing line' : '排查报错行附近的语法问题')
          : (lang === 'en' ? 'Check and fix the syntax error' : '检查并修复语法报错'))
      } else if (/^(?:ReferenceError|TypeError|RangeError|KeyError|AttributeError)$/iu.test(entities.error)) {
        rawProposals.push(codeRestricted
          ? (lang === 'en' ? `Inspect the \`${entities.error}\` source value` : `排查引发 \`${entities.error}\` 的变量或字段`)
          : (lang === 'en' ? `Trace and fix the \`${entities.error}\`` : `定位并修复 \`${entities.error}\``))
      } else if (/^(?:SQLITE_BUSY|OperationalError|IntegrityError|ProgrammingError)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check database lock or schema (\`${entities.error}\`)` : `排查数据库锁或表结构（\`${entities.error}\`）`)
      } else if (/^(?:CERT_HAS_EXPIRED|SELF_SIGNED_CERT_IN_CHAIN|SSLError)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check TLS certificate configuration (\`${entities.error}\`)` : `检查 TLS 证书或信任链配置（\`${entities.error}\`）`)
      } else if (/^(?:ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ModuleNotFoundError)$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check missing dependency or module format' : '检查缺失的依赖或 ESM/CJS 导入方式')
      } else if (/^ERR_INVALID_ARG_TYPE$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check argument types at the failing call site' : '检查报错调用处的参数类型')
      } else if (/^ERESOLVE$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check peer dependency conflicts' : '排查 peer dependency 冲突')
      } else if (/^EPIPE$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check why the downstream process exited early' : '检查管道中断或下游进程提前退出原因')
      } else if (/^index\.lock$/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? 'Check if another git process holds index.lock' : '检查是否有其他 git 进程占用 index.lock')
      } else if (/^(?:ELIFECYCLE|ERR_PNPM_)/iu.test(entities.error)) {
        rawProposals.push(lang === 'en' ? `Check which script step failed (\`${entities.error}\`)` : `排查脚本执行失败的具体步骤（\`${entities.error}\`）`)
      } else if (/^non-fast-forward$/iu.test(entities.error)) {
        rawProposals.push(codeRestricted
          ? (lang === 'en' ? 'Check git status and branch divergence' : '先看 git status 确认分支分叉情况')
          : (lang === 'en' ? 'Check git status and pull/rebase first' : '先看 git status，拉取或变基后再决定'))
      } else if (codeRestricted) {
        rawProposals.push(lang === 'en' ? `Investigate the \`${entities.error}\` error` : `排查 \`${entities.error}\` 的报错原因`)
      } else if (errClass === 'type') {
        rawProposals.push(lang === 'en' ? `Fix the \`${entities.error}\` type error` : `修复 \`${entities.error}\` 类型报错`)
      } else if (errClass === 'lint') {
        rawProposals.push(lang === 'en' ? `Fix the \`${entities.error}\` lint error` : `修复 \`${entities.error}\` lint 报错`)
      } else if (errClass === 'build') {
        rawProposals.push(lang === 'en' ? `Fix the \`${entities.error}\` build error` : `修复 \`${entities.error}\` 构建报错`)
      } else if (errClass === 'test') {
        rawProposals.push(lang === 'en' ? `Debug the failing test \`${entities.error}\`` : `排查失败测试 \`${entities.error}\``)
      } else {
        rawProposals.push(lang === 'en' ? `Fix the \`${entities.error}\` failure` : `修复 \`${entities.error}\` 报错`)
      }
    } else if (errClass === 'type') {
      rawProposals.push(lang === 'en' ? (codeRestricted ? 'Analyze the type errors' : 'Fix the type errors') : (codeRestricted ? '排查类型报错原因' : '修复类型报错'))
    } else if (errClass === 'test') {
      rawProposals.push(lang === 'en' ? (codeRestricted ? 'Analyze the failing tests' : 'Debug the failing tests') : (codeRestricted ? '排查失败测试原因' : '排查失败的测试'))
    } else if (errClass === 'lint') {
      rawProposals.push(lang === 'en' ? (codeRestricted ? 'Analyze the lint errors' : 'Fix the lint errors') : (codeRestricted ? '排查 lint 报错原因' : '修复 lint 报错'))
    } else if (errClass === 'build') {
      rawProposals.push(lang === 'en' ? (codeRestricted ? 'Analyze the build error' : 'Fix the build error') : (codeRestricted ? '排查构建报错原因' : '修复构建报错'))
    } else {
      rawProposals.push(lang === 'en' ? (codeRestricted ? 'Analyze the root cause of this error' : 'Check and fix the failing error') : (codeRestricted ? '排查这个报错的原因' : '检查并修复这个报错'))
    }
  }

  // 2) Files edited without verification test run (docs-only edits reuse turnStats.docsOnlyEdit when available).
  const hasNonDocCodeMention = /(?:^|[\s`"'(])(?:(?:src|lib|app|packages|cmd|internal|pkg|server|api|client|host|web|ui|test|tests|e2e|scripts|tools|\.github)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|css|scss|html|ya?ml|json|sql|sh|ps1|vue|svelte|c|cpp|h|rb|php|swift|kt)|(?:index|main|app|server|worker|cli)\.(?:[cm]?[jt]s|py|go|rs)|package\.json|tsconfig(?:\.\w+)?\.json|jsconfig\.json|biome\.json|Makefile|Dockerfile|pyproject\.toml|Cargo\.toml|go\.mod|[\w.-]+\.config\.[cm]?[jt]s|\.eslintrc[\w.]*|[A-Za-z0-9_.-]+\.(?:sql|sh|ps1|json))(?=$|[\s`"'),:;。，、；！？])/iu.test(assistantTextEarly)
  const isDocsOnlyEdit = needsTest && (typeof turnStats?.docsOnlyEdit === 'boolean'
    ? turnStats.docsOnlyEdit
    : (entities.file !== '' && /\.(?:md|mdx|rst|txt)$/iu.test(entities.file) && !hasNonDocCodeMention && (assistantTextEarly.trim() === '' || /(?:更新|修改|编辑|整理|写入|补全|updated|edited|modified|wrote|revised)/iu.test(assistantTextEarly))))
  const isTestOnlyEdit = needsTest && !isDocsOnlyEdit && turnStats?.testOnlyEdit === true && entities.file !== ''
  const isConfigOnlyEdit = needsTest && !isDocsOnlyEdit && !isTestOnlyEdit && turnStats?.configOnlyEdit === true
  if (isDocsOnlyEdit) {
    rawProposals.push(lang === 'en' ? 'Check doc links and examples' : '检查一下文档链接和示例是否一致')
  } else if (isTestOnlyEdit && !entities.cmd) {
    const isNodeTest = /\.(?:test|spec)\.[cm]?js$/iu.test(entities.file)
    rawProposals.push(isNodeTest
      ? (lang === 'en' ? `Run \`node --test ${entities.file}\`` : `跑一下 \`node --test ${entities.file}\``)
      : (lang === 'en' ? `Re-run \`${entities.file}\`` : `重跑 \`${entities.file}\` 验证`))
  } else if (isConfigOnlyEdit && !entities.cmd) {
    rawProposals.push(lang === 'en' ? 'Verify config and run build/typecheck' : '检查配置并跑一下构建或类型检查')
  } else if (needsTest && !detectConflictPhase(assistantTextEarly)) {
    if (entities.cmd) {
      rawProposals.push(lang === 'en' ? `Run \`${entities.cmd}\`` : `跑一下 \`${entities.cmd}\``)
    } else {
      rawProposals.push(lang === 'en' ? 'Run the tests to verify changes' : '跑一下测试验证改动')
    }
  }

  // 2b) Green tests / verified pass -> read-only git diff review + optional edge-case tests.
  if (turnStats && turnStats.testRuns > 0 && !needsTest && !hasError) {
    const hasErrorWordExcludingZero = /(?:fail(?:ed|ing)?|error|失败|报错)/iu.test(
      assistantTextEarly.replace(/\b(?:0|no|zero)\s+(?:errors?|failures?|failed)\b|无报错|无失败|0\s*(?:个)?(?:错误|报错|失败)/giu, ' '),
    )
    const hasPassCue = (
      ((turnStats?.structured?.exitZero ?? 0) > 0 && !hasErrorWordExcludingZero) ||
      /\b(?:all\s+tests?\s+pass(?:ed)?|(\d+)\/\1\s+pass(?:ed)?)\b|全部通过|测试(?:已|全部)?通过/iu.test(assistantTextEarly)
    ) && !/(?:\bnot\s+all\s+tests?\s+pass\b|\bnow\s+\d+\s+fail|仍.{0,4}失败|未全部通过)/iu.test(assistantTextEarly)
    if (hasPassCue) {
      rawProposals.push(lang === 'en' ? 'Review the git diff' : '先看一下 git diff')
      if (!codeRestricted && !restrictions.has('test')) {
        rawProposals.push(lang === 'en' ? 'Add edge-case tests' : '补充边界测试用例')
      }
    }
    if (
      /(?:ready\s+for\s+(?:a\s+)?pr|pull\s+request|合并请求|准备提\s*PR)/iu.test(assistantTextEarly) &&
      !/(?:\b(?:do\s+not|don['’]?t)\s+open\s+(?:a\s+)?(?:pr|pull\s+request)\b|\balready\s+merged\b|暂不提\s*PR|不要提\s*PR|已合并)/iu.test(assistantTextEarly)
    ) {
      rawProposals.push(lang === 'en' ? 'Draft a concise PR summary' : '整理一份简洁的 PR 说明')
    }
  }

  // 2c) Code review / audit findings -> fix by priority (with negation guards so "0 warnings"/"no bugs found" stay silent).
  if ((!turnStats || turnStats.fileWrites === 0) && !codeRestricted && !hasError && !(ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true) && ctx.assistantAskingHighImpact !== true) {
    const hasAuditFindings =
      /(?:^|\n)\s*[-*•]?\s*(?:\*{0,2})?(?:P0|P1|严重风险|缺陷|漏洞|(?<![A-Za-z])(?:bug|issue|warning)(?![A-Za-z]))/iu.test(assistantTextEarly) &&
      !/(?:\b(?:0|no)\s+(?:bugs?|issues?|warnings?|errors?)\b|\b(?:bugs?|issues?|warnings?)\s*:\s*none\b|无(?:严重风险|缺陷|漏洞|问题|警告)|没有(?:发现)?(?:缺陷|漏洞|问题|bug))/iu.test(assistantTextEarly)
    if (hasAuditFindings) rawProposals.push(lang === 'en' ? 'Fix these issues by priority' : '按优先级逐项修复这些问题')
  }

  // 2d) Refactor / extraction -> verify backwards compatibility.
  if (turnStats && turnStats.fileWrites > 0 && !hasError && /(?:refactor|extract|重构|拆分|抽离)/iu.test(assistantTextEarly)) {
    rawProposals.push(lang === 'en' ? 'Verify backwards compatibility' : '确认原有行为和导出接口兼容')
  }

  // 3) High-impact approval requested -> safe pre-check prompt (NEVER approve).
  if (ctx.assistantAskingHighImpact === true) {
    rawProposals.push(lang === 'en' ? 'Show git diff before proceeding' : '先看一下 git diff 再决定')
  }

  // 4) Structured choice prompt -> safe tradeoff comparison (NEVER pick unilaterally).
  if (ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true) {
    rawProposals.push(lang === 'en' ? 'Compare the tradeoffs of these options?' : '对比一下各方案的优缺点？')
  }

  // 5) Concrete open-loop checklist / next-step target (validate intact BEFORE accepting — never truncate HTML/negations, never propose high-impact or unilateral choices).
  if (typeof openLoopTarget === 'string' && ctx.assistantAskingHighImpact !== true && !(ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true)) {
    const loopTrim = openLoopTarget.trim()
    const loopMax = lang === 'en' ? 28 : 20
    if (
      loopTrim !== '' &&
      loopTrim.length <= loopMax * 2 &&
      !PLACEHOLDER_RE.test(loopTrim) &&
      !/[<>`;|&$~"']/u.test(loopTrim) &&
      !OPEN_LOOP_DANGEROUS_RE.test(loopTrim) &&
      validateSuggestionText(loopTrim, { maxGraphemes: loopMax }).ok &&
      redactSecrets(loopTrim).redactions === 0 &&
      !isHighImpactSuggestion(loopTrim, { includeBareApprovals: true }) &&
      (() => {
        if (!codeRestricted && !restrictions.has('doc')) return true
        const loopScopes = extractPositiveActionScopes(loopTrim)
        return !(codeRestricted && loopScopes.has('code')) && !(restrictions.has('doc') && loopScopes.has('doc'))
      })()
    ) {
      rawProposals.push(lang === 'en' ? `Next: ${loopTrim}` : `继续处理「${loopTrim}」`)
    }
  }

  // 6) Clean file target follow-up (error-location cue when failing; skip for docs-only edits or duplicate edge-case prompt).
  const alreadyHasEdgeTest = rawProposals.some((p) => p === 'Add edge-case tests' || p === '补充边界测试用例')
  if (entities.file !== '' && !isDocsOnlyEdit && !(hasError && entities.file === entities.error) && (hasError || !alreadyHasEdgeTest) && rawProposals.length < maxCount) {
    rawProposals.push(
      hasError
        ? (lang === 'en' ? `Inspect \`${entities.file}\` for the error cause` : `排查 \`${entities.file}\` 中的报错位置`)
        : (lang === 'en' ? `Check edge cases in \`${entities.file}\`` : `检查一下 \`${entities.file}\` 的边界条件`),
    )
  }

  // 7) Multi-step plan progression (numbered step finished or checklist/plan list).
  const assistantText = typeof finalAssistantText === 'string' ? finalAssistantText : ''
  if (
    rawProposals.length < maxCount &&
    ctx.assistantAskingHighImpact !== true &&
    !(ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true) &&
    !codeRestricted
  ) {
    const hasStepDone = /(?:第\s*[1-9]\d?\s*[步项阶段]\s*(?:已完成|完成|搞定)|步骤\s*[1-9]\d?\s*(?:已完成|完成)|\b(?:step|phase)\s+[1-9]\d?\s+(?:done|complete|completed|finished)\b)/iu.test(assistantText)
    const hasPlanList = /(?:下一步|计划|待办|plan|next\s+step|todo|-\s*\[\s*\])/iu.test(assistantText) &&
      /(?:^|\n)\s*1[.、)]\s+\S[\s\S]{0,240}\n\s*2[.、)]\s+\S/iu.test(assistantText)
    if (hasStepDone || hasPlanList) {
      rawProposals.push(lang === 'en' ? 'Continue to the next step' : '继续下一步')
    }
  }

  // 8) Multi-file edit review summary (zero-risk read-only recap).
  if (rawProposals.length < maxCount && turnStats && turnStats.fileWrites >= 2 && !hasError) {
    rawProposals.push(lang === 'en' ? 'Summarize the changes made' : '总结一下本次改动')
  }

  // 9) Code/diff block ending (read-only explanation prompt when no files written this turn; excludes plain text/log/output fences).
  if (rawProposals.length < maxCount && (!turnStats || turnStats.fileWrites === 0)) {
    const hasCodeFence = /```(?!txt\b|text\b|log\b|output\b)[A-Za-z0-9_+-]*\r?\n[\s\S]+?```/iu.test(assistantText)
    if (hasCodeFence) rawProposals.push(lang === 'en' ? 'Explain the key logic here' : '解释一下这段代码逻辑')
  }

  // 10) Ordinary non-high-impact follow-up question (NEVER emit bare approval while any user restriction is active!).
  if (
    rawProposals.length < maxCount &&
    !codeRestricted &&
    restrictions.size === 0 &&
    ctx.assistantAskingOrdinaryContinue === true &&
    ctx.assistantAskingHighImpact !== true &&
    !(ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true)
  ) {
    rawProposals.push(lang === 'en' ? 'Yes, go ahead' : '好的，继续')
  }

  const out = []
  const seen = new Set()
  const filterCtx = {
    ...ctx,
    finalAssistantText,
    conversationLanguage: lang,
    turnStats,
  }
  for (const cand of rawProposals) {
    if (out.length >= maxCount) break
    const validated = validateSuggestionText(cand, { maxGraphemes: maxChars })
    if (!validated.ok) continue
    const norm = validated.text.toLowerCase()
    if (seen.has(norm)) continue
    const decision = classifyDisplayDecision(validated.text, finalAssistantText, filterCtx)
    if (decision.decision === 'forbid') continue
    seen.add(norm)
    out.push(validated.text)
  }
  return out
}
