// Wave 10B regression tests:
// - R6 P0: readStatus never silently drops post-save budget/route/capabilities/mainPrefixStatus updates (fastSame removed)
// - R6 P1: 409 config-changed self-heals by auto-refreshing status & revision immediately
// - R6 P1: selectChatTurnKey prefers timeline over legacy, preserves turn===0 via '-' sentinel, and ignores nodes without newer seq
// - R6 P2: nmpNextPartialChunk preserves numbers (1,000) and URL query strings (a.co?x=1)
// - R6 100x UX: 0ms local pinned-phrase type-ahead autocomplete (strictly draft-only, 0 RPC, never closes turn) & lastSessionId preserved for global-panel testRoute
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { lastCompletedTurnFromTimeline, parseChatTurnKey, selectChatTurnKey } from '../src/client/dom.js'
import { nmpNextPartialChunk } from '../src/client/overlay.js'
import { createClientRuntime } from '../src/client/controller.js'

test('Wave 10B P0 & P1: readStatus propagates same-revision budget/capabilities updates and 409 config-changed auto-refreshes revision', async () => {
  let revision = 10
  let dailyLimit = 200
  let hostSupported = false
  let statusCalls = 0
  let failOnceWithConflict = true
  const runtime = createClientRuntime({
    rpc: async (op, payload) => {
      if (op === 'status') {
        statusCalls += 1
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, dailyRequestLimit: dailyLimit },
            configRevision: revision,
            capabilities: { connectionFetch: true, sendClaim: statusCalls > 1 },
            mainPrefixStatus: { enabled: false, redactOff: false, hostSupported, sessionLogExcluded: true },
            budget: { day: '2026-12-27', requests: 0, inputTokens: 0, outputTokens: 0, reservedTokens: 0, dailyRequestLimit: dailyLimit, dailyTokenBudget: 500000 },
            version: '0.9.1',
          },
        }
      }
      if (op === 'config.set') {
        if (failOnceWithConflict) {
          failOnceWithConflict = false
          revision = 20
          dailyLimit = 350
          hostSupported = true
          return { ok: false, error: { code: 'config-changed', message: 'stale' } }
        }
        assert.equal(payload.expectedConfigRevision, 20, 'second save must carry refreshed revision 20')
        revision = 30
        dailyLimit = payload.patch.dailyRequestLimit ?? dailyLimit
        return { ok: true, value: { config: { ...DEFAULT_CONFIG, enabled: true, dailyRequestLimit: dailyLimit }, configRevision: revision, configErrors: [] } }
      }
      if (op === 'route.test') {
        return { ok: true, value: { valid: true, sessionIdSeen: payload.sessionId } }
      }
      return { ok: true, value: {} }
    },
  })

  await runtime.loadStatus()
  assert.equal(runtime.configStore.getSnapshot().budget.dailyRequestLimit, 200)
  assert.equal(runtime.configStore.getSnapshot().capabilities.sendClaim, false)

  // Same revision, updated capabilities & budget limit -> MUST update configStore (no lossy fastSame!)
  dailyLimit = 300
  await runtime.loadStatus(5000, true)
  assert.equal(runtime.configStore.getSnapshot().budget.dailyRequestLimit, 300)
  assert.equal(runtime.configStore.getSnapshot().capabilities.sendClaim, true)

  // 409 config-changed auto-refreshes revision so immediate retry succeeds!
  const firstSave = await runtime.saveConfig({ dailyRequestLimit: 400 })
  assert.equal(firstSave.ok, false)
  assert.equal(firstSave.error, 'config-changed')
  assert.equal(runtime.configStore.getSnapshot().revision, 20)
  assert.equal(runtime.configStore.getSnapshot().mainPrefixStatus.hostSupported, true)
  const retrySave = await runtime.saveConfig({ dailyRequestLimit: 400 })
  assert.equal(retrySave.ok, true)
  assert.equal(runtime.configStore.getSnapshot().revision, 30)

  // Global-panel testRoute keeps lastSessionId after detachView
  runtime.sync({
    sessionId: 'sess-panel-1', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1', contextRevision: '2:2',
    running: false, hasFinalText: true, sessionBlank: false, sessionRemoved: false, awaitingFirstTurn: false,
    canEdit: true, canManageSession: true, draft: '', draftRev: 1, occurrencesCount: 0, attachmentCount: 0,
    claimed: false, phase: 'plain', queuedCount: 0, composing: false, pendingInteraction: false, menuOpen: false,
    windowVisible: true, windowFocused: true, focused: true, inputMissing: false,
  })
  runtime.detachView('sess-panel-1')
  const testRes = await runtime.testRoute({ modelMode: 'session' })
  assert.equal(testRes.ok, true)
  assert.equal(testRes.value.sessionIdSeen, 'sess-panel-1')
  runtime.dispose()
})

