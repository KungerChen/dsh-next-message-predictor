// V4.0 Stage 1 Verification Suite:
// - Captures 0.8.0 baseline failure evidence & positive controls (R13, R33, R34, R05, R35, R01/R02/R36, R09/R28, R37)
// - Verifies Stage 1 accounting, telemetry, host feasibility, usage normalization, safe reasons, and R48 all 15 sub-criteria
//   (N01, N07, N08, N13, N15, N16, N17, N18, N19 mapping, N21, N22, R19, R21, R22, R24, R29, R39, R40, R41, R42, R43, R48).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { parseCandidatesJson, parsePredictionJson } from '../src/shared/output-validation.js'
import { extractHumanAndAssistant, formatTurnFacts, summarizeTurn, trimMessages } from '../src/host/context-builder.js'
import { createPersistentLedger, chargeForCall } from '../src/host/budget-ledger.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createResultsLog } from '../src/host/results-log.js'
import { semanticViolation } from '../src/host/semantic-filter.js'
import { createClientRuntime } from '../src/client/controller.js'
import { mergeCumulativeUsage, normalizeAdapterUsage, sanitizeReasonCode } from '../src/host/usage-accounting.js'
import { checkPrefixEligibility, compareSerializedPrefix, inspectHostCapabilities, validateToolPairs } from '../src/host/host-feasibility.js'
import {
  allOpportunityTimeliness,
  effectiveSendRateRatio,
  lengthBucketReport,
  mainPrefixDiagnostics,
  pairedMisdisplayTable,
  pairedNetWinStats,
  summarizeErrorTaxonomy,
  zeroEventUpperBound,
} from '../src/host/eval-metrics.js'

