// Shared wire protocol for dsh-next-message-predictor.
//
// The browser sends only identities and limits: it never supplies the model,
// a system prompt, or transcript content. The Host builds the authoritative
// request from its own session state (P2). P1 answers from a fixed suggestion.
// This file is concatenated into the browser bundle: plain declarations only.

export const OPERATION_PREDICT = 'predict'
export const OPERATION_RELEASE = 'release'
export const OPERATION_DISMISS = 'dismiss'
export const OPERATION_ACCEPTED = 'accepted'
export const OPERATION_SEND_CLAIM = 'send.claim'
export const OPERATION_UPDATE_APPLY = 'update.apply'
export const OPERATION_LEDGER_RECOVER = 'ledger.recover'
export const SEND_CLAIM_TIMEOUT_MS = 2500
export const OPERATION_STATUS = 'status'
/* @nmp-host-only-start */
export const OPERATION_CONFIG_GET = 'config.get'
/* @nmp-host-only-end */
export const OPERATION_CONFIG_SET = 'config.set'
/** O01：客户端回报建议真正展示/被覆盖/过期/视图关闭。 */
export const OPERATION_OUTCOME = 'outcome'
/** O01：近 7 天结果汇总（不含正文）。 */
export const OPERATION_RESULTS = 'results.summary'
export const OPERATION_SESSION_STATE = 'session.state'
export const OPERATION_SESSION_PAUSE = 'session.pause'
export const OPERATION_ROUTE_TEST = 'route.test'

/* @nmp-host-only-start */
export const TRIGGER_AUTO = 'auto'
export const TRIGGER_MANUAL = 'manual'
/* @nmp-host-only-end */

export const RESULT_OFFER = 'offer'
export const RESULT_ABSTAIN = 'abstain'
export const RESULT_STALE = 'stale'
export const RESULT_UNAVAILABLE = 'unavailable'

/**
 * Where one entry of the candidate ring comes from: the prediction model, a
 * short message the user repeated in this session, or one of the user's
 * pinned phrases. The last two are produced on this machine without a model call.
 */
export const SOURCE_MODEL = 'model'
export const SOURCE_CONTEXT = 'context'
export const SOURCE_HABIT = 'habit'
export const SOURCE_PINNED = 'pinned'
export const LOCAL_SOURCES = Object.freeze([SOURCE_CONTEXT, SOURCE_HABIT, SOURCE_PINNED])
/* @nmp-host-only-start */
export const SUGGESTION_SOURCES = Object.freeze([SOURCE_MODEL, SOURCE_CONTEXT, SOURCE_HABIT, SOURCE_PINNED])
/** Whitelisted steering intents for Candidate Deck 2.0 (tail-only prompt suffix, 100% KV-cache safe). */
export const PREDICT_INTENTS = Object.freeze(['continue', 'verify', 'explain', 'shorter'])
export function normalizePredictIntent(value) {
  return typeof value === 'string' && PREDICT_INTENTS.includes(value) ? value : ''
}
/* @nmp-host-only-end */
/** Longest candidate ring the page accepts (model candidates + local phrases). */
export const MAX_RING_ENTRIES = 20

const MAX_ID_LENGTH = 200
const MAX_ANCHOR_STRING = 200

/** Whether a value is a non-array plain object. */
export function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && !/[\u0000-\u001f\u007f]/u.test(value)
}

const PROTO_KEY_DENY = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf'])

export function isSessionId(value) {
  // Handed to the Host's session store: forbid path separators, traversal, and prototype-pollution keys.
  return isId(value) && !PROTO_KEY_DENY.has(value) && !/[\s\/\\\u0000-\u001f\u007f]/u.test(value) && !value.includes('..')
}

