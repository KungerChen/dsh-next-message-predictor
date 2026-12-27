// Host capability inspection, main-prefix eligibility, and in-memory structural verification
// (V4.0 §02, §05, N01, N03, N08, N10, R09, R13, R17, R33, R35, R37, R41).
//
// Uses ONLY public DSH Host APIs — never imports or copies DSH internal modules.
// Structural prefix comparisons run strictly in memory and never log or persist text.

export const PREDICTION_PURPOSE = 'next-message-predictor'

function tryGet(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * Inspect public DSH host capabilities for V4.0 features (main-prefix reuse,
 * structured tool results, token meter cross-check, session-log exclusion).
 */
export function inspectHostCapabilities(ctx, sessionId) {
  const sessions = tryGet(ctx, 'sessions')
  const sessionQuery = tryGet(ctx, 'sessionQuery')
  const llm = tryGet(ctx, 'llm')
  const tokenMeter = tryGet(ctx, 'tokenMeter')
  const sessionLogDeepSeek = tryGet(ctx, 'sessionLogDeepSeek')
  const liveSession = typeof sessionId === 'string' && sessionId !== '' && typeof sessions?.get === 'function'
    ? (() => { try { return sessions.get(sessionId) } catch { return undefined } })()
    : undefined

  const hasLiveSession = liveSession != null
  const hasRequestHeader = typeof liveSession?.requestHeader === 'function'
  const hasRequestContext = typeof liveSession?.requestContext === 'function'
  const hasToolHistory = typeof liveSession?.toolHistory === 'function'
  const hasDeriveMessages = typeof liveSession?.deriveMessages === 'function'
  const hasReadSurface = typeof sessionQuery?.readSurface === 'function'
  const hasReadSession = typeof sessionQuery?.readSession === 'function'
  const hasPrepareCall = typeof llm?.prepareCall === 'function'
  const hasTokenMeter = typeof tokenMeter?.measure === 'function'
  const hasSessionLogService = sessionLogDeepSeek != null
  const hasSessionLogExclusion = typeof sessionLogDeepSeek?.registerExclusion === 'function'
  const canSubscribeToolsResult = typeof ctx?.on === 'function'

  const mainPrefixBlockers = []
  if (!hasPrepareCall) mainPrefixBlockers.push('no-llm-prepare-call')
  if (typeof sessions?.get !== 'function') mainPrefixBlockers.push('no-sessions-service')
  if (hasSessionLogService && !hasSessionLogExclusion) mainPrefixBlockers.push('session-log-exclusion-unavailable')
  if (typeof sessionId === 'string' && sessionId !== '') {
    if (!hasLiveSession) mainPrefixBlockers.push('no-live-session')
    else {
      if (!hasRequestHeader) mainPrefixBlockers.push('no-request-header')
      if (!hasRequestContext) mainPrefixBlockers.push('no-request-context')
      if (!hasDeriveMessages) mainPrefixBlockers.push('no-derive-messages')
    }
  }

  return {
    liveSession: hasLiveSession,
    requestHeader: hasRequestHeader,
    requestContext: hasRequestContext,
    toolHistory: hasToolHistory,
    deriveMessages: hasDeriveMessages,
    readSurface: hasReadSurface,
    readSession: hasReadSession,
    prepareCall: hasPrepareCall,
    tokenMeter: hasTokenMeter,
    sessionLogService: hasSessionLogService,
    sessionLogExclusion: hasSessionLogExclusion,
    toolsResultHook: canSubscribeToolsResult,
    mainPrefixSupported: mainPrefixBlockers.length === 0,
    mainPrefixBlockers,
  }
}

/**
 * Validate tool-call / tool-result pairing on a message array (R37).
 * Every assistant message containing `tool-call` blocks must be immediately followed by
 * matching `tool` / `tool-result` message(s), and no orphan tool result may exist without
 * a preceding call.
 */
export function validateToolPairs(messages) {
  if (!Array.isArray(messages)) return { ok: false, reason: 'messages-not-array' }
  /** @type {Set<string>} */
  const pendingCalls = new Set()
  /** @type {Set<string>} */
  const seenCalls = new Set()
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg === null || typeof msg !== 'object') return { ok: false, reason: 'invalid-message' }
    const role = msg.role
    const blocks = Array.isArray(msg.content) ? msg.content : []
    const toolResultBlocks = blocks.filter((b) => b?.type === 'tool-result')
    if (role === 'tool' || role === 'tool-result' || toolResultBlocks.length > 0) {
      const ids = []
      if (toolResultBlocks.length > 0) {
        for (const tr of toolResultBlocks) {
          const tid = typeof tr.toolCallId === 'string' && tr.toolCallId !== ''
            ? tr.toolCallId
            : typeof tr.callId === 'string' && tr.callId !== ''
              ? tr.callId
              : typeof tr.tool_call_id === 'string' && tr.tool_call_id !== ''
                ? tr.tool_call_id
                : typeof tr.tool_use_id === 'string' && tr.tool_use_id !== ''
                  ? tr.tool_use_id
                  : ''
          if (tid === '') return { ok: false, reason: 'orphan-tool-result', index: i }
          ids.push(tid)
        }
      } else {
        const fallbackId = typeof msg.toolCallId === 'string' && msg.toolCallId !== ''
          ? msg.toolCallId
          : typeof msg.callId === 'string' && msg.callId !== ''
            ? msg.callId
            : typeof msg.tool_call_id === 'string' && msg.tool_call_id !== ''
              ? msg.tool_call_id
              : ''
        if (fallbackId !== '') ids.push(fallbackId)
      }
      if (ids.length === 0) return { ok: false, reason: 'orphan-tool-result', index: i }
      for (const id of ids) {
        if (!pendingCalls.has(id)) return { ok: false, reason: 'orphan-tool-result', index: i }
        pendingCalls.delete(id)
      }
      continue
    }
    if (pendingCalls.size > 0) {
      return { ok: false, reason: 'unmatched-tool-call', index: i }
    }
    if (role === 'assistant') {
      for (const block of blocks) {
        if (block?.type === 'tool-call') {
          const id = typeof block.id === 'string' && block.id !== ''
            ? block.id
            : typeof block.callId === 'string' && block.callId !== ''
              ? block.callId
              : typeof block.toolCallId === 'string' && block.toolCallId !== ''
                ? block.toolCallId
                : typeof block.tool_call_id === 'string' ? block.tool_call_id : ''
          if (id === '' || seenCalls.has(id)) return { ok: false, reason: 'invalid-tool-call-id', index: i }
          seenCalls.add(id)
          pendingCalls.add(id)
        }
      }
    }
  }
  if (pendingCalls.size > 0) return { ok: false, reason: 'unmatched-tool-call', index: messages.length }
  return { ok: true, toolCalls: seenCalls.size }
}

