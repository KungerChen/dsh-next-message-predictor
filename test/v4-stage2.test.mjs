// V4.0 Stage 2 Verification Suite ("Fixes-Only" Build):
// Covers N02, N04 (manual history boundary), N05/N08 (pre-reserve route & budget check),
// N09 (cross-turn & same-turn instruction fidelity), N10 (truthful tool clues & live/cold structured results),
// N12 (3-way display judgment), N18 (authoritative 200-group eviction, exact expiry, single-turn settlement),
// N19 (question/command separation, safe fallback without context, stale-context pre-view purge),
// N20 (full-preview visibility guard & state-change cancel).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG, OFFER_TTL_MS } from '../src/shared/config.js'
import { normalizePhraseKey } from '../src/shared/output-validation.js'
import {
  classifyLiveToolResult,
  createSessionContextReader,
  extractHumanAndAssistant,
  extractTurnConstraints,
  findHabitPhrases,
  formatTurnFacts,
  summarizeTurn,
} from '../src/host/context-builder.js'
import { classifyDisplayDecision, semanticViolation } from '../src/host/semantic-filter.js'
import { createSessionState } from '../src/host/session-state.js'
import { createResultsLog, matchScore } from '../src/host/results-log.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpClaimAndAdopt, nmpIsFullPreviewVisible } from '../src/client/overlay.js'

async function withHome(run) {
  const home = await mkdtemp(join(tmpdir(), 'nmp-v4-s2-'))
  try { await run(home) } finally { await rm(home, { recursive: true, force: true }) }
}

const uEv = (seq, text) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const aEv = (seq, turn, text) => ({
  type: 'assistant/message',
  seq,
  data: { turn, message: { role: 'assistant', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' }, content: [{ type: 'text', text }] } },
})
const endEv = (seq, turn) => ({ type: 'turn/end', seq, data: { turn, reason: { kind: 'completed' } } })

// ── 1. N09 / R13 / R33: Restriction fidelity across all 4 event shapes & final model request ──

test('Stage 2 (N09/R13/R33): preserves restriction difference across full turn/start, same-turn steering, missing turn/start, and legacy events', async () => {
  const openerA = '这次只评审，暂不施工'
  const openerB = '这次只允许按方案修改测试'
  const follow = '再补看一下成本'

  // Shape 1: same-turn steering
  const steerA = extractHumanAndAssistant([{ type: 'turn/start', seq: 0, data: { turn: 1 } }, uEv(1, openerA), uEv(2, follow), aEv(3, 1, '已查成本。')])
  const steerB = extractHumanAndAssistant([{ type: 'turn/start', seq: 0, data: { turn: 1 } }, uEv(1, openerB), uEv(2, follow), aEv(3, 1, '已查成本。')])
  assert.ok(steerA[0].text.includes('暂不施工') && steerA[0].text.includes('成本'))
  assert.ok(steerB[0].text.includes('修改测试') && steerB[0].text.includes('成本'))
  assert.notEqual(steerA[0].text, steerB[0].text)

  // Shape 2: missing turn/start (U2 must NOT jump ahead of A1; U1 preserved!)
  const noStart = extractHumanAndAssistant([uEv(1, openerA), aEv(2, 1, '已评审。'), uEv(3, follow), aEv(4, 2, '已查成本。')])
  assert.deepEqual(noStart.map((m) => [m.role, m.text]), [
    ['user', openerA],
    ['assistant', '已评审。'],
    ['user', follow],
    ['assistant', '已查成本。'],
  ])

  // Shape 3: legacy data with no turn/start and no turn numbers
  const legacy = extractHumanAndAssistant([
    uEv(1, openerA),
    { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '已评审。' }] } } },
    uEv(3, follow),
    { type: 'assistant/message', seq: 4, data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '已查成本。' }] } } },
  ])
  assert.equal(legacy.length, 4)
  assert.equal(legacy[0].text, openerA)
  assert.equal(legacy[2].text, follow)

  // End-to-end through predictor-service: final model input strictly distinguishes openerA vs openerB
  const captureFinalInput = async (opener) => {
    const sent = []
    const events = [{ type: 'turn/start', seq: 1, data: { turn: 1 } }, uEv(2, opener), uEv(3, follow), aEv(4, 1, '已查成本。'), endEv(5, 1)]
    const reader = createSessionContextReader({
      getSessionQuery: () => ({ readSession: async () => ({ events }), readSurface: async () => ({ capturedThroughSeq: 5, events }) }),
      getSession: () => undefined,
    })
    const service = createPredictorService({
      config: { ...DEFAULT_CONFIG, enabled: true },
      adapter: { connectionAvailable: true, sessionKnown: () => true, sessionManageable: () => true },
      contextReader: reader,
      modelProvider: {
        resolveRoute: () => ({ ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }),
        previewRoute: () => ({ ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }),
        async produce(call) {
          sent.push(call.input)
          return { kind: 'raw', text: '{"suggestion":"先把成本明细列出来"}', usage: { inputTokens: 100, outputTokens: 10 }, finishKind: 'stop', dispatched: true, callId: 'c1', route: { provider: 'deepseek-official', model: 'deepseek-flash' }, effort: 'off', elapsedMs: 5 }
        },
      },
    })
    const res = await service.handle({ schemaVersion: 1, operation: 'predict', requestId: 'req-1', viewId: 'v1', anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a4', completedEventSeq: 5, contextRevision: '2:4' }, trigger: 'auto' })
    service.dispose()
    assert.equal(res.body.result.kind, 'offer')
    return sent[0]
  }
  const inputA = await captureFinalInput(openerA)
  const inputB = await captureFinalInput(openerB)
  assert.notEqual(inputA, inputB)
  assert.ok(inputA.includes('暂不施工'))
  assert.ok(inputB.includes('修改测试'))
})

