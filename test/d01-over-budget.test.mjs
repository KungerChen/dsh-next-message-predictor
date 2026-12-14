// D01（B2）：最终请求估算超过 targetInputTokens 时的派发行为。
// 自动请求弃权；手动请求回退本机短语，没有短语时弃权；两种情况都不调用模型、
// 不写账本预留、不占用预测次数。
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG } from '../src/shared/config.js'
import { createPredictorService } from '../src/host/predictor-service.js'

const LONG_INPUT = '[用户] ' + '用'.repeat(2020) + '\n\n[助手] ' + '答'.repeat(4000)

function baseConfig(overrides) {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    multiCandidates: false,
    targetInputTokens: 1000,
    pinnedPhrases: [],
    ...(overrides ?? {}),
  }
}

function fakeAdapter() {
  return {
    connectionAvailable: true,
    configEditorAvailable: true,
    capabilities: () => ({ connectionFetch: true, configEditor: true, sessionStore: true, agentRegistry: true }),
    sessionKnown: () => true,
    async persistConfig(patch) {
      return { ok: true, config: { ...baseConfig(), ...patch }, restarted: true }
    },
  }
}

function fakeContext() {
  return {
    async verifyAnchor() {
      return { ok: true, isCurrent: () => true }
    },
    async read() {
      return {
        ok: true,
        messages: [{ role: 'user', text: '用'.repeat(2020) }, { role: 'assistant', text: '答'.repeat(4000) }],
        input: LONG_INPUT,
        modelSelection: { provider: 'p', model: 'm' },
        truncated: true,
        codePoints: 6020,
        estimatedTokens: 989,
        redactions: 0,
        source: 'sessionQuery.readSurface',
      }
    },
  }
}

function fakeModel() {
  return {
    calls: [],
    resolveRoute: () => ({ ok: true, provider: 'p', model: 'm', source: 'session' }),
    previewRoute: () => ({ ok: true, provider: 'p', model: 'm', source: 'session' }),
    async produce(call) {
      this.calls.push(call)
      return { kind: 'raw', text: '{"suggestion":"继续第二项"}', usage: { inputTokens: 40, outputTokens: 6 }, finishKind: 'stop', route: { provider: 'p', model: 'm' }, effort: 'off', elapsedMs: 1 }
    },
  }
}

function fakeLedger() {
  return {
    reserveCalls: 0,
    async ensureLoaded() {},
    hasDispatch: () => false,
    turnCredit: () => true,
    async reserve(input) {
      this.reserveCalls += 1
      return { ok: true, reservedTokens: input.estimate.inputTokens + input.estimate.maxOutputTokens }
    },
    async settle() { return true },
    async markShown() { return true },
    snapshot: () => ({ day: '2026-11-17', requests: 1 }),
  }
}

function request(trigger) {
  return {
    schemaVersion: 1,
    operation: 'predict',
    requestId: `req-${trigger}`,
    viewId: 'view-1',
    anchor: { sessionId: 's1', branchEpoch: 'v1', turnId: 'a17', completedEventSeq: 20, contextRevision: '6:17' },
    trigger,
  }
}

async function run(options) {
  const model = fakeModel()
  const ledger = fakeLedger()
  const service = createPredictorService({
    config: baseConfig(options?.config),
    configErrors: [],
    adapter: fakeAdapter(),
    contextReader: fakeContext(),
    modelProvider: model,
    ledger,
    now: () => 1700000000000,
    randomId: () => 'sug-local',
  })
  const response = await service.handle(request(options?.trigger ?? 'auto'), new AbortController().signal)
  return { response, model, ledger, diagnostics: service.statusValue().diagnostics }
}

test('over budget: an automatic request abstains without calling the model or reserving', async () => {
  const { response, model, ledger, diagnostics } = await run({ trigger: 'auto' })
  assert.equal(response.status, 200)
  assert.equal(response.body.result.kind, 'abstain')
  assert.equal(response.body.result.reason, 'context-over-budget')
  assert.equal(model.calls.length, 0)
  assert.equal(ledger.reserveCalls, 0)
  assert.equal(diagnostics.counters.abstains, 1)
  assert.ok(diagnostics.counters.finalOverBudget >= 1)
  const event = diagnostics.events.find((entry) => entry.kind === 'context-over-budget')
  assert.ok(event !== undefined)
  assert.equal(event.targetInputTokens, 1000)
  assert.ok(event.estimatedInputTokens > 1000)
})

test('over budget: a manual request falls back to pinned phrases without calling the model', async () => {
  const { response, model, ledger, diagnostics } = await run({ trigger: 'manual', config: { pinnedPhrases: ['继续第二项'] } })
  assert.equal(response.status, 200)
  assert.equal(response.body.result.kind, 'offer')
  assert.equal(response.body.result.fallback, true)
  assert.equal(response.body.result.text, '继续第二项')
  assert.equal(model.calls.length, 0)
  assert.equal(ledger.reserveCalls, 0)
  assert.equal(diagnostics.counters.localFallbacks, 1)
})

test('over budget: a manual request without local phrases abstains', async () => {
  const { response, model, ledger } = await run({ trigger: 'manual' })
  assert.equal(response.body.result.kind, 'abstain')
  assert.equal(response.body.result.reason, 'context-over-budget')
  assert.equal(model.calls.length, 0)
  assert.equal(ledger.reserveCalls, 0)
})

test('under budget: the model is called and a reservation is made as before', async () => {
  const { response, model, ledger } = await run({ trigger: 'manual', config: { targetInputTokens: 16000 } })
  assert.equal(response.body.result.kind, 'offer')
  assert.equal(response.body.result.fallback, undefined)
  assert.equal(model.calls.length, 1)
  assert.equal(ledger.reserveCalls, 1)
})

test('over budget is decided on the final request, not the trimmed context', async () => {
  // 裁剪阶段估算 989 < 1000，但手动说明与多候选提示词让最终请求超限：面手动仍应弃权/回退。
  const { response, model } = await run({ trigger: 'manual', config: { targetInputTokens: 1000, multiCandidates: true, candidateCount: 3 } })
  assert.equal(response.body.result.kind, 'abstain')
  assert.equal(model.calls.length, 0)
})