/**
 * Check whether a message array contains unsupported blocks for Stage 1–3 main-prefix reuse
 * (§05 condition 4: rejects images, attachments, file references, opaque replay/reasoning blocks).
 */
function inspectBlockArraySafety(blocks, depth = 0) {
  if (depth > 4) return { ok: false, reason: 'nested-block-too-deep' }
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') return { ok: false, reason: 'invalid-block' }
    if (block.type === 'image' || block.type === 'file' || block.type === 'attachment') {
      return { ok: false, reason: `unsupported-block:${block.type}` }
    }
    if (block.type === 'reasoning' || block.type === 'thinking') {
      return { ok: false, reason: 'hidden-reasoning-block' }
    }
    if (block.type !== 'text' && block.type !== 'tool-call' && block.type !== 'tool-result') {
      return { ok: false, reason: `unsupported-block:${String(block.type)}` }
    }
    // Recursively inspect nested content inside tool-result blocks so screenshots/files/PDFs cannot leak into text-only prefix.
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const nested = inspectBlockArraySafety(block.content, depth + 1)
      if (!nested.ok) return nested
    }
  }
  return { ok: true }
}

export function inspectPrefixContentSafety(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, reason: 'empty-history' }
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg === null || typeof msg !== 'object') return { ok: false, reason: 'invalid-message' }
    if (msg.replay !== undefined && msg.replay !== null) return { ok: false, reason: 'opaque-replay-metadata' }
    if (msg.reasoning !== undefined && msg.reasoning !== null && msg.reasoning !== '' ||
      msg.reasoningContent !== undefined && msg.reasoningContent !== null && msg.reasoningContent !== '' ||
      msg.thinking !== undefined && msg.thinking !== null && msg.thinking !== '') {
      return { ok: false, reason: 'unsupported-block:reasoning' }
    }
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content)) {
      return { ok: false, reason: 'invalid-content' }
    }
    if (Array.isArray(msg.content)) {
      const safe = inspectBlockArraySafety(msg.content, 0)
      if (!safe.ok) return safe
    }
  }
  const pairCheck = validateToolPairs(messages)
  if (!pairCheck.ok) return { ok: false, reason: pairCheck.reason }
  return { ok: true, toolCalls: pairCheck.toolCalls }
}

/**
 * Evaluate all §05 preconditions for using the main-session prefix path.
 * Never mutates the session or falls back silently across providers.
 */
