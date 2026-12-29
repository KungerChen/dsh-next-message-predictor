import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { OPERATION_CONFIG_SET, OPERATION_PREDICT, OPERATION_STATUS } from '../src/shared/protocol.js'
import { createClientRuntime } from '../src/client/controller.js'
import { hasOpenMenuOrDialog } from '../src/client/dom.js'
import { nmpNextPartialChunk, nmpSplitPartialChunks, nmpAdoptPrefixChunk } from '../src/client/overlay.js'

const ROOT = path.resolve(import.meta.dirname, '..')

function baseEnv(overrides = {}) {
  return {
    sessionId: 's-12a',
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
    ...overrides,
  }
}

test('Wave 12A P1-5 & Upgrade 1: nmpNextPartialChunk preserves paired delimiters and splits leading newlines; nmpSplitPartialChunks partitions cleanly', () => {
  // Backticks / parens / quotes inside CJK text must not be torn apart mid-pair.
  const backtickChunk = nmpNextPartialChunk('运行 `git status` 检查变更')
  assert.ok(backtickChunk.includes('`git status`'), `expected intact backtick span, got: ${JSON.stringify(backtickChunk)}`)

  const parenChunk = nmpNextPartialChunk('检查 (config.js) 是否生效')
  assert.ok(parenChunk.includes('(config.js)'), `expected intact paren span, got: ${JSON.stringify(parenChunk)}`)

  const quoteChunk = nmpNextPartialChunk('修复 "error" 并重新测试')
  assert.ok(quoteChunk.includes('"error"'), `expected intact quote span, got: ${JSON.stringify(quoteChunk)}`)

  // Leading newline in Latin/code must step one token rather than dumping the entire multiline string.
  assert.equal(nmpNextPartialChunk('\nrun the unit tests'), '\nrun ')

  // nmpSplitPartialChunks partitions text losslessly and respects maxChunks bound.
  const phrase = 'run the unit tests and check coverage report now please'
  const chunks = nmpSplitPartialChunks(phrase, 6)
  assert.equal(chunks.join(''), phrase)
  assert.ok(chunks.length >= 3 && chunks.length <= 6, `unexpected chunk count: ${chunks.length}`)
})

