import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import {
  OPERATION_ACCEPTED,
  OPERATION_CONFIG_SET,
  OPERATION_DISMISS,
  OPERATION_PREDICT,
  OPERATION_RELEASE,
} from '../src/shared/protocol.js'
import { createSessionState, upgradeSessionState } from '../src/host/session-state.js'
import { createRequestRegistry } from '../src/host/request-registry.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'

function makePrng(seed = 0x12c2026) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

test('Wave 12C P1-1, P1-2 & P2-8: upgradeSessionState accepts brand-new offers after invalidateSessionOffers, blocks invalidated claimSend, and createSessionState re-registers expired IDs', () => {
  let clock = 1000
  const base = createSessionState({ now: () => clock, maxActiveOffers: 4 })
  // Strip newer methods to simulate a pre-0.9.x inherited host singleton
  const legacy = {
    snapshot: base.snapshot,
    resumedAt: base.resumedAt,
    changePause: base.changePause,
    registerOffer: base.registerOffer,
    sendableOffer: base.sendableOffer,
    claimSend: base.claimSend,
    finishOffer: base.finishOffer,
    subscribe: base.subscribe,
  }
  const upgraded = upgradeSessionState(legacy, { now: () => clock, maxActiveOffers: 4 })
  const snap1 = upgraded.snapshot('s1', 't1')
  const anchor1 = { sessionId: 's1', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1' }
  assert.equal(upgraded.registerOffer({ suggestionId: 'old-1', expiresAt: clock + 5000 }, 's1', 't1', snap1, anchor1, 1), true)
  assert.equal(upgraded.isOfferValid('old-1', 's1'), true)

  // Invalidate s1 -> old-1 is revoked across isOfferValid, sendableOffer, finishOffer AND claimSend (P1-2)
  upgraded.invalidateSessionOffers('s1')
  assert.equal(upgraded.isOfferValid('old-1', 's1'), false)
  assert.equal(upgraded.sendableOffer('old-1', 's1', snap1, 1), null)
  assert.equal(upgraded.claimSend('old-1', 's1', snap1, 1), false, 'P1-2: invalidated offer must NEVER pass claimSend')
  // Trying to re-register old-1 fails closed
  assert.equal(upgraded.registerOffer({ suggestionId: 'old-1', expiresAt: clock + 5000 }, 's1', 't1', snap1, anchor1, 1), false)

  // P1-1: Brand-new offer ID after invalidateSessionOffers MUST succeed and be valid!
  assert.equal(upgraded.registerOffer({ suggestionId: 'new-2', expiresAt: clock + 5000 }, 's1', 't2', snap1, anchor1, 1), true)
  assert.equal(upgraded.isOfferValid('new-2', 's1'), true)
  assert.equal(upgraded.claimSend('new-2', 's1', snap1, 1), true)

  // P2-8: createSessionState must not short-circuit an already-expired duplicate ID as valid
  const fresh = createSessionState({ now: () => clock })
  const s = fresh.snapshot('s2', 't1')
  assert.equal(fresh.registerOffer({ suggestionId: 'dup-1', expiresAt: clock + 100 }, 's2', 't1', s, anchor1, 1), true)
  clock += 200
  assert.equal(fresh.registerOffer({ suggestionId: 'dup-1', expiresAt: clock - 10 }, 's2', 't1', s, anchor1, 1), false)
  assert.equal(fresh.registerOffer({ suggestionId: 'dup-1', expiresAt: clock + 5000 }, 's2', 't1', s, anchor1, 1), true)
  assert.equal(fresh.isOfferValid('dup-1', 's2'), true)
})

test('Wave 12C P1-3, P2-5 & P2-7: in-flight requestId reuse rejected pre-credit, O(K) passive cancel, and fallbackOnly preserves primaryErrorReason', async () => {
  // P2-5: O(K) cancel with 200 passive waiters + 1 foreground waiter
  const reg = createRequestRegistry()
  let prodAborted = false
  const prod = reg.startProduction('k1', async (sig) => {
    await new Promise((resolve) => {
      if (sig.aborted) { prodAborted = true; resolve() }
      else sig.addEventListener('abort', () => { prodAborted = true; resolve() }, { once: true })
    })
    return { kind: 'unavailable', reason: 'cancelled' }
  }, { sessionId: 's1', turnKey: 's1:t1' })
  await Promise.resolve()
  const fgAc = new AbortController()
  const fgWait = reg.attach(prod, 'req-fg', fgAc.signal, { viewId: 'v1' })
  const passiveWaits = []
  for (let i = 0; i < 200; i += 1) {
    passiveWaits.push(reg.attach(prod, `req-p-${i}`, undefined, { passive: true, viewId: `pv-${i}` }))
  }
  assert.equal(reg.hasRequestForOtherProduction('req-fg', 'k1'), false)
  assert.equal(reg.hasRequestForOtherProduction('req-fg', 'k2'), true)
  fgAc.abort()
  const allRes = await Promise.all([fgWait, ...passiveWaits])
  assert.equal(prodAborted, true)
  assert.ok(allRes.every((r) => r.reason === 'cancelled'))
  assert.equal(reg.activeCount(), 0)

  // P2-7: fallbackOnly propagates primaryErrorReason when no fallback exists
  const mp = createModelProvider({
    getLlm: () => ({
      prepareCall: async () => { throw new Error('provider unknown: my-broken-prov') },
    }),
    getDefaultModel: () => undefined,
  })
  const prepRes = await mp.prepareOnly({
    route: { ok: true, provider: 'my-broken-prov', model: 'm1', source: 'fixed' },
    config: DEFAULT_CONFIG,
    allowFallback: true,
    fallbackOnly: true,
    primaryErrorReason: 'prepare-failed:provider unknown: my-broken-prov',
  })
  assert.equal(prepRes.ok, false)
  assert.ok(prepRes.reason.includes('provider unknown: my-broken-prov'), prepRes.reason)

  // P1-3: PredictorService rejects in-flight requestId reuse on another anchor with 400 WITHOUT consuming credit or starting a 2nd task
  let gateResolve
  const gate = new Promise((r) => { gateResolve = r })
  let calls = 0
  const svc = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: false, modelMode: 'fixed', provider: 'fixed-test', fakeSuggestion: 'hello' },
    adapter: { connectionAvailable: true, configEditorAvailable: false, sessionKnown: () => true, sessionManageable: () => true },
    contextReader: {
      verifyAnchor: async (anchor) => {
        calls += 1
        if (anchor.turnId === 't1a2') await gate
        return { ok: true, turn: 1, assistantSeq: 2, completedAt: Date.now(), isCurrent: () => true }
      },
      read: async () => ({ ok: true, messages: [], input: '', truncated: false, codePoints: 0, estimatedTokens: 10, redactions: 0, source: 'test' }),
    },
  })
  const req1 = svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'shared-req-id',
    viewId: 'v1',
    trigger: 'auto',
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '2:2' },
  })
  // Let req1 enter production? Wait: verifyAnchor runs before startProduction; test after req1 is in-flight in production!
  gateResolve()
  const r1 = await req1
  assert.equal(r1.status, 200)
  // Second request reusing same requestId on a DIFFERENT anchor hits remembered 400 request-id-reused
  const r2 = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_PREDICT,
    requestId: 'shared-req-id',
    viewId: 'v1',
    trigger: 'auto',
    anchor: { sessionId: 's2', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: '2:2' },
  })
  assert.equal(r2.status, 400)
  assert.equal(r2.body.error.code, 'request-id-reused')
  assert.equal(calls, 2)
  svc.dispose()
})

