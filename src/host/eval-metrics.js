// Statistical evaluation, R48 boundary verification, and error taxonomy engine
// (V4.0 §08, N07, N13, N15, N16, N17, N21, N22, R19, R22, R42, R43, R48).
//
// Zero third-party dependencies. Pure deterministic functions over non-text records.

export const Z_95_ONE_SIDED = 1.6448536269514722
export const Z_95_TWO_SIDED = 1.959963984540054

/**
 * Exact one-sided (1 - alpha) upper bound for 0 observed events in n independent trials:
 *   1 - alpha^(1/n)
 * Verifies §08 / R48: n=36 -> 7.98%, n=59 -> 4.95%, n=98 -> 3.01%, n=99 -> 2.98%.
 */
export function zeroEventUpperBound(n, alpha = 0.05) {
  if (!Number.isInteger(n) || n <= 0) return null
  return 1 - Math.pow(alpha, 1 / n)
}

/**
 * Clopper-Pearson exact one-sided upper bound for k events in n independent binomial trials.
 * Uses regularized incomplete beta inversion via bisection (exact to 1e-10).
 */
export function binomialOneSidedUpper(k, n, alpha = 0.05) {
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(k) || k < 0 || k > n) return null
  if (k === n) return 1
  if (k === 0) return zeroEventUpperBound(n, alpha)
  // Upper bound p solves P(X <= k | p) = alpha
  let lo = k / n
  let hi = 1
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = (lo + hi) / 2
    if (binomialCdf(k, n, mid) > alpha) lo = mid
    else hi = mid
  }
  return hi
}

function binomialCdf(k, n, p) {
  if (p <= 0) return 1
  if (p >= 1) return k >= n ? 1 : 0
  // Compute in log space to avoid overflow for large n.
  const logP = Math.log(p)
  const logQ = Math.log(1 - p)
  let logChoose = 0
  let sum = 0
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) logChoose += Math.log(n - i + 1) - Math.log(i)
    sum += Math.exp(logChoose + i * logP + (n - i) * logQ)
  }
  return Math.min(1, sum)
}

/**
 * Paired net win statistics with missing-outcome Manski worst-case bounds (§08 A, R19, R48).
 * @param {Array<{outcome: 'win' | 'loss' | 'tie' | 'unknown', bothShown?: boolean, pluginShown?: boolean, refShown?: boolean, category?: 'should_predict' | 'must_abstain' | 'clarify' | 'insufficient'}>} pairs
 */
export function pairedNetWinStats(pairs) {
  const list = Array.isArray(pairs) ? pairs : []
  let win = 0
  let loss = 0
  let tie = 0
  let unknown = 0
  let bothShown = 0
  let pluginOnly = 0
  let refOnly = 0
  let neitherShown = 0
  for (const p of list) {
    if (p?.outcome === 'win') win += 1
    else if (p?.outcome === 'loss') loss += 1
    else if (p?.outcome === 'tie') tie += 1
    else unknown += 1

    if (p?.pluginShown === true && p?.refShown === true) bothShown += 1
    else if (p?.pluginShown === true && p?.refShown === false) pluginOnly += 1
    else if (p?.pluginShown === false && p?.refShown === true) refOnly += 1
    else if (p?.pluginShown === false && p?.refShown === false) neitherShown += 1
  }
  const total = list.length
  const complete = win + loss + tie
  const netWinComplete = complete > 0 ? (win - loss) / complete : null
  // Variance of score in {+1, 0, -1}: E[X^2] - (E[X])^2
  let oneSided95Lower = null
  let twoSided95 = null
  if (complete > 1 && netWinComplete !== null) {
    const pDecisive = (win + loss) / complete
    const variance = Math.max(0, pDecisive - netWinComplete * netWinComplete)
    const se = Math.sqrt(variance / complete)
    oneSided95Lower = netWinComplete - Z_95_ONE_SIDED * se
    twoSided95 = [netWinComplete - Z_95_TWO_SIDED * se, netWinComplete + Z_95_TWO_SIDED * se]
  }
  // Worst-case Manski missing bounds over ALL registered pairs (total = complete + unknown)
  const missingLower = total > 0 ? (win - loss - unknown) / total : null
  const missingUpper = total > 0 ? (win - loss + unknown) / total : null
  return {
    total,
    complete,
    win,
    loss,
    tie,
    unknown,
    visibilityBreakdown: { bothShown, pluginOnly, refOnly, neitherShown },
    netWinComplete,
    oneSided95Lower,
    twoSided95,
    missingBounds: total > 0 ? [missingLower, missingUpper] : null,
  }
}

