// 持久化派发账本与每日预算（Host）。
//
// 为什么是插件私有 JSON（方案 §六 取舍）：
// - `ctx.storageDomain` 依赖 `@deepseek-ai/dsh-storage-domain` 与 zod 的跨包
//   schema 身份，P0 未验证；linked 插件当前无法解析这些包；
// - 参考实现使用 `<DSH_HOME>/<name>.json` + temp+rename 已是生产可用路径。
//   本插件使用 `<DSH_HOME>/next-message-predictor/ledger.json`，不写 storages/ 或 sessions/。
//
// 语义（方案 §六 / §八）：
// - 派发前先持久记录“派发标记 + 预算预留 + 本回合调用次数”，写入失败则不调用模型；
// - 自动派发账本保留 24 小时（不保存正文），重启后不会无依据重算旧回合；
// - 每回合的模型调用次数（自动、手动）同样落盘，保留 24 小时，重启后不重新计数；
// - 每日聚合按配置时区的日历日，保留 7 天；
// - 不承诺提供商侧精确一次计费，也不能跨物理尝试精确计费。
//
// 每日 token 分三类，每日上限按三者之和计算：
// - 实测（inputTokens / outputTokens / reasoningTokens）：服务商报告的用量；
// - 估算（estimatedTokens）：已经结束、但用量没有（完整）报告的调用。能拿到的
//   部分按实测记，只估算缺的部分，规则见 chargeForCall；
// - 预留（reservedTokens）：正在进行的调用。结算时转成实测或估算。
// 加载账本时没有任何调用在进行（同一进程内的多个实例共用一份状态，见
// shareWithinProcess），所以文件里残留的预留都属于上一个进程：转成估算并记日志。
//
// 并发假设：DSH 单 Host 进程、预测服务全局并发 1；本模块串行写。多实例共享
// DSH_HOME 时没有跨进程锁（已知限制，写入是原子替换，最坏情况是账本被后写者覆盖）。

import { randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { copyFileWithRetry, readFileWithRetry, unlinkWithRetry, writeJsonAtomic } from './atomic-json.js'

const DISPATCH_TTL_MS = 24 * 60 * 60 * 1000
/** 回合调用次数的保留时间：与派发标记相同。 */
const TURN_TTL_MS = DISPATCH_TTL_MS
/** 派发记录数量上限（与 MAX_TURNS 对称，防止高频调用撑爆 ledger.json）。 */
const MAX_DISPATCHES = 2000
/** 回合记录的数量上限（每日请求数上限之外的第二道边界）。 */
const MAX_TURNS = 2000
/** 损坏备份文件数量上限，避免重启循环无限堆满目录。 */
const MAX_CORRUPT_BACKUPS = 5
const BUDGET_KEEP_DAYS = 7
/** 同一回合未展示时可重派发的最大物理尝试数（B05）。 */
const MAX_UNSHOWN_ATTEMPTS = 2
/** 自动预测每回合最多几次模型调用：一次，加上 B05 允许的一次补发。 */
export const MAX_AUTO_CALLS_PER_TURN = MAX_UNSHOWN_ATTEMPTS
/** 与 request-registry 的默认值一致。 */
const DEFAULT_MANUAL_LIMIT = 3
const SCHEMA_VERSION = 2
/** 这些推理档位不产生推理 token。 */
export const NO_REASONING_EFFORTS = new Set(['off', 'none', 'no-thinking', 'disabled'])
/** 调用已经开始、但流没有走到 finish 的结束方式。 */
const INTERRUPTED_FINISH = new Set(['threw', 'missing', 'orphaned'])

/** 同一进程内按文件路径共用的状态（插件重启 = 同一进程里重新 apply）。 */
const SHARED_STORES = Symbol.for('dsh-next-message-predictor.ledger-stores.v2')

const DAY_KEY_FORMATTERS = new Map()
const DAY_KEY_MINUTE_CACHE = new Map()

/** 计算一个 IANA 时区下的日历日键（YYYY-MM-DD）。 */
export function dayKey(nowMs, timeZone) {
  const tz = typeof timeZone === 'string' && timeZone !== '' ? timeZone : 'UTC'
  const bucket = Math.floor(nowMs / 60_000)
  const cacheKey = `${tz}\0${bucket}`
  const cached = DAY_KEY_MINUTE_CACHE.get(cacheKey)
  if (cached !== undefined) return cached
  const date = new Date(nowMs)
  if (!Number.isFinite(date.getTime())) return '1970-01-01'
  try {
    let formatter = DAY_KEY_FORMATTERS.get(tz)
    if (formatter === undefined) {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
      if (DAY_KEY_FORMATTERS.size >= 32) DAY_KEY_FORMATTERS.clear()
      DAY_KEY_FORMATTERS.set(tz, formatter)
    }
    const result = formatter.format(date)
    if (DAY_KEY_MINUTE_CACHE.size >= 512) DAY_KEY_MINUTE_CACHE.delete(DAY_KEY_MINUTE_CACHE.keys().next().value)
    DAY_KEY_MINUTE_CACHE.set(cacheKey, result)
    return result
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

function isObject(value) {
  return value !== null && typeof value === 'object'
}

/** A JSON object (not an array, not null). */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Ledger schema versions this build can read: v1 (0.4.x and earlier) and v2 (current). */
const SUPPORTED_SCHEMA_VERSIONS = new Set([1, SCHEMA_VERSION])

/**
 * Check the loaded ledger's structure before normalization.
 *
 * A file that parses as JSON but has the wrong shape must not be treated as a
 * valid empty ledger: required maps have to be objects (not arrays, strings or
 * null), and every record inside them has to be an object. v1 has no `turns`;
 * v2 requires all three maps.
 * @returns {{ok:true, version:number} | {ok:false, reason:string}}
 */
function inspectLedgerStructure(raw) {
  if (!isPlainRecord(raw)) return { ok: false, reason: 'invalid-structure' }
  const version = raw.schemaVersion
  if (typeof version !== 'number' || !Number.isSafeInteger(version)) return { ok: false, reason: 'invalid-structure' }
  if (!SUPPORTED_SCHEMA_VERSIONS.has(version)) return { ok: false, reason: 'unsupported-version' }
  const required = version >= 2 ? ['dispatches', 'turns', 'budgetDays'] : ['dispatches', 'budgetDays']
  for (const key of required) {
    if (!isPlainRecord(raw[key])) return { ok: false, reason: 'invalid-structure' }
  }
  if (raw.turns !== undefined && !isPlainRecord(raw.turns)) return { ok: false, reason: 'invalid-structure' }
  for (const key of ['dispatches', 'turns', 'budgetDays']) {
    const map = raw[key]
    if (map === undefined) continue
    for (const value of Object.values(map)) {
      if (!isPlainRecord(value)) return { ok: false, reason: 'invalid-structure' }
    }
  }
  return { ok: true, version }
}

/**
 * 一次已派发调用应计入每日额度的 token：实测部分与估算部分分开。
 *
 * 输入：
 * - inputTokens / maxOutputTokens：预留时的输入估算与输出上限（预留 = 两者之和）；
 * - usage：服务商报告的用量（可能不完整）；partialUsage：流中断前收到的用量；
 * - finishKind：'stop' | 'max-tokens' | 'aborted' | 'error' | 'unknown'（流走到了 finish）
 *   或 'threw' | 'missing' | 'orphaned'（没有走到）；缺省表示旧调用方，见下；
 * - observedOutputTokens：已收到的输出文字的估算 token；
 * - reasoningRuledOut：本次调用的推理档位确定不产生推理 token。
 *
 * 规则：
 * - 输入：服务商报告了（输入 + 缓存读写 > 0）就按实测，否则按预留时的估算；
 * - 输出：流走到 finish 且报告了输出 token 就按实测（含推理）；
 *   否则正常结束（stop）且确定没有推理时，按收到的文字估算；
 *   其余情况（被截断、超时、取消、出错、中途断开）按输出上限计，且不少于已收到的部分——
 *   看不到的推理、服务商已生成但没送达的部分只有上限能兜住。
 * - 旧调用方（没有 finishKind）：有 usage 按实测，没有按整笔预留估算。
 *
 * @returns {{inputTokens:number, outputTokens:number, reasoningTokens:number, estimatedTokens:number, estimated:boolean}}
 */
export function chargeForCall(input) {
  const reserved = count(input?.reservedTokens)
  const usage = isObject(input?.usage) ? input.usage : isObject(input?.partialUsage) ? input.partialUsage : null
  const finishKind = typeof input?.finishKind === 'string' ? input.finishKind : ''
  if (finishKind === '') {
    if (usage !== null) {
      return {
        inputTokens: count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens),
        outputTokens: count(usage.outputTokens),
        reasoningTokens: count(usage.reasoningTokens),
        estimatedTokens: 0,
        estimated: false,
      }
    }
    return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, estimatedTokens: reserved, estimated: true }
  }
  const cap = Number.isFinite(Number(input?.maxOutputTokens)) ? count(input.maxOutputTokens) : 0
  const inputEstimate = Number.isFinite(Number(input?.inputTokens)) && input?.inputTokens !== undefined
    ? count(input.inputTokens)
    : Math.max(0, reserved - cap)
  const observed = count(input?.observedOutputTokens)
  const finished = !INTERRUPTED_FINISH.has(finishKind)
  const result = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, estimatedTokens: 0, estimated: false }

  const reportedInput = usage === null ? 0 : count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens)
  if (reportedInput > 0) result.inputTokens = reportedInput
  else result.estimatedTokens += inputEstimate

  const outputReported = usage !== null && usage === input?.usage && usage.outputTokens !== undefined && usage.outputTokens !== null && Number.isFinite(Number(usage.outputTokens))
  if (finished && outputReported && (count(usage.outputTokens) > 0 || finishKind === 'stop')) {
    result.outputTokens = count(usage.outputTokens)
    result.reasoningTokens = count(usage.reasoningTokens)
  } else if (finishKind === 'stop' && input?.reasoningRuledOut === true) {
    result.estimatedTokens += observed
  } else {
    result.estimatedTokens += Math.max(cap, observed)
  }
  result.estimated = reportedInput === 0 || result.estimatedTokens > 0
  return result
}

function emptyState() {
  return { schemaVersion: SCHEMA_VERSION, dispatches: Object.create(null), turns: Object.create(null), budgetDays: Object.create(null), updatedAt: 0 }
}

const UNSAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function emptyDay() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    /** 用量（全部或部分）是估算的调用数。 */
    unknownUsage: 0,
    /** 正在进行的调用的预留。 */
    reservedTokens: 0,
    /** 已结束、用量没有（完整）报告的调用的估算。 */
    estimatedTokens: 0,
    /** 其中由上一个进程遗留的预留转成估算的调用数。 */
    orphanedCalls: 0,
  }
}

/**
 * Normalize a structurally valid ledger into the in-memory state.
 * Records that cannot be used are dropped and counted so the caller can mark
 * the load as damaged instead of silently presenting a smaller, "complete"
 * ledger.
 * @returns {{state: object, dropped: number}}
 */