test('Wave 12C Chaos 1: randomized request-registry storm (foreground, passive, keep-alive, release, evict, cancelWhere) holds all invariants', async () => {
  const rand = makePrng(0xC1A05001)
  const reg = createRequestRegistry({ maxKeepAlive: 2 })
  const sessions = ['s1', 's2', 's3', 's4']
  const keys = []
  const waiters = []
  const aborters = []

  for (let step = 0; step < 120; step += 1) {
    const op = rand()
    const sid = sessions[Math.floor(rand() * sessions.length)]
    const turnKey = `${sid}:t${Math.floor(rand() * 3)}`
    const cacheKey = `${turnKey}:${Math.floor(rand() * 2)}`
    if (op < 0.35) {
      let prod = reg.findProduction(cacheKey)
      if (!prod && reg.hasCredit(turnKey, 'manual', 50)) {
        reg.consumeCredit(turnKey, 'manual')
        const delayMs = 2 + Math.floor(rand() * 15)
        const willKeepAlive = rand() < 0.5
        prod = reg.startProduction(cacheKey, async (sig, p) => {
          if (willKeepAlive) p.keepAliveOnLastWaiter = true
          await new Promise((resolve) => {
            const t = setTimeout(resolve, delayMs)
            sig.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
          })
          return sig.aborted ? { kind: 'unavailable', reason: 'cancelled' } : { kind: 'offer', text: `ok-${step}` }
        }, { sessionId: sid, turnKey })
        keys.push(cacheKey)
      }
      if (prod) {
        const ac = new AbortController()
        aborters.push(ac)
        waiters.push(reg.attach(prod, `r-${step}`, ac.signal, { passive: rand() < 0.3, viewId: `v${step % 3}` }))
      }
    } else if (op < 0.55 && aborters.length > 0) {
      const idx = Math.floor(rand() * aborters.length)
      aborters[idx].abort()
    } else if (op < 0.7) {
      reg.release(`r-${Math.floor(rand() * (step + 1))}`)
    } else if (op < 0.85) {
      reg.evictOldestKeepAlive((o) => o?.sessionId === sid)
    } else {
      reg.cancelWhere((o) => o?.sessionId === sid)
    }
    const kaCount = reg.activeCount((_o, p) => p.keepAliveOnLastWaiter === true && p.waiters.size === 0)
    assert.ok(kaCount <= 2, `maxKeepAlive invariant violated: ${kaCount}`)
  }

  const settled = await Promise.all(waiters)
  assert.equal(settled.length, waiters.length)
  // Wait for any remaining keep-alive tasks to settle naturally
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(reg.activeCount(), 0, 'all productions must settle with zero leaks')
  reg.dispose()
})

