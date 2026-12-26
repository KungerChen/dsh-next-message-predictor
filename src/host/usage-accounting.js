// Normalized usage accounting, cache-field separation, and safe reason codes (V4.0 Stage 1: N07, N08, N17, R24, R39, R40, R41).
//
// Distinguishes:
// - additive adapters (e.g. deepseek-messages, pi-ai): totalInput = inputTokens + cacheReadTokens + cacheWriteTokens
// - inclusive adapters (inputTokens already includes cacheReadTokens/cacheWriteTokens): totalInput = inputTokens
// - missing cache fields (null / unknown) vs explicit 0 (measured miss)
// - cumulative vs incremental streaming usage snapshots (never sums cumulative totals twice)
// - fixed non-text reason codes (prevents provider error strings / synthetic markers from persisting)

function nonNegInt(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

/**
 * Normalize one provider usage object into a canonical additive breakdown.
 * @param {object | null | undefined} raw
 * @param {{mode?: 'additive' | 'inclusive'}} [options]
 * @returns {{
 *   available: boolean,
 *   mode: 'additive' | 'inclusive',
 *   nonCachedInputTokens: number | null,
 *   cacheReadTokens: number | null,
 *   cacheWriteTokens: number | null,
 *   totalInputTokens: number | null,
 *   outputTokens: number | null,
 *   reasoningTokens: number | null,
 *   totalTokens: number | null,
 *   cacheReadProvided: boolean,
 *   cacheWriteProvided: boolean,
 *   anyPositive: boolean,
 * }}
 */
export function normalizeAdapterUsage(raw, options) {
  const mode = options?.mode === 'inclusive' ? 'inclusive' : 'additive'
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return {
      available: false,
      mode,
      nonCachedInputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      cacheReadProvided: false,
      cacheWriteProvided: false,
      anyPositive: false,
    }
  }
  const rawInput = nonNegInt(raw.inputTokens)
  const cacheRead = nonNegInt(raw.cacheReadTokens)
  const cacheWrite = nonNegInt(raw.cacheWriteTokens)
  const output = nonNegInt(raw.outputTokens)
  const reasoning = nonNegInt(raw.reasoningTokens)
  const cacheReadProvided = cacheRead !== null
  const cacheWriteProvided = cacheWrite !== null

  let totalInputTokens = null
  let nonCachedInputTokens = null
  if (mode === 'inclusive') {
    if (rawInput !== null) {
      totalInputTokens = rawInput
      const cached = (cacheRead ?? 0) + (cacheWrite ?? 0)
      nonCachedInputTokens = Math.max(0, rawInput - cached)
    } else if (cacheRead !== null || cacheWrite !== null) {
      totalInputTokens = (cacheRead ?? 0) + (cacheWrite ?? 0)
      nonCachedInputTokens = 0
    }
  } else {
    if (rawInput !== null || cacheRead !== null || cacheWrite !== null) {
      nonCachedInputTokens = rawInput ?? 0
      totalInputTokens = nonCachedInputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0)
    }
  }

  const anyPositive = [rawInput, cacheRead, cacheWrite, output, reasoning].some((v) => v !== null && v > 0)
  // Reasoning is reported separately in DSH adapters; if totalTokens is explicitly given we still compute additive total cleanly.
  const totalTokens = totalInputTokens !== null || output !== null || reasoning !== null
    ? (totalInputTokens ?? 0) + (output ?? 0) + (reasoning ?? 0)
    : null

  return {
    available: anyPositive || (rawInput === 0 && output === 0 && (cacheReadProvided || cacheWriteProvided)),
    mode,
    nonCachedInputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalInputTokens,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens,
    cacheReadProvided,
    cacheWriteProvided,
    anyPositive,
  }
}

