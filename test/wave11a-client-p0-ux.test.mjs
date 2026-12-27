import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpNextPartialChunk } from '../src/client/overlay.js'

function baseEnv(overrides = {}) {
  return {
    sessionId: 's-11a',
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

test('Wave 11A P0-1, P0-2 & P0/P1-3: local-pin is strictly idempotent (0 render loops), never promotes on backspace-to-empty, restores suspended offer, and Esc stays dismissed without resurrecting', async () => {
  const rpcs = []
  const runtime = createClientRuntime({
    rpc: async (op, payload) => {
      rpcs.push({ op, payload })
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: {
              ...DEFAULT_CONFIG,
              enabled: true,
              sendOnTab: true,
              manualOnly: true,
              pinnedPhrases: ['请先跑回归测试', 'check alpha', 'check lint', 'check list'],
            },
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
  rpcs.length = 0

  // Show a real model offer first via debugApi
  const env0 = baseEnv()
  runtime.sync(env0)
  runtime.debugApi().suggest('查看测试失败日志')
  assert.equal(runtime.assistStore.getSnapshot().text, '查看测试失败日志')

  // Typing "请" triggers local-pin and suspends the real model offer
  const envPin = baseEnv({ draft: '请', draftRev: 2 })
  runtime.sync(envPin)
  assert.ok(runtime.assistStore.getSnapshot().suggestionId.startsWith('local-pin:'))
  assert.equal(runtime.assistStore.getSnapshot().text, '请先跑回归测试')

  // P0-1: Repeated sync(envPin) calls (as React dependency-less useEffect does) MUST emit 0 store updates!
  let emissions = 0
  const unsub = runtime.assistStore.subscribe(() => { emissions += 1 })
  for (let i = 0; i < 10; i += 1) runtime.sync({ ...envPin })
  unsub()
  assert.equal(emissions, 0, 'repeated sync with active local-pin must be 100% idempotent (0 re-render loop)')

  // Defense-in-depth: claimSend MUST reject local-pin with 0 RPCs
  const claimRes = await runtime.claimSend(runtime.assistStore.getSnapshot(), new AbortController().signal)
  assert.equal(claimRes, 'send-unavailable')
  assert.equal(rpcs.length, 0)

  // P0/P1-3: Esc dismisses local-pin and repeated sync() with the same draft must NOT resurrect it!
  assert.equal(runtime.dismissCurrent(envPin), true)
  assert.equal(runtime.assistStore.getSnapshot().status, 'idle')
  runtime.sync(envPin)
  runtime.sync({ ...envPin, draft: '请先', draftRev: 3 })
  assert.equal(runtime.assistStore.getSnapshot().status, 'suppressed', 'Esc-dismissed local-pin must stay suppressed on same turn until draft clears')
  assert.equal(rpcs.length, 0)

  // P0-2: Backspacing directly to empty "" MUST reset local-pin dismissal, never promote local-pin, and restore the suspended model offer!
  runtime.sync(baseEnv({ draft: '', draftRev: 4 }))
  assert.equal(runtime.assistStore.getSnapshot().text, '查看测试失败日志', 'clearing draft must restore suspended model offer')
  assert.equal(runtime.assistStore.getSnapshot().matchedPrefix, '')
  assert.ok(!runtime.assistStore.getSnapshot().suggestionId.startsWith('local-pin:'))

  // Also test backspacing straight from active local-pin (without Esc) to ""
  runtime.sync(baseEnv({ draft: '请', draftRev: 5 }))
  assert.ok(runtime.assistStore.getSnapshot().suggestionId.startsWith('local-pin:'))
  runtime.sync(baseEnv({ draft: '', draftRev: 6 }))
  assert.equal(runtime.assistStore.getSnapshot().text, '查看测试失败日志', 'direct backspace from local-pin to empty must restore suspended model offer and never promote local-pin')
  assert.equal(rpcs.length, 0)
  runtime.dispose()
})

test('Wave 11A P1-5, P2-9 & 100x UX: prefix narrowing preserves selected phrase by text identity, Turn-0 & session-habit 0ms type-ahead work, selectCandidateIndex & nmpNextPartialChunk paths', async () => {
  const seenRouteTests = []
  let enabled = false
  const runtime = createClientRuntime({
    rpc: async (op, payload) => {
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: {
              ...DEFAULT_CONFIG,
              enabled,
              manualOnly: true,
              habitSuggestions: true,
              pinnedPhrases: ['check alpha', 'check lint', 'check list'],
            },
            configRevision: enabled ? 2 : 1,
            capabilities: { connectionFetch: true },
            version: '0.9.1',
          },
        }
      }
      if (op === 'route.test') {
        seenRouteTests.push(payload)
        return { ok: true, value: { valid: true, provider: 'mock', model: 'm1' } }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()

  // P2-9: Even while enabled === false, sync() records lastSessionId so global-panel testRoute gets sessionId after detachView
  runtime.sync(baseEnv({ sessionId: 's-disabled-init' }))
  runtime.detachView('s-disabled-init')
  await runtime.testRoute({ modelMode: 'session' })
  assert.equal(seenRouteTests[0]?.sessionId, 's-disabled-init', 'lastSessionId must be captured even while disabled')

  // Enable now
  enabled = true
  await runtime.loadStatus(undefined, true)

  // P1-5: Narrowing prefix keeps selected phrase by text identity ("check lint", NOT jumping to "check list")
  const envCh = baseEnv({ draft: 'ch', draftRev: 2 })
  runtime.sync(envCh)
  assert.equal(runtime.assistStore.getSnapshot().text, 'check alpha')
  assert.equal(runtime.selectCandidateIndex(1), true)
  assert.equal(runtime.assistStore.getSnapshot().text, 'check lint')
  runtime.sync(baseEnv({ draft: 'check l', draftRev: 3 }))
  assert.equal(runtime.assistStore.getSnapshot().text, 'check lint', 'narrowing prefix must preserve selected phrase by text identity')
  assert.equal(runtime.assistStore.getSnapshot().candidateIndex, 0)

  // 100x UX #1: Turn-0 (blank session, turnId: '') 0ms local pinned autocomplete works with 0 RPCs!
  const turn0Env = baseEnv({ sessionId: 's-blank', turnId: '', completedEventSeq: 0, hasFinalText: false, sessionBlank: true, draft: 'ch', draftRev: 1 })
  runtime.sync(turn0Env)
  assert.equal(runtime.assistStore.getSnapshot().status, 'offered')
  assert.equal(runtime.assistStore.getSnapshot().text, 'check alpha')
  assert.equal(runtime.canDisplayOffer(turn0Env), true)
  const turn0Offer = runtime.prepareAdoption(turn0Env)
  assert.equal(turn0Offer?.insertText, 'eck alpha')

  // P2-11: nmpNextPartialChunk protects Windows backslash paths, @scope/pkg, and never leaves a dangling opening backtick
  const winChunk = nmpNextPartialChunk('检查 src\\client\\bar.js 的路径')
  assert.ok(winChunk.includes('src\\client\\bar.js'), `Windows path must stay intact: ${winChunk}`)
  const scopeChunk = nmpNextPartialChunk('升级 @scope/pkg-name 到最新版')
  assert.ok(scopeChunk.includes('@scope/pkg-name'), `@scope/pkg must stay intact: ${scopeChunk}`)
  const tickChunk = nmpNextPartialChunk('运行 `git status` 检查变更')
  assert.ok(!tickChunk.trimEnd().endsWith('`') || tickChunk.includes('`git'), `must not leave dangling opening backtick: ${tickChunk}`)

  runtime.dispose()
})