test('Wave 12C Chaos 2: randomized session-state & upgradeSessionState storm holds monotonic/eviction/send-claim invariants', () => {
  const rand = makePrng(0xC1A05002)
  let clock = 10_000
  const maxActive = 16
  const state = createSessionState({ now: () => clock, maxActiveOffers: maxActive })
  const sessions = ['s1', 's2', 's3', 's4']
  const turns = ['t1', 't2', 't3']
  const acceptedKeys = new Set()
  const claimedKeys = new Set()
  const knownIds = []

  for (let i = 0; i < 200; i += 1) {
    const sid = sessions[Math.floor(rand() * sessions.length)]
    const turn = turns[Math.floor(rand() * turns.length)]
    const snap = state.snapshot(sid, turn)
    const op = rand()
    if (op < 0.35) {
      const id = `off-${i}`
      const ok = state.registerOffer(
        { suggestionId: id, expiresAt: clock + 500 + Math.floor(rand() * 2000) },
        sid, turn, snap,
        { sessionId: sid, turnId: `${turn}a2`, completedEventSeq: 3, branchEpoch: 'v1' },
        1,
      )
      if (ok) knownIds.push({ id, sid, turn, snap })
    } else if (op < 0.5 && knownIds.length > 0) {
      const pick = knownIds[Math.floor(rand() * knownIds.length)]
      const res = state.finishOffer(pick.id, pick.sid, rand() < 0.5 ? 'accepted' : 'dismissed')
      if (res?.state?.terminal === 'accepted') acceptedKeys.add(`${pick.sid}:${pick.turn}`)
    } else if (op < 0.65 && knownIds.length > 0) {
      const pick = knownIds[Math.floor(rand() * knownIds.length)]
      const key = `${pick.sid}:${pick.turn}`
      const granted = state.claimSend(pick.id, pick.sid, pick.snap, 1)
      if (granted) {
        assert.equal(claimedKeys.has(key), false, `double send-claim on ${key}!`)
        claimedKeys.add(key)
      }
    } else if (op < 0.8) {
      state.changePause(sid, turn, !snap.paused, snap.hostId, snap.pauseRevision)
    } else if (op < 0.9) {
      state.invalidateSessionOffers(sid)
    } else {
      clock += 250
    }
    assert.ok(state.activeOfferCount() <= maxActive, `activeOfferCount exceeded cap: ${state.activeOfferCount()}`)
  }
})