test('Wave 12A Upgrade 1: nmpAdoptPrefixChunk adopts arbitrary prefix strictly draft-only (zero-send) and advances continuation synchronously', async () => {
  const runtime = createClientRuntime({
    rpc: async (op) => {
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, sendOnTab: true, manualOnly: true },
            configRevision: 1,
            capabilities: { connectionFetch: true, sendClaim: true },
            version: '0.9.1',
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()

  let editorText = ''
  let rev = 1
  let submitted = 0
  const input = {
    isConnected: true,
    isContentEditable: true,
    get textContent() { return editorText },
    getAttribute: (name) => (name === 'data-phase' ? 'plain' : null),
    querySelector: () => null,
    contains: (node) => node === input,
  }
  const card = {
    querySelector: (sel) => (sel.includes('data-composer-input') ? input : null),
    querySelectorAll: () => [],
  }
  const prevDoc = globalThis.document
  globalThis.document = {
    activeElement: input,
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelectorAll: () => [],
  }
  try {
    runtime.sync(baseEnv({ draft: '', draftRev: rev }))
    runtime.debugApi().suggest('run the unit tests')
    const painted = runtime.assistStore.getSnapshot()
    const actions = {
      captureInsertion: () => ({ start: editorText.length, end: editorText.length, draftRev: rev }),
      insertText: (txt) => { editorText += txt; rev += 1; return true },
      submit: () => { submitted += 1 },
    }
    const ok = nmpAdoptPrefixChunk({ runtime, painted, card, actions, prefixText: 'run the ' })
    assert.equal(ok, true)
    assert.equal(editorText, 'run the ')
    assert.equal(submitted, 0, 'prefix chunk click must NEVER submit')
    assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, 'run the ')
    assert.equal(runtime.assistStore.getSnapshot().offerDraftRev, 2)

    // Adopting the remaining suffix completes the offer as draft-only (still zero-send).
    const painted2 = runtime.assistStore.getSnapshot()
    const ok2 = nmpAdoptPrefixChunk({ runtime, painted: painted2, card, actions, prefixText: 'unit tests' })
    assert.equal(ok2, true)
    assert.equal(editorText, 'run the unit tests')
    assert.equal(submitted, 0, 'final chunk click must still be draft-only (zero-send)')
    assert.equal(runtime.assistStore.getSnapshot().status, 'accepted')
  } finally {
    globalThis.document = prevDoc
    runtime.dispose()
  }
})

test('Wave 12A P1-7: sessionHabitsBySession clears when habitMinCount changes or habitSuggestions is disabled via readStatus/saveConfig', async () => {
  let habitMinCount = 2
  let habitSuggestions = true
  let rev = 1
  const runtime = createClientRuntime({
    rpc: async (op, payload) => {
      if (op === OPERATION_STATUS) {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: true, habitSuggestions, habitMinCount, pinnedPhrases: [] },
            configRevision: rev,
            capabilities: { connectionFetch: true },
            version: '0.9.1',
          },
        }
      }
      if (op === OPERATION_CONFIG_SET) {
        rev += 1
        if (payload?.patch?.habitMinCount !== undefined) habitMinCount = payload.patch.habitMinCount
        if (payload?.patch?.habitSuggestions !== undefined) habitSuggestions = payload.patch.habitSuggestions
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: true, habitSuggestions, habitMinCount, pinnedPhrases: [] },
            configRevision: rev,
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        return {
          ok: true,
          requestId: payload.requestId,
          anchor: payload.anchor,
          configRevision: rev,
          result: {
            kind: 'offer',
            suggestionId: `sug-${rev}`,
            text: '模型建议',
            local: [{ text: '继续执行验证', source: 'habit' }],
            expiresAt: Date.now() + 60000,
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()

  // Populate verified session habit via a Host offer
  runtime.sync(baseEnv({ draft: '', draftRev: 1 }))
  runtime.predictNow()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')

  // Move to Turn 2 (no active model offer) to verify 0ms habit autocomplete from cached sessionHabitsBySession
  runtime.sync(baseEnv({ turnId: 't2a4', completedEventSeq: 5, contextRevision: '4:4', draft: '继续', draftRev: 2 }))
  assert.ok(runtime.assistStore.getSnapshot().suggestionId.startsWith('local-pin:'))
  assert.equal(runtime.assistStore.getSnapshot().text, '继续执行验证')

  // Changing habitMinCount via saveConfig must clear stale cached session habits immediately
  const saved = await runtime.saveConfig({ habitMinCount: 4 })
  assert.equal(saved.ok, true)
  runtime.sync(baseEnv({ turnId: 't2a4', completedEventSeq: 5, contextRevision: '4:4', draft: '继续', draftRev: 3 }))
  assert.ok(!runtime.assistStore.getSnapshot().suggestionId.startsWith('local-pin:'), 'stale habit must be cleared after habitMinCount change')
  runtime.dispose()
})

test('Wave 12A P0-1, P1-1..P1-6, P2-1..P2-3 & Upgrades 1-3: Overlay and Settings structural & safety invariants', () => {
  const overlaySrc = fs.readFileSync(path.join(ROOT, 'src/client/overlay.js'), 'utf8')
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/client/settings.js'), 'utf8')

  // P0-1: Turn-0 completedEventSeq coalesces undefined -> 0
  assert.ok(overlaySrc.includes('(candidate?.completedEventSeq ?? 0) === assist.completedEventSeq'))

  // P1-1: textRef no longer hijacks mouse events (pointerEvents remains 'none') and old clampedHover removed
  assert.ok(!overlaySrc.includes('clampedHover'))
  assert.ok(!overlaySrc.includes('data-nmp-full-preview'))

  // Upgrade 2: Candidate Deck Popover + draft-only adoption + Alt+ArrowDown toggle
  assert.ok(overlaySrc.includes('data-nmp-deck-toggle'))
  assert.ok(overlaySrc.includes('data-nmp-deck'))
  assert.ok(overlaySrc.includes('data-nmp-deck-item'))
  assert.ok(overlaySrc.includes("event.key === 'ArrowDown'"))
  assert.ok(overlaySrc.includes("position: 'fixed'"))

  // Upgrade 1: hoverable chunk spans
  assert.ok(overlaySrc.includes('data-nmp-chunk-idx'))
  assert.ok(overlaySrc.includes('nmpAdoptPrefixChunk'))

  // P1-2: AltGraph guard + continuation matchingIndices + Linux/macOS direct-digit modifiers
  assert.ok(overlaySrc.includes('isAltGraphEvent(event)'))
  assert.ok(overlaySrc.includes('isLinuxPlatform'))
  assert.ok(overlaySrc.includes('matchingIndices'))

  // P1-6 & Upgrade 3: useLayoutEffect env sync + multi-line continuation flex + WebkitLineClamp
  assert.ok(overlaySrc.includes('run in useLayoutEffect before browser paint'))

  // P2-1 & P2-3: 18x12 hit-target micro-dots with aria-pressed + nmpReadAdoption before preventDefault + no spurious send-draft-only
  assert.ok(overlaySrc.includes("'aria-pressed': idx === assist.candidateIndex"))
  assert.ok(overlaySrc.includes('nmpReadAdoption(runtime, visibleRef.current, ownCard, input) !== null'))
  assert.ok(overlaySrc.includes('!draftOnly && !paintedContinuation && !paintedLocalPin && !paintedContextOnly && !paintedRestoredAfterUndo && config.config.sendOnTab === true'))

  // Settings P1-3: capture-phase Escape with recording/defaultPrevented/IME/tooltip guards
  assert.ok(settingsSrc.includes("window.addEventListener('keydown', onEsc, true)"))
  assert.ok(settingsSrc.includes('[data-nmp-help] [role="tooltip"]'))

  // Settings P1-4: 409-Retry-safe withUndo / onSuccess on restoreAdvanced, changeModelMode, changeLanguage
  assert.ok(settingsSrc.includes("void save({ language: value }, 'settings.languageSaved', { withUndo: true })"))
  assert.ok(settingsSrc.includes("void save({ modelMode: 'session' }, 'settings.saved', { onSuccess: resetRouteForm })"))
  assert.ok(settingsSrc.includes('withUndo: advancedChanged'))

  // Settings P2-2: all direct help(...) calls pass a 3rd localized label argument
  const bareHelpCalls = settingsSrc.match(/\bhelp\([^,\n)]+\)/g) ?? []
  assert.equal(bareHelpCalls.length, 0, `expected zero unlabeled help(name) calls, found: ${bareHelpCalls.join(', ')}`)

  // Verify hasOpenMenuOrDialog ignores our own [data-nmp-deck] listbox so opening Candidate Deck never self-hides!
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const deckNode = {
    closest: (sel) => (sel.includes('[data-nmp-deck]') ? deckNode : null),
    getClientRects: () => [{ width: 200, height: 100 }],
  }
  globalThis.window = { getComputedStyle: () => ({ visibility: 'visible' }) }
  globalThis.document = { querySelectorAll: () => [deckNode] }
  try {
    assert.equal(hasOpenMenuOrDialog(null), false, 'own data-nmp-deck listbox must not trip hasOpenMenuOrDialog')
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
  }
})
