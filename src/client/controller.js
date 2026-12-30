// Browser-side controller for dsh-next-message-predictor.
//
// Owns the per-view state machine (inactive → waiting → requesting → offered →
// accepted/dismissed/suppressed/abstained/failed), the per-turn dedupe, the
// trigger delay, and every ownership check around a response. The React overlay
// is a thin renderer over these stores; the Settings section uses the same
// runtime API so there is exactly one writer.
//
// P1 has no model call. The Host answers from a fixed suggestion; this module
// never sends a draft or triggers a submission.

import {
  DEFAULT_CONFIG,
  OFFER_TTL_MS,
  PINNED_PHRASES_MAX,
  ROUTE,
  SCHEMA_VERSION,
  checkConfigField,
  isPlainObject,
  nmpPrefixMatches,
  pinnedPhraseProblem,
} from '../shared/config.js'
import { normalizePhraseKey, validateSuggestionText } from '../shared/output-validation.js'
import {
  OPERATION_ACCEPTED,
  OPERATION_CONFIG_SET,
  OPERATION_DISMISS,
  OPERATION_OUTCOME,
  OPERATION_PREDICT,
  OPERATION_RELEASE,
  OPERATION_RESULTS,
  OPERATION_SEND_CLAIM,
  SEND_CLAIM_TIMEOUT_MS,
  OPERATION_SESSION_PAUSE,
  OPERATION_SESSION_STATE,
  OPERATION_ROUTE_TEST,
  OPERATION_STATUS,
  OPERATION_UPDATE_APPLY,
  OPERATION_LEDGER_RECOVER,
  SOURCE_CONTEXT,
  SOURCE_HABIT,
  SOURCE_MODEL,
  SOURCE_PINNED,
  offerRing,
  sameSessionVersion,
  sessionTurnIdentity,
  validSessionVersion,
  validateResponseForClient,
} from '../shared/protocol.js'

/** Tiny observable store with the snapshot identity the renderer needs. */
export function createStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(patch) {
      if (typeof patch !== 'function') {
        if (patch === null || typeof patch !== 'object') return
        const keys = Object.keys(patch)
        if (keys.length === 0) return
        let changed = false
        for (const key of keys) {
          if (!Object.is(state[key], patch[key])) {
            changed = true
            break
          }
        }
        if (!changed) return
        state = { ...state, ...patch }
      } else {
        const next = patch(state)
        if (next === state) return
        state = next
      }
      for (const listener of listeners) listener()
    },
  }
}

const EMPTY_CONFIG = { ...DEFAULT_CONFIG }

/**
 * The config the Host sent, field by field: a value of the wrong type (a Host
 * from another version, a hand-edited profile) falls back to the default
 * instead of reaching the page, where `.trim()` on a number would blank it.
 */
function coerceConfig(raw) {
  const config = { ...EMPTY_CONFIG }
  if (!isPlainObject(raw)) return config
  for (const key of Object.keys(EMPTY_CONFIG)) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && checkConfigField(key, raw[key]).ok) config[key] = raw[key]
  }
  return config
}

/** How long each kind of request may take before the page stops waiting (ms). */
const RPC_TIMEOUT_STATUS_MS = 10000
const LOCAL_UPDATE_VERIFY_MS = 20000
const LOCAL_UPDATE_RECHECK_MS = 500

function nmpKnownBuildId(id) {
  return typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id)
}

function nmpLocalBuildStatus(raw, clientBuildId) {
  const runningId = nmpKnownBuildId(raw?.runningId) ? raw.runningId : ''
  const installedId = nmpKnownBuildId(raw?.installedId) ? raw.installedId : ''
  const different = runningId !== '' && installedId !== '' && runningId !== installedId
  return {
    state: raw == null ? 'legacy' : different && raw.state === 'update-available' ? 'update-available' :
      runningId !== '' && installedId === runningId && raw.state === 'current' ? 'current' : 'unknown',
    // The Host's actionable reason for an unverifiable build (missing folder,
    // invalid manifest, incomplete build …); kept so Settings can say why.
    reason: typeof raw?.reason === 'string' ? raw.reason.slice(0, 64) : '',
    runningId,
    installedId,
    clientBuildId,
    canApply: different && raw.state === 'update-available' && raw.canApply === true,
  }
}
/** A config write restarts the Host half of the plugin, so it gets longer. */
const RPC_TIMEOUT_SAVE_MS = 30000
const RPC_TIMEOUT_RESULTS_MS = 20000
/** On top of the model timeout the Host applies itself. */
const RPC_TIMEOUT_PREDICT_MARGIN_MS = 15000
/** After a failed status read: try again after these delays, then keep to the last one. */
const STATUS_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000]
const SESSION_POLL_MS = 800
// Greater than SESSION_POLL_MS + SESSION_RPC_TIMEOUT_MS (2600ms) and background poll (5000ms)
// so a slow 3s+ model response or normal window return never fails with false stale-view.
const SESSION_FRESH_MS = 6000
const SESSION_RPC_TIMEOUT_MS = 1800

const NO_CANDIDATES = Object.freeze([])

const INITIAL_ASSIST = {
  status: 'idle',
  text: '',
  /**
   * The candidate ring of this prediction; `text` is candidates[candidateIndex].
   * The model's candidates come first, then the user's own phrases (session
   * habit phrases, pinned phrases); `sources` says which is which, entry by entry.
   */
  candidates: NO_CANDIDATES,
  sources: NO_CANDIDATES,
  originalIndices: NO_CANDIDATES,
  candidateIndex: 0,
  /** Exact plain-text draft prefix matching the active offer during type-ahead / multi-step partial adoption. */
  matchedPrefix: '',
  suggestionId: '',
  turnKey: '',
  turnId: '',
  sessionId: '',
  completedEventSeq: 0,
  contextRevision: '',
  configRevision: 0,
  offerDraftRev: -1,
  sessionVersion: null,
  expiresAt: 0,
  fallback: false,
  provisional: false,
  upgrading: false,
  reason: '',
  error: '',
  hintMs: undefined,
}

/**
 * Feedback for a manual trigger, shown in the composer: 'predicting' while the
 * request runs, 'none' when it ended without a suggestion (with the reason).
 * Kept apart from the assist state, which sync() resets freely.
 */
const INITIAL_NOTICE = { kind: '', reason: '', intent: '', sessionId: '', at: 0, seq: 0 }
const INITIAL_SESSION_STATE = { available: false, pauseAvailable: false, pending: false, paused: false, terminal: '', reason: '', sessionId: '' }
const INITIAL_SESSION_CONTROL = { sessionId: '', show: false, canEdit: false }

const INITIAL_CONFIG_STATE = {
  ready: false,
  config: EMPTY_CONFIG,
  revision: 0,
  configErrors: [],
  capabilities: {},
  diagnostics: null,
  provider: '',
  hostError: '',
  route: null,
  mainPrefixStatus: null,
  budget: null,
  modelMode: '',
  routeP50: null,
  promptVersion: '',
  mode: '',
  /** Version the Host half reports; '' until known (or from a Host older than 0.3.0). */
  hostVersion: '',
  localBuild: null,
}

/**
 * What the DSH shell offers this page: whether the global panel is registered
 * and whether there is a left sidebar to add the entry to, plus the interface
 * language in use (components subscribe to render again when it changes).
 * Written by the client entry, read by Settings and the composer overlay.
 */
const INITIAL_SHELL_STATE = { panelAvailable: false, sidebarAvailable: false, language: '' }

/**
 * @param {object} options
 * @param {(operation: string, payload?: object, signal?: AbortSignal) => Promise<any>} options.rpc
 * @param {() => number} [options.now]
 * @param {boolean} [options.requireSessionState] - the shipped client requires Host coordination.
 */