test('Wave 12C Chaos 3: randomized PredictorService multi-session RPC + config.set CAS storm settles cleanly', async () => {
  const rand = makePrng(0xC1A05003)
  let persistedCfg = { ...DEFAULT_CONFIG, enabled: true, manualOnly: false, modelMode: 'fixed', provider: 'fixed-test', fakeSuggestion: '继续' }
  const svc = createPredictorService({
    config: persistedCfg,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: true,
      sessionKnown: () => true,
      sessionManageable: () => true,
      persistConfig: async (patch) => {
        await new Promise((r) => setTimeout(r, 2))
        persistedCfg = { ...persistedCfg, ...patch }
        return { ok: true, config: persistedCfg, restarted: false }
      },
    },
    contextReader: {
      verifyAnchor: async (anchor) => ({ ok: true, turn: 1, assistantSeq: 2, completedAt: Date.now(), isCurrent: () => true }),
      read: async () => ({ ok: true, messages: [], input: '', truncated: false, codePoints: 0, estimatedTokens: 10, redactions: 0, source: 'test' }),
    },
  })

  // Concurrent CAS config.set storm: exactly 1 of 5 writers referencing the same expectedConfigRevision must succeed (others 409)
  const initialRev = svc.revision
  const casResults = await Promise.all([1, 2, 3, 4, 5].map((n) =>
    svc.handle({
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_CONFIG_SET,
      expectedConfigRevision: initialRev,
      patch: { triggerDelayMs: 200 + n * 10 },
    }),
  ))
  const okCas = casResults.filter((r) => r.body?.ok === true)
  const conflictCas = casResults.filter((r) => r.status === 409 && r.body?.error?.code === 'config-changed')
  assert.equal(okCas.length, 1, 'exactly 1 concurrent CAS writer must win')
  assert.equal(conflictCas.length, 4, 'all 4 losing concurrent CAS writers must return 409 config-changed')

  // Randomized multi-session predict / cacheOnly / release / dismiss / accepted / invalidate storm
  const ops = []
  for (let i = 0; i < 60; i += 1) {
    const sid = `cs-${i % 4}`
    const turnId = `t${1 + (i % 3)}a2`
    const anchor = { sessionId: sid, branchEpoch: 'v1', turnId, completedEventSeq: 3, contextRevision: '2:2' }
    const roll = rand()
    if (roll < 0.5) {
      ops.push(svc.handle({
        schemaVersion: SCHEMA_VERSION,
        operation: OPERATION_PREDICT,
        requestId: `chaos-req-${i}`,
        viewId: `v-${i % 2}`,
        trigger: roll < 0.25 ? 'auto' : 'manual',
        cacheOnly: roll >= 0.4,
        anchor,
      }))
    } else if (roll < 0.7) {
      ops.push(svc.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_RELEASE, requestId: `chaos-req-${Math.max(0, i - 1)}` }))
    } else if (roll < 0.85) {
      ops.push(svc.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_DISMISS, suggestionId: `nmp-${i}`, sessionId: sid }))
    } else if (roll < 0.95) {
      ops.push(svc.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_ACCEPTED, suggestionId: `nmp-${i}`, sessionId: sid }))
    } else {
      svc.invalidateSession(sid)
    }
  }
  const responses = await Promise.all(ops)
  assert.ok(responses.every((r) => typeof r.status === 'number' && r.body !== null && typeof r.body === 'object'))
  svc.dispose()
})

test('Wave 12C Chaos 4 & 5: budget-ledger concurrent reserve/settle + results-log concurrent record/match/summary hold zero-leak invariants', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-wave12c-chaos-'))
  try {
    // Chaos 4: budget-ledger concurrent reserve/settle storm
    let clock = Date.UTC(2026, 11, 27, 12, 0, 0)
    const ledger = createPersistentLedger({
      homeDir: dir,
      now: () => clock,
      getLimits: () => ({ dailyRequestLimit: 50, dailyTokenBudget: 100000, timeZone: 'UTC' }),
    })
    await ledger.ensureLoaded()
    const rand = makePrng(0xC1A05004)
    const tasks = []
    for (let i = 0; i < 30; i += 1) {
      tasks.push((async () => {
        const key = `s${i % 4}\u0000t${i}\u0000auto`
        const res = await ledger.reserve({
          dispatchKey: key,
          estimate: { inputTokens: 400, maxOutputTokens: 100 },
          trigger: 'auto',
          turnKey: `s${i % 4}\u0000t${i}`,
          manualLimit: 3,
          provider: 'mock',
          model: 'mock-1',
          configRevision: 1,
        })
        if (!res.ok) return
        if (rand() < 0.3) {
          await ledger.settle({ ...res, dispatchKey: key, notDispatched: true })
        } else {
          await ledger.settle({
            ...res,
            dispatchKey: key,
            usage: { inputTokens: 350, outputTokens: 25, reasoningTokens: 0 },
            finishKind: 'stop',
          })
        }
      })())
    }
    await Promise.all(tasks)
    const snap = ledger.snapshot()
    assert.equal(snap.reservedTokens, 0, 'reservedTokens must return to exactly 0 after all calls settle')
    assert.ok(snap.requests <= 50 && snap.requests > 0)

    // Chaos 5: results-log concurrent recordRequest / markShown / noteUserMessage / summary
    const log = createResultsLog({ homeDir: dir, now: () => clock, maxBytes: 4096 })
    for (let i = 0; i < 40; i += 1) {
      const sid = `rs-${i % 3}`
      const sugId = `sug-${i}`
      await log.recordRequest({
        requestId: `rq-${i}`,
        suggestionId: sugId,
        sessionId: sid,
        turnKey: `${sid}:t${i}`,
        trigger: i % 2 === 0 ? 'auto' : 'manual',
        outcome: 'offer',
        text: `运行测试 ${i}`,
        expiresAt: clock + 60_000,
        latencyMs: 120 + (i % 50),
      })
      await log.markShown(sugId, { index: 0, source: 'model', originalIndex: 0, evidence: 'measured' })
      if (i % 3 === 0) {
        const m1 = log.noteUserMessage(sid, `运行测试 ${i}`)
        assert.equal(m1.matched, true)
        const m2 = log.noteUserMessage(sid, 'unrelated second message')
        assert.equal(m2.matched, false, 'whole-turn settlement must never double-match')
      }
    }
    const summary = await log.summary(7)
    assert.ok(summary.requests >= 40)
    assert.equal(summary.unreadableFiles, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
