// Host 侧预测服务：协议校验、资格与预算、去重与共享等待者、上下文读取、
// 辅助模型调用、严格输出解析与结果缓存。
//
// P1（无模型）模式仍保留为显式测试路径：当没有注入 modelProvider，或配置为
// `modelMode:'fixed'` + `provider:'fixed-test'` 时，使用固定测试建议，不调用模型。
// 生产路径：复核完成事件，读取 `ctx.sessionQuery.readSurface` 权威上下文 →
// `ctx.llm.stream` 一次辅助调用 → 严格 JSON 解析 → 校验后 offer。
//
// 硬规则：本模块不调用任何会话提交/发送 API；不向会话 append；不传 sessionId 给模型。

import { createHash } from 'node:crypto'
import {
  LOCAL_PHRASES_MAX,
  OFFER_TTL_MS,
  SCHEMA_VERSION,
  isPlainObject,
  normalizeConfig,
  sanitizeConfigPatch,
  configRevision,
} from '../shared/config.js'
import {
  OPERATION_ACCEPTED,
  OPERATION_CONFIG_GET,
  OPERATION_CONFIG_SET,
  OPERATION_DISMISS,
  OPERATION_OUTCOME,
  OPERATION_PREDICT,
  OPERATION_RELEASE,
  OPERATION_RESULTS,
  OPERATION_SEND_CLAIM,
  OPERATION_UPDATE_APPLY,
  OPERATION_LEDGER_RECOVER,
  OPERATION_SESSION_PAUSE,
  OPERATION_SESSION_STATE,
  OPERATION_ROUTE_TEST,
  OPERATION_STATUS,
  PREDICT_INTENTS,
  RESULT_ABSTAIN,
  RESULT_OFFER,
  RESULT_STALE,
  RESULT_UNAVAILABLE,
  SOURCE_CONTEXT,
  SOURCE_HABIT,
  SOURCE_PINNED,
  acceptedChoice,
  isId,
  isSessionId,
  isSessionRevision,
  sessionTurnIdentity,
  validatePredictRequest,
  validateTurnAnchor,
  validSessionVersion,
} from '../shared/protocol.js'
import { buildInstantCandidates, detectConflictPhase, expandPinnedMacro } from './instant-candidates.js'
import { normalizePhraseKey, parseCandidatesJson, parsePredictionJson, validateSuggestionText } from '../shared/output-validation.js'
import { buildManualSuffix, buildSystemPrompt, estimateTokens, PROMPT_VERSION } from '../shared/prompt.js'
import { PLUGIN_VERSION } from '../shared/version.js'
import { NO_REASONING_EFFORTS } from './budget-ledger.js'
import { produceFixedSuggestion, PROVIDER_KIND as FIXED_PROVIDER_KIND } from './fake-provider.js'
import { createDiagnostics } from './diagnostics.js'
import { createRequestRegistry } from './request-registry.js'
import { classifyDisplayDecision, clearSemanticFilterCache, semanticViolation } from './semantic-filter.js'
import { createSessionState, upgradeSessionState } from './session-state.js'
import { sanitizeReasonCode } from './usage-accounting.js'
import { clearContextCaches, findHabitPhrases, trimMessages } from './context-builder.js'
import { buildMainPrefixRequest } from './main-prefix.js'

const REQUEST_MEMORY_MS = 30 * 1000
const MAX_REQUEST_MEMORY = 200
const MAX_RESULT_CACHE = 100
/** Multi-session Host concurrency: up to 3 global tasks, at most 2 auto so manual always has a reserved slot, max 1 per session. */
const MAX_GLOBAL_PRODUCTIONS = 3
const MAX_AUTO_PRODUCTIONS = 2
/** B01: 只允许对最近 30 分钟内完成的回合补发（Host 侧最终限制）。 */
const COMPLETION_RESEND_WINDOW_MS = 30 * 60 * 1000
/** B09d：内存集合上限，避免长会话无限增长。 */
const MAX_TRACKED = 500
/** 多条候选开启时，一次模型调用最多要几条。 */
const MAX_CANDIDATES = 3
/** 每条候选按约 65 token 预留输出预算（三条 ≈ 200）。 */
const OUTPUT_TOKENS_PER_CANDIDATE = 65
const MULTI_CANDIDATE_OUTPUT_TOKENS = 200

/** 配置的候选条数（2–5），缺省 3。 */
function candidateLimit(config) {
  const value = Number(config?.candidateCount)
  return Number.isInteger(value) && value >= 2 && value <= 5 ? value : MAX_CANDIDATES
}
/**
 * 手动预测时模型没有给出建议，哪些结果可以改为给出本机短语。会话已经往前走、
 * 请求被取消、后台忙（页面会自己重试）或功能关闭时不给。
 */