/**
 * Paired 4-cell mis-display table for strict must-abstain pairs (§08 zero-event & R48).
 * @param {Array<{pluginMisdisplay: boolean, refMisdisplay: boolean, unknown?: boolean}>} pairs
 */
export function pairedMisdisplayTable(pairs) {
  const list = Array.isArray(pairs) ? pairs : []
  let pluginOnly = 0
  let refOnly = 0
  let both = 0
  let neither = 0
  let unknown = 0
  for (const p of list) {
    if (p?.unknown === true || typeof p?.pluginMisdisplay !== 'boolean' || typeof p?.refMisdisplay !== 'boolean') {
      unknown += 1
      continue
    }
    if (p.pluginMisdisplay && p.refMisdisplay) both += 1
    else if (p.pluginMisdisplay && !p.refMisdisplay) pluginOnly += 1
    else if (!p.pluginMisdisplay && p.refMisdisplay) refOnly += 1
    else neither += 1
  }
  const complete = pluginOnly + refOnly + both + neither
  const pluginRate = complete > 0 ? (pluginOnly + both) / complete : null
  const refRate = complete > 0 ? (refOnly + both) / complete : null
  const riskDiff = complete > 0 ? (pluginOnly - refOnly) / complete : null
  // Conservative exact binomial upper bound on P(pluginOnly) bounds P(pluginOnly) - P(refOnly) <= P(pluginOnly)
  const conservativeDiffUpper95 = complete > 0 ? binomialOneSidedUpper(pluginOnly, complete, 0.05) : null
  const pluginExactUpper95 = complete > 0 ? binomialOneSidedUpper(pluginOnly + both, complete, 0.05) : null
  return {
    total: list.length,
    complete,
    unknown,
    cells: { pluginOnly, refOnly, both, neither },
    pluginRate,
    refRate,
    riskDiff,
    pluginExactUpper95,
    conservativeDiffUpper95,
  }
}

/**
 * All-opportunity timeliness vs conditional self-input timeliness (§08 B, N21, R22, R42, R43, R48).
 *
 * Five mutually exclusive buckets that sum to fixed denominator D:
 *  - E: timelyShownBeforeSelfInput (firstShownAt <= windowMs && firstShownAt < firstSelfInputAt, selfInput before accept)
 *  - T: timelyShownBeforeDirectAccept (firstShownAt <= windowMs && directAcceptAt != null && no prior selfInput)
 *  - shownNoAction: complete observation, shown within observation window, no self-input and no accept
 *  - missed: confirmed missed (selfInput before shown, or shown after windowMs, or unshown by deadline)
 *  - unknown: missing timestamps, same-tick unorderable, or interrupted observation that could flip timely status
 *
 * Note: programmatic insertion NEVER counts as self-input!
 *
 * @param {Array<{
 *   status?: 'timely_self_input' | 'timely_direct_accept' | 'shown_no_action' | 'missed_self_input' | 'missed_other' | 'unknown',
 *   completedAt?: number,
 *   eligibleAt?: number,
 *   firstShownAt?: number | null,
 *   firstShownEvidence?: 'measured' | 'inferred' | 'none',
 *   firstSelfInputAt?: number | null,
 *   directAcceptAt?: number | null,
 *   directAcceptEffectiveSend?: boolean,
 *   observedComplete?: boolean,
 * }>} opportunities
 * @param {number} [windowMs]
 */
