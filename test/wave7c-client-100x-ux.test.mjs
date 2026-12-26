// Wave 7C regression tests:
// - 100x UX: Type-ahead prefix continuation (current & alternate candidate), multi-step Ctrl+ArrowRight,
//   strict zero-send on partial/continuation adoption, Intl.Segmenter identifier-safe chunking
// - R3 Client P1/P2: peekHostCache hit-latch ordering & freshness, scheduleAuto window-inactive recovery,
//   predictNow overriding triggerDelayMs auto-wait, transport retry tolerating empty-draft draftRev bump.
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import {
  OPERATION_PREDICT,
  OPERATION_SESSION_STATE,
  OPERATION_STATUS,
  RESULT_OFFER,
} from '../src/shared/protocol.js'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpNextPartialChunk, nmpAdoptSuggestion, nmpAdoptPartialSuggestion } from '../src/client/overlay.js'

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms))

function makeEnv(overrides = {}) {
  return {
    sessionId: 'sess-ux',
    branchEpoch: 'v1',
    turnId: 't1a2',
    completedEventSeq: 3,
    contextRevision: '1:2',
    running: false,
    hasFinalText: true,
    sessionBlank: false,
    sessionRemoved: false,
    awaitingFirstTurn: false,
    canEdit: true,
    phase: 'plain',
    draft: '',
    draftRev: 0,
    occurrencesCount: 0,
    attachmentCount: 0,
    queuedCount: 0,
    claimed: false,
    composing: false,
    pendingInteraction: false,
    menuOpen: false,
    windowVisible: true,
    windowFocused: true,
    focused: true,
    ...overrides,
  }
}

