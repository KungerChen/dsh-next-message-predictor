// Wave 17C regression tests: Instant Context Engine v2 (10 rules),
// 1-click Deck pin + zero-text cross-reload toast, client FNV-1a frecency,
// Host RAM recentAcceptedByHash affinity & 9-locale starter macro packs.
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildInstantCandidates } from '../src/host/instant-candidates.js'
import { createClientRuntime } from '../src/client/controller.js'
import { createOverlayComponent } from '../src/client/overlay.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createSessionContextReader } from '../src/host/context-builder.js'
import { DEFAULT_CONFIG, PINNED_PHRASES_MAX, pinnedPhraseProblem } from '../src/shared/config.js'
import { NMP_LOCALE_ZH } from '../src/client/locales/zh.js'
import { NMP_LOCALE_EN } from '../src/client/locales/en.js'
import { NMP_LOCALE_JA } from '../src/client/locales/ja.js'
import { NMP_LOCALE_KO } from '../src/client/locales/ko.js'
import { NMP_LOCALE_ES } from '../src/client/locales/es.js'
import { NMP_LOCALE_FR } from '../src/client/locales/fr.js'
import { NMP_LOCALE_DE } from '../src/client/locales/de.js'
import { NMP_LOCALE_RU } from '../src/client/locales/ru.js'
import { NMP_LOCALE_PT } from '../src/client/locales/pt.js'

const ALL_LOCALES = {
  zh: NMP_LOCALE_ZH,
  en: NMP_LOCALE_EN,
  ja: NMP_LOCALE_JA,
  ko: NMP_LOCALE_KO,
  es: NMP_LOCALE_ES,
  fr: NMP_LOCALE_FR,
  de: NMP_LOCALE_DE,
  ru: NMP_LOCALE_RU,
  pt: NMP_LOCALE_PT,
}

test('Wave 17C: Instant Context Engine v2 rules 7-10 respect restrictions and high-impact safety', () => {
  // Rule 7: Multi-step plan progression
  const planNext = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    finalAssistantText: '第 1 步已完成，准备进入下一步。',
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.ok(planNext.includes('继续下一步'))

  // Rule 7 blocked when readonly/code restricted
  const planRo = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(['code', 'readonly']) },
    finalAssistantText: 'Step 1 done. Moving on.',
    conversationLanguage: 'en',
    maxCount: 4,
  })
  assert.equal(planRo.includes('Continue to the next step'), false)

  // Rule 8: Multi-file edit review summary
  const summary = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { fileWrites: 3, testRuns: 1, dirtyAfterLastTest: false, lastErrorUnresolved: false },
    conversationLanguage: 'en',
    maxCount: 4,
  })
  assert.ok(summary.includes('Summarize the changes made'))

  // Rule 9: Code block ending (no files written)
  const codeExplain = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable' },
    turnStats: { fileWrites: 0, testRuns: 0 },
    finalAssistantText: 'Here is the snippet:\n```js\nconst x = 1\n```',
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.ok(codeExplain.includes('解释一下这段代码逻辑'))

  // Rule 10: Ordinary non-high-impact follow-up question
  const ordinary = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', assistantAskingOrdinaryContinue: true, assistantAskingHighImpact: false },
    conversationLanguage: 'en',
    maxCount: 4,
  })
  assert.ok(ordinary.includes('Yes, go ahead'))

  // Rule 10 blocked when assistant asks high-impact approval
  const highImpact = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', assistantAskingOrdinaryContinue: true, assistantAskingHighImpact: true },
    finalAssistantText: '准备推送到远端。要继续吗？',
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.equal(highImpact.includes('好的，继续'), false)
})