export function isSessionRevision(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function validSessionVersion(value) {
  return isPlainRecord(value) && isId(value.hostId) &&
    isSessionRevision(value.pauseRevision) && isSessionRevision(value.turnRevision)
}

export function sameSessionVersion(first, second) {
  return first != null && second != null && first.hostId === second.hostId &&
    first.pauseRevision === second.pauseRevision && first.turnRevision === second.turnRevision
}

/** Use the completed event; the zero-sequence offline path uses turnId. */
export function sessionTurnIdentity(anchor) {
  if (anchor == null) return ''
  return JSON.stringify([anchor.branchEpoch, anchor.completedEventSeq || anchor.turnId])
}

/**
 * Validate one TurnAnchor.
 * `completedEventSeq`/`contextRevision` are advanced identities that P2 fills;
 * P1 keeps them optional-safe so older views and P1 client builds interoperate.
 */
export function validateTurnAnchor(anchor) {
  if (!isPlainRecord(anchor)) return 'anchor must be a plain object'
  if (PROTO_KEY_DENY.has(anchor.branchEpoch) || PROTO_KEY_DENY.has(anchor.turnId)) return 'invalid anchor identity'
  if (!isId(anchor.sessionId)) return 'anchor.sessionId is required'
  if (!isSessionId(anchor.sessionId)) return 'anchor.sessionId is not a valid id'
  if (typeof anchor.branchEpoch !== 'string' || anchor.branchEpoch.length > MAX_ANCHOR_STRING || /[\u0000-\u001f\u007f]/u.test(anchor.branchEpoch)) {
    return 'anchor.branchEpoch must be a string'
  }
  if (!isId(anchor.turnId)) return 'anchor.turnId is required'
  if (!Number.isSafeInteger(anchor.completedEventSeq) || anchor.completedEventSeq < 0) {
    return 'anchor.completedEventSeq must be a non-negative integer'
  }
  if (typeof anchor.contextRevision !== 'string' || anchor.contextRevision.length > MAX_ANCHOR_STRING || /[\u0000-\u001f\u007f]/u.test(anchor.contextRevision)) {
    return 'anchor.contextRevision must be a string'
  }
  return ''
}

/* @nmp-host-only-start */
/**
 * Validate a browser request envelope.
 * @returns {{ok: true, request: object} | {ok: false, error: string}}
 */
export function validatePredictRequest(raw) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'request must be a plain object' }
  if (raw.schemaVersion !== 1) return { ok: false, error: 'schemaVersion must be 1' }
  if (raw.operation !== OPERATION_PREDICT) return { ok: false, error: 'operation must be "predict"' }
  if (!isId(raw.requestId)) return { ok: false, error: 'requestId is required' }
  if (!isId(raw.viewId)) return { ok: false, error: 'viewId is required' }
  const anchorError = validateTurnAnchor(raw.anchor)
  if (anchorError !== '') return { ok: false, error: anchorError }
  if (raw.expectedConfigRevision !== undefined) {
    if (!isSessionRevision(raw.expectedConfigRevision)) {
      return { ok: false, error: 'expectedConfigRevision must be a non-negative integer' }
    }
  }
  if (raw.sessionVersion !== undefined && !validSessionVersion(raw.sessionVersion)) {
    return { ok: false, error: 'sessionVersion is invalid' }
  }
  if (raw.trigger !== TRIGGER_AUTO && raw.trigger !== TRIGGER_MANUAL) {
    return { ok: false, error: 'trigger must be "auto" or "manual"' }
  }
  // 手动触发的第几次（0 = 第一次，之后是“换一条”）。自动触发恒为 0。
  if (raw.attempt !== undefined && (!Number.isInteger(raw.attempt) || raw.attempt < 0 || raw.attempt > 9)) {
    return { ok: false, error: 'attempt must be an integer between 0 and 9' }
  }
  if (raw.cacheOnly !== undefined && typeof raw.cacheOnly !== 'boolean') {
    return { ok: false, error: 'cacheOnly must be a boolean' }
  }
  return {
    ok: true,
    request: {
      schemaVersion: 1,
      operation: OPERATION_PREDICT,
      requestId: raw.requestId,
      viewId: raw.viewId,
      anchor: {
        sessionId: raw.anchor.sessionId,
        branchEpoch: raw.anchor.branchEpoch,
        turnId: raw.anchor.turnId,
        completedEventSeq: raw.anchor.completedEventSeq,
        contextRevision: raw.anchor.contextRevision,
      },
      expectedConfigRevision: raw.expectedConfigRevision,
      ...(raw.sessionVersion === undefined ? {} : {
        sessionVersion: {
          hostId: raw.sessionVersion.hostId,
          pauseRevision: raw.sessionVersion.pauseRevision,
          turnRevision: raw.sessionVersion.turnRevision,
        },
      }),
      trigger: raw.trigger,
      attempt: raw.trigger === TRIGGER_MANUAL && Number.isInteger(raw.attempt) ? raw.attempt : 0,
      ...(raw.trigger === TRIGGER_MANUAL && normalizePredictIntent(raw.intent) !== '' ? { intent: normalizePredictIntent(raw.intent) } : {}),
      ...(raw.cacheOnly === true ? { cacheOnly: true } : {}),
    },
  }
}

/** Build an offer result. */
export function makeOffer(text, suggestionId, expiresAt) {
  return { kind: RESULT_OFFER, suggestionId, text, expiresAt }
}

/** Build a non-offer result. */
export function makeResult(kind, reason, extra) {
  return { kind, reason, ...(extra === undefined ? {} : extra) }
}
/* @nmp-host-only-end */