export function checkPrefixEligibility(input) {
  const {
    capabilities,
    sessionLogExcluded,
    route,
    parentRoute,
    messages,
    config,
    dataAuthorized,
    redactionNeeded,
    coldReadOnly,
  } = input ?? {}

  if (dataAuthorized !== true) return { eligible: false, reason: 'prefix-not-authorized' }
  if (coldReadOnly === true) return { eligible: false, reason: 'cold-read-unsupported' }
  if (capabilities?.mainPrefixSupported !== true) {
    return { eligible: false, reason: capabilities?.mainPrefixBlockers?.[0] ?? 'host-capability-missing' }
  }
  if (capabilities?.sessionLogService === true && sessionLogExcluded !== true) {
    return { eligible: false, reason: 'session-log-not-excluded' }
  }
  if (config?.includeTurnFacts === false && Array.isArray(messages) && messages.some((m) => m?.role === 'tool' || m?.role === 'tool-result' || (Array.isArray(m?.content) && m.content.some((b) => b?.type === 'tool-call' || b?.type === 'tool-result')))) {
    return { eligible: false, reason: 'turn-facts-disabled' }
  }
  if (redactionNeeded === true) return { eligible: false, reason: 'redaction-required' }
  const endpointMismatch =
    typeof parentRoute?.endpoint === 'string' && parentRoute.endpoint !== '' &&
    typeof route?.endpoint === 'string' && route.endpoint !== '' &&
    route.endpoint !== parentRoute.endpoint
  if (
    !route || !parentRoute ||
    route.provider !== parentRoute.provider ||
    route.model !== parentRoute.model ||
    endpointMismatch
  ) {
    return { eligible: false, reason: 'route-mismatch' }
  }
  const safety = inspectPrefixContentSafety(messages)
  if (!safety.ok) return { eligible: false, reason: safety.reason }
  return { eligible: true, toolCalls: safety.toolCalls }
}

/**
 * Memory-only structural comparison between a serialized main request and a serialized
 * prediction request (§05 "如何证明前缀一致", R17, R37).
 * Returns ONLY non-text structural facts (never logs or returns message text).
 */
export function compareSerializedPrefix(mainBody, predBody, options) {
  if (!mainBody || !predBody || typeof mainBody !== 'object' || typeof predBody !== 'object') {
    return { identical: false, firstDiffCategory: 'missing-body', mainMessages: 0, predMessages: 0, finalAnswerCount: 0 }
  }
  if (mainBody.model !== predBody.model) {
    return { identical: false, firstDiffCategory: 'model', mainMessages: mainBody.messages?.length ?? 0, predMessages: predBody.messages?.length ?? 0, finalAnswerCount: 0 }
  }
  if (JSON.stringify(mainBody.system ?? null) !== JSON.stringify(predBody.system ?? null)) {
    return { identical: false, firstDiffCategory: 'system', mainMessages: mainBody.messages?.length ?? 0, predMessages: predBody.messages?.length ?? 0, finalAnswerCount: 0 }
  }
  if (JSON.stringify(mainBody.tools ?? null) !== JSON.stringify(predBody.tools ?? null)) {
    return { identical: false, firstDiffCategory: 'tools', mainMessages: mainBody.messages?.length ?? 0, predMessages: predBody.messages?.length ?? 0, finalAnswerCount: 0 }
  }
  const mainMsgs = Array.isArray(mainBody.messages) ? mainBody.messages : []
  const predMsgs = Array.isArray(predBody.messages) ? predBody.messages : []
  if (predMsgs.length < mainMsgs.length) {
    return { identical: false, firstDiffCategory: 'messages-shorter', mainMessages: mainMsgs.length, predMessages: predMsgs.length, finalAnswerCount: 0 }
  }
  for (let i = 0; i < mainMsgs.length; i += 1) {
    if (JSON.stringify(mainMsgs[i]) !== JSON.stringify(predMsgs[i])) {
      return {
        identical: false,
        firstDiffCategory: 'messages-prefix',
        firstDiffIndex: i,
        mainMessages: mainMsgs.length,
        predMessages: predMsgs.length,
        finalAnswerCount: 0,
      }
    }
  }
  // Count how many times the committed final assistant answer appears in the serialized messages.
  const finalIdentity = options?.finalAnswerIdentity
  let finalAnswerCount = 0
  if (typeof finalIdentity === 'string' && finalIdentity !== '') {
    for (const msg of predMsgs) {
      if (msg?.role !== 'assistant') continue
      if (msg?.sourceEventSeq !== undefined && String(msg.sourceEventSeq) === finalIdentity) {
        finalAnswerCount += 1
      } else if (options?.matchByFingerprint === true && typeof options.fingerprintOf === 'function' && options.fingerprintOf(msg) === finalIdentity) {
        finalAnswerCount += 1
      }
    }
  } else {
    // Count trailing assistant text messages appended between mainMsgs and the tail prediction user message.
    for (let i = mainMsgs.length; i < predMsgs.length - 1; i += 1) {
      if (predMsgs[i]?.role === 'assistant') finalAnswerCount += 1
    }
  }
  return {
    identical: true,
    firstDiffCategory: null,
    mainMessages: mainMsgs.length,
    predMessages: predMsgs.length,
    finalAnswerCount,
  }
}
