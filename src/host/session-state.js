import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import { OFFER_TTL_MS } from '../shared/config.js'
import { offerRing } from '../shared/protocol.js'

const SESSION_STORES = Symbol.for('dsh-next-message-predictor.session-stores.v1')
const MAX_PAUSE_SESSIONS = 4096
const MAX_TERMINALS = 4096
/** V4.0 N18: Authoritative bound on live offers holding temporary candidate text (200 groups). */
export const MAX_ACTIVE_OFFER_GROUPS = 200
const MAX_SEND_CLAIMS = 65536

/**
 * Upgrade a session-state singleton inherited across a plugin hot-reload from an
 * earlier build (e.g. 0.8.0 -> 0.9.x) so newly required methods (`isOfferValid`,
 * `activeOfferCount`) exist without losing existing pauses, terminals or sendClaims.
 */
export function upgradeSessionState(state, { now = Date.now, maxActiveOffers = MAX_ACTIVE_OFFER_GROUPS } = {}) {
  if (state == null || typeof state !== 'object') return createSessionState({ now, maxActiveOffers })
  if (
    typeof state.isOfferValid === 'function' &&
    typeof state.activeOfferCount === 'function' &&
    typeof state.invalidateSessionOffers === 'function'
  ) {
    return state
  }
  const tracked = new Map()
  const invalidatedEpochs = new Map()
  const offerEpochs = new Map()
  const revokedIds = new Map()
  let anySessionInvalidated = false
  const offerLimit = Number.isInteger(maxActiveOffers) && maxActiveOffers > 0 ? maxActiveOffers : MAX_ACTIVE_OFFER_GROUPS
  const origRegister = typeof state.registerOffer === 'function' ? state.registerOffer.bind(state) : null
  const origSnapshot = typeof state.snapshot === 'function' ? state.snapshot.bind(state) : null
  const origIsOfferValid = typeof state.isOfferValid === 'function' ? state.isOfferValid.bind(state) : null
  const origSendableOffer = typeof state.sendableOffer === 'function' ? state.sendableOffer.bind(state) : null
  const origClaimSend = typeof state.claimSend === 'function' ? state.claimSend.bind(state) : null
  const origFinishOffer = typeof state.finishOffer === 'function' ? state.finishOffer.bind(state) : null
  const markRevoked = (suggestionId, expiresAt) => {
    const exp = typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? Math.max(expiresAt, now() + OFFER_TTL_MS) : now() + OFFER_TTL_MS
    revokedIds.delete(suggestionId)
    revokedIds.set(suggestionId, exp)
    while (revokedIds.size > MAX_TERMINALS) {
      revokedIds.delete(revokedIds.keys().next().value)
    }
  }
  const isInvalidated = (suggestionId, sessionId) => {
    const revokedExp = revokedIds.get(suggestionId)
    if (revokedExp !== undefined) {
      if (revokedExp > now()) return true
      revokedIds.delete(suggestionId)
    }
    const stamped = offerEpochs.get(suggestionId)
    if (stamped === undefined) {
      if (typeof sessionId === 'string' && sessionId !== '') return (invalidatedEpochs.get(sessionId) ?? 0) > 0
      if (!anySessionInvalidated) return false
      // O(1) short-circuit: if base state already says invalid, skip scanning invalidatedEpochs.
      if (origIsOfferValid !== null) {
        if (origIsOfferValid(suggestionId) !== true) return true
        for (const sid of invalidatedEpochs.keys()) {
          if (origIsOfferValid(suggestionId, sid) === true) return true
        }
        return false
      }
      return true
    }
    const sid = sessionId ?? stamped.sessionId
    const curEpoch = invalidatedEpochs.get(sid) ?? 0
    return stamped.epoch < curEpoch
  }
  const pruneTracked = () => {
    const ts = now()
    for (const [id, entry] of tracked) {
      if (entry.expiresAt <= ts) tracked.delete(id)
    }
    for (const [id, entry] of offerEpochs) {
      if (entry.expiresAt <= ts) offerEpochs.delete(id)
    }
    for (const [id, exp] of revokedIds) {
      if (exp <= ts) revokedIds.delete(id)
    }
  }
  let legacyProbeTested = false
  let legacyProbeWorks = false
  const isPreReloadLegacyOffer = (suggestionId, sessionId, turn, snap, anchor, configRevision) => {
    if (origSendableOffer !== null && snap != null && origSendableOffer(suggestionId, sessionId, snap, configRevision) !== null) {
      return true
    }
    if (!legacyProbeTested && origRegister !== null) {
      legacyProbeTested = true
      try {
        legacyProbeWorks = origRegister({ suggestionId: '__nmp_legacy_probe__', expiresAt: -1 }, sessionId, turn, snap, anchor, configRevision) === false
      } catch {
        legacyProbeWorks = false
      }
    }
    if (legacyProbeWorks && origRegister !== null) {
      try {
        return origRegister({ suggestionId, expiresAt: -1 }, sessionId, turn, snap, anchor, configRevision) === true
      } catch {
        return false
      }
    }
    return false
  }
  if (origRegister !== null) {
    state.registerOffer = function registerOffer(offer, sessionId, turn, snap, anchor, configRevision) {
      pruneTracked()
      if (offer != null && typeof offer.suggestionId === 'string') {
        if (revokedIds.has(offer.suggestionId)) return false
        const curEpoch = invalidatedEpochs.get(sessionId) ?? 0
        const stamped = offerEpochs.get(offer.suggestionId)
        if (stamped !== undefined) {
          if (stamped.epoch < curEpoch) return false
        } else if (curEpoch > 0) {
          if (origIsOfferValid !== null) {
            if (origIsOfferValid(offer.suggestionId, sessionId) === true) return false
          } else if (isPreReloadLegacyOffer(offer.suggestionId, sessionId, turn, snap, anchor, configRevision)) {
            return false
          }
        }
        if (tracked.has(offer.suggestionId)) return true
      }
      const ok = origRegister(offer, sessionId, turn, snap, anchor, configRevision)
      if (ok && offer != null && typeof offer.suggestionId === 'string' && typeof offer.expiresAt === 'number' && offer.expiresAt > now()) {
        while (tracked.size >= offerLimit) {
          const oldestId = tracked.keys().next().value
          if (oldestId === undefined) break
          const oldestEntry = tracked.get(oldestId)
          tracked.delete(oldestId)
          offerEpochs.delete(oldestId)
          markRevoked(oldestId, oldestEntry?.expiresAt)
        }
        while (offerEpochs.size >= MAX_TERMINALS) {
          const oldestEpochId = offerEpochs.keys().next().value
          if (oldestEpochId === undefined) break
          offerEpochs.delete(oldestEpochId)
        }
        const epoch = invalidatedEpochs.get(sessionId) ?? 0
        offerEpochs.set(offer.suggestionId, { sessionId, epoch, expiresAt: offer.expiresAt })
        tracked.set(offer.suggestionId, {
          sessionId,
          turn,
          expiresAt: offer.expiresAt,
          pauseRevision: snap?.pauseRevision ?? 0,
          turnRevision: snap?.turnRevision ?? 0,
        })
      }
      return ok
    }
  }
  if (origIsOfferValid !== null) {
    state.isOfferValid = function isOfferValid(suggestionId, sessionId) {
      if (isInvalidated(suggestionId, sessionId)) return false
      return origIsOfferValid(suggestionId, sessionId)
    }
  } else {
    state.isOfferValid = function isOfferValid(suggestionId, sessionId) {
      if (isInvalidated(suggestionId, sessionId)) return false
      const offer = tracked.get(suggestionId)
      if (offer === undefined) return false
      if (sessionId !== undefined && offer.sessionId !== sessionId) return false
      if (offer.expiresAt <= now()) {
        tracked.delete(suggestionId)
        return false
      }
      if (origSnapshot !== null) {
        const current = origSnapshot(offer.sessionId, offer.turn)
        if (current?.paused || current?.pauseRevision !== offer.pauseRevision) return false
        if (current?.terminal === 'accepted') return false
      }
      return true
    }
  }
  if (origSendableOffer !== null) {
    state.sendableOffer = function sendableOffer(suggestionId, sessionId, expected, configRevision) {
      if (isInvalidated(suggestionId, sessionId)) return null
      return origSendableOffer(suggestionId, sessionId, expected, configRevision)
    }
  }
  if (origClaimSend !== null) {
    state.claimSend = function claimSend(suggestionId, sessionId, expected, configRevision) {
      if (isInvalidated(suggestionId, sessionId)) return false
      return origClaimSend(suggestionId, sessionId, expected, configRevision)
    }
  }
  if (origFinishOffer !== null) {
    state.finishOffer = function finishOffer(suggestionId, sessionId, event) {
      if (isInvalidated(suggestionId, sessionId)) return null
      const res = origFinishOffer(suggestionId, sessionId, event)
      if (res != null && event === 'accepted') {
        const acceptedEntry = tracked.get(suggestionId)
        tracked.delete(suggestionId)
        const targetSid = acceptedEntry?.sessionId ?? sessionId
        const targetTurn = res.turn ?? acceptedEntry?.turn
        if (targetSid !== undefined && targetTurn !== undefined) {
          for (const [id, entry] of tracked) {
            if (entry.sessionId === targetSid && entry.turn === targetTurn) tracked.delete(id)
          }
        }
      }
      return res
    }
  }
  if (typeof state.activeOfferCount !== 'function') {
    state.activeOfferCount = function activeOfferCount() {
      pruneTracked()
      return tracked.size
    }
  }
  state.invalidateSessionOffers = function invalidateSessionOffers(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    anySessionInvalidated = true
    const nextEpoch = (invalidatedEpochs.get(sessionId) ?? 0) + 1
    // Refresh insertion order (true LRU) so long-running hosts never evict an active session's epoch.
    invalidatedEpochs.delete(sessionId)
    invalidatedEpochs.set(sessionId, nextEpoch)
    while (invalidatedEpochs.size > MAX_PAUSE_SESSIONS) {
      invalidatedEpochs.delete(invalidatedEpochs.keys().next().value)
    }
    for (const [id, entry] of tracked) {
      if (entry.sessionId === sessionId) tracked.delete(id)
    }
  }
  return state
}

