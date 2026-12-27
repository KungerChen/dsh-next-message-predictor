import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpNextPartialChunk } from '../src/client/overlay.js'
import { compactJsChunk } from '../scripts/build-client.mjs'
import { createSessionState } from '../src/host/session-state.js'
import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import {
  OPERATION_ACCEPTED,
  OPERATION_DISMISS,
  OPERATION_OUTCOME,
  OPERATION_PREDICT,
  OPERATION_SESSION_PAUSE,
  OPERATION_SESSION_STATE,
  OPERATION_STATUS,
  SOURCE_MODEL,
  SOURCE_PINNED,
  sessionTurnIdentity,
} from '../src/shared/protocol.js'

const FIXED_NOW = Date.parse('2026-12-27T12:00:00.000Z')

function makeEnv(overrides = {}) {
  return {
    sessionId: 's1',
    turnId: 't1a1',
    completedEventSeq: 2,
    branchEpoch: 'v1',
    contextRevision: '2:1',
    running: false,
    hasFinalText: true,
    sessionBlank: false,
    sessionRemoved: false,
    awaitingFirstTurn: false,
    canEdit: true,
    canManageSession: true,
    draft: '',
    draftRev: 1,
    occurrencesCount: 0,
    attachmentCount: 0,
    claimed: false,
    phase: 'plain',
    queuedCount: 0,
    composing: false,
    pendingInteraction: false,
    menuOpen: false,
    windowVisible: true,
    windowFocused: true,
    focused: true,
    inputMissing: false,
    ...overrides,
  }
}