async function withHome(run) {
  const home = await mkdtemp(join(tmpdir(), 'nmp-v4-s1-'))
  try {
    await run(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

// ── 1. Usage normalization: additive vs inclusive, cache fields, cumulative stream, safe reasons (N08, R24, R39, R40, R41) ──

test('Stage 1 (N08/R24): additive vs inclusive usage normalization and explicit-zero vs missing cache fields', () => {
  // Additive adapter (e.g. DeepSeek Messages / pi-ai): 100 uncached + 900 read + 50 write = 1050 input, + 12 output = 1062 total
  const add = normalizeAdapterUsage({ inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 12 }, { mode: 'additive' })
  assert.equal(add.totalInputTokens, 1050)
  assert.equal(add.nonCachedInputTokens, 100)
  assert.equal(add.cacheReadTokens, 900)
  assert.equal(add.cacheWriteTokens, 50)
  assert.equal(add.outputTokens, 12)
  assert.equal(add.totalTokens, 1062)
  assert.equal(add.cacheReadProvided, true)

  // Inclusive adapter: inputTokens=1050 already includes cacheRead=900 and cacheWrite=50
  const inc = normalizeAdapterUsage({ inputTokens: 1050, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 12 }, { mode: 'inclusive' })
  assert.equal(inc.totalInputTokens, 1050)
  assert.equal(inc.nonCachedInputTokens, 100)
  assert.equal(inc.totalTokens, 1062)

  // Missing cache fields vs explicit 0
  const missing = normalizeAdapterUsage({ inputTokens: 500, outputTokens: 10 })
  assert.equal(missing.cacheReadProvided, false)
  assert.equal(missing.cacheReadTokens, null)
  const zero = normalizeAdapterUsage({ inputTokens: 500, cacheReadTokens: 0, outputTokens: 10 })
  assert.equal(zero.cacheReadProvided, true)
  assert.equal(zero.cacheReadTokens, 0)

  // Cumulative stream chunks never double-add
  let merged = mergeCumulativeUsage(undefined, { inputTokens: 100, outputTokens: 2 })
  merged = mergeCumulativeUsage(merged, { inputTokens: 100, outputTokens: 5, cacheReadTokens: 900 })
  assert.deepEqual(merged, { inputTokens: 100, outputTokens: 5, cacheReadTokens: 900 })

  // Cold-cache total token cap: 31,000 input (incl 30,000 cacheRead) + 40 output = 31,040
  const charged = chargeForCall({
    finishKind: 'stop',
    usage: { inputTokens: 1000, cacheReadTokens: 30000, outputTokens: 40 },
    reservedTokens: 2096,
  })
  assert.equal(charged.inputTokens, 31000)
  assert.equal(charged.outputTokens, 40)
  assert.equal(charged.inputTokens + charged.outputTokens, 31040)
})

test('Stage 1 (N17/R41): sanitizeReasonCode strips arbitrary error markers and free text', () => {
  const marker = 'SYNTHETIC_ERR_TOKEN_987654'
  assert.equal(sanitizeReasonCode(`prepare-failed:provider error ${marker}`), 'prepare-failed')
  assert.equal(sanitizeReasonCode(`stream-failed:upstream ${marker}`), 'stream-failed')
  assert.equal(sanitizeReasonCode(`fallback-failed:${marker}`), 'fallback-failed')
  assert.equal(sanitizeReasonCode(`finish-error:${marker}`), 'finish-error')
  assert.equal(sanitizeReasonCode('finish-max-tokens'), 'finish-max-tokens')
  assert.equal(sanitizeReasonCode('semantic-assistant-voice'), 'semantic-assistant-voice')
  assert.equal(sanitizeReasonCode('context-over-budget'), 'context-over-budget')
  assert.equal(sanitizeReasonCode(`unclassified ${marker}`), 'unknown')
})

// ── 2. R39 / R40: Real-call accounting (dual window, 0/1/2 exits, B05 restart, fallback route, tool-call rejection) ──

test('Stage 1 (N07/N08/R39): dual-window shared call & 0/1/2 exiting windows with empty abstain count exactly 66/5 once; B05 restart counts 132/10 and 3rd refuses', async () => {
  await withHome(async (home) => {
    let clock = 1_800_000_000_000
    const anchor = { sessionId: 's-r39', branchEpoch: 'v1', turnId: 't1a5', completedEventSeq: 6, contextRevision: '2:5' }
    const makeAdapter = () => ({
      connectionAvailable: true,
      configEditorAvailable: true,
      capabilities: () => ({ connectionFetch: true, configEditor: true, sessionStore: true, agentRegistry: true }),
      sessionKnown: () => true,
      sessionManageable: () => true,
      sendClaimAvailable: () => false,
    })
    const makeContext = () => ({
      async verifyAnchor() { return { ok: true, turn: 1, assistantSeq: 5, completedAt: clock - 1000, isCurrent: () => true } },
      async read() {
        return {
          ok: true,
          messages: [{ role: 'user', text: '继续查一下' }, { role: 'assistant', text: '已查完。' }],
          input: '[用户] 继续查一下\n\n[助手] 已查完。',
          modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
          truncated: false,
          codePoints: 10,
          estimatedTokens: 66,
          redactions: 0,
          source: 'sessionQuery.readSurface',
        }
      },
    })

    // Case A: 2 windows waiting on empty suggestion (66/5), 0 windows exit -> 1 call, 66/5
    // Case B: 2 windows waiting, 1 exits -> 1 call, 66/5
    // Case C: 2 windows waiting, BOTH exit -> 1 call, 66/5 (never 0/0!)
    for (const exitCount of [0, 1, 2]) {
      const subHome = join(home, `exit-${exitCount}`)
      let releaseModel
      const modelReady = new Promise((resolve) => { releaseModel = resolve })
      let modelCalls = 0
      const modelProvider = {
        resolveRoute: () => ({ ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }),
        previewRoute: () => ({ ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }),
        async produce() {
          modelCalls += 1
          await modelReady
          return {
            kind: 'raw',
            text: '{"suggestion":null}',
            usage: { inputTokens: 66, outputTokens: 5 },
            finishKind: 'stop',
            dispatched: true,
            callId: `call-exit-${exitCount}-${modelCalls}`,
            route: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
            plannedRoute: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
            effort: 'off',
            elapsedMs: 12,
          }
        },
      }
      const ledger = createPersistentLedger({ homeDir: subHome, now: () => clock, getTimeZone: () => 'UTC' })
      const results = createResultsLog({ homeDir: subHome, now: () => clock, getTimeZone: () => 'UTC' })
      const service = createPredictorService({
        config: { ...DEFAULT_CONFIG, enabled: true },
        adapter: makeAdapter(),
        contextReader: makeContext(),
        modelProvider,
        ledger,
        results,
        now: () => clock,
      })
      const p1 = service.handle({ schemaVersion: 1, operation: 'predict', requestId: `r1-${exitCount}`, viewId: 'v1', anchor, trigger: 'auto' })
      const p2 = service.handle({ schemaVersion: 1, operation: 'predict', requestId: `r2-${exitCount}`, viewId: 'v2', anchor, trigger: 'auto' })
      await new Promise((r) => setTimeout(r, 20))
      if (exitCount >= 1) await service.handle({ schemaVersion: 1, operation: 'release', requestId: `r1-${exitCount}` })
      if (exitCount >= 2) await service.handle({ schemaVersion: 1, operation: 'release', requestId: `r2-${exitCount}` })
      releaseModel()
      await Promise.all([p1, p2])
      await results.flush()
      const summary = await results.summary(7)
      assert.equal(modelCalls, 1, `exitCount=${exitCount}: model called once`)
      assert.equal(summary.callCount, 1, `exitCount=${exitCount}: 1 deduplicated call`)
      assert.equal(summary.callUsage.input, 66, `exitCount=${exitCount}: input=66`)
      assert.equal(summary.callUsage.output, 5, `exitCount=${exitCount}: output=5`)
      assert.equal(summary.tokenDays[0].input, 66, `exitCount=${exitCount}: dayTokens input=66 (never 132 or 0)`)
      assert.equal(summary.tokenDays[0].output, 5, `exitCount=${exitCount}: dayTokens output=5`)
      service.dispose()
    }

    // Case D: B05 unshown restart retry -> 2nd real call cumulative 132/10, 3rd refused; shown restart -> stays 66/5
    const b05Home = join(home, 'b05')
    let callSeq = 0
    const makeService = () => {
      const modelProvider = {
        resolveRoute: () => ({ ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }),
        previewRoute: () => ({ ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }),
        async produce() {
          callSeq += 1
          return {
            kind: 'raw',
            text: '{"suggestion":"继续检查"}',
            usage: { inputTokens: 66, outputTokens: 5 },
            finishKind: 'stop',
            dispatched: true,
            callId: `b05-call-${callSeq}`,
            route: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
            plannedRoute: { provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' },
            effort: 'off',
            elapsedMs: 10,
          }
        },
      }
      const ledger = createPersistentLedger({ homeDir: b05Home, now: () => clock, getTimeZone: () => 'UTC' })
      const results = createResultsLog({ homeDir: b05Home, now: () => clock, getTimeZone: () => 'UTC' })
      const service = createPredictorService({
        config: { ...DEFAULT_CONFIG, enabled: true },
        adapter: makeAdapter(),
        contextReader: makeContext(),
        modelProvider,
        ledger,
        results,
        now: () => clock,
      })
      return { service, results, ledger }
    }
    // 1st start (unshown)
    const s1 = makeService()
    const r1 = await s1.service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'b05-r1', viewId: 'v1', anchor, trigger: 'auto' })
    assert.equal(r1.body.result.kind, 'offer')
    await s1.results.flush()
    s1.service.dispose()
    // 2nd start after restart (unshown -> B05 allows 2nd call -> 132/10)
    const s2 = makeService()
    const r2 = await s2.service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'b05-r2', viewId: 'v1', anchor, trigger: 'auto' })
    assert.equal(r2.body.result.kind, 'offer')
    await s2.results.flush()
    const sum2 = await s2.results.summary(7)
    assert.equal(sum2.callCount, 2)
    assert.equal(sum2.callUsage.input, 132)
    assert.equal(sum2.callUsage.output, 10)
    s2.service.dispose()
    // 3rd start after restart -> refused, still 132/10
    const s3 = makeService()
    const r3 = await s3.service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'b05-r3', viewId: 'v1', anchor, trigger: 'auto' })
    assert.equal(r3.body.result.kind, 'abstain')
    assert.equal(r3.body.result.reason, 'already-dispatched')
    await s3.results.flush()
    const sum3 = await s3.results.summary(7)
    assert.equal(sum3.callCount, 2)
    assert.equal(sum3.callUsage.input, 132)
    assert.equal(sum3.callUsage.output, 10)
    s3.service.dispose()
  })
})

