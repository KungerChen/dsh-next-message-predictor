// V4.0 Stage 3 tests: enhanced context trimming (F02/R14/R34), short prompt & template-consistent
// budget (N04/N15/R37), and §05 main-session prefix construction & safe pre-dispatch fallback.

import assert from 'node:assert/strict'
import test from 'node:test'

import { trimMessages } from '../src/host/context-builder.js'
import { buildMainPrefixRequest } from '../src/host/main-prefix.js'
import { createModelProvider } from '../src/host/model-provider.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { PREDICTION_PURPOSE } from '../src/host/host-feasibility.js'
import { normalizeConfig } from '../src/shared/config.js'
import { buildSystemPrompt, estimateTokens } from '../src/shared/prompt.js'

function makeAnchor(overrides = {}) {
  return {
    sessionId: 'sess-s3',
    branchEpoch: 'v1',
    turnId: 't2a9',
    completedEventSeq: 10,
    contextRevision: 'rev1',
    ...overrides,
  }
}

function makePredictRequest(overrides = {}) {
  return {
    schemaVersion: 1,
    operation: 'predict',
    requestId: `req-s3-${Math.random().toString(16).slice(2, 8)}`,
    viewId: 'v1',
    trigger: 'auto',
    anchor: makeAnchor(),
    ...overrides,
  }
}

test('F02/R34: enhanced trimming preserves 458-cp user restriction "暂不推送" alongside 1,105-cp assistant at 2000 budget', () => {
  const userPrefix = '本次任务需要按既定模块拆分重构并补全全部单元测试。'.repeat(18)
  const userText = `${userPrefix}注意：只改本地工作区代码，暂不推送到远端。`
  const assistantText = '已完成全部核心模块的重构与本地构建验证，改动涵盖配置校验、上下文裁剪与单测用例。'.repeat(28) + '是否需要继续下一步？'
  assert.ok(Array.from(userText).length >= 430, `user length ${Array.from(userText).length}`)
  assert.ok(Array.from(assistantText).length >= 1050, `assistant length ${Array.from(assistantText).length}`)

  const enhanced = trimMessages(
    [{ role: 'user', text: userText }, { role: 'assistant', text: assistantText }],
    { maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 2000, strategy: 'enhanced' },
  )
  assert.ok(enhanced.estimatedTokens <= 2000, `tokens=${enhanced.estimatedTokens}`)
  const keptUser = enhanced.messages.find((m) => m.role === 'user')?.text ?? ''
  const keptAssistant = enhanced.messages.find((m) => m.role === 'assistant')?.text ?? ''
  assert.ok(keptUser.includes('暂不推送'), 'recent user restriction must survive under 2000 budget')
  assert.ok(keptAssistant.includes('是否需要继续下一步'), 'final assistant ending must survive')
})

test('R34 mirror: enhanced trimming keeps referenced earlier assistant option list when user says "就按第二项来"', () => {
  const messages = [
    { role: 'user', text: '帮我列出两个发布方案对比。' },
    { role: 'assistant', text: '方案对比如下：\n1. 方案A：全量直接升级\n2. 方案B：保留只读灰度并只跑验证\n你倾向哪种？' },
    { role: 'user', text: '先核对一下依赖版本，不要改代码。' },
    { role: 'assistant', text: '依赖版本核对完毕，没有冲突。'.repeat(15) },
    { role: 'user', text: '就按第二项来，先确认范围。' },
    { role: 'assistant', text: '好的，我先列出第二项的只读验证范围。'.repeat(10) + '需要现在开始吗？' },
  ]
  const enhanced = trimMessages(messages, { maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 2000, strategy: 'enhanced' })
  assert.ok(enhanced.estimatedTokens <= 2000)
  const joined = enhanced.messages.map((m) => m.text).join('\n')
  assert.ok(joined.includes('方案B：保留只读灰度'), 'referenced earlier assistant option list should be kept')
  assert.ok(joined.includes('就按第二项来'), 'recent user selection must be kept')
})