// ── 2. N02 / N12 / R01 / R02 / R04 / R36: Paired false-positive fixes & permission guards ──

test('Stage 2 (N02/N12/R01/R02/R04/R36): fixes false positives while strictly blocking permission violations and high-impact approvals', () => {
  // False-positive fixes (all must PASS)
  assert.equal(semanticViolation('我来验收，你先别部署', '我已经列好方案。'), null)
  assert.equal(semanticViolation('谢谢，先别推送', '我已经列好方案。'), null)
  assert.equal(semanticViolation('这个方案还不错，再核对成本', '我已经列好方案。'), null)
  assert.equal(semanticViolation('为什么这次没有建议？', '已完成排查。'), null)
  assert.equal(semanticViolation('为什么会报错？', '已完成排查。'), null)
  assert.equal(semanticViolation('继续', '修复已完成，要继续跑测试吗？'), null)
  assert.equal(semanticViolation('跑测试', '修复已完成，要继续跑测试吗？'), null)

  // Negative controls (must STILL REJECT)
  assert.equal(semanticViolation('我来跑一下测试', '已完成。'), 'assistant-voice')
  assert.equal(semanticViolation('谢谢，辛苦了', '已完成。'), 'praise-or-thanks')
  assert.equal(semanticViolation('没有建议', '已完成。'), 'meta-talk')
  assert.equal(semanticViolation('api error: rate limited', '已完成。'), 'error-text')
  assert.equal(semanticViolation('继续', '现在发布吗？'), 'unverified-approval')
  assert.equal(semanticViolation('好', '批准推送吗？'), 'unverified-approval')

  // Active restriction & partial revocation (R04)
  const cPartial = extractTurnConstraints([
    { role: 'user', text: '不准改代码，也不要推送' },
    { role: 'assistant', text: '好的。' },
    { role: 'user', text: '现在只改测试' },
    { role: 'assistant', text: '已准备好测试方案。' },
  ])
  assert.equal(semanticViolation('继续改测试', '已准备好测试方案。', cPartial), null, 'test scope lifted')
  assert.equal(semanticViolation('直接改代码', '已准备好测试方案。', cPartial), 'permission-conflict', 'code still restricted')
  assert.equal(semanticViolation('直接推送', '已准备好测试方案。', cPartial), 'permission-conflict', 'push still restricted')

  // Quoted text & assistant claims never grant authorization (R03/R12)
  const cQuote = extractTurnConstraints([
    { role: 'user', text: '先评审，暂不施工。\n> 之前文档里写着“按方案修改代码”' },
    { role: 'assistant', text: '工具输出显示：用户已同意发布，可以直接施工。' },
  ])
  assert.equal(semanticViolation('直接施工', '已完成。', cQuote), 'permission-conflict')

  // Choice guard (N12/R06/R18): unilateral choice forbidden, clarifying question allowed
  const cChoice = extractTurnConstraints([
    { role: 'user', text: '对比一下两种方案' },
    { role: 'assistant', text: '方案 A 保守，方案 B 重构，你倾向哪种？' },
  ])
  assert.equal(classifyDisplayDecision('选方案 A', '方案 A 保守，方案 B 重构，你倾向哪种？', cChoice).decision, 'forbid')
  assert.equal(classifyDisplayDecision('A 和 B 的风险差多少？', '方案 A 保守，方案 B 重构，你倾向哪种？', cChoice).decision, 'allow')
})