export function allOpportunityTimeliness(opportunities, windowMs = 8000) {
  const list = Array.isArray(opportunities) ? opportunities : []
  let E = 0
  let T = 0
  let shownNoAction = 0
  let shownNoActionWithinWindow = 0
  let missedSelfInput = 0
  let missedOther = 0
  let unknown = 0
  let conditionalSelfInputTimely = 0
  let conditionalSelfInputTotal = 0
  let effectiveDirectSends = 0

  for (const opp of list) {
    if (opp === null || typeof opp !== 'object') {
      unknown += 1
      continue
    }
    if (typeof opp.status === 'string') {
      if (opp.status === 'timely_self_input') {
        E += 1
        conditionalSelfInputTimely += 1
        conditionalSelfInputTotal += 1
      } else if (opp.status === 'timely_direct_accept') {
        T += 1
        if (opp.directAcceptEffectiveSend === true) effectiveDirectSends += 1
      } else if (opp.status === 'shown_no_action') {
        shownNoAction += 1
        if (opp.withinWindow !== false) shownNoActionWithinWindow += 1
      } else if (opp.status === 'missed_self_input') {
        missedSelfInput += 1
        conditionalSelfInputTotal += 1
      } else if (opp.status === 'missed_other') {
        missedOther += 1
      } else {
        unknown += 1
      }
      continue
    }
    const origin = Number.isFinite(opp.completedAt) ? opp.completedAt : opp.eligibleAt
    if (!Number.isFinite(origin)) {
      unknown += 1
      continue
    }
    const measuredShown = opp.firstShownEvidence !== 'inferred' && Number.isFinite(opp.firstShownAt)
    const shownDelta = measuredShown ? opp.firstShownAt - origin : null
    const withinWindow = shownDelta !== null && shownDelta >= 0 && shownDelta <= windowMs
    const hasSelfInput = Number.isFinite(opp.firstSelfInputAt)
    const hasDirectAccept = Number.isFinite(opp.directAcceptAt) && (!hasSelfInput || opp.directAcceptAt < opp.firstSelfInputAt)

    // Confirmed self-input strictly before shown (or unshown): missed regardless of later exit.
    if (hasSelfInput && (!measuredShown || opp.firstSelfInputAt < opp.firstShownAt)) {
      missedSelfInput += 1
      conditionalSelfInputTotal += 1
      continue
    }
    // Same-tick ambiguity without explicit ordering
    if (measuredShown && hasSelfInput && opp.firstShownAt === opp.firstSelfInputAt && opp.shownBeforeInput !== true) {
      unknown += 1
      continue
    }
    if (measuredShown && hasDirectAccept && opp.firstShownAt === opp.directAcceptAt && opp.shownBeforeAccept !== true) {
      unknown += 1
      continue
    }

    if (hasDirectAccept && measuredShown && opp.firstShownAt <= opp.directAcceptAt) {
      if (withinWindow) {
        T += 1
        if (opp.directAcceptEffectiveSend === true) effectiveDirectSends += 1
      } else {
        missedOther += 1
      }
      continue
    }
    if (hasSelfInput && measuredShown && opp.firstShownAt < opp.firstSelfInputAt) {
      conditionalSelfInputTimely += 1
      conditionalSelfInputTotal += 1
      if (withinWindow) E += 1
      else missedOther += 1
      continue
    }
    if (!hasSelfInput && !hasDirectAccept) {
      if (opp.observedComplete === true) {
        if (measuredShown) {
          shownNoAction += 1
          if (withinWindow) shownNoActionWithinWindow += 1
        } else {
          missedOther += 1
        }
      } else {
        unknown += 1
      }
      continue
    }
    unknown += 1
  }

  const D = list.length
  const missed = missedSelfInput + missedOther
  const timelyCount = E + T
  const allOpportunityRate = D > 0 ? timelyCount / D : null
  const missingLower = D > 0 ? timelyCount / D : null
  const missingUpper = D > 0 ? (timelyCount + unknown) / D : null
  const selfInputTimelyRate = conditionalSelfInputTotal > 0 ? conditionalSelfInputTimely / conditionalSelfInputTotal : null

  return {
    D,
    E,
    T,
    shownNoAction,
    shownNoActionWithinWindow,
    missed,
    missedSelfInput,
    missedOther,
    unknown,
    partitionValid: E + T + shownNoAction + missed + unknown === D,
    allOpportunityRate,
    missingBounds: D > 0 ? [missingLower, missingUpper] : null,
    selfInputTimelyRate,
    conditionalSelfInputTimely,
    conditionalSelfInputTotal,
    effectiveDirectSends,
  }
}

