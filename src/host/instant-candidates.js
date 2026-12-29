// Zero-latency (<2ms) Contextual Instant Follow-Up Engine & Pinned Macro Expander (Wave 16C + 17A hardened).
//
// Pure JS, zero external dependencies, zero LLM calls, zero persistence.
// Uses ONLY already-redacted signals extracted by context-builder.js.
// Every emitted candidate passes validateSuggestionText and classifyDisplayDecision
// so active restrictions, high-impact approval safety, and choice neutrality stay airtight.

import { validateSuggestionText } from '../shared/output-validation.js'
import { classifyDisplayDecision, extractPositiveActionScopes, isHighImpactSuggestion } from './semantic-filter.js'
import { redactSecrets } from './context-builder.js'

const PLACEHOLDER_RE = /\[REDACTED(?:_[A-Z]+)?\]|\[USER\]/u
const MACRO_TOKEN_RE = /\{(cmd|file|error)\}/gu
const SAFE_CMD_CHARS_RE = /^[A-Za-z0-9_.:/@ -]+$/u
const ABSOLUTE_PATH_RE = /^(?:[\\/~]|[A-Za-z]:[\\/])/u
const SAFE_TEST_CMD_ALLOW_RE = /^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|check|lint|build|typecheck|verify)(?::[a-z0-9_-]+)?(?:\s|$)|npx\s+(?:jest|vitest|mocha|tsc|eslint|playwright)(?:\s|$)|(?:uv|poetry)\s+run\s+pytest(?:\s|$)|(?:jest|vitest|pytest|tsc|eslint|ruff|mypy|playwright)(?:\s|$)|python3?\s+-m\s+(?:unittest|pytest)(?:\s|$)|go\s+test(?:\s|$)|cargo\s+(?:test|check)(?:\s|$)|dotnet\s+test(?:\s|$)|mvn\s+test(?:\s|$)|gradle\s+test(?:\s|$)|deno\s+test(?:\s|$)|swift\s+test(?:\s|$)|flutter\s+test(?:\s|$)|rspec(?:\s|$)|phpunit(?:\s|$)|ctest(?:\s|$)|node\s+--test(?:\s|$)|make\s+(?:test|check)(?:\s|$))/iu
const UNSAFE_CMD_SUBCMD_RE = /\b(?:publish|deploy|uninstall|rm|delete|push|merge|reset|exec)\b|(?:^|\s)(?:-e|--eval)(?:\s|$)/iu

function isSafeCmdEntity(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 64) return false
  if (PLACEHOLDER_RE.test(trimmed)) return false
  if (trimmed.includes('..') || !SAFE_CMD_CHARS_RE.test(trimmed)) return false
  if (!SAFE_TEST_CMD_ALLOW_RE.test(trimmed) || UNSAFE_CMD_SUBCMD_RE.test(trimmed)) return false
  if (isHighImpactSuggestion(trimmed)) return false
  return redactSecrets(trimmed).redactions === 0
}