/**
 * Uses the Host's profile identity across reloads. The connection is a fallback
 * in compositions without a profile. The plugin never writes this to disk.
 */
export function sessionStateForHost(connection, profileDir) {
  // Even the imported module can be reloaded during settings reconciliation.
  const stores = globalThis[SESSION_STORES] ??= { profiles: new Map(), connections: new WeakMap() }
  const hasProfile = typeof profileDir === 'string' && isAbsolute(profileDir)
  if (!hasProfile && (connection == null || typeof connection !== 'object')) return createSessionState()
  const key = hasProfile ? normalize(profileDir) : connection
  const states = hasProfile ? stores.profiles : stores.connections
  let state = states.get(key)
  if (state === undefined) {
    state = createSessionState()
    states.set(key, state)
  } else {
    state = upgradeSessionState(state)
    states.set(key, state)
  }
  return state
}

export function createSessionState({ now = Date.now, maxActiveOffers = MAX_ACTIVE_OFFER_GROUPS } = {}) {
  const hostId = randomUUID()
  const pauses = new Map()
  const terminals = new Map()
  const projectedOffers = new Map()
  const offerLimit = Number.isInteger(maxActiveOffers) && maxActiveOffers > 0 ? maxActiveOffers : MAX_ACTIVE_OFFER_GROUPS
  // A granted turn is never reopened by an expiring offer, a disconnect, or a plugin reload.
  const sendClaims = new Set()
  const listeners = new Set()
  /** Global monotonic sequence for the lifetime of this Host authority. */
  let sequence = 0

  let lastTerminalPruneAt = 0

  function terminalKey(sessionId, turn) {
    const sid = String(sessionId ?? '')
    return `${sid.length}:${sid}:${turn}`
  }

  function snapshot(sessionId, turn = '') {
    const pause = pauses.get(sessionId)
    const terminal = terminals.get(terminalKey(sessionId, turn))
    const active = terminal?.expiresAt > now() ? terminal : undefined
    return {
      sessionId, hostId,
      paused: pause?.paused ?? false,
      pauseRevision: pause?.revision ?? 0,
      turnRevision: active?.revision ?? 0,
      terminal: active?.event ?? '',
      stateRevision: sequence,
    }
  }

  function publish(sessionId, turn) {
    for (const listener of listeners) {
      try {
        listener(sessionId, turn)
      } catch {
        // The state change is authoritative even if a stale subscriber failed.
      }
    }
  }

  function changePause(sessionId, turn, paused, expectedHostId, expectedPauseRevision) {
    const current = snapshot(sessionId, turn)
    if (current.hostId !== expectedHostId || current.pauseRevision !== expectedPauseRevision) return { reason: 'session-state-changed' }
    if (current.paused !== paused) {
      if (!pauses.has(sessionId) && pauses.size >= MAX_PAUSE_SESSIONS) {
        // Evict stale unpaused entries older than OFFER_TTL_MS before hitting capacity.
        const cutoff = now() - OFFER_TTL_MS
        for (const [id, entry] of pauses) {
          if (entry.paused === false && entry.resumedAt > 0 && entry.resumedAt < cutoff) {
            pauses.delete(id)
            if (pauses.size < MAX_PAUSE_SESSIONS) break
          }
        }
        if (pauses.size >= MAX_PAUSE_SESSIONS) return { reason: 'session-pause-capacity' }
      }
      pauses.delete(sessionId)
      pauses.set(sessionId, { paused, revision: ++sequence, resumedAt: paused ? 0 : now() })
      publish(sessionId, '')
    }
    return { state: snapshot(sessionId, turn) }
  }

  function prune(map) {
    const timestamp = now()
    for (const [key, entry] of map) {
      if (entry.expiresAt <= timestamp) map.delete(key)
    }
  }

  function registerOffer(offer, sessionId, turn, state, anchor, configRevision) {
    const timestamp = now()
    const existing = projectedOffers.get(offer.suggestionId)
    if (existing !== undefined && existing.expiresAt > timestamp) return true
    prune(projectedOffers)
    if (timestamp - lastTerminalPruneAt >= 30_000 || terminals.size >= MAX_TERMINALS) {
      prune(terminals)
      lastTerminalPruneAt = timestamp
    }
    if (typeof offer.expiresAt !== 'number' || offer.expiresAt <= timestamp) return false
    const key = terminalKey(sessionId, turn)
    const previous = terminals.get(key)
    if (previous === undefined && terminals.size >= MAX_TERMINALS) {
      // 3-pass eviction protecting `accepted` turns until last resort so high-volume unaccepted
      // sessions never evict a recently accepted turn before its TTL expires.
      const liveTurnKeys = new Set()
      for (const o of projectedOffers.values()) {
        if (o.expiresAt > timestamp) liveTurnKeys.add(terminalKey(o.sessionId, o.turn))
      }
      for (const pass of ['blank', 'dismissed', 'any']) {
        for (const [oldKey, entry] of terminals) {
          if (liveTurnKeys.has(oldKey)) continue
          const ev = entry?.event ?? ''
          if (pass === 'blank' && ev !== '') continue
          if (pass === 'dismissed' && ev !== 'dismissed') continue
          terminals.delete(oldKey)
          if (terminals.size < MAX_TERMINALS) break
        }
        if (terminals.size < MAX_TERMINALS) break
      }
      if (terminals.size >= MAX_TERMINALS) return false
    }
    // N18: Evict oldest live offer group(s) BEFORE registering the 201st group so
    // the evicted group is immediately revoked across the Host and all windows.
    while (projectedOffers.size >= offerLimit) {
      const oldestId = projectedOffers.keys().next().value
      if (oldestId === undefined) break
      const evicted = projectedOffers.get(oldestId)
      projectedOffers.delete(oldestId)
      if (evicted !== undefined) {
        const evictedKey = terminalKey(evicted.sessionId, evicted.turn)
        const evictedTerm = terminals.get(evictedKey)
        // Treat the incoming offer on the same (sessionId, turn) as a live sibling so replacing
        // an older offer on the current turn never bumps turnRevision or cancels our own registration.
        const sameAsIncoming = evicted.sessionId === sessionId && evicted.turn === turn
        let hasLiveSibling = sameAsIncoming
        if (!hasLiveSibling) {
          for (const other of projectedOffers.values()) {
            if (other.sessionId === evicted.sessionId && other.turn === evicted.turn && other.expiresAt > timestamp) {
              hasLiveSibling = true
              break
            }
          }
        }
        if (!hasLiveSibling && evictedTerm?.event !== 'accepted') {
          terminals.set(evictedKey, {
            event: evictedTerm?.event ?? '',
            revision: ++sequence,
            previousRevision: evicted.turnRevision,
            pauseRevision: evicted.pauseRevision,
            expiresAt: Math.max(evictedTerm?.expiresAt ?? 0, evicted.expiresAt),
          })
          publish(evicted.sessionId, evicted.turn)
        }
      }
    }
    // Re-read terminal AFTER eviction loop so a same-turn eviction revision bump is never clobbered.
    const currentTerm = terminals.get(key)
    terminals.set(key, { ...currentTerm, expiresAt: Math.max(currentTerm?.expiresAt ?? 0, offer.expiresAt) })
    projectedOffers.set(offer.suggestionId, {
      sessionId,
      turn,
      anchor,
      configRevision,
      createdAt: timestamp,
      expiresAt: offer.expiresAt,
      pauseRevision: state.pauseRevision,
      turnRevision: state.turnRevision,
      fallback: offer.fallback === true,
      sources: offerRing(offer).map((e) => e.source),
      slashIndices: offerRing(offer).map((e) => typeof e.text === 'string' && /^[/／@＠]/u.test(e.text.trimStart())),
    })
    return true
  }

  /**
   * Authoritative offer validity check (N18, R10, R44).
   * Strictly expires at `now() >= offer.expiresAt`; independent of results-log state.
   */
  function isOfferValid(suggestionId, sessionId) {
    const offer = projectedOffers.get(suggestionId)
    if (offer === undefined) return false
    if (sessionId !== undefined && offer.sessionId !== sessionId) return false
    if (offer.expiresAt <= now()) {
      projectedOffers.delete(suggestionId)
      return false
    }
    const current = snapshot(offer.sessionId, offer.turn)
    if (current.paused || current.pauseRevision !== offer.pauseRevision) return false
    if (current.terminal === 'accepted') return false
    return true
  }

  function sendableOffer(suggestionId, sessionId, expected, configRevision) {
    const offer = projectedOffers.get(suggestionId)
    if (offer?.sessionId !== sessionId || offer.anchor == null || offer.expiresAt <= now() ||
      offer.configRevision !== configRevision) return null
    const current = snapshot(sessionId, offer.turn)
    if (current.hostId !== expected.hostId || current.paused || current.terminal === 'accepted' ||
      current.pauseRevision !== expected.pauseRevision || current.turnRevision !== expected.turnRevision ||
      current.pauseRevision !== offer.pauseRevision || current.turnRevision !== offer.turnRevision ||
      sendClaims.has(terminalKey(sessionId, offer.turn))) return null
    return offer
  }

  function claimSend(suggestionId, sessionId, expected, configRevision) {
    const offer = sendableOffer(suggestionId, sessionId, expected, configRevision)
    if (offer === null) return false
    // Bounded FIFO eviction once 65,536 send claims have accumulated so long-lived hosts never deadlock.
    while (sendClaims.size >= MAX_SEND_CLAIMS) {
      const oldest = sendClaims.values().next().value
      if (oldest === undefined) break
      sendClaims.delete(oldest)
    }
    sendClaims.add(terminalKey(sessionId, offer.turn))
    return true
  }

  function finishOffer(suggestionId, sessionId, event) {
    const offer = projectedOffers.get(suggestionId)
    if (offer === undefined || (sessionId !== undefined && offer.sessionId !== sessionId) || offer.expiresAt <= now()) return null
    const current = snapshot(offer.sessionId, offer.turn)
    if (current.paused || current.pauseRevision !== offer.pauseRevision || current.terminal === 'accepted') return null
    const key = terminalKey(offer.sessionId, offer.turn)
    const previous = terminals.get(key)
    // A click that committed before a concurrent Esc wins even if the Host
    // sees the Esc first. Later Esc reports cannot replace an adoption.
    const concurrentAcceptance = event === 'accepted' && previous?.event === 'dismissed' &&
      previous.previousRevision === offer.turnRevision && previous.pauseRevision === offer.pauseRevision
    if (current.turnRevision !== offer.turnRevision && !concurrentAcceptance) return null
    terminals.delete(key)
    terminals.set(key, {
      event, revision: ++sequence, previousRevision: offer.turnRevision, pauseRevision: offer.pauseRevision,
      expiresAt: Math.max(previous?.expiresAt ?? 0, now() + OFFER_TTL_MS),
    })
    if (event === 'accepted') {
      // Turn is permanently closed: release projected offer entries for this turn immediately.
      for (const [id, entry] of projectedOffers) {
        if (entry.sessionId === offer.sessionId && entry.turn === offer.turn) projectedOffers.delete(id)
      }
    }
    publish(offer.sessionId, offer.turn)
    return { state: snapshot(offer.sessionId, offer.turn), turn: offer.turn }
  }

  /** Purge live projected offers for a session when the session advances/rewinds. */
  function invalidateSessionOffers(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    for (const [id, entry] of projectedOffers) {
      if (entry.sessionId === sessionId) projectedOffers.delete(id)
    }
  }

  return {
    snapshot,
    resumedAt: (sessionId) => pauses.get(sessionId)?.resumedAt ?? 0,
    changePause,
    registerOffer,
    isOfferValid,
    invalidateSessionOffers,
    activeOfferCount: () => {
      prune(projectedOffers)
      return projectedOffers.size
    },
    sendableOffer,
    claimSend,
    finishOffer,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
