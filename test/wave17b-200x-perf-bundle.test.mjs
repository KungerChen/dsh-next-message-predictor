// Wave 17B regression tests: O(delta) surfaceCache, trimMessages clipCache/early-exit,
// 1-RTT session.state cachedOffer piggyback, adaptive polling & bundle shrink.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createSessionContextReader, trimMessages } from '../src/host/context-builder.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createClientRuntime } from '../src/client/controller.js'
import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { OPERATION_SESSION_STATE } from '../src/shared/protocol.js'

function makeTurnEvents(turnNum, baseSeq, userText, assistantText) {
  return [
    { type: 'turn/start', seq: baseSeq, data: { turn: turnNum } },
    {
      type: 'user/message',
      seq: baseSeq + 1,
      data: { turn: turnNum, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
    },
    {
      type: 'assistant/message',
      seq: baseSeq + 2,
      data: {
        turn: turnNum,
        message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: assistantText }] },
      },
    },
    { type: 'turn/end', seq: baseSeq + 3, time: Date.now() - 5000 + turnNum * 100, data: { turn: turnNum, reason: { kind: 'completed' } } },
  ]
}

test('Wave 17B: surfaceCache reuses prefix, appends delta cleanly & invalidates on compact', async () => {
  const session = { id: 's-17b', seq: 100 }
  let events = [
    ...makeTurnEvents(1, 1, '先不要推送和部署', '收到，目前只读评审。'),
    ...makeTurnEvents(2, 5, '检查 src/app.js', '已检查完毕。'),
  ]
  const reader = createSessionContextReader({
    getSession: () => session,
    getSessionQuery: () => ({
      readSurface: async () => ({ events, capturedThroughSeq: events.at(-1).seq, inheritedEventCount: 0 }),
      readSession: async () => ({ events }),
    }),
  })
  for (const ev of events) reader.noteEvent(session, ev)

  const anchor2 = { sessionId: 's-17b', branchEpoch: 'v1', turnId: 't2a7', completedEventSeq: 8, contextRevision: '2:7' }
  const first = await reader.read(anchor2, { ...DEFAULT_CONFIG, redactSecrets: true })
  assert.equal(first.ok, true)
  assert.equal(first.constraints.restrictions.has('push'), true)
  assert.equal(first.constraints.restrictions.has('deploy'), true)

  // Exact same surface -> O(1) cache hit preserves Sets immutably (caller mutation must not corrupt cache).
  first.constraints.restrictions.add('fake-mutation')
  const second = await reader.read(anchor2, { ...DEFAULT_CONFIG, redactSecrets: true })
  assert.equal(second.ok, true)
  assert.equal(second.constraints.restrictions.has('fake-mutation'), false)
  assert.equal(second.constraints.restrictions.has('push'), true)

  // Append Turn 3 (closed turn delta) -> O(delta) append updates restrictions.
  const turn3 = makeTurnEvents(3, 9, '现在可以推送了', '好的，已记录。')
  events = events.concat(turn3)
  for (const ev of turn3) reader.noteEvent(session, ev)
  const anchor3 = { sessionId: 's-17b', branchEpoch: 'v1', turnId: 't3a11', completedEventSeq: 12, contextRevision: '3:11' }
  const third = await reader.read(anchor3, { ...DEFAULT_CONFIG, redactSecrets: true })
  assert.equal(third.ok, true)
  assert.equal(third.constraints.restrictions.has('push'), false)
  assert.equal(third.constraints.restrictions.has('deploy'), true)

  // Structural compact event clears surfaceCache cleanly.
  const compactEv = { type: 'session/compact', seq: 13, data: {} }
  reader.noteEvent(session, compactEv)
  events = [
    ...makeTurnEvents(4, 14, '新任务，不需要保留旧限制', '好的。'),
  ]
  for (const ev of events) reader.noteEvent(session, ev)
  const anchor4 = { sessionId: 's-17b', branchEpoch: 'v1', turnId: 't4a16', completedEventSeq: 17, contextRevision: '1:16' }
  const fourth = await reader.read(anchor4, { ...DEFAULT_CONFIG, redactSecrets: true })
  assert.equal(fourth.ok, true)
  assert.equal(fourth.constraints.restrictions.has('deploy'), false)
})