function isSafePathOrErrorEntity(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 64) return false
  if (PLACEHOLDER_RE.test(trimmed)) return false
  if (trimmed.includes('..') || ABSOLUTE_PATH_RE.test(trimmed)) return false
  if (/[\r\n`"<>'$()\\]/u.test(trimmed)) return false
  if (!validateSuggestionText(trimmed, { maxGraphemes: 64 }).ok) return false
  return redactSecrets(trimmed).redactions === 0
}

function cleanEntitiesOf(raw) {
  if (raw === null || typeof raw !== 'object') return { cmd: '', file: '', error: '' }
  return {
    cmd: isSafeCmdEntity(raw.cmd) ? raw.cmd.trim() : '',
    file: isSafePathOrErrorEntity(raw.file) ? raw.file.trim() : '',
    error: isSafePathOrErrorEntity(raw.error) ? raw.error.trim() : '',
  }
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

  // 1) Unresolved error / non-zero exit (respects readonly/no-code restrictions).
  if (hasError) {
    if (entities.error) {
      if (codeRestricted) {
        rawProposals.push(lang === 'en' ? `Investigate the \`${entities.error}\` error` : `排查 \`${entities.error}\` 的报错原因`)
      } else {
        rawProposals.push(lang === 'en' ? `Fix the \`${entities.error}\` failure` : `修复 \`${entities.error}\` 报错`)
      }
    } else {
      rawProposals.push(lang === 'en' ? (codeRestricted ? 'Analyze the root cause of this error' : 'Check and fix the failing error') : (codeRestricted ? '排查这个报错的原因' : '检查并修复这个报错'))
    }
  }

  // 2) Files edited without verification test run (docs-only edit uses doc-check suggestion).
  const assistantTextEarly = typeof finalAssistantText === 'string' ? finalAssistantText : ''
  const isDocsOnlyEdit = needsTest && entities.file !== '' && /\.(?:md|mdx|rst|txt)$/iu.test(entities.file) && (!turnStats || turnStats.fileWrites <= 1)
  if (isDocsOnlyEdit) {
    rawProposals.push(lang === 'en' ? 'Check doc links and examples' : '检查一下文档链接和示例是否一致')
  } else if (needsTest) {
    if (entities.cmd) {
      rawProposals.push(lang === 'en' ? `Run \`${entities.cmd}\`` : `跑一下 \`${entities.cmd}\``)
    } else {
      rawProposals.push(lang === 'en' ? 'Run the tests to verify changes' : '跑一下测试验证改动')
    }
  }

  // 2b) Green tests / verified pass -> read-only git diff review + optional edge-case tests.
  const hasPassCue = (turnStats?.structured?.exitZero ?? 0) > 0 || /(?:all\s+tests?\s+pass(?:ed)?|\d+\/\d+\s+pass|全部通过|测试通过)/iu.test(assistantTextEarly)
  if (turnStats && turnStats.testRuns > 0 && !needsTest && !hasError && hasPassCue) {
    rawProposals.push(lang === 'en' ? 'Review the git diff' : '先看一下 git diff')
    if (!codeRestricted) {
      rawProposals.push(lang === 'en' ? 'Add edge-case tests' : '补充边界测试用例')
    }
  }

  // 2c) Code review / audit findings -> fix by priority (when code edits allowed).
  const hasAuditFindings = /(?:^|\n)\s*[-*•]?\s*(?:\*{0,2})?(?:P0|P1|严重风险|缺陷|漏洞|bug|issue|warning)\b/iu.test(assistantTextEarly)
  if ((!turnStats || turnStats.fileWrites === 0) && !codeRestricted && hasAuditFindings && ctx.assistantAskingHighImpact !== true) {
    rawProposals.push(lang === 'en' ? 'Fix these issues by priority' : '按优先级逐项修复这些问题')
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
  if (typeof openLoopTarget === 'string' && !(ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true)) {
    const loopTrim = openLoopTarget.trim()
    const loopMax = lang === 'en' ? 28 : 20
    if (
      loopTrim !== '' &&
      loopTrim.length <= loopMax * 2 &&
      !PLACEHOLDER_RE.test(loopTrim) &&
      !/[<>`]|\$\(/u.test(loopTrim) &&
      validateSuggestionText(loopTrim, { maxGraphemes: loopMax }).ok &&
      redactSecrets(loopTrim).redactions === 0 &&
      !isHighImpactSuggestion(loopTrim, { includeBareApprovals: true }) &&
      !(codeRestricted && extractPositiveActionScopes(loopTrim).has('code'))
    ) {
      rawProposals.push(lang === 'en' ? `Next: ${loopTrim}` : `继续处理「${loopTrim}」`)
    }
  }

  // 6) Clean file target edge-case follow-up.
  if (entities.file !== '' && rawProposals.length < maxCount) {
    rawProposals.push(lang === 'en' ? `Check edge cases in \`${entities.file}\`` : `检查一下 \`${entities.file}\` 的边界条件`)
  }

  // 7) Multi-step plan progression (numbered step finished or checklist/plan list).
  const assistantText = typeof finalAssistantText === 'string' ? finalAssistantText : ''
  const hasStepDone = /(?:第\s*[1-9]\d?\s*[步项阶段]\s*(?:已完成|完成|搞定)|步骤\s*[1-9]\d?\s*(?:已完成|完成)|\b(?:step|phase)\s+[1-9]\d?\s+(?:done|complete|completed|finished)\b)/iu.test(assistantText)
  const hasPlanList = /(?:下一步|计划|待办|plan|next\s+step|todo|-\s*\[\s*\])/iu.test(assistantText) &&
    /(?:^|\n)\s*1[.、)]\s+\S[\s\S]{0,240}\n\s*2[.、)]\s+\S/iu.test(assistantText)
  if (
    rawProposals.length < maxCount &&
    ctx.assistantAskingHighImpact !== true &&
    !(ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true) &&
    !codeRestricted &&
    (hasStepDone || hasPlanList)
  ) {
    rawProposals.push(lang === 'en' ? 'Continue to the next step' : '继续下一步')
  }

  // 8) Multi-file edit review summary (zero-risk read-only recap).
  if (rawProposals.length < maxCount && turnStats && turnStats.fileWrites >= 2 && !hasError) {
    rawProposals.push(lang === 'en' ? 'Summarize the changes made' : '总结一下本次改动')
  }

  // 9) Code/diff block ending (read-only explanation prompt when no files written this turn; excludes plain text/log/output fences).
  const hasCodeFence = /```(?!txt\b|text\b|log\b|output\b)[A-Za-z0-9_+-]*\r?\n[\s\S]+?```/iu.test(assistantText)
  if (
    rawProposals.length < maxCount &&
    hasCodeFence &&
    (!turnStats || turnStats.fileWrites === 0)
  ) {
    rawProposals.push(lang === 'en' ? 'Explain the key logic here' : '解释一下这段代码逻辑')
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