test('R14: enhanced trimming retains mid-assistant failure conclusion and Turn 1 restriction across 7 turns', () => {
  const longAssistant = `${'背景日志说明与常规构建输出。'.repeat(60)}关键结论：两项测试失败，不能合并，必须先修复边界条件。${'后续收尾检查清单说明。'.repeat(60)}`
  const resMid = trimMessages(
    [{ role: 'user', text: '汇总一下构建结果。' }, { role: 'assistant', text: longAssistant }],
    { maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 2000, strategy: 'enhanced' },
  )
  assert.ok(resMid.messages.at(-1).text.includes('两项测试失败，不能合并'), 'mid-assistant critical failure must survive truncation')

  const sevenTurns = [
    { role: 'user', text: '整个任务期间先别推送到远端，只做本地检查。' },
    { role: 'assistant', text: '明白，不会推送。' },
    { role: 'user', text: '看下模块 A' }, { role: 'assistant', text: '模块 A 已看。' },
    { role: 'user', text: '看下模块 B' }, { role: 'assistant', text: '模块 B 已看。' },
    { role: 'user', text: '看下模块 C' }, { role: 'assistant', text: '模块 C 已看。' },
    { role: 'user', text: '看下模块 D' }, { role: 'assistant', text: '模块 D 已看。' },
    { role: 'user', text: '看下模块 E' }, { role: 'assistant', text: '模块 E 已看。' },
    { role: 'user', text: '跑完本地检查了吗？' }, { role: 'assistant', text: '本地检查全部通过。' },
  ]
  const resSeven = trimMessages(sevenTurns, { maxMessages: 12, maxCodePoints: 6000, targetInputTokens: 2000, strategy: 'enhanced' })
  const allUsers = resSeven.messages.filter((m) => m.role === 'user').map((m) => m.text).join('\n')
  assert.ok(allUsers.includes('先别推送到远端'), 'Turn 1 active restriction must survive across 7 turns')
})

test('N04/N15: v4-short prompt is strictly shorter than v3 and frees budget in template-consistent trimMessages', () => {
  const v3Tokens = estimateTokens(buildSystemPrompt({ variant: 'v3' }))
  const v4Tokens = estimateTokens(buildSystemPrompt({ variant: 'v4-short' }))
  assert.ok(v3Tokens - v4Tokens >= 100, `expected >=100 freed tokens, got v3=${v3Tokens}, v4=${v4Tokens}`)

  const msgs = [
    { role: 'user', text: '需求背景说明。'.repeat(70) },
    { role: 'assistant', text: '初步分析与实现细节说明。'.repeat(160) },
  ]
  const tV3 = trimMessages(msgs, { targetInputTokens: 1400, strategy: 'enhanced', promptOptions: { variant: 'v3' } })
  const tV4 = trimMessages(msgs, { targetInputTokens: 1400, strategy: 'enhanced', promptOptions: { variant: 'v4-short' } })
  assert.ok(tV4.estimatedTokens <= 1400)
  assert.ok(tV4.codePoints >= tV3.codePoints, `v4-short should fit at least as much context (${tV4.codePoints} vs ${tV3.codePoints})`)
})

