// Regression tests for Wave 1A Host hardening: concurrency, cache hydration,
// reservationId isolation, session-state eviction, lazy adapter services, and results-log accounting.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OFFER_TTL_MS } from '../src/shared/config.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createSessionState } from '../src/host/session-state.js'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createHostAdapter } from '../src/host/dsh-adapter.js'
import { normalizeAdapterUsage } from '../src/host/usage-accounting.js'

test('Wave 1A: registerOffer runs before cacheOffer so released waiter never poisons resultCache', async (t) => {
  const clock = Date.now()
  const modelGate = Promise.withResolvers()
  const modelStarted = Promise.withResolvers()
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'main', multiCandidates: false },
    adapter: { connectionAvailable: true, sessionKnown: () => true },
    now: () => clock,
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: clock - 100 }),
      read: async () => ({
        ok: true,
        source: 'memory',
        messages: [{ role: 'user', text: '查一下状态' }, { role: 'assistant', text: '已查完，接下来？' }],
        fullMessages: [{ role: 'user', text: '查一下状态' }, { role: 'assistant', text: '已查完，接下来？' }],
        input: '用户: 查一下状态\n助手: 已查完，接下来？',
        codePoints: 30,
        estimatedTokens: 20,
        truncated: false,
        redactions: 0,
        constraints: { evidenceStatus: 'readable' },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-flash', source: 'main' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-flash', source: 'main' }),
      prepareOnly: async ({ route }) => ({ ok: true, route, config: { maxTokens: 128 }, modelInfo: { contextWindow: 32000 } }),
      produce: async ({ route }) => {
        modelStarted.resolve()
        await modelGate.promise
        return { kind: 'raw', text: '{"suggestion":"跑一下测试"}', route, finishKind: 'stop', usage: { inputTokens: 20, outputTokens: 8 } }
      },
    },
  })
  t.after(service.dispose)

  const anchor = { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' }
  const first = service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'r1', viewId: 'v1', anchor, trigger: 'auto' })
  await modelStarted.promise
  // Simulate user switching away while the already-dispatched auto prediction finishes in background.
  await service.handle({ schemaVersion: 1, operation: 'release', requestId: 'r1' })
  assert.equal((await first).body.result.reason, 'cancelled')
  modelGate.resolve()
  await new Promise((r) => setTimeout(r, 25))

  // Zero-cost cacheOnly peek recovers the finished offer immediately without calling the model again!
  const peek = await service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'r2', viewId: 'v1', anchor, trigger: 'auto', cacheOnly: true })
  assert.equal(peek.body.result.kind, 'offer')
  assert.equal(peek.body.result.text, '跑一下测试')
})

test('Wave 1A: manual click is never blocked by background auto prediction on another session', async (t) => {
  const clock = Date.now()
  const autoGate = Promise.withResolvers()
  const autoStarted = Promise.withResolvers()
  const service = createPredictorService({
    config: { enabled: true, modelMode: 'main', multiCandidates: false },
    adapter: { connectionAvailable: true, sessionKnown: () => true },
    now: () => clock,
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: clock - 100 }),
      read: async () => ({
        ok: true,
        source: 'memory',
        messages: [{ role: 'user', text: '继续' }, { role: 'assistant', text: '完成了' }],
        fullMessages: [{ role: 'user', text: '继续' }, { role: 'assistant', text: '完成了' }],
        input: '用户: 继续\n助手: 完成了',
        codePoints: 20,
        estimatedTokens: 15,
        truncated: false,
        redactions: 0,
        constraints: { evidenceStatus: 'readable' },
      }),
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock-flash', source: 'main' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'mock-flash', source: 'main' }),
      prepareOnly: async ({ route }) => ({ ok: true, route, config: { maxTokens: 128 }, modelInfo: { contextWindow: 32000 } }),
      produce: async ({ route }) => {
        if (!autoStarted.done) {
          autoStarted.done = true
          autoStarted.resolve()
          await autoGate.promise
          return { kind: 'raw', text: '{"suggestion":"自动结果"}', route, finishKind: 'stop' }
        }
        return { kind: 'raw', text: '{"suggestions":["手动秒出"]}', route, finishKind: 'stop' }
      },
    },
  })
  t.after(service.dispose)

  const anchorA = { sessionId: 'sA', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' }
  const anchorB = { sessionId: 'sB', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' }
  const autoPromise = service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'a1', viewId: 'v1', anchor: anchorA, trigger: 'auto' })
  await autoStarted.promise

  // Manual click on Session B succeeds immediately while Session A auto is still running!
  const manualResp = await service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'm1', viewId: 'v1', anchor: anchorB, trigger: 'manual' })
  assert.equal(manualResp.body.result.kind, 'offer')
  assert.equal(manualResp.body.result.text, '手动秒出')

  autoGate.resolve()
  const autoResp = await autoPromise
  assert.equal(autoResp.body.result.kind, 'offer')
  assert.equal(autoResp.body.result.text, '自动结果')
})