test('Wave 17B: trimMessages clipCache + early-exit preserves budget enforcement on 40-turn history', () => {
  const msgs = []
  for (let i = 1; i <= 40; i += 1) {
    msgs.push({ role: 'user', text: `第 ${i} 轮请求：请分析模块 ${i} 并给出简要结论。`.repeat(4) })
    msgs.push({ role: 'assistant', text: `第 ${i} 轮回复：已完成模块 ${i} 的检查，没有发现阻塞问题。`.repeat(8) })
  }
  const out = trimMessages(msgs, { targetInputTokens: 1200, maxMessages: 12, strategy: 'enhanced' })
  assert.ok(Array.isArray(out.messages))
  assert.ok(out.messages.length <= 12)
  assert.ok(out.estimatedTokens <= 1200)
})

test('Wave 17B: session.state includeCachedOffer piggybacks cached offer in 1 RTT without extra cacheOnly RPC', async () => {
  const session = { id: 's-piggy', seq: 10 }
  const events = makeTurnEvents(1, 1, '写一个函数', '已经写好了。')
  const reader = createSessionContextReader({
    getSession: () => session,
    getSessionQuery: () => ({
      readSurface: async () => ({ events, capturedThroughSeq: 4, inheritedEventCount: 0 }),
      readSession: async () => ({ events }),
    }),
  })
  for (const ev of events) reader.noteEvent(session, ev)

  const svc = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'fixed-test', fakeSuggestion: '跑一下测试' },
    adapter: {
      capabilities: () => ({ connectionFetch: true, sessionStore: true }),
      sendClaimAvailable: () => false,
      readSessionState: async () => ({ running: false, pendingInput: [], queue: [], cursor: 4 }),
      sessionKnown: () => true,
    },
    contextReader: reader,
  })
  const stRes = await svc.handle({
    operation: OPERATION_SESSION_STATE,
    schemaVersion: 1,
    sessionId: 's-piggy',
    anchor: { sessionId: 's-piggy', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '1:3' },
  })
  assert.equal(stRes.status, 200)
  const initialVer = stRes.body.value
  const rev = (await svc.handle({ operation: 'status' })).body.value.configRevision

  // Seed cache with one prediction.
  const pred = await svc.handle({
    schemaVersion: 1,
    operation: 'predict',
    requestId: 'r-piggy-1',
    viewId: 'v-1',
    anchor: { sessionId: 's-piggy', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '1:3' },
    expectedConfigRevision: rev,
    sessionVersion: { hostId: initialVer.hostId, pauseRevision: initialVer.pauseRevision, turnRevision: initialVer.turnRevision },
    trigger: 'auto',
  })
  assert.equal(pred.body.result.kind, 'offer')

  // Switch back with a fresh client runtime: session.state carries cachedOffer in 1 RTT!
  const rpcCalls = []
  const rt = createClientRuntime({
    requireSessionState: true,
    rpc: async (op, payload) => {
      rpcCalls.push({ op, payload })
      const s = await svc.handle({ schemaVersion: 1, ...payload, operation: op })
      return s.body
    },
  })
  await rt.loadStatus()
  const env = {
    sessionId: 's-piggy',
    branchEpoch: 'v1',
    turnId: 't1a3',
    completedEventSeq: 4,
    contextRevision: '1:3',
    running: false,
    hasFinalText: true,
    sessionBlank: false,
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
  }
  rt.sync(env)
  await new Promise((r) => setTimeout(r, 30))

  assert.equal(rt.assistStore.getSnapshot().status, 'offered')
  assert.equal(rt.assistStore.getSnapshot().text, '跑一下测试')
  assert.equal(rpcCalls.filter((c) => c.op === 'predict' && c.payload?.cacheOnly === true).length, 0)
  const ssCall = rpcCalls.find((c) => c.op === OPERATION_SESSION_STATE)
  assert.equal(ssCall.payload.includeCachedOffer, true)

  rt.dispose()
  svc.dispose()
})

test('Wave 17B: lib/client.js strips @nmp-host-only blocks and stays compact (< 495 KB)', () => {
  const bundle = readFileSync(join(process.cwd(), 'lib/client.js'), 'utf8')
  const bytes = Buffer.byteLength(bundle, 'utf8')
  assert.ok(bytes < 495_000, `expected lib/client.js < 495000 bytes, got ${bytes}`)
  assert.equal(bundle.includes('@nmp-host-only'), false)
  assert.equal(bundle.includes('function parsePredictionJson'), false)
  assert.equal(bundle.includes('function validatePredictRequest'), false)
  assert.equal(bundle.includes('function normalizeConfig'), false)
})