test('Wave 7C 100x UX: type-ahead prefix continuation keeps suffix alive, switches to matching candidate, restores on backspace, and enforces zero-send', async (t) => {
  const runtime = createClientRuntime({
    autoLoadConfig: false,
    timers: { setTimeout, clearTimeout },
    now: () => Date.now(),
    rpc: async (op, body) => {
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 5, sendOnTab: true },
            configRevision: 1,
            capabilities: { connectionFetch: true, sessionState: false, sendClaim: true },
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        return {
          requestId: body.requestId,
          anchor: body.anchor,
          configRevision: 1,
          result: {
            kind: RESULT_OFFER,
            suggestionId: 'sug-prefix-1',
            text: '先跑回归测试，再提交代码',
            alternatives: ['查看 git diff 再决定'],
            expiresAt: Date.now() + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()

  runtime.sync(makeEnv({ running: true, turnId: 't0a0', completedEventSeq: 0 }))
  runtime.sync(makeEnv())
  await tick(30)
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, '先跑回归测试，再提交代码')

  // 1. User types matching prefix "先跑" -> stays offered in continuation mode!
  const envPrefix = makeEnv({ draft: '先跑', draftRev: 1 })
  runtime.sync(envPrefix)
  const snap1 = runtime.assistStore.getSnapshot()
  assert.equal(snap1.status, 'offered')
  assert.equal(snap1.matchedPrefix, '先跑')
  // Guard against React #185 render loops: repeated sync() with unchanged continuation env must emit 0 notifications!
  let assistNotifyCount = 0
  const unsubAssist = runtime.assistStore.subscribe(() => { assistNotifyCount += 1 })
  runtime.sync(makeEnv({ draft: '先跑', draftRev: 1 }))
  runtime.sync(makeEnv({ draft: '先跑', draftRev: 1 }))
  unsubAssist()
  assert.equal(assistNotifyCount, 0, 'idempotent sync during prefix continuation must not notify assistStore')
  const adopt1 = runtime.prepareAdoption(envPrefix)
  assert.ok(adopt1)
  assert.equal(adopt1.insertText, '回归测试，再提交代码')
  assert.equal(adopt1.partial, true)

  // 2. User clears and types prefix of Candidate #2 ("查看") -> seamlessly switches to Candidate #2!
  runtime.sync(makeEnv({ draft: '', draftRev: 2 }))
  const envCand2 = makeEnv({ draft: '查看', draftRev: 3 })
  runtime.sync(envCand2)
  const snap2 = runtime.assistStore.getSnapshot()
  assert.equal(snap2.status, 'offered')
  assert.equal(snap2.candidateIndex, 1)
  assert.equal(snap2.text, '查看 git diff 再决定')
  assert.equal(snap2.matchedPrefix, '查看')

  // 3. User diverges ("完全无关") -> suppresses cleanly; backspacing back to "查看" seamlessly restores!
  runtime.sync(makeEnv({ draft: '完全无关', draftRev: 4 }))
  assert.equal(runtime.assistStore.getSnapshot().status, 'suppressed')
  runtime.sync(makeEnv({ draft: '查看', draftRev: 5 }))
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, '查看')

  // 4. Strict zero-send invariant: even with send:true, continuation adoption NEVER calls submit()!
  let submitted = false
  let insertedText = ''
  const fakeInput = {
    isConnected: true,
    isContentEditable: true,
    textContent: '查看',
    getAttribute: (a) => (a === 'data-phase' ? 'plain' : null),
    querySelector: () => null,
    contains: () => true,
  }
  const origDoc = globalThis.document
  globalThis.document = {
    activeElement: fakeInput,
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelectorAll: () => [],
  }
  t.after(() => { globalThis.document = origDoc })
  const fakeCard = {
    querySelector: (sel) => (sel === '[data-composer-input]' ? fakeInput : null),
    querySelectorAll: () => [],
  }
  const ok = nmpAdoptSuggestion({
    runtime,
    painted: runtime.assistStore.getSnapshot(),
    card: fakeCard,
    send: true,
    actions: {
      captureInsertion: () => ({ start: 2, end: 2, draftRev: 5 }),
      insertText: (txt) => { insertedText = txt; return true },
      submit: () => { submitted = true },
    },
  })
  assert.equal(ok, true)
  assert.equal(insertedText, ' git diff 再决定')
  assert.equal(submitted, false, 'continuation adoption MUST NEVER submit even when sendOnTab is true')
})

test('Wave 7C 100x UX: nmpNextPartialChunk keeps code identifiers intact and multi-step partial adoption does not close turn early', async (t) => {
  const chunk = nmpNextPartialChunk('检查 config.js 的错误')
  assert.equal(chunk.includes('config.js') || !chunk.includes('con'), true, `must never split config.js mid-word (got "${chunk}")`)

  const runtime = createClientRuntime({
    autoLoadConfig: false,
    timers: { setTimeout, clearTimeout },
    now: () => Date.now(),
    rpc: async (op, body) => {
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 5 },
            configRevision: 1,
            capabilities: { connectionFetch: true, sessionState: false },
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        return {
          requestId: body.requestId,
          anchor: body.anchor,
          configRevision: 1,
          result: {
            kind: RESULT_OFFER,
            suggestionId: 'sug-step-1',
            text: '先跑回归测试，再提交代码',
            expiresAt: Date.now() + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()
  runtime.sync(makeEnv({ running: true, turnId: 't0a0', completedEventSeq: 0 }))
  runtime.sync(makeEnv())
  await tick(30)

  const fakeInput = {
    isConnected: true,
    isContentEditable: true,
    textContent: '',
    getAttribute: (a) => (a === 'data-phase' ? 'plain' : null),
    querySelector: () => null,
    contains: () => true,
  }
  const origDoc = globalThis.document
  globalThis.document = {
    activeElement: fakeInput,
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelectorAll: () => [],
  }
  t.after(() => { globalThis.document = origDoc })
  const fakeCard = {
    querySelector: (sel) => (sel === '[data-composer-input]' ? fakeInput : null),
    querySelectorAll: () => [],
  }

  let inserted = ''
  const step1 = nmpAdoptPartialSuggestion({
    runtime,
    painted: runtime.assistStore.getSnapshot(),
    card: fakeCard,
    actions: {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: (txt) => { inserted += txt; fakeInput.textContent = inserted; return true },
    },
  })
  assert.equal(step1, true)
  assert.equal(inserted, '先跑回归测试，')
  // Turn MUST NOT be marked accepted yet!
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')

  // Sync updated draft -> continuation mode exposes remaining suffix "再提交代码"
  runtime.sync(makeEnv({ draft: inserted, draftRev: 1 }))
  assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, '先跑回归测试，')

  // Second Ctrl+ArrowRight takes the final chunk -> marks turn accepted!
  const step2 = nmpAdoptPartialSuggestion({
    runtime,
    painted: runtime.assistStore.getSnapshot(),
    card: fakeCard,
    actions: {
      captureInsertion: () => ({ start: inserted.length, end: inserted.length, draftRev: 1 }),
      insertText: (txt) => { inserted += txt; fakeInput.textContent = inserted; return true },
    },
  })
  assert.equal(step2, true)
  assert.equal(inserted, '先跑回归测试，再提交代码')
  assert.equal(runtime.assistStore.getSnapshot().status, 'accepted')
})

test('Wave 7C R3 Client P1/P2: peekHostCache does not poison on transient blur, scheduleAuto recovers from window-inactive, predictNow overrides auto-wait', async (t) => {
  let peekCalls = 0
  let resolvePeek = null
  let manualCalls = 0
  let autoCalls = 0
  const runtime = createClientRuntime({
    autoLoadConfig: false,
    timers: { setTimeout, clearTimeout },
    now: () => Date.now(),
    rpc: async (op, body) => {
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 800 },
            configRevision: 1,
            capabilities: { connectionFetch: true, sessionState: false, cachePeek: true },
          },
        }
      }
      if (op === OPERATION_PREDICT && body.cacheOnly) {
        peekCalls += 1
        if (peekCalls === 1) {
          return new Promise((resolve) => {
            resolvePeek = () => resolve({
              requestId: body.requestId,
              anchor: body.anchor,
              configRevision: 1,
              result: {
                kind: RESULT_OFFER,
                suggestionId: 'sug-peek-ok',
                text: '后台缓存建议',
                expiresAt: Date.now() + 60000,
              },
            })
          })
        }
        return {
          requestId: body.requestId,
          anchor: body.anchor,
          configRevision: 1,
          result: {
            kind: RESULT_OFFER,
            suggestionId: 'sug-peek-ok',
            text: '后台缓存建议',
            expiresAt: Date.now() + 60000,
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        if (body.trigger === 'manual') manualCalls += 1
        else autoCalls += 1
        return {
          requestId: body.requestId,
          anchor: body.anchor,
          configRevision: 1,
          result: {
            kind: RESULT_OFFER,
            suggestionId: `sug-${body.trigger}`,
            text: `${body.trigger} 建议`,
            expiresAt: Date.now() + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()

  // 1. peekHostCache returns while window is blurred -> MUST NOT latch 'hit'; re-peeks when focus returns!
  runtime.sync(makeEnv({ sessionId: 'sess-peek' }))
  await tick(10)
  assert.equal(peekCalls, 1)
  runtime.sync(makeEnv({ sessionId: 'sess-peek', windowFocused: false }))
  resolvePeek()
  await tick(15)
  assert.notEqual(runtime.assistStore.getSnapshot().status, 'offered')
  runtime.sync(makeEnv({ sessionId: 'sess-peek', windowFocused: true }))
  await tick(20)
  assert.equal(peekCalls, 2, 'failed-to-paint peek must not poison cachePeekedAnchors')
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, '后台缓存建议')

  // 2. predictNow() during triggerDelayMs auto-wait (800ms) cancels auto timer and runs immediately!
  runtime.sync(makeEnv({ sessionId: 'sess-wait', running: true, turnId: 't0a0', completedEventSeq: 0 }))
  runtime.sync(makeEnv({ sessionId: 'sess-wait', running: false, turnId: 't1a2', completedEventSeq: 3 }))
  assert.equal(runtime.assistStore.getSnapshot().status, 'waiting')
  const manualRes = runtime.predictNow()
  assert.equal(manualRes.ok, true, 'predictNow during auto-delay wait must dispatch immediately')
  await tick(20)
  assert.equal(manualCalls, 1)
  assert.equal(autoCalls, 0)
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, 'manual 建议')
})