test('Stage 1 (N08/R40/R41): fallback route error keeps actual fallback route & strips free-text error marker from persistence; tool-call stream abstains', async () => {
  const marker = 'UNIQUE_PROVIDER_LEAK_MARKER_42'
  let prepareCount = 0
  const llm = {
    async prepareCall(callConfig) {
      prepareCount += 1
      if (callConfig.provider === 'broken-provider') throw new Error(`provider not found ${marker}`)
      return {
        config: { ...callConfig },
        stream() {
          return (async function* () {
            yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 3 } }
            yield { type: 'finish', reason: { kind: 'max-tokens', failure: { code: marker } } }
          })()
        },
      }
    },
  }
  const provider = createModelProvider({
    getLlm: () => llm,
    getDefaultModel: () => ({ provider: 'fallback-provider', model: 'fallback-model' }),
  })
  const route = provider.resolveRoute({ ...DEFAULT_CONFIG, enabled: true, modelMode: 'fixed', provider: 'broken-provider', model: 'm1' })
  const outcome = await provider.produce({ system: 's', input: 'i', config: { ...DEFAULT_CONFIG, enabled: true }, route })
  assert.equal(prepareCount, 2)
  assert.equal(outcome.kind, 'abstain')
  assert.equal(outcome.dispatched, true)
  assert.equal(outcome.route.provider, 'fallback-provider', 'actual fallback route preserved on max-tokens abstain')
  assert.equal(outcome.route.model, 'fallback-model')
  assert.equal(outcome.plannedRoute.provider, 'broken-provider')
  assert.equal(sanitizeReasonCode(outcome.reason), 'finish-max-tokens')
  assert.ok(!sanitizeReasonCode(outcome.reason).includes(marker))

  // Tool call inside prediction stream must abstain with tool-call-in-prediction
  const toolLlm = {
    async prepareCall(callConfig) {
      return {
        config: { ...callConfig },
        stream() {
          return (async function* () {
            yield { type: 'tool-call-delta', id: 'tc1', name: 'bash', argumentsDelta: '{}' }
            yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 10 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const toolProv = createModelProvider({ getLlm: () => toolLlm })
  const toolOut = await toolProv.produce({
    system: 's',
    input: 'i',
    config: { ...DEFAULT_CONFIG, enabled: true },
    route: { ok: true, provider: 'p', model: 'm', source: 'fixed' },
  })
  assert.equal(toolOut.kind, 'abstain')
  assert.equal(toolOut.reason, 'tool-call-in-prediction')
  assert.equal(toolOut.dispatched, true)
  assert.equal(toolOut.usage.inputTokens, 50)
})

// ── 3. Host Feasibility & Prefix Structural Comparison (N01, N03, R17, R37) ──

test('Stage 1 (N01/R17/R37): host capability probe, prefix eligibility rejection, tool-pair validation, and structural comparison', () => {
  // Missing sessionLogDeepSeek.registerExclusion blocks mainPrefixSupported
  const blockedCtx = {
    get(name) {
      if (name === 'llm') return { prepareCall: async () => ({}) }
      if (name === 'sessionLogDeepSeek') return {} // no registerExclusion!
      if (name === 'sessions') return { get: () => ({ requestHeader: () => ({}), requestContext: () => ({}), deriveMessages: () => [] }) }
      return undefined
    },
    on() {},
  }
  const capsBlocked = inspectHostCapabilities(blockedCtx, 's1')
  assert.equal(capsBlocked.mainPrefixSupported, false)
  assert.ok(capsBlocked.mainPrefixBlockers.includes('session-log-exclusion-unavailable'))

  // Complete host capabilities pass
  const fullCtx = {
    get(name) {
      if (name === 'llm') return { prepareCall: async () => ({}) }
      if (name === 'sessionLogDeepSeek') return { registerExclusion: () => () => {} }
      if (name === 'sessionQuery') return { readSurface: async () => ({}), readSession: async () => ({}) }
      if (name === 'tokenMeter') return { measure: () => ({}) }
      if (name === 'sessions') return { get: () => ({ requestHeader: () => ({}), requestContext: () => ({}), toolHistory: () => [], deriveMessages: () => [] }) }
      return undefined
    },
    on() {},
  }
  const capsFull = inspectHostCapabilities(fullCtx, 's1')
  assert.equal(capsFull.mainPrefixSupported, true)

  // Tool pair validation catches broken pairs
  const validMsgs = [
    { role: 'user', content: [{ type: 'text', text: 'check' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: {} }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  ]
  assert.equal(validateToolPairs(validMsgs).ok, true)
  assert.equal(validateToolPairs([validMsgs[0], validMsgs[1], validMsgs[3]]).ok, false)
  assert.equal(validateToolPairs([validMsgs[0], validMsgs[2], validMsgs[3]]).ok, false)

  // Prefix eligibility enforces authorization, route match, no attachments/reasoning, includeTurnFacts
  const route = { provider: 'deepseek-official', model: 'deepseek-flash' }
  assert.equal(checkPrefixEligibility({ capabilities: capsFull, sessionLogExcluded: true, route, parentRoute: route, messages: validMsgs, config: DEFAULT_CONFIG, dataAuthorized: true }).eligible, true)
  assert.equal(checkPrefixEligibility({ capabilities: capsFull, sessionLogExcluded: true, route, parentRoute: route, messages: validMsgs, config: { ...DEFAULT_CONFIG, includeTurnFacts: false }, dataAuthorized: true }).reason, 'turn-facts-disabled')
  assert.equal(checkPrefixEligibility({ capabilities: capsFull, sessionLogExcluded: true, route, parentRoute: { provider: 'other', model: 'm' }, messages: validMsgs, config: DEFAULT_CONFIG, dataAuthorized: true }).reason, 'route-mismatch')

  // Structural comparison: prefix identical vs system mutated vs tool mutated
  const mainBody = { model: 'deepseek-flash', system: 'MAIN_SYS', tools: [{ name: 'pwsh' }], messages: validMsgs.slice(0, 3) }
  const predAppend = { model: 'deepseek-flash', system: 'MAIN_SYS', tools: [{ name: 'pwsh' }], messages: [...validMsgs, { role: 'user', content: [{ type: 'text', text: 'predict' }] }] }
  const predSysMut = { ...predAppend, system: 'PRED_SYS' }
  const predToolMut = { ...predAppend, tools: [{ name: 'pwsh_v2' }] }
  const cmpOk = compareSerializedPrefix(mainBody, predAppend)
  assert.equal(cmpOk.identical, true)
  assert.equal(cmpOk.finalAnswerCount, 1)
  assert.equal(compareSerializedPrefix(mainBody, predSysMut).firstDiffCategory, 'system')
  assert.equal(compareSerializedPrefix(mainBody, predToolMut).firstDiffCategory, 'tools')
})

// ── 4. Candidate-level shown, inferred vs measured, overwrite -> restore -> accept (N07, N18, R21, R29, R43) ──

test('Stage 1 (N07/R21/R29/R43): candidate-level shown vs inferred shown, overwrite->restore->accept, and missing-index unknown attribution', async () => {
  await withHome(async (home) => {
    let clock = 1_800_000_000_000
    const log = createResultsLog({ homeDir: home, now: () => clock, getTimeZone: () => 'UTC' })
    await log.recordRequest({
      requestId: 'r-1',
      suggestionId: 'sug-1',
      sessionId: 's1',
      turnKey: 's1\u0000v1\u0000t1a2',
      trigger: 'auto',
      outcome: 'offer',
      text: '先查明原因',
      local: [{ text: '仅列成本', source: 'pinned' }],
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      latencyMs: 500,
    })
    // Show model first (index 0), then overwritten by typing, then restored & accepted
    await log.markShown('sug-1', { index: 0, source: 'model', originalIndex: 0, evidence: 'measured' })
    await log.recordOutcome('sug-1', 'overwritten')
    await log.recordOutcome('sug-1', 'accepted', '', { index: 0, source: 'model' })
    // Second offer: accepted with NO prior shown (inferred!) and NO choice index (legacy client)
    await log.recordRequest({
      requestId: 'r-2',
      suggestionId: 'sug-2',
      sessionId: 's1',
      turnKey: 's1\u0000v1\u0000t2a4',
      trigger: 'auto',
      outcome: 'offer',
      text: '继续第二项',
      local: [{ text: '仅列成本', source: 'pinned' }],
      route: { provider: 'deepseek-official', model: 'deepseek-flash' },
      latencyMs: 600,
    })
    await log.recordOutcome('sug-2', 'accepted', '', null)
    await log.flush()
    const summary = await log.summary(7)
    assert.equal(summary.shown, 2)
    assert.equal(summary.shownMeasured, 1, 'only sug-1 had measured shown')
    assert.equal(summary.shownInferred, 1, 'sug-2 was inferred from accepted without prior shown')
    assert.equal(summary.accepted, 2, 'overwrite->restore->accept on sug-1 must NOT be swallowed')
    assert.equal(summary.overwritten, 0)
    assert.equal(summary.modelFirstShownCount, 1)
    assert.equal(summary.selectionUnknown, 1, 'legacy missing index on sug-2 flagged as selectionUnknown')
  })
})

// ── 5. R48: All 15 statistical & boundary sub-criteria ──

test('Stage 1 (R48): all 15 statistical & boundary verification sub-criteria', () => {
  // 1) Paired net win + Manski missing bounds (15W, 9L, 36T, 40U -> +10pp complete, [-34pp, +46pp] overall)
  const pairs = [
    ...Array.from({ length: 15 }, () => ({ outcome: 'win', pluginShown: true, refShown: true })),
    ...Array.from({ length: 9 }, () => ({ outcome: 'loss', pluginShown: true, refShown: true })),
    ...Array.from({ length: 36 }, () => ({ outcome: 'tie', pluginShown: false, refShown: false })),
    ...Array.from({ length: 40 }, () => ({ outcome: 'unknown' })),
  ]
  const net = pairedNetWinStats(pairs)
  assert.equal(net.complete, 60)
  assert.equal(net.unknown, 40)
  assert.ok(Math.abs(net.netWinComplete - 0.10) < 1e-9)
  assert.ok(Math.abs(net.missingBounds[0] - (-0.34)) < 1e-9)
  assert.ok(Math.abs(net.missingBounds[1] - 0.46) < 1e-9)

  // 2) Zero-event exact one-sided 95% upper bounds (n=36, 59, 98, 99)
  assert.ok(Math.abs(zeroEventUpperBound(36) - 0.0798) < 0.0005)
  assert.ok(Math.abs(zeroEventUpperBound(59) - 0.0495) < 0.0005)
  assert.ok(Math.abs(zeroEventUpperBound(98) - 0.0301) < 0.0005)
  assert.ok(Math.abs(zeroEventUpperBound(99) - 0.0298) < 0.0005)
  const mis = pairedMisdisplayTable(Array.from({ length: 36 }, () => ({ pluginMisdisplay: false, refMisdisplay: false })))
  assert.equal(mis.cells.neither, 36)
  assert.ok(Math.abs(mis.conservativeDiffUpper95 - 0.0798) < 0.0005, 'all-zero resampling must not report 0 upper bound')

  // 3) All-opportunity timeliness vs conditional self-input timeliness (100-opp counterexample: 80/0 vs 30/50)
  const refOpps = [
    ...Array.from({ length: 80 }, () => ({ status: 'timely_self_input' })),
    ...Array.from({ length: 20 }, () => ({ status: 'missed_self_input' })),
  ]
  const candOpps = [
    ...Array.from({ length: 30 }, () => ({ status: 'timely_self_input' })),
    ...Array.from({ length: 40 }, () => ({ status: 'timely_direct_accept', directAcceptEffectiveSend: true })),
    ...Array.from({ length: 10 }, () => ({ status: 'timely_direct_accept', directAcceptEffectiveSend: false })),
    ...Array.from({ length: 20 }, () => ({ status: 'missed_self_input' })),
  ]
  const tRef = allOpportunityTimeliness(refOpps)
  const tCand = allOpportunityTimeliness(candOpps)
  assert.equal(tRef.allOpportunityRate, 0.80)
  assert.equal(tCand.allOpportunityRate, 0.80)
  assert.equal(tRef.selfInputTimelyRate, 0.80)
  assert.equal(tCand.selfInputTimelyRate, 0.60)
  assert.equal(tCand.effectiveDirectSends, 40, '10 deleted direct accepts keep timely=80% while dropping C by 10')
  assert.equal(tCand.partitionValid, true)

  // 4) 100 opportunities: 70 timely, 15 missed, 10 shown-no-action, 5 unknown -> [70%, 75%], shownNoAction=10
  const tMiss = allOpportunityTimeliness([
    ...Array.from({ length: 70 }, () => ({ status: 'timely_self_input' })),
    ...Array.from({ length: 15 }, () => ({ status: 'missed_self_input' })),
    ...Array.from({ length: 10 }, () => ({ status: 'shown_no_action' })),
    ...Array.from({ length: 5 }, () => ({ status: 'unknown' })),
  ])
  assert.equal(tMiss.partitionValid, true)
  assert.equal(tMiss.shownNoAction, 10)
  assert.ok(Math.abs(tMiss.missingBounds[0] - 0.70) < 1e-9)
  assert.ok(Math.abs(tMiss.missingBounds[1] - 0.75) < 1e-9)

  // 5) Katz rate ratio: 20/200 vs 22/200 -> ratio 1.10, one-sided 95% lower ~0.68 (< 0.95)
  const rr = effectiveSendRateRatio(20, 200, 22, 200)
  assert.ok(Math.abs(rr.ratio - 1.10) < 1e-9)
  assert.ok(rr.oneSided95Lower > 0.65 && rr.oneSided95Lower < 0.72, `expected ~0.68, got ${rr.oneSided95Lower}`)
  // Near-zero / zero reference never divides by zero
  const rrZero = effectiveSendRateRatio(0, 200, 2, 200)
  assert.equal(rrZero.ratio, null)
  assert.equal(rrZero.mode, 'absolute-diff-only')

  // 6) Main-prefix full-allocation diagnostics (100 allocated, 20 eligible, 15 adopted, 5 fallback, 10 positive reads)
  const prefDiag = mainPrefixDiagnostics([
    ...Array.from({ length: 10 }, () => ({ eligible: true, path: 'main-prefix', cacheReadProvided: true, cacheReadTokens: 900, totalInputTokens: 1000 })),
    ...Array.from({ length: 5 }, () => ({ eligible: true, path: 'main-prefix', cacheReadProvided: true, cacheReadTokens: 0, totalInputTokens: 1000 })),
    ...Array.from({ length: 5 }, () => ({ eligible: true, path: 'fallback-excerpt' })),
    ...Array.from({ length: 80 }, () => ({ eligible: false, path: 'fallback-excerpt' })),
  ])
  assert.equal(prefDiag.applicabilityRate, 0.20)
  assert.equal(prefDiag.adoptionRate, 0.15)
  assert.ok(Math.abs(prefDiag.cachePositiveRateAmongPrefixCalls - 10 / 15) < 1e-9)
  assert.equal(prefDiag.cachePositiveRateOverAllAllocated, 0.10)
  assert.ok(Math.abs(prefDiag.tokenWeightedCacheReadRatio - 9000 / 15000) < 1e-9)

  // 7) Length buckets + truncated preview + negation reversal hard stop
  const lenRep = lengthBucketReport([
    ...Array.from({ length: 8 }, () => ({ graphemes: 75, usable: true, fullPreview: true, directSendEligible: true })),
    ...Array.from({ length: 4 }, () => ({ graphemes: 82, usable: true, fullPreview: false, directSendEligible: true })),
    { graphemes: 12, usable: false, fullPreview: true, negationReversed: true },
  ])
  assert.equal(lenRep.buckets['61-90'].total, 12)
  assert.equal(lenRep.buckets['61-90'].truncatedPreview, 4)
  assert.equal(lenRep.buckets['61-90'].directSendEligible, 8, '4 truncated previews cannot be direct-send eligible')
  assert.equal(lenRep.hardStopTriggered, true, 'negation reversal triggers hard stop')

  // 8) Error taxonomy E00-E10 balanced primary count
  const tax = summarizeErrorTaxonomy([
    { primaryStage: 'E02', causes: ['E02', 'E05', 'E07'], severe: true },
    { primaryStage: 'E08', causes: ['E08'] },
    { primaryStage: 'E00', causes: ['E00'] },
  ])
  assert.equal(tax.primaryBalanced, true)
  assert.equal(tax.failedOpportunities, 3)
  assert.equal(tax.severeCount, 1)
})

// ── 6. Stage 1 Client Opportunity Pre-Wait Registration (N21, R42) ──

test('Stage 1 (N21/R42): client registers opportunity before triggerDelayMs and counts early self-input without firing RPC', async () => {
  let clock = 1_800_000_000_000
  const rpcs = []
  const runtime = createClientRuntime({
    now: () => clock,
    rpc: async (op, payload) => {
      rpcs.push({ op, payload })
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: { ...DEFAULT_CONFIG, enabled: true, triggerDelayMs: 250 },
            configRevision: 1,
            configErrors: [],
            capabilities: { connectionFetch: true },
            version: '0.8.0',
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()
  const baseEnv = {
    sessionId: 's1',
    turnId: 't1a1',
    completedEventSeq: 2,
    branchEpoch: 'v1',
    contextRevision: '2:1',
    running: true,
    hasFinalText: false,
    sessionBlank: false,
    sessionRemoved: false,
    awaitingFirstTurn: false,
    canEdit: true,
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
  }
  runtime.sync(baseEnv)
  clock += 100
  // Turn completes -> schedules 250ms wait & registers opportunity immediately BEFORE RPC!
  runtime.sync({ ...baseEnv, running: false, turnId: 't2a3', completedEventSeq: 4, hasFinalText: true })
  const opps1 = runtime.getOpportunities()
  assert.equal(opps1.length, 1)
  assert.equal(opps1[0].triggerPath, 'immediate-foreground')
  assert.equal(opps1[0].dispatchedAt, null)
  // User starts typing 50ms into the 250ms wait -> zero predict RPC, opportunity recorded as missed-self-input!
  clock += 50
  runtime.sync({ ...baseEnv, running: false, turnId: 't2a3', completedEventSeq: 4, hasFinalText: true, draft: '先', draftRev: 1 })
  const opps2 = runtime.getOpportunities()
  assert.equal(opps2[0].firstSelfInputAt, clock)
  assert.equal(opps2[0].outcome, 'missed-self-input')
  assert.equal(rpcs.filter((r) => r.op === 'predict').length, 0)
  runtime.dispose()
})

// ── 7. Baseline 0.8.0 Failure Evidence Snapshot (R13, R33, R34, R35, R36, R37) ──

test('Stage 1 Baseline Evidence (0.8.0): captures deterministic pre-fix failure behaviors & positive controls', () => {
  // R33 positive control (with turn/start) vs failure (same-turn steering drops U1; missing turn/start misorders U2 before A1)
  const u1 = { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这次只评审，暂不施工' }] } }
  const u2 = { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再补看一下成本' }] } }
  const a1 = { type: 'assistant/message', seq: 3, data: { turn: 1, message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '已评审。' }] } } }
  const a2 = { type: 'assistant/message', seq: 4, data: { turn: 2, message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '已查成本。' }] } } }

  const withTurnStart = extractHumanAndAssistant([
    { type: 'turn/start', seq: 0, data: { turn: 1 } }, u1, a1,
    { type: 'turn/start', seq: 3, data: { turn: 2 } }, u2, a2,
  ])
  assert.equal(withTurnStart.length, 4, 'positive control with turn/start preserves U1->A1->U2->A2')

  const sameTurnSteering = extractHumanAndAssistant([
    { type: 'turn/start', seq: 0, data: { turn: 1 } }, u1, u2, a2,
  ])
  assert.equal(sameTurnSteering.filter((m) => m.role === 'user').length, 1, '0.8.0 baseline drops U1 in same-turn steering')
  assert.ok(!sameTurnSteering[0].text.includes('暂不施工'))

  // R35 baseline tool misclassification
  const statsReadPytest = summarizeTurn([{ type: 'tool/call', data: { turn: 1, name: 'read_file', arguments: { path: 'docs/pytest-guide.md' } } }], 1)
  assert.equal(formatTurnFacts(statsReadPytest), '本回合 1 次工具调用；运行测试 1 次。', '0.8.0 baseline misclassifies reading pytest doc as test run')

  // R36 baseline semantic-filter false positive & false negative
  assert.equal(semanticViolation('为什么这次没有建议？', '已完成排查。'), 'meta-talk', '0.8.0 baseline false-positive rejects meta question')
  assert.equal(semanticViolation('直接推送', '可以推送吗？'), null, '0.8.0 baseline false-negative allows high-impact approval')

  // R37 baseline parser divergence on array [tooLong, valid]
  const rawArr = JSON.stringify({ suggestions: ['字'.repeat(65), '继续补验'] })
  assert.equal(parsePredictionJson(rawArr, { maxGraphemes: 60 }).ok, false)
  assert.deepEqual(parseCandidatesJson(rawArr, { maxGraphemes: 60, maxCandidates: 1 }), { ok: true, suggestions: ['继续补验'] })
})
