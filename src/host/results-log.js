// 持久化结果记录（O01）。
//
// 每次预测请求写一行 `<DSH_HOME>/next-message-predictor/events.jsonl`，不含正文：
// 时间、会话/回合/建议的哈希、触发方式、结果与原因、延迟、token、建议长度，
// 以及客户端回报的展示与最终去向；用户发出下一条消息时只把匹配分数写盘。
//
// 约束（PLAN O01）：
// - 文件 5 MB 轮换为 events.<timestamp>.jsonl，保留 14 天；
// - 不写建议正文、对话内容、会话 id 原文（只用稳定哈希）；
// - 写入失败只记日志，绝不影响预测本身；
// - 汇总提供 7 天展示率、采纳率、采纳后未修改率、弃权原因、延迟与日 token。
//
// 建议正文只在内存里短暂保留（最多 2 小时、最多 200 条），用于计算用户下一条
// 消息与建议的匹配度；写出后即丢弃，不落盘。
//
// 候选环里每一条都有来源：模型（model）、会话里重复发过的短消息（habit）、固定
// 短语（pinned）。落盘的只有各来源的条数和采纳的是哪一条；匹配分数只和模型的
// 候选比较，采纳率和延迟分位数也只统计模型。
//
// 保存设置会让插件在同一进程里重启：index.js 用 shareWithinProcess 让新旧实例
// 共用内存里的待匹配建议，屏幕上那条建议的去向和匹配不因重启而丢失。