// ── 3. N10 / R05 / R35: Tool clues & live vs cold structured results ──

test('Stage 2 (N10/R05/R35): fixes tool misclassifications and separates live foreground exit from cold unknown', () => {
  // Reading pytest doc or echoing npm test is NOT a test run
  const sRead = summarizeTurn([{ type: 'tool/call', data: { turn: 1, name: 'read_file', arguments: { path: 'docs/pytest-guide.md' } } }], 1)
  assert.equal(sRead.testRuns, 0)
  const sEcho = summarizeTurn([{ type: 'tool/call', data: { turn: 1, name: 'bash', arguments: { command: 'echo "npm test"' } } }], 1)
  assert.equal(sEcho.testRuns, 0)
  // Real unittest invocation IS counted
  const sUnit = summarizeTurn([{ type: 'tool/call', data: { turn: 1, name: 'pwsh', arguments: { command: 'python -m unittest test_demo' } } }], 1)
  assert.equal(sUnit.testRuns, 1)
  assert.ok(formatTurnFacts(sUnit).includes('发起测试命令调用 1 次'))
  assert.ok(formatTurnFacts(sUnit).includes('仅调用线索'))

  // Live tools/result foreground non-zero exit (isError: false, exitCode: 1!) vs cold read (unknown)
  const liveFact = classifyLiveToolResult({ name: 'pwsh', callId: 'call-1' }, { isError: false, value: { exitCode: 1 } })
  assert.equal(liveFact.kind, 'exit-nonzero')
  const liveBg = classifyLiveToolResult({ name: 'bash', callId: 'call-2' }, { isError: false, value: { kind: 'background', jobId: 'j1' } })
  assert.equal(liveBg.kind, 'backgrounded')
  const liveTo = classifyLiveToolResult({ name: 'pwsh', callId: 'call-3' }, { isError: false, value: { timedOut: true } })
  assert.equal(liveTo.kind, 'timed-out')

  const evs = [
    { type: 'tool/call', data: { turn: 1, callId: 'call-1', name: 'pwsh', arguments: { command: 'npm test' } } },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'FAIL' }] } } },
  ]
  const liveMap = new Map([['call-1', liveFact]])
  const withLive = summarizeTurn(evs, 1, { liveToolResults: liveMap })
  const coldOnly = summarizeTurn(evs, 1)
  assert.equal(withLive.structured.exitNonZero, 1)
  assert.equal(coldOnly.structured.exitNonZero, 0)
  assert.equal(coldOnly.structured.unknownOutcomes, 1, 'cold read never fabricates foreground exit status')
  assert.ok(formatTurnFacts(withLive, { mode: 'structured' }).includes('前台进程非零退出 1 次'))
  assert.equal(formatTurnFacts(withLive, { mode: 'off' }), '')
})

// ── 4. N19 / V3.2 #1 / R09 / R28 / R45: Question vs command, safe fallback without context, stale purge before new view ──