/** Validate the response envelope before the browser is allowed to paint it. */
export function validateResponseForClient(raw, expected) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'response must be a plain object' }
  if (raw.requestId !== expected.requestId) return { ok: false, error: 'requestId mismatch' }
  if (!isPlainRecord(raw.result)) return { ok: false, error: 'result missing' }
  const anchorError = validateTurnAnchor(raw.anchor)
  if (anchorError !== '') return { ok: false, error: anchorError }
  if (raw.anchor.sessionId !== expected.anchor.sessionId) return { ok: false, error: 'session mismatch' }
  if (raw.anchor.turnId !== expected.anchor.turnId) return { ok: false, error: 'turn mismatch' }
  if (raw.anchor.branchEpoch !== expected.anchor.branchEpoch) return { ok: false, error: 'branch mismatch' }
  if (raw.anchor.completedEventSeq !== expected.anchor.completedEventSeq) return { ok: false, error: 'completion mismatch' }
  if (raw.anchor.contextRevision !== expected.anchor.contextRevision) return { ok: false, error: 'context mismatch' }
  if (!isSessionRevision(raw.configRevision)) return { ok: false, error: 'configRevision missing' }
  if (raw.sessionVersion !== undefined && !validSessionVersion(raw.sessionVersion)) {
    return { ok: false, error: 'sessionVersion invalid' }
  }
  const result = raw.result
  switch (result.kind) {
    case RESULT_OFFER:
      if (typeof result.suggestionId !== 'string' || result.suggestionId === '') {
        return { ok: false, error: 'suggestionId missing' }
      }
      if (typeof result.text !== 'string' || result.text === '') return { ok: false, error: 'text missing' }
      if (typeof result.expiresAt !== 'number' || !Number.isFinite(result.expiresAt)) {
        return { ok: false, error: 'expiresAt missing' }
      }
      // 可选：同一次预测给出的其他候选，用户可以在本地切换。
      if (result.alternatives !== undefined) {
        if (!Array.isArray(result.alternatives) || result.alternatives.length > 9 || result.alternatives.some((entry) => typeof entry !== 'string' || entry === '')) {
          return { ok: false, error: 'alternatives invalid' }
        }
      }
      // 可选：本机的短语（常说的话、固定短语），排在模型候选之后。
      if (result.local !== undefined) {
        if (
          !Array.isArray(result.local) || result.local.length > MAX_RING_ENTRIES - 1 ||
          result.local.some((entry) => !isPlainRecord(entry) || typeof entry.text !== 'string' || entry.text === '' || !LOCAL_SOURCES.includes(entry.source))
        ) {
          return { ok: false, error: 'local invalid' }
        }
      }
      // 手动预测时模型没有给出建议：整条环都是本机短语，`text` 是其中第一条。
      if (result.fallback !== undefined) {
        if (result.fallback !== true || !Array.isArray(result.local) || result.local.length === 0 || result.local[0].text !== result.text || result.alternatives !== undefined) {
          return { ok: false, error: 'fallback invalid' }
        }
      }
      return { ok: true, result }
    case RESULT_ABSTAIN:
    case RESULT_STALE:
      if (typeof result.reason !== 'string') return { ok: false, error: 'reason missing' }
      return { ok: true, result }
    case RESULT_UNAVAILABLE:
      if (typeof result.reason !== 'string') return { ok: false, error: 'reason missing' }
      if (result.retryAfterMs !== undefined && (typeof result.retryAfterMs !== 'number' || !Number.isFinite(result.retryAfterMs) || result.retryAfterMs < 0)) {
        return { ok: false, error: 'retryAfterMs invalid' }
      }
      return { ok: true, result }
    default:
      return { ok: false, error: 'unknown result kind' }
  }
}

/**
 * The candidate ring of an offer, in the order "another one" walks it: the
 * model's candidates (`text`, then `alternatives`), then the local phrases.
 * A fallback offer (no model suggestion) is its local phrases alone. A text
 * that appears twice keeps its first place. Used by the page to build what it
 * shows and by the Host to tell which source an accepted index came from.
 * @returns {{text: string, source: string}[]}
 */
export function offerRing(result) {
  if (!isPlainRecord(result)) return []
  const entries = []
  if (result.fallback !== true) {
    if (typeof result.text === 'string') entries.push({ text: result.text, source: SOURCE_MODEL })
    for (const text of Array.isArray(result.alternatives) ? result.alternatives : []) entries.push({ text, source: SOURCE_MODEL })
  }
  for (const entry of Array.isArray(result.local) ? result.local : []) {
    if (isPlainRecord(entry) && LOCAL_SOURCES.includes(entry.source)) entries.push({ text: entry.text, source: entry.source })
  }
  const seen = new Set()
  const ring = []
  for (const entry of entries) {
    if (typeof entry.text !== 'string' || entry.text === '' || seen.has(entry.text)) continue
    seen.add(entry.text)
    ring.push(entry)
    if (ring.length >= MAX_RING_ENTRIES) break
  }
  return ring
}

/* @nmp-host-only-start */
/**
 * The optional part of an `accepted` report: which ring entry was taken.
 * Returns null when absent or malformed (an older page sends neither field).
 * @returns {{index: number, source: string} | null}
 */
export function acceptedChoice(body) {
  if (!isPlainRecord(body)) return null
  const index = body.index
  const source = body.source
  if (!Number.isInteger(index) || index < 0 || index >= MAX_RING_ENTRIES) return null
  if (source !== undefined && !SUGGESTION_SOURCES.includes(source)) return null
  return { index, source: source ?? '' }
}

/** True when the last assistant sequence number can identify a finished turn. */
export function isTurnId(turnId) {
  return typeof turnId === 'string' && turnId.length > 0 && turnId.length <= MAX_ANCHOR_STRING && !/[\u0000-\u001f\u007f]/u.test(turnId)
}
/* @nmp-host-only-end */