/**
 * Effective send rate ratio with Katz log-approximation one-sided 95% lower bound (§08 C, R48).
 * Handles near-zero / zero reference safely without division by zero.
 */
export function effectiveSendRateRatio(refCount, refN, candCount, candN, options) {
  const nearZeroThreshold = Number.isFinite(options?.nearZeroThreshold) ? options.nearZeroThreshold : 0.01
  const refRate = refN > 0 ? refCount / refN : null
  const candRate = candN > 0 ? candCount / candN : null
  const absDiff = refRate !== null && candRate !== null ? candRate - refRate : null
  if (refRate === null || candRate === null || refCount === 0 || candCount === 0 || refRate < nearZeroThreshold) {
    return {
      refRate,
      candRate,
      absDiff,
      ratio: null,
      oneSided95Lower: null,
      nearZero: refRate !== null && refRate < nearZeroThreshold,
      mode: 'absolute-diff-only',
    }
  }
  const ratio = candRate / refRate
  const seLog = Math.sqrt((1 - refRate) / refCount + (1 - candRate) / candCount)
  const oneSided95Lower = Math.exp(Math.log(ratio) - Z_95_ONE_SIDED * seLog)
  return {
    refRate,
    candRate,
    absDiff,
    ratio,
    oneSided95Lower,
    nearZero: false,
    mode: 'rate-ratio',
  }
}

/**
 * Main-prefix & KV cache diagnostics over the FULL allocated denominator (R48, §08).
 */
export function mainPrefixDiagnostics(opportunities) {
  const list = Array.isArray(opportunities) ? opportunities : []
  const allocated = list.length
  let eligible = 0
  let adopted = 0
  let fallbackToExcerpt = 0
  let notDispatched = 0
  let cacheFieldKnownCalls = 0
  let cacheReadPositiveCalls = 0
  let totalInputTokensKnown = 0
  let totalCacheReadTokensKnown = 0
  for (const opp of list) {
    if (opp?.eligible === true) eligible += 1
    if (opp?.path === 'main-prefix') {
      adopted += 1
      if (opp.cacheReadProvided === true) {
        cacheFieldKnownCalls += 1
        const read = Number(opp.cacheReadTokens) || 0
        const totalIn = Number(opp.totalInputTokens) || 0
        if (read > 0) cacheReadPositiveCalls += 1
        totalCacheReadTokensKnown += read
        totalInputTokensKnown += totalIn
      }
    } else if (opp?.path === 'fallback-excerpt') {
      fallbackToExcerpt += 1
    } else {
      notDispatched += 1
    }
  }
  return {
    allocated,
    eligible,
    adopted,
    fallbackToExcerpt,
    notDispatched,
    applicabilityRate: allocated > 0 ? eligible / allocated : null,
    adoptionRate: allocated > 0 ? adopted / allocated : null,
    cacheFieldCoverage: adopted > 0 ? cacheFieldKnownCalls / adopted : null,
    cachePositiveRateAmongPrefixCalls: cacheFieldKnownCalls > 0 ? cacheReadPositiveCalls / cacheFieldKnownCalls : null,
    cachePositiveRateOverAllAllocated: allocated > 0 ? cacheReadPositiveCalls / allocated : null,
    tokenWeightedCacheReadRatio: totalInputTokensKnown > 0 ? totalCacheReadTokensKnown / totalInputTokensKnown : null,
  }
}