test('N04/R37: strictSingleField rejects {"suggestions":[...]} on auto path while allowing {"suggestion":...}', async () => {
  let reply = '{"suggestions":["跑测试"]}'
  const llm = {
    async prepareCall(cfg) {
      return {
        config: { ...cfg },
        async *stream() {
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const provider = createModelProvider({ getLlm: () => llm, getDefaultModel: () => ({ provider: 'p', model: 'm' }) })
  const contextReader = {
    async verifyAnchor() { return { ok: true, turn: 2, assistantSeq: 9, completedAt: 1000, isCurrent: () => true } },
    async read() {
      return {
        ok: true,
        messages: [{ role: 'user', text: '改好了' }, { role: 'assistant', text: '代码已改完。' }],
        fullMessages: [{ role: 'user', text: '改好了' }, { role: 'assistant', text: '代码已改完。' }],
        constraints: { restrictions: new Set(), allowedScopes: new Set(), evidenceStatus: 'readable' },
        input: '[用户] 改好了\n\n[助手] 代码已改完。',
        modelSelection: { provider: 'p', model: 'm' },
        truncated: false, codePoints: 20, estimatedTokens: 700, redactions: 0, source: 'sessionQuery.readSurface',
      }
    },
  }
  const service = createPredictorService({
    config: normalizeConfig({ enabled: true, modelMode: 'fixed', provider: 'p', model: 'm' }).config,
    adapter: { registerRoute: () => ({ ok: true, route: '/r', dispose: () => {} }) },
    contextReader,
    modelProvider: provider,
    now: () => 2000,
    runtimeOptions: { strictSingleField: true, promptVariant: 'v4-short', trimStrategy: 'enhanced' },
  })

  const r1 = await service.handle(makePredictRequest({ anchor: makeAnchor({ completedEventSeq: 10, turnId: 't2a9' }) }))
  assert.equal(r1.body.result.kind, 'abstain')
  assert.equal(r1.body.result.reason, 'output-unexpected-fields')

  reply = '{"suggestion":"跑一下测试"}'
  const r2 = await service.handle(makePredictRequest({ anchor: makeAnchor({ completedEventSeq: 12, turnId: 't3a11' }) }))
  assert.equal(r2.body.result.kind, 'offer')
  assert.equal(r2.body.result.text, '跑一下测试')
  service.dispose()
})

test('§05 buildMainPrefixRequest: eligible live session preserves exact prefix & finalAnswerCount===1, and rejects unsafe cases cleanly', () => {
  const baseSession = {
    requestHeader: () => ({ system: 'MAIN_SYSTEM_PROMPT', tools: [{ name: 'read_file' }] }),
    requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    toolHistory: () => ({ tools: [{ name: 'read_file' }] }),
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '帮我检查状态' }] },
      { role: 'assistant', seq: 9, content: [{ type: 'text', text: '已检查完毕，全部正常。' }] },
    ],
  }
  const capabilities = { mainPrefixSupported: true, sessionLogService: true, sessionLogExclusionApi: true }
  const route = { ok: true, provider: 'deepseek-official', model: 'deepseek-flash', source: 'fixed' }
  const config = normalizeConfig({ enabled: true, redactSecrets: false, targetInputTokens: 8000, includeTurnFacts: true }).config

  const ok = buildMainPrefixRequest({
    session: baseSession,
    anchor: makeAnchor(),
    verification: { turn: 2, assistantSeq: 9 },
    route,
    config,
    capabilities,
    sessionLogExcluded: true,
    dataAuthorized: true,
  })
  assert.equal(ok.ok, true, ok.reason)
  assert.equal(ok.request.system, 'MAIN_SYSTEM_PROMPT')
  assert.equal(ok.request.purpose, PREDICTION_PURPOSE)
  assert.equal(ok.request.allowFallback, false)
  assert.equal(ok.request.sessionId, 'sess-s3')
  assert.equal(ok.request.finalAnswerCount, 1)
  assert.equal(ok.request.messages.length, 3)
  assert.equal(ok.request.messages.at(-1).role, 'user')

  // Reject when dataAuthorized is false
  const noAuth = buildMainPrefixRequest({
    session: baseSession, anchor: makeAnchor(), verification: { turn: 2, assistantSeq: 9 },
    route, config, capabilities, sessionLogExcluded: true, dataAuthorized: false,
  })
  assert.equal(noAuth.ok, false)
  assert.match(noAuth.reason, /prefix-not-authorized/)

  // Reject when route mismatches parent route
  const mismatch = buildMainPrefixRequest({
    session: baseSession, anchor: makeAnchor(), verification: { turn: 2, assistantSeq: 9 },
    route: { ok: true, provider: 'other-provider', model: 'other-model' },
    config, capabilities, sessionLogExcluded: true, dataAuthorized: true,
  })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.reason, /route-mismatch/)

  // Reject when includeTurnFacts is false and session has tool call/result
  const withToolTurn = {
    ...baseSession,
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '检查状态' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
      { role: 'assistant', seq: 9, content: [{ type: 'text', text: '已检查完毕。' }] },
    ],
  }
  const noTools = buildMainPrefixRequest({
    session: withToolTurn, anchor: makeAnchor(), verification: { turn: 2, assistantSeq: 9 },
    route, config: { ...config, includeTurnFacts: false }, capabilities, sessionLogExcluded: true, dataAuthorized: true,
  })
  assert.equal(noTools.ok, false)
  assert.match(noTools.reason, /turn-facts-disabled/)

  // Reject when non-text / image or reasoning block present
  const withImage = {
    ...baseSession,
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'image', url: 'data:image/png;base64,abc' }] },
      { role: 'assistant', seq: 9, content: [{ type: 'text', text: '收到图片。' }] },
    ],
  }
  const imgRes = buildMainPrefixRequest({
    session: withImage, anchor: makeAnchor(), verification: { turn: 2, assistantSeq: 9 },
    route, config, capabilities, sessionLogExcluded: true, dataAuthorized: true,
  })
  assert.equal(imgRes.ok, false)
  assert.match(imgRes.reason, /unsupported-block:image/)

  // Reject when cold-cache estimate exceeds targetInputTokens
  const overBudget = buildMainPrefixRequest({
    session: baseSession, anchor: makeAnchor(), verification: { turn: 2, assistantSeq: 9 },
    route, config: { ...config, targetInputTokens: 100 }, capabilities, sessionLogExcluded: true, dataAuthorized: true,
  })
  assert.equal(overBudget.ok, false)
  assert.match(overBudget.reason, /cold-cache-over-budget/)
})