test('Wave 17C: pinSuggestion validates, enforces full/duplicate guards & stores zero-text cross-reload toast', async () => {
  const sessionMap = new Map()
  const prevSession = globalThis.sessionStorage
  globalThis.sessionStorage = {
    getItem: (k) => sessionMap.get(k) ?? null,
    setItem: (k, v) => { sessionMap.set(k, String(v)) },
    removeItem: (k) => { sessionMap.delete(k) },
  }
  try {
    let savedPinned = ['existing phrase']
    const rpc = async (op, payload) => {
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, pinnedPhrases: savedPinned },
            configRevision: 1,
            capabilities: { connectionFetch: true, sessionState: false },
          },
        }
      }
      if (op === 'config.set') {
        savedPinned = payload.patch.pinnedPhrases
        return {
          ok: true,
          value: { config: { ...DEFAULT_CONFIG, enabled: true, pinnedPhrases: savedPinned }, configRevision: 2 },
        }
      }
      return { ok: true, value: {} }
    }
    const rt = createClientRuntime({ rpc, requireSessionState: false })
    await rt.loadStatus()

    // Duplicate refused
    const dup = await rt.pinSuggestion('existing phrase')
    assert.equal(dup.ok, false)
    assert.equal(dup.reason, 'already-pinned')

    // Valid pin writes config and zero-text toast
    const ok = await rt.pinSuggestion('Check edge cases now')
    assert.equal(ok.ok, true)
    assert.equal(ok.count, 2)
    const rawToast = sessionMap.get('nmp.pin-toast.v1')
    assert.ok(rawToast)
    assert.equal(rawToast.includes('Check edge cases now'), false)
    assert.deepEqual(JSON.parse(rawToast).count, 2)

    // Simulated reload picks up toast once and removes it
    const rtReload = createClientRuntime({ rpc, requireSessionState: false })
    assert.equal(rtReload.noticeStore.getSnapshot().kind, 'pin-feedback')
    assert.equal(rtReload.noticeStore.getSnapshot().count, 2)
    assert.equal(sessionMap.has('nmp.pin-toast.v1'), false)

    // Full list refused
    savedPinned = Array.from({ length: PINNED_PHRASES_MAX }, (_, i) => `item ${i}`)
    await rtReload.loadStatus(undefined, true)
    const full = await rtReload.pinSuggestion('one more item')
    assert.equal(full.ok, false)
    assert.equal(full.reason, 'pinned-full')

    rt.dispose()
    rtReload.dispose()
  } finally {
    if (prevSession === undefined) delete globalThis.sessionStorage
    else globalThis.sessionStorage = prevSession
  }
})

test('Wave 17C: client FNV-1a frecency upgrades legacy numbers and ranks frequent phrases ahead', async () => {
  const localMap = new Map()
  const prevLocal = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (k) => localMap.get(k) ?? null,
    setItem: (k, v) => { localMap.set(k, String(v)) },
    removeItem: (k) => { localMap.delete(k) },
  }
  try {
    let clock = 1_700_000_000_000
    const hash = (s) => {
      let h = 0x811c9dc5
      for (let i = 0; i < s.length; i += 1) {
        h ^= s.charCodeAt(i)
        h = Math.imul(h, 0x01000193)
      }
      return (h >>> 0).toString(36)
    }
    // Seed legacy numeric timestamp for 'check recent' (newer) and { c: 5, t: older } for 'check frequent'.
    localMap.set('nmp.local-recency.v1', JSON.stringify({
      [hash('check recent')]: clock - 1000,
      [hash('check frequent')]: { c: 5, t: clock - 86400000 },
    }))
    const rt = createClientRuntime({
      now: () => clock,
      requireSessionState: false,
      rpc: async (op) => op === 'status'
        ? {
            ok: true,
            value: {
              config: { ...DEFAULT_CONFIG, enabled: true, pinnedPhrases: ['check recent', 'check frequent'] },
              configRevision: 1,
              capabilities: { connectionFetch: true, sessionState: false },
            },
          }
        : { ok: true, value: {} },
    })
    await rt.loadStatus()
    rt.sync({
      sessionId: 's-frec',
      branchEpoch: 'v1',
      turnId: '',
      completedEventSeq: 0,
      contextRevision: '0:0',
      running: false,
      hasFinalText: false,
      sessionBlank: true,
      sessionRemoved: false,
      awaitingFirstTurn: false,
      canEdit: true,
      canManageSession: true,
      draft: '',
      draftRev: 0,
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
    })
    const res = rt.predictNow()
    assert.equal(res.ok, true)
    assert.equal(rt.assistStore.getSnapshot().candidates[0], 'check frequent')
    rt.dispose()
  } finally {
    if (prevLocal === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevLocal
  }
})