test('Wave 15A P0/P1-1: Ctrl+Z post-adopt resurrection survives real Host requireSessionState coordination with zero RPC and strict zero-send', async () => {
  let clock = FIXED_NOW
  const sessionState = createSessionState({ now: () => clock })
  const rpcCalls = []
  let offerSeq = 0

  const runtime = createClientRuntime({
    requireSessionState: true,
    now: () => clock,
    rpc: async (operation, payload) => {
      rpcCalls.push({ operation, payload })
      if (operation === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, sendOnTab: true, manualOnly: true },
            configRevision: 7,
            configErrors: [],
            capabilities: { connectionFetch: true, sessionState: true, sendClaim: true },
          },
        }
      }
      if (operation === OPERATION_SESSION_STATE) {
        const snap = sessionState.snapshot(payload.sessionId, payload.anchor ? sessionTurnIdentity(payload.anchor) : undefined)
        return { ok: true, value: snap }
      }
      if (operation === OPERATION_PREDICT) {
        offerSeq += 1
        const turn = sessionTurnIdentity(payload.anchor)
        const snap = sessionState.snapshot(payload.anchor.sessionId, turn)
        const result = {
          kind: 'offer',
          suggestionId: `sug-${offerSeq}`,
          text: '跑一下测试',
          alternatives: ['看一下 diff', '检查构建产物'],
          local: [{ text: '继续', source: SOURCE_PINNED }],
          expiresAt: clock + 60000,
        }
        sessionState.registerOffer(result, payload.anchor.sessionId, turn, snap, payload.anchor, 7)
        return {
          schemaVersion: SCHEMA_VERSION,
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 7,
          sessionVersion: { hostId: snap.hostId, pauseRevision: snap.pauseRevision, turnRevision: snap.turnRevision },
          result,
        }
      }
      if (operation === OPERATION_ACCEPTED) {
        const res = sessionState.finishOffer(payload.suggestionId, payload.sessionId, 'accepted')
        return { ok: true, value: { sessionState: res?.sessionState, turn: res?.turn } }
      }
      if (operation === OPERATION_SESSION_PAUSE) {
        const turn = payload.anchor ? sessionTurnIdentity(payload.anchor) : undefined
        const res = sessionState.changePause(payload.sessionId, turn, payload.paused, payload.expectedHostId, payload.expectedPauseRevision)
        return { ok: true, value: res.state }
      }
      return { ok: true, value: {} }
    },
  })

  await runtime.loadStatus()
  const envEmpty = makeEnv({ draft: '', draftRev: 1 })
  runtime.sync(envEmpty)
  await new Promise((r) => setTimeout(r, 15))

  // 1) Manual predict -> offer with 4 candidates
  const predRes = runtime.predictNow()
  assert.equal(predRes.ok, true)
  await new Promise((r) => setTimeout(r, 15))
  const offered = runtime.assistStore.getSnapshot()
  assert.equal(offered.status, 'offered')
  assert.equal(offered.text, '跑一下测试')
  assert.equal(offered.candidates.length, 4)

  // 2) Draft-only accept (Tab when not sent, or ArrowRight) -> Host records terminal='accepted'
  const prep = runtime.prepareAdoption(envEmpty)
  assert.ok(prep)
  runtime.markAccepted(prep)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(runtime.sessionStore.getSnapshot().terminal, 'accepted', 'Host must have committed terminal=accepted')

  // Simulate composer holding the inserted draft before Ctrl+Z
  runtime.sync(makeEnv({ draft: '跑一下测试', draftRev: 2 }))
  const rpcCountBeforeUndo = rpcCalls.length

  // 3) User presses Ctrl+Z -> draft returns to empty within 10s
  clock += 1200
  const envAfterUndo = makeEnv({ draft: '', draftRev: 3 })
  runtime.sync(envAfterUndo)

  const resurrected = runtime.assistStore.getSnapshot()
  assert.equal(resurrected.status, 'offered', 'must resurrect even when Host terminal === accepted')
  assert.equal(resurrected.restoredAfterUndo, true)
  assert.ok(resurrected.suggestionId.startsWith('local-undo:'))
  assert.equal(resurrected.text, '看一下 diff', 'must advance to next candidate')
  assert.equal(runtime.canDisplayOffer(envAfterUndo), true, 'displayBlocker must allow local-undo offer')

  // 4) Subsequent Host poll (terminal='accepted', same hostId/pauseRevision) must NOT wipe local-undo offer
  await runtime.refreshSessionState()
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().suggestionId, resurrected.suggestionId)

  // 5) Zero-RPC cycling, zero-send claimSend, zero-RPC re-adoption!
  const beforeLocalActions = rpcCalls.filter((c) => c.operation !== OPERATION_SESSION_STATE).length
  assert.equal(runtime.canOfferAnother(), true)
  assert.equal(runtime.nextAnotherMode(), 'local')
  const cyc = runtime.predictNow()
  assert.deepEqual(cyc, { ok: true, local: true })
  assert.equal(runtime.assistStore.getSnapshot().text, '检查构建产物')
  assert.equal(await runtime.claimSend(runtime.assistStore.getSnapshot(), new AbortController().signal), 'send-unavailable')
  runtime.noteShown()
  const prepUndo = runtime.prepareAdoption(envAfterUndo)
  assert.ok(prepUndo)
  assert.equal(prepUndo.text, '检查构建产物')
  runtime.markAccepted(prepUndo)
  assert.equal(
    rpcCalls.filter((c) => c.operation !== OPERATION_SESSION_STATE).length,
    beforeLocalActions,
    'local-undo cycling/shown/re-accept must emit ZERO Host RPCs',
  )

  // 6) Second Ctrl+Z after re-accepting cycles to candidate #4, then session pause MUST invalidate it
  runtime.sync(makeEnv({ draft: '检查构建产物', draftRev: 4 }))
  clock += 500
  runtime.sync(makeEnv({ draft: '', draftRev: 5 }))
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, '继续')

  await runtime.toggleSessionPause('s1')
  assert.equal(runtime.assistStore.getSnapshot().status, 'paused', 'session pause must immediately clear local-undo offer')

  // 7) Deleting unrelated edited text must NOT trigger resurrection
  await runtime.toggleSessionPause('s1')
  assert.equal(rpcCalls.filter((c) => c.operation === OPERATION_OUTCOME).length, 0)
  runtime.dispose()
})