import { mkdir, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { appendFileWithRetry, readFileWithRetry, renameWithRetry, statWithRetry, unlinkWithRetry, writeJsonAtomic } from './atomic-json.js'

import { normalizePhraseKey } from '../shared/output-validation.js'
import { normalizeAdapterUsage, sanitizeReasonCode } from './usage-accounting.js'

const HASH_SALT = 'dsh-next-message-predictor/results/v1'
const MAX_BYTES = 5 * 1024 * 1024
const KEEP_DAYS = 14
const PENDING_TTL_MS = 2 * 60 * 60 * 1000
const MAX_PENDING = 200
const MAX_SUMMARY_LINES = 50000
/** 汇总时每解析这么多行让出一次事件循环。 */
const SUMMARY_YIELD_EVERY = 4000
/** 轮换持续失败时，重复 warning 的最小间隔（首次失败立即记录）。 */
const ROTATE_FAILURE_LOG_MS = 10 * 60 * 1000
/** 时区 formatter 的有界缓存：真实时区很少，非法字符串不无限增长。 */
const MAX_DAY_FORMATTERS = 8
/** 汇总结果的缓存时间；期间有新记录写入就作废。 */
const SUMMARY_CACHE_MS = 15000

/** 稳定、不可逆的短哈希（只用于关联，不是安全边界）。 */
export function hashId(value) {
  try {
    return createHash('sha256').update(HASH_SALT).update('\u0000').update(String(value)).digest('hex').slice(0, 16)
  } catch {
    return 'hash-error'
  }
}

/** 归一化文本后按 Unicode code point 计数（历史字段名保留 Graphemes）。 */
export function matchScore(suggestion, message) {
  const normalize = (text) => Array.from(String(text ?? '').replace(/\s+/gu, ' ').trim())
  const a = normalize(suggestion)
  const b = normalize(message)
  if (a.length === 0 || b.length === 0) return { exact: false, prefixChars: 0, editRatio: 0, scoreExact: true, intentReversed: false, suggestionGraphemes: a.length, userGraphemes: b.length }
  const shortest = Math.min(a.length, b.length)
  let prefixChars = 0
  while (prefixChars < shortest && a[prefixChars] === b[prefixChars]) prefixChars += 1
  const maxLength = Math.max(a.length, b.length)
  // Trim equal edges before budgeting the dynamic program; long nearly-identical
  // strings can still receive an exact score. The count uses Unicode code points.
  let endA = a.length
  let endB = b.length
  while (endA > prefixChars && endB > prefixChars && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1 }
  const left = a.slice(prefixChars, endA)
  const right = b.slice(prefixChars, endB)
  let distance
  let scoreExact = true
  if (left.length === 0 || right.length === 0) {
    distance = Math.max(left.length, right.length)
  } else if (left.length * right.length <= 160000) {
    distance = levenshtein(left, right)
  } else {
    // With no shared characters all positions must be replaced or deleted.
    const chars = new Set(left)
    if (!right.some((char) => chars.has(char))) distance = Math.max(left.length, right.length)
    else {
      // Unknown distance: zero is a conservative similarity lower bound, not
      // a measured score. Persist its precision so consumers can distinguish it.
      distance = maxLength
      scoreExact = false
    }
  }
  const editRatio = 1 - distance / maxLength
  // F06 / N18: Detect negation/permission polarity reversal (e.g. "提交并推送" vs "不要提交并推送")
  // so a 91% character-overlap opposite instruction is never counted as an effective send!
  const sugNeg = MATCH_NEG_RE.test(String(suggestion ?? ''))
  const msgNeg = MATCH_NEG_RE.test(String(message ?? ''))
  const intentReversed = sugNeg !== msgNeg
  return {
    exact: a.length === b.length && prefixChars === a.length,
    prefixChars,
    editRatio: Math.max(0, Math.min(1, editRatio)),
    scoreExact,
    intentReversed,
    suggestionGraphemes: a.length,
    userGraphemes: b.length,
  }
}

function levenshtein(a, b) {
  let previous = new Uint32Array(b.length + 1)
  let current = new Uint32Array(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) previous[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i
    const ai = a[i - 1]
    for (let j = 1; j <= b.length; j += 1) {
      const del = previous[j] + 1
      const ins = current[j - 1] + 1
      const sub = previous[j - 1] + (ai === b[j - 1] ? 0 : 1)
      current[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub)
    }
    const tmp = previous
    previous = current
    current = tmp
  }
  return previous[b.length]
}

/** `events.2026-11-10T18-01-34-123Z.jsonl` (or with `-1` suffix) -> 轮换时刻（毫秒）；认不出时返回 null。 */
function rotationTime(name) {
  const match = /^events\.(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-[a-z0-9]+)?\.jsonl$/u.exec(name)
  if (match === null) return null
  const time = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`)
  return Number.isFinite(time) ? time : null
}

/**
 * 按实际时区复用 formatter。之前每行都 new Intl.DateTimeFormat，5 万行会同步
 * 阻塞约 3 秒；复用之后同一批数据的格式化只需几十毫秒。非法时区返回 null，
 * 由调用方降级为 UTC 日期，且不进入缓存。
 */
const DAY_FORMATTERS = new Map()

function dayFormatter(timeZone) {
  const zone = typeof timeZone === 'string' && timeZone !== '' ? timeZone : 'UTC'
  const cached = DAY_FORMATTERS.get(zone)
  if (cached !== undefined) return cached
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
  } catch {
    return null
  }
  if (DAY_FORMATTERS.size >= MAX_DAY_FORMATTERS) DAY_FORMATTERS.clear()
  DAY_FORMATTERS.set(zone, formatter)
  return formatter
}

const MATCH_NEG_RE = /(?:不要|先别|暂不|不用(?!谢)|无需|跳过|取消|禁止|不得|不准|(?<![特区分别类识告])别(?![人的处])|don['’]?t|do not|\b(?:never|skip|cancel|without)\b|\bno\b(?!-op\b))/iu
const DAY_KEY_MINUTE_CACHE = new Map()

function countCodePoints(text) {
  let n = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) i += 1
    }
    n += 1
  }
  return n
}

function dayKey(nowMs, timeZone) {
  const zone = typeof timeZone === 'string' && timeZone !== '' ? timeZone : 'UTC'
  const bucket = Math.floor(nowMs / 60_000)
  const cacheKey = `${zone}\0${bucket}`
  const cached = DAY_KEY_MINUTE_CACHE.get(cacheKey)
  if (cached !== undefined) return cached
  const date = new Date(nowMs)
  const formatter = dayFormatter(zone)
  if (formatter === null) return date.toISOString().slice(0, 10)
  const result = formatter.format(date)
  if (DAY_KEY_MINUTE_CACHE.size >= 512) DAY_KEY_MINUTE_CACHE.delete(DAY_KEY_MINUTE_CACHE.keys().next().value)
  DAY_KEY_MINUTE_CACHE.set(cacheKey, result)
  return result
}


/** 同一进程内按文件路径共用的状态（插件重启 = 同一进程里重新 apply）。 */
const SHARED_RESULTS_STORES = Symbol.for('dsh-next-message-predictor.results-stores.v1')

/** Where a candidate came from; anything else in a record is read as the model. */
const SOURCES = ['model', 'context', 'habit', 'pinned']

function newResultsStore() {
  return {
    /** @type {Map<string, object>} suggestionId -> in-memory pending offer (正文只在内存) */
    pending: new Map(),
    /** @type {Set<string>} deduplicated real call hashes recorded in this process */
    recordedCalls: new Set(),
    bytes: -1,
    /** 已写入的行数；汇总缓存用它判断“之后有没有新记录”。 */
    writeCount: 0,
    summaryCache: null,
    inflightSummary: null,
    /** O(1) incremental rolling summary state hydrated on first clean scan and updated live on append. */
    agg: null,
    queue: Promise.resolve(),
    pendingBatch: [],
    batchScheduled: false,
    dirReady: false,
    lastCleanup: 0,
    initialized: false,
    /** 轮换故障恢复后清除；实际丢失的记录时段另由 gaps 保留。 */
    rotateFailed: false,
    rotateFailures: 0,
    lastRotateFailureLog: 0,
    nextRotateAt: 0,
    pausedSince: null,
    gaps: [],
    droppedCount: 0,
    recordingStatePromise: null,
    recordingStateError: false,
    recordingStatePending: false,
    transientErrorSince: null,
    /** 空闲过期清理：全进程对同一文件只有一份定时器。 */
    pruneTimer: undefined,
    pruneTimerToken: undefined,
    pruneAt: Infinity,
    activeReaders: 0,
  }
}

function normalizeResultsStore(store) {
  if (!(store.pending instanceof Map)) store.pending = new Map()
  if (!(store.recordedCalls instanceof Set)) store.recordedCalls = new Set()
  if (typeof store.bytes !== 'number') store.bytes = -1
  if (typeof store.writeCount !== 'number') store.writeCount = 0
  if (store.inflightSummary === undefined) store.inflightSummary = null
  if (store.agg === undefined) store.agg = null
  if (store.queue == null || typeof store.queue.then !== 'function') store.queue = Promise.resolve()
  if (!Array.isArray(store.pendingBatch)) store.pendingBatch = []
  if (typeof store.batchScheduled !== 'boolean') store.batchScheduled = false
  if (typeof store.dirReady !== 'boolean') store.dirReady = false
  if (typeof store.lastCleanup !== 'number') store.lastCleanup = 0
  if (typeof store.initialized !== 'boolean') store.initialized = false
  if (typeof store.rotateFailed !== 'boolean') store.rotateFailed = false
  if (typeof store.rotateFailures !== 'number') store.rotateFailures = 0
  if (typeof store.lastRotateFailureLog !== 'number') store.lastRotateFailureLog = 0
  if (typeof store.nextRotateAt !== 'number') store.nextRotateAt = 0
  if (store.pausedSince === undefined) store.pausedSince = null
  if (!Array.isArray(store.gaps)) store.gaps = []
  if (typeof store.droppedCount !== 'number') store.droppedCount = 0
  if (store.recordingStatePromise === undefined) store.recordingStatePromise = null
  if (typeof store.recordingStateError !== 'boolean') store.recordingStateError = false
  if (typeof store.recordingStatePending !== 'boolean') store.recordingStatePending = false
  if (store.transientErrorSince === undefined) store.transientErrorSince = null
  if (typeof store.pruneAt !== 'number') store.pruneAt = Infinity
  if (typeof store.activeReaders !== 'number') store.activeReaders = 0
  return store
}

function sharedResultsStore(filePath) {
  let stores = globalThis[SHARED_RESULTS_STORES]
  if (!(stores instanceof Map)) {
    stores = new Map()
    globalThis[SHARED_RESULTS_STORES] = stores
  }
  let store = stores.get(filePath)
  if (store === undefined) {
    store = newResultsStore()
    stores.set(filePath, store)
  } else {
    normalizeResultsStore(store)
  }
  return store
}

/** The candidate ring as recorded: model candidates first, then the user's own phrases. */
function ringOf(input) {
  const ring = []
  const push = (text, source) => {
    if (typeof text !== 'string' || text === '' || ring.some((entry) => entry.text === text)) return
    ring.push({ text, source })
  }
  if (input.fallback !== true) {
    push(input.text, 'model')
    for (const text of Array.isArray(input.alternatives) ? input.alternatives : []) push(text, 'model')
  }
  for (const entry of Array.isArray(input.local) ? input.local : []) {
    if (entry !== null && typeof entry === 'object' && (entry.source === 'context' || entry.source === 'habit' || entry.source === 'pinned')) push(entry.text, entry.source)
  }
  return ring
}

/**
 * @param {object} options
 * @param {string} options.homeDir
 * @param {() => number} [options.now]
 * @param {() => string} [options.getTimeZone]
 * @param {(line: string) => void} [options.logger]
 * @param {number} [options.maxBytes] - 测试可覆盖轮换阈值。
 * @param {boolean} [options.shareWithinProcess] - 同一进程里对同一文件的实例共用内存状态
 *   （待匹配的建议、写队列、文件大小）。保存任何设置都会让宿主在同一进程里重新 apply
 *   本插件；共用之后，屏幕上那条建议的“已显示”、去向和用户下一条消息的匹配不会因为
 *   重启而丢失，两个实例也不会各自计算文件大小。测试默认不共用，以便模拟进程重启。
 */
export function createResultsLog(options) {
  const homeDir = options.homeDir
  const now = typeof options.now === 'function' ? options.now : Date.now
  const getTimeZone = typeof options.getTimeZone === 'function' ? options.getTimeZone : () => 'UTC'
  const rawLogger = typeof options.logger === 'function' ? options.logger : () => {}
  const logger = (line) => {
    try { rawLogger(line) } catch { /* logger failure must never abort recording */ }
  }
  const maxBytes = Math.max(1024, Number(options.maxBytes) || MAX_BYTES)
  const dir = join(homeDir, 'next-message-predictor')
  const filePath = join(dir, 'events.jsonl')
  const recordingStatePath = join(dir, 'events-state.json')
  const store = options.shareWithinProcess === true ? sharedResultsStore(filePath) : newResultsStore()
  const pending = store.pending

  async function ensureRecordingStateLoaded() {
    if (store.recordingStatePromise == null) {
      store.recordingStatePromise = (async () => {
        store.nextRotateAt ??= 0
        store.pausedSince ??= null
        store.gaps ??= []
        try {
          const state = JSON.parse(await readFileWithRetry(recordingStatePath, 'utf8'))
          if (state.schemaVersion !== 1 || !Array.isArray(state.gaps) ||
              !Number.isFinite(state.nextRotateAt) || typeof state.rotationFailing !== 'boolean' ||
              (state.pausedSince !== null && !Number.isFinite(state.pausedSince)) ||
              state.gaps.some(gap => !Array.isArray(gap) || gap.length !== 2 || !gap.every(Number.isFinite) || gap[1] < gap[0])) {
            throw new Error('invalid recording state')
          }
          store.nextRotateAt = state.nextRotateAt
          store.pausedSince = state.pausedSince
          store.gaps = state.gaps
          store.rotateFailed = state.rotationFailing
          store.recordingStateError = false
          if (store.transientErrorSince !== null) {
            store.gaps.push([store.transientErrorSince, now()])
            store.transientErrorSince = null
            await saveRecordingState()
          }
        } catch (error) {
          if (error.code === 'ENOENT') {
            store.recordingStateError = false
            if (store.transientErrorSince !== null) {
              store.gaps.push([store.transientErrorSince, now()])
              store.transientErrorSince = null
              await saveRecordingState()
            }
          } else {
            // Unknown gap history must not be replaced with a healthy empty state.
            store.recordingStateError = true
            // Transient Windows file-lock errors can recover on a later retry; record gap on recovery.
            if (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES') {
              if (store.transientErrorSince === null) store.transientErrorSince = now()
              store.recordingStatePromise = null
            }
            logger('[next-message-predictor] results state unreadable; recording paused until repaired')
          }
        }
      })()
    }
    await store.recordingStatePromise
  }

  async function initialize() {
    await ensureRecordingStateLoaded()
    if (store.initialized) return
    try {
      const info = await statWithRetry(filePath)
      store.bytes = info.size
    } catch (error) {
      store.bytes = error.code === 'ENOENT' ? 0 : Infinity
    }
    store.initialized = true
  }

  async function saveRecordingState() {
    store.gaps = store.gaps.filter(gap => gap[1] >= now() - KEEP_DAYS * 86400000)
    store.summaryCache = null
    try {
      await writeJsonAtomic(recordingStatePath, {
        schemaVersion: 1, nextRotateAt: store.nextRotateAt, rotationFailing: store.rotateFailed,
        pausedSince: store.pausedSince, gaps: store.gaps,
      })
      store.recordingStatePending = false
      return true
    } catch {
      store.recordingStatePending = true
      store.nextRotateAt = now() + ROTATE_FAILURE_LOG_MS
      logger('[next-message-predictor] results state write failed; recording paused')
      return false
    }
  }

  async function noteRecordingGap() {
    if (store.pausedSince !== null) return
    store.pausedSince = now()
    await saveRecordingState()
  }

  function prunePending() {
    const nowMs = now()
    for (const [id, entry] of pending) {
      // N18 / R44: Exact expiry at `now >= expiresAt` (T-1ms valid, T exact expired, T+1ms expired).
      const exp = typeof entry.expiresAt === 'number' ? entry.expiresAt : entry.at + PENDING_TTL_MS
      if (nowMs >= exp) pending.delete(id)
    }
    if (pending.size > MAX_PENDING) {
      // Evict already-matched entries first so unmatched active offers are preserved.
      for (const [id, entry] of pending) {
        if (entry.matched === true) {
          pending.delete(id)
          if (pending.size <= MAX_PENDING) break
        }
      }
    }
    while (pending.size > MAX_PENDING) {
      const oldest = pending.keys().next().value
      if (oldest === undefined) break
      pending.delete(oldest)
    }
  }

  /**
   * 空闲时也按保留期释放正文：不能等下一次请求或用户消息才清理。
   * 定时器属于共享 store（同一文件只有一份），与插件实例生命周期解耦：
   * 保存设置导致的重载不会重置保留期；插件停用后它仍按到期时间清理一次。
   * unref 不阻止 Host 退出，到期清理后清除自身引用。这里只释放模块对正文的
   * 引用，不代表 V8 已完成垃圾回收。
   */
  const scheduleTimer = typeof options.schedule === 'function'
    ? options.schedule
    : (fn, delay) => {
        const timer = setTimeout(fn, delay)
        if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
        return timer
      }

  /** 距离最早一条待匹配建议过期还有多少毫秒；没有待匹配建议时返回 null。 */
  function nextPruneAt() {
    let earliest = Infinity
    for (const entry of pending.values()) {
      const exp = typeof entry.expiresAt === 'number'
        ? entry.expiresAt
        : typeof entry.at === 'number' ? entry.at + PENDING_TTL_MS : Infinity
      if (exp < earliest) earliest = exp
    }
    return earliest === Infinity ? null : earliest
  }

  function armIdlePrune() {
    const targetAt = nextPruneAt()
    if (targetAt === null) {
      store.pruneAt = Infinity
      return
    }
    if (store.pruneTimer !== undefined) {
      // Only re-arm if a newly added entry expires strictly earlier than the armed timer.
      if (targetAt >= store.pruneAt) return
      clearTimeout(store.pruneTimer)
      store.pruneTimer = undefined
      store.pruneTimerToken = undefined
    }
    const delay = Math.max(0, targetAt - now())
    const token = {}
    store.pruneTimerToken = token
    store.pruneAt = targetAt
    store.pruneTimer = scheduleTimer(() => {
      if (store.pruneTimerToken !== token) return
      store.pruneTimer = undefined
      store.pruneTimerToken = undefined
      store.pruneAt = Infinity
      prunePending()
      armIdlePrune()
    }, delay)
  }

  async function cleanupOldFiles() {
    if (now() - store.lastCleanup < 60 * 60 * 1000) return
    store.lastCleanup = now()
    try {
      const names = await readdir(dir)
      const cutoff = now() - KEEP_DAYS * 24 * 60 * 60 * 1000
      for (const name of names) {
        if (!/^events\..+\.jsonl$/u.test(name)) continue
        const path = join(dir, name)
        try {
          const info = await statWithRetry(path)
          if (info.mtimeMs < cutoff) await unlinkWithRetry(path)
        } catch {
          /* 单个文件失败忽略 */
        }
      }
    } catch {
      /* 清理失败不影响写入 */
    }
  }

  /** 轮换到 events.<ISO>.jsonl（文件名时间戳只含安全字符）。 */
  async function rotateIfNeeded(lineBytes) {
    await initialize()
    if (store.recordingStateError) return
    if (store.recordingStatePending) {
      if (now() < store.nextRotateAt || !(await saveRecordingState())) return
    }
    if (!store.rotateFailed && store.pausedSince === null && store.bytes + lineBytes <= maxBytes) return
    // Defer rotation while a summary reader is actively scanning files (prevents Windows EBUSY / ENOENT race).
    if (store.activeReaders > 0 && store.bytes + lineBytes <= maxBytes * 2) return
    if (now() < store.nextRotateAt) return
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
    try {
      if (store.bytes > 0) {
        // Refresh actual size from disk (fixes stale `Infinity` after transient initial stat failure
        // and detects external deletion without restarting).
        try {
          const info = await statWithRetry(filePath)
          store.bytes = info.size
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          store.bytes = 0
        }
      }
      if (!store.rotateFailed && store.pausedSince === null && store.bytes + lineBytes <= maxBytes) return
      if (store.bytes > 0) {
        let destination = join(dir, `events.${stamp}.jsonl`)
        // Disambiguate same-millisecond / clock-step regular-file collisions instead of latching a 10-minute backoff.
        // A directory or non-file blocker at the destination is still treated as a real rotation failure.
        for (let suffix = 0; suffix < 16; suffix += 1) {
          const candidate = suffix === 0 ? destination : join(dir, `events.${stamp}-${suffix}.jsonl`)
          try {
            const existing = await statWithRetry(candidate)
            if (!existing.isFile() || suffix === 15) {
              throw Object.assign(new Error('rotation destination already exists'), { code: 'EEXIST' })
            }
          } catch (error) {
            if (error.code === 'ENOENT') {
              destination = candidate
              break
            }
            throw error
          }
        }
        await renameWithRetry(filePath, destination)
        store.agg = null
      }
      store.bytes = 0
      if (store.rotateFailed) {
        logger(`[next-message-predictor] results rotate recovered after ${store.rotateFailures} failed attempt(s)`)
        store.rotateFailed = false
        store.rotateFailures = 0
      }
      store.nextRotateAt = 0
      if (store.pausedSince !== null) {
        store.gaps.push([store.pausedSince, now()])
        store.pausedSince = null
      }
      await saveRecordingState()
    } catch (error) {
      // D04=B：重试间隔跨重启保留；达到两倍轮换阈值后停止追加统计。
      store.rotateFailed = true
      store.rotateFailures += 1
      const nowMs = now()
      store.nextRotateAt = nowMs + ROTATE_FAILURE_LOG_MS
      if (store.lastRotateFailureLog === 0 || nowMs - store.lastRotateFailureLog >= ROTATE_FAILURE_LOG_MS) {
        store.lastRotateFailureLog = nowMs
        logger(`[next-message-predictor] results rotate failed (${store.rotateFailures} time(s) since last success): ${error instanceof Error ? error.message : String(error)}`)
      }
      await saveRecordingState()
    }
  }

  /** 追加一行；串行化并微批合并等待中的写入（单批受 maxBytes 约束以保留精确轮换/暂停语义）、失败只记日志；同步 O(1) 增量折叠到内存聚合器。 */
  function append(record) {
    if (!Array.isArray(store.pendingBatch)) store.pendingBatch = []
    if (store.pendingBatch.length >= 2000) {
      store.pendingBatch.shift()
      store.droppedCount = (store.droppedCount ?? 0) + 1
    }
    store.pendingBatch.push({ ts: now(), record })
    if (store.batchScheduled) return store.queue
    store.batchScheduled = true
    const drainBatch = async () => {
      let failed = false
      try {
        while (store.pendingBatch.length > 0) {
          if (!store.dirReady) {
            await mkdir(dir, { recursive: true })
            store.dirReady = true
          }
          if (!store.initialized) {
            await initialize()
          }
          // Accumulate a safe micro-batch up to the remaining room before maxBytes so normal
          // 3-4 event bursts hit disk in 1 syscall without jumping past rotation boundaries.
          const currentUsed = Number.isFinite(store.bytes) && store.bytes >= 0 ? store.bytes : 0
          const room = Math.max(1, maxBytes - currentUsed)
          const entries = []
          let combinedBytes = 0
          let head = 0
          while (head < store.pendingBatch.length) {
            const { ts, record: rec } = store.pendingBatch[head]
            let obj
            let line
            try {
              obj = { t: ts, ...rec }
              line = `${JSON.stringify(obj)}\n`
            } catch (serErr) {
              store.droppedCount = (store.droppedCount ?? 0) + 1
              logger(`[next-message-predictor] results serialize failed: ${serErr instanceof Error ? serErr.message : String(serErr)}`)
              head += 1
              continue
            }
            const bytes = Buffer.byteLength(line)
            if (entries.length > 0 && combinedBytes + bytes > room) break
            head += 1
            entries.push({ ts, obj, line, bytes })
            combinedBytes += bytes
          }
          if (head > 0) store.pendingBatch.splice(0, head)
          if (entries.length === 0) continue
          const combinedLine = entries.length === 1 ? entries[0].line : entries.map((e) => e.line).join('')
          await rotateIfNeeded(combinedBytes)
          if (store.recordingStateError || store.recordingStatePending || store.bytes + combinedBytes > maxBytes * 2 || store.pausedSince !== null) {
            store.agg = null
            store.droppedCount = (store.droppedCount ?? 0) + store.pendingBatch.length + entries.length
            store.pendingBatch.length = 0
            if (!store.recordingStateError) await noteRecordingGap()
            return
          }
          try {
            await appendFileWithRetry(filePath, combinedLine, 'utf8')
          } catch (err) {
            if (err?.code === 'ENOENT') {
              store.dirReady = false
              await mkdir(dir, { recursive: true })
              store.dirReady = true
              await appendFileWithRetry(filePath, combinedLine, 'utf8')
            } else {
              throw err
            }
          }
          store.bytes = Math.max(0, store.bytes) + combinedBytes
          store.writeCount += entries.length
          if (store.agg !== null) {
            for (const e of entries) {
              if (store.agg === null) break
              if (store.agg.scannedLines + 1 >= MAX_SUMMARY_LINES || e.ts < store.agg.windowStart || e.line.length > 4096) {
                store.agg = null
              } else {
                foldLineIntoAggregator(store.agg.agg, e.obj, store.agg.timeZone)
                store.agg.scannedLines += 1
                store.agg.currentSize += e.bytes
                if (store.agg.oldestT === null || e.ts < store.agg.oldestT) store.agg.oldestT = e.ts
              }
            }
          }
        }
        if (store.activeReaders === 0) await cleanupOldFiles()
      } catch (error) {
        failed = true
        store.agg = null
        logger(`[next-message-predictor] results append failed: ${error instanceof Error ? error.message : String(error)}`)
        await noteRecordingGap()
      } finally {
        store.batchScheduled = false
        if (!failed && store.pendingBatch.length > 0 && !store.recordingStateError && !store.recordingStatePending && store.pausedSince === null) {
          store.batchScheduled = true
          store.queue = store.queue.then(drainBatch)
        }
      }
    }
    store.queue = store.queue.then(drainBatch)
    return store.queue
  }

  /**
   * Record one real model dispatch (N07, N08, R39, R40).
   * Keyed by unique non-text `callId` so dual-window waits, cache hits, and 0/1/2
   * exiting windows each account for exactly one call, while a B05 unshown restart
   * retry with a new `callId` is counted as a separate call.
   */
  function recordCall(input) {
    if (input === null || typeof input !== 'object') return Promise.resolve()
    const rawCallId = typeof input.callId === 'string' ? input.callId : ''
    if (rawCallId === '') return Promise.resolve()
    const callHash = hashId(rawCallId)
    if (store.recordedCalls.has(callHash) && input.update !== true) return Promise.resolve()
    store.recordedCalls.add(callHash)
    while (store.recordedCalls.size > 2000) {
      const oldest = store.recordedCalls.values().next().value
      if (oldest === undefined) break
      store.recordedCalls.delete(oldest)
    }
    const norm = normalizeAdapterUsage(input.usage ?? input.partialUsage, { mode: input.usageMode })
    const plannedProvider = typeof input.plannedRoute?.provider === 'string' ? input.plannedRoute.provider.slice(0, 120) : ''
    const plannedModel = typeof input.plannedRoute?.model === 'string' ? input.plannedRoute.model.slice(0, 120) : ''
    const provider = typeof input.route?.provider === 'string' ? input.route.provider.slice(0, 120) : ''
    const model = typeof input.route?.model === 'string' ? input.route.model.slice(0, 120) : ''
    const record = {
      kind: 'call',
      c: callHash,
      k: hashId(input.turnKey ?? ''),
      trigger: typeof input.trigger === 'string' ? input.trigger.slice(0, 32) : '',
      outcome: typeof input.outcome === 'string' ? input.outcome.slice(0, 32) : 'unknown',
      reason: sanitizeReasonCode(input.reason ?? ''),
      provider,
      model,
      ...(plannedProvider !== '' && (plannedProvider !== provider || plannedModel !== model)
        ? { pp: plannedProvider, pm: plannedModel, fbRoute: true }
        : {}),
      latencyMs: Number.isFinite(input.latencyMs) ? Math.max(0, Math.round(input.latencyMs)) : null,
      in: norm.totalInputTokens,
      inUncached: norm.nonCachedInputTokens,
      cr: norm.cacheReadTokens,
      cw: norm.cacheWriteTokens,
      out: norm.outputTokens,
      reasoning: norm.reasoningTokens,
      unknownUsage: !norm.available || input.usage == null,
      usageMode: norm.mode,
      ...(input.partialUsage != null && input.usage == null ? { partial: true } : {}),
    }
    return append(record)
  }

  /**
   * 记录一次请求的最终结果（由 Host 在返回响应前调用）。
   * @param {object} input
   * @param {string} input.requestId
   * @param {string} input.suggestionId - offer 时才有；弃权也记录 requestId。
   * @param {string} input.sessionId
   * @param {string} input.turnKey
   * @param {string} input.trigger
   * @param {string} input.outcome - offer|abstain|unavailable|stale|cancelled
   * @param {string} [input.reason] - 回退 offer 时是模型没有给出建议的原因。
   * @param {string} [input.text] - 模型的第一条候选，只进内存，不落盘。
   * @param {string[]} [input.alternatives] - 模型的其他候选，只进内存。
   * @param {{text: string, source: string}[]} [input.local] - 本机短语，只进内存；落盘的只有条数。
   * @param {boolean} [input.fallback] - 只含本机短语的 offer（模型没有给出建议）。
   * @param {boolean} [input.cached] - 结果来自缓存，这次请求没有经过生产任务。
   * @param {string} [input.callId] - 关联的唯一真实模型调用标识（如有）。
   * @param {object} [input.route]
   * @param {number} [input.latencyMs]
   * @param {object} [input.usage]
   * @param {number} [input.suggestionGraphemes]
   */
  function recordRequest(input) {
    if (input === null || typeof input !== 'object') return
    prunePending()
    const suggestionId = typeof input.suggestionId === 'string' ? input.suggestionId : ''
    const isOffer = input.outcome === 'offer'
    const ring = isOffer ? ringOf(input) : []
    let modelCount = 0
    let contextCount = 0
    let habitCount = 0
    let pinnedCount = 0
    for (let i = 0; i < ring.length; i += 1) {
      const s = ring[i].source
      if (s === 'model') modelCount += 1
      else if (s === 'context') contextCount += 1
      else if (s === 'habit') habitCount += 1
      else if (s === 'pinned') pinnedCount += 1
    }
    const hasCallId = typeof input.callId === 'string' && input.callId !== ''
    const record = {
      kind: 'request',
      r: hashId(input.requestId ?? ''),
      s: hashId(input.sessionId ?? ''),
      k: hashId(input.turnKey ?? ''),
      trigger: typeof input.trigger === 'string' ? input.trigger : '',
      outcome: typeof input.outcome === 'string' ? input.outcome : 'unknown',
      reason: sanitizeReasonCode(input.reason ?? ''),
      provider: typeof input.route?.provider === 'string' ? input.route.provider : '',
      model: typeof input.route?.model === 'string' ? input.route.model : '',
      latencyMs: Number.isFinite(input.latencyMs) ? Math.max(0, Math.round(input.latencyMs)) : null,
      in: Number.isFinite(input.usage?.inputTokens) ? Math.max(0, Math.round(input.usage.inputTokens)) : null,
      out: Number.isFinite(input.usage?.outputTokens) ? Math.max(0, Math.round(input.usage.outputTokens)) : null,
      reasoning: Number.isFinite(input.usage?.reasoningTokens) ? Math.max(0, Math.round(input.usage.reasoningTokens)) : null,
      len: Number.isFinite(input.suggestionGraphemes) ? Math.max(0, Math.round(input.suggestionGraphemes)) : null,
      shown: false,
    }
    if (hasCallId) record.c = hashId(input.callId)
    if (isOffer) {
      // How the ring is made up, as counts only: model candidates, context, habit phrases, pinned phrases.
      record.nm = modelCount
      if (contextCount > 0) record.nc = contextCount
      record.nh = habitCount
      record.np = pinnedCount
      if (input.fallback === true) record.fb = true
    }
    if (input.cached === true) record.cached = true
    if (suggestionId !== '') record.g = hashId(suggestionId)
    const appendPromise = append(record)
    // A second request that receives the same suggestion (another view waiting on
    // the same production, a cache hit, a retry) must not start its record over:
    // "shown" and the outcome already reported would be lost, and the page reports
    // "shown" only once per suggestion.
    if (suggestionId !== '' && ring.length > 0 && !pending.has(suggestionId)) {
      const createdAt = now()
      const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt)
        ? Math.min(input.expiresAt, createdAt + PENDING_TTL_MS)
        : createdAt + PENDING_TTL_MS
      pending.set(suggestionId, {
        hash: hashId(suggestionId),
        ring,
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
        turnKey: typeof input.turnKey === 'string' ? input.turnKey : '',
        at: createdAt,
        expiresAt,
        shown: false,
        measuredShown: false,
        inferredShown: false,
        shownIndices: new Set(),
        firstShownCandidate: null,
        modelFirstShown: false,
        disposition: null,
        accepted: null,
        claimed: null,
        matched: false,
      })
      // 空闲时也要在保留期结束时释放正文。
      armIdlePrune()
    }
    return appendPromise
  }

  /** 客户端确认建议真正显示在输入框上（支持候选级序号、来源与证据强度）。 */
  function markShown(suggestionId, detail) {
    if (typeof suggestionId !== 'string' || suggestionId === '') return Promise.resolve()
    const entry = pending.get(suggestionId)
    const evidence = detail?.evidence === 'inferred' ? 'inferred' : 'measured'
    const hasIndex = Number.isInteger(detail?.index) && detail.index >= 0
    const index = hasIndex ? detail.index : undefined
    const fromRing = hasIndex ? entry?.ring?.[index]?.source : undefined
    const source = SOURCES.includes(fromRing)
      ? fromRing
      : SOURCES.includes(detail?.source) ? detail.source : undefined
    const originalIndex = Number.isInteger(detail?.originalIndex) && detail.originalIndex >= 0 ? detail.originalIndex : index

    if (entry !== undefined) {
      if (!(entry.shownIndices instanceof Set)) entry.shownIndices = new Set()
      if (entry.firstShownCandidate === undefined) entry.firstShownCandidate = null
      if (evidence === 'inferred') {
        if (entry.shown) return Promise.resolve()
        entry.shown = true
        entry.inferredShown = true
      } else {
        // Deduplicate identical measured candidate index; allow reporting a later newly revealed candidate (e.g. switched from pinned to model).
        const idxKey = index !== undefined ? `idx:${index}` : 'group'
        if (entry.shownIndices.has(idxKey)) return Promise.resolve()
        entry.shownIndices.add(idxKey)
        entry.shown = true
        entry.measuredShown = true
        if (entry.firstShownCandidate === null && index !== undefined) {
          entry.firstShownCandidate = { index, originalIndex, source: source ?? 'unknown' }
        }
        if (source === 'model' && (originalIndex === 0 || index === 0)) {
          entry.modelFirstShown = true
        }
      }
    }
    const line = {
      kind: 'level',
      g: entry?.hash ?? hashId(suggestionId),
      event: 'shown',
      ev: evidence,
      ...(index !== undefined ? { index } : {}),
      ...(originalIndex !== undefined && originalIndex !== index ? { origIndex: originalIndex } : {}),
      ...(source !== undefined ? { source } : {}),
    }
    return append(line)
  }

  /**
   * 客户端回报最终去向：accepted|dismissed|overwritten|expired|closed。
   * @param {{index: number, source?: string} | null} [choice]
   */
  function recordOutcome(suggestionId, event, reason, choice) {
    if (typeof suggestionId !== 'string' || suggestionId === '') return Promise.resolve()
    if (event === 'shown') return markShown(suggestionId, choice)
    const entry = pending.get(suggestionId)
    if (entry !== undefined && entry.disposition === event) return Promise.resolve()
    const line = {
      kind: 'outcome',
      g: entry?.hash ?? hashId(suggestionId),
      event: typeof event === 'string' ? event.slice(0, 24) : 'unknown',
      reason: sanitizeReasonCode(reason ?? ''),
    }
    if (event === 'accepted') {
      const choiceProvided = choice !== null && choice !== undefined && Number.isInteger(choice.index) && choice.index >= 0
      const index = choiceProvided ? choice.index : 0
      const fromRing = entry?.ring?.[index]?.source
      const source = SOURCES.includes(fromRing) ? fromRing : SOURCES.includes(choice?.source) ? choice.source : entry === undefined ? 'model' : entry.ring[0]?.source ?? 'model'
      line.source = source
      line.index = index
      if (!choiceProvided) line.choiceUnknown = true
      const accEntry = entry?.ring?.[index]
      const accLen = typeof accEntry?.text === 'string' && accEntry.text.length > 0
        ? countCodePoints(accEntry.text)
        : (Number.isFinite(accEntry?.len) && accEntry.len > 0 ? accEntry.len : 0)
      if (accLen > 0) line.accLen = accLen
      if (entry !== undefined) entry.accepted = { index, source, choiceUnknown: !choiceProvided }
    }
    if (entry !== undefined) {
      // 采纳和按 Esc 隐藏若缺少前置 shown，只补记为“推定显示”，绝不伪造实测首显时点。
      if ((event === 'accepted' || event === 'dismissed') && !entry.shown) {
        void markShown(suggestionId, { evidence: 'inferred' })
      }
      // 临时被输入覆盖（overwritten）后恢复并有效采纳（accepted），允许 accepted 覆盖 overwritten。
      if (entry.disposition === null || (entry.disposition === 'overwritten' && (event === 'accepted' || event === 'dismissed'))) {
        entry.disposition = event
      }
    }
    return append(line)
  }

  /** Synchronously record a granted send-on-Tab claim before in-process `user/message` fires (without prematurely mutating shown/accepted). */
  function noteSendClaim(suggestionId, choice) {
    if (typeof suggestionId !== 'string' || suggestionId === '') return
    const entry = pending.get(suggestionId)
    if (entry === undefined) return
    const choiceProvided = choice !== null && choice !== undefined && Number.isInteger(choice.index) && choice.index >= 0
    const index = choiceProvided ? choice.index : 0
    const fromRing = entry.ring?.[index]?.source
    const source = SOURCES.includes(fromRing)
      ? fromRing
      : SOURCES.includes(choice?.source) ? choice.source : entry.ring[0]?.source ?? 'model'
    entry.claimed = { index, source, choiceUnknown: !choiceProvided }
  }

  /**
   * 用户发出下一条消息时计算与最近展示建议的匹配度（只写分数）。
   *
   * 分数只和模型的候选比：用户自己的短语不算模型的功劳。采纳的是模型的某一条时
   * 只和那一条比，否则取模型候选里最接近的一条。消息和某条本机短语相同（按
   * normalizePhraseKey）时另记它的来源。整条环都是本机短语时（回退）不打模型分数。
   * @returns {{matched:boolean, exact?:boolean, prefixChars?:number, editRatio?:number, local?:string}}
   */
  function noteUserMessage(sessionId, text) {
    prunePending()
    if (typeof sessionId !== 'string' || sessionId === '' || typeof text !== 'string' || text.trim() === '') {
      return { matched: false }
    }
    const effectiveAcceptedOf = (entry) => {
      if (entry.accepted !== null) return entry.accepted
      if (entry.claimed !== null) {
        const claimedText = entry.ring?.[entry.claimed.index]?.text
        if (typeof claimedText === 'string' && matchScore(claimedText, text).exact) return entry.claimed
      }
      return null
    }
    let chosen = null
    for (const [id, entry] of pending) {
      const effAcc = effectiveAcceptedOf(entry)
      if (entry.sessionId !== sessionId || entry.matched || (!entry.shown && effAcc === null)) continue
      // Prefer explicitly accepted (or exact-matched claimed) offer over unaccepted sibling; break ties by most recent (>=).
      const entryAccepted = effAcc !== null
      const chosenAccepted = chosen !== null && chosen.effAcc !== null
      if (
        chosen === null ||
        (entryAccepted && !chosenAccepted) ||
        (entryAccepted === chosenAccepted && entry.at >= chosen.entry.at)
      ) {
        chosen = { id, entry, effAcc }
      }
    }
    if (chosen === null) return { matched: false }
    const entry = chosen.entry
    const modelTexts = entry.ring.filter((candidate) => candidate.source === 'model').map((candidate) => candidate.text)
    const acceptedModel = chosen.effAcc !== null && chosen.effAcc.source === 'model' ? entry.ring[chosen.effAcc.index]?.text : undefined
    let score = null
    let uncertainCandidate = false
    for (const candidate of typeof acceptedModel === 'string' ? [acceptedModel] : modelTexts) {
      const next = matchScore(candidate, text)
      if (!next.scoreExact) uncertainCandidate = true
      if (score === null || (next.exact && !score.exact) || (!score.exact && (next.editRatio > score.editRatio || (next.editRatio === score.editRatio && next.scoreExact && !score.scoreExact)))) score = next
    }
    // A different unscored candidate could exceed the chosen lower bound.
    if (score !== null && uncertainCandidate && !score.exact) score = { ...score, scoreExact: false }
    const key = normalizePhraseKey(text)
    const localHit = entry.ring.find((candidate) => candidate.source !== 'model' && normalizePhraseKey(candidate.text) === key)
    // F06 / N18 / R38: Whole-turn settlement! The first qualifying human message in
    // this session settles the active turn AND closes all sibling/older pending offers
    // in the same session so an earlier auto suggestion A can NEVER match a second message
    // after manual B was already sent, and strips candidate text from chosen + siblings.
    for (const [otherId, other] of pending) {
      if (other.sessionId !== sessionId || other.matched) continue
      if (otherId === chosen.id || (entry.turnKey !== '' && other.turnKey === entry.turnKey) || other.at <= entry.at) {
        other.matched = true
        other.ring = other.ring.map((candidate) => ({
          source: candidate.source,
          len: typeof candidate.text === 'string' ? candidate.text.length : (Number.isFinite(candidate.len) ? candidate.len : 0),
        }))
      }
    }
    const line = { kind: 'match', g: entry.hash }
    if (score === null) {
      line.nomodel = true
      line.ulen = countCodePoints(text.replace(/\s+/gu, ' ').trim())
    } else {
      line.exact = score.exact
      line.prefix = score.prefixChars
      line.edit = Math.round(score.editRatio * 1000) / 1000
      line.editExact = score.scoreExact
      if (score.intentReversed === true) line.rev = true
      line.ulen = score.userGraphemes
      line.slen = score.suggestionGraphemes
    }
    if (localHit !== undefined) line.local = localHit.source
    void append(line)
    return { matched: true, ...(score ?? {}), ...(localHit !== undefined ? { local: localHit.source } : {}) }
  }

  /**
   * 读取 events 文件（当前 + 修改时间落在统计窗口内的轮换文件）并解析。
   * 每解析一批就让出一次事件循环：文件接近 5 MB 时一口气解析会让 Host 卡住几秒。
   * @param {number} windowStart - 早于这个时间就不再写入的轮换文件直接跳过。
   * @returns {Promise<{lines: object[], scannedLines: number, partial: boolean, droppedLines: number, unreadableFiles: number}>}
   */
  async function readAllLines(windowStart) {
    const reversed = []
    const result = { lines: reversed, scannedLines: 0, partial: false, droppedLines: 0, unreadableFiles: 0 }
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      return result
    }
    const candidates = []
    for (const name of names) {
      if (name === 'events.jsonl') {
        candidates.push({ name, current: true, time: Infinity, suffix: 0 })
      } else if (/^events\..+\.jsonl$/u.test(name)) {
        const rt = rotationTime(name)
        if (rt === null) continue
        const suffixMatch = /-(\d+)\.jsonl$/u.exec(name)
        candidates.push({
          name,
          current: false,
          time: rt,
          suffix: suffixMatch !== null ? Number(suffixMatch[1]) : 0,
        })
      }
    }
    // Read newest-first (events.jsonl first, then newest rotated files backwards with numeric suffix order
    // so same-ms rotations `events.<ISO>-10.jsonl` > `events.<ISO>-2.jsonl` > `events.<ISO>-1.jsonl` > `events.<ISO>.jsonl`).
    candidates.sort((a, b) =>
      Number(b.current) - Number(a.current) ||
      (b.time - a.time) ||
      (b.suffix - a.suffix) ||
      (b.name < a.name ? -1 : b.name > a.name ? 1 : 0))
    let totalReadBytes = 0
    let rotatedReadCount = 0
    const MAX_ROTATED_FILES = 64
    const MAX_TOTAL_READ_BYTES = 64 * 1024 * 1024
    for (const candidate of candidates) {
      if (!candidate.current && (rotatedReadCount >= MAX_ROTATED_FILES || totalReadBytes >= MAX_TOTAL_READ_BYTES)) {
        result.partial = true
        break
      }
      const path = join(dir, candidate.name)
      let text
      try {
        if (!candidate.current && Number.isFinite(windowStart)) {
          if (candidate.time < windowStart) continue
        }
        if (!candidate.current) {
          const st = await statWithRetry(path)
          if (totalReadBytes + st.size > MAX_TOTAL_READ_BYTES) {
            result.partial = true
            break
          }
        }
        text = await readFileWithRetry(path, 'utf8')
        totalReadBytes += text.length
        if (!candidate.current) rotatedReadCount += 1
      } catch {
        result.unreadableFiles += 1
        continue
      }
      const rawLen = text.length
      let pos = rawLen
      let sinceYield = 0
      let consecutiveOld = 0
      let firstLineInWindow = false
      if (Number.isFinite(windowStart)) {
        const firstNl = text.indexOf('\n')
        const firstLine = firstNl < 0 ? text : text.slice(0, firstNl)
        if (firstLine !== '') {
          const tm = /"t"\s*:\s*(\d+)/u.exec(firstLine.slice(0, 120))
          if (tm === null || Number(tm[1]) >= windowStart) firstLineInWindow = true
        }
      }
      // Reverse-scan with lastIndexOf('\n') so early-stop never allocates strings for skipped older lines.
      while (pos > 0) {
        const prevNl = text.lastIndexOf('\n', pos - 1)
        const lineStart = prevNl + 1
        const lineLen = pos - lineStart
        pos = prevNl
        if (lineLen === 0) continue
        if (lineLen > 4096) {
          if (Number.isFinite(windowStart)) {
            const tm = /"t"\s*:\s*(\d+)/u.exec(text.slice(lineStart, lineStart + Math.min(120, lineLen)))
            if (tm !== null && Number(tm[1]) < windowStart) continue
          }
          result.droppedLines += 1
          result.partial = true
          continue
        }
        const line = text.slice(lineStart, lineStart + lineLen)
        if (Number.isFinite(windowStart) && !firstLineInWindow) {
          const tm = /"t"\s*:\s*(\d+)/u.exec(line)
          if (tm !== null && Number(tm[1]) < windowStart) {
            consecutiveOld += 1
            if (consecutiveOld >= 64) break
            continue
          }
        }
        let obj
        try {
          obj = JSON.parse(line)
        } catch {
          result.droppedLines += 1
          result.partial = true
          continue
        }
        if (Number.isFinite(windowStart) && typeof obj?.t === 'number' && obj.t < windowStart) {
          consecutiveOld += 1
          if (consecutiveOld >= 64 && !firstLineInWindow) break
          continue
        }
        consecutiveOld = 0
        result.scannedLines += 1
        if (reversed.length >= MAX_SUMMARY_LINES) {
          result.droppedLines += 1
          result.partial = true
        } else {
          reversed.push(obj)
        }
        sinceYield += 1
        if (sinceYield >= SUMMARY_YIELD_EVERY) {
          sinceYield = 0
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
    }
    reversed.reverse()
    return result
  }

  /** Create a fresh rolling summary aggregator (shared by full computeSummary and O(1) incremental append). */
  function createAggregator(outsideOffers = new Set()) {
    return {
      outsideOffers,
      offers: new Map(),
      calls: new Map(),
      outcomes: { shown: 0, accepted: 0, dismissed: 0, overwritten: 0, expired: 0, closed: 0 },
      acceptedBySource: { model: 0, context: 0, habit: 0, pinned: 0 },
      sourceShown: { model: 0, context: 0, habit: 0, pinned: 0 },
      triggerStats: {
        auto: { offers: 0, shown: 0, accepted: 0 },
        manual: { offers: 0, shown: 0, accepted: 0 },
      },
      intentReversedCount: 0,
      savedChars: 0,
      abstainReasons: new Map(),
      legacyLatencies: [],
      dayTokens: new Map(),
      orphanHashes: new Set(),
      shownWithModel: 0,
      shownMeasured: 0,
      shownInferred: 0,
      selectionUnknown: 0,
      requests: 0,
      offerRequests: 0,
      localFallbacks: 0,
      abstainRequests: 0,
      unavailable: 0,
      stale: 0,
      cancelled: 0,
    }
  }

  function markAggOfferShown(agg, entry, evidence = 'measured', line = null) {
    if (entry === undefined) return
    if (!entry.shown) {
      entry.shown = true
      agg.outcomes.shown += 1
      if (entry.modelCount > 0) agg.shownWithModel += 1
      if (evidence === 'inferred') {
        entry.shownEvidence = 'inferred'
        agg.shownInferred += 1
      } else {
        entry.shownEvidence = 'measured'
        agg.shownMeasured += 1
      }
    } else if (entry.shownEvidence === 'inferred' && evidence === 'measured') {
      entry.shownEvidence = 'measured'
      agg.shownInferred = Math.max(0, agg.shownInferred - 1)
      agg.shownMeasured += 1
    }
    if (evidence === 'measured' && line !== null && Number.isInteger(line.index)) {
      if (entry.firstShownIndex === null) {
        entry.firstShownIndex = line.index
        entry.firstShownSource = typeof line.source === 'string' ? line.source : null
      }
      if (line.source === 'model' && (line.origIndex === 0 || (line.origIndex === undefined && line.index === 0))) {
        entry.modelFirstShown = true
      }
      const shownSrc = SOURCES.includes(line.source) ? line.source : entry.defaultSource
      if (entry.shownSources instanceof Set && !entry.shownSources.has(shownSrc)) {
        entry.shownSources.add(shownSrc)
        agg.sourceShown[shownSrc] = (agg.sourceShown[shownSrc] ?? 0) + 1
      }
    }
    if (!entry.triggerShownCounted && (entry.trigger === 'auto' || entry.trigger === 'manual')) {
      entry.triggerShownCounted = true
      agg.triggerStats[entry.trigger].shown += 1
    }
  }

  function foldLineIntoAggregator(agg, line, timeZone) {
    if (line === null || typeof line !== 'object' || typeof line.t !== 'number') return
    if (line.kind === 'call' && typeof line.c === 'string') {
      const existing = agg.calls.get(line.c)
      if (existing === undefined) {
        agg.calls.set(line.c, {
          t: line.t,
          provider: typeof line.provider === 'string' ? line.provider : '',
          model: typeof line.model === 'string' ? line.model : '',
          in: Number.isFinite(line.in) ? line.in : null,
          inUncached: Number.isFinite(line.inUncached) ? line.inUncached : null,
          cr: Number.isFinite(line.cr) ? line.cr : null,
          cw: Number.isFinite(line.cw) ? line.cw : null,
          out: Number.isFinite(line.out) ? line.out : null,
          reasoning: Number.isFinite(line.reasoning) ? line.reasoning : null,
          unknownUsage: line.unknownUsage === true,
          latencyMs: Number.isFinite(line.latencyMs) ? line.latencyMs : null,
        })
      } else {
        for (const field of ['in', 'inUncached', 'cr', 'cw', 'out', 'reasoning']) {
          if (existing[field] === null && Number.isFinite(line[field])) existing[field] = line[field]
        }
        if (existing.unknownUsage && line.unknownUsage === false) existing.unknownUsage = false
      }
    } else if (line.kind === 'request') {
      agg.requests += 1
      const provider = typeof line.provider === 'string' ? line.provider : ''
      if (
        (typeof line.c !== 'string' || line.c === '') &&
        typeof line.latencyMs === 'number' && line.latencyMs > 0 && (line.outcome === 'offer' || line.outcome === 'abstain') &&
        provider !== '' && provider !== 'habit' && provider !== 'fixed-test' && line.cached !== true
      ) {
        agg.legacyLatencies.push(line.latencyMs)
      }
      const day = dayKey(line.t, timeZone)
      const dayEntry = agg.dayTokens.get(day) ?? { requests: 0, input: 0, output: 0, reasoning: 0 }
      dayEntry.requests += 1
      if (typeof line.c !== 'string' || line.c === '') {
        dayEntry.input += Number(line.in) || 0
        dayEntry.output += Number(line.out) || 0
        dayEntry.reasoning += Number(line.reasoning) || 0
      }
      agg.dayTokens.set(day, dayEntry)
      if (line.outcome === 'offer') {
        if (agg.outsideOffers.has(line.g)) return
        if (typeof line.g === 'string' && agg.offers.has(line.g)) return
        agg.offerRequests += 1
        if (line.fb === true) agg.localFallbacks += 1
        if (typeof line.g === 'string') {
          agg.orphanHashes.delete(line.g)
          const legacyHabit = provider === 'habit'
          const trigger = line.trigger === 'auto' || line.trigger === 'manual' ? line.trigger : ''
          if (trigger !== '') agg.triggerStats[trigger].offers += 1
          agg.offers.set(line.g, {
            shown: false,
            shownEvidence: null,
            firstShownIndex: null,
            firstShownSource: null,
            modelFirstShown: false,
            shownSources: new Set(),
            trigger,
            triggerShownCounted: false,
            disposition: null,
            acceptedSource: null,
            modelCount: Number.isInteger(line.nm) ? line.nm : legacyHabit ? 0 : 1,
            defaultSource: legacyHabit ? 'habit' : Number.isInteger(line.nm) && line.nm === 0 ? (line.nh > 0 ? 'habit' : line.np > 0 ? 'pinned' : line.nc > 0 ? 'context' : 'pinned') : 'model',
            exact: null,
            prefix: null,
            edit: null,
            scored: false,
            len: Number.isFinite(line.len) && line.len > 0 ? line.len : 0,
          })
        }
      } else if (line.outcome === 'abstain') {
        agg.abstainRequests += 1
        const reason = typeof line.reason === 'string' && line.reason !== '' ? line.reason : 'unknown'
        agg.abstainReasons.set(reason, (agg.abstainReasons.get(reason) ?? 0) + 1)
      } else if (line.outcome === 'unavailable') agg.unavailable += 1
      else if (line.outcome === 'stale') agg.stale += 1
      else if (line.outcome === 'cancelled') agg.cancelled += 1
    } else if ((line.kind === 'level' || line.kind === 'outcome') && line.event === 'shown' && typeof line.g === 'string') {
      const entry = agg.offers.get(line.g)
      if (entry !== undefined) {
        markAggOfferShown(agg, entry, line.ev === 'inferred' ? 'inferred' : 'measured', line)
      } else if (!agg.outsideOffers.has(line.g)) {
        agg.orphanHashes.add(line.g)
      }
    } else if (line.kind === 'outcome' && typeof line.g === 'string' && typeof line.event === 'string') {
      const entry = agg.offers.get(line.g)
      if (entry !== undefined) {
        const canSupersede = entry.disposition === null || (entry.disposition === 'overwritten' && (line.event === 'accepted' || line.event === 'dismissed'))
        if (canSupersede) {
          if (entry.disposition === 'overwritten') agg.outcomes.overwritten = Math.max(0, agg.outcomes.overwritten - 1)
          entry.disposition = line.event
          if (Object.hasOwn(agg.outcomes, line.event)) agg.outcomes[line.event] += 1
          if (line.event === 'accepted') {
            if (line.choiceUnknown === true) agg.selectionUnknown += 1
            const source = SOURCES.includes(line.source) ? line.source : entry.defaultSource
            entry.acceptedSource = source
            agg.acceptedBySource[source] = (agg.acceptedBySource[source] ?? 0) + 1
            if (entry.shownSources instanceof Set && !entry.shownSources.has(source)) {
              entry.shownSources.add(source)
              agg.sourceShown[source] = (agg.sourceShown[source] ?? 0) + 1
            }
            if (entry.trigger === 'auto' || entry.trigger === 'manual') {
              agg.triggerStats[entry.trigger].accepted += 1
            }
            const charCount = Number.isFinite(line.accLen) && line.accLen > 0
              ? line.accLen
              : (Number.isFinite(entry.len) && entry.len > 0 ? entry.len : 0)
            agg.savedChars += charCount
          }
          if (line.event === 'accepted' || line.event === 'dismissed') markAggOfferShown(agg, entry, 'inferred')
        }
      } else if (!agg.outsideOffers.has(line.g)) {
        agg.orphanHashes.add(line.g)
      }
    } else if (line.kind === 'match' && typeof line.g === 'string') {
      const entry = agg.offers.get(line.g)
      if (entry !== undefined && line.nomodel !== true) {
        entry.scored = true
        entry.exact = line.exact === true
        entry.prefix = Number.isFinite(line.prefix) ? line.prefix : null
        entry.edit = Number.isFinite(line.edit) ? line.edit : null
        if ((line.rev === true || line.intentReversed === true) && entry.intentReversed !== true) {
          entry.intentReversed = true
          agg.intentReversedCount += 1
        }
      } else if (entry === undefined && !agg.outsideOffers.has(line.g)) {
        agg.orphanHashes.add(line.g)
      }
    }
  }

  function finalizeSummary(agg, days, windowStart, timeZone, readMeta) {
    const latencies = [...agg.legacyLatencies]
    const dayTokens = new Map()
    for (const [d, e] of agg.dayTokens) dayTokens.set(d, { ...e })
    const callUsage = {
      calls: agg.calls.size,
      input: 0,
      nonCachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      unknownCalls: 0,
      cacheFieldKnownCalls: 0,
    }
    for (const call of agg.calls.values()) {
      if (typeof call.latencyMs === 'number' && call.latencyMs > 0 && call.provider !== '' && call.provider !== 'habit' && call.provider !== 'fixed-test') {
        latencies.push(call.latencyMs)
      }
      const day = dayKey(call.t, timeZone)
      const dayEntry = dayTokens.get(day) ?? { requests: 0, input: 0, output: 0, reasoning: 0 }
      dayEntry.input += call.in ?? 0
      dayEntry.output += call.out ?? 0
      dayEntry.reasoning += call.reasoning ?? 0
      dayTokens.set(day, dayEntry)
      callUsage.input += call.in ?? 0
      callUsage.nonCachedInput += call.inUncached ?? (call.in ?? 0)
      callUsage.cacheRead += call.cr ?? 0
      callUsage.cacheWrite += call.cw ?? 0
      callUsage.output += call.out ?? 0
      callUsage.reasoning += call.reasoning ?? 0
      if (call.unknownUsage) callUsage.unknownCalls += 1
      if (call.cr !== null || call.cw !== null) callUsage.cacheFieldKnownCalls += 1
    }
    const sortedLatencies = latencies.sort((a, b) => a - b)
    const percentile = (p) => {
      if (sortedLatencies.length === 0) return null
      const index = Math.min(sortedLatencies.length - 1, Math.max(0, Math.ceil((p / 100) * sortedLatencies.length) - 1))
      return sortedLatencies[index]
    }
    let modelFirstShownCount = 0
    let acceptedWithMatchCount = 0
    let acceptedReversedCount = 0
    let acceptedUnaltered = 0
    let matchedPrefixSum = 0
    let matchedPrefixCount = 0
    for (const entry of agg.offers.values()) {
      if (entry.modelFirstShown === true) modelFirstShownCount += 1
      if (entry.acceptedSource === 'model' && entry.scored) {
        acceptedWithMatchCount += 1
        if (entry.intentReversed === true) acceptedReversedCount += 1
        if (entry.exact === true) acceptedUnaltered += 1
        if (typeof entry.prefix === 'number') {
          matchedPrefixSum += entry.prefix
          matchedPrefixCount += 1
        }
      }
    }
    const recordingPaused = store.pausedSince !== null || store.recordingStateError === true || store.recordingStatePending === true
    const recordingGaps = recordingPaused || store.gaps.some(gap => gap[1] >= windowStart)
    const orphanCount = agg.orphanHashes.size
    const kvDenom = callUsage.cacheRead + callUsage.nonCachedInput
    const kvCacheHitRate = kvDenom > 0 ? Math.round((callUsage.cacheRead / kvDenom) * 1000) / 10 : null
    const savedChars = agg.savedChars
    const estimatedSavedMinutes = Math.round((savedChars / 180) * 10) / 10
    const zeroCostAccepted = (agg.acceptedBySource.context ?? 0) + (agg.acceptedBySource.habit ?? 0) + (agg.acceptedBySource.pinned ?? 0)
    return {
      windowDays: days,
      generatedAt: now(),
      file: '<DSH_HOME>/next-message-predictor/events.jsonl',
      partial: readMeta.partial,
      scannedLines: readMeta.scannedLines,
      droppedLines: readMeta.droppedLines + (store.droppedCount ?? 0),
      unreadableFiles: readMeta.unreadableFiles,
      orphanEvents: orphanCount,
      rotationFailing: store.rotateFailed === true,
      recordingPaused,
      recordingGaps,
      recordingStateError: store.recordingStateError === true || store.recordingStatePending === true,
      incomplete: readMeta.partial || readMeta.unreadableFiles > 0 || orphanCount > 0 || store.rotateFailed === true || recordingGaps || (store.droppedCount ?? 0) > 0,
      requests: agg.requests,
      offers: agg.offerRequests,
      localFallbacks: agg.localFallbacks,
      abstains: agg.abstainRequests,
      unavailable: agg.unavailable,
      stale: agg.stale,
      cancelled: agg.cancelled,
      shown: agg.outcomes.shown,
      shownWithModel: agg.shownWithModel,
      shownMeasured: agg.shownMeasured,
      shownInferred: agg.shownInferred,
      modelFirstShownCount,
      selectionUnknown: agg.selectionUnknown,
      callCount: agg.calls.size,
      callUsage,
      accepted: agg.outcomes.accepted,
      acceptedBySource: {
        model: agg.acceptedBySource.model,
        habit: agg.acceptedBySource.habit,
        pinned: agg.acceptedBySource.pinned,
        ...(agg.acceptedBySource.context > 0 ? { context: agg.acceptedBySource.context } : {}),
      },
      contextAccepted: agg.acceptedBySource.context,
      zeroCostAccepted,
      sourceStats: {
        model: { shown: agg.sourceShown.model, accepted: agg.acceptedBySource.model },
        context: { shown: agg.sourceShown.context, accepted: agg.acceptedBySource.context },
        habit: { shown: agg.sourceShown.habit, accepted: agg.acceptedBySource.habit },
        pinned: { shown: agg.sourceShown.pinned, accepted: agg.acceptedBySource.pinned },
      },
      triggerStats: {
        auto: { ...agg.triggerStats.auto },
        manual: { ...agg.triggerStats.manual },
      },
      intentReversedCount: agg.intentReversedCount,
      acceptedReversedCount,
      acceptedWithMatchCount,
      intentReversedRate: acceptedWithMatchCount === 0 ? null : Math.round((acceptedReversedCount / acceptedWithMatchCount) * 1000) / 10,
      savedChars,
      estimatedSavedMinutes,
      kvCacheHitRate,
      dismissed: agg.outcomes.dismissed,
      overwritten: agg.outcomes.overwritten,
      expired: agg.outcomes.expired,
      closed: agg.outcomes.closed,
      showRate: agg.offerRequests === 0 ? null : Math.round((agg.outcomes.shown / agg.offerRequests) * 1000) / 10,
      acceptRate: agg.shownWithModel === 0 ? null : Math.round((agg.acceptedBySource.model / agg.shownWithModel) * 1000) / 10,
      acceptedUnalteredRate: acceptedWithMatchCount === 0 ? null : Math.round((acceptedUnaltered / acceptedWithMatchCount) * 1000) / 10,
      averagePrefixChars: matchedPrefixCount === 0
        ? null
        : Math.round((matchedPrefixSum / matchedPrefixCount) * 10) / 10,
      latencyP50: percentile(50),
      latencyP95: percentile(95),
      tokenDays: [...dayTokens.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, entry]) => ({ day, ...entry })),
      abstainReasons: [...agg.abstainReasons.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([reason, count]) => ({ reason, count })),
    }
  }

  async function probeDiskFingerprint(windowStart) {
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      return null
    }
    const rotated = []
    for (const name of names) {
      if (!/^events\..+\.jsonl$/u.test(name)) continue
      const rotatedAt = rotationTime(name)
      if (rotatedAt !== null && rotatedAt < windowStart - PENDING_TTL_MS) continue
      rotated.push(name)
    }
    rotated.sort()
    let currentSize = 0
    let currentIno = null
    try {
      const info = await statWithRetry(filePath)
      currentSize = info.size
      currentIno = info.ino
    } catch (error) {
      if (error?.code !== 'ENOENT') return null
    }
    return { rotatedKey: rotated.join('\u0000'), currentSize, currentIno }
  }

  /**
   * 7 天汇总（PLAN O01）：展示率、采纳率、采纳后未修改率、弃权原因分布、
   * P50/P95 延迟、日 token。只依赖哈希与分数，不含正文。
   * 支持 O(1) 增量滚动聚合（仅在外部改写、轮换或窗口漂移时才回退全量扫盘）。
   */
  async function summary(days = 7) {
    await store.queue
    // Never touch store.bytes outside store.queue (prevents stat race with concurrent append).
    await ensureRecordingStateLoaded()
    const windowDays = Math.max(1, Math.min(30, Number(days) || 7))
    const timeZone = getTimeZone()
    // 设置页每次打开和点“刷新”都会要一次汇总；几秒内重复请求在文件指纹未变时直接用缓存。
    const cache = store.summaryCache
    if (cache !== null && cache.days === windowDays && cache.timeZone === timeZone && now() - cache.at < SUMMARY_CACHE_MS && cache.writes === store.writeCount) {
      let cacheFresh = true
      if (cache.fp !== undefined) {
        let curSize = 0
        let curIno = null
        try {
          const info = await statWithRetry(filePath)
          curSize = info.size
          curIno = info.ino
        } catch (error) {
          if (error?.code !== 'ENOENT') cacheFresh = false
        }
        if (cacheFresh && (curSize !== cache.fp.currentSize || curIno !== cache.fp.currentIno)) {
          cacheFresh = false
          store.summaryCache = null
          store.agg = null
        }
      }
      if (cacheFresh) return cache.value
    }
    const writesBefore = store.writeCount
    const inflightKey = `${windowDays}\u0000${timeZone}\u0000${writesBefore}`
    if (store.inflightSummary !== null && store.inflightSummary.key === inflightKey) {
      return store.inflightSummary.promise
    }
    store.activeReaders += 1
    const promise = (async () => {
      try {
        const windowStartNow = now() - windowDays * 24 * 60 * 60 * 1000
        const inc = store.agg
        if (
          inc !== null &&
          inc.days === windowDays &&
          inc.timeZone === timeZone &&
          (inc.oldestT === null || inc.oldestT >= windowStartNow)
        ) {
          const fp = await probeDiskFingerprint(windowStartNow)
          if (
            fp !== null &&
            fp.rotatedKey === inc.rotatedKey &&
            fp.currentSize === inc.currentSize &&
            fp.currentIno === inc.currentIno &&
            store.writeCount === writesBefore
          ) {
            const value = finalizeSummary(inc.agg, windowDays, windowStartNow, timeZone, {
              partial: false,
              scannedLines: inc.scannedLines,
              droppedLines: 0,
              unreadableFiles: 0,
            })
            store.summaryCache = { days: windowDays, timeZone, at: now(), writes: writesBefore, fp: { currentSize: fp.currentSize, currentIno: fp.currentIno }, value }
            return value
          }
          store.agg = null
        }
        const value = await computeSummary(windowDays, timeZone)
        if (store.writeCount === writesBefore) {
          const fp = store.agg !== null
            ? { currentSize: store.agg.currentSize, currentIno: store.agg.currentIno }
            : undefined
          store.summaryCache = { days: windowDays, timeZone, at: now(), writes: writesBefore, fp, value }
        }
        return value
      } finally {
        store.activeReaders = Math.max(0, store.activeReaders - 1)
        if (store.inflightSummary !== null && store.inflightSummary.promise === promise) {
          store.inflightSummary = null
        }
      }
    })()
    store.inflightSummary = { key: inflightKey, promise }
    return promise
  }

  async function computeSummary(days, timeZone = getTimeZone()) {
    const windowStart = now() - days * 24 * 60 * 60 * 1000
    const writesAtStart = store.writeCount
    // Valid offers can cross the boundary by at most their two-hour lifetime.
    // Look back within that bound to distinguish intentional exclusion from missing data.
    const read = await readAllLines(windowStart - PENDING_TTL_MS)
    const lines = read.lines
    const outsideOffers = new Set()
    for (const line of lines) {
      if (line?.kind === 'request' && line.outcome === 'offer' && typeof line.g === 'string' &&
          Number.isFinite(line.t) && line.t < windowStart) outsideOffers.add(line.g)
    }
    const agg = createAggregator(outsideOffers)
    let oldestT = null
    for (let index = 0; index < lines.length; index += 1) {
      // 聚合阶段同样分批让出事件循环：5 万行的格式化/统计不能在 Host 主线程一口气跑完。
      if (index > 0 && index % SUMMARY_YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve))
      const line = lines[index]
      if (line === null || typeof line !== 'object' || typeof line.t !== 'number' || line.t < windowStart) continue
      if (oldestT === null || line.t < oldestT) oldestT = line.t
      foldLineIntoAggregator(agg, line, timeZone)
    }
    // Hydrate O(1) incremental aggregator when scan was complete, clean, and no concurrent write raced.
    if (!read.partial && read.unreadableFiles === 0 && read.scannedLines < MAX_SUMMARY_LINES - 500 && store.writeCount === writesAtStart) {
      const fp = await probeDiskFingerprint(windowStart)
      if (fp !== null && store.writeCount === writesAtStart) {
        store.agg = {
          days,
          timeZone,
          windowStart,
          oldestT,
          rotatedKey: fp.rotatedKey,
          currentSize: fp.currentSize,
          currentIno: fp.currentIno,
          scannedLines: read.scannedLines,
          agg,
        }
      }
    }
    return finalizeSummary(agg, days, windowStart, timeZone, read)
  }

  // 共享 store 里可能已有待匹配建议（插件重载）：构造时重新武装空闲清理。
  armIdlePrune()

  return {
    recordCall,
    noteSendClaim,
    recordRequest,
    markShown,
    recordOutcome,
    noteUserMessage,
    summary,
    filePath,
    flush: () => store.queue,
  }
}
