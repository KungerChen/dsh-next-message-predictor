import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpIsFullPreviewVisible, nmpNextPartialChunk } from '../src/client/overlay.js'
import { OPERATION_DISMISS, OPERATION_PREDICT, OPERATION_STATUS } from '../src/shared/protocol.js'

function makeEnv(overrides = {}) {
  return {
    sessionId: 'sess-A',
    branchEpoch: 'v1',
    turnId: 't1',
    completedEventSeq: 10,
    contextRevision: '10:10',
    draft: '',
    draftRev: 1,
    running: false,
    hasFinalText: true,
    canEdit: true,
    windowVisible: true,
    windowFocused: true,
    focused: true,
    phase: 'plain',
    ...overrides,
  }
}

test('Wave 5C P0-1 & P0-2: detachView preserves backgroundRequestedAnchors across React switch, and peekHostCache does not poison on abort/timeout', async () => {
  let peekCalls = 0
  let resolveFirstPredict
  const peekTimeouts = []
  const runtime = createClientRuntime({
    requireSessionState: false,
    rpc: async (op, payload, signal, timeoutMs) => {
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { enabled: true, manualOnly: false, triggerDelayMs: 0, timeoutMs: 8000 },
            configRevision: 11,
            capabilities: { connectionFetch: true, cachePeek: true },
            version: '0.9.1',
          },
        }
      }
      if (op === OPERATION_PREDICT && payload.cacheOnly) {
        peekCalls += 1
        peekTimeouts.push(timeoutMs)
        if (peekCalls === 1) throw new Error('timeout')
        return {
          ok: true,
          requestId: payload.requestId,
          configRevision: 11,
          anchor: payload.anchor,
          result: { kind: 'offer', suggestionId: 'bg-offer-1', text: '后台完成的建议', expiresAt: Date.now() + 60000 },
        }
      }
      if (op === OPERATION_PREDICT) {
        await new Promise((resolve) => {
          resolveFirstPredict = resolve
          signal?.addEventListener('abort', resolve, { once: true })
        })
        throw new Error('aborted')
      }
      return { ok: true, value: {} }
    },
  })

  try {
    await runtime.loadStatus()
    // 1. Session A starts manual prediction -> enters 'requesting'
    runtime.sync(makeEnv({ sessionId: 'sess-A', turnId: 't1', completedEventSeq: 10 }))
    runtime.predictNow()
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(runtime.assistStore.getSnapshot().status, 'requesting')

    // 2. React session switch: detachView('sess-A') runs BEFORE sync(envB)!
    runtime.detachView('sess-A')
    runtime.sync(makeEnv({ sessionId: 'sess-B', turnId: 'tb1', completedEventSeq: 2 }))
    await new Promise((r) => setTimeout(r, 15))

    // 3. Switch back to Session A -> peek after detachView gets extended timeout (>= 2500ms) because detachView saved backgroundRequestedAnchors!
    // Even though this peek throws 'timeout', it must NOT poison cachePeekedAnchors.
    peekTimeouts.length = 0
    peekCalls = 0
    runtime.detachView('sess-B')
    runtime.sync(makeEnv({ sessionId: 'sess-A', turnId: 't1', completedEventSeq: 10 }))
    await new Promise((r) => setTimeout(r, 25))
    assert.ok(peekTimeouts[0] >= 2500, `expected extended background peek timeout, got ${peekTimeouts[0]}`)

    // 4. Subsequent sync retries peek cleanly and hydrates the finished offer!
    runtime.sync(makeEnv({ sessionId: 'sess-A', turnId: 't1', completedEventSeq: 10, draftRev: 2 }))
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
    assert.equal(runtime.assistStore.getSnapshot().text, '后台完成的建议')
  } finally {
    resolveFirstPredict?.()
    runtime.dispose()
  }
})