test('Wave 15A P1-1b: unrelated draft deletion does not resurrect lastAcceptedOffer, and dismissCurrent passes index & source', async () => {
  let clock = FIXED_NOW
  const rpcCalls = []
  const runtime = createClientRuntime({
    requireSessionState: false,
    now: () => clock,
    rpc: async (operation, payload) => {
      rpcCalls.push({ operation, payload })
      if (operation === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: true },
            configRevision: 1,
            configErrors: [],
            capabilities: { connectionFetch: true },
          },
        }
      }
      if (operation === OPERATION_PREDICT) {
        return {
          schemaVersion: SCHEMA_VERSION,
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 1,
          result: {
            kind: 'offer',
            suggestionId: 'sug-d1',
            text: '第一条',
            alternatives: ['第二条'],
            local: [{ text: '固定短语', source: SOURCE_PINNED }],
            expiresAt: clock + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()
  const env = makeEnv()
  runtime.sync(env)
  runtime.predictNow()
  await new Promise((r) => setTimeout(r, 15))
  // Step to index 2 (pinned) and dismiss -> must carry { index: 2, source: 'pinned' }
  assert.equal(runtime.selectCandidateIndex(2), true)
  assert.equal(runtime.dismissCurrent(env), true)
  const dismissCall = rpcCalls.find((c) => c.operation === OPERATION_DISMISS)
  assert.ok(dismissCall)
  assert.equal(dismissCall.payload.index, 2)
  assert.equal(dismissCall.payload.source, SOURCE_PINNED)

  // Now predict again, accept '第一条', replace draft with unrelated text, then clear -> must NOT resurrect
  runtime.predictNow()
  await new Promise((r) => setTimeout(r, 15))
  const prep = runtime.prepareAdoption(env)
  assert.ok(prep)
  runtime.markAccepted(prep)
  runtime.sync(makeEnv({ draft: '完全不相关的新内容', draftRev: 2 }))
  clock += 500
  runtime.sync(makeEnv({ draft: '', draftRev: 3 }))
  assert.notEqual(runtime.assistStore.getSnapshot().status, 'offered', 'unrelated draft deletion must not resurrect accepted offer')
  runtime.dispose()
})

test('Wave 15A P1-3: compactJsChunk preserves Unicode identifiers, private fields, object literal division, and post-block regexes', () => {
  const snippet = `
    // comment before unicode ident
    const café = 10
    const r1 = café / 2 // division after unicode ident
    class Box {
      #in = 8
      calc() {
        return this.#in / 2 /* division after private keyword field */
      }
    }
    const r2 = new Box().calc()
    const r3 = { valueOf() { return 6 } } / 2 // division after object literal
    let r4 = false
    if (r1 === 5) {
      r4 = true
    }
    const r5 = /abc/.test('zabc')
    return { r1, r2, r3, r4, r5 }
  `
  const compacted = compactJsChunk(snippet)
  assert.ok(!compacted.includes('comment before unicode'), 'line comments must be stripped')
  assert.ok(!compacted.includes('division after private'), 'block comments must be stripped')
  const result = new Function(compacted)()
  assert.deepEqual(result, { r1: 5, r2: 4, r3: 3, r4: true, r5: true })
})

test('Wave 15A P2-6: nmpNextPartialChunk absorbs trailing CJK punctuation instead of orphaning it', () => {
  const s = '运行全部单元测试，检查日志输出'
  const c1 = nmpNextPartialChunk(s)
  assert.ok(c1.endsWith('，'), `expected first chunk to absorb trailing CJK comma, got ${JSON.stringify(c1)}`)
  const rest = s.slice(c1.length)
  assert.ok(!rest.startsWith('，'), `remaining text must not start with orphaned punctuation: ${JSON.stringify(rest)}`)
})