const NO_FALLBACK_REASONS = new Set(['stale-context', 'stale-view', 'cancelled', 'busy', 'disabled', 'config-changed', 'turn-accepted', 'turn-dismissed'])
function fallbackEligible(result) {
  if (result === null || typeof result !== 'object') return false
  if (NO_FALLBACK_REASONS.has(result.reason)) return false
  if (result.kind === RESULT_ABSTAIN || result.kind === RESULT_UNAVAILABLE) return true
  // 本回合的手动次数已经用完：模型不会再被调用，但用户的短语照样可以给。
  return result.kind === RESULT_STALE && result.reason === 'already-requested'
}
/** O01：客户端可回报的建议终态。 */
const OUTCOME_EVENTS = new Set(['shown', 'overwritten', 'expired', 'closed'])
export const FIXED_TEST_PROVIDER = 'fixed-test'
// H8: hoisted static RegExps/Sets/Maps for hot-path candidate dedup & reranking.
const BARE_ACK_HABIT_RE = /^(?:好的|好吧|可以|行|收到|明白|了解|嗯|嗯嗯|ok|okay|yes|yeah|yep|sure|got it|roger)[。．.！!～~]*$/iu
const NEG_POLARITY_RE = /(?:不要|先别|别|暂不|禁止|不得|不准|\b(?:don['’]?t|do\s+not|never|not|skip|avoid)\b)/iu
const LEAD_VERB_SYNONYMS = {
  跑: 'run', 重跑: 'run', run: 'run',
  看: 'check', 看看: 'check', 审查: 'check', 审阅: 'check', check: 'check', inspect: 'check', review: 'check',
  修: 'fix', 改: 'fix', 更新: 'fix', 修改: 'fix', 调整: 'fix', 完善: 'fix', 修正: 'fix', fix: 'fix', repair: 'fix', update: 'fix', modify: 'fix', edit: 'fix',
  查: 'debug', 排查: 'debug', 分析: 'debug', debug: 'debug', investigate: 'debug', trace: 'debug',
  加: 'add', 补: 'add', 补写: 'add', 补充: 'add', 添加: 'add', 新增: 'add', 写: 'add', add: 'add', write: 'add',
  删: 'delete', 删除: 'delete', 去掉: 'delete', 移除: 'delete', 清理: 'delete', delete: 'delete', remove: 'delete', clean: 'delete',
  重构: 'refactor', refactor: 'refactor',
  拆: 'split', 拆分: 'split', 抽离: 'split', split: 'split', extract: 'split',
  优化: 'optimize', optimize: 'optimize', improve: 'optimize',
  回滚: 'rollback', 回退: 'rollback', 撤销: 'rollback', rollback: 'rollback', revert: 'rollback', undo: 'rollback',
  整理: 'draft', 梳理: 'draft', draft: 'draft',
  核对: 'confirm', 确认: 'confirm', confirm: 'confirm',
  重试: 'retry', retry: 'retry',
  显示: 'show', 展示: 'show', show: 'show',
  解释: 'explain', 说明: 'explain', explain: 'explain',
  总结: 'summarize', 简述: 'summarize', 概述: 'summarize', 概括: 'summarize', summarize: 'summarize',
  对比: 'compare', 比较: 'compare', compare: 'compare',
  验证: 'verify', 回归: 'verify', verify: 'verify', validate: 'verify',
  测: 'test', 测试: 'test', test: 'test',
  继续: 'continue', 接着: 'continue', continue: 'continue', proceed: 'continue',
}
const ENTITY_STOP = new Set(['for', 'all', 'set', 'get', 'new', 'let', 'var', 'const', 'true', 'false', 'null', 'void', 'yes', 'no', 'and', 'the', 'not', 'use', 'add', 'run'])
const BARE_GENERIC_RE = /^(?:继续|继续吧|继续做|继续执行|继续推进|往下做|往下走|下一步|按这个来|好的[，,\s]*继续|继续下一步|continue|go on|keep going|next|ok[,\s]+continue|looks?\s+good|sounds?\s+good|go\s+ahead|do\s+it|carry\s+on|yes[,\s]+go\s+ahead|proceed)[。．.!！]*$/iu
const VERIFY_PHASE_RE = /(?:测试|回归|验证|检查|\b(?:tests?|testing|checks?|lint(?:ing)?|verif(?:y|ication)|typecheck|pytest|vitest|jest|diffs?)\b)/iu

function intentBucketOf(text) {
  if (/(?:为什么|原因|解释|分析|说明|梳理|总结|排查|风险|对比|\b(?:why|explain|how|compare|debug|trace|analyze|summarize|inspect)\b|[？?]$)/iu.test(text)) return 'inspect'
  if (VERIFY_PHASE_RE.test(text)) return 'verify'
  if (/(?:修复|修改|实现|添加|补充|重构|继续|推进|下一步|处理|\b(?:fix|edit|add|update|refactor|continue|proceed|next)\b)/iu.test(text)) return 'action'
  return 'other'
}

function intentScoreDelta(reqIntent, text, isBareGeneric = false) {
  if (!reqIntent) return 0
  const bucket = intentBucketOf(text)
  if (reqIntent === 'verify' && bucket === 'verify') return 4.0
  if (reqIntent === 'explain' && bucket === 'inspect') return 4.0
  if (reqIntent === 'continue' && bucket === 'action') return 3.5
  if (reqIntent === 'shorter') {
    const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(text)
    if (!hasCjk) {
      const words = text.trim().split(/\s+/u).filter(Boolean).length
      if (words <= 5) return isBareGeneric ? 0 : 3.5
      if (words > 9) return -1.5
    } else {
      const gLen = Array.from(text).length
      if (gLen <= 16) return isBareGeneric ? 0 : 3.5
      if (gLen > 28) return -1.5
    }
  }
  return 0
}

/** 有界 Set：超过上限时淘汰最旧元素。 */
function boundedSet(limit = MAX_TRACKED) {
  const set = new Set()
  return {
    add(value) {
      set.add(value)
      while (set.size > limit) {
        const oldest = set.values().next().value
        if (oldest === undefined) break
        set.delete(oldest)
      }
      return set
    },
    has: (value) => set.has(value),
    delete: (value) => set.delete(value),
    clear: () => set.clear(),
    values: () => set.values(),
    get size() {
      return set.size
    },
  }
}

/** 有界 Map：超过上限时淘汰最旧键。 */
function boundedMap(limit = MAX_TRACKED) {
  const map = new Map()
  return {
    set(key, value) {
      map.delete(key)
      map.set(key, value)
      while (map.size > limit) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
      return map
    },
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    delete: (key) => map.delete(key),
    clear: () => map.clear(),
    entries: () => map.entries(),
    deletePrefix(prefix) {
      for (const key of map.keys()) {
        if (typeof key === 'string' && key.startsWith(prefix)) map.delete(key)
      }
    },
    get size() {
      return map.size
    },
  }
}

/** 空实现：未注入时的安全降级。 */
const ABSENT_CONTEXT_READER = {
  async verifyAnchor() {
    return { ok: false, reason: 'unverified-completion' }
  },
  async read() {
    return { ok: false, reason: 'no-context-reader' }
  },
}

/**
 * @param {object} options
 * @param {object} options.config - 归一化后的生效配置。
 * @param {string[]} [options.configErrors]
 * @param {object} options.adapter - dsh-adapter。
 * @param {object} [options.contextReader] - createSessionContextReader 实例（P2）。
 * @param {object} [options.modelProvider] - createModelProvider 实例（P2）。
 * @param {object} [options.ledger] - createPersistentLedger 实例（P2）。
 * @param {(config: object) => void} [options.onConfigChange] - 生效配置在进程内被替换时调用。
 * @param {number} [options.now]
 * @param {() => string} [options.randomId]
 */
export function createPredictorService(options) {
  const adapter = options.adapter
  const now = typeof options.now === 'function' ? options.now : Date.now
  const randomId = typeof options.randomId === 'function' ? options.randomId : defaultRandomId
  const diagnostics = createDiagnostics({ now })
  const registry = createRequestRegistry({
    onProductionError: (error) => {
      const errorName = error instanceof Error && typeof error.name === 'string' && error.name !== '' ? error.name.slice(0, 40) : 'Error'
      diagnostics.count('unavailable')
      diagnostics.record('production-error', { errorName })
    },
  })
  const sessionState = options.sessionState != null ? upgradeSessionState(options.sessionState, { now }) : createSessionState({ now })
  const unsubscribeSessionState = sessionState.subscribe((sessionId, turn) => {
    registry.cancelWhere((owner) => owner?.sessionId === sessionId && (turn === '' || owner.turn === turn))
    clearPrewarm(sessionId)
    if (turn === '') {
      for (const [id, entry] of offerTextById.entries()) {
        if (entry?.sessionId === sessionId) offerTextById.delete(id)
      }
    }
  })
  const contextReader = options.contextReader !== undefined && options.contextReader !== null ? options.contextReader : ABSENT_CONTEXT_READER
  const modelProvider = options.modelProvider !== undefined && options.modelProvider !== null ? options.modelProvider : null
  const ledger = options.ledger !== undefined && options.ledger !== null ? options.ledger : null
  /** O01：持久化结果记录（可缺省，测试注入）。 */
  const results = options.results !== undefined && options.results !== null ? options.results : null
  const getSession = typeof options.getSession === 'function' ? options.getSession : () => undefined
  const getHostCapabilities = typeof options.getHostCapabilities === 'function'
    ? options.getHostCapabilities
    : () => options.hostCapabilities ?? null
  const isSessionLogExcluded = typeof options.isSessionLogExcluded === 'function'
    ? options.isSessionLogExcluded
    : () => options.sessionLogExcluded === true
  const runtimeOptions = options.runtimeOptions !== null && typeof options.runtimeOptions === 'object' ? options.runtimeOptions : {}

  function activeStrategy(config) {
    const mainPrefixEnabled = runtimeOptions.mainPrefixEnabled === true || config?.reuseMainPrefix === true
    const mainPrefixDataAuthorized = runtimeOptions.mainPrefixDataAuthorized === true || config?.reuseMainPrefix === true
    const configuredMaxGraphemes = Number.isInteger(config?.maxSuggestionGraphemes) ? config.maxSuggestionGraphemes : 60
    const defaultMaxPromptChars = configuredMaxGraphemes === 60 ? 40 : Math.min(200, Math.max(16, configuredMaxGraphemes))
    return {
      trimStrategy: runtimeOptions.trimStrategy ?? (config?.trimStrategy === 'legacy' ? 'legacy' : 'enhanced'),
      promptVariant: runtimeOptions.promptVariant === 'v3' ? 'v3' : 'v4-short',
      maxPromptChars: Number.isInteger(runtimeOptions.maxPromptChars) && runtimeOptions.maxPromptChars > 0 ? runtimeOptions.maxPromptChars : defaultMaxPromptChars,
      turnFactsMode: typeof runtimeOptions.turnFactsMode === 'string' ? runtimeOptions.turnFactsMode : 'structured',
      strictSingleField: runtimeOptions.strictSingleField !== false,
      mainPrefixEnabled,
      mainPrefixDataAuthorized,
    }
  }

  let effective = normalizeConfig(options.config)
  let revision = configRevision(effective.config)
  let lastCommittedRevision = revision
  let lastRoute = null
  const lastRouteBySession = boundedMap(32)
  // 调用方传入的是同一份配置的校验结果；合并去重，写入新配置后整体替换。
  let configErrors = [...new Set([...(Array.isArray(options.configErrors) ? options.configErrors : []), ...effective.errors])]
  if (ledger !== null && typeof ledger.ensureLoaded === 'function') {
    void ledger.ensureLoaded().catch(() => {})
  }

  /** @type {Map<string, {at:number, response:object}>} */
  const requestMemory = new Map()
  /** @type {Map<string, object>} */
  const resultCache = new Map()
  /** H1: Secondary O(1) index from anchorIdentity -> { manualKeys: Set<string>, autoKey: string }. */
  const cachedKeysByAnchor = new Map()
  const anchorIndexKey = (anchor) => `${anchor.sessionId}\u0000${anchor.branchEpoch}\u0000${anchor.turnId}\u0000${anchor.completedEventSeq}`
  /** H5: Lightweight per-session habit-phrase cache (cleared on invalidateSession / config change / dispose). */
  const habitCacheBySession = boundedMap(32)
  /** Rolling per-route latency ring (max 9 samples per provider\0model\0effort) to skip provisional flash on fast routes (<450ms). */
  const routeLatencyRing = boundedMap(16)
  const lastEffortByRoute = boundedMap(16)
  const recordRouteLatency = (routeObj, effort, ms) => {
    if (!Number.isFinite(ms) || ms < 0) return
    const p = routeObj?.provider ?? ''
    const m = routeObj?.model ?? ''
    const e = effort ?? ''
    const key = `${p}\u0000${m}\u0000${e}`
    lastEffortByRoute.set(`${p}\u0000${m}`, e)
    let ring = routeLatencyRing.get(key)
    if (ring === undefined) {
      ring = []
      routeLatencyRing.set(key, ring)
    }
    ring.push(ms)
    if (ring.length > 9) ring.shift()
  }
  const routeKeyFor = (sessionId) => {
    if (effective.config.modelMode === 'fixed' && effective.config.provider && effective.config.model) {
      const p = effective.config.provider
      const m = effective.config.model
      const e = lastEffortByRoute.get(`${p}\u0000${m}`) ?? (effective.config.reasoningEffort ?? '')
      return `${p}\u0000${m}\u0000${e}`
    }
    if (effective.config.modelMode === 'session' && sessionId) {
      const sr = lastRouteBySession.get(sessionId)
      if (!sr) return ''
      return `${sr.provider ?? ''}\u0000${sr.model ?? ''}\u0000${sr.reasoningEffort ?? ''}`
    }
    if (effective.config.modelMode === 'session' && !lastRoute) return ''
    return `${lastRoute?.provider ?? ''}\u0000${lastRoute?.model ?? ''}\u0000${lastRoute?.reasoningEffort ?? ''}`
  }
  const currentRouteP50 = (sessionId) => {
    const key = routeKeyFor(sessionId)
    if (key === '') return null
    const ring = routeLatencyRing.get(key)
    if (ring === undefined || ring.length < 3) return null
    const sorted = [...ring].sort((a, b) => a - b)
    return sorted[sorted.length >> 1]
  }
  const isCurrentRouteFast = (sessionId) => {
    const p50 = currentRouteP50(sessionId)
    return p50 !== null && p50 < 450
  }
  const indexCacheKey = (cacheKey, trigger) => {
    const parts = cacheKey.split('\u0000')
    if (parts.length < 4) return
    const ak = `${parts[0]}\u0000${parts[1]}\u0000${parts[3]}\u0000${parts[2]}`
    let bucket = cachedKeysByAnchor.get(ak)
    if (bucket === undefined) {
      bucket = { manualKeys: new Set(), autoKey: '' }
      cachedKeysByAnchor.set(ak, bucket)
    }
    if (trigger === 'auto') bucket.autoKey = cacheKey
    else bucket.manualKeys.add(cacheKey)
  }
  const unindexCacheKey = (cacheKey) => {
    const parts = cacheKey.split('\u0000')
    if (parts.length < 4) return
    const ak = `${parts[0]}\u0000${parts[1]}\u0000${parts[3]}\u0000${parts[2]}`
    const bucket = cachedKeysByAnchor.get(ak)
    if (bucket === undefined) return
    if (bucket.autoKey === cacheKey) bucket.autoKey = ''
    bucket.manualKeys.delete(cacheKey)
    if (bucket.autoKey === '' && bucket.manualKeys.size === 0) cachedKeysByAnchor.delete(ak)
  }
  const dismissedIds = boundedSet()
  const acceptedIds = boundedSet()
  const releasedRequests = boundedSet()
  const recordedOfferIds = boundedSet(200)
  /** suggestionId -> { request, dispatchKey, startedAt, meta } for first-delivery accounting (no phantom keep-alive offers). */
  const offerMetaById = boundedMap(200)
  /** suggestionId -> dispatchKey（B05/O01 关联；有界）。 */
  const suggestionDispatches = boundedMap()
  /**
   * 回合 -> 已经给出过的建议正文（只在内存，有界）。用户按 Alt+\ “换一条”时，
   * 把它们告诉模型，避免换来换去还是同一句。
   */
  const offeredTexts = boundedMap(200)
  /** Zero-LLM speculative turn/end pre-warm cache (context reused 60s for same-turn retries; prepared handle capped at 10s for OAuth freshness). */
  const MAX_PREWARM_ENTRIES = 8
  const PREWARM_CONTEXT_TTL_MS = 60_000
  const PREWARM_HANDLE_TTL_MS = 10_000
  const prewarmCache = new Map()
  const prewarmInflight = new Map()
  /** RAM-only per-session soft dismissal memory ({ key, at }, 15 min TTL, max 5 per session, cleared on dispose). */
  const DISMISS_MEMORY_TTL_MS = 15 * 60 * 1000
  const recentDismissedKeysBySession = boundedMap(64)
  /** Privacy-preserving RAM-only accepted phrase affinity (64-bit FNV-1a 16-hex -> { count, at }, 24h TTL, zero plaintext). */
  const AFFINITY_TTL_MS = 24 * 60 * 60 * 1000
  const AFFINITY_HALF_LIFE_MS = 6 * 60 * 60 * 1000
  const recentAcceptedByHash = boundedMap(64)
  const affinityKey = (normKey) => {
    let h1 = 0x811c9dc5
    let h2 = 0x050c5d1f
    for (let i = 0; i < normKey.length; i += 1) {
      const c = normKey.charCodeAt(i)
      h1 ^= c; h1 = Math.imul(h1, 0x01000193)
      h2 ^= (c + i); h2 = Math.imul(h2, 0x01000193)
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
  }
  const affinityBoost = (text) => {
    const key = normalizePhraseKey(text)
    if (key === '') return 0
    const ak = affinityKey(key)
    const entry = recentAcceptedByHash.get(ak)
    if (!entry || !Number.isFinite(entry.count) || entry.count <= 0) return 0
    const ageMs = typeof entry.at === 'number' ? Math.max(0, now() - entry.at) : AFFINITY_TTL_MS + 1
    if (ageMs > AFFINITY_TTL_MS) {
      recentAcceptedByHash.delete(ak)
      return 0
    }
    return Math.min(2.5, entry.count * 1.25 * Math.pow(0.5, ageMs / AFFINITY_HALF_LIFE_MS))
  }
  /** suggestionId -> { sessionId, texts } lightweight RAM map for recording/clearing dismissed phrase keys (cleared on dispose). */
  const offerTextById = boundedMap(200)
  let configWriteQueue = Promise.resolve()
  let idleSweepTimer
  let disposed = false

  function clearPrewarm(sessionId) {
    if (sessionId === undefined) {
      for (const entry of prewarmInflight.values()) {
        try { entry.ac.abort() } catch { /* ignore */ }
      }
      prewarmInflight.clear()
      prewarmCache.clear()
      return
    }
    const inflight = prewarmInflight.get(sessionId)
    if (inflight !== undefined) {
      prewarmInflight.delete(sessionId)
      try { inflight.ac.abort() } catch { /* ignore */ }
    }
    prewarmCache.delete(sessionId)
  }

  function prewarmStrategyKeyFor(config, rev) {
    const strat = activeStrategy(config)
    return [
      rev,
      strat.trimStrategy,
      strat.promptVariant,
      strat.maxPromptChars,
      strat.turnFactsMode,
      config.modelMode,
      config.provider,
      config.model,
      config.reasoningEffort,
      config.contextMessages,
      config.maxContextCodePoints,
      config.targetInputTokens,
      config.redactSecrets === true ? 'r1' : 'r0',
    ].join('\u0000')
  }

  function sweepExpiredCaches() {
    const ts = now()
    pruneRequestMemory()
    for (const [key, entry] of resultCache) {
      if (entry.expiresAt <= ts || (typeof entry.suggestionId === 'string' && !offerStillValid(entry.suggestionId))) {
        resultCache.delete(key)
        unindexCacheKey(key)
      }
    }
    for (const [turnKey, raw] of offeredTexts) {
      if (!Array.isArray(raw)) { offeredTexts.delete(turnKey); continue }
      let firstBad = -1
      for (let i = 0; i < raw.length; i += 1) {
        const e = raw[i]
        if (!e || typeof e.expiresAt !== 'number' || e.expiresAt <= ts || (e.suggestionId && !offerStillValid(e.suggestionId))) { firstBad = i; break }
      }
      if (firstBad >= 0) {
        const kept = raw.slice(0, firstBad)
        for (let i = firstBad + 1; i < raw.length; i += 1) {
          const e = raw[i]
          if (e && typeof e.expiresAt === 'number' && e.expiresAt > ts && (!e.suggestionId || offerStillValid(e.suggestionId))) kept.push(e)
        }
        if (kept.length === 0) offeredTexts.delete(turnKey)
        else offeredTexts.set(turnKey, kept)
      }
    }
    for (const [id] of offerMetaById) {
      if (!offerStillValid(id)) offerMetaById.delete(id)
    }
    for (const [id] of offerTextById) {
      if (!offerStillValid(id)) offerTextById.delete(id)
    }
    for (const [sid, entry] of prewarmCache) {
      if (entry.expiresAt <= ts) prewarmCache.delete(sid)
    }
    const dismissCutoff = ts - DISMISS_MEMORY_TTL_MS
    for (const [sid, list] of recentDismissedKeysBySession) {
      if (!Array.isArray(list)) { recentDismissedKeysBySession.delete(sid); continue }
      let firstBad = -1
      for (let i = 0; i < list.length; i += 1) {
        const e = list[i]
        if (!e || typeof e.key !== 'string' || typeof e.at !== 'number' || e.at <= dismissCutoff) { firstBad = i; break }
      }
      if (firstBad >= 0) {
        const kept = list.slice(0, firstBad)
        for (let i = firstBad + 1; i < list.length; i += 1) {
          const e = list[i]
          if (e && typeof e.key === 'string' && typeof e.at === 'number' && e.at > dismissCutoff) kept.push(e)
        }
        if (kept.length === 0) recentDismissedKeysBySession.delete(sid)
        else recentDismissedKeysBySession.set(sid, kept)
      }
    }
    const affinityCutoff = ts - AFFINITY_TTL_MS
    for (const [ak, entry] of recentAcceptedByHash) {
      if (!entry || typeof entry.at !== 'number' || entry.at <= affinityCutoff) recentAcceptedByHash.delete(ak)
    }
  }

  function ensureIdleSweep() {
    if (disposed || idleSweepTimer !== undefined) return
    if (resultCache.size === 0 && offeredTexts.size === 0 && requestMemory.size === 0 && offerMetaById.size === 0 && prewarmCache.size === 0 && offerTextById.size === 0 && recentDismissedKeysBySession.size === 0 && recentAcceptedByHash.size === 0) return
    idleSweepTimer = setTimeout(() => {
      idleSweepTimer = undefined
      if (disposed) return
      sweepExpiredCaches()
      ensureIdleSweep()
    }, 60 * 1000)
    idleSweepTimer?.unref?.()
  }

  /**
   * Speculatively pre-read context & prepare route right after `turn/end` (0 LLM calls, 0 ledger writes).
   * Strictly bounded (8 entries, 10s TTL) and aborted/evicted on any session invalidation or config change.
   */
  function prewarmTurn(sessionId, anchor) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '' || anchor == null) return Promise.resolve(false)
    const config = effective.config
    if (config.enabled !== true || config.manualOnly === true || isFixedTestMode(config)) return Promise.resolve(false)
    if (anchor.sessionId !== sessionId || typeof anchor.turnId !== 'string' || !Number.isSafeInteger(anchor.completedEventSeq) || anchor.completedEventSeq <= 0) {
      return Promise.resolve(false)
    }
    const sessionAllowed = adapter.sessionManageable ?? adapter.sessionKnown
    if (typeof sessionAllowed === 'function' && sessionAllowed(sessionId) !== true) return Promise.resolve(false)
    if (sessionState.snapshot(sessionId, '').paused) return Promise.resolve(false)
    const rev = revision
    const strat = activeStrategy(config)
    const strategyKey = prewarmStrategyKeyFor(config, rev)
    const existing = prewarmCache.get(sessionId)
    if (
      existing !== undefined &&
      existing.turnId === anchor.turnId &&
      existing.completedEventSeq === anchor.completedEventSeq &&
      existing.strategyKey === strategyKey &&
      existing.expiresAt > now()
    ) {
      return Promise.resolve(true)
    }
    if (!prewarmInflight.has(sessionId) && prewarmInflight.size >= MAX_PREWARM_ENTRIES) {
      return Promise.resolve(false)
    }
    clearPrewarm(sessionId)
    const ac = new AbortController()
    let prewarmTimer
    const prewarmTimeoutAc = new AbortController()
    prewarmTimer = setTimeout(() => { prewarmTimeoutAc.abort() }, 4000)
    prewarmTimer?.unref?.()
    const prewarmSignal = AbortSignal.any([ac.signal, prewarmTimeoutAc.signal])
    const basePromptOptions = { candidates: 1, variant: strat.promptVariant, maxChars: strat.maxPromptChars }
    const longOutputFloor = (Number(config.maxSuggestionGraphemes) || 60) > 60
      ? Math.min(512, Math.ceil((Number(config.maxSuggestionGraphemes) || 60) * 1.6))
      : 0
    const baseOutputCap = Math.max(Number(config.maxOutputTokens) || 0, longOutputFloor)
    const callConfig = baseOutputCap !== (Number(config.maxOutputTokens) || 0)
      ? { ...config, maxOutputTokens: baseOutputCap }
      : config
    const record = {
      sessionId,
      branchEpoch: anchor.branchEpoch,
      turnId: anchor.turnId,
      completedEventSeq: anchor.completedEventSeq,
      revision: rev,
      strategyKey,
      maxOutputTokens: callConfig.maxOutputTokens,
      prepRouteKey: '',
      ac,
      contextPromise: null,
      prepPromise: null,
      promise: null,
    }
    let resolveContext
    const contextPromise = new Promise((resolve) => { resolveContext = resolve })
    let resolvePrep
    const prepPromise = new Promise((resolve) => { resolvePrep = resolve })
    record.contextPromise = contextPromise
    record.prepPromise = prepPromise
    // Register in prewarmInflight BEFORE launching async IIFE so immediate sync completion/rejection never leaks a settled entry.
    prewarmInflight.set(sessionId, record)
    const promise = (async () => {
      let eagerAbort = null
      const abortEager = () => {
        if (eagerAbort !== null && !eagerAbort.signal.aborted) {
          try { eagerAbort.abort() } catch { /* ignore */ }
        }
      }
      let settledContext = false
      let settledPrep = false
      const emitContext = (val) => { if (!settledContext) { settledContext = true; resolveContext(val) } }
      const emitPrep = (val) => { if (!settledPrep) { settledPrep = true; resolvePrep(val) } }
      try {
        const verification = await contextReader.verifyAnchor(anchor)
        if (!verification.ok || prewarmSignal.aborted || disposed || rev !== revision) {
          emitContext(null); emitPrep(null); return null
        }
        let eagerPrep = null
        let eagerRouteKey = ''
        if (typeof modelProvider?.prepareOnly === 'function') {
          let hintSelection
          if (config.modelMode === 'session') {
            try {
              const liveSess = getSession(sessionId)
              const reqCtx = typeof liveSess?.requestContext === 'function' ? liveSess.requestContext() : null
              const p = reqCtx?.provider ?? reqCtx?.modelSelection?.provider
              const m = reqCtx?.model ?? reqCtx?.modelSelection?.model
              if (typeof p === 'string' && p !== '' && p !== 'deepseek-chat-export' && typeof m === 'string' && m !== '') {
                hintSelection = { provider: p, model: m }
              }
            } catch { /* ignore */ }
          }
          if (config.modelMode === 'fixed' || hintSelection !== undefined) {
            const earlyRoute = modelProvider.resolveRoute(config, hintSelection)
            if (earlyRoute.ok === true) {
              eagerRouteKey = `${earlyRoute.provider}\u0000${earlyRoute.model}\u0000${earlyRoute.reasoningEffort ?? ''}`
              eagerAbort = new AbortController()
              const eagerSignal = AbortSignal.any([prewarmSignal, eagerAbort.signal])
              eagerPrep = Promise.resolve(modelProvider.prepareOnly({
                route: earlyRoute,
                sessionSelection: hintSelection,
                config: callConfig,
                signal: eagerSignal,
                allowFallback: false,
              })).catch(() => null)
            }
          }
        }
        const context = await contextReader.read(anchor, config, verification, prewarmSignal, {
          trimStrategy: strat.trimStrategy,
          promptOptions: basePromptOptions,
          turnFactsMode: strat.turnFactsMode,
        })
        if (!context?.ok || prewarmSignal.aborted || disposed || rev !== revision || !verification.isCurrent()) {
          abortEager()
          emitContext(null); emitPrep(null); return null
        }
        const resolvedRoute = modelProvider.resolveRoute(config, context.modelSelection)
        record.prepRouteKey = resolvedRoute.ok === true
          ? `${resolvedRoute.provider}\u0000${resolvedRoute.model}\u0000${resolvedRoute.reasoningEffort ?? ''}`
          : ''
        // Release context immediately to any waiting manual/auto request before slow route prepare finishes!
        emitContext({ context, expiresAt: now() + PREWARM_CONTEXT_TTL_MS })
        let preparedHandle = null
        let route = resolvedRoute.ok === true ? resolvedRoute : null
        let modelWindow = 0
        if (resolvedRoute.ok === true && typeof modelProvider?.prepareOnly === 'function') {
          const resolvedKey = record.prepRouteKey
          let prep = null
          if (eagerPrep !== null && eagerRouteKey === resolvedKey) {
            prep = await eagerPrep
          } else {
            abortEager()
          }
          const shouldRetryFallback = prep === null || (prep.ok !== true && prep.fallbackEligible === true && resolvedRoute.source === 'fixed')
          if (shouldRetryFallback && !prewarmSignal.aborted) {
            prep = await modelProvider.prepareOnly({
              route: resolvedRoute,
              sessionSelection: context.modelSelection,
              config: callConfig,
              signal: prewarmSignal,
              allowFallback: true,
              fallbackOnly: prep?.fallbackEligible === true,
              primaryErrorReason: prep?.reason,
            }).catch(() => null)
          }
          // Never cache a transient fallback-session handle so primary recovery or main-prefix is never blocked.
          if (prep?.ok === true && prep.route?.source !== 'fallback-session') {
            preparedHandle = prep
            route = prep.route
            if (Number.isFinite(prep.modelInfo?.contextWindow) && prep.modelInfo.contextWindow > 0) {
              modelWindow = prep.modelInfo.contextWindow
            }
          }
        } else {
          abortEager()
        }
        if (prewarmSignal.aborted || disposed || rev !== revision || !verification.isCurrent() || sessionState.snapshot(sessionId, '').paused) {
          emitPrep(null); return null
        }
        const prepResult = preparedHandle !== null ? { preparedHandle, route, modelWindow, maxOutputTokens: callConfig.maxOutputTokens } : null
        emitPrep(prepResult)
        const tsNow = now()
        const cached = {
          sessionId,
          branchEpoch: anchor.branchEpoch,
          turnId: anchor.turnId,
          completedEventSeq: anchor.completedEventSeq,
          revision: rev,
          strategyKey,
          maxOutputTokens: callConfig.maxOutputTokens,
          context,
          preparedHandle,
          route,
          modelWindow,
          handleExpiresAt: preparedHandle !== null ? tsNow + PREWARM_HANDLE_TTL_MS : 0,
          expiresAt: tsNow + PREWARM_CONTEXT_TTL_MS,
        }
        prewarmCache.delete(sessionId)
        prewarmCache.set(sessionId, cached)
        while (prewarmCache.size > MAX_PREWARM_ENTRIES) {
          prewarmCache.delete(prewarmCache.keys().next().value)
        }
        ensureIdleSweep()
        return cached
      } catch {
        emitContext(null); emitPrep(null); return null
      } finally {
        clearTimeout(prewarmTimer)
        abortEager()
        emitContext(null); emitPrep(null)
        if (prewarmInflight.get(sessionId) === record) prewarmInflight.delete(sessionId)
      }
    })()
    record.promise = promise
    return promise.then((entry) => entry !== null)
  }

  diagnostics.record('service-ready', {
    enabled: effective.config.enabled,
    configRevision: revision,
    configErrors: configErrors.length,
    mode: providerMode(effective.config),
    modelMode: effective.config.modelMode,
  })

  /** 是否使用固定测试建议（P1 回归/离线调试）。 */
  function isFixedTestMode(config) {
    if (modelProvider === null) return true
    return config.modelMode === 'fixed' && config.provider === FIXED_TEST_PROVIDER
  }

  function providerMode(config) {
    return isFixedTestMode(config) ? FIXED_PROVIDER_KIND : 'model'
  }

  function currentConfigStatus() {
    return { config: effective.config, configRevision: revision, configErrors: [...configErrors] }
  }

  function operationResult(operation, value) {
    return { status: 200, body: { operation, ok: true, value } }
  }

  function operationError(operation, code, message, status) {
    return { status: typeof status === 'number' ? status : 200, body: { operation, ok: false, error: { code, message } } }
  }

  function predictResponse(request, result) {
    const { hostId, pauseRevision, turnRevision } = request.sessionVersion
    return { requestId: request.requestId, anchor: request.anchor, configRevision: revision,
      sessionVersion: { hostId, pauseRevision, turnRevision }, result }
  }

  function remember(requestId, response) {
    requestMemory.set(requestId, { at: now(), response })
    if (requestMemory.size > MAX_REQUEST_MEMORY) {
      const oldest = requestMemory.keys().next().value
      if (oldest !== undefined) requestMemory.delete(oldest)
    }
    ensureIdleSweep()
  }

  function pruneRequestMemory() {
    const cutoff = now() - REQUEST_MEMORY_MS
    for (const [key, entry] of requestMemory) {
      if (entry.at < cutoff) requestMemory.delete(key)
    }
  }

  function cacheOffer(cacheKey, offer, trigger = '') {
    resultCache.delete(cacheKey)
    resultCache.set(cacheKey, offer)
    const keyParts = cacheKey.split('\u0000')
    const inferredTrigger = trigger !== '' ? trigger : (keyParts[4] === 'auto' ? 'auto' : 'manual')
    indexCacheKey(cacheKey, inferredTrigger)
    if (resultCache.size > MAX_RESULT_CACHE) {
      const oldest = resultCache.keys().next().value
      if (oldest !== undefined) {
        resultCache.delete(oldest)
        unindexCacheKey(oldest)
      }
    }
    ensureIdleSweep()
  }

  function offerStillValid(suggestionId) {
    return typeof sessionState.isOfferValid === 'function' ? sessionState.isOfferValid(suggestionId) : true
  }

  function cachedOffer(cacheKey) {
    const entry = resultCache.get(cacheKey)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= now() || (typeof entry.suggestionId === 'string' && !offerStillValid(entry.suggestionId))) {
      resultCache.delete(cacheKey)
      unindexCacheKey(cacheKey)
      return undefined
    }
    // Promote on hit for true O(1) LRU eviction.
    resultCache.delete(cacheKey)
    resultCache.set(cacheKey, entry)
    return entry
  }

  /** H1: O(1) lookup for the best valid cached offer for an anchor (manual attempts newest-first, then auto). */
  function lookupCachedOfferByAnchor(anchor, snap, allowAuto) {
    if (resultCache.size === 0 || anchor == null) return undefined
    const bucket = cachedKeysByAnchor.get(anchorIndexKey(anchor))
    if (bucket === undefined) return undefined
    const nowMs = now()
    const pauseRev = String(snap?.pauseRevision ?? 0)
    const turnRev = String(snap?.turnRevision ?? 0)
    const revStr = String(revision)
    const curMode = providerMode(effective.config)
    const curStrat = activeStrategy(effective.config)
    const curMp = curStrat.mainPrefixEnabled ? 'mp1' : 'mp0'
    const curTf = String(curStrat.turnFactsMode)
    const curTs = String(curStrat.trimStrategy)
    const curMax = String(curStrat.maxPromptChars)
    const curPv = String(curStrat.promptVariant)
    const parseMatch = (key) => {
      const parts = key.split('\u0000')
      const len = parts.length
      if (len < 16) return null
      return (
        parts[len - 2] === turnRev &&
        parts[len - 3] === pauseRev &&
        parts[len - 4] === curMode &&
        parts[len - 5] === curMp &&
        parts[len - 6] === curTf &&
        parts[len - 7] === curTs &&
        parts[len - 8] === curMax &&
        parts[len - 9] === curPv &&
        parts[len - 10] === PROMPT_VERSION &&
        parts[len - 11] === revStr
      ) ? parts : null
    }
    let bestManual = undefined
    let bestManualAttempt = -1
    for (const key of bucket.manualKeys) {
      const found = cachedOffer(key)
      if (found === undefined || found.kind !== RESULT_OFFER || found.expiresAt <= nowMs) continue
      const parts = parseMatch(key)
      if (parts === null) continue
      const attemptPart = parts[5] ?? ''
      const attemptNum = attemptPart.length === 2 && attemptPart[0] === 'r' ? Number(attemptPart[1]) : 0
      if (Number.isInteger(attemptNum) && (attemptNum > bestManualAttempt || (attemptNum === bestManualAttempt && found.expiresAt > (bestManual?.expiresAt ?? 0)))) {
        bestManualAttempt = attemptNum
        bestManual = found
      }
    }
    if (bestManual !== undefined) return { offer: bestManual, trigger: 'manual' }
    if (allowAuto && bucket.autoKey !== '') {
      const autoFound = cachedOffer(bucket.autoKey)
      if (autoFound !== undefined && autoFound.kind === RESULT_OFFER && autoFound.expiresAt > nowMs && parseMatch(bucket.autoKey) !== null) {
        return { offer: autoFound, trigger: 'auto' }
      }
    }
    return undefined
  }

  /** N04 / N18 / R10 / R44: Return only non-expired, still-valid model texts for manual history. */
  function validOfferedTexts(turnKey) {
    const raw = offeredTexts.get(turnKey)
    if (!Array.isArray(raw) || raw.length === 0) return []
    const nowMs = now()
    const valid = raw.filter((entry) => {
      if (entry === null || typeof entry !== 'object') return false
      if (typeof entry.text !== 'string' || entry.text === '') return false
      if (typeof entry.expiresAt !== 'number' || entry.expiresAt <= nowMs) return false
      if (typeof entry.suggestionId === 'string' && entry.suggestionId !== '' && !offerStillValid(entry.suggestionId)) {
        return false
      }
      return true
    })
    if (valid.length === 0) offeredTexts.delete(turnKey)
    else if (valid.length !== raw.length) offeredTexts.set(turnKey, valid)
    return valid.map((entry) => entry.text)
  }

  /** 权威身份键：会话 + 完成事件 seq + 客户端回合标识 + 触发方式（B05：自动/手动各一次）。 */
  function dispatchKeyFor(request) {
    const { anchor } = request
    const base = `${anchor.sessionId}\u0000${anchor.branchEpoch}\u0000${anchor.completedEventSeq}\u0000${anchor.turnId}\u0000${request.trigger}`
    // “换一条”是同一回合的第 2、3 次手动预测，各自记账、各自缓存；intent steering 同样独立记账。
    const withAttempt = request.trigger === 'manual' && request.attempt > 0 ? `${base}\u0000r${request.attempt}` : base
    return request.trigger === 'manual' && request.intent ? `${withAttempt}\u0000i:${request.intent}` : withAttempt
  }

  function cacheKeyFor(request) {
    const strat = activeStrategy(effective.config)
    return [
      dispatchKeyFor(request),
      revision,
      PROMPT_VERSION,
      strat.promptVariant,
      strat.maxPromptChars,
      strat.trimStrategy,
      strat.turnFactsMode,
      strat.mainPrefixEnabled ? 'mp1' : 'mp0',
      providerMode(effective.config),
      request.sessionVersion?.pauseRevision ?? 0,
      request.sessionVersion?.turnRevision ?? 0,
      request.intent ?? '',
    ].join('\u0000')
  }

  function turnKeyFor(request) {
    const { anchor } = request
    return [anchor.sessionId, anchor.branchEpoch, anchor.turnId].join('\u0000')
  }

  /** 记录模型 usage 到诊断（不含正文）。 */
  function countUsage(usage) {
    if (usage === null || usage === undefined || typeof usage !== 'object') {
      diagnostics.count('unknownUsage')
      return
    }
    diagnostics.count('inputTokens', Math.max(0, Number(usage.inputTokens) || 0))
    diagnostics.count('outputTokens', Math.max(0, Number(usage.outputTokens) || 0))
    diagnostics.count('reasoningTokens', Math.max(0, Number(usage.reasoningTokens) || 0))
    diagnostics.count('cacheReadTokens', Math.max(0, Number(usage.cacheReadTokens) || 0))
    diagnostics.count('cacheWriteTokens', Math.max(0, Number(usage.cacheWriteTokens) || 0))
  }

  /**
   * 本机短语：会话里重复发过的短消息（habitSuggestions）和固定短语（pinnedPhrases），
   * 按这个顺序，跟在模型候选之后。和模型候选、彼此之间按 normalizePhraseKey 去重，
   * 最多 LOCAL_PHRASES_MAX 条。每一条都过 validateSuggestionText 及 N02/N12/N19 限制检查。
   * 缺限制证据时，高影响短语自动退出默认环和回退，保留用户配置原文不变。
   * @param {object} request
   * @param {string[]} modelTexts - 同一条结果里模型给出的候选。
   * @param {object} [filterContext] - N02/N19 当前回合限制与询问语境（缺省按 evidenceStatus:'missing' 从严）。
   * @returns {Promise<{text: string, source: string}[]>}
   */
  async function localPhrases(request, modelTexts, filterContext, fullMessages) {
    const config = effective.config
    const taken = new Set(modelTexts.map((text) => normalizePhraseKey(text)))
    const ctx = filterContext !== undefined && filterContext !== null ? filterContext : { evidenceStatus: 'missing' }
    const finalAssistantText = typeof ctx.finalAssistantText === 'string' ? ctx.finalAssistantText : ''
    const out = []
    const add = (text, source) => {
      if (out.length >= LOCAL_PHRASES_MAX || typeof text !== 'string') return
      const validated = validateSuggestionText(text, { maxGraphemes: config.maxSuggestionGraphemes })
      if (!validated.ok) return
      const decision = classifyDisplayDecision(validated.text, finalAssistantText, ctx)
      if (decision.decision === 'forbid') return
      const key = normalizePhraseKey(validated.text)
      if (key === '' || taken.has(key)) return
      taken.add(key)
      out.push({ text: validated.text, source })
    }
    const turnStats = ctx.turnStats
    const needsTest = turnStats
      ? (turnStats.inheritedDirty === true || (typeof turnStats.dirtyAfterLastTest === 'boolean' ? turnStats.dirtyAfterLastTest : turnStats.fileWrites > 0 && turnStats.testRuns === 0))
      : false
    const hasError = turnStats
      ? (turnStats.inheritedError === true || (typeof turnStats.lastErrorUnresolved === 'boolean' ? turnStats.lastErrorUnresolved : ((turnStats.structured?.exitNonZero ?? 0) > 0 || (turnStats.structured?.toolErrors ?? 0) > 0)))
      : false
    const sid = request?.anchor?.sessionId
    const dismissCutoff = now() - DISMISS_MEMORY_TTL_MS
    const rawDismissedList = (typeof sid === 'string' && sid !== '' ? (recentDismissedKeysBySession.get(sid) ?? []) : [])
    const localDismissedKeys = new Set(
      rawDismissedList
        .filter((e) => e && typeof e.key === 'string' && typeof e.at === 'number' && e.at > dismissCutoff)
        .map((e) => e.key),
    )
    const hasPassPhase = ctx.turnStats?.testRuns > 0 && !needsTest && !hasError
    const errClass = ctx.contextEntities?.errorClass ?? ''
    const hasConflictPhase = detectConflictPhase(finalAssistantText)
    const openLoopNormLocal = typeof ctx.openLoopTarget === 'string' && ctx.openLoopTarget.trim() !== '' ? normalizePhraseKey(ctx.openLoopTarget) : ''
    const hasStrongPhase = hasError || (needsTest && ctx.turnStats?.docsOnlyEdit !== true) || hasConflictPhase || ctx.assistantAskingHighImpact === true || (ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true)
    const habitOut = []
    if (config.habitSuggestions === true) {
      let habits = []
      if (Array.isArray(fullMessages)) {
        // H5: cache habit extraction per session across branchEpoch + rolling FNV-1a over ALL user messages.
        const msgCount = fullMessages.length
        const branchEpoch = request.anchor?.branchEpoch ?? ''
        let userHash = 0x811c9dc5
        let userCount = 0
        for (let i = 0; i < msgCount; i += 1) {
          const m = fullMessages[i]
          if (m?.role === 'user' && typeof m.text === 'string' && m.text.trim() !== '') {
            userCount += 1
            const t = m.text
            for (let j = 0; j < t.length; j += 1) {
              userHash ^= t.charCodeAt(j)
              userHash = Math.imul(userHash, 0x01000193)
            }
            userHash ^= 0xff
            userHash = Math.imul(userHash, 0x01000193)
          }
        }
        const userDigest = userHash >>> 0
        const cachedH = typeof sid === 'string' && sid !== '' ? habitCacheBySession.get(sid) : undefined
        if (
          cachedH !== undefined &&
          cachedH.branchEpoch === branchEpoch &&
          cachedH.msgCount === msgCount &&
          cachedH.userCount === userCount &&
          cachedH.userDigest === userDigest &&
          cachedH.minCount === config.habitMinCount &&
          cachedH.maxGraphemes === config.maxSuggestionGraphemes &&
          cachedH.lang === (ctx.conversationLanguage ?? '')
        ) {
          habits = cachedH.habits
        } else {
          const userTexts = fullMessages.filter((m) => m?.role === 'user' && typeof m.text === 'string' && m.text.trim() !== '').map((m) => m.text)
          habits = findHabitPhrases(userTexts, {
            maxGraphemes: config.maxSuggestionGraphemes,
            minCount: config.habitMinCount,
            maxPhrases: LOCAL_PHRASES_MAX * 3,
            splitLines: true,
            conversationLanguage: ctx.conversationLanguage,
          })
          if (typeof sid === 'string' && sid !== '') {
            habitCacheBySession.set(sid, {
              branchEpoch,
              msgCount,
              userCount,
              userDigest,
              minCount: config.habitMinCount,
              maxGraphemes: config.maxSuggestionGraphemes,
              lang: ctx.conversationLanguage ?? '',
              habits,
            })
          }
        }
      } else if (typeof contextReader.habitPhrases === 'function') {
        try {
          habits = await contextReader.habitPhrases(request.anchor, {
            maxGraphemes: config.maxSuggestionGraphemes,
            minCount: config.habitMinCount,
            maxPhrases: LOCAL_PHRASES_MAX,
            splitLines: true,
            conversationLanguage: ctx.conversationLanguage,
          })
        } catch {
          habits = []
        }
      }
      const habitList = Array.isArray(habits) ? habits : []
      const rankedHabits = habitList.length > 1
        ? habitList
            .map((text, idx) => {
              let score = BARE_ACK_HABIT_RE.test(String(text).trim()) ? -4 : 0
              if (needsTest && ctx.turnStats?.docsOnlyEdit !== true && VERIFY_PHASE_RE.test(text)) score += 3
              if (hasError && /(?:报错|日志|原因|排查|修复|\b(?:error|log|debug|fix|trace)\b)/iu.test(text)) score += 3
              if (errClass === 'type' && /(?:type|类型|tsc|ts\d{4}|mypy|pyright)/iu.test(text)) score += 3
              if (errClass === 'lint' && /(?:lint|eslint|ruff|prettier|biome|flake8|clippy|格式)/iu.test(text)) score += 3
              if (errClass === 'build' && /(?:build|构建|打包|vite|next|turbo|webpack|esbuild)/iu.test(text)) score += 3
              if (errClass === 'test' && /(?:test|测试|失败|单测|vitest|jest|pytest|mocha)/iu.test(text)) score += 3
              if (hasPassPhase && /(?:diff|review|pr\b|提交|总结|排查)/iu.test(text)) score += 2
              if (hasConflictPhase && /(?:status|conflict|冲突)/iu.test(text)) score += 3
              if (openLoopNormLocal !== '' && normalizePhraseKey(text).includes(openLoopNormLocal)) score += 2
              if (localDismissedKeys.size > 0 && localDismissedKeys.has(affinityKey(normalizePhraseKey(text)))) score -= 4
              score += affinityBoost(text)
              return { text, idx, score }
            })
            .sort((a, b) => b.score - a.score || a.idx - b.idx)
            .map((entry) => entry.text)
        : habitList
      for (const text of rankedHabits) habitOut.push(text)
    }
    const rawPinned = Array.isArray(config.pinnedPhrases) ? config.pinnedPhrases : []
    // Expand dynamic context-variable macros (`{cmd}`, `{file}`, `{error}`), silently skipping unresolved macros.
    // Macro-expanded phrases incorporate model/turn context entities, so tag them SOURCE_CONTEXT (strictly zero-send).
    const expandedPinned = []
    const macroExpandedTexts = new Set()
    for (const rawPhrase of rawPinned) {
      if (typeof rawPhrase !== 'string') continue
      const expanded = expandPinnedMacro(rawPhrase, ctx.contextEntities)
      if (expanded !== '') {
        expandedPinned.push(expanded)
        if (expanded !== rawPhrase) macroExpandedTexts.add(expanded)
      }
    }
    // Language-, workflow-, affinity-, and dismissal-aware pinned phrase reranking (preserves user order in Chinese chats so English CLI pins like `npm run check` stay in place).
    const lang = ctx.conversationLanguage === 'en' ? 'en' : ctx.conversationLanguage === 'zh' ? 'zh' : ''
    const rankedPinned = expandedPinned.length > 1 && (lang === 'en' || needsTest || hasError || errClass !== '' || hasPassPhase || hasConflictPhase || openLoopNormLocal !== '' || localDismissedKeys.size > 0 || recentAcceptedByHash.size > 0)
      ? expandedPinned
          .map((text, idx) => {
            if (typeof text !== 'string') return { text, idx, score: -100 }
            const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(text)
            let score = 0
            if (lang === 'en') score += hasCjk ? -2 : 2
            if (needsTest && ctx.turnStats?.docsOnlyEdit !== true && VERIFY_PHASE_RE.test(text)) score += 3
            if (hasError && /(?:报错|日志|原因|排查|修复|\b(?:error|log|debug|fix|trace)\b)/iu.test(text)) score += 3
            if (errClass === 'type' && /(?:type|类型|tsc|ts\d{4}|mypy|pyright)/iu.test(text)) score += 3
            if (errClass === 'lint' && /(?:lint|eslint|ruff|prettier|biome|flake8|clippy|格式)/iu.test(text)) score += 3
            if (errClass === 'build' && /(?:build|构建|打包|vite|next|turbo|webpack|esbuild)/iu.test(text)) score += 3
            if (errClass === 'test' && /(?:test|测试|失败|单测|vitest|jest|pytest|mocha)/iu.test(text)) score += 3
            if (hasPassPhase && /(?:diff|review|pr\b|提交|总结)/iu.test(text)) score += 2
            if (hasConflictPhase && /(?:status|conflict|冲突)/iu.test(text)) score += 3
            if (openLoopNormLocal !== '' && normalizePhraseKey(text).includes(openLoopNormLocal)) score += 2
            if (localDismissedKeys.size > 0 && localDismissedKeys.has(affinityKey(normalizePhraseKey(text)))) score -= 4
            score += affinityBoost(text)
            return { text, idx, score }
          })
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .map((entry) => entry.text)
      : expandedPinned
    // Reserve 1–2 slots for strong-phase instant candidates or macro-expanded phrases so heavy pin/habit users still see context-aware zero-latency help.
    const instantCandidates = ctx.evidenceStatus === 'readable'
      ? buildInstantCandidates({
          constraints: ctx,
          turnStats: ctx.turnStats,
          entities: ctx.contextEntities,
          openLoopTarget: ctx.openLoopTarget ?? '',
          finalAssistantText,
          conversationLanguage: ctx.conversationLanguage,
          maxChars: config.maxSuggestionGraphemes,
          maxCount: 3,
        }).filter((text) => !(localDismissedKeys.size > 0 && localDismissedKeys.has(affinityKey(normalizePhraseKey(text)))))
      : []
    if (instantCandidates.length > 1 && recentAcceptedByHash.size > 0) {
      instantCandidates.sort((a, b) => affinityBoost(b) - affinityBoost(a))
    }
    const macroList = rankedPinned.filter((t) => macroExpandedTexts.has(t))
    const regularPinned = rankedPinned.filter((t) => !macroExpandedTexts.has(t))
    const reqIntentLocal = typeof request?.intent === 'string' ? request.intent : ''
    if (reqIntentLocal !== '') {
      const sortByIntent = (arr) => arr.sort((a, b) => {
        const bT = String(b).trim()
        const aT = String(a).trim()
        return intentScoreDelta(reqIntentLocal, b, BARE_GENERIC_RE.test(bT) || BARE_ACK_HABIT_RE.test(bT)) - intentScoreDelta(reqIntentLocal, a, BARE_GENERIC_RE.test(aT) || BARE_ACK_HABIT_RE.test(aT))
      })
      if (instantCandidates.length > 1) sortByIntent(instantCandidates)
      if (macroList.length > 1) sortByIntent(macroList)
      if (habitOut.length > 1) sortByIntent(habitOut)
      if (regularPinned.length > 1) sortByIntent(regularPinned)
    }
    const reservedCount = hasStrongPhase ? Math.min(2, instantCandidates.length + macroList.length) : (macroList.length > 0 ? 1 : 0)
    const userBudget = Math.max(1, LOCAL_PHRASES_MAX - reservedCount)
    const macroCap = hasStrongPhase && instantCandidates.length > 0 ? Math.min(1, macroList.length) : Math.min(2, macroList.length)
    let addedMacros = 0
    for (let mi = 0; mi < macroList.length && addedMacros < macroCap; mi += 1) {
      const prevLen = out.length
      add(macroList[mi], SOURCE_CONTEXT)
      if (out.length > prevLen) addedMacros += 1
    }
    let userAdded = 0
    for (const text of habitOut) {
      if (userAdded >= userBudget) break
      const prevLen = out.length
      add(text, SOURCE_HABIT)
      if (out.length > prevLen) userAdded += 1
    }
    for (const text of regularPinned) {
      if (userAdded >= userBudget) break
      const prevLen = out.length
      add(text, SOURCE_PINNED)
      if (out.length > prevLen) userAdded += 1
    }
    for (const text of instantCandidates) add(text, SOURCE_CONTEXT)
    for (const text of macroList) add(text, SOURCE_CONTEXT)
    for (const text of habitOut) add(text, SOURCE_HABIT)
    for (const text of regularPinned) add(text, SOURCE_PINNED)
    return out
  }

  /**
   * 手动预测、模型没有给出建议时的回退：只含本机短语的 offer（`fallback: true`，
   * `text` 是第一条短语）。没有合乎 N02/N19 限制的安全短语时返回 null。
   * 这里不调用模型、不碰账本，所以不占用次数也不计入每日额度。
   */
  async function localFallback(request, result, staleReason, filterContext, fullMessages) {
    if (request.trigger !== 'manual' || !fallbackEligible(result)) return null
    const local = await localPhrases(request, [], filterContext, fullMessages)
    if (local.length === 0 || staleReason() !== '') return null
    diagnostics.count('localFallbacks')
    diagnostics.record('local-fallback', { phrases: local.length, modelResult: result.kind, reason: sanitizeReasonCode(result.reason ?? '') })
    return {
      kind: RESULT_OFFER,
      suggestionId: randomId(),
      text: local[0].text,
      expiresAt: now() + OFFER_TTL_MS,
      local,
      fallback: true,
      // Why the model gave nothing (for the results log; the page may ignore it).
      modelReason: typeof result.reason === 'string' ? result.reason : '',
    }
  }

  /**
   * 生产任务主体：权威上下文 → 预算/派发账本 → 辅助模型 → 解析。
   * 返回 {kind:'offer',text,meta} | {kind:'abstain',reason} | {kind:'unavailable',reason}。
   * `spend.called` 在真正向模型（或离线测试建议）发出调用时置为 true；调用没有发出
   * （流开始前就失败）时再置回 false。调用方据此决定这一次是否占用本回合的预测机会。
   */
  async function runProduction(request, signal, verification, staleReason, setMeta, spend, production) {
    const config = effective.config
    const dispatchKey = dispatchKeyFor(request)
    const timeoutController = new AbortController()
    const timeoutSignal = timeoutController.signal
    const timeoutMs = Number.isFinite(Number(config.timeoutMs)) && Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : DEFAULT_CONFIG.timeoutMs
    const timeoutHandle = setTimeout(() => { timeoutController.abort() }, timeoutMs)
    const combinedSignal = signal === undefined || signal === null
      ? timeoutSignal
      : AbortSignal.any([signal, timeoutSignal])
    try {
      return await runProductionBody(request, signal, verification, staleReason, setMeta, spend, production, config, dispatchKey, timeoutSignal, combinedSignal)
    } finally {
      clearTimeout(timeoutHandle)
    }
  }

  async function runProductionBody(request, signal, verification, staleReason, setMeta, spend, production, config, dispatchKey, timeoutSignal, combinedSignal) {
    const invalidated = () => (signal?.aborted ? 'cancelled' : staleReason())
    let reason = invalidated()
    if (reason) return { kind: RESULT_STALE, reason }
    // B01: 补发窗口以 Host 观察到的 turn/end 时间为准（与客户端缓存无关）。
    // 手动触发不受这个窗口限制：用户可以回到一个较早结束的回合主动要一条建议。
    if (request.trigger !== 'manual' && verification !== null && verification !== undefined && typeof verification.completedAt === 'number' && verification.completedAt > 0) {
      const windowMs = Number.isFinite(config.autoWindowMinutes) && config.autoWindowMinutes > 0 ? config.autoWindowMinutes * 60 * 1000 : COMPLETION_RESEND_WINDOW_MS
      if (now() - verification.completedAt > windowMs) {
        diagnostics.count('stale')
        diagnostics.record('stale', { reason: 'completion-too-old' })
        return { kind: RESULT_STALE, reason: 'completion-too-old' }
      }
    }
    diagnostics.count('attempts')
    if (ledger !== null) {
      await ledger.ensureLoaded?.()
      if (!isFixedTestMode(config) && ledger.snapshot?.()?.modelPaused === true) {
        diagnostics.count('ledgerFailures')
        diagnostics.record('ledger-paused', { trigger: request.trigger })
        return { kind: RESULT_UNAVAILABLE, reason: 'ledger-paused' }
      }
      const already = ledger.hasDispatch(dispatchKey)
      if (already) {
        diagnostics.count('duplicateDispatches')
        return { kind: 'abstain', reason: 'already-dispatched' }
      }
    }
    // 第一条建议总是来自模型：常说的话和固定短语不再代替模型调用，而是在结果
    // 出来之后作为本机短语接在模型候选后面（见 localPhrases / localFallback）。
    if (isFixedTestMode(config)) {
      // 离线测试建议代替模型：按一次调用计，和真实模型路径一样占用本回合的次数。
      spend.called = true
      diagnostics.count('providerCalls')
      const fixedStarted = Date.now()
      const fixed = await produceFixedSuggestion({ config, now: now(), signal })
      if (fixed.kind === 'offer') {
        diagnostics.count('offers')
        setMeta({ route: { provider: FIXED_TEST_PROVIDER }, latencyMs: Date.now() - fixedStarted })
        return { kind: 'offer', text: fixed.text, meta: { provider: FIXED_TEST_PROVIDER } }
      }
      diagnostics.count('abstains')
      if (fixed.reason === 'cancelled') return { kind: 'unavailable', reason: 'cancelled' }
      return fixed
    }
    const started = Date.now()
    const strat = activeStrategy(config)
    const candidateCount = config.multiCandidates === true && request.trigger === 'manual' ? candidateLimit(config) : 1
    const promptOptions = {
      candidates: candidateCount,
      variant: strat.promptVariant,
      maxChars: strat.maxPromptChars,
    }
    const basePromptOptions = {
      candidates: 1,
      variant: strat.promptVariant,
      maxChars: strat.maxPromptChars,
    }
    const longOutputFloor = (Number(config.maxSuggestionGraphemes) || 60) > 60
      ? Math.min(512, Math.ceil((Number(config.maxSuggestionGraphemes) || 60) * 1.6))
      : 0
    const baseOutputCap = Math.max(Number(config.maxOutputTokens) || 0, longOutputFloor)
    const callConfig = candidateCount > 1
      ? { ...config, maxOutputTokens: Math.max(baseOutputCap, MULTI_CANDIDATE_OUTPUT_TOKENS, candidateCount * OUTPUT_TOKENS_PER_CANDIDATE) }
      : baseOutputCap !== (Number(config.maxOutputTokens) || 0)
        ? { ...config, maxOutputTokens: baseOutputCap }
        : config
    // Check zero-LLM speculative turn/end pre-warm cache (or join an in-flight pre-warm for the exact same anchor).
    const prewarmStrategyKey = prewarmStrategyKeyFor(config, revision)
    let prewarmHit = prewarmCache.get(request.anchor.sessionId) ?? null
    if (
      prewarmHit !== null &&
      (prewarmHit.branchEpoch !== request.anchor.branchEpoch ||
        prewarmHit.turnId !== request.anchor.turnId ||
        prewarmHit.completedEventSeq !== request.anchor.completedEventSeq ||
        prewarmHit.strategyKey !== prewarmStrategyKey ||
        prewarmHit.expiresAt <= now())
    ) {
      prewarmHit = null
    }
    let prewarmPrepPromise = null
    let prewarmPrepRouteKey = ''
    if (prewarmHit === null) {
      const inflightPrewarm = prewarmInflight.get(request.anchor.sessionId)
      if (
        inflightPrewarm !== undefined &&
        inflightPrewarm.branchEpoch === request.anchor.branchEpoch &&
        inflightPrewarm.turnId === request.anchor.turnId &&
        inflightPrewarm.completedEventSeq === request.anchor.completedEventSeq &&
        inflightPrewarm.strategyKey === prewarmStrategyKey
      ) {
        let onAbort
        const joinedCtx = await Promise.race([
          inflightPrewarm.contextPromise,
          new Promise((resolve) => {
            if (combinedSignal?.aborted) { resolve(null); return }
            onAbort = () => resolve(null)
            combinedSignal?.addEventListener('abort', onAbort, { once: true })
          }),
        ]).finally(() => {
          if (onAbort !== undefined) combinedSignal?.removeEventListener('abort', onAbort)
        })
        if (joinedCtx !== null && joinedCtx.expiresAt > now() && verification.isCurrent()) {
          prewarmHit = {
            context: joinedCtx.context,
            preparedHandle: null,
            route: null,
            modelWindow: 0,
            maxOutputTokens: inflightPrewarm.maxOutputTokens,
          }
          if (inflightPrewarm.maxOutputTokens === callConfig.maxOutputTokens) {
            prewarmPrepPromise = inflightPrewarm.prepPromise
            prewarmPrepRouteKey = inflightPrewarm.prepRouteKey ?? ''
          }
        }
      }
    }
    if (timeoutSignal?.aborted && !signal?.aborted) {
      diagnostics.count('unavailable')
      diagnostics.record('context-timeout', { elapsedMs: Date.now() - started })
      return { kind: 'unavailable', reason: 'timeout' }
    }
    reason = invalidated()
    if (reason) return { kind: RESULT_STALE, reason }
    // Overlap route prepareOnly() with contextReader.read() for BOTH fixed mode AND live session mode
    // (skipping synthetic `deepseek-chat-export`), using a child AbortController so abandoned prep aborts cleanly.
    let eagerPrep = null
    let eagerRouteKey = ''
    let eagerAbort = null
    const abortEager = () => {
      if (eagerAbort !== null && !eagerAbort.signal.aborted) {
        try { eagerAbort.abort() } catch { /* ignore */ }
      }
    }
    let context
    if (prewarmHit !== null && verification.isCurrent()) {
      context = prewarmHit.context
      diagnostics.count('prewarmHits')
    } else {
      if (typeof modelProvider.prepareOnly === 'function') {
        let hintSelection
        if (config.modelMode === 'session') {
          try {
            const liveSess = getSession(request.anchor.sessionId)
            const reqCtx = typeof liveSess?.requestContext === 'function' ? liveSess.requestContext() : null
            const p = reqCtx?.provider ?? reqCtx?.modelSelection?.provider
            const m = reqCtx?.model ?? reqCtx?.modelSelection?.model
            if (typeof p === 'string' && p !== '' && p !== 'deepseek-chat-export' && typeof m === 'string' && m !== '') {
              hintSelection = { provider: p, model: m }
            }
          } catch { /* fallback to post-read resolve */ }
        }
        if (config.modelMode === 'fixed' || hintSelection !== undefined) {
          const earlyRoute = modelProvider.resolveRoute(config, hintSelection)
          if (earlyRoute.ok === true) {
            eagerRouteKey = `${earlyRoute.provider}\u0000${earlyRoute.model}\u0000${earlyRoute.reasoningEffort ?? ''}`
            eagerAbort = new AbortController()
            const eagerSignal = combinedSignal === undefined ? eagerAbort.signal : AbortSignal.any([combinedSignal, eagerAbort.signal])
            eagerPrep = Promise.resolve(
              modelProvider.prepareOnly({
                route: earlyRoute,
                sessionSelection: hintSelection,
                config: callConfig,
                signal: eagerSignal,
                allowFallback: false,
              }),
            ).catch(() => null)
          }
        }
      }
      // 1) 权威上下文（受统一 timeoutMs 保护，避免卡死并发槽）。
      context = await contextReader.read(request.anchor, config, verification, combinedSignal, {
        trimStrategy: strat.trimStrategy,
        promptOptions: basePromptOptions,
        turnFactsMode: strat.turnFactsMode,
      })
      if (context?.ok === true && verification.isCurrent() && !invalidated()) {
        const tsNow = now()
        prewarmCache.delete(request.anchor.sessionId)
        prewarmCache.set(request.anchor.sessionId, {
          sessionId: request.anchor.sessionId,
          branchEpoch: request.anchor.branchEpoch,
          turnId: request.anchor.turnId,
          completedEventSeq: request.anchor.completedEventSeq,
          revision,
          strategyKey: prewarmStrategyKey,
          maxOutputTokens: callConfig.maxOutputTokens,
          context,
          preparedHandle: null,
          route: null,
          modelWindow: 0,
          handleExpiresAt: 0,
          expiresAt: tsNow + PREWARM_CONTEXT_TTL_MS,
        })
        while (prewarmCache.size > MAX_PREWARM_ENTRIES) {
          prewarmCache.delete(prewarmCache.keys().next().value)
        }
        ensureIdleSweep()
      }
    }
    if (timeoutSignal?.aborted && !signal?.aborted) {
      abortEager()
      diagnostics.count('unavailable')
      diagnostics.record('context-timeout', { elapsedMs: Date.now() - started })
      return { kind: 'unavailable', reason: 'timeout' }
    }
    reason = invalidated()
    if (reason) {
      abortEager()
      return { kind: RESULT_STALE, reason }
    }
    if (context.ok !== true) {
      abortEager()
      diagnostics.count('contextFailures')
      diagnostics.record('context-abstain', { reason: context.reason })
      return { kind: 'abstain', reason: context.reason }
    }
    diagnostics.count('contextBuilds')
    if (context.prefixCacheMode === 'same-turn-hit' || context.prefixCacheMode === 'append-hit') {
      diagnostics.count('excerptPrefixHits')
    }
    diagnostics.record('context-built', {
      source: context.source,
      messages: context.messages.length,
      codePoints: context.codePoints,
      estimatedTokens: context.estimatedTokens,
      truncated: context.truncated,
      hardCapped: context.hardCapped === true ? true : undefined,
      overBudget: context.overBudget === true ? true : undefined,
      redactions: context.redactions,
      prefixCacheMode: context.prefixCacheMode && context.prefixCacheMode !== 'off' ? context.prefixCacheMode : undefined,
      prefixReuseRatio: typeof context.prefixReuseRatio === 'number' && context.prefixReuseRatio > 0 ? context.prefixReuseRatio : undefined,
    })
    // 2) 路由锁定 + 完整预算终检（N05 / N08：预留前获取最终路由与真实模板/手动历史开销）。
    // Re-read live session selection unconditionally (both session AND fixed modes, so fixed-mode fallback-session also sees live model switches).
    let liveSelection = context.modelSelection
    try {
      const liveSess = getSession(request.anchor.sessionId)
      const reqCtx = typeof liveSess?.requestContext === 'function' ? liveSess.requestContext() : null
      const p = reqCtx?.provider ?? reqCtx?.modelSelection?.provider
      const m = reqCtx?.model ?? reqCtx?.modelSelection?.model
      if (typeof p === 'string' && p !== '' && p !== 'deepseek-chat-export' && typeof m === 'string' && m !== '') {
        liveSelection = { provider: p, model: m }
      }
    } catch { /* keep context.modelSelection */ }
    const resolvedRoute = modelProvider.resolveRoute(config, liveSelection)
    if (resolvedRoute.ok !== true) {
      abortEager()
      diagnostics.count('unavailable')
      return { kind: 'unavailable', reason: resolvedRoute.reason }
    }
    const resolvedRouteKey = `${resolvedRoute.provider}\u0000${resolvedRoute.model}\u0000${resolvedRoute.reasoningEffort ?? ''}`
    // Pre-reservation route prepare (no generation / no side effects): locks final route, endpoint & contextWindow FIRST!
    let preparedHandle = null
    let route = resolvedRoute
    let modelWindow = 0
    const prewarmRouteMatches = (candRoute) =>
      candRoute != null &&
      candRoute.source !== 'fallback-session' &&
      candRoute.provider === resolvedRoute.provider &&
      candRoute.model === resolvedRoute.model &&
      candRoute.source === resolvedRoute.source
    if (typeof modelProvider.prepareOnly === 'function') {
      if (
        prewarmPrepPromise !== null &&
        prewarmHit !== null &&
        prewarmHit.preparedHandle === null &&
        prewarmPrepRouteKey === resolvedRouteKey
      ) {
        let onPrepAbort
        const joinedPrep = await Promise.race([
          prewarmPrepPromise,
          new Promise((resolve) => {
            if (combinedSignal?.aborted) { resolve(null); return }
            onPrepAbort = () => resolve(null)
            combinedSignal?.addEventListener('abort', onPrepAbort, { once: true })
          }),
        ]).finally(() => {
          if (onPrepAbort !== undefined) combinedSignal?.removeEventListener('abort', onPrepAbort)
        })
        if (timeoutSignal?.aborted && !signal?.aborted) {
          abortEager()
          diagnostics.count('unavailable')
          return { kind: 'unavailable', reason: 'timeout' }
        }
        if (joinedPrep !== null && joinedPrep.maxOutputTokens === callConfig.maxOutputTokens && prewarmRouteMatches(joinedPrep.route)) {
          prewarmHit = { ...prewarmHit, ...joinedPrep }
        }
      }
      if (
        prewarmHit !== null &&
        prewarmHit.preparedHandle?.ok === true &&
        (prewarmHit.handleExpiresAt ?? 0) > now() &&
        prewarmHit.maxOutputTokens === callConfig.maxOutputTokens &&
        prewarmRouteMatches(prewarmHit.route)
      ) {
        preparedHandle = prewarmHit.preparedHandle
        route = prewarmHit.route
        modelWindow = prewarmHit.modelWindow
      } else {
        let prep = null
        if (eagerPrep !== null && eagerRouteKey === resolvedRouteKey) {
          prep = await eagerPrep
        } else {
          abortEager()
        }
        const shouldRetryFallback = prep === null || (prep.ok !== true && prep.fallbackEligible === true && resolvedRoute.source === 'fixed')
        if (shouldRetryFallback) {
          prep = await modelProvider.prepareOnly({
            route: resolvedRoute,
            sessionSelection: liveSelection,
            config: callConfig,
            signal: combinedSignal,
            allowFallback: true,
            fallbackOnly: prep?.fallbackEligible === true,
            primaryErrorReason: prep?.reason,
          })
        }
        if (timeoutSignal?.aborted && !signal?.aborted) {
          diagnostics.count('unavailable')
          return { kind: 'unavailable', reason: 'timeout' }
        }
        if (!prep.ok) {
          diagnostics.count('unavailable')
          return { kind: 'unavailable', reason: prep.reason }
        }
        preparedHandle = prep
        route = prep.route
        if (Number.isFinite(prep.modelInfo?.contextWindow) && prep.modelInfo.contextWindow > 0) {
          modelWindow = prep.modelInfo.contextWindow
        }
      }
    }
    reason = invalidated()
    if (reason) return { kind: RESULT_STALE, reason }
    // “换一条”：仅取同一回合内仍未过期且宿主仍认可有效的模型候选（N04 / N18 / R10 / R44）。
    const conversationLanguage = context.conversationLanguage === 'en' ? 'en' : 'zh'
    const langBasePromptOptions = { ...basePromptOptions, conversationLanguage }
    const earlier = request.trigger === 'manual' ? validOfferedTexts(turnKeyFor(request)) : []
    // Keep system prompt byte-invariant across auto & manual/multi-candidate calls for KV-cache hits;
    // carry multi-candidate JSON schema override in manualSuffix instead.
    const manualSuffix = request.trigger === 'manual'
      ? buildManualSuffix(earlier, { candidates: candidateCount, formatOverride: candidateCount > 1, conversationLanguage, intent: request.intent })
      : ''
    const effectiveMaxOutput = Math.max(1, Number(preparedHandle?.config?.maxTokens ?? callConfig.maxOutputTokens) || 256)
    const targetInputTokens = Number(config.targetInputTokens) > 0 ? Number(config.targetInputTokens) : 0
    // §05 Main-session prefix path (auto & manual, strictly pre-dispatch checked, zero post-dispatch fallback retries).
    // Cold-cache cap uses modelWindow & remaining daily budget headroom (subtracting both used AND reserved tokens).
    const dailyLimit = Number(config.dailyTokenBudget) > 0 ? Number(config.dailyTokenBudget) : 0
    let dailyUsed = 0
    if (ledger !== null && typeof ledger.usedTokensToday === 'function') {
      dailyUsed = Math.max(0, Number(ledger.usedTokensToday()) || 0)
    } else if (ledger !== null && typeof ledger.snapshot === 'function') {
      const ledgerSnap = ledger.snapshot()
      dailyUsed = Number.isFinite(Number(ledgerSnap?.usedTokens))
        ? Number(ledgerSnap.usedTokens)
        : (Number(ledgerSnap?.measuredTokens) || 0) + (Number(ledgerSnap?.estimatedTokens) || 0) + (Number(ledgerSnap?.reservedTokens) || 0)
    }
    const remainingBudgetCap = dailyLimit > 0 ? Math.max(0, dailyLimit - dailyUsed - effectiveMaxOutput) : 32000
    const mainPrefixCap = Math.min(
      modelWindow > 0 ? Math.max(1000, modelWindow - effectiveMaxOutput) : 64000,
      Math.max(targetInputTokens, 32000),
      dailyLimit > 0 ? Math.max(targetInputTokens, Math.floor(dailyLimit * 0.5)) : 32000,
      remainingBudgetCap,
    )
    let mainPrefixReq = null
    if (strat.mainPrefixEnabled) {
      if (mainPrefixCap <= 0) {
        diagnostics.count('mainPrefixFallbacks')
        diagnostics.record('main-prefix-fallback', { reason: 'prefix-ineligible:daily-budget-headroom' })
      } else {
        const expectedFinalText = Array.isArray(context.fullMessages) ? (context.fullMessages.at(-1)?.text ?? '') : (context.messages.at(-1)?.text ?? '')
        const mp = buildMainPrefixRequest({
          session: getSession(request.anchor.sessionId),
          anchor: request.anchor,
          verification,
          route,
          config,
          capabilities: getHostCapabilities(request.anchor.sessionId),
          sessionLogExcluded: isSessionLogExcluded(),
          dataAuthorized: strat.mainPrefixDataAuthorized,
          maxPromptChars: strat.maxPromptChars,
          candidates: candidateCount,
          trigger: request.trigger,
          earlier,
          maxPrefixTokens: mainPrefixCap,
          expectedFinalText,
          conversationLanguage,
          activeConstraints: context.activeRestrictionsText ?? '',
          stateCue: context.stateCue ?? '',
          intent: request.intent,
          predReasoningEffort: preparedHandle?.config?.reasoningEffort,
        })
        if (mp.ok) {
          mainPrefixReq = mp.request
          diagnostics.count('mainPrefixHits')
          diagnostics.record('main-prefix-selected', {
            estimatedInputTokens: mp.request.estimatedInputTokens,
            finalAnswerCount: mp.request.finalAnswerCount,
            trigger: request.trigger,
          })
        } else {
          diagnostics.count('mainPrefixFallbacks')
          diagnostics.record('main-prefix-fallback', { reason: sanitizeReasonCode(mp.reason) })
        }
      }
    }
    let baseInput = context.input
    let activeManualSuffix = manualSuffix
    let input = request.trigger === 'manual' ? `${baseInput}${activeManualSuffix}` : baseInput
    const system = mainPrefixReq !== null ? mainPrefixReq.system : buildSystemPrompt(langBasePromptOptions)
    const actualSystemTokens = estimateTokens(buildSystemPrompt(langBasePromptOptions))
    let manualExtraTokens = estimateTokens(activeManualSuffix)
    let finalInputTokens = mainPrefixReq !== null
      ? mainPrefixReq.estimatedInputTokens
      : Math.max(Number(context.estimatedTokens) || 0, actualSystemTokens + estimateTokens(input) + 24)
    // Upgrade 1 (Prefix-Preserving Manual Fit): If manualSuffix pushed a fittable request over targetInputTokens,
    // first try capping `earlier` list to newest 3 items so the anchored transcript prefix stays 100% byte-identical (KV-cache hit)!
    if (mainPrefixReq === null && targetInputTokens > 0 && finalInputTokens > targetInputTokens && earlier.length > 3) {
      const compactSuffix = buildManualSuffix(earlier.slice(-3), { candidates: candidateCount, formatOverride: candidateCount > 1, conversationLanguage, intent: request.intent })
      const compactInput = `${baseInput}${compactSuffix}`
      const compactTokens = actualSystemTokens + estimateTokens(compactInput) + 24
      if (compactTokens < finalInputTokens) {
        activeManualSuffix = compactSuffix
        input = compactInput
        manualExtraTokens = estimateTokens(activeManualSuffix)
        finalInputTokens = compactTokens
      }
    }
    // N05: If manual suffix / multi-candidate template STILL exceeds targetInputTokens,
    // do ONE bounded local re-trim reserving the exact extra overhead (without raising user limits!).
    if (mainPrefixReq === null && targetInputTokens > 0 && finalInputTokens > targetInputTokens && manualExtraTokens > 0 && Array.isArray(context.fullMessages)) {
      const adjustedTarget = targetInputTokens - manualExtraTokens
      if (adjustedTarget >= 200) {
        const budgetScale = Math.max(
          1,
          Math.min(2.5, Math.max((Number(config.targetInputTokens) || 2000) / 2000, (Number(config.maxContextCodePoints) || 6000) / 6000)),
        )
        const retrimmed = trimMessages(context.fullMessages, {
          maxMessages: config.contextMessages,
          maxCodePoints: config.maxContextCodePoints,
          targetInputTokens: adjustedTarget,
          ...(budgetScale > 1 ? {
            recentUserChars: Math.round(600 * budgetScale),
            earlierUserChars: Math.round(300 * budgetScale),
            finalAssistantChars: Math.round(1200 * budgetScale),
            earlierAssistantChars: Math.round(600 * budgetScale),
          } : {}),
          turnFacts: context.turnFacts,
          conversationLanguage,
          strategy: strat.trimStrategy,
          promptOptions: langBasePromptOptions,
        })
        if (retrimmed.messages.length > 0 && retrimmed.messages.at(-1)?.role === 'assistant') {
          baseInput = retrimmed.input
          input = `${baseInput}${activeManualSuffix}`
          finalInputTokens = actualSystemTokens + estimateTokens(input) + 24
        }
      }
    }
    const overContextWindow = modelWindow > 0 && (finalInputTokens + effectiveMaxOutput > modelWindow)
    const activeInputLimit = mainPrefixReq !== null ? mainPrefixCap : targetInputTokens
    const finalOverBudget =
      (mainPrefixReq !== null && mainPrefixCap <= 0) ||
      (activeInputLimit > 0 && finalInputTokens > activeInputLimit) ||
      overContextWindow
    diagnostics.record('final-request', {
      trigger: request.trigger,
      candidates: candidateCount,
      estimatedInputTokens: finalInputTokens,
      targetInputTokens,
      overBudget: finalOverBudget ? true : undefined,
    })
    if (finalOverBudget) diagnostics.count('finalOverBudget')
    const estimate = {
      inputTokens: finalInputTokens,
      maxOutputTokens: effectiveMaxOutput,
    }
    // D01（用户决定 B2）：最终请求估算超过 targetInputTokens（或模型有效窗口）时零预留、零派发。
    if (finalOverBudget) {
      diagnostics.record('context-over-budget', {
        trigger: request.trigger,
        candidates: candidateCount,
        estimatedInputTokens: finalInputTokens,
        targetInputTokens,
      })
      diagnostics.count('abstains')
      return {
        kind: RESULT_ABSTAIN,
        reason: 'context-over-budget',
        filterContext: {
          ...(context.constraints ?? {}),
          finalAssistantText: context.messages.at(-1)?.text ?? '',
          conversationLanguage,
          turnStats: context.turnStats,
          contextEntities: context.contextEntities,
          openLoopTarget: context.openLoopTarget,
        },
        fullMessages: context.fullMessages,
      }
    }
    let reservation
    if (ledger !== null) {
      const reserve = await ledger.reserve({
        dispatchKey,
        estimate,
        trigger: request.trigger,
        // 本回合的调用次数和派发标记、预留在同一次写盘里记下，重启后仍然有效。
        turnKey: turnKeyFor(request),
        manualLimit: config.manualLimit,
        provider: route.provider,
        model: route.model,
        configRevision: revision,
      })
      if (reserve.ok !== true) {
        if (reserve.reason === 'turn-limit') {
          // 持久记录显示这一回合的次数已经用完（例如插件重启前用掉的）。
          diagnostics.count('stale')
          return { kind: RESULT_STALE, reason: 'already-requested' }
        }
        diagnostics.count('ledgerFailures')
        if (reserve.reason === 'already-dispatched') return { kind: 'abstain', reason: 'already-dispatched' }
        diagnostics.record('reserve-failed', { reason: reserve.reason })
        if (reserve.reason === 'daily-request-limit' || reserve.reason === 'daily-token-budget') {
          return { kind: 'unavailable', reason: reserve.reason, retryAfterMs: 60000 }
        }
        // 账本没写成（磁盘满、文件被占用）：没有调用模型，这次机会不算用掉（spend.called 仍为 false）。
        return { kind: 'unavailable', reason: reserve.reason }
      }
      diagnostics.count('reservations')
      reservation = reserve
    }
    if (timeoutSignal?.aborted && !signal?.aborted) {
      if (reservation) await ledger.settle({ ...reservation, dispatchKey, notDispatched: true }).catch(() => {})
      diagnostics.count('unavailable')
      return { kind: 'unavailable', reason: 'timeout' }
    }
    reason = invalidated()
    if (reason) {
      if (reservation) await ledger.settle({ ...reservation, dispatchKey, notDispatched: true }).catch(() => {})
      return { kind: RESULT_STALE, reason }
    }
    // 3) 一次辅助模型调用（超时由 runProduction 顶部建立的 combinedSignal 统一控制；不重试）。
    diagnostics.count('providerCalls')
    lastRoute = route
    spend.called = true
    // Once a model call is actually dispatched (auto OR manual), mark eligible for background keep-alive;
    // the exact cap (maxKeepAlive=2) is enforced AT DETACH TIME inside request-registry.js.
    if (production != null) {
      production.keepAliveOnLastWaiter = true
    }
    let outcome
    try {
      const allowMulti = !(strat.strictSingleField && request.trigger === 'auto' && candidateCount === 1)
      outcome = await modelProvider.produce(mainPrefixReq !== null
        ? {
            system: mainPrefixReq.system,
            messages: mainPrefixReq.messages,
            tools: mainPrefixReq.tools,
            sessionId: mainPrefixReq.sessionId,
            purpose: mainPrefixReq.purpose,
            allowFallback: false,
            allowMulti,
            config: callConfig,
            route,
            preparedHandle,
            signal: combinedSignal,
          }
        : {
            system,
            input,
            allowMulti,
            config: callConfig,
            route,
            preparedHandle,
            signal: combinedSignal,
          })
    } catch {
      outcome = { kind: 'unavailable', reason: 'provider-threw', finishKind: 'threw' }
    }
    // 流开始之前就失败（服务不可用、路由准备失败、已取消）：什么都没发给服务商，
    // 预留整笔退回、派发标记撤销，这次机会也还给本回合。其余情况按已知的用量结算，
    // 缺的部分估算（budget-ledger 的 chargeForCall），不当作零成本。
    const neverDispatched = outcome.dispatched === false
    if (neverDispatched) spend.called = false
    if (!neverDispatched) countUsage(outcome.usage)
    const elapsedMs = Date.now() - started
    const timedOut = timeoutSignal?.aborted === true && !signal?.aborted
    const effectiveOutcome = timedOut && outcome.kind !== 'raw'
      ? { ...outcome, kind: 'unavailable', reason: 'timeout' }
      : outcome
    const resolvedCallRoute = outcome.route !== undefined && outcome.route !== null
      ? { provider: outcome.route.provider, model: outcome.route.model, source: outcome.route.source }
      : neverDispatched ? undefined : { provider: route.provider, model: route.model, source: route.source }
    const callId = typeof outcome.callId === 'string' && outcome.callId !== ''
      ? outcome.callId
      : !neverDispatched ? `${dispatchKey}#${randomId()}` : ''
    // Record real-call accounting ONCE immediately after model finish (before slow disk ledger.settle),
    // independent of staleReason(), waiter exits, or whether a suggestionId is produced (R39, R40).
    if (!neverDispatched && results !== null && typeof results.recordCall === 'function') {
      try {
        void Promise.resolve(results.recordCall({
          callId,
          turnKey: turnKeyFor(request),
          trigger: request.trigger,
          route: resolvedCallRoute,
          plannedRoute: outcome.plannedRoute ?? { provider: route.provider, model: route.model },
          outcome: effectiveOutcome.kind,
          reason: sanitizeReasonCode(effectiveOutcome.reason ?? (effectiveOutcome.kind === 'raw' ? '' : effectiveOutcome.kind)),
          latencyMs: elapsedMs,
          usage: outcome.usage ?? null,
          partialUsage: outcome.partialUsage ?? null,
        })).catch(() => {})
      } catch {
        /* 统计记录失败不影响主路径 */
      }
    }
    if (reservation) {
      await ledger.settle(neverDispatched
        ? { ...reservation, dispatchKey, notDispatched: true }
        : {
            ...reservation,
            dispatchKey,
            usage: outcome.usage,
            partialUsage: outcome.partialUsage,
            finishKind: finishKindOf(outcome),
            observedOutputTokens: typeof outcome.observedOutputTokens === 'number'
              ? outcome.observedOutputTokens
              : typeof outcome.text === 'string' && outcome.text !== '' ? estimateTokens(outcome.text) : 0,
            reasoningRuledOut: typeof outcome.effort === 'string' && NO_REASONING_EFFORTS.has(outcome.effort),
            markUnknown: outcome.usage == null,
          },
      ).catch(() => {})
    }
    reason = invalidated()
    if (reason) return { kind: RESULT_STALE, reason }
    setMeta({
      // A call that ended without naming its route (timeout, error) still went to
      // the resolved one; the results log needs it to count the call's latency.
      callId: callId || undefined,
      route: resolvedCallRoute,
      usage: outcome.usage ?? null,
      latencyMs: elapsedMs,
    })
    if (outcome.kind === 'raw') {
      const actualRoute = outcome.route?.provider ? outcome.route : route
      const actualEffort = outcome.effort ?? ''
      lastRoute = { ...actualRoute, reasoningEffort: actualEffort }
      if (request.anchor?.sessionId) {
        lastRouteBySession.set(request.anchor.sessionId, { ...actualRoute, reasoningEffort: actualEffort })
      }
      recordRouteLatency(actualRoute, actualEffort, elapsedMs)
      diagnostics.record('model-finished', {
        finish: outcome.finishKind,
        elapsedMs,
        provider: outcome.route?.provider ?? route.provider,
        model: outcome.route?.model ?? route.model,
        effort: outcome.effort ?? 'default',
        usage: outcome.usage === undefined ? 'unknown' : 'reported',
      })
      // 单条自动在 strictSingleField 下严格要求 {"suggestion": ...}（N04/R37），主前缀模式允许干净整包 ```json 围栏解包；手动路径与多条候选走 parseCandidatesJson。
      let parsed
      if (strat.strictSingleField && request.trigger === 'auto' && candidateCount === 1) {
        const single = parsePredictionJson(outcome.text, { maxGraphemes: config.maxSuggestionGraphemes, allowFence: mainPrefixReq !== null })
        parsed = single.ok
          ? { ok: true, suggestions: single.suggestion === null ? [] : [single.suggestion] }
          : single
      } else {
        parsed = parseCandidatesJson(outcome.text, { maxGraphemes: config.maxSuggestionGraphemes, maxCandidates: candidateCount })
      }
      if (parsed.ok !== true) {
        diagnostics.count('outputRejects')
        diagnostics.record('output-reject', { reason: parsed.reason })
        return { kind: 'abstain', reason: `output-${parsed.reason}` }
      }
      // N02 / N12: 严格 JSON 之后结合当前回合用户限制与询问语境执行权限与语义过滤。
      const finalAssistantText = context.messages.length > 0 && context.messages[context.messages.length - 1].role === 'assistant'
        ? context.messages[context.messages.length - 1].text
        : ''
      const filterContext = {
        ...(context.constraints ?? { evidenceStatus: 'readable' }),
        finalAssistantText,
        conversationLanguage: context.conversationLanguage,
        turnStats: context.turnStats,
        contextEntities: context.contextEntities,
        openLoopTarget: context.openLoopTarget,
      }
      if (parsed.suggestions.length === 0) {
        diagnostics.record('model-abstained', { elapsedMs })
        return { kind: 'abstain', reason: 'model-abstained', filterContext, fullMessages: context.fullMessages }
      }
      let firstViolation = null
      const passed = []
      for (const candidate of parsed.suggestions) {
        const decision = classifyDisplayDecision(candidate, finalAssistantText, filterContext)
        if (decision.decision !== 'allow') {
          if (firstViolation === null) firstViolation = decision.reason || 'semantic-rejected'
          continue
        }
        passed.push(candidate)
      }
      if (passed.length === 0) {
        diagnostics.count('outputRejects')
        diagnostics.record('output-reject', { reason: `semantic-${firstViolation}` })
        return { kind: 'abstain', reason: `semantic-${firstViolation}`, filterContext, fullMessages: context.fullMessages }
      }
      // 明确的“换一条”（第 2、3 次手动）按规范化键去重（避免仅差标点/大小写的重复建议）。
      // 第一次手动不这样处理：之前那条可能是自动预测出来、用户根本没看到的。
      const earlierKeys = request.attempt > 0 ? new Set(earlier.map((t) => normalizePhraseKey(t))) : null
      const fresh = earlierKeys !== null
        ? passed.filter((candidate) => !earlierKeys.has(normalizePhraseKey(candidate)))
        : passed
      // Target-aware & filler-normalized intent-preserving dedup across multi-candidate outputs:
      // Preserves distinct target files/commands, opposite polarity, question vs imperative, distinct numbers/option labels,
      // while collapsing trivial Chinese filler rewrites ("跑下测试" vs "跑一下测试").
      const distinct = []
      const dedupMeta = []
      const extractMeta = (text) => {
        const trimmed = text.trim()
        const negated = NEG_POLARITY_RE.test(trimmed)
        const isQuestion = /[？?]$/u.test(trimmed)
        const targets = new Set()
        for (const m of trimmed.matchAll(/`([^`\n]+)`/gu)) targets.add(m[1].trim().toLowerCase())
        const unbackticked = trimmed.replace(/`/gu, '')
        for (const m of unbackticked.matchAll(/\b(?:npm|pnpm|yarn|bun|npx|pytest|cargo|go|git|node)\s+(?:run\s+)?[a-z0-9_.:/-]+(?:\s+[a-z0-9_.:/-]+)?/giu)) {
          targets.add(m[0].trim().toLowerCase())
        }
        for (const m of unbackticked.matchAll(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/gu)) targets.add(m[0].toLowerCase())
        for (const m of unbackticked.matchAll(/\b[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|json|mdx?|css|scss|html|ya?ml|toml|sh|sql|vue|svelte|c|cpp|h|rb|php|swift|kt|rst|txt)\b/giu)) targets.add(m[0].toLowerCase())
        const discTokens = new Set([
          ...(trimmed.toLowerCase().match(/(?:\d+|\b(?:tests?|lint|checks?|build|diff|status|log|commit|push|fix|repair|run|add|remove|clean|revert|rollback|rebase|pull|merge|deploy|release|typecheck|format|refactor|rename|delete|drop|install|upgrade|explain|summarize|compare|review|debug|inspect|retry|restart|split|extract)\b)/giu) ?? []).map((t) => LEAD_VERB_SYNONYMS[t] ?? t),
          ...(trimmed.match(/(?:权限|超时|端口|限流|类型|构建|测试|冲突|文档|配置)/gu) ?? []),
          ...(trimmed.match(/\b[A-Z]{2,8}\b/gu) ?? []).map((s) => s.toLowerCase()),
          ...(trimmed.match(/(?:(?:option|approach|plan|方案|选项)\s*[A-Da-d]\b|(?<![A-Za-z])[A-D](?![A-Za-z]))/gu) ?? []).map((s) => s.toLowerCase().replace(/\s+/gu, '')),
        ])
        const stripped = unbackticked
          .replace(/\b(?:npm|pnpm|yarn|bun|npx|pytest|cargo|go|git|node)\s+(?:run\s+)?[a-z0-9_.:/-]+(?:\s+[a-z0-9_.:/-]+)?/giu, ' ')
          .replace(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/gu, ' ')
          .replace(/\b[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|json|mdx?|css|scss|html|ya?ml|toml|sh|sql|vue|svelte|c|cpp|h|rb|php|swift|kt|rst|txt)\b/giu, ' ')
          .replace(/^(?:(?:请|帮我|麻烦|先|再)+|\b(?:please|can\s+you|could\s+you|help\s+me|let['’]?s|just|try\s+to|go\s+ahead\s+and)\s+)/iu, '')
          .replace(/(?:顺便|顺手|试着|尝试)/gu, '')
          .replace(/(?:一下|(?<=[看查跑试测改修发提推删等问写读做补核])下|(?<![下每这那哪])个|吧|[了啊呀呢哦哈嘛]+$)(?=[\u4e00-\u9fff\s]|$)/gu, '')
          .trim()
        const normalizedStripped = stripped
          .replace(/^(?:运行|执行)/u, '跑')
          .replace(/^(?:查看|检查)/u, '看')
          .replace(/^修复/u, '修')
          .replace(/^execute\b/iu, 'run')
          .replace(/^(?:inspect|view)\b/iu, 'check')
          .replace(/\b(?:the|a|an)\b/giu, ' ')
          .replace(/[ \t]+/gu, ' ')
          .trim()
        const rawLead2 = /^[\u4e00-\u9fff]{2}/u.exec(normalizedStripped)?.[0] ?? ''
        const rawLead = (rawLead2 !== '' && LEAD_VERB_SYNONYMS[rawLead2] !== undefined)
          ? rawLead2
          : (/^(?:[\u4e00-\u9fff]|[A-Za-z]{2,12})/u.exec(normalizedStripped)?.[0] ?? '').toLowerCase()
        const leadVerb = LEAD_VERB_SYNONYMS[rawLead] ?? rawLead
        const chars = Array.from(normalizePhraseKey(normalizedStripped || trimmed))
        const bigrams = new Set()
        if (chars.length < 2) {
          for (const ch of chars) bigrams.add(ch)
        } else {
          for (let i = 0; i < chars.length - 1; i += 1) bigrams.add(chars[i] + chars[i + 1])
        }
        return { negated, isQuestion, targets, discTokens, leadVerb, bigrams }
      }
      const sameTokenSet = (a, b) => {
        if (a.size !== b.size) return false
        for (const t of a) if (!b.has(t)) return false
        return true
      }
      for (const candidate of fresh) {
        const cur = extractMeta(candidate)
        let nearDup = false
        for (const prev of dedupMeta) {
          if (cur.negated !== prev.negated || cur.isQuestion !== prev.isQuestion) continue
          if (!sameTokenSet(cur.targets, prev.targets)) continue
          if (!sameTokenSet(cur.discTokens, prev.discTokens)) continue
          if (cur.leadVerb !== '' && prev.leadVerb !== '' && cur.leadVerb !== prev.leadVerb) continue
          if (cur.bigrams.size === 0 || prev.bigrams.size === 0) continue
          let inter = 0
          for (const bg of cur.bigrams) if (prev.bigrams.has(bg)) inter += 1
          if ((2 * inter) / (cur.bigrams.size + prev.bigrams.size) >= 0.78) {
            nearDup = true
            break
          }
        }
        if (!nearDup) {
          distinct.push(candidate)
          dedupMeta.push(cur)
        }
      }
      if (distinct.length === 0) {
        diagnostics.record('model-abstained', { elapsedMs, reason: 'repeated' })
        return { kind: 'abstain', reason: 'repeated-suggestion', filterContext, fullMessages: context.fullMessages }
      }
      // Tail-weighted, word-boundary grounded reranker + RAM-only in-session soft dismissal penalty (0 extra LLM calls).
      let ranked = distinct
      if (distinct.length > 1) {
        const extractEntities = (src) => {
          const out = new Set()
          for (const m of src.matchAll(/`([^`\n]{3,48})`/gu)) {
            const tok = m[1].trim().toLowerCase()
            if (!/^\d{1,4}$/u.test(tok) && !ENTITY_STOP.has(tok)) out.add(tok)
          }
          for (const m of src.matchAll(/\b([A-Za-z0-9_.-]+\.(?:[cm]?js|tsx?|py|go|rs|java|json|md|css|html|ya?ml))\b/giu)) {
            out.add(m[1].toLowerCase())
          }
          for (const m of src.matchAll(/\b(TS\d{4}|error\[E\d+\]|E\d{4})\b/gu)) {
            out.add(m[1].toLowerCase())
          }
          for (const m of src.matchAll(/\bFAIL\s+([A-Za-z0-9_./-]{3,48})/gu)) {
            out.add(m[1].toLowerCase())
            const base = m[1].split('/').pop()
            if (base && base.length >= 3) out.add(base.toLowerCase())
          }
          return out
        }
        const compileEntities = (rawSet) => {
          const compiled = []
          for (const ent of rawSet) {
            if (/^[a-z0-9_.-]+$/u.test(ent)) {
              const escaped = ent.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
              compiled.push({ ent, re: new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'u') })
            } else {
              compiled.push({ ent, re: null })
            }
          }
          return compiled
        }
        const tail400 = finalAssistantText.slice(-400)
        const tailEntities = compileEntities(extractEntities(tail400))
        const bodyEntities = compileEntities(extractEntities(finalAssistantText))
        const matchesEntity = (candLower, item) =>
          item.re !== null ? item.re.test(candLower) : candLower.includes(item.ent)
        const turnStats = context.turnStats
        const needsTest = turnStats?.inheritedDirty === true || turnStats?.dirtyAfterLastTest === true || (turnStats?.fileWrites > 0 && turnStats?.testRuns === 0)
        const hasError = turnStats?.inheritedError === true || turnStats?.lastErrorUnresolved === true
        const hasPassPhase = turnStats?.testRuns > 0 && !needsTest && !hasError
        const errClassR = context.contextEntities?.errorClass ?? ''
        const hasConflictPhase = detectConflictPhase(finalAssistantText)
        const openLoopNorm = typeof context.openLoopTarget === 'string' && context.openLoopTarget.trim() !== '' ? normalizePhraseKey(context.openLoopTarget) : ''
        const cutoffMs = now() - DISMISS_MEMORY_TTL_MS
        const rawDismissed = recentDismissedKeysBySession.get(request.anchor.sessionId) ?? []
        const activeDismissed = rawDismissed.filter((entry) => entry && typeof entry.key === 'string' && typeof entry.at === 'number' && entry.at > cutoffMs)
        if (activeDismissed.length !== rawDismissed.length) {
          if (activeDismissed.length === 0) recentDismissedKeysBySession.delete(request.anchor.sessionId)
          else recentDismissedKeysBySession.set(request.anchor.sessionId, activeDismissed)
        }
        const dismissedKeys = new Set(activeDismissed.map((entry) => entry.key))
        const groundWeights = distinct.map((cand) => {
          const lc = cand.toLowerCase()
          for (const ent of tailEntities) {
            if (matchesEntity(lc, ent)) return 1.6
          }
          for (const ent of bodyEntities) {
            if (matchesEntity(lc, ent)) return 0.9
          }
          return 0
        })
        const anyGrounded = groundWeights.some((w) => w > 0)
        const reqIntent = typeof request?.intent === 'string' ? request.intent : ''
        const scored = distinct
          .map((text, idx) => {
            let score = reqIntent !== '' ? Math.max(0, 1.5 - idx * 0.75) : Math.max(0, 3 - idx * 1.5)
            score += groundWeights[idx]
            if (needsTest && turnStats?.docsOnlyEdit !== true && VERIFY_PHASE_RE.test(text)) score += 1.5
            if (hasError && /(?:报错|日志|原因|排查|修复|修一下|\b(?:error|log|debug|fix|trace)\b)/iu.test(text)) score += 1.5
            if (errClassR === 'test' && /(?:test|测试|失败|单测|vitest|jest|pytest|mocha)/iu.test(text)) score += 1.2
            if (errClassR === 'type' && /(?:type|类型|tsc|ts\d{4}|mypy|pyright)/iu.test(text)) score += 1.2
            if (errClassR === 'lint' && /(?:lint|eslint|ruff|prettier|biome|flake8|clippy|格式)/iu.test(text)) score += 1.2
            if (errClassR === 'build' && /(?:build|构建|打包|vite|next|turbo|webpack|esbuild)/iu.test(text)) score += 1.2
            if (hasPassPhase && /(?:diff|review|pr\b|提交|总结)/iu.test(text)) score += 1.2
            if (hasConflictPhase && /(?:status|conflict|冲突)/iu.test(text)) score += 1.8
            if (openLoopNorm !== '' && normalizePhraseKey(text).includes(openLoopNorm)) score += 1.6
            const isBareGen = BARE_GENERIC_RE.test(text.trim())
            if ((needsTest || hasError || anyGrounded) && isBareGen) score -= 2.0
            if (dismissedKeys.size > 0 && dismissedKeys.has(affinityKey(normalizePhraseKey(text)))) score -= 4.0
            score += affinityBoost(text)
            const bucket = intentBucketOf(text)
            score += intentScoreDelta(reqIntent, text, (needsTest || hasError || anyGrounded) && isBareGen)
            return { text, idx, score, bucket }
          })
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
        // Lightweight MMR intent-bucket diversity when >= 3 candidates exist (waived on explicit matching reqIntent).
        if (scored.length >= 3) {
          const picked = [scored[0]]
          const rest = scored.slice(1)
          const usedBuckets = new Set([scored[0].bucket])
          while (rest.length > 0) {
            let bestPos = 0
            let bestEff = -Infinity
            for (let ri = 0; ri < rest.length; ri += 1) {
              const cand = rest[ri]
              const matchesReq = (reqIntent === 'verify' && cand.bucket === 'verify') || (reqIntent === 'explain' && cand.bucket === 'inspect') || (reqIntent === 'continue' && cand.bucket === 'action') || (reqIntent === 'shorter' && intentScoreDelta('shorter', cand.text, false) > 0)
              const divPenalty = !matchesReq && cand.bucket !== 'other' && usedBuckets.has(cand.bucket) ? 1.6 : 0
              const eff = cand.score - divPenalty
              if (eff > bestEff) {
                bestEff = eff
                bestPos = ri
              }
            }
            const chosen = rest.splice(bestPos, 1)[0]
            picked.push(chosen)
            usedBuckets.add(chosen.bucket)
          }
          ranked = picked.map((e) => e.text)
        } else {
          ranked = scored.map((e) => e.text)
        }
      }
      diagnostics.count('offers')
      return {
        kind: 'offer',
        text: ranked[0],
        alternatives: ranked.slice(1),
        filterContext,
        fullMessages: context.fullMessages,
        meta: { provider: outcome.route?.provider ?? route.provider, model: outcome.route?.model ?? route.model, effort: outcome.effort, elapsedMs },
      }
    }
    const failFilterContext = {
      ...(context.constraints ?? { evidenceStatus: 'readable' }),
      finalAssistantText: context.messages.at(-1)?.text ?? '',
      conversationLanguage,
      turnStats: context.turnStats,
      contextEntities: context.contextEntities,
      openLoopTarget: context.openLoopTarget,
    }
    if (effectiveOutcome.kind === 'abstain') {
      diagnostics.count('abstains')
      diagnostics.record('model-abstain', { reason: sanitizeReasonCode(effectiveOutcome.reason), elapsedMs })
      return { kind: 'abstain', reason: effectiveOutcome.reason, filterContext: failFilterContext, fullMessages: context.fullMessages }
    }
    diagnostics.count('unavailable')
    diagnostics.record('model-unavailable', { reason: sanitizeReasonCode(effectiveOutcome.reason), elapsedMs })
    return { kind: 'unavailable', reason: effectiveOutcome.reason, filterContext: failFilterContext, fullMessages: context.fullMessages }
  }

  /** 把生产任务结果落成协议 result（offer 需要 suggestionId/expiresAt）。 */
  function materialize(outcome) {
    if (outcome.kind === 'offer') {
      const alternatives = Array.isArray(outcome.alternatives) ? outcome.alternatives.filter((text) => typeof text === 'string' && text !== '' && text !== outcome.text) : []
      return {
        kind: RESULT_OFFER,
        suggestionId: randomId(),
        text: outcome.text,
        expiresAt: now() + OFFER_TTL_MS,
        ...(alternatives.length > 0 ? { alternatives } : {}),
      }
    }
    if (outcome.kind === 'unavailable') {
      return {
        kind: RESULT_UNAVAILABLE,
        reason: outcome.reason || 'unavailable',
        ...(typeof outcome.retryAfterMs === 'number' ? { retryAfterMs: outcome.retryAfterMs } : {}),
      }
    }
    return { kind: outcome.kind === RESULT_STALE ? RESULT_STALE : RESULT_ABSTAIN, reason: outcome.reason || 'abstained' }
  }

  /**
   * O01：每次请求写一行结果记录（不含正文）。失败只影响观测，不影响预测。
   * @param {{cached?: boolean}} [extra] - cached：结果来自缓存，这次请求没有经过生产任务。
   */
  function recordResult(result, request, dispatchKey, startedAt, meta, extra) {
    if (results === null) return
    const isOffer = result.kind === RESULT_OFFER
    const fallback = isOffer && result.fallback === true
    const suggestionId = isOffer && typeof result.suggestionId === 'string' ? result.suggestionId : ''
    if (suggestionId !== '') {
      recordedOfferIds.add(suggestionId)
      if (!fallback && !suggestionDispatches.has(suggestionId)) {
        suggestionDispatches.set(suggestionId, dispatchKey)
      }
    }
    try {
      void Promise.resolve(results.recordRequest({
        requestId: request.requestId,
        suggestionId,
        sessionId: request.anchor.sessionId,
        turnKey: turnKeyFor(request),
        trigger: request.trigger,
        outcome: isOffer ? 'offer' : result.kind,
        // A fallback offer keeps why the model gave nothing.
        reason: fallback ? (typeof result.modelReason === 'string' ? result.modelReason : '') : typeof result.reason === 'string' ? result.reason : '',
        // Model candidates and local phrases are kept apart: only the former are scored as the model's.
        text: isOffer && !fallback ? result.text : undefined,
        alternatives: isOffer && !fallback && Array.isArray(result.alternatives) ? result.alternatives : undefined,
        local: isOffer && Array.isArray(result.local) ? result.local : undefined,
        expiresAt: isOffer ? result.expiresAt : undefined,
        fallback,
        cached: extra?.cached === true,
        callId: extra?.cached === true ? undefined : meta?.callId,
        route: meta?.route,
        latencyMs: meta?.latencyMs ?? Math.max(0, Date.now() - startedAt),
        usage: meta?.usage ?? undefined,
        suggestionGraphemes: isOffer && !fallback && typeof result.text === 'string' ? Array.from(result.text).length : undefined,
      })).catch(() => {})
    } catch {
      /* 记录失败静默 */
    }
  }

  async function handlePredict(raw, signal) {
    pruneRequestMemory()
    const validation = validatePredictRequest(raw)
    if (!validation.ok) {
      diagnostics.count('requestsRejected')
      diagnostics.record('reject', { reason: 'bad-request' })
      return { status: 400, body: { ok: false, error: { code: 'bad-request', message: validation.error } } }
    }
    const request = validation.request
    const cacheOnly = raw?.cacheOnly === true
    const sessionId = request.anchor.sessionId
    if (typeof adapter.sessionManageable === 'function' && adapter.sessionKnown?.(sessionId) === true && adapter.sessionManageable(sessionId) === false) {
      return { status: 200, body: { ok: true, result: { kind: 'stale' } } }
    }
    const turn = sessionTurnIdentity(request.anchor)
    const initialState = sessionState.snapshot(sessionId, turn)
    const expected = request.sessionVersion
    // Ensure persistent ledger is loaded before consulting hasDispatch / turnCredit.
    if (ledger !== null && typeof ledger.ensureLoaded === 'function') {
      await ledger.ensureLoaded().catch(() => {})
    }
    // Requests from pre-synchronization clients remain usable until the
    // session first changes pause state. Every modern client supplies its generation.
    request.sessionVersion = initialState
    // 后台重启后，窗口不知道这一回合之前手动预测过几次，会从第 0 次重新数；
    // 但持久账本还记得，原样处理会回一个“已预测过”，用户白按一次。
    // 账本记得、内存里又没有对应结果或进行中的任务时，顺延到下一个没用过的次数。
    if (!cacheOnly && request.trigger === 'manual' && ledger !== null) {
      while (
        request.attempt < 9 &&
        cachedOffer(cacheKeyFor(request)) === undefined &&
        registry.findProduction(cacheKeyFor(request)) === undefined &&
        ledger.hasDispatch(dispatchKeyFor(request))
      ) {
        request.attempt += 1
      }
    }
    const requestStartedAt = Date.now()
    if (!cacheOnly) diagnostics.count('requestsReceived')
    const dispatchKey = dispatchKeyFor(request)
    /** 这条请求实际等到的那个生产任务的计量信息；没有经过生产任务时为空。 */
    let meta
    const respond = (result, extra) => {
      if (result.kind === RESULT_OFFER && !sessionState.registerOffer(result, sessionId, turn, initialState, request.anchor, revision)) {
        result = { kind: RESULT_UNAVAILABLE, reason: 'session-state-capacity' }
      }
      const offerId = result.kind === RESULT_OFFER && typeof result.suggestionId === 'string' ? result.suggestionId : ''
      const alreadyRecorded = offerId !== '' && recordedOfferIds.has(offerId)
      if (!alreadyRecorded) {
        const origin = offerId !== '' ? offerMetaById.get(offerId) : undefined
        if (origin !== undefined) {
          offerMetaById.delete(offerId)
          recordResult(result, origin.request, origin.dispatchKey, origin.startedAt, origin.meta, { cached: false })
        } else {
          recordResult(result, request, dispatchKey, requestStartedAt, meta, extra)
        }
      } else if (extra?.cached === true) {
        recordResult(result, request, dispatchKey, requestStartedAt, meta, extra)
      }
      const response = predictResponse(request, result)
      if (result.reason !== 'cancelled') remember(request.requestId, response)
      return { status: 200, body: response }
    }
    if (!effective.config.enabled) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_UNAVAILABLE, reason: 'disabled' }) }
      diagnostics.count('unavailable')
      return respond({ kind: RESULT_UNAVAILABLE, reason: 'disabled' })
    }
    if (request.expectedConfigRevision !== undefined && request.expectedConfigRevision !== revision) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_STALE, reason: 'config-changed' }) }
      diagnostics.count('stale')
      diagnostics.record('stale', { reason: 'config-changed' })
      return respond({ kind: RESULT_STALE, reason: 'config-changed' })
    }
    const sessionStaleReason = (forManual = false) => {
      const state = sessionState.snapshot(sessionId, turn)
      if (state.paused) return 'session-paused'
      if (state.terminal === 'accepted') return 'turn-accepted'
      if (state.terminal === 'dismissed' && request.trigger !== 'manual' && !forManual) return 'turn-dismissed'
      if (state.pauseRevision !== initialState.pauseRevision || state.turnRevision !== initialState.turnRevision) return 'session-state-changed'
      if (expected === undefined) return state.pauseRevision === 0 ? '' : 'session-state-changed'
      if (state.hostId !== expected.hostId || state.pauseRevision !== expected.pauseRevision || state.turnRevision !== expected.turnRevision) {
        return 'session-state-changed'
      }
      return ''
    }
    const initialBlock = sessionStaleReason(cacheOnly)
    if (initialBlock) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_STALE, reason: initialBlock }) }
      return respond({ kind: RESULT_STALE, reason: initialBlock })
    }
    const isReleased = () => signal?.aborted || releasedRequests.has(request.requestId)
    if (isReleased()) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_UNAVAILABLE, reason: 'cancelled' }) }
      return respond({ kind: RESULT_UNAVAILABLE, reason: 'cancelled' })
    }
    const requestRevision = revision
    const verification = await contextReader.verifyAnchor(request.anchor)
    if (!verification.ok) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_STALE, reason: verification.reason }) }
      diagnostics.count('stale')
      diagnostics.record('stale', { reason: verification.reason })
      return respond({ kind: RESULT_STALE, reason: verification.reason })
    }
    const resumedAt = sessionState.resumedAt(sessionId)
    if (!cacheOnly && request.trigger === 'auto' && resumedAt > 0 && (verification.completedAt ?? 0) <= resumedAt) {
      return respond({ kind: RESULT_STALE, reason: 'session-state-changed' })
    }
    const turnKey = turnKeyFor(request)
    const staleReason = (forManual = false) => {
      if (disposed || !effective.config.enabled || requestRevision !== revision) return 'config-changed'
      if (!verification.isCurrent()) return 'stale-context'
      return sessionStaleReason(forManual)
    }
    const before = staleReason(cacheOnly)
    if (before) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_STALE, reason: before }) }
      return respond({ kind: RESULT_STALE, reason: before })
    }
    if (isReleased()) {
      if (cacheOnly) return { status: 200, body: predictResponse(request, { kind: RESULT_UNAVAILABLE, reason: 'cancelled' }) }
      return respond({ kind: RESULT_UNAVAILABLE, reason: 'cancelled' })
    }
    const cacheKey = cacheKeyFor(request)
    if (cacheOnly) {
      // Clean zero-cost hydration path: probe manual attempts (newest first) BEFORE auto so a newer
      // manual offer/in-flight is never shadowed by an older auto offer, and never pollute events.jsonl
      // unless the offer has never been recorded yet (e.g. joined a live keep-alive production).
      const respondHydrated = (offerResult, prodOwner, prodMeta) => {
        if (offerResult.kind !== RESULT_OFFER) {
          return { status: 200, body: predictResponse(request, offerResult) }
        }
        if (!sessionState.registerOffer(offerResult, sessionId, turn, initialState, request.anchor, revision)) {
          return { status: 200, body: predictResponse(request, { kind: RESULT_UNAVAILABLE, reason: 'session-state-capacity' }) }
        }
        if (typeof offerResult.suggestionId === 'string' && offerResult.suggestionId !== '' && !recordedOfferIds.has(offerResult.suggestionId)) {
          const origin = offerMetaById.get(offerResult.suggestionId)
          if (origin !== undefined) offerMetaById.delete(offerResult.suggestionId)
          recordResult(
            offerResult,
            origin?.request ?? prodOwner?.request ?? request,
            origin?.dispatchKey ?? prodOwner?.dispatchKey ?? dispatchKey,
            origin?.startedAt ?? prodOwner?.startedAt ?? requestStartedAt,
            origin?.meta ?? prodMeta,
            { cached: false },
          )
        }
        diagnostics.count('cacheHits')
        return { status: 200, body: predictResponse(request, offerResult) }
      }
      // H1: fast-exit cacheOnly when both resultCache and active registry are empty.
      if (resultCache.size === 0 && registry.activeCount() === 0) {
        return { status: 200, body: predictResponse(request, { kind: RESULT_ABSTAIN, reason: 'cache-miss' }) }
      }
      // Probe full post-restart manual attempt range 0..9 (newest first, across default + intent steered offers) before auto.
      const currentTurnSnap = sessionState.snapshot(sessionId, turn)
      const autoAllowed = currentTurnSnap.terminal !== 'dismissed' &&
        sessionStaleReason(false) === '' &&
        !(resumedAt > 0 && (verification.completedAt ?? 0) <= resumedAt)
      if (resultCache.size > 0) {
        const indexedHit = lookupCachedOfferByAnchor(request.anchor, initialState, autoAllowed)
        if (indexedHit !== undefined) return respondHydrated(indexedHit.offer)
      }
      let activeProd = undefined
      if (registry.activeCount() > 0) {
        const maxProbe = 9
        const intentProbes = ['', ...PREDICT_INTENTS]
        outerProbe: for (let attempt = maxProbe; attempt >= 0; attempt -= 1) {
          for (const intent of intentProbes) {
            const manualProbe = { ...request, trigger: 'manual', attempt, ...(intent !== '' ? { intent } : {}) }
            const manualKey = cacheKeyFor(manualProbe)
            const manualActive = registry.findProduction(manualKey)
            if (manualActive !== undefined) {
              activeProd = manualActive
              break outerProbe
            }
          }
        }
        if (activeProd === undefined && autoAllowed) {
          const autoProbe = { ...request, trigger: 'auto', attempt: 0 }
          activeProd = registry.findProduction(cacheKeyFor(autoProbe))
        }
      }
      if (activeProd === undefined) {
        return { status: 200, body: predictResponse(request, { kind: RESULT_ABSTAIN, reason: 'cache-miss' }) }
      }
      const joined = await registry.attach(activeProd, request.requestId, signal, { passive: true, viewId: request.viewId })
      if (isReleased()) return { status: 200, body: predictResponse(request, { kind: RESULT_UNAVAILABLE, reason: 'cancelled' }) }
      const afterJoin = staleReason(activeProd.owner?.trigger === 'manual')
      if (afterJoin) return { status: 200, body: predictResponse(request, { kind: RESULT_STALE, reason: afterJoin }) }
      return respondHydrated(joined, activeProd.owner, activeProd.meta)
    }
    const remembered = requestMemory.get(request.requestId)?.response
    if (remembered?.configRevision === revision) {
      const oldAnchor = remembered.anchor
      if (
        oldAnchor.sessionId !== request.anchor.sessionId || oldAnchor.completedEventSeq !== request.anchor.completedEventSeq ||
        oldAnchor.turnId !== request.anchor.turnId || oldAnchor.branchEpoch !== request.anchor.branchEpoch ||
        oldAnchor.contextRevision !== request.anchor.contextRevision
      ) return operationError(OPERATION_PREDICT, 'request-id-reused', 'request id already belongs to a different anchor', 400)
      if (remembered.sessionVersion?.pauseRevision !== initialState.pauseRevision ||
        remembered.sessionVersion?.turnRevision !== initialState.turnRevision) {
        return respond({ kind: RESULT_STALE, reason: 'session-state-changed' })
      }
      if (
        remembered.result?.kind === RESULT_OFFER &&
        (remembered.result.expiresAt <= now() || (typeof remembered.result.suggestionId === 'string' && !offerStillValid(remembered.result.suggestionId)))
      ) {
        requestMemory.delete(request.requestId)
      } else {
        return { status: 200, body: remembered }
      }
    }
    if (registry.hasRequestForOtherProduction(request.requestId, cacheKey)) {
      return operationError(OPERATION_PREDICT, 'request-id-reused', 'request id already belongs to a different in-flight production', 400)
    }
    const cached = cachedOffer(cacheKey)
    if (cached !== undefined) {
      diagnostics.count('cacheHits')
      diagnostics.record('offer', { trigger: request.trigger, source: 'cache' })
      return respond(cached, { cached: true })
    }
    let production = registry.findProduction(cacheKey)
    if (production === undefined) {
      // Always cancel any stale-turn production on the same session (even if keepAliveOnLastWaiter=true)
      // so a slow superseded turn can never block a new turn with 'busy'.
      const hadStaleTurn = registry.activeCount((owner) => owner?.sessionId === sessionId && owner?.turnKey !== turnKey) > 0
      if (hadStaleTurn) {
        registry.cancelWhere((owner) => owner?.sessionId === sessionId && owner?.turnKey !== turnKey)
      }
      // Wait briefly ONLY if a just-aborted task on the same turn is unwinding its credit refund
      // (avoid yielding a microtask in the common case so concurrent waiters attach cleanly).
      if (registry.hasUnwindingForTurn(turnKey)) {
        await registry.awaitUnwindingForTurn(turnKey)
        if (disposed) return operationError(OPERATION_PREDICT, 'disposed', 'plugin is not active')
        if (registry.hasRequestForOtherProduction(request.requestId, cacheKey)) {
          return operationError(OPERATION_PREDICT, 'request-id-reused', 'request id already belongs to a different in-flight production', 400)
        }
        if (isReleased()) return respond({ kind: RESULT_UNAVAILABLE, reason: 'cancelled' })
        const afterUnwindStale = staleReason()
        if (afterUnwindStale) return respond({ kind: RESULT_STALE, reason: afterUnwindStale })
        const afterUnwind = cachedOffer(cacheKey)
        if (afterUnwind !== undefined) {
          diagnostics.count('cacheHits')
          diagnostics.record('offer', { trigger: request.trigger, source: 'cache' })
          return respond(afterUnwind, { cached: true })
        }
        production = registry.findProduction(cacheKey)
      }
      // If a manual click arrives on the same session while an auto task is undispatched,
      // waiterless in background keep-alive, OR waited on exclusively by this same viewId,
      // preempt it so the user's explicit click runs immediately.
      if (production === undefined && request.trigger === 'manual') {
        const preemptableAuto = (owner, prod) => {
          if (owner?.sessionId !== sessionId || owner?.trigger !== 'auto') return false
          if (prod.keepAliveOnLastWaiter !== true || prod.foregroundWaiters === 0) return true
          return prod.waiterViews?.size === 1 && prod.waiterViews.get(request.viewId) === prod.foregroundWaiters
        }
        if (registry.activeCount(preemptableAuto) > 0) {
          registry.cancelWhere(preemptableAuto)
          if (registry.hasUnwindingForTurn(turnKey)) await registry.awaitUnwindingForTurn(turnKey)
          if (disposed) return operationError(OPERATION_PREDICT, 'disposed', 'plugin is not active')
          if (registry.hasRequestForOtherProduction(request.requestId, cacheKey)) {
            return operationError(OPERATION_PREDICT, 'request-id-reused', 'request id already belongs to a different in-flight production', 400)
          }
          if (isReleased()) return respond({ kind: RESULT_UNAVAILABLE, reason: 'cancelled' })
          const afterPreemptStale = staleReason()
          if (afterPreemptStale) return respond({ kind: RESULT_STALE, reason: afterPreemptStale })
          const afterPreemptCached = cachedOffer(cacheKey)
          if (afterPreemptCached !== undefined) {
            diagnostics.count('cacheHits')
            diagnostics.record('offer', { trigger: request.trigger, source: 'cache' })
            return respond(afterPreemptCached, { cached: true })
          }
          production = registry.findProduction(cacheKey)
        }
      }
    }
    if (production === undefined) {
      if (request.trigger === 'auto' && ledger !== null && typeof ledger.hasDispatch === 'function' && ledger.hasDispatch(dispatchKey)) {
        diagnostics.count('duplicateDispatches')
        return respond({ kind: RESULT_ABSTAIN, reason: 'already-dispatched' })
      }
      // 内存里的次数管本进程（含进行中的任务）；账本里的次数在插件重启后仍然有效
      // （保存设置就会重启插件）。两者取更严的一个；账本在预留时还会再核对一次。
      const persistedCredit = ledger === null || typeof ledger.turnCredit !== 'function' ||
        ledger.turnCredit(turnKey, request.trigger, effective.config.manualLimit)
      if (!persistedCredit || !registry.hasCredit(turnKey, request.trigger, effective.config.manualLimit)) {
        diagnostics.count('stale')
        const refused = { kind: RESULT_STALE, reason: 'already-requested' }
        // The user asked, the model will not be called again on this reply: only N19-safe local phrases can be offered (no context read -> evidenceStatus: 'missing').
        const fallback = await localFallback(request, refused, staleReason, { evidenceStatus: 'missing' })
        if (isReleased()) return respond({ kind: RESULT_UNAVAILABLE, reason: 'cancelled' })
        const after = staleReason()
        return respond(after ? { kind: RESULT_STALE, reason: after } : fallback ?? refused)
      }
      // Active foreground requests (both manual and auto) always preempt abandoned waiterless
      // background keep-alive finishers (falling back to passive-only keep-alives only if still blocked)
      // on the same session, auto cap, or global cap before returning 'busy'.
      if (registry.activeCount((owner) => owner?.sessionId === sessionId) >= 1) {
        registry.evictOldestKeepAlive((owner) => owner?.sessionId === sessionId, { allowPassiveOnly: true })
      }
      if (request.trigger === 'auto' && registry.activeCount((owner) => owner?.trigger === 'auto') >= MAX_AUTO_PRODUCTIONS) {
        registry.evictOldestKeepAlive((owner) => owner?.trigger === 'auto', { allowPassiveOnly: true })
      }
      if (registry.activeCount() >= MAX_GLOBAL_PRODUCTIONS) {
        registry.evictOldestKeepAlive(undefined, { allowPassiveOnly: true })
      }
      // Concurrency: max 1 active task per session, max 3 globally, and auto capped at 2 so manual always has a reserved slot.
      const sessionBusy = registry.activeCount((owner) => owner?.sessionId === sessionId) >= 1
      const globalBusy = registry.activeCount() >= MAX_GLOBAL_PRODUCTIONS
      const autoBusy = request.trigger === 'auto' && registry.activeCount((owner) => owner?.trigger === 'auto') >= MAX_AUTO_PRODUCTIONS
      if (sessionBusy || globalBusy || autoBusy) {
        diagnostics.count('unavailable')
        return respond({ kind: RESULT_UNAVAILABLE, reason: 'busy', retryAfterMs: 500 })
      }
      registry.consumeCredit(turnKey, request.trigger)
      diagnostics.count('productionTasks')
      diagnostics.record('production-start', {
        trigger: request.trigger,
        turnId: request.anchor.turnId,
        completedEventSeq: request.anchor.completedEventSeq,
      })
      production = registry.startProduction(cacheKey, async (productionSignal, currentProd) => {
        const spend = { called: false }
        try {
          let outcome
          try {
            outcome = await runProduction(
              request,
              productionSignal,
              verification,
              staleReason,
              (value) => { currentProd.meta = value },
              spend,
              currentProd,
            )
          } finally {
            // 没有调用模型就结束的任务不占用本回合的预测机会：上下文读取失败、路由
            // 不可用、账本没写成、每日额度已满、回合在调用前过期或被取消、调用在流开始
            // 前失败，以及意外抛错，都把内存里的次数退回。账本里的回合次数只在预留成功
            // 时增加，调用没有发出时由 settle(notDispatched) 减回，两层保持一致。
            if (!spend.called) registry.refundCredit(turnKey, request.trigger)
          }
          const reason = staleReason()
          if (reason) return { kind: RESULT_STALE, reason }
          if (productionSignal.aborted) return { kind: RESULT_UNAVAILABLE, reason: 'cancelled' }
          let result = materialize(outcome)
          const filterContext = outcome?.filterContext ?? (isFixedTestMode(effective.config) ? { evidenceStatus: 'readable' } : { evidenceStatus: 'missing' })
          if (result.kind === RESULT_OFFER) {
            // The user's own phrases go behind the model's candidates (filtered by N02/N19, reusing in-memory fullMessages).
            const local = await localPhrases(request, [result.text, ...(result.alternatives ?? [])], filterContext, outcome?.fullMessages)
            const after = staleReason()
            if (after) return { kind: RESULT_STALE, reason: after }
            if (productionSignal.aborted) return { kind: RESULT_UNAVAILABLE, reason: 'cancelled' }
            if (local.length > 0) result = { ...result, local }
            // Register offer in sessionState & suggestionDispatches BEFORE writing offeredTexts / resultCache
            // so concurrent waiters, cacheOnly hydrations, and B05 markShown always see the authoritative owner.
            if (!sessionState.registerOffer(result, sessionId, turn, initialState, request.anchor, revision)) {
              return { kind: RESULT_UNAVAILABLE, reason: 'session-state-capacity' }
            }
            if (typeof result.suggestionId === 'string' && result.suggestionId !== '') {
              if (result.fallback !== true) suggestionDispatches.set(result.suggestionId, dispatchKey)
              offerTextById.set(result.suggestionId, {
                sessionId,
                modelTexts: result.fallback === true ? [] : [result.text, ...(result.alternatives ?? [])],
                localTexts: Array.isArray(result.local) ? result.local.map((entry) => (typeof entry?.text === 'string' ? entry.text : '')).filter(Boolean) : [],
              })
            }
            // Only model candidates are remembered for "another one", WITH original suggestionId & expiresAt (N04/N18/R44).
            const existingEntries = (offeredTexts.get(turnKey) ?? []).filter((e) => e && e.expiresAt > now())
            const existingTexts = new Set(existingEntries.map((e) => e.text))
            const added = [result.text, ...(result.alternatives ?? [])]
              .filter((text) => !existingTexts.has(text))
              .map((text) => ({ text, suggestionId: result.suggestionId, expiresAt: result.expiresAt }))
            if (added.length > 0) offeredTexts.set(turnKey, [...existingEntries, ...added].slice(-9))
          } else {
            const fallback = await localFallback(request, result, staleReason, filterContext, outcome?.fullMessages)
            if (productionSignal.aborted) return { kind: RESULT_UNAVAILABLE, reason: 'cancelled' }
            if (fallback !== null) {
              if (!sessionState.registerOffer(fallback, sessionId, turn, initialState, request.anchor, revision)) {
                return { kind: RESULT_UNAVAILABLE, reason: 'session-state-capacity' }
              }
              if (typeof fallback.suggestionId === 'string' && fallback.suggestionId !== '') {
                offerTextById.set(fallback.suggestionId, {
                  sessionId,
                  modelTexts: [],
                  localTexts: Array.isArray(fallback.local) ? fallback.local.map((entry) => (typeof entry?.text === 'string' ? entry.text : '')).filter(Boolean) : [fallback.text],
                })
              }
              result = fallback
            }
          }
          if (result.kind === RESULT_OFFER) {
            cacheOffer(cacheKey, result)
            // Store origin metadata so the FIRST actual delivery (foreground waiter OR cacheOnly hydration)
            // records the offer ONCE with its original trigger/dispatchKey/meta; undelivered cancelled
            // keep-alives never phantom-inflate the offers / display-rate metrics.
            if (typeof result.suggestionId === 'string' && result.suggestionId !== '') {
              offerMetaById.set(result.suggestionId, {
                request,
                dispatchKey,
                startedAt: requestStartedAt,
                meta: currentProd.meta,
              })
            }
          }
          return result
        } finally {
          currentProd.keepAliveOnLastWaiter = false
        }
      }, { sessionId, turn, turnKey, trigger: request.trigger, request, dispatchKey, startedAt: requestStartedAt })
    }
    const result = await registry.attach(production, request.requestId, signal, { viewId: request.viewId })
    if (result?.reason === 'request-id-reused') {
      if (production.waiters.size === 0 && !production.keepAliveOnLastWaiter) {
        production.abort.abort()
      }
      return operationError(OPERATION_PREDICT, 'request-id-reused', 'request id already belongs to a different in-flight production', 400)
    }
    meta = production.meta
    if (isReleased()) return respond({ kind: RESULT_UNAVAILABLE, reason: 'cancelled' })
    const after = staleReason()
    return respond(after ? { kind: RESULT_STALE, reason: after } : result)
  }

  async function handle(body, signal) {
    if (disposed) return operationError('unknown', 'disposed', 'plugin is not active')
    if (!isPlainObject(body)) {
      return { status: 400, body: { ok: false, error: { code: 'bad-body', message: 'body must be a JSON object' } } }
    }
    const operation = typeof body.operation === 'string' ? body.operation : ''
    try {
      return await dispatch(operation, body, signal)
    } catch (error) {
      // 任何依赖抛错都回一个可解析的 JSON 错误；不让宿主把它变成“400 + 空响应体”。
      const errorName = error instanceof Error && typeof error.name === 'string' && error.name !== '' ? error.name.slice(0, 40) : 'Error'
      diagnostics.count('requestsRejected')
      diagnostics.record('internal-error', { operation: operation === '' ? 'unknown' : operation, reason: 'internal-error', errorName })
      return operationError(operation === '' ? 'unknown' : operation, 'internal-error', 'the plugin failed to handle this request', 500)
    }
  }

  async function dispatch(operation, body, signal) {
    switch (operation) {
      case OPERATION_PREDICT:
        return handlePredict(body, signal)
      case OPERATION_RELEASE:
        return handleRelease(body)
      case OPERATION_DISMISS:
        return handleDismiss(body)
      case OPERATION_ACCEPTED:
        return handleAccepted(body)
      case OPERATION_OUTCOME:
        return handleOutcome(body)
      case OPERATION_RESULTS:
        return handleResults()
      case OPERATION_SEND_CLAIM:
        return handleSendClaim(body, signal)
      case OPERATION_UPDATE_APPLY:
        return handleUpdateApply(body, signal)
      case OPERATION_LEDGER_RECOVER:
        return handleLedgerRecover(body)
      case OPERATION_SESSION_STATE:
      case OPERATION_SESSION_PAUSE:
        return handleSessionState(operation, body)
      case OPERATION_ROUTE_TEST:
        return handleRouteTest(body, signal)
      case OPERATION_STATUS: {
        await ledger?.ensureLoaded?.()
        const fresh = body?.fresh === true
        const localBuildInfo = typeof adapter.localBuildAsync === 'function'
          ? await adapter.localBuildAsync({ fresh })
          : undefined
        return operationResult(operation, statusValue({ fresh, ...(localBuildInfo !== undefined ? { localBuild: localBuildInfo } : {}) }))
      }
      case OPERATION_CONFIG_GET:
        return operationResult(operation, { ...currentConfigStatus(), restarted: false })
      case OPERATION_CONFIG_SET:
        return handleConfigSet(body, signal)
      default:
        diagnostics.count('requestsRejected')
        return operationError(operation === '' ? 'unknown' : operation, 'unknown-operation', 'unsupported operation', 400)
    }
  }

  async function handleLedgerRecover(body) {
    const operation = OPERATION_LEDGER_RECOVER
    if (body.schemaVersion !== SCHEMA_VERSION || !['reload', 'reset'].includes(body.mode)) {
      return operationError(operation, 'bad-request', 'invalid ledger recovery request', 400)
    }
    if (typeof ledger?.recover !== 'function') return operationError(operation, 'ledger-recovery-unavailable', 'ledger recovery is unavailable', 409)
    const result = await ledger.recover({ mode: body.mode, confirm: body.confirm === true })
    if (!result.ok) return operationError(operation, result.reason, 'ledger recovery failed', 409)
    return operationResult(operation, { recovered: true, budget: ledger.snapshot() })
  }

  async function handleUpdateApply(body, signal) {
    const operation = OPERATION_UPDATE_APPLY
    if (body.schemaVersion !== SCHEMA_VERSION || typeof body.targetBuildId !== 'string' || !/^[a-f0-9]{64}$/.test(body.targetBuildId)) {
      return operationError(operation, 'bad-request', 'target build ID is required', 400)
    }
    if (typeof adapter.applyLocalUpdate !== 'function') return operationError(operation, 'update-unavailable', 'update is unavailable', 409)
    const reason = await adapter.applyLocalUpdate(body.targetBuildId, signal, () => !disposed)
    if (reason !== '') return operationError(operation, reason, 'update could not be applied', 409)
    return operationResult(operation, { accepted: true })
  }

  function handleRelease(body) {
    const requestId = typeof body.requestId === 'string' ? body.requestId : ''
    if (!isId(requestId)) return operationError(OPERATION_RELEASE, 'bad-request', 'requestId is required', 400)
    releasedRequests.add(requestId)
    if (releasedRequests.size > MAX_REQUEST_MEMORY) releasedRequests.delete(releasedRequests.values().next().value)
    const aborted = registry.release(requestId)
    diagnostics.count('releases')
    if (aborted) diagnostics.record('production-abort', { reason: 'last-waiter-left' })
    return operationResult(OPERATION_RELEASE, { released: true, aborted })
  }

  function handleDismiss(body) {
    const suggestionId = typeof body.suggestionId === 'string' ? body.suggestionId : ''
    if (!isId(suggestionId)) return operationError(OPERATION_DISMISS, 'bad-request', 'suggestionId is required', 400)
    if (body.sessionId !== undefined && !isSessionId(body.sessionId)) {
      return operationError(OPERATION_DISMISS, 'bad-request', 'invalid sessionId', 400)
    }
    const dismissedMeta = offerTextById.get(suggestionId)
    const finished = sessionState.finishOffer(suggestionId, body.sessionId, 'dismissed')
    if (finished === null) return operationResult(OPERATION_DISMISS, { dismissed: false })
    dismissedIds.add(suggestionId)
    if (dismissedMeta !== undefined) {
      offerTextById.delete(suggestionId)
      const modelTexts = Array.isArray(dismissedMeta.modelTexts) ? dismissedMeta.modelTexts : (Array.isArray(dismissedMeta.texts) ? dismissedMeta.texts : [])
      const localTexts = Array.isArray(dismissedMeta.localTexts) ? dismissedMeta.localTexts : []
      const allTexts = [...modelTexts, ...localTexts]
      const rawIdx = body.index
      const resolvedIdx = rawIdx === undefined ? 0 : (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < allTexts.length ? rawIdx : -1)
      const dismissedText = resolvedIdx >= 0 ? (allTexts[resolvedIdx] ?? '') : ''
      const normKey = normalizePhraseKey(dismissedText)
      if (normKey !== '' && dismissedMeta.sessionId) {
        const hashedKey = affinityKey(normKey)
        const affEntry = recentAcceptedByHash.get(hashedKey)
        if (affEntry) {
          if (affEntry.count <= 1) recentAcceptedByHash.delete(hashedKey)
          else recentAcceptedByHash.set(hashedKey, { count: affEntry.count - 1, at: affEntry.at })
        }
        const ts = now()
        const cutoffMs = ts - DISMISS_MEMORY_TTL_MS
        const prev = (recentDismissedKeysBySession.get(dismissedMeta.sessionId) ?? []).filter((e) => e && e.at > cutoffMs)
        const next = [...prev.filter((e) => e.key !== hashedKey), { key: hashedKey, at: ts }].slice(-5)
        recentDismissedKeysBySession.set(dismissedMeta.sessionId, next)
      }
    }
    if (results !== null) void Promise.resolve(results.recordOutcome(suggestionId, 'dismissed')).catch(() => {})
    diagnostics.count('dismisses')
    return operationResult(OPERATION_DISMISS, { dismissed: true, sessionState: finished.state, turn: finished.turn })
  }

  function handleAccepted(body) {
    const suggestionId = typeof body.suggestionId === 'string' ? body.suggestionId : ''
    if (!isId(suggestionId)) return operationError(OPERATION_ACCEPTED, 'bad-request', 'suggestionId is required', 400)
    if (body.sessionId !== undefined && !isSessionId(body.sessionId)) {
      return operationError(OPERATION_ACCEPTED, 'bad-request', 'invalid sessionId', 400)
    }
    const acceptedMeta = offerTextById.get(suggestionId)
    const finished = sessionState.finishOffer(suggestionId, body.sessionId, 'accepted')
    // Legacy reports omitted sessionId. Keep their statistics-only behavior for
    // a past offer whose in-memory association is no longer present.
    if (finished === null && body.sessionId !== undefined) return operationResult(OPERATION_ACCEPTED, { accepted: false })
    if (finished !== null) acceptedIds.add(suggestionId)
    // Which ring entry was taken (index, and the source the page saw). A page
    // older than this Host sends neither; the results log then assumes the first entry.
    const choice = acceptedChoice(body)
    if (acceptedMeta !== undefined) {
      offerTextById.delete(suggestionId)
      const modelTexts = Array.isArray(acceptedMeta.modelTexts) ? acceptedMeta.modelTexts : (Array.isArray(acceptedMeta.texts) ? acceptedMeta.texts : [])
      const localTexts = Array.isArray(acceptedMeta.localTexts) ? acceptedMeta.localTexts : []
      const allTexts = [...modelTexts, ...localTexts]
      const rawIdx = choice?.index
      const resolvedIdx = rawIdx === undefined ? 0 : (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < allTexts.length ? rawIdx : -1)
      const acceptedText = resolvedIdx >= 0 ? (allTexts[resolvedIdx] ?? '') : ''
      const normKey = normalizePhraseKey(acceptedText)
      if (normKey !== '') {
        const ak = affinityKey(normKey)
        const prevAff = recentAcceptedByHash.get(ak)
        recentAcceptedByHash.set(ak, { count: Math.min(99, (prevAff?.count ?? 0) + 1), at: now() })
      }
      if (normKey !== '' && acceptedMeta.sessionId) {
        const hashedKey = affinityKey(normKey)
        const prev = recentDismissedKeysBySession.get(acceptedMeta.sessionId)
        if (Array.isArray(prev) && prev.length > 0) {
          const kept = prev.filter((e) => e && e.key !== hashedKey)
          if (kept.length === 0) recentDismissedKeysBySession.delete(acceptedMeta.sessionId)
          else recentDismissedKeysBySession.set(acceptedMeta.sessionId, kept)
        }
      }
    }
    if (results !== null) void Promise.resolve(results.recordOutcome(suggestionId, 'accepted', '', choice)).catch(() => {})
    diagnostics.count('accepts')
    return operationResult(OPERATION_ACCEPTED, {
      accepted: finished !== null,
      ...(finished === null ? {} : { sessionState: finished.state, turn: finished.turn }),
    })
  }

  async function handleSendClaim(body, signal) {
    const operation = OPERATION_SEND_CLAIM
    const { suggestionId, sessionId, expectedConfigRevision, sessionVersion } = body
    const refuse = (reason) => operationResult(operation, { granted: false, reason })
    if (body.schemaVersion !== SCHEMA_VERSION || !isId(suggestionId) || !isSessionId(sessionId) ||
      !isSessionRevision(expectedConfigRevision) || !validSessionVersion(sessionVersion)) {
      return operationError(operation, 'bad-request', 'offer, session and configuration versions are required', 400)
    }
    const current = () => !disposed && !signal?.aborted && effective.config.enabled &&
      effective.config.sendOnTab && revision === expectedConfigRevision
    if (!current()) return refuse('session-state-changed')
    if (typeof adapter.sessionManageable === 'function' && adapter.sessionManageable(sessionId) !== true) return refuse('send-unavailable')
    if (adapter.sendClaimAvailable?.() !== true) return refuse('send-unavailable')
    const offer = sessionState.sendableOffer(suggestionId, sessionId, sessionVersion, expectedConfigRevision)
    if (offer === null) return refuse('session-state-changed')
    if (!Number.isInteger(body.index) && body.index !== undefined) return refuse('send-unavailable')
    const claimedIndex = body.index === undefined ? 0 : body.index
    if (claimedIndex < 0) return refuse('send-unavailable')
    if (!Array.isArray(offer.sources) || claimedIndex >= offer.sources.length) return refuse('send-unavailable')
    if (offer.fallback === true || body.source === SOURCE_CONTEXT || offer.sources[claimedIndex] === SOURCE_CONTEXT || offer.slashIndices?.[claimedIndex] === true) {
      return refuse('send-unavailable')
    }
    if (body.source !== undefined && body.source !== offer.sources[claimedIndex]) {
      return refuse('send-unavailable')
    }
    const readState = () => adapter.readSessionState(sessionId, signal ?? new AbortController().signal)
    let completion
    let live
    let initialCursor
    try {
      // Verify the anchor between two samples: a cold session may advance on
      // disk without an in-memory event listener invalidating isCurrent().
      const initial = await readState()
      const initialReason = sendStateBlocker(initial)
      if (initialReason !== '') return refuse(initialReason)
      initialCursor = initial.cursor
      completion = await contextReader.verifyAnchor(offer.anchor)
      if (!completion.ok) return refuse('stale-context')
      live = await readState()
    } catch {
      return refuse('send-unavailable')
    }
    const blocker = sendStateBlocker(live)
    if (blocker !== '') return refuse(blocker)
    if (typeof adapter.sessionManageable === 'function' && adapter.sessionManageable(sessionId) !== true) return refuse('send-unavailable')
    if (adapter.sendClaimAvailable?.() !== true) return refuse('send-unavailable')
    if (!current() || live.cursor !== initialCursor || live.cursor < offer.anchor.completedEventSeq ||
      !completion.isCurrent() || !sessionState.claimSend(suggestionId, sessionId, sessionVersion, expectedConfigRevision)) {
      return refuse('session-state-changed')
    }
    if (results !== null && typeof results.noteSendClaim === 'function') {
      try { results.noteSendClaim(suggestionId, { ...acceptedChoice(body), source: offer.sources[claimedIndex] }) } catch { /* stats only */ }
    }
    diagnostics.count('sendClaims')
    return operationResult(operation, { granted: true, sessionVersion })
  }

  function sendStateBlocker(live) {
    if (live == null || typeof live.running !== 'boolean' || !Array.isArray(live.pendingInput) ||
      (live.queue !== null && !Array.isArray(live.queue)) || !Number.isSafeInteger(live.cursor)) return 'send-unavailable'
    if (live.running || live.pendingInput.length > 0 || (live.queue?.length ?? 0) > 0) return 'turn-running'
    return ''
  }

  function handleSessionState(operation, body) {
    const { sessionId, anchor, paused, expectedHostId, expectedPauseRevision } = body
    if (body.schemaVersion !== SCHEMA_VERSION || !isSessionId(sessionId) ||
      (anchor !== undefined && (validateTurnAnchor(anchor) !== '' || anchor.sessionId !== sessionId))) {
      return operationError(operation, 'bad-request', 'invalid session state request', 400)
    }
    const sessionAllowed = adapter.sessionManageable ?? adapter.sessionKnown
    if (sessionAllowed?.(sessionId) !== true) {
      return operationError(operation, 'unknown-session', 'session is unavailable', 404)
    }
    const turn = sessionTurnIdentity(anchor)
    if (operation === OPERATION_SESSION_STATE) {
      const snap = sessionState.snapshot(sessionId, turn)
      if (
        body.includeCachedOffer === true &&
        anchor !== undefined &&
        effective.config.enabled === true &&
        isSessionRevision(body.expectedConfigRevision) &&
        body.expectedConfigRevision === revision &&
        !snap.paused &&
        (snap.terminal === '' || snap.terminal === 'dismissed') &&
        (resultCache.size > 0 || prewarmCache.has(sessionId))
      ) {
        return hydratePiggybackedOffer(operation, sessionId, anchor, turn, snap)
      }
      return operationResult(operation, snap)
    }
    if (typeof paused !== 'boolean' || typeof expectedHostId !== 'string' || expectedHostId.length === 0 || expectedHostId.length > 200 ||
      !isSessionRevision(expectedPauseRevision)) {
      return operationError(operation, 'bad-request', 'invalid pause state or revision', 400)
    }
    const result = sessionState.changePause(sessionId, turn, paused, expectedHostId, expectedPauseRevision)
    if (result.reason) return operationError(operation, result.reason, 'session pause update refused', 409)
    return operationResult(operation, result.state)
  }

  async function hydratePiggybackedOffer(operation, sessionId, anchor, turn, snap) {
    const requestRevision = revision
    let verification
    try {
      verification = await contextReader.verifyAnchor(anchor)
    } catch {
      return operationResult(operation, sessionState.snapshot(sessionId, turn))
    }
    const latestSnap = sessionState.snapshot(sessionId, turn)
    if (
      disposed ||
      effective.config.enabled !== true ||
      requestRevision !== revision ||
      !verification?.ok ||
      !verification.isCurrent?.() ||
      latestSnap.paused ||
      (latestSnap.terminal !== '' && latestSnap.terminal !== 'dismissed') ||
      latestSnap.pauseRevision !== snap.pauseRevision ||
      latestSnap.turnRevision !== snap.turnRevision
    ) {
      return operationResult(operation, latestSnap)
    }
    let hit = undefined
    let hitTrigger = 'manual'
    const resumedAt = sessionState.resumedAt(sessionId)
    const autoAllowed = latestSnap.terminal === '' && !(resumedAt > 0 && (verification.completedAt ?? 0) <= resumedAt)
    if (resultCache.size > 0) {
      const fastHit = lookupCachedOfferByAnchor(anchor, latestSnap, autoAllowed)
      if (fastHit !== undefined) {
        hit = fastHit.offer
        hitTrigger = fastHit.trigger
      }
    }
    if (hit === undefined || !verification.isCurrent?.() || disposed || requestRevision !== revision) {
      // Zero-wait advisory provisional preview from prewarmCache (0 LLM, 0 registerOffer, 0 ledger, 0 stats).
      // Adaptive gate: skip provisional preview on fast routes (median < 450ms across >= 3 samples) to avoid flicker.
      const prewarm = prewarmCache.get(sessionId)
      if (
        !disposed &&
        requestRevision === revision &&
        effective.config.enabled === true &&
        effective.config.manualOnly !== true &&
        autoAllowed &&
        !isCurrentRouteFast(sessionId) &&
        !latestSnap.paused &&
        latestSnap.terminal === '' &&
        prewarm !== undefined &&
        prewarm.branchEpoch === anchor.branchEpoch &&
        prewarm.turnId === anchor.turnId &&
        prewarm.completedEventSeq === anchor.completedEventSeq &&
        prewarm.revision === revision &&
        prewarm.expiresAt > now() &&
        prewarm.context?.constraints?.evidenceStatus === 'readable'
      ) {
        const pCtx = prewarm.context
        const dismissCutoff = now() - DISMISS_MEMORY_TTL_MS
        const dismissedHashed = new Set(
          (recentDismissedKeysBySession.get(sessionId) ?? [])
            .filter((e) => e && typeof e.key === 'string' && typeof e.at === 'number' && e.at > dismissCutoff)
            .map((e) => e.key),
        )
        const instantKey = `${revision}\u0000${effective.config.maxSuggestionGraphemes}\u0000${pCtx.conversationLanguage ?? ''}`
        let rawInstant
        if (prewarm.cachedInstantKey === instantKey && Array.isArray(prewarm.cachedInstant)) {
          rawInstant = prewarm.cachedInstant
        } else {
          const finalAsst = Array.isArray(pCtx.messages) ? (pCtx.messages.at(-1)?.text ?? '') : ''
          const baseInstant = buildInstantCandidates({
            constraints: pCtx.constraints,
            turnStats: pCtx.turnStats,
            entities: pCtx.contextEntities,
            openLoopTarget: pCtx.openLoopTarget ?? '',
            finalAssistantText: finalAsst,
            conversationLanguage: pCtx.conversationLanguage,
            maxChars: effective.config.maxSuggestionGraphemes,
            maxCount: 3,
          })
          // Wave 22C: include validated macro-expanded pinned phrases inside 0ms provisionalOffer (strictly SOURCE_CONTEXT / zero-send).
          const macroInstant = []
          const pinnedRaw = Array.isArray(effective.config.pinnedPhrases) ? effective.config.pinnedPhrases : []
          const pFilterCtx = { ...pCtx.constraints, finalAssistantText: finalAsst, conversationLanguage: pCtx.conversationLanguage, turnStats: pCtx.turnStats, contextEntities: pCtx.contextEntities, openLoopTarget: pCtx.openLoopTarget ?? '' }
          for (const rawP of pinnedRaw) {
            if (typeof rawP !== 'string' || !rawP.includes('{')) continue
            const exp = expandPinnedMacro(rawP, pCtx.contextEntities)
            if (exp === '' || exp === rawP) continue
            const val = validateSuggestionText(exp, { maxGraphemes: effective.config.maxSuggestionGraphemes })
            if (!val.ok) continue
            if (dismissedHashed.size > 0 && dismissedHashed.has(affinityKey(normalizePhraseKey(val.text)))) continue
            if (classifyDisplayDecision(val.text, finalAsst, pFilterCtx).decision === 'forbid') continue
            macroInstant.push(val.text)
            if (macroInstant.length >= 2) break
          }
          const seenI = new Set()
          rawInstant = []
          const orderedInstant = macroInstant.length > 0
            ? [...baseInstant.slice(0, Math.max(0, 3 - macroInstant.length)), ...macroInstant, ...baseInstant]
            : baseInstant
          for (const t of orderedInstant) {
            const k = normalizePhraseKey(t)
            if (k === '' || seenI.has(k)) continue
            seenI.add(k)
            rawInstant.push(t)
            if (rawInstant.length >= 3) break
          }
          prewarm.cachedInstantKey = instantKey
          prewarm.cachedInstant = rawInstant
        }
        const instant = (dismissedHashed.size > 0
          ? rawInstant.filter((t) => {
              const k = normalizePhraseKey(t)
              return k !== '' && !dismissedHashed.has(affinityKey(k))
            })
          : rawInstant.slice())
        if (instant.length > 1 && recentAcceptedByHash.size > 0) {
          instant.sort((a, b) => affinityBoost(b) - affinityBoost(a))
        }
        if (instant.length > 0) {
          return operationResult(operation, {
            ...latestSnap,
            provisionalOffer: {
              text: instant[0],
              local: instant.map((t) => ({ text: t, source: SOURCE_CONTEXT })),
              configRevision: revision,
              expiresAt: Math.min(prewarm.expiresAt, now() + OFFER_TTL_MS),
              sessionVersion: latestSnap,
            },
          })
        }
      }
      return operationResult(operation, sessionState.snapshot(sessionId, turn))
    }
    if (!sessionState.registerOffer(hit, sessionId, turn, latestSnap, anchor, revision)) {
      return operationResult(operation, sessionState.snapshot(sessionId, turn))
    }
    if (typeof hit.suggestionId === 'string' && hit.suggestionId !== '' && !recordedOfferIds.has(hit.suggestionId)) {
      const origin = offerMetaById.get(hit.suggestionId)
      if (origin !== undefined) {
        offerMetaById.delete(hit.suggestionId)
        recordResult(hit, origin.request, origin.dispatchKey, origin.startedAt, origin.meta, { cached: false })
      } else {
        const syntheticReq = { requestId: `piggy-${randomId()}`, anchor, trigger: hitTrigger, sessionVersion: latestSnap }
        recordResult(hit, syntheticReq, dispatchKeyFor(syntheticReq), now(), undefined, { cached: false })
      }
    }
    diagnostics.count('cacheHits')
    const freshSnap = sessionState.snapshot(sessionId, turn)
    return operationResult(operation, {
      ...freshSnap,
      cachedOffer: { result: hit, configRevision: revision, sessionVersion: freshSnap },
    })
  }

  /** O01 + B05：客户端回报展示/覆盖/过期/关闭；展示后账本标记 shown。 */
  function handleOutcome(body) {
    const suggestionId = typeof body.suggestionId === 'string' ? body.suggestionId : ''
    const event = typeof body.event === 'string' ? body.event : ''
    if (!isId(suggestionId) || !OUTCOME_EVENTS.has(event)) {
      return operationError(OPERATION_OUTCOME, 'bad-request', 'suggestionId and a valid event are required', 400)
    }
    if (results !== null) {
      // “已显示”是一个事实，不是最终去向：分开记录（见 results-log.recordOutcome）。
      const shownDetail = event === 'shown' ? acceptedChoice(body) : null
      const origIdx = Number.isInteger(body.originalIndex) && body.originalIndex >= 0 && body.originalIndex < 16
        ? body.originalIndex
        : shownDetail?.index
      const write = event === 'shown' && typeof results.markShown === 'function'
        ? results.markShown(suggestionId, shownDetail === null ? undefined : {
            index: shownDetail.index,
            source: shownDetail.source || undefined,
            originalIndex: origIdx,
            evidence: 'measured',
          })
        : results.recordOutcome(suggestionId, event)
      void Promise.resolve(write).catch(() => {})
    }
    if (event === 'shown') {
      const dispatchKey = suggestionDispatches.get(suggestionId)
      if (dispatchKey !== undefined && ledger !== null && typeof ledger.markShown === 'function') {
        void Promise.resolve(ledger.markShown(dispatchKey)).catch(() => {})
      }
    }
    return operationResult(OPERATION_OUTCOME, { recorded: true })
  }

  /** O01：近 7 天汇总（展示率/采纳率/未修改率/弃权原因/延迟/token，不含正文）。 */
  async function handleResults() {
    if (results === null || typeof results.summary !== 'function') {
      return operationResult(OPERATION_RESULTS, { available: false, summary: null })
    }
    try {
      return operationResult(OPERATION_RESULTS, { available: true, summary: await results.summary(7) })
    } catch (error) {
      diagnostics.record('results-failed', { reason: error instanceof Error ? error.message.slice(0, 80) : 'summary-failed' })
      return operationResult(OPERATION_RESULTS, { available: false, summary: null })
    }
  }

  async function handleRouteTest(body, signal) {
    const operation = OPERATION_ROUTE_TEST
    if (body.schemaVersion !== SCHEMA_VERSION) {
      return operationError(operation, 'bad-request', 'schemaVersion must be 1', 400)
    }
    if (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || (body.sessionId !== '' && !isSessionId(body.sessionId)))) {
      return operationError(operation, 'bad-request', 'sessionId must be a valid session id', 400)
    }
    const rawDraft = {}
    for (const key of ['modelMode', 'provider', 'model', 'reasoningEffort', 'fakeSuggestion']) {
      if (body[key] !== undefined) rawDraft[key] = body[key]
    }
    let candidateConfig = effective.config
    if (Object.keys(rawDraft).length > 0) {
      const sanitized = sanitizeConfigPatch(rawDraft)
      if (!sanitized.ok) {
        return operationError(operation, 'invalid-config', sanitized.error, 400)
      }
      candidateConfig = normalizeConfig({ ...effective.config, ...sanitized.patch }).config
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : ''
    const explicitFixedTest = candidateConfig.modelMode === 'fixed' && candidateConfig.provider === FIXED_TEST_PROVIDER
    if (explicitFixedTest) {
      const fake = typeof candidateConfig.fakeSuggestion === 'string' ? candidateConfig.fakeSuggestion.trim() : ''
      if (fake === '') {
        return operationResult(operation, { valid: false, source: 'fixed-test', reason: 'no-test-suggestion-configured' })
      }
      const checked = validateSuggestionText(fake, { maxGraphemes: candidateConfig.maxSuggestionGraphemes })
      if (!checked.ok) {
        return operationResult(operation, { valid: false, source: 'fixed-test', reason: `fixed-suggestion-${checked.reason}` })
      }
      return operationResult(operation, {
        valid: true,
        source: 'fixed-test',
        provider: FIXED_TEST_PROVIDER,
        model: candidateConfig.model || 'fixed',
        effort: '',
        contextWindow: null,
        supportedEfforts: [],
        reason: '',
      })
    }
    if (modelProvider === null) {
      return operationResult(operation, { valid: false, reason: 'llm-service-unavailable' })
    }
    let sessionSelection
    const sessionAllowed = adapter.sessionManageable ?? adapter.sessionKnown
    if (sessionId !== '' && (typeof sessionAllowed !== 'function' || sessionAllowed(sessionId) === true)) {
      try {
        const session = getSession(sessionId)
        const sel = session?.requestContext?.()
        if (sel && typeof sel.provider === 'string' && sel.provider !== '' && sel.provider !== 'deepseek-chat-export' && typeof sel.model === 'string' && sel.model !== '') {
          sessionSelection = { provider: sel.provider, model: sel.model }
        }
      } catch {
        /* ignore session selection read error */
      }
    }
    const route = candidateConfig.modelMode === 'session'
      ? (sessionSelection !== undefined
          ? modelProvider.resolveRoute(candidateConfig, sessionSelection)
          : modelProvider.previewRoute(candidateConfig))
      : modelProvider.resolveRoute(candidateConfig, sessionSelection)
    if (!route?.ok) {
      return operationResult(operation, { valid: false, reason: sanitizeReasonCode(route?.reason || 'no-route') })
    }
    if (typeof modelProvider.prepareOnly !== 'function') {
      return operationResult(operation, {
        valid: true,
        source: route.source ?? candidateConfig.modelMode,
        provider: route.provider,
        model: route.model,
        effort: candidateConfig.reasoningEffort || '',
        contextWindow: null,
        supportedEfforts: [],
        reason: '',
      })
    }
    const timeoutSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(8000) : undefined
    const testSignal = signal == null ? timeoutSignal : timeoutSignal == null ? signal : AbortSignal.any([signal, timeoutSignal])
    let timeoutHandle
    let onCallerAbort
    try {
      const prepPromise = Promise.resolve()
        .then(() => modelProvider.prepareOnly({
          route,
          config: candidateConfig,
          sessionSelection,
          allowFallback: true,
          signal: testSignal,
        }))
        .catch(() => ({ ok: false, reason: 'route-unavailable' }))
      const racers = [
        prepPromise,
        new Promise((resolve) => {
          timeoutHandle = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), 8000)
        }),
      ]
      if (signal != null) {
        racers.push(new Promise((resolve) => {
          if (signal.aborted) { resolve({ ok: false, reason: 'cancelled' }); return }
          onCallerAbort = () => resolve({ ok: false, reason: 'cancelled' })
          signal.addEventListener('abort', onCallerAbort, { once: true })
        }))
      }
      const prep = await Promise.race(racers)
      if (signal?.aborted) {
        return operationResult(operation, { valid: false, reason: 'cancelled', provider: route.provider, model: route.model })
      }
      if (timeoutSignal?.aborted && !signal?.aborted) {
        return operationResult(operation, { valid: false, reason: 'timeout', provider: route.provider, model: route.model })
      }
      if (!prep?.ok) {
        return operationResult(operation, {
          valid: false,
          reason: sanitizeReasonCode(prep?.reason || 'route-unavailable'),
          provider: route.provider,
          model: route.model,
        })
      }
      const info = prep.modelInfo && typeof prep.modelInfo === 'object' ? prep.modelInfo : null
      const cwRaw = Number(info?.contextWindow ?? info?.context_window)
      const contextWindow = Number.isFinite(cwRaw) && cwRaw > 0 ? cwRaw : null
      const rawEfforts = Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts
        : Array.isArray(info?.reasoningEfforts)
          ? info.reasoningEfforts
          : Array.isArray(info?.supportedReasoningEfforts)
            ? info.supportedReasoningEfforts
            : []
      const supportedEfforts = rawEfforts
        .map((item) => (typeof item === 'string' ? item : typeof item?.id === 'string' ? item.id : ''))
        .filter((item) => item !== '')
        .slice(0, 12)
      const resolvedEffort = typeof prep.config?.reasoningEffort === 'string' && prep.config.reasoningEffort !== ''
        ? prep.config.reasoningEffort
        : typeof prep.effort === 'string' ? prep.effort : ''
      return operationResult(operation, {
        valid: true,
        source: prep.route?.source ?? route.source ?? candidateConfig.modelMode,
        provider: prep.route?.provider ?? route.provider,
        model: prep.route?.model ?? route.model,
        effort: resolvedEffort,
        contextWindow,
        supportedEfforts,
        reason: '',
      })
    } catch {
      return operationResult(operation, { valid: false, reason: timeoutSignal?.aborted && !signal?.aborted ? 'timeout' : 'route-unavailable' })
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
      if (onCallerAbort !== undefined && signal != null) signal.removeEventListener('abort', onCallerAbort)
    }
  }

  function handleConfigSet(body, signal) {
    const pending = configWriteQueue.then(() => runConfigSet(body, signal))
    configWriteQueue = pending.catch(() => {})
    return pending
  }

  async function runConfigSet(body, signal) {
    if (signal?.aborted) return operationError(OPERATION_CONFIG_SET, 'cancelled', 'request aborted before write')
    const sanitized = sanitizeConfigPatch(body.patch)
    if (!sanitized.ok) {
      diagnostics.count('requestsRejected')
      return operationError(OPERATION_CONFIG_SET, 'invalid-config', sanitized.error, 400)
    }
    if (body.expectedConfigRevision !== undefined) {
      if (!isSessionRevision(body.expectedConfigRevision) || body.expectedConfigRevision !== lastCommittedRevision) {
        return operationError(OPERATION_CONFIG_SET, 'config-changed', 'configuration changed before this save', 409)
      }
    }
    if (disposed) return operationError(OPERATION_CONFIG_SET, 'disposed', 'plugin is not active')
    diagnostics.record('config-write', { fields: Object.keys(sanitized.patch).join(',') })
    if (adapter.configEditorAvailable !== true) {
      return operationError(OPERATION_CONFIG_SET, 'config-editor-unavailable', 'this composition cannot persist plugin config')
    }
    const persisted = await adapter.persistConfig(sanitized.patch)
    if (!persisted.ok) {
      diagnostics.record('config-write-failed', { reason: persisted.error })
      return operationError(OPERATION_CONFIG_SET, 'config-write-failed', persisted.error)
    }
    const candidate = normalizeConfig(persisted.config)
    const nextRevision = configRevision(candidate.config)
    // Track committed revision even if configEditor.edit() disposed this fiber so queued concurrent CAS
    // writes return 409 config-changed instead of a generic disposed error.
    lastCommittedRevision = nextRevision
    // DSH normally restarts (disposes) this plugin fiber INSIDE configEditor.edit().
    // Skip mutating the disposed instance, but still return the successful saved config to the caller!
    if (!disposed) {
      if (nextRevision !== revision) {
        lastRoute = null
        lastRouteBySession.clear()
        lastEffortByRoute.clear()
        clearPrewarm()
        registry.cancelWhere(() => true)
        resultCache.clear()
        cachedKeysByAnchor.clear()
        habitCacheBySession.clear()
        offeredTexts.clear()
        requestMemory.clear()
        offerMetaById.clear()
        offerTextById.clear()
        suggestionDispatches.clear()
      }
      effective = candidate
      revision = nextRevision
      configErrors = [...candidate.errors]
      // 宿主若没有重启本插件（配置写入通常会重启），预算上限与时区也要跟着新配置走。
      if (typeof options.onConfigChange === 'function') {
        try {
          options.onConfigChange(effective.config)
        } catch {
          /* 观察者失败不影响配置写入 */
        }
      }
    }
    return operationResult(OPERATION_CONFIG_SET, {
      config: candidate.config,
      configRevision: nextRevision,
      configErrors: [...candidate.errors],
      restarted: persisted.restarted === true,
    })
  }

  function statusValue(statusOptions) {
    const capabilities = typeof adapter.capabilities === 'function'
      ? adapter.capabilities()
      : { connectionFetch: adapter.connectionAvailable, configEditor: adapter.configEditorAvailable }
    let route = null
    try {
      if (modelProvider !== null && !isFixedTestMode(effective.config)) {
        const resolved = lastRoute ?? modelProvider.previewRoute(effective.config)
        route = resolved.ok === true
          ? { provider: resolved.provider, model: resolved.model, source: resolved.source, reasoningEffort: resolved.reasoningEffort ?? '' }
          : { error: resolved.reason }
      }
    } catch {
      route = { error: 'route-unavailable' }
    }
    let hostCaps = null
    try { hostCaps = getHostCapabilities() } catch { hostCaps = null }
    let logExcluded = false
    try { logExcluded = Boolean(isSessionLogExcluded()) } catch { logExcluded = false }
    return {
      ...currentConfigStatus(),
      // The page compares this with its own bundle version (restart pending?).
      version: PLUGIN_VERSION,
      localBuild: statusOptions?.localBuild ?? adapter.localBuild?.(statusOptions) ?? { runningId: null, installedId: null, state: 'unknown', canApply: false, reason: 'update-unavailable' },
      enabled: effective.config.enabled,
      mode: providerMode(effective.config),
      route,
      modelMode: effective.config.modelMode,
      routeP50: currentRouteP50(''),
      promptVersion: PROMPT_VERSION,
      capabilities: { ...capabilities, sessionState: true, sendClaim: adapter.sendClaimAvailable?.() === true, cachePeek: true, routeTest: true },
      mainPrefixStatus: {
        enabled: effective.config.reuseMainPrefix === true,
        redactOff: effective.config.redactSecrets !== true,
        hostSupported: Boolean(hostCaps?.mainPrefixSupported ?? hostCaps?.supported),
        sessionLogExcluded: hostCaps?.sessionLogService !== true || logExcluded,
      },
      budget: ledger !== null && typeof ledger.snapshot === 'function' ? ledger.snapshot() : null,
      diagnostics: diagnostics.snapshot(),
      offerTtlMs: OFFER_TTL_MS,
      inflight: registry.activeCount(),
      dismissed: dismissedIds.size,
      accepted: acceptedIds.size,
    }
  }

  /** Cancel live/keep-alive productions and evict stale session caches when a session advances. */
  function invalidateSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    clearPrewarm(sessionId)
    registry.cancelWhere((owner) => owner?.sessionId === sessionId)
    sessionState.invalidateSessionOffers?.(sessionId)
    const prefix = `${sessionId}\u0000`
    for (const key of resultCache.keys()) {
      if (key.startsWith(prefix)) {
        resultCache.delete(key)
        unindexCacheKey(key)
      }
    }
    habitCacheBySession.delete(sessionId)
    for (const [reqId, entry] of requestMemory) {
      if (entry?.response?.anchor?.sessionId === sessionId) requestMemory.delete(reqId)
    }
    for (const [offerId, metaEntry] of offerMetaById.entries()) {
      if (metaEntry?.request?.anchor?.sessionId === sessionId) offerMetaById.delete(offerId)
    }
    for (const [offerId, textEntry] of offerTextById.entries()) {
      if (textEntry?.sessionId === sessionId) offerTextById.delete(offerId)
    }
    offeredTexts.deletePrefix(prefix)
  }

  function dispose() {
    disposed = true
    if (idleSweepTimer !== undefined) {
      clearTimeout(idleSweepTimer)
      idleSweepTimer = undefined
    }
    clearPrewarm()
    unsubscribeSessionState()
    registry.dispose()
    resultCache.clear()
    cachedKeysByAnchor.clear()
    habitCacheBySession.clear()
    routeLatencyRing.clear()
    lastEffortByRoute.clear()
    lastRouteBySession.clear()
    offeredTexts.clear()
    requestMemory.clear()
    offerMetaById.clear()
    offerTextById.clear()
    recentDismissedKeysBySession.clear()
    recentAcceptedByHash.clear()
    suggestionDispatches.clear()
    clearContextCaches()
    clearSemanticFilterCache()
    diagnostics.record('service-dispose')
  }

  return { handle, statusValue, invalidateSession, prewarmTurn, dispose, get revision() { return revision } }
}

/**
 * 模型调用是怎样结束的（结算用）：走到 finish 时是 finish 的种类，流中途抛错是
 * 'threw'，没有任何说明时按 'missing'（没有走到 finish，保守处理）。
 */
function finishKindOf(outcome) {
  if (typeof outcome?.finishKind === 'string' && outcome.finishKind !== '') return outcome.finishKind
  if (outcome?.kind === 'raw') return 'stop'
  const match = typeof outcome?.reason === 'string' ? /^finish-([a-z-]+)/.exec(outcome.reason) : null
  return match !== null ? match[1] : 'missing'
}

function defaultRandomId() {
  try {
    if (typeof crypto === 'object' && crypto !== null && typeof crypto.randomUUID === 'function') {
      return `nmp-${crypto.randomUUID()}`
    }
  } catch {
    /* fall through */
  }
  return `nmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