test('Wave 5C P0-3 & P1-2 & P1-4 & P1-5: terminalWrite Esc cancel, runningSessions hydration survival, suspended offer survives switch, and history scroll preserves offer', async () => {
  let resolveDismiss
  let predictCount = 0
  const runtime = createClientRuntime({
    requireSessionState: false,
    rpc: async (op, payload) => {
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { enabled: true, manualOnly: false, triggerDelayMs: 0 },
            configRevision: 12,
            capabilities: { connectionFetch: true },
            version: '0.9.1',
          },
        }
      }
      if (op === OPERATION_DISMISS) {
        await new Promise((resolve) => { resolveDismiss = resolve })
        return { ok: true, value: { dismissed: true } }
      }
      if (op === OPERATION_PREDICT) {
        predictCount += 1
        return {
          ok: true,
          requestId: payload.requestId,
          configRevision: 12,
          anchor: payload.anchor,
          result: { kind: 'offer', suggestionId: `sug-${predictCount}`, text: `建议-${predictCount}`, expiresAt: Date.now() + 60000 },
        }
      }
      return { ok: true, value: {} }
    },
  })

  try {
    await runtime.loadStatus()
    // 1. runningSessions survives Frame 1 empty turnId hydration on return!
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: 't1', completedEventSeq: 2, running: true, hasFinalText: false }))
    runtime.detachView('sess-R')
    runtime.sync(makeEnv({ sessionId: 'sess-Other', turnId: 'o1', completedEventSeq: 1 }))
    runtime.detachView('sess-Other')
    // Frame 1 on return to sess-R: empty turnId while loading history
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: '', completedEventSeq: 0, hasFinalText: false }))
    // Frame 2: hydrated new completed turn t2 -> auto-predicts!
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: 't2', completedEventSeq: 5, contextRevision: '6:5' }))
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
    assert.equal(runtime.assistStore.getSnapshot().text, '建议-1')

    // 2. P1-5: scrolling up to load older history changes contextRevision ('6:5' -> '20:5') with same completedEventSeq=5 -> offer preserved!
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: 't2', completedEventSeq: 5, contextRevision: '20:5' }))
    assert.equal(runtime.assistStore.getSnapshot().status, 'offered')

    // 3. P1-4: typing suspends offer, clearing draft restores it AND deletes suppressedTurns so switching away & back preserves it!
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: 't2', completedEventSeq: 5, contextRevision: '20:5', draft: 'a', draftRev: 2 }))
    assert.equal(runtime.assistStore.getSnapshot().status, 'suppressed')
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: 't2', completedEventSeq: 5, contextRevision: '20:5', draft: '', draftRev: 3 }))
    assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
    runtime.detachView('sess-R')
    runtime.sync(makeEnv({ sessionId: 'sess-Other', turnId: 'o1', completedEventSeq: 1 }))
    runtime.detachView('sess-Other')
    runtime.sync(makeEnv({ sessionId: 'sess-R', turnId: 't2', completedEventSeq: 5, contextRevision: '20:5', draft: '', draftRev: 3 }))
    assert.equal(runtime.assistStore.getSnapshot().status, 'offered', 'restored suspended offer must survive subsequent session switch')

    // 4. P0-3: dismiss -> immediate predictNow enters 'waiting', blocks 2nd press, and Esc cancels cleanly!
    runtime.dismissCurrent(makeEnv({ sessionId: 'sess-R', turnId: 't2', completedEventSeq: 5, contextRevision: '20:5', draft: '', draftRev: 3 }))
    const pFirst = runtime.predictNow()
    assert.equal(pFirst.ok, true)
    assert.equal(runtime.assistStore.getSnapshot().status, 'waiting')
    const pDouble = runtime.predictNow()
    assert.equal(pDouble.ok, false)
    assert.equal(pDouble.reason, 'prediction-active')
    assert.equal(runtime.cancelInflight(), true, 'Esc must cancel terminalWrite-deferred predictNow')
    assert.equal(runtime.noticeStore.getSnapshot().kind, '')
    resolveDismiss?.()
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(predictCount, 1, 'cancelled deferred predictNow must not fire after dismiss finishes')
  } finally {
    resolveDismiss?.()
    runtime.dispose()
  }
})

test('Wave 5C 10x UX: nmpNextPartialChunk splits CJK clauses and English words cleanly; nmpIsFullPreviewVisible guards narrow width', () => {
  assert.equal(nmpNextPartialChunk('先跑一下测试，再提交代码'), '先跑一下测试，')
  assert.equal(nmpNextPartialChunk('run npm test and check coverage'), 'run ')
  assert.equal(nmpNextPartialChunk('继续'), '继续')
  assert.equal(nmpIsFullPreviewVisible({ isConnected: true, scrollHeight: 20, clientHeight: 20, scrollWidth: 30, clientWidth: 30 }), false, 'width < 48px must not qualify as full preview')
  assert.equal(nmpIsFullPreviewVisible({ isConnected: true, scrollHeight: 20, clientHeight: 20, scrollWidth: 100, clientWidth: 120 }), true)
})