function normalizeState(raw) {
  const state = emptyState()
  let dropped = 0
  if (raw === null || typeof raw !== 'object') return { state, dropped }
  if (raw.dispatches !== null && typeof raw.dispatches === 'object') {
    for (const [key, value] of Object.entries(raw.dispatches)) {
      if (UNSAFE_OBJ_KEYS.has(key) || !isPlainRecord(value) || typeof value.at !== 'number') {
        dropped += 1
        continue
      }
      // 旧账本没有 shown 字段：保守视为已展示，避免升级后重复花费。
      const shown = value.shown === false ? false : true
      state.dispatches[key] = {
        at: value.at,
        day: typeof value.day === 'string' ? value.day : '',
        trigger: typeof value.trigger === 'string' ? value.trigger : '',
        provider: typeof value.provider === 'string' ? value.provider : '',
        model: typeof value.model === 'string' ? value.model : '',
        configRevision: typeof value.configRevision === 'number' ? value.configRevision : 0,
        shown,
        attempt: Number.isSafeInteger(value.attempt) && value.attempt > 0 ? value.attempt : 1,
        reserved: count(value.reserved),
      }
    }
  }
  if (raw.turns !== null && typeof raw.turns === 'object') {
    for (const [key, value] of Object.entries(raw.turns)) {
      if (UNSAFE_OBJ_KEYS.has(key) || !isPlainRecord(value) || typeof value.at !== 'number') {
        dropped += 1
        continue
      }
      state.turns[key] = {
        at: value.at,
        auto: Number.isSafeInteger(value.auto) && value.auto > 0 ? value.auto : 0,
        manual: Number.isSafeInteger(value.manual) && value.manual > 0 ? value.manual : 0,
      }
    }
  }
  if (raw.budgetDays !== null && typeof raw.budgetDays === 'object') {
    for (const [day, value] of Object.entries(raw.budgetDays)) {
      if (UNSAFE_OBJ_KEYS.has(day) || !isPlainRecord(value)) {
        dropped += 1
        continue
      }
      const entry = emptyDay()
      for (const key of Object.keys(entry)) {
        if (typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0) entry[key] = value[key]
      }
      state.budgetDays[day] = entry
    }
  }
  if (typeof raw.updatedAt === 'number') state.updatedAt = raw.updatedAt
  return { state, dropped }
}

function newStore() {
  return {
    state: emptyState(),
    /** dispatchKey -> 被本次 reserve 覆盖的旧记录与回合（用于 notDispatched 回滚）。 */
    reserveBackups: new Map(),
    loaded: false,
    loadPromise: null,
    mutations: Promise.resolve(),
    /** ok | missing（首次不存在）| corrupt（不可用：原因见 loadError）| read-error（读失败）。 */
    loadState: 'ok',
    /** corrupt 的原因：invalid-json | invalid-structure | data-dropped | unsupported-version。 */
    loadError: '',
    /** 最近一次写盘失败：内存里的结算尚未落盘，后续串行操作会重试写出。 */
    persistFailed: false,
    persistError: '',
    /** 有已结算但还没落盘的状态（重试写盘只写盘，不重复累加用量）。 */
    persistPending: false,
    deferTimer: undefined,
    modelPaused: false,
    pausePromise: null,
    pausePersistError: '',
  }
}

function toNullProtoMap(obj) {
  const out = Object.create(null)
  if (obj !== null && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (!UNSAFE_OBJ_KEYS.has(k)) out[k] = v
    }
  }
  return out
}

function normalizeLedgerStore(store) {
  if (store.state == null || typeof store.state !== 'object') store.state = emptyState()
  else {
    if (store.state.dispatches && Object.getPrototypeOf(store.state.dispatches) !== null) store.state.dispatches = toNullProtoMap(store.state.dispatches)
    if (store.state.turns && Object.getPrototypeOf(store.state.turns) !== null) store.state.turns = toNullProtoMap(store.state.turns)
    if (store.state.budgetDays && Object.getPrototypeOf(store.state.budgetDays) !== null) store.state.budgetDays = toNullProtoMap(store.state.budgetDays)
  }
  if (!(store.reserveBackups instanceof Map)) store.reserveBackups = new Map()
  if (typeof store.loaded !== 'boolean') store.loaded = false
  if (store.loadPromise === undefined) store.loadPromise = null
  if (store.mutations == null || typeof store.mutations.then !== 'function') store.mutations = Promise.resolve()
  if (typeof store.loadState !== 'string') store.loadState = 'ok'
  if (typeof store.loadError !== 'string') store.loadError = ''
  if (typeof store.persistFailed !== 'boolean') store.persistFailed = false
  if (typeof store.persistError !== 'string') store.persistError = ''
  if (typeof store.persistPending !== 'boolean') store.persistPending = false
  if (store.deferTimer === undefined) store.deferTimer = undefined
  if (typeof store.modelPaused !== 'boolean') store.modelPaused = false
  if (store.pausePromise === undefined) store.pausePromise = null
  if (typeof store.pausePersistError !== 'string') store.pausePersistError = ''
  return store
}

function sharedStore(filePath) {
  let stores = globalThis[SHARED_STORES]
  if (!(stores instanceof Map)) {
    stores = new Map()
    globalThis[SHARED_STORES] = stores
  }
  let store = stores.get(filePath)
  if (store === undefined) {
    store = newStore()
    stores.set(filePath, store)
  } else {
    normalizeLedgerStore(store)
  }
  return store
}

/**
 * @param {object} options
 * @param {string} options.homeDir - DSH home（`$DSH_HOME` 或 `~/.dsh`）。
 * @param {() => number} [options.now]
 * @param {() => string} [options.getTimeZone]
 * @param {() => {dailyRequestLimit:number, dailyTokenBudget:number}} [options.getLimits]
 * @param {(line:string) => void} [options.logger]
 * @param {boolean} [options.shareWithinProcess] - 同一进程里对同一文件的实例共用状态与写队列。
 *   插件在保存设置后会在同一进程里重新 apply；共用状态让新实例看到旧实例仍在进行的调用
 *   （不误当作遗留预留），也避免两个实例互相覆盖文件。测试默认不共用，以便模拟进程重启。
 */