test('Wave 17C: Host recentAcceptedByHash affinity boosts accepted phrase in localPhrases', async () => {
  const session = { id: 's-aff', seq: 10 }
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', seq: 3, data: { turn: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'done' }] } } },
    { type: 'turn/end', seq: 4, time: Date.now() - 100, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const reader = createSessionContextReader({
    getSession: () => session,
    getSessionQuery: () => ({
      readSurface: async () => ({ events, capturedThroughSeq: 4, inheritedEventCount: 0 }),
      readSession: async () => ({ events }),
    }),
  })
  for (const ev of events) reader.noteEvent(session, ev)
  const svc = createPredictorService({
    config: {
      ...DEFAULT_CONFIG,
      enabled: true,
      modelMode: 'fixed',
      provider: 'fixed-test',
      fakeSuggestion: '主建议',
      pinnedPhrases: ['alpha phrase', 'beta phrase'],
    },
    adapter: {
      capabilities: () => ({ connectionFetch: true, sessionStore: true }),
      sendClaimAvailable: () => false,
      readSessionState: async () => ({ running: false, pendingInput: [], queue: [], cursor: 4 }),
      sessionKnown: () => true,
    },
    contextReader: reader,
  })
  const anchor = { sessionId: 's-aff', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '1:3' }
  const rev = (await svc.handle({ operation: 'status' })).body.value.configRevision
  const st = (await svc.handle({ operation: 'session.state', schemaVersion: 1, sessionId: 's-aff', anchor })).body.value
  const p1 = await svc.handle({
    schemaVersion: 1,
    operation: 'predict',
    requestId: 'r-aff-1',
    viewId: 'v1',
    anchor,
    expectedConfigRevision: rev,
    sessionVersion: { hostId: st.hostId, pauseRevision: st.pauseRevision, turnRevision: st.turnRevision },
    trigger: 'auto',
  })
  assert.equal(p1.body.result.local[0].text, 'alpha phrase')
  assert.equal(p1.body.result.local[1].text, 'beta phrase')

  // Accept 'beta phrase' (index 2 in full ring: [model, alpha, beta]).
  await svc.handle({
    schemaVersion: 1,
    operation: 'accepted',
    suggestionId: p1.body.result.suggestionId,
    sessionId: 's-aff',
    index: 2,
    source: 'pinned',
  })

  // Append Turn 2 -> fresh turn sees 'beta phrase' boosted ahead of 'alpha phrase' via Host RAM affinity!
  const turn2 = [
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'user/message', seq: 6, data: { turn: 2, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] } },
    { type: 'assistant/message', seq: 7, data: { turn: 2, message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'turn/end', seq: 8, time: Date.now() - 50, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  events.push(...turn2)
  for (const ev of turn2) reader.noteEvent(session, ev)
  const anchor2 = { sessionId: 's-aff', branchEpoch: 'v1', turnId: 't2a7', completedEventSeq: 8, contextRevision: '2:7' }
  const st2 = (await svc.handle({ operation: 'session.state', schemaVersion: 1, sessionId: 's-aff', anchor: anchor2 })).body.value
  const p2 = await svc.handle({
    schemaVersion: 1,
    operation: 'predict',
    requestId: 'r-aff-2',
    viewId: 'v1',
    anchor: anchor2,
    expectedConfigRevision: rev,
    sessionVersion: { hostId: st2.hostId, pauseRevision: st2.pauseRevision, turnRevision: st2.turnRevision },
    trigger: 'auto',
  })
  assert.equal(p2.body.result.kind, 'offer')
  assert.equal(p2.body.result.local[0].text, 'beta phrase')
  svc.dispose()
})

test('Wave 17C: all 9 locales starter macro packs pass pinnedPhraseProblem', () => {
  const keys = Object.keys(ALL_LOCALES.zh)
  for (const [id, dict] of Object.entries(ALL_LOCALES)) {
    assert.deepEqual(Object.keys(dict), keys, `locale key order mismatch in ${id}`)
    for (const packKey of ['settings.pinnedPackDevItems', 'settings.pinnedPackReviewItems']) {
      const items = dict[packKey].split('|').map((s) => s.trim())
      assert.ok(items.length >= 2, `${id}.${packKey} should have >=2 items`)
      const seen = []
      for (const item of items) {
        const problem = pinnedPhraseProblem(item, seen)
        assert.equal(problem, '', `${id}.${packKey} item "${item}" failed pinnedPhraseProblem: ${problem}`)
        seen.push(item)
      }
    }
  }
})

test('Wave 17D: NextMessageGhostOverlay executes synchronously with zero TDZ / ReferenceError', () => {
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
  const rt = createClientRuntime({ rpc: async () => ({ ok: true, value: {} }), requireSessionState: false })
  const t = (key) => NMP_LOCALE_ZH[key] ?? key
  const Overlay = createOverlayComponent(fakeReact, rt, t)
  const tree = Overlay({
    sessionId: 'sess-smoke',
    useInput: (sel) => sel({ draft: '', draftRev: 0, occurrences: [], attachmentIds: [], claim: undefined, phase: 'plain', queue: [] }),
    inputActions: { captureInsertion: () => null, insertText: () => false },
    useSession: (sel) => sel({ running: false, blank: false, removed: false, awaitingFirstTurn: false, subagent: null }),
    useChat: (sel) => sel({ legacy: { nodes: [], turnEnds: new Map() } }),
    useSessionStatus: () => undefined,
  })
  assert.ok(tree && tree.props && tree.props['data-nmp-anchor'] === '')
  rt.dispose()
})
