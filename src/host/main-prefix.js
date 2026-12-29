// §05 Main-Session Prefix Builder & Safe Fallback (V4.0 Stage 3: N01, N03, N04, N05, N08, N10, R09, R13, R17, R33, R37, R41).
//
// Constructs a request reusing the live Session's model-visible prefix + committed final
// assistant reply (verified exactly once by source seq) + independent request-level tail
// prediction prompt. Uses ONLY public Session APIs, NEVER writes to the session, NEVER
// enables tool execution, and falls back safely to excerpt mode BEFORE dispatch whenever
// any §05 precondition fails.

import { estimateTokens, buildTailPredictionPrompt } from '../shared/prompt.js'
import { checkPrefixEligibility, PREDICTION_PURPOSE } from './host-feasibility.js'
import { NO_REASONING_EFFORTS } from './budget-ledger.js'

/**
 * Inspect whether a live session can supply a clean, paired, text-only main prefix
 * ending with the verified final assistant message (appearing exactly once).
 *
 * @param {object} input
 * @param {object | undefined} input.session - live Session from `ctx.sessions.get(sessionId)`
 * @param {object} input.anchor - verified turn anchor
 * @param {object} input.verification - verified completion `{ turn, assistantSeq }`
 * @param {object} input.route - resolved prediction route `{ provider, model }`
 * @param {object} input.config - effective plugin config
 * @param {object} input.capabilities - output of `inspectHostCapabilities`
 * @param {boolean} input.sessionLogExcluded - whether `sessionLogDeepSeek` exclusion is active
 * @param {boolean} input.dataAuthorized - explicit prefix authorization flag
 * @param {number} [input.maxPromptChars]
 * @returns {{ok: true, request: { system?: string, messages: object[], tools?: object[], sessionId?: string, purpose: string, estimatedInputTokens: number, finalAnswerCount: number }} | {ok: false, reason: string}}
 */
function estimateMessageContentTokens(content) {
  if (typeof content === 'string') return estimateTokens(content) + 4
  if (!Array.isArray(content)) return 8
  let total = 4
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text === 'string') total += estimateTokens(block.text)
    else if (typeof block.content === 'string') total += estimateTokens(block.content)
    else {
      try { total += estimateTokens(JSON.stringify(block)) } catch { total += 32 }
    }
  }
  return total
}

function normalizeReasoningEffort(effort) {
  if (typeof effort !== 'string') return ''
  const norm = effort.trim().toLowerCase()
  if (norm === '' || norm === 'default' || norm === 'auto') return ''
  if (NO_REASONING_EFFORTS.has(norm) || norm === 'disabled') return 'off'
  return norm
}

const TOOLS_TOKEN_CACHE = new WeakMap()
const CONTENT_TOKEN_CACHE = new WeakMap()

function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0
  // Only cache deeply immutable tool lists to prevent stale counts after in-place schema mutation.
  if (Object.isFrozen(tools)) {
    const cached = TOOLS_TOKEN_CACHE.get(tools)
    if (cached !== undefined) return cached
    let tokens
    try { tokens = estimateTokens(JSON.stringify(tools)) } catch { tokens = 200 }
    TOOLS_TOKEN_CACHE.set(tools, tokens)
    return tokens
  }
  try { return estimateTokens(JSON.stringify(tools)) } catch { return 200 }
}

function estimateCachedMessageContentTokens(content) {
  if (Array.isArray(content)) {
    const cached = CONTENT_TOKEN_CACHE.get(content)
    if (cached !== undefined && cached.length === content.length) {
      let match = true
      for (let i = 0; i < content.length; i += 1) {
        const b = content[i]
        const prev = cached.items[i]
        if (b !== prev.ref || (b && typeof b === 'object' && (b.text !== prev.text || b.content !== prev.content))) {
          match = false
          break
        }
      }
      if (match) return cached.tokens
    }
    const tokens = estimateMessageContentTokens(content)
    const allSimple = content.every((b) => b === null || typeof b !== 'object' || (typeof b.text === 'string' && typeof b.content !== 'object') || (typeof b.content === 'string' && typeof b.text !== 'object'))
    if (allSimple) {
      CONTENT_TOKEN_CACHE.set(content, {
        length: content.length,
        tokens,
        items: content.map((b) => ({ ref: b, text: b?.text, content: b?.content })),
      })
    }
    return tokens
  }
  return estimateMessageContentTokens(content)
}

