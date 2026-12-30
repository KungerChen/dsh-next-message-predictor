// Wave 18C tests: Intelligence v3, Composer Micro-UX 2.0, Settings Live Macro Tester,
// Zero-RPC Interactive Shortcut Sandbox, Actionable Telemetry Advisor & 9-locale parity.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildInstantCandidates } from '../src/host/instant-candidates.js'
import { clearContextCaches, createSessionContextReader } from '../src/host/context-builder.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createClientRuntime } from '../src/client/controller.js'
import { computeTelemetryInsights } from '../src/client/settings.js'
import { DEFAULT_CONFIG, previewPinnedMacro } from '../src/shared/config.js'
import { PROMPT_VERSION } from '../src/shared/prompt.js'
import { RESULT_OFFER } from '../src/shared/protocol.js'

test('Wave 18C: PROMPT_VERSION stays frozen at nmp-v4-short and Instant Engine v3 handles 4 new workflow rules safely', () => {
  assert.equal(PROMPT_VERSION, 'nmp-v4-short')

  // 1) Green tests / verified pass
  const green = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { fileWrites: 1, testRuns: 1, dirtyAfterLastTest: false, lastErrorUnresolved: false, structured: { exitZero: 1 } },
    finalAssistantText: 'All 42 tests passed.',
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.ok(green.includes('先看一下 git diff'))
  assert.ok(green.includes('补充边界测试用例'))

  // Green tests under codeRestricted: only read-only git diff, NEVER edit tests
  const greenRo = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(['code']), allowedScopes: new Set() },
    turnStats: { fileWrites: 0, testRuns: 1, dirtyAfterLastTest: false, lastErrorUnresolved: false, structured: { exitZero: 1 } },
    conversationLanguage: 'en',
    maxCount: 4,
  })
  assert.ok(greenRo.includes('Review the git diff'))
  assert.equal(greenRo.includes('Add edge-case tests'), false)

  // 2) Code review / audit findings
  const audit = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { fileWrites: 0, testRuns: 0 },
    finalAssistantText: '- P1: potential null dereference in parser',
    conversationLanguage: 'en',
    maxCount: 4,
  })
  assert.ok(audit.includes('Fix these issues by priority'))

  // 3) Docs-only edit
  const docs = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { fileWrites: 1, testRuns: 0, dirtyAfterLastTest: true },
    entities: { file: 'docs/README.md' },
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.ok(docs.includes('检查一下文档链接和示例是否一致'))

  // 4) Refactor / extraction
  const refac = buildInstantCandidates({
    constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
    turnStats: { fileWrites: 1, testRuns: 0, dirtyAfterLastTest: false },
    finalAssistantText: '已重构并拆分 helper 模块。',
    conversationLanguage: 'zh',
    maxCount: 4,
  })
  assert.ok(refac.includes('确认原有行为和导出接口兼容'))

  // Evidence non-readable blocks all rules.
  assert.equal(buildInstantCandidates({
    constraints: { evidenceStatus: 'missing' },
    turnStats: { fileWrites: 1, testRuns: 1, dirtyAfterLastTest: false, structured: { exitZero: 1 } },
    conversationLanguage: 'zh',
  }).length, 0)
})

test('Wave 18C: context-builder expands JS/Py/POSIX/HTTP error & .yaml/.vue file recall with 2-turn carryover', async () => {
  clearContextCaches()
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check config' }] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Saw TypeError in src/components/App.vue and config.yaml (ENOENT).' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: 1000 },
  ]
  const liveSession = { seq: 5, id: 's-18c-recall' }
  const reader = createSessionContextReader({
    getSession: () => liveSession,
    getSessionQuery: () => ({
      readSurface: async () => ({ events, capturedThroughSeq: events.at(-1).seq, inheritedEventCount: 0 }),
      readSession: async () => ({ events }),
    }),
  })
  reader.noteEvent(liveSession, events[0])
  reader.noteEvent(liveSession, events[3])
  const r1 = await reader.read({ sessionId: 's-18c-recall', turnId: 't1a3', completedEventSeq: 4, branchEpoch: 'v1' }, DEFAULT_CONFIG)
  assert.equal(r1.ok, true)
  assert.equal(r1.contextEntities.file, 'src/components/App.vue')
  // Wave 20C switches tail recall to the last valid error match in the message.
  assert.equal(r1.contextEntities.error, 'ENOENT')

  // Next turn without file/error mention carries over from liveState (<= 2 turns).
  events.push(
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ok' }] } },
    { seq: 7, type: 'assistant/message', data: { turn: 2, message: { source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Ready.' }] } } },
    { seq: 8, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } }, time: 2000 },
  )
  liveSession.seq = 9
  reader.noteEvent(liveSession, events[4])
  reader.noteEvent(liveSession, events[7])
  const r2 = await reader.read({ sessionId: 's-18c-recall', turnId: 't2a7', completedEventSeq: 8, branchEpoch: 'v1' }, DEFAULT_CONFIG)
  assert.equal(r2.ok, true)
  assert.equal(r2.contextEntities.file, 'src/components/App.vue')
  assert.equal(r2.contextEntities.error, 'ENOENT')
})