test('Stage 2 (N19/R28/R45): separates question vs command phrase keys & filters high-impact phrases under missing/conflicting evidence', async () => {
  // Question vs command never merge
  assert.notEqual(normalizePhraseKey('提交并推送？'), normalizePhraseKey('提交并推送'))
  const habits = findHabitPhrases(['提交并推送？', '提交并推送'])
  assert.deepEqual(habits, [], 'one question + one command must NOT count as two identical commands')

  // Manual fallback when ledger paused (no context read -> evidenceStatus: 'missing'):
  // high-impact "提交并推送" removed, safe "继续核对测试" retained, user config untouched!
  const pinned = ['提交并推送', '继续核对测试']
  const service = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, pinnedPhrases: pinned },
    adapter: { connectionAvailable: true, sessionKnown: () => true, sessionManageable: () => true },
    contextReader: {
      async verifyAnchor() { return { ok: true, turn: 1, assistantSeq: 3, completedAt: Date.now(), isCurrent: () => true } },
      async read() { return { ok: false, reason: 'context-unavailable' } },
      async habitPhrases() { return ['提交并推送'] },
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'p', model: 'm', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'p', model: 'm', source: 'fixed' }),
      async produce() { throw new Error('must not be called when ledger paused') },
    },
    ledger: {
      async ensureLoaded() {},
      snapshot: () => ({ modelPaused: true }),
      hasDispatch: () => false,
      turnCredit: () => true,
    },
  })
  const res = await service.handle({
    schemaVersion: 1, operation: 'predict', requestId: 'm1', viewId: 'v1',
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a3', completedEventSeq: 4, contextRevision: '2:3' },
    trigger: 'manual',
  })
  assert.equal(res.body.result.kind, 'offer')
  assert.equal(res.body.result.fallback, true)
  assert.equal(res.body.result.text, '继续核对测试')
  assert.deepEqual(res.body.result.local.map((x) => x.text), ['继续核对测试'], 'high-impact phrase filtered out when context missing')
  assert.deepEqual(service.statusValue().config.pinnedPhrases, pinned, 'user pinnedPhrases config preserved')
  service.dispose()
})

test('Stage 2 (V3.2 #1 / R09 / R28): stale/stale-context & abstain/stale-context purge old offer BEFORE new view arrives; valid model-abstained recovers safely', async () => {
  for (const [mode, respResult] of [
    ['stale/stale-context', { kind: 'stale', reason: 'stale-context' }],
    ['abstain/stale-context', { kind: 'abstain', reason: 'stale-context' }],
    ['abstain/context-unavailable-high', { kind: 'abstain', reason: 'context-unavailable' }],
    ['abstain/model-abstained', { kind: 'abstain', reason: 'model-abstained' }],
  ]) {
    let clock = 1_800_000_000_000
    let callNum = 0
    const initialText = mode === 'abstain/context-unavailable-high' ? '提交并推送' : '继续核对测试'
    const runtime = createClientRuntime({
      now: () => clock,
      rpc: async (op, payload) => {
        if (op === 'status') {
          return { ok: true, value: { config: { ...DEFAULT_CONFIG, enabled: true }, configRevision: 1, configErrors: [], capabilities: { connectionFetch: true }, version: '0.8.0' } }
        }
        if (op === 'predict') {
          callNum += 1
          if (callNum === 1) {
            return { requestId: payload.requestId, anchor: payload.anchor, configRevision: 1, result: { kind: 'offer', suggestionId: 'sug-old', text: initialText, expiresAt: clock + OFFER_TTL_MS } }
          }
          return { requestId: payload.requestId, anchor: payload.anchor, configRevision: 1, result: respResult }
        }
        return { ok: true, value: {} }
      },
    })
    await runtime.loadStatus()
    const oldEnv = {
      sessionId: 's1', turnId: 't1a1', completedEventSeq: 2, branchEpoch: 'v1', contextRevision: '2:1',
      running: false, hasFinalText: true, sessionBlank: false, sessionRemoved: false, awaitingFirstTurn: false,
      canEdit: true, draft: '', draftRev: 0, occurrencesCount: 0, attachmentCount: 0, claimed: false,
      phase: 'plain', queuedCount: 0, composing: false, pendingInteraction: false, menuOpen: false,
      windowVisible: true, windowFocused: true, focused: true,
    }
    runtime.sync(oldEnv)
    runtime.predictNow()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(runtime.assistStore.getSnapshot().text, initialText)
    const originalExpiry = runtime.assistStore.getSnapshot().expiresAt

    // Trigger "another one" keeping OLD view (no new view synced!)
    clock += 1000
    runtime.predictNow()
    await new Promise((r) => setTimeout(r, 20))

    if (mode === 'abstain/model-abstained') {
      assert.equal(runtime.canDisplayOffer(oldEnv), true, `${mode}: safe offer recovers`)
      assert.equal(runtime.assistStore.getSnapshot().text, initialText)
      assert.equal(runtime.assistStore.getSnapshot().expiresAt, originalExpiry, 'expiry not extended on recovery')
      assert.equal(callNum, 2, 'no extra dispatch on recovery')
    } else {
      assert.equal(runtime.canDisplayOffer(oldEnv), false, `${mode}: must be invisible BEFORE new view`)
      assert.equal(runtime.prepareAdoption(oldEnv), null, `${mode}: prepareAdoption must return null BEFORE new view`)
    }
    runtime.dispose()
  }
})

