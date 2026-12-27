// Wave 8B regression tests:
// - R4 Client P0-1..P0-4: caret-not-at-end fail-closed, leading-space partial chunk & URL colon protection,
//   baseline/anchor/scroll caret measurement, NBSP normalization
// - R4 Client P1-1..P1-7 & 100x UX: case- & punctuation-tolerant prefix continuation, Alt+\ & Shift+Alt+\
//   cycling across prefix-matching candidates, synchronous notePartialInserted, abortable testRoute,
//   non-hijacking numeric blur, clean 9-locale keyPartial & keyPrev.
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, formatPartialShortcut, nmpPrefixMatches } from '../src/shared/config.js'
import { OPERATION_PREDICT, OPERATION_ROUTE_TEST, OPERATION_STATUS, RESULT_OFFER } from '../src/shared/protocol.js'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpAdoptPartialSuggestion, nmpAdoptSuggestion, nmpNextPartialChunk, nmpReadPlainInputText } from '../src/client/overlay.js'
import { lastCompletedTurnFromTimeline } from '../src/client/dom.js'
import { NMP_DICTIONARIES } from '../src/client/i18n.js'

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms))

function makeEnv(overrides = {}) {
  return {
    sessionId: 'sess-w8b',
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

test('Wave 8B P0-2 & 100x UX: nmpNextPartialChunk handles leading space on English continuation and protects URLs/line:col', () => {
  // Leading space from typing "Check" against "Check the unit tests and logs"
  assert.equal(nmpNextPartialChunk(' the unit tests and logs'), ' the ')
  assert.equal(nmpNextPartialChunk('unit tests and logs'), 'unit ')
  // Bare colon inside URL or line:42 must NOT split mid-token
  const urlChunk = nmpNextPartialChunk('访问 https://example.com 看结果')
  assert.equal(urlChunk.endsWith('https:'), false, `must not split URL at colon, got "${urlChunk}"`)
  const lineChunk = nmpNextPartialChunk('看下 line:42 的报错信息')
  assert.equal(lineChunk.endsWith('line:'), false, `must not split line:42 at colon, got "${lineChunk}"`)
})

test('Wave 8B 100x UX & P1-1: case/punctuation-tolerant prefix continuation & Alt+\\ / Shift+Alt+\\ cycling', async (t) => {
  assert.equal(nmpPrefixMatches('Run npm test', 'run '), true)
  assert.equal(nmpPrefixMatches('先跑回归，再看日志', '先跑回归,'), true)
  assert.equal(nmpPrefixMatches('Run', 'run'), false, 'full match has no remaining suffix')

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
            suggestionId: 'sug-w8b-1',
            text: 'Run npm run check',
            alternatives: ['Check git status', 'Run npm test -- --watch'],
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

  // Typing lowercase "run " matches "Run npm run check" and keeps suffix "npm run check"
  const envLower = makeEnv({ draft: 'run ', draftRev: 1 })
  runtime.sync(envLower)
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, 'run ')
  assert.equal(runtime.prepareAdoption(envLower)?.insertText, 'npm run check')

  // Alt+\ (predictNow) during continuation cycles strictly to matching candidate #2 ("Run npm test -- --watch"), skipping non-matching #1!
  const stepFwd = runtime.predictNow()
  assert.equal(stepFwd.ok, true)
  assert.equal(runtime.assistStore.getSnapshot().candidateIndex, 2)
  assert.equal(runtime.assistStore.getSnapshot().text, 'Run npm test -- --watch')

  // Shift+Alt+\ (stepPreviousCandidate) cycles cleanly back to candidate #0 without flicker!
  const stepBack = runtime.stepPreviousCandidate()
  assert.equal(stepBack, true)
  assert.equal(runtime.assistStore.getSnapshot().candidateIndex, 0)
  assert.equal(runtime.assistStore.getSnapshot().text, 'Run npm run check')
})

test('Wave 8B P1-2 & P1-3 & P1-6: Lexical NBSP adoption, synchronous notePartialInserted -> Tab, and abortable testRoute', async (t) => {
  let routeAborted = false
  const runtime = createClientRuntime({
    autoLoadConfig: false,
    timers: { setTimeout, clearTimeout },
    now: () => Date.now(),
    rpc: async (op, body, signal) => {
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
            suggestionId: 'sug-rapid-1',
            text: 'Run npm test',
            expiresAt: Date.now() + 60000,
          },
        }
      }
      if (op === OPERATION_ROUTE_TEST) {
        return new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => {
            routeAborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      return { ok: true, value: {} }
    },
  })
  t.after(() => runtime.dispose())
  await runtime.loadStatus()

  // Abortable testRoute propagates AbortSignal
  const aborter = new AbortController()
  const testPromise = runtime.testRoute({ modelMode: 'fixed', provider: 'mock', model: 'mock-1' }, aborter.signal)
  aborter.abort()
  const testRes = await testPromise
  assert.equal(routeAborted, true)
  assert.equal(testRes.ok, false)

  // Rapid Ctrl+ArrowRight -> immediate Tab before React useEffect sync, with Lexical NBSP (\u00A0) in DOM!
  runtime.sync(makeEnv({ running: true, turnId: 't0a0', completedEventSeq: 0 }))
  runtime.sync(makeEnv())
  await tick(30)
  let domText = ''
  let rev = 0
  const fakeInput = {
    isConnected: true,
    isContentEditable: true,
    get textContent() { return domText },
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
  const actions = {
    captureInsertion: () => ({ start: domText.length, end: domText.length, draftRev: rev }),
    insertText: (txt) => {
      // Simulate Lexical encoding trailing space as NBSP (\u00A0)!
      domText = `${domText}${txt}`.replace(/ $/u, '\u00A0')
      rev += 1
      return true
    },
  }
  assert.equal(nmpReadPlainInputText({ textContent: 'Run\u00A0' }), 'Run ')
  const partialOk = nmpAdoptPartialSuggestion({
    runtime,
    painted: runtime.assistStore.getSnapshot(),
    card: fakeCard,
    actions,
  })
  assert.equal(partialOk, true)
  assert.equal(domText, 'Run\u00A0')
  assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, 'Run ')
  // Immediate Tab WITHOUT calling runtime.sync() first!
  const tabOk = nmpAdoptSuggestion({
    runtime,
    painted: runtime.assistStore.getSnapshot(),
    card: fakeCard,
    actions,
    send: false,
  })
  assert.equal(tabOk, true)
  assert.equal(domText.replace(/\u00A0/gu, ' '), 'Run npm test')
})