test('Wave 18C: previewPinnedMacro expands valid tokens, flags unknown tokens & checks maxGraphemes', () => {
  const ok = previewPinnedMacro('跑一下 {cmd} 检查 {file}', { cmd: 'npm test', file: 'src/a.js' }, 40)
  assert.equal(ok.expanded, '跑一下 npm test 检查 src/a.js')
  assert.deepEqual(ok.unknownTokens, [])
  assert.equal(ok.tooLong, false)

  const bad = previewPinnedMacro('Check {command} in {path}', {}, 40)
  assert.deepEqual(bad.unknownTokens, ['{command}', '{path}'])

  const long = previewPinnedMacro('x'.repeat(35) + ' {file}', { file: 'very-long-filename.ts' }, 40)
  assert.equal(long.tooLong, true)
})

test('Wave 18C: computeTelemetryInsights caps at 2 cards, requires >=5 requests & never touches sendOnTab/redactSecrets', () => {
  assert.deepEqual(computeTelemetryInsights({ requests: 4, callUsage: { reasoning: 500 } }, null, DEFAULT_CONFIG), [])

  const insights = computeTelemetryInsights(
    {
      requests: 20,
      abstains: 5,
      latencyP95: 5200,
      callUsage: { reasoning: 1200 },
      abstainReasons: [{ reason: 'context-over-budget', count: 4 }],
    },
    { requests: 180, dailyRequestLimit: 200, dailyTokenBudget: 100000, inputTokens: 1000 },
    { ...DEFAULT_CONFIG, reasoningEffort: 'low', modelMode: 'session', targetInputTokens: 2000, manualOnly: false },
  )
  assert.equal(insights.length, 2)
  assert.equal(insights[0].id, 'reasoning')
  assert.equal(insights[1].id, 'latency')
  for (const ins of insights) {
    assert.equal('sendOnTab' in ins.patch, false)
    assert.equal('redactSecrets' in ins.patch, false)
  }

  const budgetOnly = computeTelemetryInsights(
    { requests: 10, abstains: 0, latencyP95: 800, callUsage: { reasoning: 0 } },
    { requests: 170, dailyRequestLimit: 200, dailyTokenBudget: 100000, inputTokens: 1000 },
    { ...DEFAULT_CONFIG, reasoningEffort: 'off', modelMode: 'fixed', manualOnly: false },
  )
  assert.equal(budgetOnly.length, 1)
  assert.equal(budgetOnly[0].id, 'budgetHigh')
})

test('Wave 18C: client canSteerManually & overlay Micro-UX 2.0 + Settings sandbox/advisor markers exist', async () => {
  const runtime = createClientRuntime({
    requireSessionState: true,
    rpc: async () => ({ ok: true, value: { version: '0.9.1', config: { ...DEFAULT_CONFIG, enabled: true }, configRevision: 1, capabilities: { connectionFetch: true, sessionState: true } } }),
  })
  assert.equal(typeof runtime.canSteerManually, 'function')
  assert.equal(runtime.canSteerManually(), false)
  runtime.dispose()

  const ov = readFileSync(join(process.cwd(), 'src/client/overlay.js'), 'utf8')
  assert.ok(ov.includes("'data-nmp-dot-source'"))
  assert.ok(ov.includes("ghost.undoRestoredHint"))
  assert.ok(ov.includes("'data-nmp-abstain-steer'"))
  assert.ok(ov.includes("event.key === 'Delete'"))
  assert.ok(!ov.includes("event.key === 'Delete' || event.key === 'Backspace'"))
  const st = readFileSync(join(process.cwd(), 'src/client/settings.js'), 'utf8')
  assert.ok(st.includes("'data-nmp-sandbox'"))
  assert.ok(st.includes("'data-nmp-macro-preview'"))
  assert.ok(st.includes("'data-nmp-source-breakdown'"))
  assert.ok(st.includes("'data-nmp-telemetry-insights'"))
})

test('Wave 18C: multi-candidate model reranker uses MMR intent diversity', async () => {
  const svc = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true, multiCandidates: true, candidateCount: 3, modelMode: 'fixed', provider: 'mock', model: 'm1' },
    adapter: { capabilities: () => ({ connectionFetch: true, sessionStore: true }), sessionManageable: () => true },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      previewRoute: () => ({ ok: true, provider: 'mock', model: 'm1', source: 'fixed' }),
      prepareOnly: async () => ({ ok: true, route: { provider: 'mock', model: 'm1', source: 'fixed' }, config: { maxTokens: 200, reasoningEffort: 'off' } }),
      produce: async () => ({
        kind: 'raw',
        text: JSON.stringify({ suggestions: ['跑一下构建检查', '检查一下回归测试', '为什么这里会报错？'] }),
        finishKind: 'stop',
        dispatched: true,
      }),
    },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true, completedAt: Date.now() }),
      read: async () => ({
        ok: true,
        messages: [{ role: 'user', text: '改好了' }, { role: 'assistant', text: '已完成修改。' }],
        fullMessages: [{ role: 'user', text: '改好了' }, { role: 'assistant', text: '已完成修改。' }],
        constraints: { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() },
        conversationLanguage: 'zh',
      }),
    },
  })
  const res = await svc.handle({
    schemaVersion: 1,
    operation: 'predict',
    requestId: 'req-18c-mmr',
    viewId: 'v-18c',
    anchor: { sessionId: 's-18c', branchEpoch: 'v1', turnId: 't1a1', completedEventSeq: 2, contextRevision: '2:1' },
    expectedConfigRevision: svc.revision,
    trigger: 'manual',
  })
  assert.equal(res.body.result.kind, RESULT_OFFER)
  // MMR should promote the inspect question ('为什么这里会报错？') ahead of the duplicate verify item!
  assert.equal(res.body.result.alternatives[0], '为什么这里会报错？')
  svc.dispose()
})