/**
 * Merge a streaming usage chunk without double-counting cumulative snapshots.
 * In DSH adapters (`dsh-llm-deepseek`, `dsh-llm-pi-ai`), each `usage` chunk carries
 * the latest cumulative value for the fields present (never incremental deltas to sum).
 * @param {object | undefined} previous
 * @param {object | null | undefined} incoming
 * @returns {object | undefined}
 */
export function mergeCumulativeUsage(previous, incoming) {
  if (incoming === null || incoming === undefined || typeof incoming !== 'object') return previous
  const fields = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']
  const next = previous !== undefined && previous !== null && typeof previous === 'object' ? { ...previous } : {}
  let changed = false
  for (const field of fields) {
    const val = nonNegInt(incoming[field])
    if (val === null) continue
    // Cumulative monotonic: take latest non-decreasing value for this field.
    const prev = nonNegInt(next[field])
    if (prev === null || val >= prev) {
      next[field] = val
      changed = true
    }
  }
  return changed ? next : previous
}

/**
 * Known fixed non-text reason prefixes / categories (N17, R41).
 * Any free-text exception or provider detail after `:` is stripped so arbitrary
 * markers or sensitive strings never persist to `events.jsonl` or shared diagnostics.
 */
const ALLOWED_REASON_EXACT = new Set([
  '',
  'model-abstained',
  'repeated-suggestion',
  'context-over-budget',
  'already-dispatched',
  'already-requested',
  'stale-context',
  'stale-view',
  'cancelled',
  'busy',
  'disabled',
  'config-changed',
  'session-paused',
  'session-state-changed',
  'turn-accepted',
  'turn-dismissed',
  'turn-not-completed',
  'unverified-completion',
  'unknown-session',
  'completion-too-old',
  'no-context-reader',
  'context-unavailable',
  'context-read-failed',
  'no-final-assistant-text',
  'empty-context',
  'llm-service-unavailable',
  'ledger-paused',
  'ledger-write-failed',
  'daily-request-limit',
  'daily-token-budget',
  'provider-threw',
  'session-state-capacity',
  'internal-error',
  'abstained',
  'unavailable',
  'timeout',
  'route-unavailable',
  'no-route',
  'tool-call-in-prediction',
  'prefix-ineligible',
  'route-disallowed',
  'unknown',
])

const ALLOWED_REASON_PREFIXES = [
  'output-',
  'semantic-',
  'finish-',
  'no-route:',
  'unsupported-reasoning-effort',
  'prefix-ineligible:',
  'route-disallowed:',
]

const COLLAPSE_PREFIXES = [
  'prepare-failed',
  'fallback-failed',
  'stream-failed',
  'invalid-response',
]

/**
 * Convert any raw reason into a fixed safe non-text category for persistence / shared diagnostics.
 * Preserves structured known subcodes (e.g. `finish-max-tokens`, `semantic-assistant-voice`,
 * `output-too-long`, `no-route:fixed-route-incomplete`) while stripping arbitrary provider messages.
 */
export function sanitizeReasonCode(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (ALLOWED_REASON_EXACT.has(trimmed)) return trimmed
  if (trimmed.includes('unsupported-reasoning-effort')) return 'unsupported-reasoning-effort'
  for (const prefix of COLLAPSE_PREFIXES) {
    if (trimmed === prefix || trimmed.startsWith(`${prefix}:`)) return prefix
  }
  for (const prefix of ALLOWED_REASON_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      if (prefix === 'finish-') {
        // Strip arbitrary failure codes after `:`, keep finish kind (stop|max-tokens|aborted|error|unknown|missing)
        const base = trimmed.split(':')[0]
        return /^finish-[a-z-]+$/u.test(base) ? base : 'finish-error'
      }
      if (prefix === 'unsupported-reasoning-effort') return 'unsupported-reasoning-effort'
      // Known fixed safe token (ASCII slug only, <= 48 chars)
      return /^[a-z0-9:_-]{1,48}$/iu.test(trimmed) ? trimmed : prefix.replace(/:$/, '')
    }
  }
  return 'unknown'
}