test('Wave 8B P1-7: all 9 locales define clean settings.keyPartial & settings.keyPrev and formatPartialShortcut works', () => {
  assert.ok(['Ctrl+→', 'Option+→'].includes(formatPartialShortcut()))
  for (const [lang, dict] of Object.entries(NMP_DICTIONARIES)) {
    assert.ok(typeof dict['settings.keyPartial'] === 'string' && dict['settings.keyPartial'].length > 0, `${lang} missing settings.keyPartial`)
    assert.ok(typeof dict['settings.keyPrev'] === 'string' && dict['settings.keyPrev'].length > 0, `${lang} missing settings.keyPrev`)
    assert.equal(/^(?:for |para |pour |für |で)/iu.test(dict['settings.keyPrev']), false, `${lang} keyPrev has broken leading preposition: ${dict['settings.keyPrev']}`)
  }
})

test('Wave 8B DSH 0.4+ compat: lastCompletedTurnFromTimeline extracts completed turn from ChatSnapshot timeline and rejects open/error/interrupted/trailing-user turns', () => {
  const makeTimeline = ({ status = 'closed', reason = 'completed', closingStatus = 'settled', assistantSeq = 16, endSeq = 17, text = 'Done.' } = {}) => ({
    turnOrder: [1],
    turns: new Map([[1, {
      turn: 1,
      status,
      end: { type: 'turn/end', seq: endSeq, data: { turn: 1, reason: { kind: reason } } },
      steps: [],
      data: new Map([['turn-tail', {
        turn: 1,
        seq: endSeq,
        closing: { status: closingStatus, blocks: [{ kind: 'text', text }], finalNode: { seq: assistantSeq } },
      }]]),
    }]]),
  })
  assert.deepEqual(lastCompletedTurnFromTimeline(makeTimeline(), [], null), {
    turn: 1,
    assistantSeq: 16,
    completedEventSeq: 17,
    text: 'Done.',
  })
  assert.equal(lastCompletedTurnFromTimeline(makeTimeline({ status: 'open' }), [], null), null)
  assert.equal(lastCompletedTurnFromTimeline(makeTimeline({ reason: 'error' }), [], null), null)
  assert.equal(lastCompletedTurnFromTimeline(makeTimeline({ closingStatus: 'interrupted' }), [], null), null)
  assert.equal(lastCompletedTurnFromTimeline(makeTimeline({ text: '   ' }), [], null), null)
  // Trailing user node after turn/end rejects stale turn
  const trailingNodes = new Map([['u2', { kind: 'user', anchorSeq: 18 }]])
  assert.equal(lastCompletedTurnFromTimeline(makeTimeline(), ['u2'], trailingNodes), null)
})