export function createClientRuntime(options) {
  const rpc = options.rpc
  const now = typeof options.now === 'function' ? options.now : Date.now
  const configStore = createStore(INITIAL_CONFIG_STATE)
  const clientBuildId = options.clientBuildId ?? ''
  // The page owns this small handoff while DSH replaces its client module.
  const updateHandoff = options.updateHandoff ?? { request: null }
  const updateStore = createStore({ phase: updateHandoff.request ? 'checking' : '', failure: '' })
  const assistStore = createStore(INITIAL_ASSIST)
  const signalsStore = createStore({ composing: false, menuTick: 0 })
  const noticeStore = createStore(INITIAL_NOTICE)
  const PIN_TOAST_STORAGE_KEY = 'nmp.pin-toast.v1'
  let noticeSeq = 0
  const setNotice = (patch) => {
    noticeSeq += 1
    noticeStore.set({ ...patch, seq: noticeSeq })
  }
  try {
    const rawPinToast = typeof globalThis.sessionStorage?.getItem === 'function'
      ? globalThis.sessionStorage.getItem(PIN_TOAST_STORAGE_KEY)
      : null
    if (typeof rawPinToast === 'string' && rawPinToast.length > 0) {
      globalThis.sessionStorage?.removeItem?.(PIN_TOAST_STORAGE_KEY)
      if (rawPinToast.length <= 256) {
        const parsed = JSON.parse(rawPinToast)
        if (
          parsed !== null && typeof parsed === 'object' &&
          Number.isInteger(parsed.count) && parsed.count >= 0 &&
          Number.isInteger(parsed.max) && parsed.max > 0 && parsed.max <= 1000 &&
          parsed.count <= parsed.max &&
          typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) &&
          parsed.expiresAt > now() && parsed.expiresAt <= now() + 10_000
        ) {
          setNotice({ kind: 'pin-feedback', reason: 'pinned-ok', count: parsed.count, max: parsed.max, sessionId: '', at: now() })
        }
      }
    }
  } catch { /* storage unavailable */ }
  const displayStore = createStore({ reason: '', shown: false, detached: false })
  const sessionStore = createStore(INITIAL_SESSION_STATE)
  const sessionControlStore = createStore(INITIAL_SESSION_CONTROL)
  const shellStore = createStore(INITIAL_SHELL_STATE)
  // A manual request is running: follow the assist state to its end.
  assistStore.subscribe(() => {
    const notice = noticeStore.getSnapshot()
    if (notice.kind !== 'predicting') return
    const state = assistStore.getSnapshot()
    if (state.status === 'requesting' || state.status === 'waiting') return
    if (state.status === 'abstained' || state.status === 'unavailable' || state.status === 'failed') {
      setNotice({ kind: 'none', reason: state.reason, sessionId: notice.sessionId, at: now() })
    } else {
      noticeStore.set(INITIAL_NOTICE)
    }
  })
  /** The composer calls this once a 'none' notice has been on screen long enough. */
  function clearNotice() {
    const cur = noticeStore.getSnapshot()
    if (cur.kind === 'pin-feedback') {
      try { globalThis.sessionStorage?.removeItem?.(PIN_TOAST_STORAGE_KEY) } catch { /* ignore */ }
    }
    if (cur.kind !== '') noticeStore.set(INITIAL_NOTICE)
  }

  let disposed = false
  /** O07: non-empty when another ghost-text plugin owns the composer. */
  let conflictSource = ''
  let latestEnv = null
  let lastSessionId = ''
  let boundSessionId = ''
  const viewId = `nmp-view-${Math.random().toString(36).slice(2, 10)}`
  let sequence = 0
  let timer
  let activeRequest = null
  /** "Another one" in flight: the suggestion it was pressed on, kept in case nothing new comes back. */
  let manualFallback = null
  let sessionQuery = null
  let sessionPollTimer
  let sessionPollDueAt = 0
  let sessionRead = null
  let sessionWrite = null
  let terminalWrite = null
  let lastSessionCheckAt = 0
  let lastActivityAt = now()
  let knownSessionSnapshot = null
  /** Sessions observed in `running: true` before switching away (2 min TTL), so returning after completion auto-triggers. */
  const runningSessions = new Map()
  /** Deduped cacheOnly Host peek states per turn anchor (status + timestamp so transient miss/abort never poisons permanently). */
  const cachePeekedAnchors = new Map()
  /** Anchors where the user switched away or blurred while a Host prediction was already in-flight (2 min TTL). */
  const backgroundRequestedAnchors = new Map()
  let peekAbort = null
  /** @type {Set<string>} turn keys auto-served this session */
  const servedAuto = new Set()
  /** @type {Map<string, number>} turn key -> manual predictions asked on it (first + "another one") */
  const servedManual = new Map()
  /** @type {Set<string>} user began editing / IME composition on this turn */
  const suppressedTurns = new Set()
  /** @type {Set<string>} user pressed Esc on this turn */
  const dismissedTurns = new Set()
  /** @type {Set<string>} user adopted on this turn */
  const acceptedTurns = new Set()
  /**
   * 完成回合触发锚点。真实模型下 session.running 与 chat 投影的更新不同步：
   * running 可能先变 false，而新 turnId/turnEnds 稍后才到。因此不能用
   * “上一帧 running=true”直接触发，而要等待 running 由 true 变 false 后
   * **观察到 turnId 变化**再触发（并在超时后清理，避免永久 armed）。
   * @type {{ turnIdAtArm: string, idleAt: number | null, configRevision: number } | null}
   */
  let completionArm = null
  /** @type {Set<string>} suggestions already announced to assistive tech */
  const announced = new Set()
  /** O01：已上报的建议终态，避免重复 RPC（suggestionId -> Set<event>）。 */
  const reportedOutcomes = new Map()
  /** B09d：客户端集合上限（长会话不无限增长）。 */
  const CLIENT_SET_LIMIT = 500
  /** B01/B06：跨会话缓存与补发窗口。 */
  const SESSION_CACHE_LIMIT = 40
  const RESEND_WINDOW_MS = 30 * 60 * 1000
  const RETRY_DELAY_MS = 500
  /** Manual predictions per turn (first + "another one"); the Host enforces the same number. */
  const DEFAULT_MANUAL_LIMIT = 3
  /** 待补发：sessionId -> {turnKey, turnId, completedEventSeq, contextRevision, at} */
  const pendingBySession = new Map()
  /** 切会话恢复：sessionId -> {record, at} */
  const offersBySession = new Map()
  /** 输入后清空草稿恢复：turnKey -> {record, at} */
  const suspendedOffers = new Map()
  /** Stage 1 (N07, N21): bounded foreground opportunity ledger (no text, monotonic timestamps). */
  const opportunities = new Map()
  const OPPORTUNITY_LIMIT = 200
  /** Flag set briefly while markAccepted executes so programmatic insertion is never counted as self-input. */
  let programmaticInsertTurnKey = ''
  /** Turn key where the user explicitly pressed Esc to dismiss a 0ms local type-ahead ghost (reset on empty draft/turn change). */
  let dismissedLocalPinTurn = ''
  /** Verified Host session habit phrases cached in RAM per sessionId for 0ms local type-ahead (cleared on dispose). */
  const sessionHabitsBySession = new Map()
  /** Privacy-preserving FNV-1a hashed frecency ({ c: count, t: timestamp }) for accepted local phrases (zero plaintext persisted). */
  const LOCAL_RECENCY_STORAGE_KEY = 'nmp.local-recency.v1'
  const LOCAL_DEMOTE_STORAGE_KEY = 'nmp.local-demote.v1'
  const CFG_REV_STORAGE_KEY = 'nmp.cfg-rev.v1'
  const LOCAL_RECENCY_LIMIT = 50
  const LOCAL_DEMOTE_LIMIT = 20
  const LOCAL_DEMOTE_TTL_MS = 30 * 60 * 1000
  const FRECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000
  let lastKnownCfgToken = ''
  const hashRecencyKey = (key) => {
    let h = 0x811c9dc5
    for (let i = 0; i < key.length; i += 1) {
      h ^= key.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(36)
  }
  const parseRecencyEntry = (v) => {
    const maxT = now()
    if (Number.isFinite(v) && v > 0) return { c: 1, t: Math.min(maxT, v) }
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && Number.isFinite(v.c) && v.c >= 1 && Number.isFinite(v.t) && v.t > 0) {
      return { c: Math.min(999, Math.floor(v.c)), t: Math.min(maxT, v.t) }
    }
    return null
  }
  const RECENCY_KEY_RE = /^[0-9a-z]{1,8}$/u
  const frecencyScore = (entry) => (entry ? Math.log2(entry.c + 1) * FRECENCY_HALF_LIFE_MS + entry.t : 0)
  const localPhraseRecency = new Map()
  const localPhraseDemote = new Map()
  const mergeDemoteJson = (rawDemote) => {
    if (typeof rawDemote !== 'string' || rawDemote.length === 0 || rawDemote.length > 4096) return
    try {
      const parsed = JSON.parse(rawDemote)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const curNow = now()
      const cutoff = curNow - LOCAL_DEMOTE_TTL_MS
      for (const [k, v] of Object.entries(parsed)) {
        if (!RECENCY_KEY_RE.test(k) || !Number.isFinite(v) || v <= cutoff) continue
        const clamped = Math.min(curNow, v)
        const prev = localPhraseDemote.get(k) ?? 0
        if (clamped > prev) localPhraseDemote.set(k, clamped)
      }
      for (const [k, t] of localPhraseDemote) {
        if (t <= cutoff) localPhraseDemote.delete(k)
      }
      if (localPhraseDemote.size > LOCAL_DEMOTE_LIMIT) {
        const kept = [...localPhraseDemote.entries()].sort((a, b) => a[1] - b[1]).slice(-LOCAL_DEMOTE_LIMIT)
        localPhraseDemote.clear()
        for (const [k, t] of kept) localPhraseDemote.set(k, t)
      }
    } catch { /* ignore malformed storage */ }
  }
  const persistDemote = () => {
    try {
      if (typeof globalThis.localStorage?.setItem === 'function') {
        const obj = Object.create(null)
        for (const [k, v] of localPhraseDemote) obj[k] = v
        globalThis.localStorage.setItem(LOCAL_DEMOTE_STORAGE_KEY, JSON.stringify(obj))
      }
    } catch { /* ignore storage errors */ }
  }
  const noteLocalDemote = (phrase) => {
    const norm = normalizePhraseKey(phrase)
    if (norm === '') return
    const hk = hashRecencyKey(norm)
    if (!RECENCY_KEY_RE.test(hk)) return
    try {
      if (typeof globalThis.localStorage?.getItem === 'function') {
        mergeDemoteJson(globalThis.localStorage.getItem(LOCAL_DEMOTE_STORAGE_KEY))
      }
    } catch { /* ignore */ }
    localPhraseDemote.delete(hk)
    localPhraseDemote.set(hk, now())
    while (localPhraseDemote.size > LOCAL_DEMOTE_LIMIT) localPhraseDemote.delete(localPhraseDemote.keys().next().value)
    persistDemote()
  }
  const clearLocalDemote = (phrase) => {
    const norm = normalizePhraseKey(phrase)
    if (norm === '') return
    const hk = hashRecencyKey(norm)
    try {
      if (typeof globalThis.localStorage?.getItem === 'function') {
        mergeDemoteJson(globalThis.localStorage.getItem(LOCAL_DEMOTE_STORAGE_KEY))
      }
    } catch { /* ignore */ }
    if (localPhraseDemote.delete(hk)) persistDemote()
  }
  const isLocalDemoted = (phrase) => {
    const norm = normalizePhraseKey(phrase)
    if (norm === '') return false
    const hk = hashRecencyKey(norm)
    const at = localPhraseDemote.get(hk)
    if (!at) return false
    if (now() - at > LOCAL_DEMOTE_TTL_MS) {
      localPhraseDemote.delete(hk)
      return false
    }
    return true
  }
  const mergeRecencyJson = (rawRecency) => {
    if (typeof rawRecency !== 'string' || rawRecency.length === 0 || rawRecency.length > 8192) return
    try {
      const parsed = JSON.parse(rawRecency)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [k, v] of Object.entries(parsed)) {
        if (!RECENCY_KEY_RE.test(k)) continue
        const incoming = parseRecencyEntry(v)
        if (incoming === null) continue
        const cur = localPhraseRecency.get(k)
        if (!cur) {
          localPhraseRecency.set(k, incoming)
        } else {
          localPhraseRecency.set(k, { c: Math.min(999, Math.max(cur.c, incoming.c)), t: Math.max(cur.t, incoming.t) })
        }
      }
      if (localPhraseRecency.size > LOCAL_RECENCY_LIMIT) {
        const kept = [...localPhraseRecency.entries()]
          .sort((a, b) => frecencyScore(a[1]) - frecencyScore(b[1]))
          .slice(-LOCAL_RECENCY_LIMIT)
        localPhraseRecency.clear()
        for (const [k, e] of kept) localPhraseRecency.set(k, e)
      }
    } catch { /* ignore malformed storage */ }
  }
  try {
    if (typeof globalThis.localStorage?.getItem === 'function') {
      mergeRecencyJson(globalThis.localStorage.getItem(LOCAL_RECENCY_STORAGE_KEY))
      mergeDemoteJson(globalThis.localStorage.getItem(LOCAL_DEMOTE_STORAGE_KEY))
    }
  } catch { /* storage unavailable */ }
  const readLocalRecency = (phrase) => {
    const norm = normalizePhraseKey(phrase)
    if (norm === '') return 0
    return frecencyScore(localPhraseRecency.get(hashRecencyKey(norm)))
  }
  const noteLocalRecency = (phrase) => {
    const norm = normalizePhraseKey(phrase)
    if (norm === '') return
    const hk = hashRecencyKey(norm)
    if (!RECENCY_KEY_RE.test(hk)) return
    clearLocalDemote(phrase)
    try {
      if (typeof globalThis.localStorage?.getItem === 'function') {
        mergeRecencyJson(globalThis.localStorage.getItem(LOCAL_RECENCY_STORAGE_KEY))
      }
    } catch { /* ignore storage errors */ }
    const prev = localPhraseRecency.get(hk)
    const nextEntry = { c: Math.min(999, (prev?.c ?? 0) + 1), t: now() }
    localPhraseRecency.delete(hk)
    localPhraseRecency.set(hk, nextEntry)
    while (localPhraseRecency.size > LOCAL_RECENCY_LIMIT) localPhraseRecency.delete(localPhraseRecency.keys().next().value)
    try {
      if (typeof globalThis.localStorage?.setItem === 'function') {
        const obj = Object.create(null)
        for (const [k, v] of localPhraseRecency) obj[k] = v
        globalThis.localStorage.setItem(LOCAL_RECENCY_STORAGE_KEY, JSON.stringify(obj))
      }
    } catch { /* ignore quota/storage errors */ }
  }
  let lastStorageCfgRefreshAt = 0
  let storageCfgTimer = null
  let pendingStorageCfgToken = ''
  let storageCfgSeq = 0
  const CFG_REV_TOKEN_RE = /^\d{1,10}:\d{1,16}$/u
  const triggerStorageCfgRefresh = (token) => {
    const incomingRev = Number(token.slice(0, token.indexOf(':')))
    const curRev = configStore.getSnapshot().revision
    if (!Number.isInteger(incomingRev) || incomingRev < 0 || incomingRev > 0xFFFFFFFF || incomingRev <= curRev || token === lastKnownCfgToken) return
    lastStorageCfgRefreshAt = now()
    const seq = ++storageCfgSeq
    void loadStatus(RPC_TIMEOUT_STATUS_MS, true).then((res) => {
      if (res?.ok === true && seq === storageCfgSeq) lastKnownCfgToken = token
    })
  }
  const onStorage = (event) => {
    if (disposed || !event || typeof event !== 'object') return
    try {
      if (event.storageArea && globalThis.localStorage && event.storageArea !== globalThis.localStorage) return
    } catch { return }
    if (event.key === null) {
      localPhraseRecency.clear()
      localPhraseDemote.clear()
      return
    }
    if (event.key === LOCAL_RECENCY_STORAGE_KEY) {
      if (event.newValue === null) {
        localPhraseRecency.clear()
      } else if (typeof event.newValue === 'string' && event.newValue.length <= 4096) {
        try {
          const parsed = JSON.parse(event.newValue)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const entries = Object.entries(parsed)
            const valid = entries.length === 0 || entries.every(([k, v]) => RECENCY_KEY_RE.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0)
            if (valid) {
              localPhraseRecency.clear()
              if (entries.length > 0) mergeRecencyJson(event.newValue)
            }
          }
        } catch { /* ignore corrupt storage payload */ }
      }
    } else if (event.key === LOCAL_DEMOTE_STORAGE_KEY) {
      if (event.newValue === null) {
        localPhraseDemote.clear()
      } else if (typeof event.newValue === 'string' && event.newValue.length <= 4096) {
        try {
          const parsed = JSON.parse(event.newValue)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const entries = Object.entries(parsed)
            const valid = entries.length === 0 || entries.every(([k, v]) => RECENCY_KEY_RE.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0)
            if (valid) {
              localPhraseDemote.clear()
              if (entries.length > 0) mergeDemoteJson(event.newValue)
            }
          }
        } catch { /* ignore corrupt storage payload */ }
      }
    } else if (event.key === CFG_REV_STORAGE_KEY && typeof event.newValue === 'string' && event.newValue.length <= 32) {
      if (!CFG_REV_TOKEN_RE.test(event.newValue) || event.newValue === lastKnownCfgToken) return
      const curTs = now()
      const elapsed = curTs - lastStorageCfgRefreshAt
      if (elapsed >= 0 && elapsed < 500) {
        pendingStorageCfgToken = event.newValue
        if (storageCfgTimer === null) {
          storageCfgTimer = setTimeout(() => {
            storageCfgTimer = null
            const tok = pendingStorageCfgToken
            pendingStorageCfgToken = ''
            if (!disposed && tok !== '') triggerStorageCfgRefresh(tok)
          }, Math.max(10, 500 - elapsed))
        }
        return
      }
      if (storageCfgTimer !== null) {
        clearTimeout(storageCfgTimer)
        storageCfgTimer = null
        pendingStorageCfgToken = ''
      }
      triggerStorageCfgRefresh(event.newValue)
    }
  }
  const storageTarget = typeof globalThis.window?.addEventListener === 'function' ? globalThis.window : null
  if (storageTarget !== null) storageTarget.addEventListener('storage', onStorage)
  /** Instant Ctrl+Z Post-Adopt Ghost Resurrection buffer (draft-only accepts, RAM-only, 10s window). */
  let lastAcceptedOffer = null
  /** Advisory 0ms provisional instant offers piggybacked on session.state (RAM-only, bounded 20). */
  const provisionalByAnchor = new Map()
  let provisionalInteractionLocked = false
  const setProvisionalInteractionLocked = (locked) => { provisionalInteractionLocked = locked === true }
  const isProvisionalLocked = () => {
    const cur = assistStore.getSnapshot()
    return provisionalInteractionLocked || cur.matchedPrefix !== '' || cur.candidateIndex > 0
  }
  const isLocalOnlyId = (id) => typeof id === 'string' && (id.startsWith('local-pin:') || id.startsWith('local-undo:') || id.startsWith('local-provisional:'))
  const isLocalOnlyOffer = (state) => isLocalOnlyId(state?.suggestionId)
  const sameUndoHostPause = (version, coordinated) =>
    !coordinating() || (
      coordinated?.available === true &&
      coordinated.paused !== true &&
      version?.hostId === coordinated.hostId &&
      version?.pauseRevision === coordinated.pauseRevision
    )
  /** V3.2 #1 (N18/N19/R09/R28): anchors explicitly invalidated by Host BEFORE a new view arrives. */
  const invalidatedAnchors = new Set()

  function anchorIdentityKey(env) {
    if (env === null || env === undefined) return ''
    return `${env.sessionId}\u0000${env.branchEpoch}\u0000${env.turnId}\u0000${env.completedEventSeq}`
  }

  function isClientHighImpactText(text) {
    if (typeof text !== 'string' || text.trim() === '') return false
    const t = text.trim().replace(/[\u200B-\u200D\uFE00-\uFE0F]/gu, '')
    if (/^(?:好|好的|可以|可以的|行|行吧|同意|同意这个方案|按这个执行|确认|批准|照办|冲吧|安排上|安排吧|准了|走起吧|上线吧|直接上吧|照你说的办|继续|按这个来|直接执行|ok|okay|yes|sure|lgtm|looks?\s+(?:good|great)(?:\s+to\s+me)?|all\s+good(?:[,\s]+proceed)?|ship\s+it|send\s+it|green\s+light|pull\s+the\s+trigger|go\s+ahead(?:\s+and\s+do\s+it)?|do\s+it(?:\s+now)?|(?:i\s+)?approve|approved|confirmed|proceed)[\p{Emoji_Presentation}\p{Extended_Pictographic}\s。．.！!～~]*$/iu.test(t)) return true
    const normalized = t.replace(/(?<=[\u3400-\u9fff])[.\s-]+(?=[\u3400-\u9fff])/gu, '').replace(/\b([a-z])(?:[.\s_]([a-z])){2,}\b/giu, (m) => m.replace(/[.\s_]/g, ''))
    const stripped = normalized.replace(/(?:(?:别|不要)忘(?:记|了)?|记得|(?:别|不要)(?:犹豫|等|管|废话|跑测试)(?:了|着|它|这个)?|不用(?:跑)?测试|\bdon['’]?t\s+(?:forget\s+to|hesitate\s+to|wait\s+to)\b|\bskip\s+[^,.;!\n]{1,24}\s+and\b)/giu, ' ')
    const hiRe = /(?:推送|强推|推到线上|发布|发版|上线|部署|回滚|提交并推送|提交代码|直接提交|合并|合入|合到主干|删除|删掉|删库|清库|清空|抹掉|直接施工|开始施工|按方案施工|付款|支付|转账|对外发送|\b(?:push|publish|deploy|release|delete|merge|commit|drop|truncate|rm\s+(?:-[a-z]*r[a-z]*|--recursive)|docker\s+rm|helm\s+(?:upgrade|uninstall|rollback)|kubectl\s+(?:apply|delete|drain)|terraform\s+apply|npm\s+unpublish|flush(?:all|db)|aws\s+s3\s+(?:rm|rb)|git\s+(?:reset\s+--hard|tag\s+-d)|wipe|purge|destroy)\b)/iu
    const negRe = /(?:不要|先别|别|暂不|禁止|\b(?:don['’]?t|do\s+not|never|skip)\b)/iu
    const pivotParts = stripped.split(/[，,。；;\n]+|(?:\b(?:and\s+then|then|but|instead)\b|然后|但是?|而是|改而|改为|并(?=(?:推送|强推|发布|发版|上线|部署|回滚|删除|删掉|提交|合并)))/iu)
    for (let i = 0; i < pivotParts.length; i += 1) {
      const c = pivotParts[i]
      const hiM = hiRe.exec(c)
      if (hiM === null) continue
      const negM = negRe.exec(c.slice(0, hiM.index))
      if (negM === null) return true
    }
    return false
  }

  function clearManualFallback(reportClosed = false) {
    const fallback = manualFallback
    manualFallback = null
    if (fallback !== null && reportClosed) {
      reportOutcome(fallback.record.suggestionId, fallback.record.sessionId, 'closed')
    }
    return fallback
  }

  function invalidateAnchorNow(env, status = 'abstained', reason = 'stale-context') {
    const key = anchorIdentityKey(env)
    if (key !== '') addBounded(invalidatedAnchors, key)
    clearManualFallback(true)
    if (env?.sessionId) offersBySession.delete(env.sessionId)
    if (env) suspendedOffers.delete(turnKeyOf(env))
    if (key !== '') provisionalByAnchor.delete(key)
    clearTimer()
    setAssist({ ...INITIAL_ASSIST, status, reason, sessionId: env?.sessionId ?? '' })
  }

  function registerOpportunity(env, triggerPath) {
    if (env === null || env === undefined || !env.sessionId || !env.turnId) return null
    const tkey = turnKeyOf(env)
    const existing = opportunities.get(tkey)
    if (existing !== undefined) return existing
    const ts = now()
    const record = {
      opportunityId: `opp-${ts.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      turnKey: tkey,
      triggerPath,
      completedAt: completionArm?.idleAt ?? ts,
      eligibleAt: ts,
      dispatchedAt: null,
      firstShownAt: null,
      firstShownEvidence: 'none',
      firstShownIndex: null,
      firstShownSource: null,
      modelFirstShownAt: null,
      firstSelfInputAt: null,
      directAcceptAt: null,
      selectedIndex: null,
      selectedSource: null,
      outcome: 'pending',
    }
    opportunities.set(tkey, record)
    while (opportunities.size > OPPORTUNITY_LIMIT) {
      const oldest = opportunities.keys().next().value
      if (oldest === undefined) break
      opportunities.delete(oldest)
    }
    return record
  }

  function noteSelfInput(tkey) {
    if (tkey === '' || tkey === programmaticInsertTurnKey) return
    const opp = opportunities.get(tkey)
    if (opp === undefined || opp.firstSelfInputAt !== null) return
    opp.firstSelfInputAt = now()
    if (opp.firstShownAt === null && opp.outcome === 'pending') opp.outcome = 'missed-self-input'
  }

  function addBounded(set, value) {
    set.add(value)
    while (set.size > CLIENT_SET_LIMIT) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }

  /** B01：记下“回合已完成但当时窗口不可见/无焦点”的待补发标记。 */
  function rememberPending(state) {
    if (state === null || state === undefined || state.sessionId === '' || state.turnId === '') return
    pendingBySession.delete(state.sessionId)
    pendingBySession.set(state.sessionId, {
      turnKey: state.turnKey,
      turnId: state.turnId,
      completedEventSeq: state.completedEventSeq,
      contextRevision: state.contextRevision,
      at: now(),
    })
    while (pendingBySession.size > SESSION_CACHE_LIMIT) pendingBySession.delete(pendingBySession.keys().next().value)
  }

  /** The parts of a visible offer needed to show it again later. */
  function offerRecord(state) {
    return {
      text: state.text,
      candidates: state.candidates,
      sources: state.sources,
      ...(Array.isArray(state.originalIndices) && state.originalIndices.length === state.candidates.length ? { originalIndices: state.originalIndices } : {}),
      candidateIndex: state.candidateIndex,
      suggestionId: state.suggestionId,
      expiresAt: state.expiresAt,
      sessionId: state.sessionId,
      turnId: state.turnId,
      turnKey: state.turnKey,
      completedEventSeq: state.completedEventSeq,
      contextRevision: state.contextRevision,
      configRevision: state.configRevision,
      sessionVersion: state.sessionVersion,
      fallback: state.fallback === true,
      ...(state.restoredAfterUndo === true ? { restoredAfterUndo: true } : {}),
    }
  }

  /** B06：把当前建议按会话保存，切回时恢复（不再请求 Host）。 */
  function rememberOffer(state, env) {
    if (state === null || env === null || state.status !== 'offered' || state.suggestionId === '' || isLocalOnlyOffer(state)) return false
    const record = offerRecord(state)
    offersBySession.delete(state.sessionId)
    offersBySession.set(state.sessionId, { record, at: now() })
    while (offersBySession.size > SESSION_CACHE_LIMIT) offersBySession.delete(offersBySession.keys().next().value)
    return true
  }

  /** B06：切回会话时恢复缓存中的建议（草稿为空、回合未变、未终结、未过期）。 */
  function restoreCachedOffer(env) {
    if (env === null || !env.sessionId || env.turnId === '' || env.running || !semanticEmpty(env) || env.composing) return false
    const cached = offersBySession.get(env.sessionId)
    if (cached === undefined) return false
    const record = cached.record
    if (record.expiresAt <= now() || (record.configRevision !== undefined && record.configRevision !== configStore.getSnapshot().revision)) {
      offersBySession.delete(env.sessionId)
      return false
    }
    const coordinated = sessionStore.getSnapshot()
    if (coordinating() && (!coordinated.available || coordinated.sessionId !== env.sessionId)) {
      // Wait for the fresh Host snapshot instead of discarding a valid cached offer.
      return false
    }
    if (!currentSessionVersion(record.sessionVersion)) {
      offersBySession.delete(env.sessionId)
      return false
    }
    // Wait while chat history is still hydrating earlier turns on session switch-back.
    if (record.completedEventSeq > 0 && env.completedEventSeq < record.completedEventSeq) return false
    const sameTurnAnchor = record.turnId === env.turnId && record.completedEventSeq === env.completedEventSeq
    const contextCompatible = record.completedEventSeq > 0 ? sameTurnAnchor : (sameTurnAnchor && record.contextRevision === env.contextRevision)
    if (!contextCompatible) {
      offersBySession.delete(env.sessionId)
      return false
    }
    const tkey = turnKeyOf(env)
    if (acceptedTurns.has(tkey) || dismissedTurns.has(tkey) || suppressedTurns.has(tkey)) {
      offersBySession.delete(env.sessionId)
      return false
    }
    offersBySession.delete(env.sessionId)
    showOffer(env, { ...record, contextRevision: env.contextRevision, offerDraftRev: env.draftRev })
    return true
  }

  /** O01：把当前建议的展示/被覆盖/过期/关闭上报给 Host（不含正文）。 */
  function noteOutcome(event) {
    const state = assistStore.getSnapshot()
    if (isLocalOnlyOffer(state)) return
    reportOutcome(state.suggestionId, state.sessionId, event)
  }

  /** 上报某一条建议的去向；同一条建议的同一种去向只报一次。 */
  function reportOutcome(suggestionId, sessionId, event) {
    if (typeof suggestionId !== 'string' || suggestionId === '' || suggestionId.startsWith('debug-') || isLocalOnlyId(suggestionId)) return
    const seen = reportedOutcomes.get(suggestionId)
    if (seen !== undefined && seen.has(event)) return
    const set = seen ?? new Set()
    set.add(event)
    reportedOutcomes.set(suggestionId, set)
    while (reportedOutcomes.size > CLIENT_SET_LIMIT) {
      const oldest = reportedOutcomes.keys().next().value
      if (oldest === undefined) break
      reportedOutcomes.delete(oldest)
    }
    void rpc(OPERATION_OUTCOME, {
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_OUTCOME,
      suggestionId,
      sessionId,
      event,
    }).catch(() => {})
  }

  /** The ghost actually became visible: report "shown" with candidate index & source (N07, R29, R43). */
  function noteShown() {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || state.suggestionId === '' || isLocalOnlyOffer(state)) return
    const index = Number.isInteger(state.candidateIndex) ? state.candidateIndex : 0
    const originalIndex = Array.isArray(state.originalIndices) && Number.isInteger(state.originalIndices[index]) ? state.originalIndices[index] : index
    const source = state.sources[index] ?? SOURCE_MODEL
    const opp = opportunities.get(state.turnKey)
    const ts = now()
    if (opp !== undefined) {
      if (opp.firstShownAt === null) {
        opp.firstShownAt = ts
        opp.firstShownEvidence = 'measured'
        opp.firstShownIndex = index
        opp.firstShownSource = source
      }
      if (source === SOURCE_MODEL && index === 0 && opp.modelFirstShownAt === null) {
        opp.modelFirstShownAt = ts
      }
    }
    const shownKey = `shown:${index}`
    const seen = reportedOutcomes.get(state.suggestionId)
    if (seen !== undefined && seen.has(shownKey)) return
    const set = seen ?? new Set()
    set.add('shown')
    set.add(shownKey)
    reportedOutcomes.set(state.suggestionId, set)
    while (reportedOutcomes.size > CLIENT_SET_LIMIT) {
      const oldest = reportedOutcomes.keys().next().value
      if (oldest === undefined) break
      reportedOutcomes.delete(oldest)
    }
    void rpc(OPERATION_OUTCOME, {
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_OUTCOME,
      suggestionId: state.suggestionId,
      sessionId: state.sessionId,
      event: 'shown',
      index: originalIndex,
      originalIndex,
      source,
    }).catch(() => {})
  }

  /** O01: read the Host's 7-day result summary for the settings page. */
  async function loadResults() {
    try {
      const body = await rpc(OPERATION_RESULTS, {}, undefined, RPC_TIMEOUT_RESULTS_MS)
      return body !== null && typeof body === 'object' && body.ok === true && body.value !== null ? body.value : { available: false, summary: null }
    } catch {
      return { available: false, summary: null }
    }
  }
  /** @type {object | null} last chat projection digest, diagnostics only */
  let legacySnapshot = null

  /**
   * Record a bounded digest of the chat projection for diagnostics/debugging.
   * Never includes message text.
   */
  function noteLegacy(nodes, turnEnds) {
    if (nodes !== null && typeof nodes === 'object' && !Array.isArray(nodes) && typeof nodes.mode === 'string') {
      legacySnapshot = {
        mode: nodes.mode,
        nodeCount: Number(nodes.nodeCount) || 0,
        candidate: nodes.candidate ?? null,
      }
      return
    }
    const list = Array.isArray(nodes) ? nodes : []
    const digest = {
      nodeCount: list.length,
      nodes: list.slice(-8).map((node) => ({
        kind: node !== null && typeof node === 'object' ? node.kind : typeof node,
        turn: node !== null && typeof node === 'object' ? node.turn : undefined,
        seq: node !== null && typeof node === 'object' ? node.seq : undefined,
        interrupted: node !== null && typeof node === 'object' ? node.interrupted : undefined,
        blockKinds:
          node !== null && typeof node === 'object' && Array.isArray(node.blocks)
            ? node.blocks.map((block) => (block !== null && typeof block === 'object' ? block.kind : typeof block))
            : undefined,
      })),
      turnEnds:
        turnEnds !== null && turnEnds !== undefined && typeof turnEnds.entries === 'function'
          ? list.slice(-8).map((node) => [node?.turn, turnEnds.get(node?.turn)])
          : turnEnds === undefined
            ? 'undefined'
            : typeof turnEnds,
    }
    legacySnapshot = digest
  }

  /** Turn identity shared with the Host for dismiss/accepted correlation. */
  function turnKeyOf(env) {
    return env.sessionId + '\u0000' + env.branchEpoch + '\u0000' + env.turnId
  }

  function sameAnchor(first, second) {
    if (first === null || second === null || turnKeyOf(first) !== turnKeyOf(second)) return false
    if (first.completedEventSeq !== second.completedEventSeq) return false
    // When completedEventSeq > 0 (authoritative Host sequence), ignore benign contextRevision (nodes.length) drift
    // from scrolling older chat history; offline tests with completedEventSeq === 0 still check contextRevision strictly.
    if (first.completedEventSeq > 0) return true
    return first.contextRevision === second.contextRevision
  }

  /** Save offer / pending completion / in-flight background anchor when leaving a session (shared by detachView & sync). */
  function saveDepartingView(departingEnv, state) {
    if (departingEnv === null || departingEnv === undefined || !departingEnv.sessionId) return false
    let remembered = false
    if (state.status === 'offered') remembered = rememberOffer(state, departingEnv)
    if (state.status === 'waiting') rememberPending(state)
    if (
      state.status !== 'waiting' &&
      state.status !== 'requesting' &&
      state.status !== 'offered' &&
      completionArm !== null &&
      departingEnv.phase === 'plain' &&
      departingEnv.turnId !== '' &&
      departingEnv.turnId !== completionArm.turnIdAtArm &&
      !servedAuto.has(turnKeyOf(departingEnv))
    ) {
      rememberPending({ ...departingEnv, turnKey: turnKeyOf(departingEnv) })
    }
    if (state.status === 'requesting' && departingEnv.turnId !== '' && departingEnv.completedEventSeq > 0) {
      const prevKey = anchorIdentityKey(departingEnv)
      if (prevKey !== '') {
        cachePeekedAnchors.delete(prevKey)
        backgroundRequestedAnchors.delete(prevKey)
        backgroundRequestedAnchors.set(prevKey, now())
        while (backgroundRequestedAnchors.size > SESSION_CACHE_LIMIT) {
          backgroundRequestedAnchors.delete(backgroundRequestedAnchors.keys().next().value)
        }
      }
    }
    return remembered
  }

  function setAssist(patch) {
    assistStore.set(patch)
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  /** Cancel the current in-flight request, if any, and release its waiter slot. */
  function abortInflight() {
    if (peekAbort !== null) {
      peekAbort.abort()
      peekAbort = null
    }
    if (activeRequest === null) return
    sequence += 1
    const { id, abort } = activeRequest
    activeRequest = null
    abort.abort()
    void rpc(OPERATION_RELEASE, { requestId: id }).catch(() => {})
  }

  /** Clear the visible offer and optionally keep a terminal status for the turn. */
  function clearOffer(status, outcome) {
    const nextStatus = typeof status === 'string' ? status : 'idle'
    const state = assistStore.getSnapshot()
    if (state.status === 'offered' && typeof outcome === 'string') noteOutcome(outcome)
    if (state.text === '' && state.suggestionId === '' && state.status === nextStatus) return
    setAssist({ ...INITIAL_ASSIST, status: nextStatus, sessionId: state.sessionId, turnKey: state.turnKey, turnId: state.turnId })
  }

  function clearWork(status, outcome) {
    clearTimer()
    abortInflight()
    clearOffer(status, outcome)
  }

  function showOffer(env, result) {
    clearTimer()
    // A fresh Host result carries `alternatives` and `local`; a restored record
    // carries the full ring (`candidates` + `sources`) and where the user had got to.
    let candidates
    let sources
    if (Array.isArray(result.candidates) && result.candidates.length > 0) {
      candidates = result.candidates
      sources = Array.isArray(result.sources) && result.sources.length === candidates.length ? result.sources : candidates.map(() => SOURCE_MODEL)
    } else {
      const ring = offerRing(result)
      candidates = ring.map((entry) => entry.text)
      sources = ring.map((entry) => entry.source)
    }
    if (candidates.length === 0) {
      candidates = [result.text]
      sources = [SOURCE_MODEL]
    }
    // Cache verified Host session habit phrases in RAM for 0ms local type-ahead autocomplete.
    if (env?.sessionId) {
      const habits = []
      for (let i = 0; i < candidates.length; i += 1) {
        if (sources[i] === SOURCE_HABIT && typeof candidates[i] === 'string' && candidates[i] !== '') {
          habits.push(candidates[i])
        }
      }
      if (habits.length > 0) {
        const prev = sessionHabitsBySession.get(env.sessionId) ?? []
        const seenKeys = new Set()
        const merged = []
        for (const phrase of [...habits, ...prev]) {
          const k = normalizePhraseKey(phrase)
          if (k === '' || seenKeys.has(k)) continue
          seenKeys.add(k)
          merged.push(phrase)
          if (merged.length >= 12) break
        }
        sessionHabitsBySession.delete(env.sessionId)
        sessionHabitsBySession.set(env.sessionId, merged)
        while (sessionHabitsBySession.size > SESSION_CACHE_LIMIT) {
          sessionHabitsBySession.delete(sessionHabitsBySession.keys().next().value)
        }
      }
    }
    const originalIndices = Array.isArray(result.originalIndices) && result.originalIndices.length === candidates.length
      ? result.originalIndices
      : candidates.map((_, i) => i)
    const candidateIndex = Number.isInteger(result.candidateIndex) && result.candidateIndex >= 0 && result.candidateIndex < candidates.length ? result.candidateIndex : 0
    setAssist({
      ...INITIAL_ASSIST,
      status: 'offered',
      text: candidates[candidateIndex] ?? result.text,
      candidates,
      sources,
      originalIndices,
      candidateIndex,
      matchedPrefix: typeof result.matchedPrefix === 'string' ? result.matchedPrefix : '',
      suggestionId: result.suggestionId,
      expiresAt: result.expiresAt,
      sessionId: env.sessionId,
      turnId: env.turnId,
      turnKey: turnKeyOf(env),
      completedEventSeq: env.completedEventSeq,
      contextRevision: env.contextRevision,
      configRevision: configStore.getSnapshot().revision,
      offerDraftRev: env.draftRev,
      sessionVersion: result.sessionVersion ?? null,
      fallback: result.fallback === true,
      ...(result.restoredAfterUndo === true ? { restoredAfterUndo: true } : {}),
    })
    timer = setTimeout(() => {
      timer = undefined
      if (assistStore.getSnapshot().suggestionId === result.suggestionId) {
        noteDisplay('offer-expired')
        clearOffer('idle', 'expired')
      }
    }, Math.max(0, result.expiresAt - now()))
    timer?.unref?.()
  }

  let statusRetryTimer
  let statusRetryAttempt = 0
  function cancelStatusRetry() {
    if (statusRetryTimer !== undefined) {
      clearTimeout(statusRetryTimer)
      statusRetryTimer = undefined
    }
  }
  /** The Host did not answer: ask again later, less and less often. */
  function scheduleStatusRetry() {
    if (disposed || statusRetryTimer !== undefined) return
    const delay = STATUS_RETRY_DELAYS_MS[Math.min(statusRetryAttempt, STATUS_RETRY_DELAYS_MS.length - 1)]
    statusRetryAttempt += 1
    statusRetryTimer = setTimeout(() => {
      statusRetryTimer = undefined
      void loadStatus()
    }, delay)
    statusRetryTimer?.unref?.()
  }
  /** Record a failed status read. What was known before stays on screen, marked as possibly stale. */
  function statusFailed(message) {
    const previous = configStore.getSnapshot()
    configStore.set(previous.ready === true ? { ...previous, hostError: message } : { ...INITIAL_CONFIG_STATE, ready: true, hostError: message })
    scheduleStatusRetry()
    return { ok: false, error: message }
  }

  let statusRequest = null
  let statusGeneration = 0
  let updateTimer

  function canRunBuild(state = configStore.getSnapshot()) {
    return clientBuildId === '' ||
      (updateHandoff.request == null && state.localBuild?.runningId === clientBuildId)
  }

  function finishUpdate(phase, failure = '') {
    updateHandoff.request = null
    updateStore.set({ phase, failure })
    if (latestEnv !== null) sync(latestEnv)
  }

  function checkLocalUpdate() {
    clearTimeout(updateTimer)
    if (disposed || updateHandoff.request == null) return
    const { targetBuildId, expiresAt, failure, settled, acknowledged } = updateHandoff.request
    const state = configStore.getSnapshot()
    const build = state.localBuild
    if (failure) {
      finishUpdate('failed', failure)
    } else if (settled && state.hostError === '' && build?.state === 'current' &&
      build.runningId === targetBuildId && clientBuildId === targetBuildId) {
      finishUpdate(acknowledged ? 'applied' : 'verified')
    } else if (Date.now() >= expiresAt) {
      finishUpdate('failed', 'unconfirmed')
    } else {
      updateTimer = setTimeout(() => void loadStatus(2000, true), Math.min(LOCAL_UPDATE_RECHECK_MS, expiresAt - Date.now()))
      updateTimer?.unref?.()
    }
  }

  async function applyLocalUpdate(targetBuildId) {
    const state = configStore.getSnapshot()
    if (disposed || updateHandoff.request != null || state.hostError !== '' ||
      state.localBuild?.canApply !== true || state.localBuild.installedId !== targetBuildId) return false
    const request = { targetBuildId, expiresAt: Date.now() + LOCAL_UPDATE_VERIFY_MS }
    updateHandoff.request = request
    updateStore.set({ phase: 'checking', failure: '' })
    if (latestEnv !== null) sync(latestEnv)
    checkLocalUpdate()
    try {
      const body = await rpc(OPERATION_UPDATE_APPLY, { targetBuildId }, undefined, 14000)
      if (updateHandoff.request === request) {
        request.acknowledged = body?.ok === true && body.value?.accepted === true
        if (body?.ok === false && typeof body.error?.code === 'string') request.failure = body.error.code
      }
    } catch {
      // A changing route can lose its reply. Verify read-only and never replay this request.
    } finally {
      // The original renderer can be disposed before the old Host's reply.
      // The next renderer must see its result before reporting completion.
      request.settled = true
    }
    if (!disposed) void loadStatus(2000, true)
    return true
  }

  /** Fetch effective config + diagnostics; coalesce focus and Settings reads. */
  function loadStatus(timeoutMs = RPC_TIMEOUT_STATUS_MS, fresh = false) {
    if (statusRequest !== null && !fresh) return statusRequest
    const generation = ++statusGeneration
    statusRequest = readStatus(timeoutMs, generation, fresh).finally(() => {
      if (generation !== statusGeneration) return
      statusRequest = null
      checkLocalUpdate()
    })
    return statusRequest
  }

  async function readStatus(timeoutMs, generation, fresh = false) {
    try {
      const body = await rpc(OPERATION_STATUS, fresh ? { fresh: true } : {}, undefined, timeoutMs)
      if (disposed || generation !== statusGeneration) return { ok: false, error: 'stale-status' }
      if (!body || body.ok !== true || body.value === null || typeof body.value !== 'object') {
        const errorCode = body && body.error && typeof body.error.code === 'string' && body.error.code !== '' ? body.error.code : ''
        const message = errorCode || (body && body.error && body.error.message ? body.error.message : 'status-unavailable')
        return statusFailed(String(message))
      }
      const value = body.value
      cancelStatusRetry()
      statusRetryAttempt = 0
      const nextState = {
        ready: true,
        config: coerceConfig(value.config),
        revision: typeof value.configRevision === 'number' ? value.configRevision : 0,
        configErrors: Array.isArray(value.configErrors) ? value.configErrors : [],
        capabilities: value.capabilities ?? {},
        diagnostics: value.diagnostics ?? null,
        provider: typeof value.provider === 'string' ? value.provider : '',
        hostError: '',
        route: value.route ?? null,
        mainPrefixStatus: value.mainPrefixStatus ?? null,
        budget: value.budget ?? null,
        promptVersion: typeof value.promptVersion === 'string' ? value.promptVersion : '',
        mode: typeof value.mode === 'string' ? value.mode : '',
        routeP50: Number.isFinite(value.routeP50) ? value.routeP50 : null,
        hostVersion: typeof value.version === 'string' ? value.version : '',
        localBuild: clientBuildId ? nmpLocalBuildStatus(value.localBuild, clientBuildId) : null,
      }
      const prev = configStore.getSnapshot()
      if (nextState.revision !== prev.revision) {
        provisionalByAnchor.clear()
      }
      if (nextState.config.habitMinCount !== prev.config.habitMinCount || nextState.config.habitSuggestions !== true) {
        sessionHabitsBySession.clear()
      }
      const shallowEq = (a, b) => {
        if (a === b) return true
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
        const ka = Object.keys(a)
        const kb = Object.keys(b)
        if (ka.length !== kb.length) return false
        for (let i = 0; i < ka.length; i += 1) {
          const k = ka[i]
          if (a[k] !== b[k]) return false
        }
        return true
      }
      const sameConfig = (a, b) => {
        if (a === b) return true
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
        const ka = Object.keys(a)
        const kb = Object.keys(b)
        if (ka.length !== kb.length) return false
        for (let i = 0; i < ka.length; i += 1) {
          const k = ka[i]
          const va = a[k]
          const vb = b[k]
          if (va === vb) continue
          if (Array.isArray(va) && Array.isArray(vb) && va.length === vb.length && va.every((x, idx) => x === vb[idx])) continue
          return false
        }
        return true
      }
      const sameStatus = prev.ready === true &&
        prev.revision === nextState.revision &&
        prev.hostError === nextState.hostError &&
        prev.provider === nextState.provider &&
        prev.mode === nextState.mode &&
        prev.promptVersion === nextState.promptVersion &&
        prev.hostVersion === nextState.hostVersion &&
        prev.routeP50 === nextState.routeP50 &&
        sameConfig(prev.config, nextState.config) &&
        shallowEq(prev.route, nextState.route) &&
        shallowEq(prev.budget, nextState.budget) &&
        shallowEq(prev.localBuild, nextState.localBuild) &&
        shallowEq(prev.capabilities, nextState.capabilities) &&
        shallowEq(prev.mainPrefixStatus, nextState.mainPrefixStatus) &&
        shallowEq(prev.diagnostics?.counters, nextState.diagnostics?.counters) &&
        (prev.diagnostics?.events?.length ?? 0) === (nextState.diagnostics?.events?.length ?? 0) &&
        prev.diagnostics?.events?.at?.(-1)?.at === nextState.diagnostics?.events?.at?.(-1)?.at &&
        prev.diagnostics?.events?.at?.(-1)?.kind === nextState.diagnostics?.events?.at?.(-1)?.kind &&
        prev.diagnostics?.events?.at?.(-1)?.reason === nextState.diagnostics?.events?.at?.(-1)?.reason &&
        Array.isArray(prev.configErrors) && Array.isArray(nextState.configErrors) &&
        prev.configErrors.length === nextState.configErrors.length &&
        prev.configErrors.every((e, i) => e === nextState.configErrors[i])
      if (!sameStatus) {
        configStore.set(nextState)
      }
      return { ok: true, value }
    } catch (error) {
      if (disposed || generation !== statusGeneration) return { ok: false, error: 'stale-status' }
      return statusFailed(error instanceof Error ? error.message : String(error))
    }
  }

  async function recoverLedger(mode, confirm = false) {
    try {
      const body = await rpc(OPERATION_LEDGER_RECOVER, { mode, confirm }, undefined, RPC_TIMEOUT_SAVE_MS)
      await loadStatus(RPC_TIMEOUT_STATUS_MS, true)
      return body?.ok === true ? { ok: true } : { ok: false, error: body?.error?.code || 'ledger-recovery-failed' }
    } catch {
      // A lost response may follow a successful write; refresh the authoritative state.
      void loadStatus(RPC_TIMEOUT_STATUS_MS, true)
      return { ok: false, error: 'ledger-recovery-failed' }
    }
  }

  /** Zero-token live verification of a (possibly unsaved) model route via Host prepareOnly. */
  async function testRoute(draft, signal) {
    try {
      const payload = { ...(draft && typeof draft === 'object' ? draft : {}) }
      const sid = (latestEnv !== null && typeof latestEnv.sessionId === 'string' && latestEnv.sessionId !== '')
        ? latestEnv.sessionId
        : lastSessionId
      if (sid !== '' && !payload.sessionId) {
        payload.sessionId = sid
      }
      const body = await rpc(OPERATION_ROUTE_TEST, payload, signal, RPC_TIMEOUT_STATUS_MS)
      if (!body || body.ok !== true) {
        const code = body?.error?.code || body?.error?.message || 'route-unavailable'
        return { ok: false, error: code }
      }
      return { ok: true, value: body.value ?? { valid: false, reason: 'route-unavailable' } }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Persist a partial config through the Host config editor. */
  async function saveConfig(patch) {
    try {
      const before = configStore.getSnapshot()
      const payload = before.ready === true && Number.isInteger(before.revision) && before.revision >= 0
        ? { patch, expectedConfigRevision: before.revision }
        : { patch }
      const body = await rpc(OPERATION_CONFIG_SET, payload, undefined, RPC_TIMEOUT_SAVE_MS)
      if (!body || body.ok !== true) {
        const code = body && body.error && typeof body.error.code === 'string' && body.error.code !== '' ? body.error.code : ''
        const message = body && body.error && typeof body.error.message === 'string' ? body.error.message : ''
        // Self-heal multi-tab 409 config-changed immediately so Settings never deadlocks on a stale revision!
        if (code === 'config-changed') {
          await loadStatus(RPC_TIMEOUT_STATUS_MS, true)
        }
        return { ok: false, error: code || message }
      }
      const value = body.value ?? {}
      const nextConfig = coerceConfig(value.config)
      const prev = configStore.getSnapshot()
      if (nextConfig.habitMinCount !== prev.config.habitMinCount || nextConfig.habitSuggestions !== true) {
        sessionHabitsBySession.clear()
      }
      const nextMainPrefixStatus = prev.mainPrefixStatus != null
        ? { ...prev.mainPrefixStatus, enabled: nextConfig.reuseMainPrefix === true, redactOff: nextConfig.redactSecrets !== true }
        : prev.mainPrefixStatus
      const nextRev = typeof value.configRevision === 'number' ? value.configRevision : 0
      const cfgToken = `${nextRev}:${now()}`
      lastKnownCfgToken = cfgToken
      configStore.set({
        ...prev,
        ready: true,
        config: nextConfig,
        revision: nextRev,
        configErrors: Array.isArray(value.configErrors) ? value.configErrors : [],
        hostError: '',
        route: value.route ?? prev.route,
        mainPrefixStatus: value.mainPrefixStatus ?? nextMainPrefixStatus,
        budget: value.budget ?? prev.budget,
        promptVersion: typeof value.promptVersion === 'string' ? value.promptVersion : prev.promptVersion,
        mode: typeof value.mode === 'string' ? value.mode : prev.mode,
      })
      try {
        if (typeof globalThis.localStorage?.setItem === 'function') {
          globalThis.localStorage.setItem(CFG_REV_STORAGE_KEY, cfgToken)
        }
      } catch { /* ignore quota/storage errors */ }
      // A check started before the write must not restore the prior configuration.
      void loadStatus(RPC_TIMEOUT_STATUS_MS, true)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Evaluate whether this exact view could be offered a suggestion right now. */
  function eligibility(env, options) {
    const configState = configStore.getSnapshot()
    if (!configState.ready) return { ok: false, reason: 'config-loading' }
    if (configState.hostError !== '') return { ok: false, reason: 'host-unavailable' }
    if (configState.config.enabled !== true) return { ok: false, reason: 'disabled' }
    if (!canRunBuild(configState)) return { ok: false, reason: 'build-mismatch' }
    if (configState.capabilities.connectionFetch !== true) return { ok: false, reason: 'host-route-unavailable' }
    if (env === null || env === undefined) return { ok: false, reason: 'no-view' }
    if (!env.sessionId) return { ok: false, reason: 'no-session' }
    const sessionReason = sessionStateReason(env, options)
    if (sessionReason) return { ok: false, reason: sessionReason }
    const allowBlankTurn = options?.allowBlankTurn === true
    if (!allowBlankTurn && env.turnId === '') return { ok: false, reason: 'no-completed-turn' }
    if (env.running) return { ok: false, reason: 'turn-running' }
    if (!allowBlankTurn && env.hasFinalText !== true) return { ok: false, reason: 'no-final-assistant-text' }
    if (!allowBlankTurn && env.sessionBlank === true) return { ok: false, reason: 'blank-session' }
    if (env.sessionRemoved === true) return { ok: false, reason: 'session-removed' }
    if (!allowBlankTurn && env.awaitingFirstTurn === true) return { ok: false, reason: 'awaiting-first-turn' }
    if (env.canEdit !== true) return { ok: false, reason: 'not-editable' }
    if (options?.allowMatchedPrefix === true) {
      if ((env.occurrencesCount ?? 0) > 0 || (env.attachmentCount ?? 0) > 0 || (env.queuedCount ?? 0) > 0 || env.claimed === true) {
        return { ok: false, reason: 'draft-not-empty' }
      }
    } else if (!semanticEmpty(env)) {
      return { ok: false, reason: 'draft-not-empty' }
    }
    if (env.phase !== 'plain') return { ok: false, reason: 'input-frozen' }
    if (env.composing) return { ok: false, reason: 'composing' }
    if (env.pendingInteraction === true) return { ok: false, reason: 'pending-interaction' }
    if (env.menuOpen) return { ok: false, reason: 'menu-open' }
    if (!env.windowVisible || !env.windowFocused) return { ok: false, reason: 'window-inactive' }
    return { ok: true }
  }

  function coordinating() {
    return options.requireSessionState === true || configStore.getSnapshot().capabilities.sessionState === true
  }

  function anchorFor(env) {
    return {
      sessionId: env.sessionId,
      branchEpoch: env.branchEpoch,
      turnId: env.turnId,
      completedEventSeq: typeof env.completedEventSeq === 'number' ? env.completedEventSeq : 0,
      contextRevision: env.contextRevision,
    }
  }

  function stateQueryFor(env) {
    const anchor = env.turnId ? anchorFor(env) : undefined
    return { sessionId: env.sessionId, ...(anchor === undefined ? {} : { anchor }) }
  }

  function sameSessionQuery(a, b) {
    if (a === b) return true
    if (a === null || b === null) return false
    if (a.sessionId !== b.sessionId) return false
    const aa = a.anchor
    const ba = b.anchor
    if (aa === ba) return true
    if (aa === undefined || ba === undefined) return false
    return aa.turnId === ba.turnId &&
      aa.completedEventSeq === ba.completedEventSeq &&
      aa.contextRevision === ba.contextRevision &&
      aa.branchEpoch === ba.branchEpoch
  }

  function pollIntervalMs() {
    if (!latestEnv?.windowVisible) return 10000
    if (!latestEnv?.windowFocused) return 5000
    if (latestEnv.running) return 4000
    const status = assistStore.getSnapshot().status
    if (status === 'offered' || status === 'waiting' || status === 'requesting' || completionArm !== null) return SESSION_POLL_MS
    if (!semanticEmpty(latestEnv)) return 4000
    if (now() - lastActivityAt < 10000) return 1500
    return 3000
  }

  function sessionStateReason(env, opts) {
    if (!coordinating()) return ''
    const state = sessionStore.getSnapshot()
    const baseFresh = Math.max(SESSION_FRESH_MS, pollIntervalMs() * 2 + SESSION_RPC_TIMEOUT_MS)
    const staleThreshold = sessionRead !== null ? baseFresh * 2 : baseFresh
    if (state.sessionId !== env.sessionId || state.pending || !state.available ||
      !sameSessionQuery(sessionQuery, stateQueryFor(env)) || now() - lastSessionCheckAt > staleThreshold) {
      return state.reason || 'session-state-unavailable'
    }
    if (state.paused) return 'session-paused'
    if (state.terminal === 'accepted' && opts?.allowUndoLocal !== true) return 'turn-accepted'
    return ''
  }

  function currentSessionVersion(version) {
    return !coordinating() || sameSessionVersion(version, sessionStore.getSnapshot())
  }

  function updateSessionControl(env) {
    const previous = sessionControlStore.getSnapshot()
    const sessionId = env?.sessionId ?? ''
    const show = Boolean(sessionId && env.canManageSession !== false && !env.sessionRemoved && !env.inputMissing)
    const canEdit = show && env.canEdit === true && env.phase === 'plain'
    if (previous.sessionId !== sessionId || previous.show !== show || previous.canEdit !== canEdit) {
      sessionControlStore.set({ sessionId, show, canEdit })
    }
  }

  function cancelSessionRead() {
    clearTimeout(sessionPollTimer)
    sessionPollTimer = undefined
    sessionPollDueAt = 0
    sessionRead?.abort()
    sessionRead = null
  }

  function stopSessionTracking() {
    cancelSessionRead()
    sessionWrite?.abort()
    sessionWrite = null
    sessionQuery = null
    knownSessionSnapshot = null
    lastSessionCheckAt = 0
    if (sessionStore.getSnapshot() !== INITIAL_SESSION_STATE) sessionStore.set(() => INITIAL_SESSION_STATE)
  }

  function scheduleSessionRead() {
    if (disposed || sessionQuery === null || sessionWrite !== null) return
    clearTimeout(sessionPollTimer)
    const delay = pollIntervalMs()
    sessionPollDueAt = now() + delay
    sessionPollTimer = setTimeout(() => {
      sessionPollTimer = undefined
      sessionPollDueAt = 0
      void refreshSessionState()
    }, delay)
    sessionPollTimer?.unref?.()
  }

  function invalidateSessionWork(sessionId, wholeSession, state) {
    clearNotice()
    clearManualFallback(true)
    const activeTurnKey = latestEnv !== null && latestEnv.sessionId === sessionId ? turnKeyOf(latestEnv) : ''
    if (wholeSession) {
      completionArm = null
      pendingBySession.delete(sessionId)
      for (const pk of provisionalByAnchor.keys()) {
        if (pk.startsWith(`${sessionId}\u0000`)) provisionalByAnchor.delete(pk)
      }
    } else if (activeTurnKey !== '' && latestEnv !== null) {
      const pKey = anchorIdentityKey(latestEnv)
      if (pKey !== '') provisionalByAnchor.delete(pKey)
    }
    offersBySession.delete(sessionId)
    for (const [key, cached] of suspendedOffers) {
      if (cached.record.sessionId === sessionId && (wholeSession || (activeTurnKey !== '' && key === activeTurnKey))) suspendedOffers.delete(key)
    }
    clearWork(state?.paused ? 'paused' : state?.terminal || 'idle')
    if (activeTurnKey !== '' && state?.terminal === 'accepted') addBounded(acceptedTurns, activeTurnKey)
    if (activeTurnKey !== '' && state?.terminal === 'dismissed') addBounded(dismissedTurns, activeTurnKey)
  }

  function applySessionSnapshot(query, value) {
    if (!validSessionVersion(value) || !Number.isSafeInteger(value.stateRevision) || value.stateRevision < 0 ||
      value.stateRevision < value.turnRevision || value.stateRevision < value.pauseRevision ||
      value.sessionId !== query.sessionId || typeof value.paused !== 'boolean' ||
      !['', 'accepted', 'dismissed'].includes(value.terminal)) return false
    const previous = sessionStore.getSnapshot()
    const known = knownSessionSnapshot
    const sameHost = known !== null && known.value.hostId === value.hostId
    const sameTurn = sameHost && known.query.anchor?.completedEventSeq === query.anchor?.completedEventSeq &&
      known.query.anchor?.turnId === query.anchor?.turnId &&
      known.query.anchor?.branchEpoch === query.anchor?.branchEpoch
    if (sameHost && (value.stateRevision < known.value.stateRevision || value.pauseRevision < known.value.pauseRevision)) {
      return true
    }
    const pauseChanged = known !== null && (!sameHost || value.pauseRevision !== known.value.pauseRevision)
    const terminalChanged = sameTurn && value.turnRevision !== known.value.turnRevision
    const next = { ...value, available: true, pauseAvailable: true, pending: false, reason: '' }
    const cachedOffer = next.cachedOffer
    if (Object.prototype.hasOwnProperty.call(next, 'cachedOffer')) delete next.cachedOffer
    const provisionalOffer = next.provisionalOffer
    if (Object.prototype.hasOwnProperty.call(next, 'provisionalOffer')) delete next.provisionalOffer
    if (
      !value.paused &&
      value.terminal === '' &&
      provisionalOffer &&
      typeof provisionalOffer.text === 'string' &&
      provisionalOffer.text !== '' &&
      Array.isArray(provisionalOffer.local) &&
      provisionalOffer.local.length > 0 &&
      provisionalOffer.local.length <= 16 &&
      provisionalOffer.local[0]?.text === provisionalOffer.text &&
      provisionalOffer.local.every((e) => e !== null && typeof e === 'object' && typeof e.text === 'string' && e.text !== '' && e.source === SOURCE_CONTEXT && validateSuggestionText(e.text, { maxGraphemes: 160 }).ok) &&
      provisionalOffer.configRevision === configStore.getSnapshot().revision &&
      Number.isFinite(provisionalOffer.expiresAt) &&
      provisionalOffer.expiresAt > now() &&
      validSessionVersion(provisionalOffer.sessionVersion) &&
      sameSessionVersion(provisionalOffer.sessionVersion, next) &&
      latestEnv !== null &&
      query.anchor !== undefined &&
      sameAnchor(latestEnv, query.anchor)
    ) {
      const pKey = anchorIdentityKey(latestEnv)
      if (pKey !== '' && !invalidatedAnchors.has(pKey)) {
        provisionalByAnchor.delete(pKey)
        provisionalByAnchor.set(pKey, provisionalOffer)
        while (provisionalByAnchor.size > 20) provisionalByAnchor.delete(provisionalByAnchor.keys().next().value)
      }
    }
    const wasStale = now() - lastSessionCheckAt > Math.max(SESSION_FRESH_MS, pollIntervalMs() * 2 + SESSION_RPC_TIMEOUT_MS)
    knownSessionSnapshot = { query, value }
    lastSessionCheckAt = now()
    const sessionStateChanged = !previous.available || !previous.pauseAvailable || previous.pending || previous.reason ||
      !sameSessionVersion(previous, next) || previous.paused !== next.paused || previous.terminal !== next.terminal
    if (sessionStateChanged) sessionStore.set(() => next)
    const active = assistStore.getSnapshot()
    if (value.paused) offersBySession.delete(query.sessionId)
    const keepLocalUndo = !pauseChanged && !value.paused && active.status === 'offered' &&
      active.suggestionId.startsWith('local-undo:') &&
      active.sessionVersion?.hostId === value.hostId &&
      active.sessionVersion?.pauseRevision === value.pauseRevision
    let workInvalidated = false
    if (!keepLocalUndo && (pauseChanged || (value.paused && active.status !== 'paused') || terminalChanged ||
      (value.terminal === 'accepted' && active.status === 'offered') ||
      (value.terminal === 'dismissed' && active.status === 'offered' && !sameSessionVersion(active.sessionVersion, value)))) {
      const currentTurnKey = latestEnv !== null ? turnKeyOf(latestEnv) : ''
      if (pauseChanged || value.paused || !terminalChanged || active.status !== value.terminal || active.turnKey !== currentTurnKey) {
        invalidateSessionWork(query.sessionId, pauseChanged || value.paused, value)
        workInvalidated = true
      }
    }
    // 1-RTT piggybacked cachedOffer hydration on session switch-back.
    if (
      !workInvalidated &&
      !value.paused &&
      (value.terminal === '' || value.terminal === 'dismissed') &&
      cachedOffer?.result?.kind === 'offer' &&
      cachedOffer.configRevision === configStore.getSnapshot().revision &&
      cachedOffer.result.expiresAt > now() &&
      sameSessionVersion(cachedOffer.sessionVersion, next) &&
      latestEnv !== null &&
      query.anchor !== undefined &&
      sameAnchor(latestEnv, query.anchor) &&
      semanticEmpty(latestEnv)
    ) {
      const checkId = `piggy-${query.sessionId}`
      const validated = validateResponseForClient(
        { requestId: checkId, anchor: query.anchor, configRevision: cachedOffer.configRevision, sessionVersion: cachedOffer.sessionVersion, result: cachedOffer.result },
        { requestId: checkId, anchor: query.anchor },
      )
      const key = anchorIdentityKey(latestEnv)
      const tkey = turnKeyOf(latestEnv)
      const curAssist = assistStore.getSnapshot()
      const recoverable = curAssist.status === 'idle' || curAssist.status === 'closed' ||
        (curAssist.status === 'abstained' && (curAssist.reason === 'stale-view' || curAssist.reason === 'window-inactive' || curAssist.reason === 'menu-open'))
      if (
        validated.ok &&
        recoverable &&
        !suppressedTurns.has(tkey) && !dismissedTurns.has(tkey) && !acceptedTurns.has(tkey) &&
        !invalidatedAnchors.has(key) &&
        eligibility(latestEnv).ok
      ) {
        backgroundRequestedAnchors.delete(key)
        cachePeekedAnchors.delete(key)
        cachePeekedAnchors.set(key, { status: 'hit', at: now() })
        while (cachePeekedAnchors.size > CLIENT_SET_LIMIT) cachePeekedAnchors.delete(cachePeekedAnchors.keys().next().value)
        showOffer(latestEnv, { ...cachedOffer.result, sessionVersion: next })
        return true
      }
    }
    if (latestEnv !== null && (sessionStateChanged || workInvalidated || wasStale || active.status === 'waiting' || completionArm !== null || pendingBySession.has(query.sessionId) || offersBySession.has(query.sessionId))) {
      sync(latestEnv)
    }
    return true
  }

  function failSessionCheck(reason) {
    const state = sessionStore.getSnapshot()
    const active = assistStore.getSnapshot()
    if (active.status === 'offered' && latestEnv !== null && active.sessionId === latestEnv.sessionId) {
      rememberOffer(active, latestEnv)
    }
    sessionStore.set({ available: false, pauseAvailable: false, pending: false, reason })
    clearNotice()
    clearManualFallback(true)
    completionArm = null
    clearWork(state?.paused ? 'paused' : state?.terminal || 'idle')
  }

  async function refreshSessionState() {
    const query = sessionQuery
    if (disposed || query === null || sessionRead !== null || sessionWrite !== null) return
    cancelSessionRead()
    const abort = new AbortController()
    sessionRead = abort
    const curAssist = assistStore.getSnapshot()
    const cfgSnap = configStore.getSnapshot()
    const recoverable = curAssist.status === 'idle' || curAssist.status === 'closed' ||
      (curAssist.status === 'abstained' && (curAssist.reason === 'stale-view' || curAssist.reason === 'window-inactive' || curAssist.reason === 'menu-open'))
    const envForPeek = latestEnv
    const tkeyForPeek = envForPeek !== null ? turnKeyOf(envForPeek) : ''
    const anchorKeyForPeek = envForPeek !== null ? anchorIdentityKey(envForPeek) : ''
    const canPiggyback =
      query.anchor !== undefined &&
      cfgSnap.ready === true &&
      cfgSnap.config.enabled === true &&
      recoverable &&
      !offersBySession.has(query.sessionId) &&
      envForPeek !== null &&
      sameAnchor(envForPeek, query.anchor) &&
      semanticEmpty(envForPeek) &&
      envForPeek.windowVisible &&
      envForPeek.windowFocused &&
      !envForPeek.running &&
      !envForPeek.composing &&
      !suppressedTurns.has(tkeyForPeek) &&
      !dismissedTurns.has(tkeyForPeek) &&
      !acceptedTurns.has(tkeyForPeek) &&
      !invalidatedAnchors.has(anchorKeyForPeek)
    const payload = canPiggyback
      ? { ...query, includeCachedOffer: true, expectedConfigRevision: cfgSnap.revision }
      : query
    let body
    try {
      body = await rpc(OPERATION_SESSION_STATE, payload, abort.signal, SESSION_RPC_TIMEOUT_MS)
    } catch {
      body = null
    }
    if (disposed || abort.signal.aborted || sessionRead !== abort || query !== sessionQuery) return
    sessionRead = null
    if (body?.ok !== true || !applySessionSnapshot(query, body.value)) failSessionCheck('session-state-unavailable')
    scheduleSessionRead()
  }

  function trackSession(env, previous) {
    if (!coordinating() || !configStore.getSnapshot().config.enabled || !env.sessionId || env.sessionRemoved || env.canManageSession === false) {
      if (sessionQuery !== null) stopSessionTracking()
      return
    }
    const query = stateQueryFor(env)
    if (!sameSessionQuery(query, sessionQuery)) {
      cancelSessionRead()
      if (sessionQuery?.sessionId !== query.sessionId) {
        stopSessionTracking()
        sessionStore.set({ sessionId: query.sessionId, pauseAvailable: false })
      } else {
        // Keep pauseAvailable intact across turn transitions within the SAME sessionId
        // so the SessionPause button does not flicker disabled on every turn boundary.
        sessionStore.set({ available: false })
      }
      sessionQuery = query
      void refreshSessionState()
    } else if (
      (!previous?.windowVisible && env.windowVisible) ||
      (!previous?.windowFocused && env.windowFocused) ||
      (previous?.running === true && !env.running) ||
      (previous !== null && !semanticEmpty(previous) && semanticEmpty(env) && now() - lastSessionCheckAt > 1200) ||
      (sessionRead === null && now() - lastSessionCheckAt > Math.max(SESSION_FRESH_MS, pollIntervalMs() * 2 + SESSION_RPC_TIMEOUT_MS))
    ) {
      void refreshSessionState()
    } else if (sessionRead === null && sessionPollDueAt > 0 && now() + pollIntervalMs() + 200 < sessionPollDueAt) {
      scheduleSessionRead()
    }
  }

  async function toggleSessionPause(sessionId) {
    let query = sessionQuery
    let state = sessionStore.getSnapshot()
    if (query?.sessionId === sessionId && state.sessionId === sessionId && sessionWrite === null &&
      (state.available || state.pauseAvailable) && now() - lastSessionCheckAt > SESSION_FRESH_MS * 2) {
      await refreshSessionState()
      query = sessionQuery
      state = sessionStore.getSnapshot()
    }
    if (query?.sessionId !== sessionId || state.sessionId !== sessionId || sessionWrite !== null ||
      (!state.available && !state.pauseAvailable) || now() - lastSessionCheckAt > SESSION_FRESH_MS * 2) {
      void refreshSessionState()
      return false
    }
    if (!sessionControlStore.getSnapshot().canEdit || !configStore.getSnapshot().config.enabled) return false
    cancelSessionRead()
    const abort = new AbortController()
    sessionWrite = abort
    sessionStore.set({ pending: true, reason: '' })
    let body
    try {
      body = await rpc(OPERATION_SESSION_PAUSE, {
        ...query, paused: !state.paused, expectedHostId: state.hostId, expectedPauseRevision: state.pauseRevision,
      }, abort.signal, SESSION_RPC_TIMEOUT_MS)
    } catch {
      body = null
    }
    if (disposed || abort.signal.aborted || sessionWrite !== abort) return false
    sessionWrite = null
    if (body?.ok !== true) {
      const code = body?.error?.code
      const reason = code === 'session-pause-capacity' || code === 'session-state-changed' ? code : 'session-pause-failed'
      sessionStore.set({ pending: false, available: false, pauseAvailable: false, reason })
      invalidateSessionWork(query.sessionId, true, state)
      // Surface the failure via visible composer notice as well as the accessible status span.
      setNotice({ kind: 'none', reason, sessionId, at: now() })
      // Preserve the failure long enough to read it. The next poll confirms
      // the current state even when the Host committed but its reply was lost.
      scheduleSessionRead()
      return false
    }
    if (sessionQuery !== query) {
      void refreshSessionState()
    } else if (!applySessionSnapshot(query, body.value)) {
      failSessionCheck('session-pause-failed')
      scheduleSessionRead()
      return false
    }
    scheduleSessionRead()
    return true
  }

  /** Semantic emptiness: no text, no whitespace-only text, no chips/attachments/claim/queued input. */
  function semanticEmpty(env) {
    if (env.draft !== '') return false
    if ((env.occurrencesCount ?? 0) > 0) return false
    if ((env.attachmentCount ?? 0) > 0) return false
    if ((env.queuedCount ?? 0) > 0) return false
    if (env.claimed === true) return false
    return true
  }

  function scheduleAuto(env, tkey, triggerPath = 'immediate-foreground', armedIdleAt = null) {
    clearTimer()
    registerOpportunity(env, triggerPath)
    setAssist({
      ...INITIAL_ASSIST,
      status: 'waiting',
      sessionId: env.sessionId,
      turnId: env.turnId,
      turnKey: tkey,
      completedEventSeq: env.completedEventSeq,
      contextRevision: env.contextRevision,
      configRevision: configStore.getSnapshot().revision,
    })
    const delay = Math.max(0, Number(configStore.getSnapshot().config.triggerDelayMs) || 0)
    // Overlap session.state RTT with triggerDelayMs using captured idleAt (bounded 0..5000ms).
    const rawElapsed = typeof armedIdleAt === 'number' ? now() - armedIdleAt : 0
    const elapsedSinceIdle = rawElapsed >= 0 && rawElapsed <= 5000 ? rawElapsed : 0
    const remainingDelay = Math.max(0, delay - elapsedSinceIdle)
    timer = setTimeout(() => {
      timer = undefined
      const current = latestEnv
      if (disposed || current === null) return
      if (!sameAnchor(current, env) || !semanticEmpty(current)) {
        clearOffer('idle')
        return
      }
      const check = eligibility(current)
      if (!check.ok) {
        if (check.reason === 'window-inactive') {
          rememberPending({ ...current, turnKey: turnKeyOf(current) })
          clearOffer('idle')
          return
        }
        setAssist({ ...INITIAL_ASSIST, status: 'abstained', reason: check.reason, sessionId: current.sessionId })
        return
      }
      if (suppressedTurns.has(turnKeyOf(current)) || dismissedTurns.has(turnKeyOf(current)) || acceptedTurns.has(turnKeyOf(current))) {
        return
      }
      void requestPrediction('auto', current)
    }, remainingDelay)
  }

  function makeRequestId() {
    return `nmp-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }

  /** Dispatch one predict request and validate the answer against this view. */
  async function requestPrediction(trigger, env, retryCount = 0, attempt = 0, intent = '') {
    if (disposed) return
    if (peekAbort !== null) {
      peekAbort.abort()
      peekAbort = null
    }
    const sessionVersion = coordinating() ? sessionStore.getSnapshot() : undefined
    if (sessionVersion !== undefined && sessionStateReason(env) !== '') {
      void refreshSessionState()
      clearNotice()
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'idle', reason: 'session-state-unavailable', sessionId: env.sessionId })
      return
    }
    const mySequence = ++sequence
    const tkey = turnKeyOf(env)
    if (trigger === 'auto') addBounded(servedAuto, tkey)
    else if (retryCount === 0) {
      servedManual.delete(tkey)
      servedManual.set(tkey, attempt + 1)
      while (servedManual.size > CLIENT_SET_LIMIT) servedManual.delete(servedManual.keys().next().value)
    }
    const id = makeRequestId()
    const opp = opportunities.get(tkey)
    if (opp !== undefined && opp.dispatchedAt === null) opp.dispatchedAt = now()
    const abort = new AbortController()
    activeRequest = { id, abort }
    const requestedRevision = configStore.getSnapshot().revision
    const anchor = anchorFor(env)
    const provKey = trigger === 'auto' ? anchorIdentityKey(env) : ''
    const provHit = provKey !== '' && !invalidatedAnchors.has(provKey) && configStore.getSnapshot().config.manualOnly !== true ? provisionalByAnchor.get(provKey) : undefined
    const provSvOk = !coordinating() || (provHit?.sessionVersion && sessionVersion && sameSessionVersion(provHit.sessionVersion, sessionVersion))
    if (
      provHit !== undefined &&
      provHit.expiresAt > now() &&
      provHit.configRevision === requestedRevision &&
      provSvOk &&
      Array.isArray(provHit.local) &&
      provHit.local.length > 0
    ) {
      const provEntries = provHit.local.filter((e) => e && typeof e.text === 'string' && e.text !== '')
      const provCandidates = provEntries.map((e) => e.text)
      const provSources = provEntries.map(() => SOURCE_CONTEXT)
      if (provCandidates.length > 0) {
        setAssist({
          ...INITIAL_ASSIST,
          status: 'offered',
          provisional: true,
          upgrading: true,
          text: provCandidates[0],
          candidates: provCandidates,
          sources: provSources,
          originalIndices: provCandidates.map((_, idx) => idx),
          candidateIndex: 0,
          suggestionId: `local-provisional:${tkey}`,
          expiresAt: provHit.expiresAt,
          sessionId: env.sessionId,
          turnId: env.turnId,
          turnKey: tkey,
          completedEventSeq: env.completedEventSeq,
          contextRevision: env.contextRevision,
          offerDraftRev: env.draftRev,
          configRevision: requestedRevision,
          sessionVersion: sessionVersion ?? null,
        })
      } else {
        setAssist({
          ...INITIAL_ASSIST,
          status: 'requesting',
          sessionId: env.sessionId,
          turnId: env.turnId,
          turnKey: tkey,
          completedEventSeq: env.completedEventSeq,
          contextRevision: env.contextRevision,
          offerDraftRev: env.draftRev,
          configRevision: requestedRevision,
        })
      }
    } else {
      setAssist({
        ...INITIAL_ASSIST,
        status: 'requesting',
        sessionId: env.sessionId,
        turnId: env.turnId,
        turnKey: tkey,
        completedEventSeq: env.completedEventSeq,
        contextRevision: env.contextRevision,
        offerDraftRev: env.draftRev,
        configRevision: requestedRevision,
      })
    }
    let body
    try {
      body = await rpc(OPERATION_PREDICT, {
        schemaVersion: SCHEMA_VERSION,
        operation: OPERATION_PREDICT,
        requestId: id,
        viewId,
        anchor,
        expectedConfigRevision: requestedRevision,
        ...(sessionVersion === undefined ? {} : { sessionVersion: {
          hostId: sessionVersion.hostId, pauseRevision: sessionVersion.pauseRevision, turnRevision: sessionVersion.turnRevision,
        } }),
        trigger,
        ...(trigger === 'manual' && attempt > 0 ? { attempt } : {}),
        ...(trigger === 'manual' && intent !== '' ? { intent } : {}),
      }, abort.signal, (Number(configStore.getSnapshot().config.timeoutMs) || DEFAULT_CONFIG.timeoutMs) + RPC_TIMEOUT_PREDICT_MARGIN_MS)
    } catch (error) {
      if (mySequence !== sequence || disposed) return
      activeRequest = null
      // B07: 传输失败允许自动重试一次；模型/内容失败不重试。
      if (retryCount < 1) {
        const curRetry = assistStore.getSnapshot()
        if (curRetry.status === 'offered' && curRetry.provisional === true && curRetry.turnKey === tkey) {
          setAssist({ upgrading: true })
        } else {
          setAssist({
            ...INITIAL_ASSIST,
            status: 'waiting',
            sessionId: env.sessionId,
            turnId: env.turnId,
            turnKey: tkey,
            completedEventSeq: env.completedEventSeq,
            contextRevision: env.contextRevision,
            offerDraftRev: env.draftRev,
            configRevision: requestedRevision,
          })
        }
        timer = setTimeout(() => {
          timer = undefined
          const currentEnv = latestEnv
          if (disposed || currentEnv === null) return
          if (!sameAnchor(currentEnv, env) || !semanticEmpty(currentEnv) || !eligibility(currentEnv).ok) {
            const curRetry = assistStore.getSnapshot()
            if (curRetry.status === 'offered' && curRetry.provisional === true && curRetry.turnKey === tkey) {
              setAssist({ upgrading: false })
              return
            }
            endWithoutOffer({ ...INITIAL_ASSIST, status: 'failed', reason: 'transport', error: textOf(error), sessionId: env.sessionId })
            return
          }
          void requestPrediction(trigger, currentEnv, 1, attempt, intent)
        }, RETRY_DELAY_MS)
        timer?.unref?.()
        return
      }
      const curErr = assistStore.getSnapshot()
      if (curErr.status === 'offered' && curErr.provisional === true && curErr.turnKey === tkey) {
        setAssist({ upgrading: false })
        return
      }
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'failed', reason: 'transport', error: textOf(error), sessionId: env.sessionId })
      return
    }
    if (disposed || mySequence !== sequence) return
    activeRequest = null
    if (body === null || body === undefined || typeof body !== 'object') {
      const curBad = assistStore.getSnapshot()
      if (curBad.status === 'offered' && curBad.provisional === true && curBad.turnKey === tkey) {
        setAssist({ upgrading: false })
        return
      }
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'failed', reason: 'bad-response', sessionId: env.sessionId })
      return
    }
    const validation = validateResponseForClient(body, { requestId: id, anchor })
    if (!validation.ok) {
      const curInv = assistStore.getSnapshot()
      if (curInv.status === 'offered' && curInv.provisional === true && curInv.turnKey === tkey) {
        setAssist({ upgrading: false })
        return
      }
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'failed', reason: `invalid-response:${validation.error}`, sessionId: env.sessionId })
      return
    }
    // If the Host just returned an authoritative matching sessionVersion, refresh local freshness
    // so a slow 3s-8s model call is never discarded as stale-view just because the client poll aged.
    if (sessionVersion !== undefined && body.sessionVersion !== undefined && sameSessionVersion(body.sessionVersion, sessionVersion)) {
      lastSessionCheckAt = now()
    }
    const current = latestEnv
    const stashOfferRecord = (sid, record) => {
      offersBySession.delete(sid)
      offersBySession.set(sid, { record, at: now() })
      while (offersBySession.size > SESSION_CACHE_LIMIT) offersBySession.delete(offersBySession.keys().next().value)
    }
    const resultEarly = body.result
    // Authoritative Host invalidations MUST purge even a locked local-provisional offer immediately.
    if (
      resultEarly?.kind === 'stale' &&
      ['stale-context', 'turn-accepted', 'turn-dismissed', 'session-paused', 'session-state-changed', 'config-changed', 'turn-not-completed', 'unverified-completion'].includes(resultEarly.reason)
    ) {
      if (resultEarly.reason === 'config-changed') void loadStatus()
      if (['session-state-changed', 'session-paused', 'turn-accepted', 'turn-dismissed'].includes(resultEarly.reason)) {
        void refreshSessionState()
      }
      invalidateAnchorNow(env, 'abstained', `stale:${resultEarly.reason}`)
      return
    }
    if (resultEarly?.kind === 'abstain' && resultEarly.reason === 'stale-context') {
      invalidateAnchorNow(env, 'abstained', 'stale-context')
      return
    }
    // If user started typing/continuing a visible provisional offer while auto LLM returned, preserve it instead of wiping under cursor.
    if (current !== null && !semanticEmpty(current) && sameAnchor(current, env) && !invalidatedAnchors.has(anchorIdentityKey(env)) && configStore.getSnapshot().revision === requestedRevision) {
      const curProv = assistStore.getSnapshot()
      if (curProv.status === 'offered' && curProv.provisional === true && curProv.turnKey === tkey && isProvisionalLocked()) {
        setAssist({ upgrading: false })
        const res = body.result
        if (res?.kind === 'offer' && body.configRevision === requestedRevision && res.expiresAt > now() &&
          (sessionVersion === undefined || (sameSessionVersion(body.sessionVersion, sessionVersion) && currentSessionVersion(body.sessionVersion)))) {
          const stashedRing = offerRing(res)
          stashOfferRecord(env.sessionId, {
            text: res.text,
            candidates: stashedRing.map((e) => e.text),
            sources: stashedRing.map((e) => e.source),
            originalIndices: stashedRing.map((_, idx) => idx),
            candidateIndex: 0,
            suggestionId: res.suggestionId,
            expiresAt: res.expiresAt,
            sessionId: env.sessionId,
            turnId: env.turnId,
            turnKey: tkey,
            completedEventSeq: env.completedEventSeq,
            contextRevision: env.contextRevision,
            configRevision: requestedRevision,
            sessionVersion: body.sessionVersion ?? null,
            fallback: res.fallback === true,
          })
        }
        return
      }
    }
    // The view moved on while the Host was answering, or this anchor was already invalidated by Host: never paint this result.
    if (
      !sameAnchor(current, env) || !semanticEmpty(current) || invalidatedAnchors.has(anchorIdentityKey(env)) ||
      !eligibility(current).ok || configStore.getSnapshot().revision !== requestedRevision
    ) {
      clearManualFallback(true)
      setAssist({ ...INITIAL_ASSIST, status: 'abstained', reason: 'stale-view', sessionId: env.sessionId })
      return
    }
    const result = body.result
    if (result.kind === 'offer') {
      if (sessionVersion !== undefined && (!sameSessionVersion(body.sessionVersion, sessionVersion) ||
        !currentSessionVersion(body.sessionVersion))) {
        clearManualFallback(true)
        clearWork('idle')
        void refreshSessionState()
        return
      }
      if (body.configRevision !== requestedRevision || result.expiresAt <= now()) {
        clearManualFallback(true)
        clearOffer('idle')
        if (body.configRevision !== requestedRevision) void loadStatus()
        return
      }
      // "Another one" walked the whole ring before asking, so the user's own
      // phrases were already in it. If the model had nothing new and the Host
      // answered with those phrases alone, bring the previous suggestion back instead.
      if (result.fallback === true && manualFallback !== null) {
        const previous = new Set(manualFallback.record.candidates)
        if (offerRing(result).every((entry) => previous.has(entry.text))) {
          reportOutcome(result.suggestionId, env.sessionId, 'closed')
          endWithoutOffer({ ...INITIAL_ASSIST, status: 'abstained', reason: typeof result.modelReason === 'string' && result.modelReason !== '' ? result.modelReason : 'model-abstained', sessionId: env.sessionId }, 'abstain', result.modelReason || 'model-abstained')
          return
        }
      }
      // The new suggestion replaces the one "another one" was pressed on: only now is that one closed.
      const replaced = manualFallback
      manualFallback = null
      if (replaced !== null && replaced.record.suggestionId !== result.suggestionId) {
        reportOutcome(replaced.record.suggestionId, replaced.record.sessionId, 'closed')
      }
      const curState = assistStore.getSnapshot()
      if (curState.status === 'offered' && curState.provisional === true && curState.turnKey === tkey && isProvisionalLocked()) {
        // Keep the locked provisional choice visible; stash the real model offer for switch-back/resume.
        setAssist({ upgrading: false })
        const stashedRing = offerRing(result)
        stashOfferRecord(env.sessionId, {
          text: result.text,
          candidates: stashedRing.map((e) => e.text),
          sources: stashedRing.map((e) => e.source),
          originalIndices: stashedRing.map((_, idx) => idx),
          candidateIndex: 0,
          suggestionId: result.suggestionId,
          expiresAt: result.expiresAt,
          sessionId: env.sessionId,
          turnId: env.turnId,
          turnKey: tkey,
          completedEventSeq: env.completedEventSeq,
          contextRevision: env.contextRevision,
          configRevision: requestedRevision,
          sessionVersion: body.sessionVersion ?? null,
          fallback: result.fallback === true,
        })
        return
      }
      showOffer(current, { ...result, sessionVersion: body.sessionVersion })
      return
    }
    if (result.kind === 'stale') {
      if (result.reason === 'config-changed') void loadStatus()
      if (['session-state-changed', 'session-paused', 'turn-accepted', 'turn-dismissed'].includes(result.reason)) {
        void refreshSessionState()
      }
      // V3.2 #1 (N19/R09/R28): stale-context (and terminal/config invalidations) MUST purge old offer,
      // cache, suspended offer, and manualFallback IMMEDIATELY — before any new view arrives!
      if (['stale-context', 'turn-accepted', 'session-paused', 'session-state-changed', 'config-changed', 'turn-not-completed', 'unverified-completion'].includes(result.reason)) {
        invalidateAnchorNow(env, 'abstained', `stale:${result.reason}`)
        return
      }
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'abstained', reason: `stale:${result.reason}`, sessionId: env.sessionId }, 'stale', result.reason)
      return
    }
    if (result.kind === 'abstain') {
      // V3.2 #1: abstain / stale-context is equally an authoritative invalidation!
      if (result.reason === 'stale-context') {
        invalidateAnchorNow(env, 'abstained', 'stale-context')
        return
      }
      const curAbs = assistStore.getSnapshot()
      if (curAbs.status === 'offered' && curAbs.provisional === true && curAbs.turnKey === tkey && isProvisionalLocked()) {
        setAssist({ upgrading: false })
        return
      }
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'abstained', reason: result.reason, sessionId: env.sessionId }, 'abstain', result.reason)
      return
    }
    // B07: Host 并发忙时按 retryAfterMs 自动重试一次；模型失败不重试。
    if (result.kind === 'unavailable' && retryCount < 1 && (result.reason === 'busy' || typeof result.retryAfterMs === 'number')) {
      const curBusy = assistStore.getSnapshot()
      if (curBusy.status === 'offered' && curBusy.provisional === true && curBusy.turnKey === tkey) {
        setAssist({ upgrading: true })
      } else {
        setAssist({
          ...INITIAL_ASSIST,
          status: 'waiting',
          sessionId: env.sessionId,
          turnId: env.turnId,
          turnKey: tkey,
          completedEventSeq: env.completedEventSeq,
          contextRevision: env.contextRevision,
          offerDraftRev: env.draftRev,
          configRevision: requestedRevision,
        })
      }
      const delay = Math.max(RETRY_DELAY_MS, Number(result.retryAfterMs) || 0)
      timer = setTimeout(() => {
        timer = undefined
        const currentEnv = latestEnv
        if (disposed || currentEnv === null) return
        if (!sameAnchor(currentEnv, env) || !semanticEmpty(currentEnv) || !eligibility(currentEnv).ok) {
          const curBusy = assistStore.getSnapshot()
          if (curBusy.status === 'offered' && curBusy.provisional === true && curBusy.turnKey === tkey) {
            setAssist({ upgrading: false })
            return
          }
          endWithoutOffer({ ...INITIAL_ASSIST, status: 'unavailable', reason: result.reason, hintMs: result.retryAfterMs, sessionId: env.sessionId })
          return
        }
        void requestPrediction(trigger, currentEnv, 1, attempt, intent)
      }, delay)
      timer?.unref?.()
      return
    }
    const curUnav = assistStore.getSnapshot()
    if (curUnav.status === 'offered' && curUnav.provisional === true && curUnav.turnKey === tkey && ['timeout', 'transport', 'busy'].includes(result.reason)) {
      setAssist({ upgrading: false })
      return
    }
    endWithoutOffer({
      ...INITIAL_ASSIST,
      status: 'unavailable',
      reason: result.reason,
      hintMs: result.retryAfterMs,
      sessionId: env.sessionId,
    })
  }

  /**
   * A request ended without a suggestion. If it was "another one", the
   * suggestion that was on screen comes back: asking for a different one and
   * getting none should not cost the one the user already had.
   */
  function endWithoutOffer(patch, resultKind = '', resultReason = '') {
    setAssist(patch)
    const fallback = manualFallback
    manualFallback = null
    if (fallback === null) return
    const current = latestEnv
    // N19 / R28: When context-unavailable, never recover high-impact or approval-like fallback offers!
    const blockedByMissingEvidence =
      (resultReason === 'context-unavailable' || resultReason === 'context-read-failed') &&
      isClientHighImpactText(fallback.record.text)
    if (
      blockedByMissingEvidence ||
      current === null || invalidatedAnchors.has(anchorIdentityKey(current)) ||
      turnKeyOf(current) !== fallback.record.turnKey || fallback.record.expiresAt <= now() ||
      fallback.record.completedEventSeq !== current.completedEventSeq || fallback.record.contextRevision !== current.contextRevision ||
      acceptedTurns.has(fallback.record.turnKey) || !eligibility(current).ok || !currentSessionVersion(fallback.record.sessionVersion)
    ) {
      reportOutcome(fallback.record.suggestionId, fallback.record.sessionId, 'closed')
      return
    }
    // Clear any stray 'none' notice triggered by setAssist(patch) before restoring the previous suggestion.
    clearNotice()
    showOffer(current, { ...fallback.record, offerDraftRev: current.draftRev })
  }

  /** Zero-cost Host cache peek on session switch-back: hydrates background/peer offers (or joins an in-flight background call) with zero extra LLM call. */
  async function peekHostCache(env) {
    if (disposed || env === null || !env.sessionId || !env.turnId || !(env.completedEventSeq > 0)) return
    const key = anchorIdentityKey(env)
    if (key === '' || invalidatedAnchors.has(key)) return
    const bgAt = backgroundRequestedAnchors.get(key)
    const awaitingBackground = bgAt !== undefined && now() - bgAt <= 120000
    if (bgAt !== undefined && !awaitingBackground) backgroundRequestedAnchors.delete(key)
    const prevPeek = cachePeekedAnchors.get(key)
    if (!awaitingBackground && prevPeek !== undefined) {
      if (prevPeek.status === 'hit') return
      if (prevPeek.status === 'miss' && now() - prevPeek.at < 2500) return
    }
    if (peekAbort !== null) return
    const check = eligibility(env)
    if (!check.ok) return
    // Wave 22C/23A: when switching back while a background LLM call is still in flight, paint verified 0ms provisional placeholder with provisional+upgrading flags intact.
    const tkey0 = turnKeyOf(env)
    let paintedPeekProv = false
    const clearPeekUpgrading = () => {
      if (!paintedPeekProv) return
      const a0 = assistStore.getSnapshot()
      if (a0.status === 'offered' && a0.provisional === true && a0.upgrading === true && a0.suggestionId === `local-provisional:${tkey0}`) {
        setAssist({ upgrading: false })
      }
    }
    if (awaitingBackground && semanticEmpty(env)) {
      const curA = assistStore.getSnapshot()
      const prov = provisionalByAnchor.get(key)
      const reqRev0 = configStore.getSnapshot().revision
      const curSessSnap = coordinating() ? sessionStore.getSnapshot() : undefined
      const provSvOk = !coordinating() || (prov?.sessionVersion && sameSessionVersion(prov.sessionVersion, curSessSnap))
      if (
        (curA.status === 'idle' || curA.status === 'closed') &&
        prov && prov.expiresAt > now() && prov.configRevision === reqRev0 && provSvOk &&
        !suppressedTurns.has(tkey0) && !dismissedTurns.has(tkey0) && !acceptedTurns.has(tkey0) &&
        Array.isArray(prov.local) && prov.local.length > 0
      ) {
        const provEntries = prov.local.filter((e) => typeof e?.text === 'string' && e.text !== '')
        if (provEntries.length > 0) {
          const provTexts = provEntries.map((e) => e.text)
          paintedPeekProv = true
          setAssist({
            ...INITIAL_ASSIST,
            status: 'offered',
            provisional: true,
            upgrading: true,
            text: provTexts[0],
            candidates: provTexts,
            sources: provEntries.map((e) => e.source ?? SOURCE_CONTEXT),
            originalIndices: provEntries.map((_, idx) => idx),
            candidateIndex: 0,
            suggestionId: `local-provisional:${tkey0}`,
            expiresAt: prov.expiresAt,
            sessionId: env.sessionId,
            turnId: env.turnId,
            turnKey: tkey0,
            completedEventSeq: env.completedEventSeq,
            contextRevision: env.contextRevision,
            offerDraftRev: env.draftRev,
            configRevision: reqRev0,
            sessionVersion: prov.sessionVersion ?? curSessSnap ?? null,
          })
        }
      }
    }
    const sessionVersion = coordinating() ? sessionStore.getSnapshot() : undefined
    const requestedRevision = configStore.getSnapshot().revision
    const peekTimeoutMs = awaitingBackground
      ? Math.min(15000, Math.max(2500, Number(configStore.getSnapshot().config.timeoutMs) || 8000))
      : 1500
    const abort = new AbortController()
    peekAbort = abort
    try {
      const id = makeRequestId()
      const anchor = anchorFor(env)
      const body = await rpc(OPERATION_PREDICT, {
        schemaVersion: SCHEMA_VERSION,
        operation: OPERATION_PREDICT,
        requestId: id,
        viewId,
        anchor,
        expectedConfigRevision: requestedRevision,
        ...(sessionVersion === undefined ? {} : { sessionVersion: {
          hostId: sessionVersion.hostId, pauseRevision: sessionVersion.pauseRevision, turnRevision: sessionVersion.turnRevision,
        } }),
        trigger: 'auto',
        cacheOnly: true,
      }, abort.signal, peekTimeoutMs)
      if (peekAbort === abort) peekAbort = null
      if (disposed) return
      if (abort.signal.aborted) { clearPeekUpgrading(); return }
      const peekResult = body?.result
      if (
        peekResult?.kind === 'stale' &&
        ['stale-context', 'turn-accepted', 'turn-dismissed', 'session-paused', 'session-state-changed', 'config-changed', 'turn-not-completed', 'unverified-completion'].includes(peekResult.reason)
      ) {
        if (peekResult.reason === 'config-changed') void loadStatus()
        if (['session-state-changed', 'session-paused', 'turn-accepted', 'turn-dismissed'].includes(peekResult.reason)) void refreshSessionState()
        invalidateAnchorNow(env, 'abstained', `stale:${peekResult.reason}`)
        return
      }
      if (peekResult?.kind === 'abstain' && peekResult.reason === 'stale-context') {
        invalidateAnchorNow(env, 'abstained', 'stale-context')
        return
      }
      if (peekResult?.kind !== 'offer') {
        clearPeekUpgrading()
        cachePeekedAnchors.delete(key)
        cachePeekedAnchors.set(key, { status: 'miss', at: now() })
        while (cachePeekedAnchors.size > CLIENT_SET_LIMIT) cachePeekedAnchors.delete(cachePeekedAnchors.keys().next().value)
        return
      }
      const validation = validateResponseForClient(body, { requestId: id, anchor })
      if (!validation.ok) { clearPeekUpgrading(); return }
      if (sessionVersion !== undefined && body.sessionVersion !== undefined && sameSessionVersion(body.sessionVersion, sessionVersion)) {
        lastSessionCheckAt = now()
      }
      const current = latestEnv
      const assist = assistStore.getSnapshot()
      const tkey = current !== null ? turnKeyOf(current) : ''
      if (body.configRevision !== requestedRevision) {
        clearPeekUpgrading()
        void loadStatus()
        return
      }
      if (
        current !== null && sameAnchor(current, env) && !invalidatedAnchors.has(key) &&
        configStore.getSnapshot().revision === requestedRevision &&
        assist.status === 'offered' && assist.provisional === true && assist.turnKey === tkey && isProvisionalLocked() &&
        peekResult.expiresAt > now() &&
        (sessionVersion === undefined || (sameSessionVersion(body.sessionVersion, sessionVersion) && currentSessionVersion(body.sessionVersion)))
      ) {
        clearPeekUpgrading()
        backgroundRequestedAnchors.delete(key)
        cachePeekedAnchors.delete(key)
        cachePeekedAnchors.set(key, { status: 'hit', at: now() })
        while (cachePeekedAnchors.size > CLIENT_SET_LIMIT) cachePeekedAnchors.delete(cachePeekedAnchors.keys().next().value)
        const stashedRing = offerRing(peekResult)
        offersBySession.delete(current.sessionId)
        offersBySession.set(current.sessionId, {
          record: {
            text: peekResult.text,
            candidates: stashedRing.map((e) => e.text),
            sources: stashedRing.map((e) => e.source),
            originalIndices: stashedRing.map((_, idx) => idx),
            candidateIndex: 0,
            suggestionId: peekResult.suggestionId,
            expiresAt: peekResult.expiresAt,
            sessionId: current.sessionId,
            turnId: current.turnId,
            turnKey: tkey,
            completedEventSeq: current.completedEventSeq,
            contextRevision: current.contextRevision,
            configRevision: requestedRevision,
            sessionVersion: body.sessionVersion ?? null,
            fallback: peekResult.fallback === true,
          },
          at: now(),
        })
        while (offersBySession.size > SESSION_CACHE_LIMIT) offersBySession.delete(offersBySession.keys().next().value)
        return
      }
      const recoverableStatus = assist.status === 'idle' || assist.status === 'closed' ||
        (assist.status === 'offered' && assist.provisional === true && assist.upgrading === true && assist.turnKey === tkey) ||
        (assist.status === 'abstained' && (assist.reason === 'stale-view' || assist.reason === 'window-inactive' || assist.reason === 'menu-open'))
      if (
        current === null || !sameAnchor(current, env) || !semanticEmpty(current) ||
        !recoverableStatus ||
        suppressedTurns.has(tkey) || dismissedTurns.has(tkey) || acceptedTurns.has(tkey) || invalidatedAnchors.has(key) ||
        configStore.getSnapshot().revision !== requestedRevision ||
        !eligibility(current).ok || peekResult.expiresAt <= now()
      ) { clearPeekUpgrading(); return }
      if (sessionVersion !== undefined && (!sameSessionVersion(body.sessionVersion, sessionVersion) || !currentSessionVersion(body.sessionVersion))) { clearPeekUpgrading(); return }
      backgroundRequestedAnchors.delete(key)
      cachePeekedAnchors.delete(key)
      cachePeekedAnchors.set(key, { status: 'hit', at: now() })
      while (cachePeekedAnchors.size > CLIENT_SET_LIMIT) cachePeekedAnchors.delete(cachePeekedAnchors.keys().next().value)
      showOffer(current, { ...peekResult, sessionVersion: body.sessionVersion })
    } catch {
      if (peekAbort === abort) peekAbort = null
      clearPeekUpgrading()
      /* optional cache peek; do NOT poison cachePeekedAnchors on abort/timeout/network glitch */
    }
  }

  /**
   * Reconcile the controller with the current view snapshot.
   * Called by the overlay after every render; cheap and idempotent.
   */
  function sync(env) {
    if (disposed) return
    const previous = latestEnv
    latestEnv = env
    if (
      previous === null ||
      previous.sessionId !== env.sessionId ||
      previous.turnId !== env.turnId ||
      previous.running !== env.running ||
      previous.draft !== env.draft
    ) {
      lastActivityAt = now()
    }
    if (env?.sessionId) lastSessionId = env.sessionId
    updateSessionControl(env)
    if (assistStore.getSnapshot().status === 'offered') {
      const blocker = displayBlocker(env)
      if (blocker !== '') noteDisplay(blocker)
    } else if (previous?.sessionId !== env.sessionId || previous?.turnId !== env.turnId) {
      noteDisplay('')
    }
    const configState = configStore.getSnapshot()
    if (!configState.ready) return
    trackSession(env, previous)
    // O07: another ghost-text plugin owns the composer; stay out of its way.
    if (conflictSource !== '') {
      clearTimer()
      abortInflight()
      if (assistStore.getSnapshot().status !== 'conflict') {
        setAssist({ ...INITIAL_ASSIST, status: 'conflict', reason: `conflict:${conflictSource}` })
      }
      return
    }
    if (configState.config.enabled !== true) {
      if (assistStore.getSnapshot().status !== 'disabled') {
        clearManualFallback(true)
        clearWork('closed', 'closed')
        completionArm = null
        setAssist({ ...INITIAL_ASSIST, status: 'disabled' })
      }
      return
    }
    if (!canRunBuild(configState)) {
      completionArm = null
      clearManualFallback(true)
      clearWork('unavailable', 'closed')
      if (assistStore.getSnapshot().reason !== 'build-mismatch') {
        setAssist({ ...INITIAL_ASSIST, status: 'unavailable', reason: 'build-mismatch' })
      }
      return
    }
    if (!configState.capabilities || configState.capabilities.connectionFetch !== true) {
      if (assistStore.getSnapshot().status !== 'unsupported') {
        clearManualFallback(true)
        clearWork('closed', 'closed')
        completionArm = null
        setAssist({ ...INITIAL_ASSIST, status: 'unsupported', reason: 'host-route-unavailable' })
      }
      return
    }
    if (!env.sessionId) {
      clearManualFallback(true)
      clearWork('closed', 'closed')
      completionArm = null
      return
    }
    if (env.sessionId !== boundSessionId) {
      const previousState = assistStore.getSnapshot()
      let remembered = false
      if (previous !== null && previous.sessionId !== env.sessionId) {
        remembered = saveDepartingView(previous, previousState)
      }
      boundSessionId = env.sessionId
      lastSessionId = env.sessionId
      dismissedLocalPinTurn = ''
    provisionalInteractionLocked = false
      clearManualFallback(true)
      // 记下来等着恢复的建议还没有结束，不上报“已关闭”。
      clearWork('closed', remembered ? undefined : 'closed')
      completionArm = null
    }
    const coordinated = sessionStore.getSnapshot()
    if (coordinating() && coordinated.sessionId === env.sessionId && (coordinated.paused || coordinated.pending)) {
      completionArm = null
      clearManualFallback(true)
      clearWork(coordinated.paused ? 'paused' : 'idle')
      return
    }
    if (env.running === true) {
      dismissedLocalPinTurn = ''
    provisionalInteractionLocked = false
      if (completionArm === null || completionArm.idleAt !== null) {
        completionArm = { turnIdAtArm: env.turnId, idleAt: null, configRevision: configState.revision }
      }
      runningSessions.delete(env.sessionId)
      runningSessions.set(env.sessionId, { turnIdAtArm: env.turnId, at: now(), configRevision: configState.revision, seenIdleAt: 0 })
      while (runningSessions.size > SESSION_CACHE_LIMIT) runningSessions.delete(runningSessions.keys().next().value)
      clearManualFallback(true)
      clearWork('idle', 'overwritten')
      return
    }
    // Helper: 0ms local pinned + verified session habit type-ahead (idempotent, zero-RPC, zero-send, works even on Turn 0).
    const tryLocalTypeAhead = (tkey, active, activeIsRealOffer, allowBlankTurn) => {
      if (dismissedLocalPinTurn === tkey) return false
      const draftStr = typeof env.draft === 'string' ? env.draft : ''
      const pinnedMinMet = draftStr.length >= 2 || (draftStr.length === 1 && /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(draftStr))
      if (
        !pinnedMinMet ||
        draftStr.includes('\n') ||
        env.canEdit !== true ||
        env.phase !== 'plain' ||
        (env.occurrencesCount ?? 0) > 0 ||
        (env.attachmentCount ?? 0) > 0 ||
        (env.queuedCount ?? 0) > 0 ||
        env.claimed === true ||
        !eligibility(env, { allowMatchedPrefix: true, allowBlankTurn }).ok
      ) {
        return false
      }
      const seenKeys = new Set()
      const matchedEntries = []
      const addPool = (list, source) => {
        if (!Array.isArray(list)) return
        for (let i = 0; i < list.length; i += 1) {
          const p = list[i]
          if (typeof p !== 'string' || /\{(?:cmd|file|error)\}/u.test(p) || !nmpPrefixMatches(p, draftStr)) continue
          const k = normalizePhraseKey(p)
          if (k === '' || seenKeys.has(k)) continue
          seenKeys.add(k)
          matchedEntries.push({
            text: p,
            source,
            recency: readLocalRecency(p),
            poolRank: source === SOURCE_PINNED ? 0 : source === SOURCE_CONTEXT ? 1 : 2,
            origIdx: matchedEntries.length,
          })
        }
      }
      addPool(configState.config.pinnedPhrases, SOURCE_PINNED)
      if (!allowBlankTurn && !suppressedTurns.has(tkey) && !dismissedTurns.has(tkey) && !acceptedTurns.has(tkey)) {
        const pKey = anchorIdentityKey(env)
        const prov = provisionalByAnchor.get(pKey)
        const curSess = coordinating() ? sessionStore.getSnapshot() : undefined
        const provSvOk = !coordinating() || (prov?.sessionVersion && sameSessionVersion(prov.sessionVersion, curSess))
        if (
          prov && prov.expiresAt > now() && prov.configRevision === configState.revision && provSvOk &&
          !invalidatedAnchors.has(pKey) && Array.isArray(prov.local) && prov.local.length > 0
        ) {
          addPool(prov.local.map((e) => e?.text), SOURCE_CONTEXT)
        }
      }
      if (configState.config.habitSuggestions === true) {
        addPool(sessionHabitsBySession.get(env.sessionId), SOURCE_HABIT)
      }
      if (matchedEntries.length === 0) return false
      const nonDemoted = matchedEntries.filter((e) => !isLocalDemoted(e.text))
      const poolToRank = nonDemoted.length > 0 ? nonDemoted : matchedEntries
      if (poolToRank.length > 1 && poolToRank.some((e) => e.recency > 0)) {
        poolToRank.sort((a, b) => (b.recency - a.recency) || (a.poolRank - b.poolRank) || (a.origIdx - b.origIdx))
      }
      const matchedTexts = poolToRank.map((e) => e.text)
      const matchedSources = poolToRank.map((e) => e.source)
      // Preserve any real model offer in suspendedOffers before temporarily showing a local match.
      if (activeIsRealOffer && !suspendedOffers.has(tkey)) {
        suspendedOffers.set(tkey, { record: offerRecord(active), at: now() })
        while (suspendedOffers.size > SESSION_CACHE_LIMIT) suspendedOffers.delete(suspendedOffers.keys().next().value)
      }
      const pinId = `local-pin:${tkey}`
      const isSamePin = active.status === 'offered' && active.suggestionId === pinId
      if (!isSamePin) {
        clearTimer()
        abortInflight()
        clearManualFallback(true)
        if (completionArm !== null) completionArm = null
      }
      const prevIdx = isSamePin ? matchedTexts.indexOf(active.text) : -1
      const curIdx = prevIdx >= 0 ? prevIdx : 0
      const sameCandidates =
        isSamePin &&
        active.candidates.length === matchedTexts.length &&
        active.candidates.every((text, i) => text === matchedTexts[i] && active.sources[i] === matchedSources[i])
      if (
        sameCandidates &&
        active.text === matchedTexts[curIdx] &&
        active.candidateIndex === curIdx &&
        active.matchedPrefix === draftStr &&
        active.offerDraftRev === env.draftRev &&
        active.contextRevision === env.contextRevision &&
        active.configRevision === configState.revision &&
        active.expiresAt > now()
      ) {
        return true
      }
      if (sameCandidates && active.expiresAt > now() && active.configRevision === configState.revision) {
        setAssist({
          text: matchedTexts[curIdx],
          candidateIndex: curIdx,
          matchedPrefix: draftStr,
          offerDraftRev: env.draftRev,
          contextRevision: env.contextRevision,
        })
        return true
      }
      setAssist({
        ...INITIAL_ASSIST,
        status: 'offered',
        text: matchedTexts[curIdx],
        candidates: matchedTexts,
        sources: matchedSources,
        candidateIndex: curIdx,
        matchedPrefix: draftStr,
        suggestionId: pinId,
        expiresAt: now() + OFFER_TTL_MS,
        sessionId: env.sessionId,
        turnId: env.turnId,
        turnKey: tkey,
        completedEventSeq: env.completedEventSeq,
        contextRevision: env.contextRevision,
        configRevision: configState.revision,
        offerDraftRev: env.draftRev,
        sessionVersion: coordinating() ? sessionStore.getSnapshot() : null,
      })
      return true
    }
    // If we previously observed this session running before switching away and it completed while away,
    // arm completion once the hydrated new turnId arrives (never drop it on Frame 1 empty/stale hydration).
    const wasRunning = runningSessions.get(env.sessionId)
    if (wasRunning !== undefined) {
      const expired = now() - wasRunning.at > 120000 || wasRunning.configRevision !== configState.revision
      if (expired) {
        runningSessions.delete(env.sessionId)
      } else if (env.turnId !== '' && env.turnId !== wasRunning.turnIdAtArm) {
        runningSessions.delete(env.sessionId)
        if (completionArm === null) {
          completionArm = { turnIdAtArm: wasRunning.turnIdAtArm, idleAt: now(), configRevision: configState.revision }
        }
      } else {
        if (!wasRunning.seenIdleAt) wasRunning.seenIdleAt = now()
        else if (now() - wasRunning.seenIdleAt > 4000) runningSessions.delete(env.sessionId)
      }
    }
    if (completionArm !== null) {
      completionArm.idleAt ??= now()
      if (now() - completionArm.idleAt > 5000 || completionArm.configRevision !== configState.revision) completionArm = null
    }
    if (!env.turnId) {
      const currentState = assistStore.getSnapshot()
      if (semanticEmpty(env)) {
        dismissedLocalPinTurn = ''
    provisionalInteractionLocked = false
        // Keep an explicit Turn-0 manual starter-prompt ring alive while draft stays empty & revision/session valid.
        if (
          currentState.status === 'offered' &&
          currentState.manualLocalPin === true &&
          currentState.suggestionId.startsWith('local-pin:') &&
          currentState.sessionId === env.sessionId &&
          currentState.configRevision === configState.revision &&
          currentState.expiresAt > now()
        ) {
          if (currentState.offerDraftRev !== env.draftRev || currentState.contextRevision !== env.contextRevision || currentState.matchedPrefix !== '') {
            setAssist({ offerDraftRev: env.draftRev, contextRevision: env.contextRevision, matchedPrefix: '' })
          }
          return
        }
      } else if (!env.composing && tryLocalTypeAhead(turnKeyOf(env), currentState, false, true)) {
        return
      }
      let remembered = false
      if (
        currentState.status === 'offered' &&
        previous !== null &&
        previous.sessionId === env.sessionId &&
        previous.turnId !== '' &&
        !env.sessionBlank &&
        !env.sessionRemoved
      ) {
        remembered = rememberOffer(currentState, previous)
      }
      clearWork('closed', remembered ? undefined : 'closed')
      return
    }
    const tkey = turnKeyOf(env)
    // Instant Ctrl+Z Post-Adopt Ghost Resurrection (works with real Host session coordination where
    // terminal === 'accepted'!): keep an active local-undo offer alive or resurrect on empty draft after undo
    // in strict zero-RPC, zero-send local mode while preserving acceptedTurns & Host session invariants.
    {
      const activeUndo = assistStore.getSnapshot()
      if (activeUndo.status === 'offered' && activeUndo.suggestionId.startsWith('local-undo:')) {
        const undoAlive =
          !env.running &&
          !env.composing &&
          semanticEmpty(env) &&
          activeUndo.turnKey === tkey &&
          activeUndo.completedEventSeq === env.completedEventSeq &&
          (activeUndo.completedEventSeq > 0 || activeUndo.contextRevision === env.contextRevision) &&
          activeUndo.configRevision === configState.revision &&
          activeUndo.expiresAt > now() &&
          sameUndoHostPause(activeUndo.sessionVersion, coordinated)
        if (undoAlive) {
          if (activeUndo.offerDraftRev !== env.draftRev || activeUndo.contextRevision !== env.contextRevision || activeUndo.matchedPrefix !== '') {
            setAssist({ offerDraftRev: env.draftRev, contextRevision: env.contextRevision, matchedPrefix: '' })
          }
          return
        }
        clearTimer()
        clearOffer('idle')
      }
      if (
        semanticEmpty(env) &&
        !env.composing &&
        lastAcceptedOffer !== null &&
        lastAcceptedOffer.turnKey === tkey &&
        previous !== null &&
        !semanticEmpty(previous) &&
        typeof lastAcceptedOffer.acceptedText === 'string' &&
        lastAcceptedOffer.acceptedText.startsWith(previous.draft) &&
        now() - lastAcceptedOffer.at <= 10000 &&
        lastAcceptedOffer.record.expiresAt > now() &&
        lastAcceptedOffer.record.configRevision === configState.revision &&
        !env.running &&
        sameUndoHostPause({ hostId: lastAcceptedOffer.hostId, pauseRevision: lastAcceptedOffer.pauseRevision }, coordinated)
      ) {
        const rec = lastAcceptedOffer.record
        lastAcceptedOffer = null
        suppressedTurns.delete(tkey)
        const nextIdx = Array.isArray(rec.candidates) && rec.candidates.length > 1
          ? ((rec.candidateIndex ?? 0) + 1) % rec.candidates.length
          : (rec.candidateIndex ?? 0)
        const nextText = Array.isArray(rec.candidates) && rec.candidates.length > 0 ? rec.candidates[nextIdx] : rec.text
        const baseId = String(rec.suggestionId || 'undo').replace(/^local-undo:/u, '')
        showOffer(env, {
          ...rec,
          suggestionId: `local-undo:${baseId}`,
          text: nextText,
          candidateIndex: nextIdx,
          restoredAfterUndo: true,
          contextRevision: env.contextRevision,
          offerDraftRev: env.draftRev,
          sessionVersion: coordinating() ? sessionStore.getSnapshot() : rec.sessionVersion,
        })
        return
      }
      if (lastAcceptedOffer !== null && (lastAcceptedOffer.turnKey !== tkey || now() - lastAcceptedOffer.at > 10000 || env.running)) {
        lastAcceptedOffer = null
      }
    }
    if (coordinating() && coordinated.available && coordinated.terminal === 'accepted') {
      addBounded(acceptedTurns, tkey)
      clearWork('accepted')
      return
    }
    const arm = completionArm
    const armedCompletion = arm !== null && env.turnId !== arm.turnIdAtArm
    const stateBefore = assistStore.getSnapshot()
    const terminalSameTurn =
      (stateBefore.status === 'accepted' || stateBefore.status === 'dismissed' || stateBefore.status === 'failed') &&
      stateBefore.turnKey === tkey
    // Helper: check if plain single-line non-empty draft is an exact strict prefix of a candidate
    // in the current/suspended offer (enables multi-step Ctrl+ArrowRight & type-ahead suffix ghosting).
    const matchPrefixContinuation = (candidateRec) => {
      if (candidateRec === null || candidateRec === undefined || !candidateRec.suggestionId) return null
      if (typeof env.draft !== 'string' || env.draft.length === 0) return null
      if (env.draft.includes('\n') && candidateRec.matchedPrefix !== env.draft) return null
      if (env.composing || env.canEdit !== true || env.phase !== 'plain') return null
      if ((env.occurrencesCount ?? 0) > 0 || (env.attachmentCount ?? 0) > 0 || (env.queuedCount ?? 0) > 0 || env.claimed === true) return null
      if (candidateRec.turnKey !== tkey || candidateRec.completedEventSeq !== env.completedEventSeq) return null
      if (candidateRec.completedEventSeq === 0 && candidateRec.contextRevision !== env.contextRevision) return null
      if (candidateRec.configRevision !== undefined && candidateRec.configRevision !== configState.revision) return null
      if (candidateRec.expiresAt <= now()) return null
      if (coordinated.available && !currentSessionVersion(candidateRec.sessionVersion)) return null
      const cands = Array.isArray(candidateRec.candidates) && candidateRec.candidates.length > 0
        ? candidateRec.candidates
        : (typeof candidateRec.text === 'string' && candidateRec.text !== '' ? [candidateRec.text] : [])
      const curIdx = Number.isInteger(candidateRec.candidateIndex) && candidateRec.candidateIndex >= 0 && candidateRec.candidateIndex < cands.length
        ? candidateRec.candidateIndex
        : 0
      const curText = cands[curIdx] ?? ''
      if (nmpPrefixMatches(curText, env.draft)) {
        return { index: curIdx, text: curText }
      }
      for (let i = 0; i < cands.length; i += 1) {
        if (i === curIdx) continue
        if (nmpPrefixMatches(cands[i], env.draft)) {
          return { index: i, text: cands[i] }
        }
      }
      return null
    }

    // User edit or IME composition starts: keep offer alive in prefix-continuation mode when the
    // plain draft strictly matches a prefix of a candidate; otherwise suspend cleanly.
    if (!semanticEmpty(env) || env.composing) {
      const active = assistStore.getSnapshot()
      if (active.status !== 'offered' && coordinating() && !coordinated.available && sessionRead !== null) return
      if (!env.composing && !terminalSameTurn && !acceptedTurns.has(tkey) && !dismissedTurns.has(tkey)) {
        const activeIsRealOffer = active.status === 'offered' && active.suggestionId !== '' && !isLocalOnlyOffer(active)
        const activeIsProvisional = active.status === 'offered' && typeof active.suggestionId === 'string' && active.suggestionId.startsWith('local-provisional:')
        const sourceRec = (activeIsRealOffer || activeIsProvisional)
          ? active
          : suspendedOffers.get(tkey)?.record ?? null
        const matched = matchPrefixContinuation(sourceRec)
        if (matched !== null) {
          // Preserve backup in suspendedOffers only for real offers (never pollute with local-provisional).
          if (!activeIsProvisional && !suspendedOffers.has(tkey)) {
            suspendedOffers.set(tkey, { record: offerRecord(sourceRec), at: now() })
            while (suspendedOffers.size > SESSION_CACHE_LIMIT) suspendedOffers.delete(suspendedOffers.keys().next().value)
          }
          if (!activeIsProvisional) offersBySession.delete(env.sessionId)
          suppressedTurns.delete(tkey)
          if (active.status === 'offered' && active.suggestionId === sourceRec.suggestionId) {
            if (
              active.text !== matched.text ||
              active.candidateIndex !== matched.index ||
              active.matchedPrefix !== env.draft ||
              active.offerDraftRev !== env.draftRev ||
              active.contextRevision !== env.contextRevision
            ) {
              setAssist({
                text: matched.text,
                candidateIndex: matched.index,
                matchedPrefix: env.draft,
                offerDraftRev: env.draftRev,
                contextRevision: env.contextRevision,
              })
            }
          } else {
            showOffer(env, {
              ...sourceRec,
              text: matched.text,
              candidateIndex: matched.index,
              matchedPrefix: env.draft,
              contextRevision: env.contextRevision,
              offerDraftRev: env.draftRev,
            })
          }
          return
        }
        // 100x UX: 0ms local pinned + session-habit type-ahead autocomplete (strictly draft-only, 0 RPC, 0 tokens).
        if (tryLocalTypeAhead(tkey, active, activeIsRealOffer, false)) {
          return
        }
      }
      if (!terminalSameTurn) noteSelfInput(tkey)
      // B06：用户开始输入时保留这条建议，草稿清空后可以恢复（不重新请求）。
      let suspendedNow = false
      if (active.status === 'offered' && active.suggestionId !== '' && !isLocalOnlyOffer(active)) {
        suspendedOffers.delete(tkey)
        suspendedOffers.set(tkey, { record: offerRecord(active), at: now() })
        while (suspendedOffers.size > SESSION_CACHE_LIMIT) suspendedOffers.delete(suspendedOffers.keys().next().value)
        suspendedNow = true
      }
      addBounded(suppressedTurns, tkey)
      if (armedCompletion) completionArm = null
      clearManualFallback(true)
      if (!terminalSameTurn) clearWork('suppressed', suspendedNow ? undefined : 'overwritten')
      return
    }
    // Draft is now semantically empty: reset local-pin dismissal and clear any active local-pin
    // BEFORE suspendedOffers restoration so local-pin NEVER promotes to an empty-composer offer!
    dismissedLocalPinTurn = ''
    provisionalInteractionLocked = false
    if (assistStore.getSnapshot().suggestionId.startsWith('local-pin:')) {
      clearTimer()
      clearOffer('idle')
    }
    if (coordinating() && !coordinated.available && sessionRead !== null) return
    // B06：草稿已清空 → 恢复用户开始输入前的那条建议。
    {
      const suspended = suspendedOffers.get(tkey)
      if (suspended !== undefined) {
        const active = assistStore.getSnapshot()
        const suspendedAnchorMatch =
          suspended.record.turnId === env.turnId &&
          suspended.record.completedEventSeq === env.completedEventSeq &&
          (suspended.record.completedEventSeq > 0 || suspended.record.contextRevision === env.contextRevision)
        if (
          suspended.record.expiresAt <= now() ||
          (suspended.record.configRevision !== undefined && suspended.record.configRevision !== configState.revision) ||
          !suspendedAnchorMatch ||
          (coordinated.available && !currentSessionVersion(suspended.record.sessionVersion))
        ) {
          suspendedOffers.delete(tkey)
        } else if (
          active.status !== 'offered' && active.status !== 'requesting' && active.status !== 'accepted' && active.status !== 'dismissed' &&
          !acceptedTurns.has(tkey) && !dismissedTurns.has(tkey) &&
          currentSessionVersion(suspended.record.sessionVersion)
        ) {
          suspendedOffers.delete(tkey)
          suppressedTurns.delete(tkey)
          showOffer(env, { ...suspended.record, contextRevision: env.contextRevision, offerDraftRev: env.draftRev })
          return
        }
      }
    }
    const state = assistStore.getSnapshot()
    if (state.status === 'offered' && state.provisional === true && activeRequest === null) {
      if (restoreCachedOffer(env)) return
    }
    if (state.status === 'offered' && !(state.provisional === true && activeRequest !== null)) {
      const versionOk = !coordinated.available || currentSessionVersion(state.sessionVersion)
      const sameTurnAndContext =
        state.turnKey === turnKeyOf(env) &&
        state.completedEventSeq === env.completedEventSeq &&
        (state.completedEventSeq > 0 || state.contextRevision === env.contextRevision) &&
        state.configRevision === configStore.getSnapshot().revision &&
        state.expiresAt > now()
      if (sameTurnAndContext && versionOk && (state.offerDraftRev !== env.draftRev || state.contextRevision !== env.contextRevision || state.matchedPrefix !== '')) {
        setAssist({ offerDraftRev: env.draftRev, contextRevision: env.contextRevision, matchedPrefix: '' })
        return
      }
      if (!offerMatches(state, env) || !versionOk) clearWork('idle', 'closed')
      return
    }
    if (state.status === 'requesting' || state.status === 'waiting' || (state.status === 'offered' && state.provisional === true && activeRequest !== null)) {
      const check = eligibility(env)
      const transientSessionRefresh = !check.ok && check.reason === 'session-state-unavailable' && sessionRead !== null
      if (
        !sameAnchor(previous, env) || !semanticEmpty(env) ||
        state.configRevision !== configState.revision || (!check.ok && !transientSessionRefresh)
      ) {
        // B01：窗口不可见/失焦导致 waiting 被取消时，记下待补发；requesting 被取消时记录后台锚点供切回水合。
        if (state.status === 'waiting' && check.reason === 'window-inactive') rememberPending(state)
        if (state.status === 'requesting' && check.reason === 'window-inactive' && previous !== null && previous.completedEventSeq > 0) {
          const prevKey = anchorIdentityKey(previous)
          if (prevKey !== '') {
            cachePeekedAnchors.delete(prevKey)
            backgroundRequestedAnchors.delete(prevKey)
            backgroundRequestedAnchors.set(prevKey, now())
            while (backgroundRequestedAnchors.size > SESSION_CACHE_LIMIT) {
              backgroundRequestedAnchors.delete(backgroundRequestedAnchors.keys().next().value)
            }
          }
        }
        clearManualFallback(true)
        clearWork('idle')
      } else if (
        state.status === 'offered' &&
        state.provisional === true &&
        semanticEmpty(env) &&
        sameAnchor(previous, env) &&
        (state.matchedPrefix !== '' || state.offerDraftRev !== env.draftRev || state.contextRevision !== env.contextRevision)
      ) {
        setAssist({ matchedPrefix: '', offerDraftRev: env.draftRev, contextRevision: env.contextRevision })
      }
      return
    }
    if (suppressedTurns.has(tkey) || dismissedTurns.has(tkey) || acceptedTurns.has(tkey)) {
      clearTimer()
      if (state.status !== 'accepted' && state.status !== 'dismissed') clearOffer('idle')
      return
    }
    // B06：切回会话后恢复缓存建议（不重新请求）。
    if (restoreCachedOffer(env)) return
    const recoverableState = state.status === 'idle' || state.status === 'closed' ||
      (state.status === 'abstained' && (state.reason === 'stale-view' || state.reason === 'window-inactive' || state.reason === 'menu-open'))
    // B01：回合完成时窗口不可见/无焦点 → 回到可见/聚焦后补发一次。
    const pending = pendingBySession.get(env.sessionId)
    if (pending !== undefined) {
      const windowMinutes = Number(configState.config.autoWindowMinutes)
      const resendWindowMs = Number.isFinite(windowMinutes) && windowMinutes > 0 ? windowMinutes * 60 * 1000 : RESEND_WINDOW_MS
      const hydratingEarlier = pending.completedEventSeq > 0 && env.completedEventSeq < pending.completedEventSeq
      if (now() - pending.at > resendWindowMs || (!hydratingEarlier && env.turnId !== pending.turnId)) {
        pendingBySession.delete(env.sessionId)
      } else if (hydratingEarlier) {
        return
      } else if (configState.config.manualOnly === true) {
        // 手动模式下不补发自动预测。
        pendingBySession.delete(env.sessionId)
      } else if (recoverableState && !servedAuto.has(pending.turnKey) && eligibility(env).ok) {
        pendingBySession.delete(env.sessionId)
        scheduleAuto(env, pending.turnKey, 'resume-foreground')
        return
      }
    }
    // Automatic trigger only when this mounted view observed a running -> idle
    // transition AND the chat projection has moved to a new completed turn.
    // Never trigger from remounting an old session.
    if (armedCompletion && !servedAuto.has(tkey)) {
      // 手动模式：回答结束后不自动预测，等用户按 Alt+\。
      if (configState.config.manualOnly === true) {
        completionArm = null
        return
      }
      const check = eligibility(env)
      if (check.reason === 'session-state-unavailable' && sessionRead !== null) return
      // A host send transition can briefly freeze an otherwise eligible empty
      // composer after the completed turn appears. Keep the existing bounded
      // arm only while this is the sole blocker; user actions still cancel it.
      if (check.reason === 'input-frozen' && eligibility({ ...env, phase: 'plain' }).ok) return
      const armedIdleAt = completionArm?.idleAt ?? null
      completionArm = null
      if (check.ok) scheduleAuto(env, tkey, 'immediate-foreground', armedIdleAt)
      // B01：失焦/不可见时先记下，聚焦后补发（Host 仍有 30 分钟窗口）。
      else if (check.reason === 'window-inactive') rememberPending({ ...env, turnKey: tkey })
      return
    }
    // Zero-cost Host cache hydration when switching back to a session whose offer finished in background or another window.
    if (
      configState.capabilities?.cachePeek === true &&
      recoverableState &&
      env.completedEventSeq > 0 &&
      eligibility(env).ok
    ) {
      void peekHostCache(env)
    }
  }

  /** Model calls allowed per reply for manual predictions; the Host enforces the same setting. */
  function manualLimit() {
    const configured = Number(configStore.getSnapshot().config.manualLimit)
    return Number.isInteger(configured) && configured >= 1 ? configured : DEFAULT_MANUAL_LIMIT
  }

  /**
   * Whether "another one" can still do something for the suggestion on screen:
   * step to another entry of the ring already in hand (a model candidate or one
   * of the user's own phrases), or ask the model again. The composer greys the
   * chip out when it cannot, instead of ignoring the click. A ring of two or more
   * always has somewhere to go: once the manual predictions are used up, the
   * walk goes round to the first entry again.
   */
  function canOfferAnother() {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered') return false
    if (state.matchedPrefix !== '') {
      let matching = 0
      for (const text of state.candidates) {
        if (nmpPrefixMatches(text, state.matchedPrefix)) matching += 1
        if (matching > 1) return true
      }
      return false
    }
    if (isLocalOnlyOffer(state)) return state.candidates.length > 1
    if (state.candidates.length > 1) return true
    if (acceptedTurns.has(state.turnKey)) return false
    return (servedManual.get(state.turnKey) ?? 0) < manualLimit()
  }

  /** Whether the user can trigger an explicit intent-steered manual prediction right now. */
  function canSteerManually() {
    const env = latestEnv
    if (env === null || !env.turnId || !eligibility(env).ok) return false
    const tkey = turnKeyOf(env)
    if (acceptedTurns.has(tkey)) return false
    const used = servedManual.get(tkey) ?? 0
    return used < manualLimit() && used < 10
  }
  function nextAnotherMode() {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered') return 'none'
    if (state.matchedPrefix !== '') {
      let matching = 0
      for (const text of state.candidates) {
        if (nmpPrefixMatches(text, state.matchedPrefix)) matching += 1
        if (matching > 1) return 'local'
      }
      return 'none'
    }
    if (isLocalOnlyOffer(state)) return state.candidates.length > 1 ? 'local' : 'none'
    const total = state.candidates.length
    const used = servedManual.get(state.turnKey) ?? 0
    const limit = manualLimit()
    if (state.candidateIndex + 1 < total) return 'local'
    if (used < limit && !acceptedTurns.has(state.turnKey)) return 'model'
    return total > 1 ? 'local' : 'none'
  }

  /**
   * Manual trigger (Alt+\ in the composer, the "another one" chip, debug surface).
   * Up to MANUAL_LIMIT per turn: the first press predicts, a press while a
   * suggestion is showing (or after one ended) asks for a different one.
   * The user asked explicitly, so a turn they typed in or dismissed earlier is
   * still allowed; only a turn whose suggestion was already accepted is closed.
   * A refusal goes to the notice store so the composer can say why.
   */
  function predictNow(opts) {
    lastActivityAt = now()
    const env = latestEnv
    const sessionId = env !== null && env !== undefined && typeof env.sessionId === 'string' ? env.sessionId : ''
    const requestedIntent = opts && typeof opts.intent === 'string' && ['continue', 'verify', 'explain', 'shorter'].includes(opts.intent)
      ? opts.intent
      : ''
    const currentAssist = assistStore.getSnapshot()
    const status = currentAssist.status
    const refuse = (reason) => {
      // A running request or a visible suggestion already answers the key press.
      if (status !== 'requesting' && status !== 'offered') setNotice({ kind: 'none', reason, sessionId, at: now() })
      return { ok: false, reason }
    }
    // Explicit intent steering from Candidate Deck 2.0 goes through full manual guardrails (empty-draft only, manualLimit, acceptedTurns, manualFallback & predicting notice).
    if (requestedIntent !== '' && env !== null && env.turnId !== '') {
      const steerCheck = eligibility(env)
      if (!steerCheck.ok) return refuse(steerCheck.reason)
      const tkey = turnKeyOf(env)
      if (acceptedTurns.has(tkey)) return refuse('turn-accepted')
      const used = servedManual.get(tkey) ?? 0
      if (used >= manualLimit()) return refuse('manual-limit')
      if (used >= 10) return refuse('manual-limit')
      clearManualFallback(true)
      if (status === 'offered' && currentAssist.suggestionId !== '' && !isLocalOnlyOffer(currentAssist)) {
        manualFallback = { record: offerRecord(currentAssist) }
        clearOffer('idle')
      }
      suppressedTurns.delete(tkey)
      dismissedTurns.delete(tkey)
      suspendedOffers.delete(tkey)
      clearTimer()
      completionArm = null
      setNotice({ kind: 'predicting', reason: '', intent: requestedIntent, sessionId, at: now() })
      abortInflight()
      void requestPrediction('manual', env, 0, used, requestedIntent)
      return { ok: true, local: false, intent: requestedIntent }
    }
    // During active prefix continuation, Alt+\ cycles locally through candidates matching the typed prefix.
    if (status === 'offered' && currentAssist.matchedPrefix !== '' && env !== null && env.draft === currentAssist.matchedPrefix) {
      const isLocalPin = currentAssist.suggestionId.startsWith('local-pin:')
      const prefixCheck = eligibility(env, { allowMatchedPrefix: true, allowBlankTurn: isLocalPin })
      if (!prefixCheck.ok) return { ok: false, reason: prefixCheck.reason }
      const cands = currentAssist.candidates
      const matching = []
      for (let i = 0; i < cands.length; i += 1) {
        if (nmpPrefixMatches(cands[i], currentAssist.matchedPrefix)) matching.push(i)
      }
      if (matching.length > 1) {
        const pos = matching.indexOf(currentAssist.candidateIndex)
        const target = matching[(pos + 1) % matching.length]
        setAssist({ ...currentAssist, text: cands[target], candidateIndex: target })
        return { ok: true, local: true }
      }
      return { ok: false, reason: 'no-matching-candidate' }
    }
    // Turn-0 Zero-Token Starter Prompt Launcher: when on a blank new session (empty composer) with pinned phrases,
    // explicit manual Alt+\ opens (or cycles) a draft-only 0ms local-pin ring without calling Host or LLM.
    if (env !== null && env.turnId === '' && semanticEmpty(env)) {
      const pinned = Array.isArray(configStore.getSnapshot().config.pinnedPhrases)
        ? configStore.getSnapshot().config.pinnedPhrases.filter((p) => typeof p === 'string' && p.trim() !== '' && !/\{(?:cmd|file|error)\}/u.test(p))
        : []
      if (pinned.length > 0) {
        const blankCheck = eligibility(env, { allowBlankTurn: true })
        if (!blankCheck.ok) return refuse(blankCheck.reason)
        if (status === 'offered' && currentAssist.manualLocalPin === true && currentAssist.candidates.length > 1) {
          const nextIdx = (currentAssist.candidateIndex + 1) % currentAssist.candidates.length
          setAssist({ ...currentAssist, text: currentAssist.candidates[nextIdx], candidateIndex: nextIdx })
          return { ok: true, local: true }
        }
        const activePinned = pinned.filter((p) => !isLocalDemoted(p))
        const ordered = (activePinned.length > 0 ? activePinned : pinned)
          .map((text, idx) => ({ text, idx, recency: readLocalRecency(text) }))
          .sort((a, b) => (b.recency - a.recency) || (a.idx - b.idx))
          .map((e) => e.text)
        const tkey0 = turnKeyOf(env)
        clearTimer()
        setAssist({
          ...INITIAL_ASSIST,
          status: 'offered',
          text: ordered[0],
          candidates: ordered,
          sources: ordered.map(() => SOURCE_PINNED),
          candidateIndex: 0,
          matchedPrefix: '',
          manualLocalPin: true,
          suggestionId: `local-pin:${tkey0}`,
          expiresAt: now() + OFFER_TTL_MS,
          sessionId: env.sessionId,
          turnId: '',
          turnKey: tkey0,
          completedEventSeq: 0,
          contextRevision: env.contextRevision,
          configRevision: configStore.getSnapshot().revision,
          offerDraftRev: env.draftRev,
          sessionVersion: coordinating() ? sessionStore.getSnapshot() : null,
        })
        return { ok: true, local: true }
      }
    }
    // Post-undo local-only ring: cycle strictly locally without ever invoking Host or LLM.
    if (status === 'offered' && currentAssist.suggestionId.startsWith('local-undo:') && currentAssist.matchedPrefix === '') {
      const undoCheck = eligibility(env, { allowUndoLocal: true })
      if (!undoCheck.ok) return refuse(undoCheck.reason)
      if (currentAssist.candidates.length > 1) {
        const nextIdx = (currentAssist.candidateIndex + 1) % currentAssist.candidates.length
        setAssist({ ...currentAssist, text: currentAssist.candidates[nextIdx], candidateIndex: nextIdx })
        return { ok: true, local: true }
      }
      return refuse('turn-closed')
    }
    const check = eligibility(env)
    if (!check.ok) {
      if (env !== null && sessionStateReason(env) === 'session-state-unavailable') void refreshSessionState()
      return refuse(check.reason)
    }
    if (status === 'requesting') return { ok: false, reason: 'prediction-active' }
    if (status === 'waiting') {
      // If waiting only on the auto-trigger delay (not a manual terminalWrite defer), let explicit Alt+\ override immediately!
      if (activeRequest !== null || noticeStore.getSnapshot().kind === 'predicting') {
        return { ok: false, reason: 'prediction-active' }
      }
      clearTimer()
    }
    if (peekAbort !== null) {
      peekAbort.abort()
      peekAbort = null
    }
    const tkey = turnKeyOf(env)
    const used = servedManual.get(tkey) ?? 0
    const MANUAL_LIMIT = manualLimit()
    // A suggestion is showing and its ring has more than one entry (model
    // candidates, then the user's own phrases): walk it locally first. No
    // request, no wait, no model credit.
    if (status === 'offered') {
      const state = assistStore.getSnapshot()
      const total = state.candidates.length
      const next = state.candidateIndex + 1
      // Past the last one: ask the model for more if any manual predictions are
      // left on this reply, otherwise go round to the first again.
      const target = next < total ? next : used >= MANUAL_LIMIT && total > 1 ? 0 : -1
      if (target >= 0) {
        setAssist({ ...state, text: state.candidates[target], candidateIndex: target })
        return { ok: true, local: true }
      }
    }
    if (used >= MANUAL_LIMIT) return refuse('manual-limit')
    if (acceptedTurns.has(tkey)) return refuse('turn-closed')
    // Asking for another one: the suggestion on screen steps aside while the
    // model is asked, and is kept in case nothing new comes back.
    clearManualFallback(true)
    if (status === 'offered') {
      const state = assistStore.getSnapshot()
      if (state.suggestionId !== '' && !isLocalOnlyOffer(state)) manualFallback = { record: offerRecord(state) }
      clearOffer('idle')
    }
    suppressedTurns.delete(tkey)
    dismissedTurns.delete(tkey)
    suspendedOffers.delete(tkey)
    clearTimer()
    completionArm = null
    setNotice({ kind: 'predicting', reason: '', sessionId, at: now() })
    // If a dismiss RPC just fired on this session, transition to 'waiting' immediately (blocking
    // double-presses and allowing Esc cancellation) and wait for its new turnRevision before dispatching.
    if (terminalWrite !== null && terminalWrite.sessionId === sessionId) {
      const mySeq = ++sequence
      const requestedRevision = configStore.getSnapshot().revision
      setAssist({
        ...INITIAL_ASSIST,
        status: 'waiting',
        sessionId: env.sessionId,
        turnId: env.turnId,
        turnKey: tkey,
        completedEventSeq: env.completedEventSeq,
        contextRevision: env.contextRevision,
        offerDraftRev: env.draftRev,
        configRevision: requestedRevision,
      })
      const pendingWrite = terminalWrite.promise
      void pendingWrite.finally(() => {
        if (disposed || mySeq !== sequence) return
        const currentEnv = latestEnv
        if (currentEnv === null || !sameAnchor(currentEnv, env) || !semanticEmpty(currentEnv) || !eligibility(currentEnv).ok) {
          clearNotice()
          endWithoutOffer({ ...INITIAL_ASSIST, status: 'idle', sessionId: env.sessionId })
          return
        }
        void requestPrediction('manual', currentEnv, 0, used)
      })
      return { ok: true }
    }
    void requestPrediction('manual', env, 0, used)
    return { ok: true }
  }

  /** Step backward through the current local candidate ring without calling the model. */
  function stepPreviousCandidate() {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || state.candidates.length <= 1) return false
    const isLocalPin = state.suggestionId.startsWith('local-pin:')
    const isLocalUndo = state.suggestionId.startsWith('local-undo:')
    const eligOpts = {
      ...(state.matchedPrefix !== '' ? { allowMatchedPrefix: true, allowBlankTurn: isLocalPin } : (isLocalPin && state.manualLocalPin === true ? { allowBlankTurn: true } : {})),
      ...(isLocalUndo ? { allowUndoLocal: true } : {}),
    }
    if (latestEnv === null || !eligibility(latestEnv, eligOpts).ok) return false
    const total = state.candidates.length
    if (state.matchedPrefix !== '') {
      const matching = []
      for (let i = 0; i < total; i += 1) {
        if (nmpPrefixMatches(state.candidates[i], state.matchedPrefix)) matching.push(i)
      }
      if (matching.length <= 1) return false
      const pos = matching.indexOf(state.candidateIndex)
      const prev = pos >= 0 ? matching[(pos - 1 + matching.length) % matching.length] : matching[matching.length - 1]
      setAssist({ ...state, text: state.candidates[prev], candidateIndex: prev })
      return true
    }
    const prev = (state.candidateIndex - 1 + total) % total
    setAssist({ ...state, text: state.candidates[prev], candidateIndex: prev })
    return true
  }

  /** Jump directly to candidate index `target` in the current local ring (0 extra LLM calls). */
  function selectCandidateIndex(target) {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || !Number.isInteger(target) || target < 0 || target >= state.candidates.length) return false
    if (target === state.candidateIndex) return true
    const isLocalPin = state.suggestionId.startsWith('local-pin:')
    const isLocalUndo = state.suggestionId.startsWith('local-undo:')
    const eligOpts = {
      ...(state.matchedPrefix !== '' ? { allowMatchedPrefix: true, allowBlankTurn: isLocalPin } : (isLocalPin && state.manualLocalPin === true ? { allowBlankTurn: true } : {})),
      ...(isLocalUndo ? { allowUndoLocal: true } : {}),
    }
    if (latestEnv === null || !eligibility(latestEnv, eligOpts).ok) return false
    if (state.matchedPrefix !== '' && !nmpPrefixMatches(state.candidates[target], state.matchedPrefix)) return false
    setAssist({ ...state, text: state.candidates[target], candidateIndex: target })
    return true
  }

  /** Cancel an in-flight manual/auto prediction immediately (e.g. Esc while predicting or waiting on terminalWrite). */
  function cancelInflight() {
    const state = assistStore.getSnapshot()
    if (state.status !== 'requesting' && state.status !== 'waiting') return false
    sequence += 1
    clearTimer()
    abortInflight()
    clearNotice()
    if (manualFallback !== null) {
      endWithoutOffer({ ...INITIAL_ASSIST, status: 'idle', sessionId: state.sessionId })
    } else {
      setAssist({ ...INITIAL_ASSIST, status: 'idle', sessionId: state.sessionId, turnKey: state.turnKey, turnId: state.turnId })
    }
    return true
  }

  function offerMatches(state, env) {
    return env != null && state.turnKey === turnKeyOf(env) &&
      state.completedEventSeq === env.completedEventSeq &&
      (state.completedEventSeq > 0 || state.contextRevision === env.contextRevision) &&
      state.configRevision === configStore.getSnapshot().revision && state.offerDraftRev === env.draftRev &&
      state.expiresAt > now()
  }

  function displayBlocker(env) {
    const state = assistStore.getSnapshot()
    if (conflictSource !== '' || state.status !== 'offered' || state.text === '') return 'no-current-offer'
    if (env != null && invalidatedAnchors.has(anchorIdentityKey(env))) return 'stale-context'
    const isLocalPin = state.suggestionId.startsWith('local-pin:')
    const isLocalUndo = state.suggestionId.startsWith('local-undo:')
    const isManualBlankPin = isLocalPin && state.manualLocalPin === true && state.turnId === '' && env?.draft === ''
    const isMatchedContinuation =
      state.matchedPrefix !== '' &&
      env != null &&
      env.draft === state.matchedPrefix &&
      nmpPrefixMatches(state.text, env.draft)
    if (isLocalPin && !isMatchedContinuation && !isManualBlankPin) return 'no-current-offer'
    const check = eligibility(
      env,
      {
        ...(isMatchedContinuation ? { allowMatchedPrefix: true, allowBlankTurn: isLocalPin } : isManualBlankPin ? { allowBlankTurn: true } : {}),
        ...(isLocalUndo ? { allowUndoLocal: true } : {}),
      },
    )
    if (!check.ok) return check.reason
    if (state.expiresAt <= now()) return 'offer-expired'
    const versionOk = isLocalPin
      ? true
      : isLocalUndo
        ? sameUndoHostPause(state.sessionVersion, sessionStore.getSnapshot())
        : currentSessionVersion(state.sessionVersion)
    if (!offerMatches(state, env) || !versionOk) return 'stale-view'
    if (configStore.getSnapshot().config.requireInputFocus === true && env.focused !== true) return 'input-not-focused'
    return ''
  }

  function canDisplayOffer(env) {
    return displayBlocker(env) === ''
  }

  function noteDisplay(reason, shown = false) {
    const last = displayStore.getSnapshot()
    if (last.reason !== reason || last.shown !== shown || last.detached) displayStore.set({ reason, shown, detached: false })
  }

  async function claimSend(painted, signal) {
    const { revision, config, capabilities } = configStore.getSnapshot()
    const sessionVersion = painted.sessionVersion
    if (isLocalOnlyOffer(painted) || painted.provisional === true || painted.fallback === true || painted.sources?.[painted.candidateIndex] === SOURCE_CONTEXT || (typeof painted.matchedPrefix === 'string' && painted.matchedPrefix !== '') || painted.restoredAfterUndo === true || (typeof painted.text === 'string' && /^[/／@＠]/u.test(painted.text.trimStart()))) return 'send-unavailable'
    if (!canRunBuild() || config.sendOnTab !== true || !validSessionVersion(sessionVersion) ||
      !currentSessionVersion(sessionVersion)) return 'session-state-changed'
    if (capabilities.sendClaim !== true) return 'send-unavailable'
    const origIdx = Array.isArray(painted.originalIndices) && Number.isInteger(painted.originalIndices[painted.candidateIndex])
      ? painted.originalIndices[painted.candidateIndex]
      : painted.candidateIndex
    try {
      const body = await rpc(OPERATION_SEND_CLAIM, {
        suggestionId: painted.suggestionId,
        sessionId: painted.sessionId,
        expectedConfigRevision: revision,
        sessionVersion,
        ...(Number.isInteger(origIdx) ? { index: origIdx } : {}),
        ...(typeof painted.sources?.[painted.candidateIndex] === 'string' ? { source: painted.sources[painted.candidateIndex] } : {}),
      }, signal, SEND_CLAIM_TIMEOUT_MS)
      if (signal.aborted || disposed) return 'session-state-changed'
      const latestCfg = configStore.getSnapshot()
      if (latestCfg.config.sendOnTab !== true || latestCfg.revision !== revision || !canRunBuild() || painted.provisional === true ||
        (painted.expiresAt !== undefined && (!Number.isFinite(painted.expiresAt) || painted.expiresAt <= now())) || !currentSessionVersion(sessionVersion)) {
        return 'session-state-changed'
      }
      const result = body?.ok === true ? body.value : null
      if (result?.granted === true && sameSessionVersion(sessionVersion, result.sessionVersion)) return ''
      return result?.reason ?? 'send-interrupted'
    } catch {
      return 'send-interrupted'
    }
  }

  function noteSendFeedback(sessionId, reason) {
    setNotice({ kind: 'send-feedback', reason, sessionId, at: now() })
  }

  /** Synchronously advance continuation state after a partial insert so rapid Ctrl+→ / Tab never races useEffect. */
  function notePartialInserted(offer, chunk, nextDraftRev) {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || state.suggestionId !== offer?.suggestionId) return null
    const nextPrefix = `${offer.matchedPrefix ?? ''}${chunk}`
    if (!nmpPrefixMatches(state.text, nextPrefix)) return null
    const rev = typeof nextDraftRev === 'number' && Number.isFinite(nextDraftRev) ? nextDraftRev : state.offerDraftRev + 1
    if (state.matchedPrefix === '' && !isLocalOnlyOffer(state) && !suspendedOffers.has(state.turnKey)) {
      suspendedOffers.set(state.turnKey, { record: offerRecord(state), at: now() })
      while (suspendedOffers.size > SESSION_CACHE_LIMIT) suspendedOffers.delete(suspendedOffers.keys().next().value)
    }
    if (latestEnv !== null && latestEnv.sessionId === state.sessionId) {
      latestEnv = { ...latestEnv, draft: nextPrefix, draftRev: rev }
    }
    setAssist({ matchedPrefix: nextPrefix, offerDraftRev: rev })
    return assistStore.getSnapshot()
  }

  /** Reserve the offer for the focused editor's synchronous native insertion. */
  function prepareAdoption(env) {
    if (!canDisplayOffer(env) || env.focused !== true) {
      if (env != null && sessionStateReason(env) === 'session-state-unavailable') void refreshSessionState()
      return null
    }
    const state = assistStore.getSnapshot()
    const matchedPrefix = state.matchedPrefix !== '' && env.draft === state.matchedPrefix && nmpPrefixMatches(state.text, env.draft)
      ? state.matchedPrefix
      : ''
    const originalIndex = Array.isArray(state.originalIndices) && Number.isInteger(state.originalIndices[state.candidateIndex])
      ? state.originalIndices[state.candidateIndex]
      : state.candidateIndex
    return {
      text: state.text,
      insertText: matchedPrefix !== '' ? state.text.slice(matchedPrefix.length) : state.text,
      matchedPrefix,
      partial: matchedPrefix !== '',
      index: state.candidateIndex,
      originalIndex,
      source: state.sources[state.candidateIndex] ?? SOURCE_MODEL,
      suggestionId: state.suggestionId,
      turnKey: state.turnKey,
      draftRev: state.offerDraftRev,
      sessionId: state.sessionId,
      turnId: state.turnId,
    }
  }

  /** Finalize a successful native insertion. */
  function markAccepted(offer) {
    lastActivityAt = now()
    if ((offer?.source === SOURCE_PINNED || offer?.source === SOURCE_HABIT) && typeof offer?.text === 'string') {
      noteLocalRecency(offer.text)
    }
    const prevAssist = assistStore.getSnapshot()
    if (typeof offer?.suggestionId === 'string' && offer.suggestionId.startsWith('local-pin:')) {
      // Pure 0ms local pinned-phrase autocomplete: never close the turn or emit Host terminal RPCs.
      clearTimer()
      setAssist({ ...INITIAL_ASSIST, status: 'idle', sessionId: offer.sessionId ?? '', turnKey: offer.turnKey, turnId: offer.turnId ?? '' })
      return
    }
    if (offer?.sent !== true && prevAssist.status === 'offered' && prevAssist.suggestionId === offer?.suggestionId) {
      const snap = sessionStore.getSnapshot()
      lastAcceptedOffer = {
        record: offerRecord(prevAssist),
        acceptedText: typeof offer.text === 'string' ? offer.text : prevAssist.text,
        turnKey: offer.turnKey,
        hostId: prevAssist.sessionVersion?.hostId ?? (snap.available ? snap.hostId : ''),
        pauseRevision: prevAssist.sessionVersion?.pauseRevision ?? (snap.available ? snap.pauseRevision : 0),
        at: now(),
      }
    } else {
      lastAcceptedOffer = null
    }
    if (typeof offer?.suggestionId === 'string' && offer.suggestionId.startsWith('local-provisional:')) {
      // Mid-flight accept of provisional preview: cancel upstream LLM immediately (saves tokens) and emit zero model-metric RPCs.
      abortInflight()
      const stashed = offersBySession.get(offer.sessionId)
      if (stashed?.record?.suggestionId && !isLocalOnlyId(stashed.record.suggestionId) && stashed.record.turnKey === offer.turnKey) {
        offersBySession.delete(offer.sessionId)
        reportOutcome(stashed.record.suggestionId, stashed.record.sessionId, 'closed')
      }
      provisionalInteractionLocked = false
      addBounded(acceptedTurns, offer.turnKey)
      suspendedOffers.delete(offer.turnKey)
      clearTimer()
      setAssist({
        ...INITIAL_ASSIST,
        status: 'accepted',
        suggestionId: offer.suggestionId,
        turnKey: offer.turnKey,
        turnId: offer.turnId ?? '',
        sessionId: offer.sessionId ?? '',
      })
      return
    }
    if (typeof offer?.suggestionId === 'string' && offer.suggestionId.startsWith('local-undo:')) {
      // Post-undo local adoption: turn is already accepted on Host; never re-emit terminal RPCs.
      clearTimer()
      setAssist({
        ...INITIAL_ASSIST,
        status: 'accepted',
        suggestionId: offer.suggestionId,
        turnKey: offer.turnKey,
        turnId: offer.turnId ?? '',
        sessionId: offer.sessionId ?? '',
      })
      return
    }
    programmaticInsertTurnKey = offer.turnKey
    const opp = opportunities.get(offer.turnKey)
    if (opp !== undefined) {
      opp.selectedIndex = Number.isInteger(offer.index) ? offer.index : null
      opp.selectedSource = typeof offer.source === 'string' ? offer.source : null
      if (opp.firstSelfInputAt === null && opp.directAcceptAt === null) {
        opp.directAcceptAt = now()
      }
      opp.outcome = 'accepted'
    }
    addBounded(acceptedTurns, offer.turnKey)
    suspendedOffers.delete(offer.turnKey)
    clearTimer()
    programmaticInsertTurnKey = ''
    setAssist({
      ...INITIAL_ASSIST,
      status: 'accepted',
      suggestionId: offer.suggestionId,
      turnKey: offer.turnKey,
      turnId: offer.turnId ?? '',
      sessionId: offer.sessionId ?? '',
    })
    const reportedAcceptedIndex = Number.isInteger(offer.originalIndex) ? offer.originalIndex : offer.index
    reportTerminal(OPERATION_ACCEPTED, {
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_ACCEPTED,
      suggestionId: offer.suggestionId,
      sessionId: offer.sessionId ?? '',
      // Which entry of the ring was taken, for the statistics by source.
      ...(Number.isInteger(reportedAcceptedIndex) ? { index: reportedAcceptedIndex } : {}),
      ...(typeof offer.source === 'string' ? { source: offer.source } : {}),
    })
  }

  /** The native insertion refused our span; hide the stale offer, keep the key native. */
  function markInsertRejected(offer) {
    console.warn('[next-message-predictor] insertion rejected (stale draft or frozen editor); offer withdrawn', {
      suggestionId: offer.suggestionId,
    })
    noteOutcome('closed')
    clearTimer()
    setAssist({
      ...INITIAL_ASSIST,
      status: 'failed',
      reason: 'insert-rejected',
      sessionId: offer.sessionId ?? '',
      turnKey: offer.turnKey,
      turnId: offer.turnId ?? '',
    })
  }

  /** Pin one candidate directly from the Deck popover with zero-text cross-reload toast. */
  let pinInFlight = false
  async function pinSuggestion(rawText) {
    const sessionId = latestEnv?.sessionId ?? ''
    if (pinInFlight) return { ok: false, reason: 'busy' }
    const cfgState = configStore.getSnapshot()
    if (!cfgState.ready || cfgState.hostError !== '') {
      setNotice({ kind: 'pin-feedback', reason: 'invalid', sessionId, at: now() })
      return { ok: false, reason: 'host-unavailable' }
    }
    const text = typeof rawText === 'string' ? rawText.trim() : ''
    const current = Array.isArray(cfgState.config.pinnedPhrases)
      ? [...cfgState.config.pinnedPhrases]
      : []
    if (current.length >= PINNED_PHRASES_MAX) {
      setNotice({ kind: 'pin-feedback', reason: 'pinned-full', max: PINNED_PHRASES_MAX, sessionId, at: now() })
      return { ok: false, reason: 'pinned-full' }
    }
    const problem = pinnedPhraseProblem(text, current)
    if (problem !== '') {
      const reason = problem === 'duplicate' ? 'already-pinned' : problem === 'too-long' ? 'too-long' : 'invalid'
      setNotice({ kind: 'pin-feedback', reason, sessionId, at: now() })
      return { ok: false, reason }
    }
    const nextPinned = [...current, text]
    pinInFlight = true
    let res
    try {
      res = await saveConfig({ pinnedPhrases: nextPinned })
    } finally {
      pinInFlight = false
    }
    if (!res?.ok) {
      setNotice({ kind: 'pin-feedback', reason: 'invalid', sessionId, at: now() })
      return { ok: false, reason: 'save-failed' }
    }
    try {
      globalThis.sessionStorage?.setItem?.(
        PIN_TOAST_STORAGE_KEY,
        JSON.stringify({ count: nextPinned.length, max: PINNED_PHRASES_MAX, expiresAt: now() + 4000 }),
      )
    } catch { /* ignore storage errors */ }
    setNotice({ kind: 'pin-feedback', reason: 'pinned-ok', count: nextPinned.length, max: PINNED_PHRASES_MAX, sessionId, at: now() })
    return { ok: true, count: nextPinned.length, max: PINNED_PHRASES_MAX }
  }

  /** Remove one candidate from the active ring without killing the whole turn's offer (Deck 2.0), preserving original Host indices & continuation matches. */
  function dismissCandidate(index) {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || !Array.isArray(state.candidates) || !Number.isInteger(index) || index < 0 || index >= state.candidates.length) {
      return false
    }
    if (state.candidates.length <= 1) {
      return dismissCurrent(latestEnv)
    }
    const removedText = state.candidates[index]
    const removedSrc = Array.isArray(state.sources) ? state.sources[index] : ''
    if ((removedSrc === SOURCE_PINNED || removedSrc === SOURCE_HABIT) && typeof removedText === 'string') {
      noteLocalDemote(removedText)
    }
    if ((removedSrc === SOURCE_CONTEXT || state.suggestionId.startsWith('local-provisional:')) && typeof removedText === 'string' && latestEnv && state.sessionId === latestEnv.sessionId && state.turnId === latestEnv.turnId) {
      const pKey = anchorIdentityKey(latestEnv)
      const prov = provisionalByAnchor.get(pKey)
      if (prov && Array.isArray(prov.local)) {
        const filtered = prov.local.filter((e) => e?.text !== removedText)
        if (filtered.length === 0) provisionalByAnchor.delete(pKey)
        else provisionalByAnchor.set(pKey, { ...prov, text: filtered[0].text, local: filtered })
      }
    }
    const baseOrig = Array.isArray(state.originalIndices) && state.originalIndices.length === state.candidates.length
      ? state.originalIndices
      : state.candidates.map((_, i) => i)
    const nextCandidates = state.candidates.filter((_, i) => i !== index)
    const nextSources = Array.isArray(state.sources) ? state.sources.filter((_, i) => i !== index) : []
    const nextOriginalIndices = baseOrig.filter((_, i) => i !== index)
    let nextIndex = state.candidateIndex >= nextCandidates.length
      ? 0
      : (state.candidateIndex > index ? state.candidateIndex - 1 : state.candidateIndex)
    if (typeof state.matchedPrefix === 'string' && state.matchedPrefix !== '') {
      if (!nmpPrefixMatches(nextCandidates[nextIndex], state.matchedPrefix)) {
        const matchIdx = nextCandidates.findIndex((c) => nmpPrefixMatches(c, state.matchedPrefix))
        if (matchIdx < 0) return dismissCurrent(latestEnv)
        nextIndex = matchIdx
      }
    }
    const nextAssist = {
      ...state,
      text: nextCandidates[nextIndex],
      candidates: nextCandidates,
      sources: nextSources,
      originalIndices: nextOriginalIndices,
      candidateIndex: nextIndex,
    }
    setAssist(nextAssist)
    if (!isLocalOnlyOffer(state) && suspendedOffers.has(state.turnKey)) {
      const prevSusp = suspendedOffers.get(state.turnKey)
      if (prevSusp?.record?.suggestionId === state.suggestionId) {
        suspendedOffers.set(state.turnKey, { ...prevSusp, record: offerRecord(nextAssist) })
      }
    }
    return true
  }

  /** Esc / explicit dismiss for the current turn. */
  function dismissCurrent(env) {
    lastActivityAt = now()
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || !prepareAdoption(env)) return false
    if (state.suggestionId.startsWith('local-pin:')) {
      dismissedLocalPinTurn = state.turnKey
      clearTimer()
      setAssist({ ...INITIAL_ASSIST, status: 'idle', sessionId: state.sessionId, turnKey: state.turnKey, turnId: state.turnId })
      return true
    }
    if (state.suggestionId.startsWith('local-provisional:')) {
      abortInflight()
      provisionalByAnchor.delete(anchorIdentityKey(env))
      const stashed = offersBySession.get(state.sessionId)
      if (stashed?.record?.suggestionId && !isLocalOnlyId(stashed.record.suggestionId) && stashed.record.turnKey === state.turnKey) {
        offersBySession.delete(state.sessionId)
        reportOutcome(stashed.record.suggestionId, stashed.record.sessionId, 'closed')
      }
      suspendedOffers.delete(state.turnKey)
      addBounded(dismissedTurns, state.turnKey)
      clearTimer()
      setAssist({ ...INITIAL_ASSIST, status: 'dismissed', suggestionId: state.suggestionId, turnKey: state.turnKey, turnId: state.turnId, sessionId: state.sessionId })
      return true
    }
    if (state.suggestionId.startsWith('local-undo:')) {
      lastAcceptedOffer = null
      clearTimer()
      setAssist({ ...INITIAL_ASSIST, status: 'accepted', sessionId: state.sessionId, turnKey: state.turnKey, turnId: state.turnId })
      return true
    }
    addBounded(dismissedTurns, state.turnKey)
    suspendedOffers.delete(state.turnKey)
    clearTimer()
    setAssist({ ...INITIAL_ASSIST, status: 'dismissed', suggestionId: state.suggestionId, turnKey: state.turnKey, turnId: state.turnId, sessionId: state.sessionId })
    const reportedDismissIndex = Array.isArray(state.originalIndices) && Number.isInteger(state.originalIndices[state.candidateIndex])
      ? state.originalIndices[state.candidateIndex]
      : state.candidateIndex
    reportTerminal(OPERATION_DISMISS, {
      schemaVersion: SCHEMA_VERSION,
      operation: OPERATION_DISMISS,
      suggestionId: state.suggestionId,
      sessionId: state.sessionId,
      turnKey: state.turnKey,
      ...(Number.isInteger(reportedDismissIndex) ? { index: reportedDismissIndex } : {}),
      ...(typeof state.sources?.[state.candidateIndex] === 'string' ? { source: state.sources[state.candidateIndex] } : {}),
    })
    return true
  }

  function reportTerminal(operation, payload) {
    const query = sessionQuery
    const token = { sessionId: payload?.sessionId ?? '', promise: null }
    const promise = rpc(operation, payload).then((body) => {
      if (query === null || query !== sessionQuery || disposed) return
      const state = body?.value?.sessionState
      if (state !== undefined && body.value.turn === sessionTurnIdentity(query.anchor)) {
        cancelSessionRead()
        if (applySessionSnapshot(query, state)) {
          scheduleSessionRead()
          return
        }
      }
      return refreshSessionState()
    }).catch(() => refreshSessionState()).finally(() => {
      if (terminalWrite === token) terminalWrite = null
    })
    token.promise = promise
    terminalWrite = token
    void promise
  }

  /** O07: another ghost plugin was detected; step aside until it disappears. */
  function noteConflict(source) {
    if (typeof source !== 'string' || source === '') return
    if (conflictSource === source) return
    conflictSource = source
    clearManualFallback(true)
    clearWork('conflict')
    setAssist({ ...INITIAL_ASSIST, status: 'conflict', reason: `conflict:${source}` })
  }

  /** O07: the other plugin disappeared; resume normal behavior. */
  function clearConflict() {
    if (conflictSource === '') return
    conflictSource = ''
    clearWork('idle')
  }

  /** Whether assistive technology should announce the current offer once. */
  function takeAnnouncement() {
    const state = assistStore.getSnapshot()
    if (state.status !== 'offered' || state.suggestionId === '') return false
    if (announced.has(state.suggestionId)) return false
    addBounded(announced, state.suggestionId)
    return true
  }

  function noteComposing(composing) {
    if (signalsStore.getSnapshot().composing === composing) return
    signalsStore.set({ composing })
  }

  function noteDomMutation() {
    const current = signalsStore.getSnapshot()
    signalsStore.set({ menuTick: (current.menuTick + 1) % 1000000 })
  }

  /** Debug surface exposed on window for manual verification (never sends). */
  function debugApi() {
    return {
      state() {
        return {
          assist: assistStore.getSnapshot(),
          config: configStore.getSnapshot(),
          env: latestEnv,
          session: sessionStore.getSnapshot(),
        }
      },
      config: () => configStore.getSnapshot(),
      updateState: () => updateStore.getSnapshot(),
      legacy: () => legacySnapshot,
      predictNow,
      /** Paint a local fake offer without the Host; P1 manual smoke-test path. */
      suggest(text) {
        const env = latestEnv
        if (env === null || !env.sessionId || sessionStateReason(env) !== '') return false
        const clean = typeof text === 'string' ? text.trim() : ''
        if (clean === '') return false
        abortInflight()
        showOffer(env, {
          text: clean,
          suggestionId: `debug-${now().toString(36)}`,
          expiresAt: now() + OFFER_TTL_MS,
          sessionVersion: coordinating() ? sessionStore.getSnapshot() : undefined,
        })
        return true
      },
      clear() {
        clearWork('closed', 'closed')
      },
      reloadConfig: loadStatus,
      /** O01: 7-day result summary (settings page). */
      loadResults,
    }
  }

  function dispose() {
    disposed = true
    if (storageTarget !== null && typeof storageTarget.removeEventListener === 'function') {
      storageTarget.removeEventListener('storage', onStorage)
    }
    if (storageCfgTimer !== null) {
      clearTimeout(storageCfgTimer)
      storageCfgTimer = null
    }
    clearTimeout(updateTimer)
    clearTimer()
    cancelStatusRetry()
    abortInflight()
    stopSessionTracking()
    sessionHabitsBySession.clear()
    localPhraseRecency.clear()
    localPhraseDemote.clear()
    opportunities.clear()
    pendingBySession.clear()
    offersBySession.clear()
    suspendedOffers.clear()
    provisionalByAnchor.clear()
    provisionalInteractionLocked = false
    programmaticInsertTurnKey = ''
    runningSessions.clear()
    cachePeekedAnchors.clear()
    backgroundRequestedAnchors.clear()
    invalidatedAnchors.clear()
    reportedOutcomes.clear()
    servedAuto.clear()
    servedManual.clear()
    suppressedTurns.clear()
    dismissedTurns.clear()
    acceptedTurns.clear()
    announced.clear()
    lastAcceptedOffer = null
  }

  /**
   * The composer of this session is going away: the user switched session, or
   * opened a panel over the conversation. The overlay calls this from its
   * effect cleanup, which runs BEFORE the next view's first sync — so whatever
   * should survive the switch has to be saved here, while the view is still known.
   */
  function detachView(sessionId) {
    if (latestEnv?.sessionId !== sessionId) return
    const state = assistStore.getSnapshot()
    const remembered = saveDepartingView(latestEnv, state)
    latestEnv = null
    dismissedLocalPinTurn = ''
    provisionalInteractionLocked = false
    programmaticInsertTurnKey = ''
    noteComposing(false)
    const lastDisplay = displayStore.getSnapshot()
    if (lastDisplay.reason !== '' || lastDisplay.shown) displayStore.set({ detached: true })
    updateSessionControl(null)
    completionArm = null
    clearManualFallback(true)
    clearWork('closed', remembered ? undefined : 'closed')
    stopSessionTracking()
  }

  return {
    configStore,
    assistStore,
    signalsStore,
    noticeStore,
    displayStore,
    sessionStore,
    sessionControlStore,
    shellStore,
    updateStore,
    applyLocalUpdate,
    recoverLedger,
    testRoute,
    clearNotice,
    loadStatus,
    saveConfig,
    sync,
    detachView,
    setProvisionalInteractionLocked,
    eligibility,
    predictNow,
    stepPreviousCandidate,
    selectCandidateIndex,
    cancelInflight,
    refreshSessionState,
    toggleSessionPause,
    canOfferAnother,
    canSteerManually,
    nextAnotherMode,
    canDisplayOffer,
    displayBlocker,
    noteDisplay,
    claimSend,
    noteSendFeedback,
    prepareAdoption,
    notePartialInserted,
    markAccepted,
    markInsertRejected,
    dismissCurrent,
    dismissCandidate,
    pinSuggestion,
    takeAnnouncement,
    noteShown,
    loadResults,
    noteConflict,
    clearConflict,
    noteComposing,
    noteDomMutation,
    noteLegacy,
    debugApi,
    dispose,
    getViewId: () => viewId,
    getLatestEnv: () => latestEnv,
    getOpportunities: () => [...opportunities.values()],
  }
}