test('Wave 1A: budget-ledger reservationId isolates concurrent settle from clobbering active retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-ledger-resid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledger = createPersistentLedger({ homeDir: dir })
  const r1 = await ledger.reserve({ dispatchKey: 'k1', turnKey: 't1', trigger: 'manual', estimate: { inputTokens: 100, maxOutputTokens: 50 }, provider: 'p', model: 'm', configRevision: 1 })
  assert.equal(r1.ok, true)
  const r2 = await ledger.reserve({ dispatchKey: 'k1', turnKey: 't1', trigger: 'manual', estimate: { inputTokens: 200, maxOutputTokens: 60 }, provider: 'p', model: 'm', configRevision: 1 })
  assert.equal(r2.ok, true)
  assert.notEqual(r1.reservationId, r2.reservationId)
  // r1 unwinds as notDispatched while r2 is still live: r2's dispatch & reservation must remain intact!
  await ledger.settle({ ...r1, dispatchKey: 'k1', notDispatched: true })
  const mid = ledger.snapshot()
  assert.equal(mid.requests, 1)
  assert.equal(mid.reservedTokens, 260)
  // r2 settles normally.
  await ledger.settle({ ...r2, dispatchKey: 'k1', finishKind: 'stop', usage: { inputTokens: 180, outputTokens: 20 } })
  const end = ledger.snapshot()
  assert.equal(end.requests, 1)
  assert.equal(end.reservedTokens, 0)
  assert.equal(end.inputTokens, 180)
  assert.equal(end.outputTokens, 20)
})

test('Wave 1A: session-state 200-offer eviction preserves live sibling offer on same turn', () => {
  const clock = Date.now()
  const state = createSessionState({ now: () => clock, maxActiveOffers: 3 })
  const init = state.snapshot('s1', 'turn1')
  assert.equal(state.registerOffer({ suggestionId: 'g1', expiresAt: clock + OFFER_TTL_MS }, 's1', 'turn1', init, { sessionId: 's1' }, 1), true)
  assert.equal(state.registerOffer({ suggestionId: 'g2', expiresAt: clock + OFFER_TTL_MS }, 's1', 'turn1', init, { sessionId: 's1' }, 1), true)
  assert.equal(state.registerOffer({ suggestionId: 'g3', expiresAt: clock + OFFER_TTL_MS }, 's2', 'turn2', state.snapshot('s2', 'turn2'), { sessionId: 's2' }, 1), true)
  // 4th offer evicts g1 (oldest), but g2 on the same (s1, turn1) must remain sendable & valid!
  assert.equal(state.registerOffer({ suggestionId: 'g4', expiresAt: clock + OFFER_TTL_MS }, 's3', 'turn3', state.snapshot('s3', 'turn3'), { sessionId: 's3' }, 1), true)
  assert.equal(state.isOfferValid('g1'), false)
  assert.equal(state.isOfferValid('g2'), true)
  assert.ok(state.sendableOffer('g2', 's1', init, 1) !== null, 'live sibling offer must stay sendable after older sibling eviction')
})

test('Wave 1A: dsh-adapter resolves sessions and configEditor lazily after apply()', async () => {
  const services = new Map()
  const ctx = { get: (name) => services.get(name), fiber: { entry: { id: 'e1' } } }
  const adapter = createHostAdapter(ctx)
  assert.equal(adapter.configEditorAvailable, false)
  assert.equal(adapter.sessionManageable('s1'), false)
  // Services mount AFTER apply()!
  services.set('sessions', { get: (id) => (id === 's1' ? { id: 's1', header: { origin: 'user' } } : null) })
  services.set('configEditor', { edit: async (_entry, fn) => fn({ enabled: false }) })
  assert.equal(adapter.configEditorAvailable, true)
  assert.equal(adapter.sessionManageable('s1'), true)
  assert.equal(adapter.capabilities().configEditor, true)
  assert.equal(adapter.capabilities().sessionStore, true)
  const saved = await adapter.persistConfig({ enabled: true })
  assert.equal(saved.ok, true)
  assert.equal(saved.config.enabled, true)
})

test('Wave 1A: usage-accounting rejects empty strings/booleans and results-log noteSendClaim bridges fast user/message', async (t) => {
  const u = normalizeAdapterUsage({ inputTokens: '', cacheReadTokens: false, cacheWriteTokens: [], outputTokens: 12 })
  assert.equal(u.cacheReadProvided, false)
  assert.equal(u.cacheWriteProvided, false)
  assert.equal(u.nonCachedInputTokens, null)
  assert.equal(u.outputTokens, 12)

  const dir = await mkdtemp(join(tmpdir(), 'nmp-sendclaim-match-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = createResultsLog({ homeDir: dir })
  await log.recordRequest({
    requestId: 'r1',
    suggestionId: 'g-claim',
    sessionId: 's1',
    turnKey: 'k1',
    trigger: 'auto',
    outcome: 'offer',
    text: '先跑测试',
    alternatives: ['查看日志'],
    expiresAt: Date.now() + 60000,
  })
  // Simulate sendOnTab granting claim synchronously BEFORE async accepted/shown arrives.
  log.noteSendClaim('g-claim', { index: 1, source: 'model' })
  const match = log.noteUserMessage('s1', '查看日志')
  assert.equal(match.matched, true)
  assert.equal(match.exact, true)
})