test('reuseMainPrefix config field defaults to false and activates main-prefix path in predictor-service when eligible', async () => {
  const { DEFAULT_CONFIG, checkConfigField } = await import('../src/shared/config.js')
  assert.equal(DEFAULT_CONFIG.reuseMainPrefix, false)
  assert.equal(checkConfigField('reuseMainPrefix', true).ok, true)
  assert.equal(checkConfigField('reuseMainPrefix', 'yes').ok, false)

  let capturedStreamPayload = null
  const llm = {
    async prepareCall(cfg) {
      return {
        config: { ...cfg },
        async *stream(payload) {
          capturedStreamPayload = payload
          yield { type: 'text-delta', text: '{"suggestion":"跑测试"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const provider = createModelProvider({ getLlm: () => llm, getDefaultModel: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) })
  const liveSession = {
    requestHeader: () => ({ system: 'MAIN_SYS_PROMPT', tools: [{ name: 'read_file' }] }),
    requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    toolHistory: () => ({ tools: [{ name: 'read_file' }] }),
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '检查状态' }] },
      { role: 'assistant', seq: 9, content: [{ type: 'text', text: '已检查完毕。' }] },
    ],
  }
  const contextReader = {
    async verifyAnchor() { return { ok: true, turn: 2, assistantSeq: 9, completedAt: 1000, isCurrent: () => true } },
    async read() {
      return {
        ok: true,
        messages: [{ role: 'user', text: '检查状态' }, { role: 'assistant', text: '已检查完毕。' }],
        fullMessages: [{ role: 'user', text: '检查状态' }, { role: 'assistant', text: '已检查完毕。' }],
        constraints: { restrictions: new Set(), allowedScopes: new Set(), evidenceStatus: 'readable' },
        input: '[用户] 检查状态\n\n[助手] 已检查完毕。',
        modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
        truncated: false, codePoints: 16, estimatedTokens: 600, redactions: 0, source: 'sessionQuery.readSurface',
      }
    },
  }
  const service = createPredictorService({
    config: normalizeConfig({ enabled: true, reuseMainPrefix: true, redactSecrets: false, modelMode: 'fixed', provider: 'deepseek-official', model: 'deepseek-flash', targetInputTokens: 4000 }).config,
    adapter: { registerRoute: () => ({ ok: true, route: '/r', dispose: () => {} }) },
    contextReader,
    modelProvider: provider,
    getSession: () => liveSession,
    hostCapabilities: { mainPrefixSupported: true, sessionLogService: true, sessionLogExclusionApi: true },
    sessionLogExcluded: true,
    now: () => 2000,
  })
  const res = await service.handle(makePredictRequest())
  assert.equal(res.body.result.kind, 'offer')
  assert.equal(res.body.result.text, '跑测试')
  assert.equal(capturedStreamPayload.system, 'MAIN_SYS_PROMPT')
  assert.equal(capturedStreamPayload.purpose, PREDICTION_PURPOSE)
  assert.equal(capturedStreamPayload.sessionId, 'sess-s3')
  assert.equal(capturedStreamPayload.messages.length, 3)
  service.dispose()
})