test('Wave 10B P1 & P2: selectChatTurnKey prefers timeline, preserves turn===0, ignores missing anchorSeq, and nmpNextPartialChunk protects 1,000 & URLs', () => {
  const turnData = new Map([['turn-tail', { closing: { status: 'complete', blocks: [{ kind: 'text', text: 'Ok' }], finalNode: { seq: 2 } } }]])
  const timeline = { turnOrder: [0], turns: new Map([[0, { turn: 0, status: 'closed', end: { seq: 3, data: { reason: { kind: 'completed' } } }, data: turnData, steps: [] }]]) }
  const nodeStore = new Map([['u0', { kind: 'user' }]]) // missing anchorSeq must NOT block
  const key = selectChatTurnKey({ timeline, order: ['u0'], nodes: nodeStore, legacy: { nodes: [{ kind: 'user' }] } })
  assert.equal(key, 'T:1:0:2:3')
  assert.deepEqual(parseChatTurnKey(key).candidate, { turn: 0, assistantSeq: 2, completedEventSeq: 3 })
  assert.equal(parseChatTurnKey('T:1:-').candidate, null)
  assert.ok(lastCompletedTurnFromTimeline(timeline, ['u0'], nodeStore) !== null)

  // nmpNextPartialChunk protects 1,000 and URL ?query
  const numChunk = nmpNextPartialChunk('1,000 个测试全过了，准备提交')
  assert.ok(numChunk.includes('1,000'), `1,000 must not split at comma: ${numChunk}`)
  const urlQueryChunk = nmpNextPartialChunk('开 a.co?x=1 看看报错')
  assert.ok(urlQueryChunk.includes('a.co?x=1'), `URL query must not split at ?: ${urlQueryChunk}`)
})

test('Wave 10B 100x UX: 0ms local pinned-phrase type-ahead triggers with 0 RPCs and never closes turn on accept/dismiss', async () => {
  const rpcs = []
  const runtime = createClientRuntime({
    rpc: async (op) => {
      rpcs.push(op)
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: true, pinnedPhrases: ['请先跑全量回归测试', 'Run npm run check'] },
            configRevision: 1,
            capabilities: { connectionFetch: true },
            version: '0.9.1',
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()
  rpcs.length = 0
  const env = {
    sessionId: 's-pin', turnId: 't1a2', completedEventSeq: 3, branchEpoch: 'v1', contextRevision: '2:2',
    running: false, hasFinalText: true, sessionBlank: false, sessionRemoved: false, awaitingFirstTurn: false,
    canEdit: true, canManageSession: true, draft: '', draftRev: 1, occurrencesCount: 0, attachmentCount: 0,
    claimed: false, phase: 'plain', queuedCount: 0, composing: false, pendingInteraction: false, menuOpen: false,
    windowVisible: true, windowFocused: true, focused: true, inputMissing: false,
  }
  runtime.sync(env)
  assert.equal(runtime.assistStore.getSnapshot().status, 'closed')

  // Typing "请先" immediately matches pinned phrase in 0ms with 0 RPC calls!
  runtime.sync({ ...env, draft: '请先', draftRev: 2 })
  const st = runtime.assistStore.getSnapshot()
  assert.equal(st.status, 'offered')
  assert.equal(st.text, '请先跑全量回归测试')
  assert.equal(st.matchedPrefix, '请先')
  assert.ok(st.suggestionId.startsWith('local-pin:'))
  assert.equal(rpcs.length, 0, '0ms local pinned autocomplete must send 0 RPCs')

  // Dismissing local-pin returns to idle without closing turn or emitting Host RPCs
  assert.equal(runtime.dismissCurrent({ ...env, draft: '请先', draftRev: 2 }), true)
  assert.equal(runtime.assistStore.getSnapshot().status, 'idle')
  assert.equal(rpcs.length, 0, 'local-pin dismiss must not emit Host RPCs')

  // Clearing draft resets local-pin dismissal; typing again re-shows local-pin immediately and accepting clears ghost WITHOUT closing turn
  runtime.sync({ ...env, draft: '', draftRev: 3 })
  runtime.sync({ ...env, draft: '请先跑', draftRev: 4 })
  const offer = runtime.prepareAdoption({ ...env, draft: '请先跑', draftRev: 4 })
  assert.equal(offer.insertText, '全量回归测试')
  assert.equal(offer.partial, true)
  runtime.markAccepted(offer)
  assert.equal(runtime.assistStore.getSnapshot().status, 'idle')
  assert.equal(rpcs.length, 0, 'local-pin accept must not emit Host RPCs')

  // Case-insensitive English pinned phrase also works ("run ")
  runtime.sync({ ...env, draft: 'run ', draftRev: 3 })
  assert.equal(runtime.assistStore.getSnapshot().text, 'Run npm run check')
  runtime.dispose()
})