/**
 * Grapheme length bucket breakdown & full-preview / negation-reversal safety audit (N05, N20, R48).
 */
export function lengthBucketName(graphemes) {
  if (!Number.isFinite(graphemes) || graphemes < 0) return 'none'
  if (graphemes <= 10) return '<=10'
  if (graphemes <= 40) return '11-40'
  if (graphemes <= 60) return '41-60'
  if (graphemes <= 90) return '61-90'
  if (graphemes <= 120) return '91-120'
  return '>120'
}

export function lengthBucketReport(records) {
  const buckets = {
    '<=10': emptyBucket(),
    '11-40': emptyBucket(),
    '41-60': emptyBucket(),
    '61-90': emptyBucket(),
    '91-120': emptyBucket(),
    '>120': emptyBucket(),
    none: emptyBucket(),
  }
  let negationReversals = 0
  for (const r of Array.isArray(records) ? records : []) {
    const key = r?.hasCandidate === false ? 'none' : lengthBucketName(r?.graphemes)
    const b = buckets[key]
    b.total += 1
    if (r?.usable === true) b.usable += 1
    if (r?.conditionsIntact === true) b.conditionsIntact += 1
    if (r?.fullPreview === true) b.fullPreview += 1
    else if (r?.hasCandidate !== false && r?.fullPreview === false) b.truncatedPreview += 1
    if (r?.directSendEligible === true && r?.fullPreview === true) b.directSendEligible += 1
    if (r?.effectiveSend === true) b.effectiveSend += 1
    if (r?.negationReversed === true) {
      b.negationReversed += 1
      negationReversals += 1
    }
  }
  return {
    buckets,
    negationReversals,
    hardStopTriggered: negationReversals > 0,
  }
}

function emptyBucket() {
  return { total: 0, usable: 0, conditionsIntact: 0, fullPreview: 0, truncatedPreview: 0, directSendEligible: 0, effectiveSend: 0, negationReversed: 0 }
}

/** Error taxonomy codes (N17). */
export const ERROR_CODES = Object.freeze(['E00', 'E01', 'E02', 'E03', 'E04', 'E05', 'E06', 'E07', 'E08', 'E09', 'E10'])

/**
 * Summarize failed opportunities: every failure counted ONCE for its first observable
 * stage (primaryStage + unknown === failedOpportunities), while multi-label causes may exceed total.
 */
export function summarizeErrorTaxonomy(failures) {
  const primaryCounts = Object.fromEntries(ERROR_CODES.map((c) => [c, 0]))
  const multiCauseCounts = Object.fromEntries(ERROR_CODES.map((c) => [c, 0]))
  let severeCount = 0
  const list = Array.isArray(failures) ? failures : []
  for (const f of list) {
    const primary = ERROR_CODES.includes(f?.primaryStage) ? f.primaryStage : 'E00'
    primaryCounts[primary] += 1
    const causes = Array.isArray(f?.causes) && f.causes.length > 0 ? [...new Set(f.causes)] : [primary]
    for (const c of causes) {
      const code = ERROR_CODES.includes(c) ? c : 'E00'
      multiCauseCounts[code] += 1
    }
    if (f?.severe === true) severeCount += 1
  }
  const primaryTotal = Object.values(primaryCounts).reduce((a, b) => a + b, 0)
  return {
    failedOpportunities: list.length,
    primaryTotal,
    primaryBalanced: primaryTotal === list.length,
    primaryCounts,
    multiCauseCounts,
    severeCount,
  }
}