function findLastAssistant(derived) {
  for (let i = derived.length - 1; i >= 0; i -= 1) {
    if (derived[i]?.role === 'assistant') return derived[i]
  }
  return undefined
}

export function buildMainPrefixRequest(input) {
  const {
    session,
    anchor,
    verification,
    route,
    config,
    capabilities,
    sessionLogExcluded = false,
    dataAuthorized = false,
    maxPromptChars,
    candidates = 1,
    earlier = [],
    trigger = 'auto',
    maxPrefixTokens,
    expectedFinalText = '',
    conversationLanguage = 'zh',
    activeConstraints = '',
    stateCue = '',
    intent,
    predReasoningEffort,
  } = input ?? {}

  if (route?.source === 'fallback-session') {
    return { ok: false, reason: 'prefix-ineligible:fallback-route' }
  }

  if (!session || typeof session.deriveMessages !== 'function') {
    return { ok: false, reason: 'prefix-ineligible:no-live-session' }
  }

  let header
  let reqContext
  let derived
  let toolHistory
  try {
    header = typeof session.requestHeader === 'function' ? session.requestHeader() : null
    reqContext = typeof session.requestContext === 'function' ? session.requestContext() : null
    toolHistory = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined
    derived = session.deriveMessages()
  } catch {
    return { ok: false, reason: 'prefix-ineligible:session-read-failed' }
  }

  if (!Array.isArray(derived) || derived.length === 0) {
    return { ok: false, reason: 'prefix-ineligible:empty-derived-messages' }
  }

  // Extract parent route from requestContext or final assistant message source
  const lastAssistant = findLastAssistant(derived)
  const parentRoute = reqContext?.provider && reqContext?.model
    ? { provider: reqContext.provider, model: reqContext.model, endpoint: reqContext.endpoint }
    : lastAssistant?.source?.provider && lastAssistant?.source?.model
      ? { provider: lastAssistant.source.provider, model: lastAssistant.source.model }
      : null

  // Require the trailing derived message itself to be the committed final assistant answer (never accept
  // stale history where a newer user message already follows the expectedSeq assistant message!).
  const trailing = derived.at(-1)
  const trailingText = typeof trailing?.content === 'string'
    ? trailing.content.trim()
    : Array.isArray(trailing?.content)
      ? trailing.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
      : ''
  const expectedSeq = verification?.assistantSeq
  const hasSeqTags = derived.some((m) => m?.role === 'assistant' && (typeof m.seq === 'number' || typeof m.sourceEventSeq === 'number'))
  let finalAnswerCount = 0
  if (typeof expectedSeq === 'number' && expectedSeq > 0) {
    for (const msg of derived) {
      if (msg?.role === 'assistant' && (msg.seq === expectedSeq || msg.sourceEventSeq === expectedSeq)) {
        finalAnswerCount += 1
      }
    }
    if (finalAnswerCount > 0) {
      // Matched message MUST be the trailing message with non-empty text.
      const trailingMatchesSeq = trailing?.role === 'assistant' && (trailing.seq === expectedSeq || trailing.sourceEventSeq === expectedSeq)
      if (!trailingMatchesSeq || trailingText === '') {
        return { ok: false, reason: 'prefix-ineligible:stale-derived-tail' }
      }
    } else if (!hasSeqTags && trailing?.role === 'assistant' && trailingText !== '') {
      // Plain {role, content} derived history without seq tags: verify trailing text matches verified answer if provided.
      if (typeof expectedFinalText === 'string' && expectedFinalText.trim() !== '' && trailingText !== expectedFinalText.trim()) {
        return { ok: false, reason: 'prefix-ineligible:stale-derived-tail' }
      }
      finalAnswerCount = 1
    }
  } else if (trailing?.role === 'assistant' && trailingText !== '') {
    if (typeof expectedFinalText === 'string' && expectedFinalText.trim() !== '' && trailingText !== expectedFinalText.trim()) {
      return { ok: false, reason: 'prefix-ineligible:stale-derived-tail' }
    }
    finalAnswerCount = 1
  }
  if (finalAnswerCount !== 1) {
    return { ok: false, reason: finalAnswerCount === 0 ? 'prefix-ineligible:missing-final-answer' : 'prefix-ineligible:duplicate-final-answer' }
  }

  const eligibility = checkPrefixEligibility({
    capabilities,
    sessionLogExcluded,
    route,
    parentRoute,
    messages: derived,
    config,
    dataAuthorized,
    redactionNeeded: config?.redactSecrets !== false,
    coldReadOnly: false,
  })
  if (!eligibility.eligible) {
    return { ok: false, reason: `prefix-ineligible:${eligibility.reason}` }
  }

  // Prevent silent KV-cache bust when parent session ran with a different reasoning effort/budget
  // (including when parent explicitly ran non-off effort like 'high' while predEffort is unset/default).
  const parentEffortRaw = reqContext?.reasoningEffort ?? header?.reasoningEffort
  const predEffortRaw = predReasoningEffort ?? route?.reasoningEffort ?? config?.reasoningEffort
  const parentEffort = normalizeReasoningEffort(parentEffortRaw)
  const predEffort = normalizeReasoningEffort(predEffortRaw)
  if (parentEffort !== '' && (predEffort !== '' ? parentEffort !== predEffort : parentEffort !== 'off')) {
    return { ok: false, reason: 'prefix-ineligible:reasoning-mode-mismatch' }
  }

  const tailText = buildTailPredictionPrompt({ maxChars: maxPromptChars, candidates, trigger, earlier, conversationLanguage, activeConstraints, stateCue, intent })
  const tailMessage = { role: 'user', content: [{ type: 'text', text: tailText }] }
  const messages = [...derived, tailMessage]
  let system
  let systemTokens = 0
  if (header?.system === undefined || header?.system === null || (Array.isArray(header.system) && header.system.length === 0)) {
    system = undefined
  } else if (typeof header.system === 'string') {
    system = header.system
    systemTokens = estimateTokens(system)
  } else if (
    Array.isArray(header.system) &&
    header.system.every((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
  ) {
    system = header.system
    systemTokens = estimateMessageContentTokens(system)
  } else {
    return { ok: false, reason: 'prefix-ineligible:unsupported-system-format' }
  }
  const tools = Array.isArray(toolHistory?.tools) && toolHistory.tools.length > 0
    ? toolHistory.tools
    : Array.isArray(header?.tools) && header.tools.length > 0 ? header.tools : undefined

  // Cold-cache input estimate: system + tools + derived message text + tail prompt (no JSON wrapper bloat).
  let estimatedInputTokens = 24 + systemTokens + estimateTokens(tailText)
  if (Array.isArray(tools) && tools.length > 0) {
    estimatedInputTokens += estimateToolsTokens(tools)
  }
  for (const msg of derived) {
    estimatedInputTokens += estimateCachedMessageContentTokens(msg.content)
  }

  if (maxPrefixTokens !== undefined && (!Number.isFinite(maxPrefixTokens) || maxPrefixTokens <= 0)) {
    return { ok: false, reason: 'prefix-ineligible:cold-cache-over-budget', estimatedInputTokens }
  }
  const budgetCap = Number.isFinite(maxPrefixTokens) && maxPrefixTokens > 0
    ? maxPrefixTokens
    : Number(config?.targetInputTokens) > 0 ? Number(config.targetInputTokens) : 0
  if (budgetCap > 0 && estimatedInputTokens > budgetCap) {
    return { ok: false, reason: 'prefix-ineligible:cold-cache-over-budget', estimatedInputTokens }
  }

  return {
    ok: true,
    request: {
      system,
      messages,
      ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
      // Only pass sessionId when sessionLogDeepSeek exclusion is verified (zero main-thread writes!).
      ...(sessionLogExcluded === true && typeof anchor?.sessionId === 'string' ? { sessionId: anchor.sessionId } : {}),
      purpose: PREDICTION_PURPOSE,
      allowFallback: false,
      estimatedInputTokens,
      finalAnswerCount,
    },
  }
}