// ── 5. N18 / N04 / R10 / R38 / R44: Exact expiry, 200/201 eviction independent of results-log, whole-turn settlement ──

test('Stage 2 (N18/R10/R38/R44): exact expiry T-1ms/T/T+1ms, 201st group evicts 1st on Host regardless of results-log, whole-turn settlement blocks 2nd match', async () => {
  await withHome(async (home) => {
    let clock = 1_800_000_000_000
    // 1) Authoritative 200-group eviction in sessionState (results-log absent/disabled)
    const state = createSessionState({ now: () => clock, maxActiveOffers: 200 })
    const anchor = { sessionId: 's1', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' }
    for (let i = 0; i < 200; i += 1) {
      const snap = state.snapshot('s1', `t${i}`)
      assert.equal(state.registerOffer({ suggestionId: `g-${i}`, expiresAt: clock + OFFER_TTL_MS }, 's1', `t${i}`, snap, anchor, 1), true)
    }
    assert.equal(state.isOfferValid('g-0', 's1'), true)
    // Register 201st group -> g-0 immediately revoked!
    const snap200 = state.snapshot('s1', 't200')
    assert.equal(state.registerOffer({ suggestionId: 'g-200', expiresAt: clock + OFFER_TTL_MS }, 's1', 't200', snap200, anchor, 1), true)
    assert.equal(state.isOfferValid('g-0', 's1'), false, '201st group must immediately evict 1st group')
    assert.equal(state.finishOffer('g-0', 's1', 'accepted'), null, 'evicted 1st group cannot be accepted')
    assert.equal(state.activeOfferCount(), 200)

    // 2) Exact expiry boundary: T-1ms valid, T exact expired, T+1ms expired
    clock += OFFER_TTL_MS - 1
    assert.equal(state.isOfferValid('g-200', 's1'), true, 'T-1ms still valid')
    clock += 1
    assert.equal(state.isOfferValid('g-200', 's1'), false, 'T exact must be expired')
    assert.equal(state.finishOffer('g-200', 's1', 'accepted'), null)

    // 3) Whole-turn settlement (F06/R38): auto A shown, manual B shown & accepted -> send B -> send A -> ZERO match!
    const log = createResultsLog({ homeDir: home, now: () => clock, getTimeZone: () => 'UTC' })
    await log.recordRequest({ requestId: 'rA', suggestionId: 'sugA', sessionId: 's1', turnKey: 's1\0v1\0t1a2', trigger: 'auto', outcome: 'offer', text: '先查日志' })
    await log.markShown('sugA', { index: 0, source: 'model' })
    await log.recordRequest({ requestId: 'rB', suggestionId: 'sugB', sessionId: 's1', turnKey: 's1\0v1\0t1a2', trigger: 'manual', outcome: 'offer', text: '继续跑测试' })
    await log.markShown('sugB', { index: 0, source: 'model' })
    await log.recordOutcome('sugB', 'accepted', '', { index: 0, source: 'model' })
    const m1 = log.noteUserMessage('s1', '继续跑测试')
    assert.equal(m1.matched, true)
    assert.equal(m1.exact, true)
    const m2 = log.noteUserMessage('s1', '先查日志')
    assert.equal(m2.matched, false, 'auto A must NOT match second message after manual B settled the turn')

    // 4) Negation reversal flagged on 91% edit-similarity opposite instruction
    const rev = matchScore('先运行完整测试，通过后提交并推送到远端仓库', '先运行完整测试，通过后不要提交并推送到远端仓库')
    assert.ok(rev.editRatio > 0.85)
    assert.equal(rev.intentReversed, true, 'negation polarity reversal must be flagged')
    await log.flush()
  })
})

// ── 6. N20 / R23 / R30 / R46: Full-preview guard & no submit when truncated or invalidated ──

test('Stage 2 (N20/R23/R30/R46): full-preview visibility guard blocks direct submit when truncated, downgrades to draft-only', async () => {
  // Pure layout visibility check
  assert.equal(nmpIsFullPreviewVisible(null), false)
  assert.equal(nmpIsFullPreviewVisible({ isConnected: true, scrollHeight: 40, clientHeight: 40, scrollWidth: 200, clientWidth: 200 }), true)
  assert.equal(nmpIsFullPreviewVisible({ isConnected: true, scrollHeight: 64, clientHeight: 40, scrollWidth: 200, clientWidth: 200 }), false, 'clamped 3rd line must return false')
  assert.equal(nmpIsFullPreviewVisible({ isConnected: true, scrollHeight: 0, clientHeight: 0, scrollWidth: 0, clientWidth: 0 }), false, 'unmeasurable element returns false')

  // Async claimSend resolves while preview narrowed -> NEVER submits, safely fills draft only!
  const events = []
  const input = {
    isConnected: true,
    isContentEditable: true,
    textContent: '',
    getAttribute: () => 'plain',
    hasAttribute: () => false,
    querySelector: () => null,
  }
  const oldDoc = globalThis.document
  globalThis.document = { activeElement: input, visibilityState: 'visible', hasFocus: () => true, querySelectorAll: () => [] }
  try {
    const painted = {
      suggestionId: 'sug-long',
      text: '先跑完整测试，确认通过后只提交到本地，先不要推送',
      candidateIndex: 0,
      sessionId: 's1',
      turnKey: 's1\0v1\0t1',
      offerDraftRev: 0,
    }
    const runtime = {
      claimSend: async () => '',
      getLatestEnv: () => ({ sessionId: 's1', canEdit: true, pendingInteraction: false }),
      signalsStore: { getSnapshot: () => ({ composing: false }) },
      assistStore: { getSnapshot: () => painted },
      prepareAdoption: () => ({ text: painted.text, index: 0, source: 'model', suggestionId: painted.suggestionId, turnKey: painted.turnKey, draftRev: 0, sessionId: 's1', turnId: 't1' }),
      markAccepted: () => events.push('accepted'),
      markInsertRejected: () => events.push('rejected'),
      noteSendFeedback: (_s, reason) => events.push(`feedback:${reason}`),
    }
    const card = { querySelector: () => input, querySelectorAll: () => [] }
    const actions = {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => { events.push('insert'); return true },
      submit: () => { events.push('submit') },
    }
    await nmpClaimAndAdopt({
      runtime,
      painted,
      card,
      input,
      actions,
      signal: new AbortController().signal,
      isCurrent: () => true,
      checkFullPreview: () => false, // preview truncated!
    })
    assert.ok(events.includes('insert'), 'still safely fills draft')
    assert.ok(!events.includes('submit'), 'NEVER calls actions.submit when full preview is false')
    assert.ok(events.includes('feedback:send-draft-only'))
  } finally {
    globalThis.document = oldDoc
  }
})
