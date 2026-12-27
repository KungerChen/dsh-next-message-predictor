// Wave 9B regression tests:
// - R5 P0-1: selectChatTurnKey observes in-place DSH 0.4+ turn-tail mutations while staying Object.is-stable during streaming
// - R5 P1-1: lastCompletedTurnFromTimeline rejects missing reason.kind, turn-trigger tails, fractional-seq trailing users, null closing & interrupted steps
// - R5 P1-2: nmpNextPartialChunk glues ':' inside Intl.Segmenter for URLs and line:col
// - R5 P1-4 & P2-3: canOfferAnother/nextAnotherMode respect matchedPrefix; stepPreviousCandidate checks eligibility; applySessionSnapshot pauseChanged
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { lastCompletedTurnFromTimeline, parseChatTurnKey, selectChatTurnKey } from '../src/client/dom.js'
import { nmpNextPartialChunk } from '../src/client/overlay.js'
import { createClientRuntime } from '../src/client/controller.js'

test('Wave 9B P0-1 & P1-1: selectChatTurnKey observes in-place DSH 0.4 turn-tail mutations and enforces strict timeline guards', () => {
  const turnData = new Map()
  const turnLoc = { turn: 1, status: 'open', end: null, data: turnData, steps: [] }
  const turns = new Map([[1, turnLoc]])
  const timeline = { turnOrder: [1], turns }
  const nodeStore = new Map([['u1', { kind: 'user', anchorSeq: 1 }]])
  const order = ['u1']

  // While streaming (open turn), repeated snapshots return identical primitive string -> 0 re-renders
  const snap1 = { timeline, order, nodes: nodeStore }
  const snap2 = { timeline, order, nodes: nodeStore }
  assert.equal(selectChatTurnKey(snap1), 'T:1:0:0:0')
  assert.equal(selectChatTurnKey(snap2), 'T:1:0:0:0')

  // In-place turn-tail mutation (same timeline & nodeStore references, new ChatSnapshot wrapper)
  turnLoc.status = 'closed'
  turnLoc.end = { seq: 5, data: { reason: { kind: 'completed' } } }
  turnData.set('turn-tail', {
    closing: { status: 'complete', blocks: [{ kind: 'text', text: 'Done!' }], finalNode: { seq: 4 } },
  })
  const snap3 = { timeline, order, nodes: nodeStore }
  const key3 = selectChatTurnKey(snap3)
  assert.equal(key3, 'T:1:1:4:5')
  assert.deepEqual(parseChatTurnKey(key3), { mode: 'T', nodeCount: 1, candidate: { turn: 1, assistantSeq: 4, completedEventSeq: 5 } })

  // Missing reason.kind must fail closed
  const noReasonTurn = { ...turnLoc, end: { seq: 5, data: {} } }
  assert.equal(lastCompletedTurnFromTimeline({ turnOrder: [1], turns: new Map([[1, noReasonTurn]]) }, order, nodeStore), null)

  // Trailing turn-trigger node after completedEventSeq (even with fractional synthetic node after it) must reject
  const fractionalNodes = new Map([
    ['u1', { kind: 'user', anchorSeq: 1 }],
    ['trig', { kind: 'turn-trigger', anchorSeq: 6 }],
    ['synth', { kind: 'meta', anchorSeq: 4.9 }],
  ])
  assert.equal(
    lastCompletedTurnFromTimeline(timeline, ['u1', 'trig', 'synth'], fractionalNodes),
    null,
    'must not break early on fractional anchorSeq <= completedEventSeq before seeing turn-trigger',
  )

  // turn-tail with closing: null must NOT fall through to older step text
  const nullClosingData = new Map([['turn-tail', { closing: null }]])
  const stepMap = new Map([['assistant-step', { status: 'complete', blocks: [{ kind: 'text', text: 'old' }], finalNode: { seq: 2 } }]])
  const nullClosingTurn = { turn: 1, status: 'closed', end: { seq: 5, data: { reason: { kind: 'completed' } } }, data: nullClosingData, steps: [{ data: stepMap }] }
  assert.equal(lastCompletedTurnFromTimeline({ turnOrder: [1], turns: new Map([[1, nullClosingTurn]]) }, order, nodeStore), null)

  // steps fallback must stop (not skip) when latest step is interrupted
  const step1 = new Map([['assistant-step', { status: 'complete', blocks: [{ kind: 'text', text: 'early' }], finalNode: { seq: 2 } }]])
  const step2 = new Map([['assistant-step', { status: 'interrupted', blocks: [{ kind: 'text', text: 'cut' }], finalNode: { seq: 4 } }]])
  const interruptedTurn = { turn: 1, status: 'closed', end: { seq: 5, data: { reason: { kind: 'completed' } } }, data: new Map(), steps: [{ data: step1 }, { data: step2 }] }
  assert.equal(lastCompletedTurnFromTimeline({ turnOrder: [1], turns: new Map([[1, interruptedTurn]]) }, order, nodeStore), null)
})

test('Wave 9B P1-2: nmpNextPartialChunk keeps URLs and line:col intact inside Chinese mixed text', () => {
  const urlChunk = nmpNextPartialChunk('访问 https://example.com/api 看下结果')
  assert.ok(urlChunk.includes('https://example.com/api'), `URL should not split at colon: ${urlChunk}`)
  const lineColChunk = nmpNextPartialChunk('查看 line:42 的报错日志')
  assert.ok(lineColChunk.includes('line:42'), `line:42 should stay intact: ${lineColChunk}`)
  // Trailing newline must not be swallowed into chunk
  const nlChunk = nmpNextPartialChunk('run test\nsecond line')
  assert.equal(nlChunk.includes('\n'), false, `newline should not be swallowed: ${JSON.stringify(nlChunk)}`)
})

test('Wave 9B P1-4 & P2-3: canOfferAnother/nextAnotherMode respect matchedPrefix and stepPreviousCandidate enforces eligibility', async () => {
  const runtime = createClientRuntime({
    rpc: async (op, payload) => {
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: true },
            configRevision: 1,
            capabilities: { connectionFetch: true },
            version: '0.9.1',
          },
        }
      }
      if (op === 'predict') {
        return {
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: 1,
          result: {
            kind: 'offer',
            suggestionId: 's-w9b-1',
            text: 'Run npm test now',
            alternatives: ['Check git diff'],
            expiresAt: Date.now() + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()
  const baseEnv = {
    sessionId: 's1',
    turnId: 't1a2',
    completedEventSeq: 3,
    branchEpoch: 'v1',
    contextRevision: '2:2',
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
  }
  runtime.sync(baseEnv)
  runtime.predictNow()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.canOfferAnother(), true)
  assert.equal(runtime.nextAnotherMode(), 'local')

  // Typing "Run " matches ONLY 1 of 2 candidates -> canOfferAnother=false, nextAnotherMode='none'
  runtime.sync({ ...baseEnv, draft: 'Run ', draftRev: 2 })
  assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, 'Run ')
  assert.equal(runtime.canOfferAnother(), false)
  assert.equal(runtime.nextAnotherMode(), 'none')

  // Blurring window makes stepPreviousCandidate return false (eligibility enforced)
  runtime.sync({ ...baseEnv, draft: '', draftRev: 3, windowFocused: false })
  assert.equal(runtime.stepPreviousCandidate(), false)

  // DSH 0.4 noteLegacy digest accepted without throwing
  runtime.noteLegacy({ mode: 'T', nodeCount: 4, candidate: { turn: 1, assistantSeq: 2, completedEventSeq: 3 } })
  assert.equal(runtime.debugApi().legacy().mode, 'T')
  runtime.dispose()
})
