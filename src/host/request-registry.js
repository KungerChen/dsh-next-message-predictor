// In-memory request/production registry for dsh-next-message-predictor.
//
// One result key has exactly one production task with any number of waiters.
// A network retry of the same requestId re-attaches instead of re-producing.
// The last waiter leaving aborts the production task (unless `keepAliveOnLastWaiter`
// is explicitly set on an already-dispatched task so a brief tab switch does not
// throw away paid tokens).
//
// The per-turn credits here live in memory and cover this plugin instance,
// including productions still running. They are forgotten when the Host half
// restarts (saving any setting restarts it), so the persistent ledger keeps
// its own per-turn count of model calls (budget-ledger `turns`), written in
// the same atomic write as the dispatch reservation. The service checks both.

/**
 * @typedef {object} Production
 * @property {Promise<{kind: string, text?: string, reason?: string}>} result
 * @property {Set<() => boolean>} waiters
 * @property {AbortController} abort
 * @property {boolean} settled
 * @property {object} [owner]
 * @property {object} [meta]
 * @property {boolean} [keepAliveOnLastWaiter]
 */

/** 每次回答最多手动预测几次（第一次 + “换一条”）。客户端用同一个上限。 */
export const MAX_MANUAL_PER_TURN = 3

/** Create one registry instance for one plugin fiber. */
export function createRequestRegistry(options = {}) {
  const onProductionError = typeof options?.onProductionError === 'function' ? options.onProductionError : null
  const maxKeepAlive = Number.isInteger(options?.maxKeepAlive) && options.maxKeepAlive >= 0 ? options.maxKeepAlive : 2
  /** @type {Map<string, Production>} cacheKey -> active production */
  const productions = new Map()
  /** @type {Set<Production>} all live or unwinding productions (so dispose/cancelWhere never lose one) */
  const allProductions = new Set()
  /** @type {Map<string, {production:Production, waiters:Set<() => boolean>}>} */
  const byRequest = new Map()
  /** @type {Map<string, {autoUsed: boolean, manualCount: number}>} turn key -> ledger */
  const turnLedger = new Map()

  /** Per-turn dispatch ledger: one automatic production, up to MAX_MANUAL_PER_TURN manual ones. */
  function ledgerFor(turnKey) {
    let entry = turnLedger.get(turnKey)
    if (entry === undefined) {
      entry = { autoUsed: false, manualCount: 0 }
      turnLedger.set(turnKey, entry)
      // Bounded: keep the newest 500 turns and drop the oldest.
      if (turnLedger.size > 500) {
        const oldest = turnLedger.keys().next().value
        if (oldest !== undefined) turnLedger.delete(oldest)
      }
    }
    return entry
  }

  /** Whether the trigger still has production credit for this turn (read-only; never mutates/evicts turnLedger). */
  function hasCredit(turnKey, trigger, manualLimit) {
    const entry = turnLedger.get(turnKey)
    if (entry === undefined) return true
    const limit = Number.isInteger(manualLimit) && manualLimit > 0 ? manualLimit : MAX_MANUAL_PER_TURN
    return trigger === 'auto' ? !entry.autoUsed : entry.manualCount < limit
  }

  /** Consume one production credit before dispatch. */
  function consumeCredit(turnKey, trigger) {
    const entry = ledgerFor(turnKey)
    if (trigger === 'auto') entry.autoUsed = true
    else entry.manualCount += 1
  }

  /** Give back a credit that bought nothing (no model call was dispatched). */
  function refundCredit(turnKey, trigger) {
    const entry = turnLedger.get(turnKey)
    if (entry === undefined) return
    if (trigger === 'auto') entry.autoUsed = false
    else entry.manualCount = Math.max(0, entry.manualCount - 1)
  }

  /** Existing production for one result key, if any. */
  function findProduction(cacheKey) {
    const production = productions.get(cacheKey)
    return production?.abort.signal.aborted === false ? production : undefined
  }

  /** Whether an in-flight requestId already belongs to a different production than `cacheKey`. */
  function hasRequestForOtherProduction(requestId, cacheKey) {
    const group = byRequest.get(requestId)
    if (group === undefined) return false
    return productions.get(cacheKey) !== group.production
  }

  /** Whether any aborted production on this turnKey is still asynchronously unwinding. */
  function hasUnwindingForTurn(turnKey) {
    for (const production of allProductions) {
      if (!production.settled && production.abort.signal.aborted === true && production.owner?.turnKey === turnKey) {
        return true
      }
    }
    return false
  }

  /** Wait briefly for an already-aborted unwinding task on the same turnKey to finish its finally/refund. */
  async function awaitUnwindingForTurn(turnKey, timeoutMs = 150) {
    const pending = []
    for (const production of allProductions) {
      if (production.settled || production.abort.signal.aborted !== true) continue
      if (production.owner?.turnKey === turnKey) pending.push(production.result)
    }
    if (pending.length === 0) return
    let timer
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Start one production task.
   * @param {string} cacheKey - result cache key.
   * @param {(signal: AbortSignal, production: Production) => Promise<{kind: string, text?: string, reason?: string}>} run
   * @returns {Production}
   */
  function startProduction(cacheKey, run, owner) {
    /** @type {Production} */
    const production = {
      waiters: new Set(),
      foregroundWaiters: 0,
      waiterViews: new Map(),
      abort: new AbortController(),
      settled: false,
      owner,
      meta: undefined,
      keepAliveOnLastWaiter: false,
      result: Promise.resolve(),
    }
    productions.set(cacheKey, production)
    allProductions.add(production)
    production.result = Promise.resolve()
      .then(() => run(production.abort.signal, production))
      .catch((error) => {
        if (!production.abort.signal.aborted && onProductionError !== null) {
          try { onProductionError(error) } catch { /* diagnostics must never throw */ }
        }
        return { kind: 'unavailable', reason: production.abort.signal.aborted ? 'cancelled' : 'internal-error' }
      })
      .finally(() => {
        production.settled = true
        allProductions.delete(production)
        if (productions.get(cacheKey) === production) productions.delete(cacheKey)
      })
    return production
  }

  /** Wait independently for a shared result. A released waiter gets no offer. */
  function attach(production, requestId, signal, options = {}) {
    const passive = options?.passive === true
    const viewId = typeof options?.viewId === 'string' && options.viewId !== '' ? options.viewId : ''
    let group = byRequest.get(requestId)
    if (group === undefined) {
      group = { production, waiters: new Set() }
      byRequest.set(requestId, group)
    } else if (group.production !== production) {
      return Promise.resolve({ kind: 'stale', reason: 'request-id-reused' })
    }
    const { promise, resolve } = Promise.withResolvers()
    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      signal?.removeEventListener('abort', cancel)
      if (production.waiters.delete(cancel)) {
        if (!passive) {
          production.foregroundWaiters = Math.max(0, production.foregroundWaiters - 1)
          if (viewId !== '') {
            const left = (production.waiterViews.get(viewId) ?? 1) - 1
            if (left <= 0) production.waiterViews.delete(viewId)
            else production.waiterViews.set(viewId, left)
          }
        }
      }
      group.waiters.delete(cancel)
      if (group.waiters.size === 0 && byRequest.get(requestId) === group) byRequest.delete(requestId)
    }
    const cancel = () => {
      if (detached) return false
      detach()
      resolve({ kind: 'unavailable', reason: 'cancelled' })
      if (production.settled || production.abort.signal.aborted || production.foregroundWaiters > 0) return false
      if (production.keepAliveOnLastWaiter === true) {
        if (production.waiters.size > 0) return false
        const currentKeepAlive = activeCount((_o, p) => p !== production && p.keepAliveOnLastWaiter === true && p.waiters.size === 0)
        if (currentKeepAlive < maxKeepAlive) return false
        production.keepAliveOnLastWaiter = false
      }
      // Abort BEFORE draining remaining passive waiters so nested passive cancels exit in O(1).
      production.abort.abort()
      if (production.waiters.size > 0) {
        for (const passiveCancel of [...production.waiters]) passiveCancel()
      }
      return true
    }
    production.waiters.add(cancel)
    if (!passive) {
      production.foregroundWaiters += 1
      if (viewId !== '') production.waiterViews.set(viewId, (production.waiterViews.get(viewId) ?? 0) + 1)
    }
    group.waiters.add(cancel)
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
    return Promise.race([production.result, promise]).finally(detach)
  }

  /**
   * Release one request's interest.
   * @returns {boolean} whether the shared production was aborted
   */
  function release(requestId) {
    const group = byRequest.get(requestId)
    if (group === undefined) return false
    let aborted = false
    for (const cancel of group.waiters) {
      if (cancel()) aborted = true
    }
    return aborted
  }

  /** Cancel every waiter of the matching production(s), without affecting peers. */
  function cancelWhere(matches) {
    for (const production of allProductions) {
      if (!matches(production.owner, production)) continue
      production.keepAliveOnLastWaiter = false
      for (const cancel of production.waiters) cancel()
      production.abort.abort()
    }
  }

  /** Abort every live production (plugin unload / disable). */
  function dispose() {
    for (const requestId of byRequest.keys()) release(requestId)
    for (const production of allProductions) {
      production.keepAliveOnLastWaiter = false
      production.abort.abort()
    }
    productions.clear()
    allProductions.clear()
    byRequest.clear()
    turnLedger.clear()
  }

  /** Number of live production tasks (B07: already-aborted tasks do not count). */
  function activeCount(predicate) {
    let count = 0
    for (const production of allProductions) {
      if (production.settled || production.abort.signal.aborted === true) continue
      if (typeof predicate === 'function' && !predicate(production.owner, production)) continue
      count += 1
    }
    return count
  }

  /**
   * Abort the oldest background keep-alive production (optionally matching predicate) to free a slot.
   * By default protects active passive on-screen viewers (`waiters.size === 0` only); pass
   * `{ allowPassiveOnly: true }` when a foreground request would otherwise be blocked with `busy`.
   */
  function evictOldestKeepAlive(predicate, options = {}) {
    const allowPassiveOnly = options?.allowPassiveOnly === true
    for (const pass of (allowPassiveOnly ? [false, true] : [false])) {
      for (const production of allProductions) {
        if (production.settled || production.abort.signal.aborted === true) continue
        const eligible = pass
          ? (production.keepAliveOnLastWaiter === true && production.foregroundWaiters === 0)
          : (production.keepAliveOnLastWaiter === true && production.waiters.size === 0)
        if (!eligible) continue
        if (typeof predicate === 'function' && !predicate(production.owner, production)) continue
        production.keepAliveOnLastWaiter = false
        production.abort.abort()
        if (production.waiters.size > 0) {
          for (const passiveCancel of [...production.waiters]) passiveCancel()
        }
        return true
      }
    }
    return false
  }

  return {
    hasCredit,
    consumeCredit,
    refundCredit,
    findProduction,
    hasRequestForOtherProduction,
    hasUnwindingForTurn,
    awaitUnwindingForTurn,
    startProduction,
    attach,
    release,
    cancelWhere,
    evictOldestKeepAlive,
    dispose,
    activeCount,
  }
}