export function createPersistentLedger(options) {
  const homeDir = options.homeDir
  const now = typeof options.now === 'function' ? options.now : Date.now
  const getTimeZone = typeof options.getTimeZone === 'function' ? options.getTimeZone : () => 'UTC'
  const getLimits = typeof options.getLimits === 'function'
    ? options.getLimits
    : () => ({ dailyRequestLimit: 200, dailyTokenBudget: 500000 })
  const logger = typeof options.logger === 'function' ? options.logger : () => {}
  const deferSettlePersist = options.deferSettlePersist === true
  const settlePersistDelayMs = Number.isFinite(Number(options.settlePersistDelayMs)) && Number(options.settlePersistDelayMs) >= 0
    ? Number(options.settlePersistDelayMs)
    : 150
  const filePath = join(homeDir, 'next-message-predictor', 'ledger.json')
  const pausePath = join(homeDir, 'next-message-predictor', 'ledger-paused.json')
  const store = options.shareWithinProcess === true ? sharedStore(filePath) : newStore()

  function cancelDeferredPersist() {
    if (store.deferTimer !== undefined) {
      clearTimeout(store.deferTimer)
      store.deferTimer = undefined
    }
  }

  function scheduleDeferredPersist(delayMs = settlePersistDelayMs) {
    store.persistPending = true
    if (store.deferTimer !== undefined) return
    store.deferTimer = setTimeout(() => {
      store.deferTimer = undefined
      // Check state INSIDE the serialized mutations queue so concurrent reserve() / modelPaused never causes double fsync or writes over paused ledger.
      const p = store.mutations.then(() => {
        if (store.persistPending === true && store.modelPaused !== true) return persist()
      })
      store.mutations = p.catch(() => {})
    }, delayMs)
    store.deferTimer?.unref?.()
  }

  function ensurePauseLoaded() {
    if (store.pausePromise != null) return store.pausePromise
    store.pausePromise = (async () => {
      try {
        // Any existing marker, even a damaged one, requires explicit recovery.
        await readFileWithRetry(pausePath)
        store.modelPaused = true
      } catch (error) {
        if (error.code !== 'ENOENT') store.modelPaused = true
      }
    })()
    return store.pausePromise
  }

  async function pruneCorruptBackups() {
    try {
      const dir = dirname(filePath)
      const names = await readdir(dir)
      const rawBackups = names.filter((n) => n.startsWith('ledger.json.corrupt-'))
      if (rawBackups.length <= MAX_CORRUPT_BACKUPS) return
      const dated = await Promise.all(rawBackups.map(async (name) => {
        const suffix = name.slice('ledger.json.corrupt-'.length)
        let ts = NaN
        const isoMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/u.exec(suffix)
        if (isoMatch !== null) {
          ts = Date.parse(`${isoMatch[1]}T${isoMatch[2]}:${isoMatch[3]}:${isoMatch[4]}.${isoMatch[5]}Z`)
        } else {
          const numMatch = /^(\d{10,})/u.exec(suffix)
          if (numMatch !== null) ts = Number(numMatch[1])
        }
        if (!Number.isFinite(ts)) {
          try { ts = (await stat(join(dir, name))).mtimeMs } catch { ts = 0 }
        }
        return { name, ts }
      }))
      dated.sort((a, b) => a.ts - b.ts || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const old of dated.slice(0, dated.length - MAX_CORRUPT_BACKUPS)) {
        await unlinkWithRetry(join(dir, old.name)).catch(() => {})
      }
    } catch {
      /* backup pruning failure must never block recovery */
    }
  }

  async function pauseModels() {
    store.modelPaused = true
    try {
      await writeJsonAtomic(pausePath, { schemaVersion: 1, paused: true, at: now(), reason: store.loadError })
      store.pausePersistError = ''
      return true
    } catch (error) {
      store.pausePersistError = error.code || 'write-failed'
      logger(`[next-message-predictor] ledger pause marker write failed (${store.pausePersistError})`)
      return false
    }
  }

  async function ensureLoaded() {
    await ensurePauseLoaded()
    if (store.loaded) {
      // A hot update can inherit the previous build's damaged shared store.
      if ((store.loadState === 'corrupt' || store.loadState === 'read-error') && store.modelPaused !== true) await pauseModels()
      return
    }
    if (store.loadPromise !== null) return store.loadPromise
    store.loadPromise = (async () => {
      let text
      try {
        text = await readFileWithRetry(filePath, 'utf8')
        store.loadState = 'ok'
      } catch (error) {
        const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
        if (code === 'ENOENT') {
          // 第一次启动：没有账本文件是正常状态，不冒充损坏。
          store.loadState = 'missing'
        } else {
          store.loadState = 'read-error'
          store.loadError = (code !== '' ? code : error instanceof Error ? error.message : 'unknown').slice(0, 80)
          logger(`[next-message-predictor] ledger load failed (${store.loadError}); model calls paused`)
        }
        text = undefined
      }
      store.state = emptyState()
      let sourceVersion = SCHEMA_VERSION
      if (text !== undefined) {
        let damage = ''
        try {
          const raw = JSON.parse(text)
          const inspected = inspectLedgerStructure(raw)
          if (!inspected.ok) {
            damage = inspected.reason
          } else {
            sourceVersion = inspected.version
            const normalized = normalizeState(raw)
            store.state = normalized.state
            if (normalized.dropped > 0) damage = 'data-dropped'
          }
        } catch {
          damage = 'invalid-json'
        }
        if (damage !== '') {
          // D03=B：保留损坏证据，暂停模型；未经显式恢复不得覆盖原账本。
          store.loadState = 'corrupt'
          store.loadError = damage
          const backup = `${filePath}.corrupt-${new Date(now()).toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
          let backedUp = false
          try {
            await copyFileWithRetry(filePath, backup)
            backedUp = true
            await pruneCorruptBackups()
          } catch (error) {
            const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
            logger(`[next-message-predictor] ledger damage backup failed (${code !== '' ? code : 'unknown'})`)
          }
          logger(
            `[next-message-predictor] ledger is not usable (${damage}); model calls paused` +
              (backedUp ? ` (damaged file kept as ${backup.slice(homeDir.length + 1)})` : ' (the damaged file could not be copied)'),
          )
        }
      }
      if (store.loadState === 'corrupt' || store.loadState === 'read-error') await pauseModels()
      recoverReservations(sourceVersion)
      store.loaded = true
      prune()
    })()
    return store.loadPromise
  }

  /**
   * 加载时把文件里的预留转成估算：此刻本进程没有任何调用在进行，残留的预留都属于
   * 上一个进程（崩溃、DSH 退出时调用还没结束）。转换不改变每日上限的计算结果。
   * 0.4.0 及更早的账本（schemaVersion 1）把“进行中的预留”和“用量未知调用的估算”
   * 混在 reservedTokens 里，也一并转成估算；那时用量未知的调用已计入 unknownUsage，
   * 崩溃遗留的调用则无法再区分，不补计数。
   */
  function recoverReservations(sourceVersion) {
    const state = store.state
    const orphans = new Map()
    for (const record of Object.values(state.dispatches)) {
      if (record.reserved > 0) {
        orphans.set(record.day, (orphans.get(record.day) ?? 0) + 1)
        record.reserved = 0
      }
    }
    let tokens = 0
    for (const entry of Object.values(state.budgetDays)) {
      if (entry.reservedTokens > 0) {
        entry.estimatedTokens += entry.reservedTokens
        tokens += entry.reservedTokens
        entry.reservedTokens = 0
      }
    }
    let calls = 0
    for (const [day, number] of orphans) {
      const entry = state.budgetDays[day]
      if (entry === undefined) continue
      // v1 ledgers already counted unknownUsage when recording reserved tokens.
      if (sourceVersion >= SCHEMA_VERSION) entry.unknownUsage += number
      entry.orphanedCalls += number
      calls += number
    }
    if (tokens > 0 || calls > 0) store.persistPending = true
    if (sourceVersion < SCHEMA_VERSION) {
      if (tokens > 0) logger(`[next-message-predictor] ledger from an earlier version: ${tokens} reserved tokens are now counted as estimated usage (the daily total is unchanged)`)
    } else if (tokens > 0 || calls > 0) {
      logger(`[next-message-predictor] ledger: ${calls} call(s) were still running when the previous process ended; their ${tokens} reserved tokens are now counted as estimated usage`)
    }
  }

  function today() {
    return dayKey(now(), getTimeZone())
  }

  function dayEntry(day) {
    if (!Object.hasOwn(store.state.budgetDays, day)) store.state.budgetDays[day] = emptyDay()
    return store.state.budgetDays[day]
  }

  let lastPruneAt = 0
  let lastPruneDay = ''
  let cachedKeepDaysKey = ''
  let cachedKeepDaysSet = null

  function prune(force = false) {
    const state = store.state
    const ts = now()
    const tz = getTimeZone()
    const day = dayKey(ts, tz)
    if (
      !force &&
      ts >= lastPruneAt &&
      ts - lastPruneAt < 60_000 &&
      day === lastPruneDay &&
      Object.keys(state.dispatches).length <= MAX_DISPATCHES &&
      Object.keys(state.turns).length <= MAX_TURNS
    ) {
      return
    }
    lastPruneAt = ts
    lastPruneDay = day
    const cutoff = ts - DISPATCH_TTL_MS
    for (const [key, entry] of Object.entries(state.dispatches)) {
      if (entry.at < cutoff) delete state.dispatches[key]
    }
    if (store.reserveBackups instanceof Map) {
      for (const [rk, rv] of store.reserveBackups) {
        if (!rv || !Object.hasOwn(state.dispatches, rv.dispatchKey)) store.reserveBackups.delete(rk)
      }
    }
    const dispatchKeysList = Object.keys(state.dispatches)
    if (dispatchKeysList.length > MAX_DISPATCHES) {
      // Evict oldest settled (reserved === 0) entries first so in-flight reservations stay intact.
      dispatchKeysList.sort((a, b) => {
        const ra = count(state.dispatches[a]?.reserved) > 0 ? 1 : 0
        const rb = count(state.dispatches[b]?.reserved) > 0 ? 1 : 0
        if (ra !== rb) return ra - rb
        return (state.dispatches[a]?.at ?? 0) - (state.dispatches[b]?.at ?? 0)
      })
      for (const key of dispatchKeysList.slice(0, dispatchKeysList.length - MAX_DISPATCHES)) {
        if (count(state.dispatches[key]?.reserved) > 0) break
        delete state.dispatches[key]
      }
    }
    const turnCutoff = ts - TURN_TTL_MS
    for (const [key, entry] of Object.entries(state.turns)) {
      if (entry.at < turnCutoff) delete state.turns[key]
    }
    const turnKeys = Object.keys(state.turns)
    if (turnKeys.length > MAX_TURNS) {
      turnKeys.sort((a, b) => state.turns[a].at - state.turns[b].at)
      for (const key of turnKeys.slice(0, turnKeys.length - MAX_TURNS)) delete state.turns[key]
    }
    const keepKey = `${day}\0${tz}`
    let keepDays = cachedKeepDaysSet
    if (keepDays === null || cachedKeepDaysKey !== keepKey) {
      keepDays = new Set()
      // Step by 12 hours so 23-hour DST spring-forward days are never skipped.
      for (let i = 0; i <= (BUDGET_KEEP_DAYS + 1) * 2; i += 1) {
        keepDays.add(dayKey(ts - i * 12 * 60 * 60 * 1000, tz))
      }
      cachedKeepDaysKey = keepKey
      cachedKeepDaysSet = keepDays
    }
    for (const d of Object.keys(state.budgetDays)) {
      if (!keepDays.has(d)) delete state.budgetDays[d]
    }
  }

  /**
   * 原子替换账本：同一目录写临时文件，异步句柄写入 + fsync 刷盘 + 关闭，再 rename。
   * 不在 Host 热路径用同步 API。任意失败路径关闭句柄、尽力清理本次 temp，不动原账本；
   * 清理失败不掩盖原始错误。fsync 只保证本机文件内容已落盘，不承诺所有平台的
   * rename 元数据在物理掉电下都具备保证（Windows/Linux 均由 rename 提供原子替换）。
   */
  async function persist() {
    cancelDeferredPersist()
    try {
      await writeJsonAtomic(filePath, { ...store.state, schemaVersion: SCHEMA_VERSION, updatedAt: now() })
      store.persistFailed = false
      store.persistError = ''
      store.persistPending = false
      return true
    } catch (error) {
      store.persistFailed = true
      store.persistError = (error instanceof Error ? error.message : String(error)).slice(0, 120)
      logger(`[next-message-predictor] ledger write failed: ${store.persistError}`)
      return false
    }
  }

  async function recover(input) {
    await ensureLoaded()
    if (input?.mode !== 'reload' && input?.mode !== 'reset') return { ok: false, reason: 'bad-request' }
    if (input.mode === 'reset' && input.confirm !== true) return { ok: false, reason: 'ledger-confirm-required' }
    if (store.modelPaused !== true) return { ok: false, reason: 'ledger-not-paused' }
    // Keep the latch on disk until both the replacement and recovery have completed.
    if (!(await pauseModels())) return { ok: false, reason: 'ledger-recovery-failed' }
    let candidate = emptyState()
    let version = SCHEMA_VERSION
    try {
      if (input.mode === 'reload') {
        const raw = JSON.parse(await readFileWithRetry(filePath, 'utf8'))
        const inspected = inspectLedgerStructure(raw)
        if (!inspected.ok) return { ok: false, reason: 'ledger-still-damaged' }
        const normalized = normalizeState(raw)
        if (normalized.dropped > 0) return { ok: false, reason: 'ledger-still-damaged' }
        candidate = normalized.state
        version = inspected.version
      } else {
        // A reset cannot silently discard even a readable, manually repaired ledger.
        try {
          const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
          await copyFileWithRetry(filePath, `${filePath}.corrupt-${stamp}-${Math.random().toString(36).slice(2, 8)}`)
          await pruneCorruptBackups()
        } catch (error) {
          if (error.code !== 'ENOENT') return { ok: false, reason: 'ledger-recovery-failed' }
        }
      }
    } catch {
      return { ok: false, reason: 'ledger-still-damaged' }
    }
    const previous = store.state
    const pendingBeforeRecover = store.persistPending
    store.state = candidate
    recoverReservations(version)
    prune(true)
    if (!(await persist())) {
      store.state = previous
      store.persistPending = pendingBeforeRecover
      return { ok: false, reason: 'ledger-recovery-failed' }
    }
    try { await unlinkWithRetry(pausePath) } catch {
      // The replacement ledger is already written cleanly on disk; keep loadState healthy
      // so the next recovery retry only needs to unlink pausePath without re-backing up as corrupt.
      store.loadState = 'ok'
      store.loadError = ''
      return { ok: false, reason: 'ledger-recovery-failed' }
    }
    store.modelPaused = false
    store.pausePersistError = ''
    store.loadState = 'ok'
    store.loadError = ''
    store.reserveBackups.clear()
    return { ok: true }
  }

  /**
   * 之前的结算没有落盘时，在串行队列里重试写出当前内存状态。重试只写盘，
   * 不再次累加用量，也不重发模型请求；成功后才清除“未落盘”标记。
   */
  async function flushPendingPersist() {
    if (store.persistPending !== true) return
    const ok = await persist()
    if (ok) logger('[next-message-predictor] ledger write recovered: pending settlement is now on disk')
  }

  function serialize(action) {
    return (input) => {
      const pending = store.mutations.then(() => action(input))
      store.mutations = pending.catch(() => {})
      return pending
    }
  }

  /**
   * 某个回合是否已有“已展示或已用尽重试额度”的派发记录（跨重启）。
   * 未展示且仍有重试额度的记录不算，允许 B05 的“重启后补发一次”。
   */
  function hasDispatch(key) {
    if (typeof key !== 'string' || !Object.hasOwn(store.state.dispatches, key)) return false
    const record = store.state.dispatches[key]
    if (record === undefined || record.at < now() - DISPATCH_TTL_MS) return false
    return record.shown === true || (Number(record.attempt) || 1) >= MAX_UNSHOWN_ATTEMPTS
  }

  function manualLimitOf(value) {
    return Number.isInteger(value) && value > 0 ? value : DEFAULT_MANUAL_LIMIT
  }

  /** 某回合已经花掉的模型调用次数（跨重启；只读）。 */
  function turnCalls(turnKey) {
    const record = typeof turnKey === 'string' && Object.hasOwn(store.state.turns, turnKey) ? store.state.turns[turnKey] : undefined
    if (record === undefined || record.at < now() - TURN_TTL_MS) return { auto: 0, manual: 0 }
    return { auto: record.auto, manual: record.manual }
  }

  /** 按持久记录，这一回合是否还能为该触发方式调用模型。 */
  function turnCredit(turnKey, trigger, manualLimit) {
    const calls = turnCalls(turnKey)
    return trigger === 'manual' ? calls.manual < manualLimitOf(manualLimit) : calls.auto < MAX_AUTO_CALLS_PER_TURN
  }

  /** 预算是否允许一次新派发（基于内存聚合，不做写盘）。 */
  function canReserve(estimate, day = today()) {
    if (store.modelPaused === true) return { ok: false, reason: 'ledger-paused' }
    const entry = store.state.budgetDays[day] ?? emptyDay()
    const limits = getLimits()
    const inputTokens = count(estimate?.inputTokens)
    const maxOutputTokens = count(estimate?.maxOutputTokens)
    const reserved = inputTokens + maxOutputTokens
    if (entry.requests + 1 > limits.dailyRequestLimit) return { ok: false, reason: 'daily-request-limit' }
    if (committedTokens(entry) + reserved > limits.dailyTokenBudget) {
      return { ok: false, reason: 'daily-token-budget' }
    }
    return { ok: true, reservedTokens: reserved, inputTokens, maxOutputTokens }
  }

  /**
   * 派发前持久化：派发标记 + 预算预留 + 本回合调用次数，一次原子写入。
   * 写盘失败时全部回滚，次数不被占用。
   * @returns {Promise<{ok:true, reservedTokens:number, inputTokens:number, maxOutputTokens:number, day:string} | {ok:false, reason:string}>}
   */
  async function reserve(input) {
    await ensureLoaded()
    if (store.modelPaused === true) return { ok: false, reason: 'ledger-paused' }
    // Coalesce a healthy pending deferred settlement into reserve()'s single fsync (saving 20-60ms on NTFS).
    // Flush eagerly on prior disk-write failure OR unflushed startup recovery (no deferTimer armed).
    if (store.persistFailed === true || (store.persistPending === true && store.deferTimer === undefined)) await flushPendingPersist()
    // A failed reserve rolls the memory state back to the previous one. Only a
    // settlement that was already waiting before this reserve still needs a write;
    // otherwise the rollback matches the disk again and claiming "pending" would
    // misreport a settlement that does not exist.
    const pendingBeforeReserve = store.persistPending === true
    prune()
    const key = typeof input?.dispatchKey === 'string' ? input.dispatchKey : ''
    if (key === '' || UNSAFE_OBJ_KEYS.has(key)) return { ok: false, reason: 'bad-dispatch-key' }
    if (hasDispatch(key)) return { ok: false, reason: 'already-dispatched' }
    const trigger = typeof input.trigger === 'string' ? input.trigger : ''
    const turnKey = typeof input.turnKey === 'string' ? input.turnKey : ''
    if (turnKey !== '' && UNSAFE_OBJ_KEYS.has(turnKey)) return { ok: false, reason: 'bad-turn-key' }
    if (turnKey !== '' && !turnCredit(turnKey, trigger, input.manualLimit)) return { ok: false, reason: 'turn-limit' }
    const day = today()
    const check = canReserve(input.estimate, day)
    if (!check.ok) return check
    const state = store.state
    const reservationId = randomUUID()
    const existing = state.dispatches[key]
    const prevDispatch = existing === undefined ? undefined : { ...existing }
    const prevTurn = turnKey !== '' && state.turns[turnKey] !== undefined ? { ...state.turns[turnKey] } : undefined
    const prevDay = state.budgetDays[day] !== undefined ? { ...state.budgetDays[day] } : undefined
    const shown = existing?.shown === true
    const attempt = existing === undefined ? 1 : (Number(existing.attempt) || 1) + 1
    const existingReserved = count(existing?.reserved)
    state.dispatches[key] = {
      at: now(),
      day,
      trigger,
      provider: typeof input.provider === 'string' ? input.provider : '',
      model: typeof input.model === 'string' ? input.model : '',
      configRevision: typeof input.configRevision === 'number' ? input.configRevision : 0,
      shown,
      attempt,
      reserved: existingReserved + check.reservedTokens,
      lastReservationId: reservationId,
    }
    if (turnKey !== '') {
      const record = state.turns[turnKey] !== undefined && state.turns[turnKey].at >= now() - TURN_TTL_MS
        ? state.turns[turnKey]
        : { at: 0, auto: 0, manual: 0 }
      if (trigger === 'manual') record.manual += 1
      else record.auto += 1
      record.at = now()
      state.turns[turnKey] = record
    }
    const entry = dayEntry(day)
    entry.requests += 1
    entry.reservedTokens += check.reservedTokens
    const ok = await persist()
    if (ok === false) {
      if (prevDispatch === undefined) delete state.dispatches[key]
      else state.dispatches[key] = prevDispatch
      if (turnKey !== '') {
        if (prevTurn === undefined) delete state.turns[turnKey]
        else state.turns[turnKey] = prevTurn
      }
      if (prevDay === undefined) delete state.budgetDays[day]
      else state.budgetDays[day] = prevDay
      store.persistPending = pendingBeforeReserve
      // Re-arm deferred settlement flush after a transient write failure during reserve() coalesce.
      if (pendingBeforeReserve && deferSettlePersist && store.modelPaused !== true) {
        scheduleDeferredPersist(Math.max(settlePersistDelayMs, 1000))
      }
      return { ok: false, reason: 'ledger-write-failed' }
    }
    // Key rollback backup by unique reservationId (not dispatchKey) so an aborted-but-unwinding
    // attempt settling concurrently can never clobber a newer retry's reservation or backup.
    store.reserveBackups.set(reservationId, {
      dispatchKey: key,
      turnKey,
      trigger,
      reservedTokens: check.reservedTokens,
      day,
    })
    return {
      ok: true,
      reservationId,
      reservedTokens: check.reservedTokens,
      inputTokens: check.inputTokens,
      maxOutputTokens: check.maxOutputTokens,
      day,
    }
  }

  /**
   * 完成后结算：预留转为实测或估算（chargeForCall）；notDispatched 时整笔撤销。
   * @returns {Promise<boolean>} 是否成功写盘（失败只记录，不影响本次响应）。
   */
  async function settle(input) {
    await ensureLoaded()
    const key = input?.dispatchKey
    const reservationId = typeof input?.reservationId === 'string' && input.reservationId !== '' ? input.reservationId : null
    const backupKey = reservationId !== null ? reservationId : key
    if (store.modelPaused === true) {
      if (backupKey !== undefined && backupKey !== null) store.reserveBackups.delete(backupKey)
      return false
    }
    if (!deferSettlePersist) await flushPendingPersist()
    const state = store.state
    const backup = store.reserveBackups.get(backupKey)
    const day = (typeof backup?.day === 'string' && backup.day !== '' ? backup.day : null) ?? input?.day ?? today()
    // Idempotency guard: if caller supplied a reservationId that already settled, ignore duplicate settle calls.
    if (reservationId !== null && backup === undefined) return false
    store.reserveBackups.delete(backupKey)
    const reserved = backup !== undefined ? count(backup.reservedTokens) : count(input?.reservedTokens)
    if (input?.notDispatched === true) {
      const currentDispatch = typeof key === 'string' ? state.dispatches[key] : undefined
      if (backup === undefined && currentDispatch?.day !== day) return false
      const entry = dayEntry(day)
      let siblingActive = false
      for (const other of store.reserveBackups.values()) {
        if (other?.dispatchKey === key) {
          siblingActive = true
          break
        }
      }
      // Commutative decrement: never restore a stale snapshot that could resurrect an already-rolled-back sibling.
      if (currentDispatch !== undefined) {
        currentDispatch.reserved = Math.max(0, count(currentDispatch.reserved) - reserved)
        const nextAttempt = (Number(currentDispatch.attempt) || 1) - 1
        currentDispatch.attempt = Math.max(0, nextAttempt)
        if (currentDispatch.attempt <= 0 && currentDispatch.shown !== true && !siblingActive) {
          delete state.dispatches[key]
        }
      }
      if (backup !== undefined && backup.turnKey !== '' && state.turns[backup.turnKey] !== undefined) {
        const record = state.turns[backup.turnKey]
        const field = backup.trigger === 'manual' ? 'manual' : 'auto'
        record[field] = Math.max(0, record[field] - 1)
        if (record.auto === 0 && record.manual === 0) delete state.turns[backup.turnKey]
      }
      entry.requests = Math.max(0, entry.requests - 1)
      entry.reservedTokens = Math.max(0, entry.reservedTokens - reserved)
      if (deferSettlePersist) {
        scheduleDeferredPersist()
        return true
      }
      const undone = await persist()
      if (undone === false) store.persistPending = true
      return undone
    }
    const entry = dayEntry(day)
    const record = typeof key === 'string' ? state.dispatches[key] : undefined
    if (record !== undefined) record.reserved = Math.max(0, count(record.reserved) - reserved)
    entry.reservedTokens = Math.max(0, entry.reservedTokens - reserved)
    // B09e: DSH 的 TokenUsage.totalTokens = inputTokens + outputTokens +
    // cacheReadTokens + cacheWriteTokens，说明 inputTokens 已不含缓存命中；
    // 因此相加不会重复计费（cache 单列也保留在诊断里）。
    const charge = chargeForCall(input)
    entry.inputTokens += charge.inputTokens
    entry.outputTokens += charge.outputTokens
    entry.reasoningTokens += charge.reasoningTokens
    entry.estimatedTokens += charge.estimatedTokens
    if (charge.estimated) entry.unknownUsage += 1
    // When deferSettlePersist is enabled (production Host), commit in-memory immediately and coalesce
    // settle + subsequent markShown into 1 background fsync (eliminates 20-60ms post-LLM stall!).
    if (deferSettlePersist) {
      scheduleDeferredPersist()
      return true
    }
    // 实际用量已经发生：写盘失败时保留内存结算，标记未落盘，后续串行操作重试写出；
    // 不回滚实际结算，避免丢掉刚拿到的用量。
    const saved = await persist()
    if (saved === false) store.persistPending = true
    return saved
  }

  /** Fast zero-alloc read of today's committed tokens (measured + estimated + reserved). */
  function usedTokensToday() {
    const entry = store.state.budgetDays[today()]
    return entry === undefined ? 0 : committedTokens(entry)
  }

  /** 只读快照，供 status/设置页展示。 */
  function snapshot() {
    const day = today()
    const entry = store.state.budgetDays[day] ?? emptyDay()
    const limits = getLimits()
    const measuredTokens = entry.inputTokens + entry.outputTokens + entry.reasoningTokens
    const cutoff = now() - DISPATCH_TTL_MS
    let totalDispatches = 0
    let unshownDispatches = 0
    let inflightDispatches = 0
    for (const key in store.state.dispatches) {
      if (!Object.prototype.hasOwnProperty.call(store.state.dispatches, key)) continue
      totalDispatches += 1
      const record = store.state.dispatches[key]
      if (record.at >= cutoff) {
        if (record.shown !== true) unshownDispatches += 1
        if (record.reserved > 0) inflightDispatches += 1
      }
    }
    return {
      day,
      timeZone: getTimeZone(),
      ...entry,
      measuredTokens,
      /** 每日上限比较的数字：实测 + 估算 + 进行中的预留。 */
      usedTokens: committedTokens(entry),
      dailyRequestLimit: limits.dailyRequestLimit,
      dailyTokenBudget: limits.dailyTokenBudget,
      dispatches: totalDispatches,
      unshownDispatches,
      inflightDispatches,
      trackedTurns: Object.keys(store.state.turns).length,
      // 损坏/读失败时暂停模型；可解析的部分数字也不能当作完整用量。
      // 写盘失败时内存里的结算还没落盘，会在后续串行操作重试写出。
      ledgerState: store.loadState,
      ledgerError: store.loadError,
      modelPaused: store.modelPaused === true,
      pausePersistError: store.pausePersistError || '',
      persistPending: store.persistPending === true && store.deferTimer === undefined,
      persistError: store.persistError,
      file: '<DSH_HOME>/next-message-predictor/ledger.json',
    }
  }

  /** Mark this dispatch as actually shown to the user (B05). */
  async function markShown(dispatchKey) {
    await ensureLoaded()
    if (store.modelPaused === true) return false
    const record = typeof dispatchKey === 'string' && Object.hasOwn(store.state.dispatches, dispatchKey) ? store.state.dispatches[dispatchKey] : undefined
    if (record === undefined || record.shown === true) {
      if (!deferSettlePersist) await flushPendingPersist()
      return false
    }
    record.shown = true
    if (deferSettlePersist) {
      scheduleDeferredPersist()
      return true
    }
    await flushPendingPersist()
    const ok = await persist()
    if (ok === false) store.persistPending = true
    return ok !== false
  }

  /** Force any coalesced background settlement / markShown checkpoint to disk immediately. */
  async function flush() {
    cancelDeferredPersist()
    const pending = store.mutations.then(async () => {
      if (store.persistPending === true && store.modelPaused !== true) {
        await persist()
      }
    })
    store.mutations = pending.catch(() => {})
    await pending
  }

  /** 所有派发键（诊断用，不含正文）。 */
  function dispatchKeys() {
    return Object.keys(store.state.dispatches)
  }

  return {
    ensureLoaded,
    hasDispatch,
    turnCalls,
    turnCredit,
    canReserve,
    recover: serialize(recover),
    reserve: serialize(reserve),
    settle: serialize(settle),
    markShown: serialize(markShown),
    usedTokensToday,
    snapshot,
    dispatchKeys,
    flush,
    filePath,
  }
}

/** 计入每日上限的 token：实测 + 估算 + 进行中的预留。 */
function committedTokens(entry) {
  return entry.inputTokens + entry.outputTokens + entry.reasoningTokens + entry.estimatedTokens + entry.reservedTokens
}