/** One HTTP RPC over the authenticated plugin route. */
/** Deadline for a request whose caller named none. */
const RPC_TIMEOUT_DEFAULT_MS = 10000

/**
 * One HTTP RPC over the authenticated plugin route.
 * @returns {(operation: string, payload?: object, signal?: AbortSignal, timeoutMs?: number) => Promise<any>}
 *   Rejects with `Error('timeout')` when the Host has not answered in time, so a
 *   Host that hangs can never leave the page waiting forever.
 */
export function createRouteRpc() {
  return async function rpc(operation, payload, signal, timeoutMs) {
    const body = { schemaVersion: SCHEMA_VERSION, operation, ...(payload === undefined ? {} : payload) }
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RPC_TIMEOUT_DEFAULT_MS
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), limit)
    const onAbort = () => deadline.abort()
    if (signal !== undefined && signal !== null) {
      if (signal.aborted) deadline.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const response = await fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        signal: deadline.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (response.status === 404) throw new Error('route-missing')
      try {
        return await response.json()
      } catch (error) {
        if (deadline.signal.aborted) throw error
        throw new Error(`invalid-json:HTTP ${response.status}`)
      }
    } catch (error) {
      // Our own deadline, not the caller's cancellation.
      if (deadline.signal.aborted && !(signal !== undefined && signal !== null && signal.aborted)) throw new Error('timeout')
      throw error
    } finally {
      clearTimeout(timer)
      if (signal !== undefined && signal !== null) signal.removeEventListener('abort', onAbort)
    }
  }
}

function textOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}
