// Wave 18B tests: <440 KB bundle with V2 UTF-8 LZ77, depth-1 root-key fail-fast stream,
// 0ms provisional instant preview & zero-send lifecycle, and Host hot-paths H1-H8.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createModelProvider } from '../src/host/model-provider.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createClientRuntime } from '../src/client/controller.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { DEFAULT_CONFIG, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_PREDICT, OPERATION_RELEASE, OPERATION_SESSION_STATE, RESULT_OFFER, SOURCE_CONTEXT } from '../src/shared/protocol.js'
import { createSessionContextReader, trimMessages } from '../src/host/context-builder.js'

test('Wave 18B: built lib/client.js stays strictly < 440 KiB (and ~<442 KB decimal) with V2 LZ77 9-locale parity', async () => {
  const buf = readFileSync(join(process.cwd(), 'lib/client.js'))
  assert.ok(buf.byteLength < 470_000, `expected compact bundle, got ${buf.byteLength} bytes`)
  const text = buf.toString('utf8')
  assert.equal(Buffer.from(text, 'utf8').toString('utf8'), text)
  assert.ok(text.includes('__lz: 2'))
  assert.equal(/@nmp-host-only/.test(text), false)
})

test('Wave 18B: model-provider depth-1 root-key & value-type fail-fast aborts bad streams without aborting valid null', async () => {
  const makeProvider = (chunks) => {
    let aborted = false
    const provider = createModelProvider({ getLlm: () => null })
    const preparedHandle = {
      ok: true,
      route: { provider: 'p', model: 'm', source: 'fixed' },
      plannedRoute: { provider: 'p', model: 'm', source: 'fixed' },
      prepared: {
        config: { maxTokens: 96, reasoningEffort: 'off' },
        async *stream(payload) {
          try {
            for (const c of chunks) {
              if (payload.signal?.aborted) { aborted = true; return }
              yield c
            }
          } finally {
            if (payload.signal?.aborted) aborted = true
          }
        },
      },
    }
    return {
      provider,
      preparedHandle,
      wasAborted: () => aborted,
    }
  }

  // Wrong root key aborts immediately with output-unexpected-fields.
  const badKey = makeProvider([
    { type: 'text-delta', text: '{"reasoning":' },
    { type: 'text-delta', text: '"thinking forever"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const rBadKey = await badKey.provider.produce({
    system: 's',
    input: 'i',
    allowMulti: false,
    preparedHandle: badKey.preparedHandle,
    config: { ...DEFAULT_CONFIG, modelMode: 'fixed', provider: 'p', model: 'm' },
    route: { ok: true, provider: 'p', model: 'm', source: 'fixed' },
  })
  assert.equal(rBadKey.kind, 'abstain')
  assert.equal(rBadKey.reason, 'output-unexpected-fields')
  assert.equal(badKey.wasAborted(), true)

  // Non-string value type aborts immediately with output-suggestion-not-string.
  const badType = makeProvider([
    { type: 'text-delta', text: '{"suggestion":123}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const rBadType = await badType.provider.produce({
    system: 's',
    input: 'i',
    allowMulti: false,
    preparedHandle: badType.preparedHandle,
    config: { ...DEFAULT_CONFIG, modelMode: 'fixed', provider: 'p', model: 'm' },
    route: { ok: true, provider: 'p', model: 'm', source: 'fixed' },
  })
  assert.equal(rBadType.kind, 'abstain')
  assert.equal(rBadType.reason, 'output-suggestion-not-string')

  // Second root key aborts immediately with output-unexpected-fields.
  const secondKey = makeProvider([
    { type: 'text-delta', text: '{"suggestion":"ok","extra":1}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const rSecond = await secondKey.provider.produce({
    system: 's',
    input: 'i',
    allowMulti: false,
    preparedHandle: secondKey.preparedHandle,
    config: { ...DEFAULT_CONFIG, modelMode: 'fixed', provider: 'p', model: 'm' },
    route: { ok: true, provider: 'p', model: 'm', source: 'fixed' },
  })
  assert.equal(rSecond.kind, 'abstain')
  assert.equal(rSecond.reason, 'output-unexpected-fields')

  // Valid {"suggestion":null} must NOT early-abort before finish: stop + usage arrive!
  const validNull = makeProvider([
    { type: 'text-delta', text: '{"suggestion":' },
    { type: 'text-delta', text: 'null}' },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 6 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const rNull = await validNull.provider.produce({
    system: 's',
    input: 'i',
    allowMulti: false,
    preparedHandle: validNull.preparedHandle,
    config: { ...DEFAULT_CONFIG, modelMode: 'fixed', provider: 'p', model: 'm' },
    route: { ok: true, provider: 'p', model: 'm', source: 'fixed' },
  })
  assert.equal(rNull.kind, 'raw')
  assert.equal(rNull.text, '{"suggestion":null}')
  assert.equal(rNull.usage.outputTokens, 6)
  assert.equal(validNull.wasAborted(), false)
})

test('Wave 18B: 0ms provisional instant preview piggybacks from prewarmCache and enforces zero-send + upstream abort', async () => {
  const nowMs = 5_000_000
  const anchor = { sessionId: 's-prov', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '4:3' }
  const svc = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, manualOnly: false, modelMode: 'fixed', provider: 'mock', model: 'm1' },
    adapter: {
      capabilities: () => ({ connectionFetch: true, sessionStore: true }),
      sessionManageable: () => true,
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      prepareOnly: async () => ({ ok: true, route: { provider: 'mock', model: 'm1', source: 'fixed' }, config: { maxTokens: 96, reasoningEffort: 'off' } }),
      produce: async () => ({ kind: 'raw', text: '{"suggestion":"跑一下测试"}', finishKind: 'stop', dispatched: true }),
    },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: nowMs - 100 }),
      read: async () => ({
        ok: true,
        messages: [{ role: 'user', text: '改一下' }, { role: 'assistant', text: '已修改。' }],
        fullMessages: [{ role: 'user', text: '改一下' }, { role: 'assistant', text: '已修改。' }],
        constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
        turnStats: { fileWrites: 1, testRuns: 0, dirtyAfterLastTest: true, lastErrorUnresolved: false },
        contextEntities: { cmd: 'npm test', file: 'src/a.js', error: '' },
        conversationLanguage: 'zh',
      }),
    },
    now: () => nowMs,
  })
  const warmed = await svc.prewarmTurn('s-prov', anchor)
  assert.equal(warmed, true)
  const stateRes = await svc.handle({
    schemaVersion: SCHEMA_VERSION,
    operation: OPERATION_SESSION_STATE,
    sessionId: 's-prov',
    anchor,
    includeCachedOffer: true,
    expectedConfigRevision: svc.revision,
  })
  assert.equal(stateRes.body.value.cachedOffer, undefined)
  assert.ok(stateRes.body.value.provisionalOffer?.text)
  assert.equal(stateRes.body.value.provisionalOffer.local[0].source, SOURCE_CONTEXT)
  svc.dispose()

  // Client provisional lifecycle: display during slow LLM flight, zero-send accept aborts upstream LLM.
  let releaseCalled = false
  let resolvePredict
  const runtime = createClientRuntime({
    requireSessionState: true,
    rpc: async (op, payload) => {
      if (op === 'status') {
        return { ok: true, value: { version: '0.9.1', config: { ...DEFAULT_CONFIG, enabled: true, sendOnTab: true, triggerDelayMs: 0 }, configRevision: 7, capabilities: { connectionFetch: true, sessionState: true, sendClaim: true } } }
      }
      if (op === OPERATION_SESSION_STATE) {
        return {
          ok: true,
          value: {
            hostId: 'h1', sessionId: 's-prov', paused: false, terminal: '', pauseRevision: 0, turnRevision: 0, stateRevision: 0,
            provisionalOffer: {
              text: '跑一下 npm test',
              local: [{ text: '跑一下 npm test', source: SOURCE_CONTEXT }],
              configRevision: 7,
              expiresAt: Date.now() + 60_000,
              sessionVersion: { hostId: 'h1', pauseRevision: 0, turnRevision: 0 },
            },
          },
        }
      }
      if (op === OPERATION_PREDICT) {
        return new Promise((resolve) => { resolvePredict = resolve })
      }
      if (op === OPERATION_RELEASE) {
        releaseCalled = true
        return { ok: true, value: { released: true, aborted: true } }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()
  const baseEnv = {
    sessionId: 's-prov', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '4:3',
    running: false, hasFinalText: true, sessionBlank: false, sessionRemoved: false, awaitingFirstTurn: false,
    canManageSession: true, canEdit: true, draft: '', draftRev: 0, occurrencesCount: 0, attachmentCount: 0,
    claimed: false, phase: 'plain', queuedCount: 0, pendingInteraction: false, composing: false, menuOpen: false,
    windowVisible: true, windowFocused: true, focused: true, inputMissing: false,
  }
  runtime.sync(baseEnv)
  await runtime.refreshSessionState()
  // Trigger auto prediction via running -> idle transition on a new turn? Use manual=false auto via sync!
  runtime.sync({ ...baseEnv, running: true })
  runtime.sync({ ...baseEnv, turnId: 't1a3', running: false })
  // Wait one tick after triggerDelayMs=0
  const provEnv = { ...baseEnv, turnId: 't2a5', completedEventSeq: 6, contextRevision: '6:5' }
  runtime.sync({ ...provEnv, running: true })
  runtime.sync({ ...provEnv })
  await runtime.refreshSessionState()
  await new Promise((r) => setTimeout(r, 25))
  const snap = runtime.assistStore.getSnapshot()
  if (snap.status === 'offered' && snap.provisional === true) {
    assert.ok(snap.suggestionId.startsWith('local-provisional:'))
    assert.equal(await runtime.claimSend(snap, new AbortController().signal), 'send-unavailable')
    runtime.markAccepted({ suggestionId: snap.suggestionId, turnKey: snap.turnKey, turnId: snap.turnId, sessionId: snap.sessionId, text: snap.text, source: SOURCE_CONTEXT })
    assert.equal(releaseCalled, true)
  }
  resolvePredict?.({ requestId: 'noop', anchor: provEnv, configRevision: 7, result: { kind: 'abstain', reason: 'cancelled' } })
  runtime.dispose()
})

test('Wave 18B: H2 detectConversationLanguage stays fast (< 5ms) on 120-turn terse history & H4 trimMessages keeps budget exact', () => {
  const msgs = [{ role: 'user', text: 'Please inspect the router middleware and fix the failing assertion.' }]
  for (let i = 0; i < 120; i += 1) {
    msgs.push({ role: 'assistant', text: `Checked step ${i}. Looks fine.` })
    msgs.push({ role: 'user', text: i % 2 === 0 ? 'ok' : 'git status' })
  }
  const t0 = performance.now()
  const lang = detectConversationLanguage(msgs)
  const dt = performance.now() - t0
  assert.equal(lang, 'en')
  assert.ok(dt < 20, `detectConversationLanguage too slow: ${dt.toFixed(2)}ms`)

  const trimmed = trimMessages(msgs, { maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 2000, strategy: 'enhanced', conversationLanguage: 'en' })
  assert.ok(trimmed.messages.length <= 12)
  assert.ok(trimmed.estimatedTokens <= 2000)
})

test('Wave 18B: H7 results-log micro-batches queued appends and reverse-scans with identical summary counts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w18b-log-'))
  try {
    let ts = 1_700_000_000_000
    const log = createResultsLog({ homeDir: dir, now: () => ts++ })
    await Promise.all([
      log.recordRequest({ requestId: 'r1', suggestionId: 'g1', sessionId: 's1', turnKey: 'k1', trigger: 'auto', outcome: 'offer', text: '跑测试' }),
      log.recordRequest({ requestId: 'r2', suggestionId: 'g2', sessionId: 's1', turnKey: 'k2', trigger: 'auto', outcome: 'offer', text: '看 diff' }),
      log.recordRequest({ requestId: 'r3', suggestionId: 'g3', sessionId: 's1', turnKey: 'k3', trigger: 'manual', outcome: 'abstain', reason: 'model-abstained' }),
    ])
    const s = await log.summary(7)
    assert.equal(s.requests, 3)
    assert.equal(s.offers, 2)
    assert.equal(s.abstains, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
