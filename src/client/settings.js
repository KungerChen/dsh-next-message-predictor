// Settings section for dsh-next-message-predictor.
//
// Contributed through the shipped `settings.section` list slot (the same slot
// that hosts "Built-in plugins") and, when the user adds the sidebar entry,
// shown again as a global panel opened from the left sidebar. The header
// carries the plugin version and the add-to-sidebar button. Five cards are
// always open — basics, mode, suggestion sources, model, last 7 days — and
// everything rarely changed sits in one folded "advanced options" block. Every option carries a "?" help
// icon; numeric options are range-checked against SETTING_LIMITS and show a
// risk note above their warning threshold. Every write goes through the Host's
// config editor, so there is one authoritative config document.
// This file is concatenated into the browser bundle: plain declarations only.

import {
  DEFAULT_CONFIG,
  DEFAULT_PREDICT_SHORTCUT,
  LANGUAGE_AUTO,
  LANGUAGE_IDS,
  PANEL_ID,
  PINNED_PHRASES_MAX,
  PINNED_PHRASE_MAX_GRAPHEMES,
  SETTING_LIMITS,
  formatDeckShortcut,
  formatDirectDigitShortcut,
  formatPartialShortcut,
  formatShortcut,
  eventMatchesShortcut,
  isAltGraphEvent,
  nmpPrefixMatches,
  parseShortcut,
  pinnedPhraseProblem,
  previewPinnedMacro,
  shortcutFromEvent,
  validatePinnedImport,
} from '../shared/config.js'
import { PRESETS, PRESET_IDS, RECOMMENDED_PRESET, RECOMMENDED_ROUTE, matchPreset, presetPatch } from '../shared/presets.js'
import { PLUGIN_VERSION } from '../shared/version.js'
import { NMP_LANGUAGE_NAMES, nmpBracket } from './i18n.js'
import { nmpCodeLabel } from './labels.js'
import { NMP_CSS_BD, NMP_CSS_BG1, NMP_CSS_FG1, NMP_CSS_FG2, NMP_CSS_FG3, NMP_CSS_HOV, NMP_CSS_CAP, NMP_BD1, NMP_MONO, nmpColStyle, nmpNextPartialChunk } from './overlay.js'

/**
 * Pure deterministic 7-day telemetry advisor (<= 2 prioritized, 1-click undoable cards).
 * Never proposes modifying `sendOnTab` or `redactSecrets`.
 */
export function computeTelemetryInsights(summary, budget, config) {
  if (!summary || typeof summary !== 'object' || (Number(summary.requests) || 0) < 5) return []
  const cfg = config && typeof config === 'object' ? config : {}
  const out = []
  const reasoning = Number(summary.callUsage?.reasoning) || 0
  const outTok = Number(summary.callUsage?.output) || 0
  if ((reasoning >= 100 || (reasoning > 0 && reasoning / Math.max(1, outTok + reasoning) >= 0.15)) && cfg.reasoningEffort !== 'off') {
    out.push({
      id: 'reasoning',
      textKey: 'settings.insightReasoning',
      params: { n: String(reasoning) },
      actionKey: 'settings.insightReasoningAction',
      patch: { reasoningEffort: 'off' },
    })
  }
  const p95 = Number(summary.latencyP95) || 0
  if (out.length < 2 && p95 >= 4500 && cfg.modelMode === 'session') {
    out.push({
      id: 'latency',
      textKey: 'settings.insightLatency',
      params: { s: `${(p95 / 1000).toFixed(1)}s` },
      actionKey: 'settings.routeRecommended',
      patch: { ...RECOMMENDED_ROUTE },
    })
  }
  const abstains = Number(summary.abstains) || 0
  const overEntry = Array.isArray(summary.abstainReasons)
    ? summary.abstainReasons.find((e) => e && e.reason === 'context-over-budget')
    : null
  const overCount = Number(overEntry?.count) || 0
  const curTargetTok = Number(cfg.targetInputTokens) || 2000
  if (out.length < 2 && overCount >= 3 && abstains > 0 && overCount / abstains >= 0.2 && curTargetTok < 4000) {
    const nextTok = Math.min(4000, curTargetTok + 1000)
    out.push({
      id: 'overBudget',
      textKey: 'settings.insightOverBudget',
      params: { n: String(overCount) },
      actionKey: 'settings.insightOverBudgetAction',
      actionParams: { n: String(nextTok) },
      patch: {
        targetInputTokens: nextTok,
        maxContextCodePoints: Math.min(20000, Math.max(Number(cfg.maxContextCodePoints) || 6000, nextTok * 3)),
      },
    })
  }
  if (out.length < 2 && cfg.manualOnly !== true && budget && typeof budget === 'object') {
    const reqCap = Number(budget.dailyRequestLimit) || 0
    const reqRatio = reqCap > 0 ? (Number(budget.requests) || 0) / reqCap : 0
    const tokCap = Number(budget.dailyTokenBudget) || 0
    const tokUsed = (Number(budget.inputTokens) || 0) + (Number(budget.outputTokens) || 0) + (Number(budget.reasoningTokens) || 0) + (Number(budget.estimatedTokens) || 0) + (Number(budget.reservedTokens) || 0)
    const tokRatio = tokCap > 0 ? tokUsed / tokCap : 0
    const maxRatio = Math.max(reqRatio, tokRatio)
    if (maxRatio >= 0.8) {
      out.push({
        id: 'budgetHigh',
        textKey: 'settings.insightBudgetHigh',
        params: { pct: String(Math.min(100, Math.round(maxRatio * 100))) },
        actionKey: 'settings.insightBudgetHighAction',
        patch: presetPatch('saver', cfg),
      })
    }
  }
  if (out.length < 2 && cfg.manualOnly !== true && summary.triggerStats && typeof summary.triggerStats === 'object') {
    const autoShown = Number(summary.triggerStats.auto?.shown) || 0
    const autoAcc = Number(summary.triggerStats.auto?.accepted) || 0
    const manShown = Number(summary.triggerStats.manual?.shown) || 0
    const manAcc = Number(summary.triggerStats.manual?.accepted) || 0
    const autoRate = autoShown > 0 ? autoAcc / autoShown : 0
    const manRate = manShown > 0 ? manAcc / manShown : 0
    if (autoShown >= 12 && autoRate <= 0.1 && manShown >= 3 && manRate >= autoRate * 2) {
      out.push({
        id: 'preferManual',
        textKey: 'settings.insightPreferManual',
        params: { n: String(Math.round(autoRate * 100)) },
        actionKey: 'settings.insightPreferManualAction',
        patch: { manualOnly: true },
      })
    }
  }
  const revBase = typeof summary.acceptedWithMatchCount === 'number' ? summary.acceptedWithMatchCount : (Number(summary.accepted) || 0)
  if (
    out.length < 2 &&
    cfg.manualOnly !== true &&
    revBase >= 10 &&
    typeof summary.intentReversedRate === 'number' &&
    summary.intentReversedRate >= 15 &&
    !out.some((i) => i.id === 'preferManual')
  ) {
    out.push({
      id: 'intentReversed',
      textKey: 'settings.insightReversed',
      params: { n: String(Math.round(summary.intentReversedRate)) },
      actionKey: 'settings.insightPreferManualAction',
      patch: { manualOnly: true },
    })
  }
  return out.slice(0, 2)
}

/** Subscribe to a tiny store with the current snapshot. */
function useStoreSettings(react, store) {
  return react.useSyncExternalStore(store.subscribe, store.getSnapshot)
}

const FIELD_STYLE = {
  boxSizing: 'border-box',
  width: '100%',
  height: '34px',
  padding: '0 10px',
  borderRadius: 'var(--dsw-radius-md, 8px)',
  border: NMP_BD1,
  background: NMP_CSS_BG1,
  color: NMP_CSS_FG1,
  fontFamily: 'inherit',
  fontSize: '13px',
  lineHeight: '20px',
}

const CARD_STYLE = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  padding: '14px 16px',
  borderRadius: '12px',
  border: NMP_BD1,
  background: 'var(--dsw-alias-bg-layer-2)',
}

const NMP_TITLE_STYLE = { fontSize: '14px', fontWeight: 600, color: NMP_CSS_FG1 }
const NMP_ROW_TITLE_STYLE = { fontSize: '13px', lineHeight: '20px', color: NMP_CSS_FG1 }
const NMP_HINT_STYLE = { fontSize: '12px', lineHeight: '18px', color: NMP_CSS_FG3 }
const NMP_GROUP_STYLE = { fontSize: '12px', fontWeight: 600, letterSpacing: '0.02em', color: NMP_CSS_FG2 }
const NMP_LABEL_STYLE = { display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', color: NMP_CSS_FG2 }
const nmpRowStyle = (gap, extra) => ({ display: 'flex', alignItems: 'center', gap, ...extra })
const NMP_DIVIDER = '1px solid ' + NMP_CSS_BD
const NMP_DANGER = 'var(--dsw-alias-accent-danger, #e5484d)'
const NMP_WARNING = 'var(--dsw-alias-accent-warning, #c77700)'
const NMP_ACCENT = 'var(--dsw-alias-accent-primary, #4d6bfe)'
const NMP_KBD_STYLE = {
  display: 'inline-block',
  padding: '0 6px',
  minWidth: '18px',
  textAlign: 'center',
  borderRadius: '5px',
  border: NMP_BD1,
  borderBottomWidth: '2px',
  background: NMP_CSS_BG1,
  color: NMP_CSS_FG2,
  fontFamily: NMP_MONO,
  fontSize: '11px',
  lineHeight: '18px',
  whiteSpace: 'nowrap',
}

/** Options that "restore defaults" in the advanced block puts back. */
const NMP_ADVANCED_FIELDS = [
  'triggerDelayMs', 'autoWindowMinutes', 'manualLimit', 'candidateCount', 'habitMinCount',
  'contextMessages', 'targetInputTokens', 'maxContextCodePoints', 'includeTurnFacts', 'redactSecrets', 'reuseMainPrefix',
  'maxSuggestionGraphemes', 'maxOutputTokens', 'timeoutMs', 'dailyRequestLimit', 'dailyTokenBudget', 'announceSuggestions', 'fakeSuggestion', 'sendOnTab',
]

/** 1234567 -> "1,234,567"; non-numbers -> "—". */
function nmpNumber(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  return String(Math.round(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * Milliseconds -> seconds with one decimal plus the unit ("1.5 s"); "—" alone
 * when there is nothing worth quoting.
 */
function nmpSeconds(value, unit) {
  const number = Number(value)
  // Under 50 ms is a cache hit or the offline test path, not a model call.
  return Number.isFinite(number) && number >= 50 ? `${(number / 1000).toFixed(1)}${unit}` : '—'
}

/**
 * Whether the advanced block is open. Saving an option makes the Host reload
 * the plugin, which remounts this page; without remembering it outside React
 * the block would fold shut after every change.
 */
const NMP_ADVANCED_OPEN_KEY = 'dsh-next-message-predictor.settings.advancedOpen'
function nmpReadAdvancedOpen() {
  try {
    return globalThis.sessionStorage?.getItem(NMP_ADVANCED_OPEN_KEY) === '1'
  } catch {
    return false
  }
}
function nmpWriteAdvancedOpen(open) {
  try {
    globalThis.sessionStorage?.setItem(NMP_ADVANCED_OPEN_KEY, open ? '1' : '0')
  } catch {
    /* storage unavailable: the block simply starts folded */
  }
}

/**
 * What the advanced block last opened itself for. It opens once per problem
 * (a config error, masking switched off); after the user folds it again it
 * stays folded across the page remounts every save causes, until the problem
 * changes.
 */
const NMP_ADVANCED_ATTENTION_KEY = 'dsh-next-message-predictor.settings.advancedAttention'
function nmpReadAdvancedAttention() {
  try {
    return globalThis.sessionStorage?.getItem(NMP_ADVANCED_ATTENTION_KEY) ?? ''
  } catch {
    return ''
  }
}
function nmpWriteAdvancedAttention(signature) {
  try {
    if (signature === '') globalThis.sessionStorage?.removeItem(NMP_ADVANCED_ATTENTION_KEY)
    else globalThis.sessionStorage?.setItem(NMP_ADVANCED_ATTENTION_KEY, signature)
  } catch {
    /* storage unavailable: the block opens again after a remount */
  }
}

/**
 * What one key press means while the shortcut recorder is listening.
 * A key typed with AltGr is never recorded: on Windows it arrives as Ctrl+Alt,
 * and a Ctrl+Alt+<key> shortcut would then swallow the character AltGr+<key>
 * types on that keyboard layout.
 * @returns {{kind: 'cancel' | 'wait' | 'altgr' | 'invalid' | 'ok', shortcut?: string}}
 */
export function nmpShortcutKeyAction(event) {
  if (event !== null && typeof event === 'object' && event.key === 'Escape') return { kind: 'cancel' }
  if (isAltGraphEvent(event)) return { kind: 'altgr' }
  const candidate = shortcutFromEvent(event)
  if (candidate === '') return { kind: 'wait' }
  if (parseShortcut(candidate) === null) return { kind: 'invalid' }
  return { kind: 'ok', shortcut: candidate }
}

/**
 * Persist save confirmation & Undo patch briefly across plugin reload remounts so
 * one-click presets, language changes, recommended route, and pinned saves keep working Undo.
 */
const NMP_SAVED_MESSAGE_KEY = 'dsh-next-message-predictor.settings.savedMessage'
function nmpReadSavedMessage() {
  try {
    const raw = globalThis.sessionStorage?.getItem(NMP_SAVED_MESSAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.text !== 'string') return null
    if (parsed.ok !== true) {
      globalThis.sessionStorage?.removeItem(NMP_SAVED_MESSAGE_KEY)
      return null
    }
    if (typeof parsed.expiresAt === 'number' && Date.now() >= parsed.expiresAt) {
      globalThis.sessionStorage?.removeItem(NMP_SAVED_MESSAGE_KEY)
      return null
    }
    const undo = parsed.undo !== null && typeof parsed.undo === 'object' && !Array.isArray(parsed.undo) ? parsed.undo : null
    return {
      ok: true,
      text: parsed.text,
      undo,
      revision: typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) ? parsed.revision : undefined,
      scope: typeof parsed.scope === 'string' ? parsed.scope : undefined,
      expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : undefined,
    }
  } catch {
    return null
  }
}
function nmpWriteSavedMessage(msg) {
  try {
    // Only persist successful banners (e.g. Undo) across reload remounts; never persist transient errors.
    if (msg === null || msg === undefined || msg.ok !== true) {
      globalThis.sessionStorage?.removeItem(NMP_SAVED_MESSAGE_KEY)
    } else {
      globalThis.sessionStorage?.setItem(NMP_SAVED_MESSAGE_KEY, JSON.stringify(msg))
    }
  } catch {
    /* storage unavailable */
  }
}

/** "?" icon with a hover/focus tooltip. One per option. */
function createHelpComponent(react) {
  const { createElement: h, useEffect, useState } = react
  return function NmpHelp(props) {
    const [tipState, setTipState] = useState({ hovered: false, pinned: false })
    const open = tipState.hovered || tipState.pinned
    const tipId = `nmp-help-${props.name}`
    const toggleOpen = () => {
      setTipState((s) => (s.pinned ? { hovered: false, pinned: false } : { hovered: s.hovered, pinned: true }))
    }
    useEffect(() => {
      if (!open) return undefined
      const onEsc = (event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        setTipState({ hovered: false, pinned: false })
      }
      window.addEventListener('keydown', onEsc, true)
      return () => window.removeEventListener('keydown', onEsc, true)
    }, [open])
    return h(
      'span',
      {
        'data-nmp-help': props.name,
        tabIndex: 0,
        role: 'button',
        'aria-label': props.label ? `${props.label} (?)` : `${props.name} (?)`,
        'aria-describedby': open ? tipId : undefined,
        onClick: (event) => {
          event.preventDefault()
          event.stopPropagation()
          toggleOpen()
        },
        onKeyDown: (event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            setTipState({ hovered: false, pinned: false })
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            toggleOpen()
          }
        },
        onMouseEnter: () => setTipState((s) => (s.hovered ? s : { ...s, hovered: true })),
        onMouseLeave: () => setTipState((s) => (!s.hovered ? s : { ...s, hovered: false })),
        onFocus: () => setTipState((s) => (s.hovered ? s : { ...s, hovered: true })),
        onBlur: () => setTipState({ hovered: false, pinned: false }),
        style: {
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: 'none',
          width: '15px',
          height: '15px',
          marginInlineStart: '6px',
          borderRadius: '50%',
          border: `1px solid ${open ? NMP_ACCENT : NMP_CSS_BD}`,
          color: open ? NMP_ACCENT : NMP_CSS_FG3,
          fontSize: '10px',
          lineHeight: 1,
          fontWeight: 600,
          cursor: 'help',
          verticalAlign: 'middle',
        },
      },
      '?',
      open
        ? h(
            'span',
            {
              id: tipId,
              role: 'tooltip',
              style: {
                position: 'absolute',
                top: '21px',
                // A "?" near the right edge opens leftwards so the text stays on the page.
                ...(props.align === 'right' ? { insetInlineEnd: '-10px' } : { insetInlineStart: '-10px' }),
                zIndex: 30,
                width: '300px',
                maxWidth: 'min(300px, calc(100vw - 32px))',
                padding: '8px 10px',
                borderRadius: '8px',
                border: NMP_BD1,
                background: NMP_CSS_BG1,
                boxShadow: '0 6px 20px rgba(0, 0, 0, 0.16)',
                color: NMP_CSS_FG2,
                fontSize: '12px',
                lineHeight: '18px',
                fontWeight: 400,
                textAlign: 'start',
                whiteSpace: 'normal',
                cursor: 'default',
              },
            },
            props.text,
          )
        : null,
    )
  }
}

/**
 * @param {object} react - host-provided React namespace.
 * @param {object} runtime - client runtime (configStore/saveConfig/loadStatus).
 * @param {(key: string) => string} t - plugin namespace translate.
 */
export function createSettingsComponent(react, runtime, t) {
  const { createElement: h, useState, useEffect, useRef } = react
  const NmpHelp = createHelpComponent(react)

  function NmpLiveStateNote(props) {
    const { enabled, autoPredict, tk } = props
    const assist = useStoreSettings(react, runtime.assistStore)
    const waitingStates = ['idle', 'closed']
    const stateText = !enabled
      ? t('state.disabled')
      : !autoPredict && waitingStates.includes(assist.status)
        ? tk('state.manualWaiting')
        : assist.status === 'paused'
          ? t('reason.session-paused')
          : nmpCodeLabel(t, 'state', assist.status)
    const stateReason = !enabled || !assist.reason
      ? ''
      : assist.status === 'conflict'
        ? assist.reason.replace(/^conflict:/, '')
        : nmpCodeLabel(t, 'reason', assist.reason)
    const stateLine = `${t('settings.stateNow')}${stateText}${stateReason !== '' && stateReason !== stateText ? nmpBracket(t.language(), stateReason) : ''}`
    const stateBad = enabled && (assist.status === 'conflict' || assist.status === 'failed')
    return h('span', { 'data-nmp-setting': 'state', style: stateBad ? { color: NMP_DANGER } : undefined }, stateLine)
  }

  function NmpDiagnosticsSection(props) {
    const { configState, counters, budget, busy, statusBusy, refreshStatusNow, buttonStyle, group } = props
    const assist = useStoreSettings(react, runtime.assistStore)
    const display = useStoreSettings(react, runtime.displayStore)
    const [diagCopied, setDiagCopied] = useState(false)
    const [diagCopyFailed, setDiagCopyFailed] = useState(false)
    const diagCopiedTimerRef = useRef(null)
    const aliveRef = useRef(true)
    useEffect(() => {
      aliveRef.current = true
      return () => {
        aliveRef.current = false
        clearTimeout(diagCopiedTimerRef.current)
      }
    }, [])
    const diagLines = []
    diagLines.push(`${t('settings.diagnosticState')}: ${assist.status}${assist.reason ? ` (${assist.reason})` : ''}`)
    if (display?.shown || display?.reason) {
      const state = display.shown ? t('settings.diagnosticShown') : nmpCodeLabel(t, 'reason', display.reason)
      diagLines.push(`${t(display.detached ? 'settings.diagnosticLastDisplay' : 'settings.diagnosticDisplay')}: ${state}`)
    }
    if (assist.status === 'conflict') {
      diagLines.push(`${t('settings.conflictHint')}: ${assist.reason}`)
    }
    diagLines.push(`${t('settings.diagnosticRevision')}: ${configState.revision}`)
    diagLines.push(`${t('settings.diagnosticMode')}: ${configState.mode || 'n/a'} / ${configState.promptVersion || 'n/a'}`)
    if (counters !== null) {
      diagLines.push(
        `${t('settings.diagnosticCounters')}: ${t('settings.countRequests')}=${counters.requestsReceived} ${t('settings.countOffers')}=${counters.offers} ${t('settings.countProviderCalls')}=${counters.providerCalls} ${t('settings.countSendClaims')}=${counters.sendClaims ?? 0}`,
      )
      diagLines.push(
        `${t('settings.diagnosticTokens')}: in=${counters.inputTokens} out=${counters.outputTokens} reasoning=${counters.reasoningTokens} cacheR=${counters.cacheReadTokens} unknown=${counters.unknownUsage}`,
      )
      diagLines.push(
        `${t('settings.diagnosticContext')}: built=${counters.contextBuilds} failed=${counters.contextFailures} outputRejects=${counters.outputRejects}${counters.mainPrefixHits || counters.mainPrefixFallbacks ? ` mainPrefix=${counters.mainPrefixHits ?? 0}/${(counters.mainPrefixHits ?? 0) + (counters.mainPrefixFallbacks ?? 0)}` : ''}`,
      )
    }
    if (budget !== null && budget !== undefined) {
      diagLines.push(
        `${t('settings.diagnosticBudget')}: ${budget.day} requests=${budget.requests}/${budget.dailyRequestLimit} measured=${(Number(budget.inputTokens) || 0) + (Number(budget.outputTokens) || 0) + (Number(budget.reasoningTokens) || 0)} estimated=${Number(budget.estimatedTokens) || 0} reserved=${Number(budget.reservedTokens) || 0} limit=${budget.dailyTokenBudget} unknownCalls=${Number(budget.unknownUsage) || 0} orphaned=${Number(budget.orphanedCalls) || 0} ledger=${budget.ledgerState ?? 'ok'}${budget.persistPending === true ? ' persist=pending' : ''}`,
      )
    }
    const capabilities = configState.capabilities ?? {}
    diagLines.push(
      `${t('settings.diagnosticCapabilities')}: route=${String(capabilities.connectionFetch)} session=${String(capabilities.sessionStore)} configEditor=${String(capabilities.configEditor)}`,
    )
    if (props.summary && typeof props.summary === 'object') {
      const s = props.summary
      const ss = s.sourceStats
      const ts = s.triggerStats
      const ratioPart = (e) => `${Math.max(0, Math.floor(Number(e?.accepted) || 0))}/${Math.max(0, Math.floor(Number(e?.shown) || 0))}`
      const extraStats = (ss ? ` src=M:${ratioPart(ss.model)},C:${ratioPart(ss.context)},H:${ratioPart(ss.habit)},P:${ratioPart(ss.pinned)}` : '') +
        (ts ? ` trig=auto:${ratioPart(ts.auto)},manual:${ratioPart(ts.manual)}` : '')
      const sReq = Number(s.requests) || 0
      const sShown = Number(s.shown) || 0
      const authSR = nmpComputeShowRate(s)
      const sShowRate = authSR !== null ? authSR : 'n/a'
      diagLines.push(
        `summary7d: requests=${sReq} shown=${sShown} showRate=${sShowRate} accepted=${Number(s.accepted) || 0} acceptRate=${s.acceptRate ?? 'n/a'} reversed=${typeof s.acceptedReversedCount === 'number' ? s.acceptedReversedCount : (Number(s.intentReversedCount) || 0)} fb=${Number(s.localFallbacks) || 0} kv=${s.kvCacheHitRate ?? 'n/a'} unaltered=${s.acceptedUnalteredRate ?? 'n/a'} p50=${s.latencyP50 ?? 'n/a'} p95=${s.latencyP95 ?? 'n/a'}${extraStats}${Number.isFinite(configState.routeP50) ? ` routeP50=${configState.routeP50}ms` : ''}`,
      )
    }
    if (configState.provider !== '') diagLines.push(`${t('settings.diagnosticProvider')}: ${configState.provider}`)
    const configErrors = Array.isArray(configState.configErrors) ? configState.configErrors : []
    if (configErrors.length > 0) {
      diagLines.push(`${t('settings.diagnosticConfigErrors')}: ${configErrors.join('; ')}`)
    }
    return h(
      react.Fragment,
      null,
      group('diagnostics'),
      h(
        'div',
        { style: nmpColStyle('8px') },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
          h('div', { style: NMP_HINT_STYLE }, t('settings.diagnosticsHint')),
          h('div', { style: nmpRowStyle('6px', { flex: 'none' }) },
            h('button', {
              type: 'button',
              'data-nmp-setting': 'copyDiagnostics',
              disabled: busy,
              onClick: () => {
                const text = diagLines.join('\n')
                const mark = (ok) => {
                  if (!aliveRef.current) return
                  setDiagCopyFailed(!ok)
                  setDiagCopied(ok)
                  clearTimeout(diagCopiedTimerRef.current)
                  diagCopiedTimerRef.current = setTimeout(() => { if (aliveRef.current) { setDiagCopied(false); setDiagCopyFailed(false) } }, 2000)
                }
                const fallbackDl = () => {
                  let url = ''
                  try {
                    if (typeof Blob === 'function' && typeof URL?.createObjectURL === 'function' && typeof document?.createElement === 'function') {
                      url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
                      const a = document.createElement('a')
                      a.href = url
                      a.download = 'nmp-diagnostics.txt'
                      document.body?.appendChild?.(a)
                      a.click?.()
                      a.remove?.()
                      setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 10000)
                      mark(true)
                      return
                    }
                  } catch {
                    if (url !== '') { try { URL.revokeObjectURL(url) } catch {} }
                  }
                  mark(false)
                }
                const write = globalThis.navigator?.clipboard?.writeText
                if (typeof write === 'function') {
                  void Promise.resolve().then(() => write.call(globalThis.navigator.clipboard, text)).then(() => mark(true)).catch(fallbackDl)
                } else {
                  fallbackDl()
                }
              },
              style: buttonStyle(busy),
            }, t(diagCopied ? 'settings.copied' : diagCopyFailed ? 'settings.copyFailed' : 'settings.copyDiagnostics')),
            h('button', {
              type: 'button',
              disabled: busy || statusBusy,
              onClick: () => {
                refreshStatusNow()
              },
              style: buttonStyle(busy || statusBusy),
            }, t('settings.refresh')),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', lineHeight: '18px', color: NMP_CSS_FG3, fontFamily: NMP_MONO, overflowWrap: 'anywhere' } },
          diagLines.map((line, index) => h('div', { key: index }, line)),
        ),
      ),
    )
  }

  return function NextMessagePredictorSettings() {
    const configState = useStoreSettings(react, runtime.configStore)
    const update = useStoreSettings(react, runtime.updateStore)
    const [saveBusy, setBusy] = useState(false)
    const busy = saveBusy || update.phase === 'checking'
    const [message, setMessageState] = useState(nmpReadSavedMessage)
    const setMessage = (next) => {
      nmpWriteSavedMessage(next)
      setMessageState(next)
    }
    const [fakeText, setFakeText] = useState(null)
    const [drafts, setDrafts] = useState({})
    const [fieldErrors, setFieldErrors] = useState({})
    const [modeText, setModeText] = useState(null)
    const [providerText, setProviderText] = useState(null)
    const [modelText, setModelText] = useState(null)
    const [effortText, setEffortText] = useState(null)
    const [results, setResults] = useState(null)
    const [resultsBusy, setResultsBusy] = useState(false)
    const [statusBusy, setStatusBusy] = useState(false)
    const [recording, setRecording] = useState(false)
    const [confirmSend, setConfirmSend] = useState(false)
    const [confirmRedact, setConfirmRedact] = useState(false)
    const [confirmMainPrefix, setConfirmMainPrefix] = useState(false)
    const [confirmLedgerReset, setConfirmLedgerReset] = useState(false)
    const [advancedOpen, setAdvancedOpen] = useState(nmpReadAdvancedOpen)
    // Pinned phrases: edited as a whole and written with one Save (every config
    // write restarts the plugin and withdraws the suggestion on screen).
    const [pinnedDraft, setPinnedDraft] = useState(null)
    const [pinnedText, setPinnedText] = useState('')
    const [pinnedError, setPinnedError] = useState('')
    const [editingPinnedIdx, setEditingPinnedIdx] = useState(-1)
    const [editingPinnedText, setEditingPinnedText] = useState('')
    // Wave 18C: collapsed zero-RPC shortcut sandbox & live pinned macro tester.
    const [sandboxOpen, setSandboxOpen] = useState(false)
    const [sandboxDraft, setSandboxDraft] = useState('')
    const [sandboxIdx, setSandboxIdx] = useState(0)
    const [sandboxHidden, setSandboxHidden] = useState(false)
    const [sandboxStatus, setSandboxStatus] = useState('')
    const [macroPreviewOpen, setMacroPreviewOpen] = useState(null)
    const [macroSampleCmd, setMacroSampleCmd] = useState('npm test')
    const [macroSampleFile, setMacroSampleFile] = useState('src/app.ts')
    const [macroSampleError, setMacroSampleError] = useState('TS2322')
    const [pinnedCopied, setPinnedCopied] = useState(false)
    const [pinnedCopyFailed, setPinnedCopyFailed] = useState(false)
    const [pinnedImportOpen, setPinnedImportOpen] = useState(false)
    const [pinnedImportText, setPinnedImportText] = useState('')
    const [pinnedImportMsg, setPinnedImportMsg] = useState('')
    const pinnedCopiedTimerRef = useRef(null)
    const [testingRoute, setTestingRoute] = useState(false)
    const [routeTestResult, setRouteTestResult] = useState(null)
    const mountedRef = useRef(true)
    const resultsSeqRef = useRef(0)
    const routeTestSeqRef = useRef(0)
    const routeTestAbortRef = useRef(null)
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        clearTimeout(pinnedCopiedTimerRef.current)
        routeTestAbortRef.current?.abort()
        routeTestAbortRef.current = null
      }
    }, [])
    const shell = useStoreSettings(react, runtime.shellStore)
    const config = configState.config
    const diagnostics = configState.diagnostics
    const counters = diagnostics && diagnostics.counters ? diagnostics.counters : null
    // Strings name the predict shortcut as `{key}`; show whatever is set.
    const keyLabel = formatShortcut(config.predictShortcut)
    const tk = (key) => t(key).split('{key}').join(keyLabel)

    const loadResultsNow = () => {
      const seq = ++resultsSeqRef.current
      setResultsBusy(true)
      void runtime.loadResults().then((value) => {
        if (!mountedRef.current || seq !== resultsSeqRef.current) return
        setResults(value)
        setResultsBusy(false)
      })
    }
    const refreshStatusNow = () => {
      setStatusBusy(true)
      void Promise.resolve(runtime.loadStatus?.(undefined, true)).finally(() => {
        if (mountedRef.current) setStatusBusy(false)
      })
    }
    useEffect(() => {
      loadResultsNow()
      void runtime.loadStatus?.()
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    /**
     * Write a config patch and report the outcome under the header.
     * @param {object} patch
     * @param {string} successKey - locale key of the success note (`{key}` = shortcut).
     * @param {{text?: string, undo?: object}} [options] - `text` replaces the note;
     *   `undo` is the patch that puts the previous values back (offered as a button).
     */
    const save = async (patch, successKey, options) => {
      setBusy(true)
      // Hide banner locally while saving without wiping any valid sessionStorage Undo patch in case the save fails.
      setMessageState(null)
      const currentCfg = runtime.configStore.getSnapshot().config
      let undo = options?.undo ?? null
      if (options?.withUndo === true && patch !== null && typeof patch === 'object') {
        const dynUndo = {}
        for (const key of Object.keys(patch)) dynUndo[key] = currentCfg[key]
        undo = dynUndo
      }
      const result = await runtime.saveConfig(patch)
      // A note about a shortcut that was just changed must name the new one.
      const label = typeof patch.predictShortcut === 'string' ? formatShortcut(patch.predictShortcut) : keyLabel
      const ttl = undo ? 10000 : 4000
      const savedRevision = typeof result?.value?.configRevision === 'number' && Number.isFinite(result.value.configRevision)
        ? result.value.configRevision
        : undefined
      const nextMsg = result.ok === true
        ? {
            ok: true,
            text: typeof options?.text === 'string' ? options.text : t(successKey).split('{key}').join(label),
            undo,
            revision: savedRevision,
            expiresAt: Date.now() + ttl,
          }
        : {
            ok: false,
            text: `${t('settings.saveFailed')}${t('settings.colon')}${nmpSaveError(t, result.error)}`,
            undo: null,
            ...(result.error === 'config-changed' ? { retry: { patch, successKey, options } } : {}),
          }
      // Persist ONLY successful save banners (including Undo) BEFORE mountedRef check;
      // a failed save must never wipe an existing valid Undo patch from sessionStorage.
      if (nextMsg.ok === true) nmpWriteSavedMessage(nextMsg)
      if (!mountedRef.current) return result
      setBusy(false)
      if (result.ok === true && typeof options?.onSuccess === 'function') {
        options.onSuccess(result)
      }
      setMessageState(nextMsg)
      return result
    }

    const recoverLedger = async (mode, confirm = false) => {
      setBusy(true)
      setConfirmLedgerReset(false)
      setMessage(null)
      const result = await runtime.recoverLedger(mode, confirm)
      if (!mountedRef.current) return
      setBusy(false)
      setMessage({ scope: 'ledger', ok: result.ok, text: result.ok ? t('settings.ledgerRecovered') : nmpCodeLabel(t, 'reason', result.error), expiresAt: result.ok ? Date.now() + 4000 : undefined })
    }

    // A success note leaves by itself (later when it offers "undo"); a failure
    // stays until the next action.
    useEffect(() => {
      if (message === null || message.ok !== true) return undefined
      const remaining = typeof message.expiresAt === 'number'
        ? Math.max(0, message.expiresAt - Date.now())
        : message.undo ? 10000 : 4000
      const timer = setTimeout(() => setMessage(null), remaining)
      return () => clearTimeout(timer)
    }, [message])

    // Something in the folded block needs attention (a config error, masking
    // switched off, or main-prefix reuse enabled): open it once.
    const attention = configState.ready !== true
      ? ''
      : [
          ...(Array.isArray(configState.configErrors) ? configState.configErrors : []),
          config.redactSecrets === false ? 'redact-off' : '',
          config.reuseMainPrefix === true ? 'main-prefix-on' : '',
        ].filter((part) => part !== '').join('|')
    useEffect(() => {
      if (configState.ready !== true) return
      if (attention === nmpReadAdvancedAttention()) return
      nmpWriteAdvancedAttention(attention)
      if (attention !== '') {
        nmpWriteAdvancedOpen(true)
        setAdvancedOpen(true)
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [attention, configState.ready])

    // Cancel shortcut recording and stale confirmation dialogs when parent switches change.
    useEffect(() => {
      if (recording && config.enabled !== true) setRecording(false)
      if (confirmSend && (config.enabled !== true || config.sendOnTab === true)) setConfirmSend(false)
      if (confirmRedact && config.redactSecrets === false) setConfirmRedact(false)
      if (confirmMainPrefix && config.reuseMainPrefix === true) setConfirmMainPrefix(false)
      if (confirmLedgerReset && configState.budget?.modelPaused !== true) setConfirmLedgerReset(false)
    }, [recording, config.enabled, confirmSend, config.sendOnTab, confirmRedact, config.redactSecrets, confirmMainPrefix, config.reuseMainPrefix, confirmLedgerReset, configState.budget?.modelPaused])

    // Allow Escape anywhere in the window (capture phase) to dismiss any open confirmation dialog
    // without racing shortcut recording, IME composition, or an open help tooltip.
    const anyConfirmOpen = confirmSend || confirmRedact || confirmMainPrefix || confirmLedgerReset
    useEffect(() => {
      if (!anyConfirmOpen) return undefined
      const onEsc = (event) => {
        if (event.key !== 'Escape') return
        if (recording || event.defaultPrevented === true || event.isComposing === true || event.keyCode === 229) return
        if (typeof document !== 'undefined' && document.querySelector?.('[data-nmp-help] [role="tooltip"]')) return
        event.preventDefault()
        event.stopPropagation()
        setConfirmSend(false)
        setConfirmRedact(false)
        setConfirmMainPrefix(false)
        setConfirmLedgerReset(false)
      }
      window.addEventListener('keydown', onEsc, true)
      return () => window.removeEventListener('keydown', onEsc, true)
    }, [anyConfirmOpen, recording])

    // Shortcut recorder: the next key combination becomes the predict shortcut;
    // clicking outside the recorder cancels recording cleanly so other inputs aren't hijacked.
    useEffect(() => {
      if (!recording) return undefined
      const onKeyDown = (event) => {
        event.preventDefault()
        event.stopPropagation()
        const action = nmpShortcutKeyAction(event)
        if (action.kind === 'cancel') {
          setRecording(false)
          return
        }
        if (action.kind === 'wait') return // only modifiers so far
        if (action.kind === 'altgr' || action.kind === 'invalid') {
          // Keep listening: the next combination may be a usable one.
          setMessage({ ok: false, text: t(action.kind === 'altgr' ? 'settings.shortcutAltGr' : 'settings.shortcutInvalid') })
          return
        }
        setRecording(false)
        if (action.shortcut !== config.predictShortcut) void save({ predictShortcut: action.shortcut }, 'settings.shortcutSaved')
      }
      const onPointerDown = (event) => {
        const target = event?.target
        if (target && typeof target.closest === 'function' && target.closest('[data-nmp-setting="predictShortcut"]')) return
        setRecording(false)
      }
      const onBlur = () => setRecording(false)
      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('pointerdown', onPointerDown, true)
      window.addEventListener('blur', onBlur)
      return () => {
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('pointerdown', onPointerDown, true)
        window.removeEventListener('blur', onBlur)
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [recording, config.predictShortcut])

    const toggle = (field, nextValue, successKey) => {
      if (busy) return
      void save({ [field]: nextValue }, successKey)
    }

    const saveFake = () => {
      if (busy) return
      const value = fakeText === null ? config.fakeSuggestion : fakeText
      void save({ fakeSuggestion: value }, 'settings.saved', { onSuccess: () => setFakeText(null) })
    }

    /** Range-check one numeric option against SETTING_LIMITS, then save it. */
    const saveNumber = (field) => {
      const text = drafts[field]
      if (busy || text === undefined) return
      const clearDraft = () => setDrafts((previous) => { const next = { ...previous }; delete next[field]; return next })
      const setError = (value) => setFieldErrors((previous) => ({ ...previous, [field]: value }))
      if (text.trim() === String(config[field])) {
        clearDraft()
        setError('')
        return
      }
      const limits = SETTING_LIMITS[field]
      const value = Number(text)
      if (text.trim() === '' || !Number.isInteger(value) || value < limits.min || value > limits.max) {
        setError(`${t('settings.rangeError')}${nmpNumber(limits.min)} – ${nmpNumber(limits.max)}`)
        return
      }
      setError('')
      // The character cap follows the token target so the two limits never disagree.
      const patch = field === 'targetInputTokens' ? { targetInputTokens: value, maxContextCodePoints: Math.min(60000, value * 3) } : { [field]: value }
      void save(patch, 'settings.saved', { onSuccess: clearDraft })
    }

    // Model route form: pending values fall back to the saved config.
    const pendingRoute = {
      modelMode: modeText === null ? config.modelMode : modeText,
      provider: (providerText === null ? config.provider : providerText).trim(),
      model: (modelText === null ? config.model : modelText).trim(),
      reasoningEffort: (effortText === null ? config.reasoningEffort : effortText).trim(),
    }
    const routeDirty =
      pendingRoute.modelMode !== config.modelMode ||
      pendingRoute.provider !== config.provider ||
      pendingRoute.model !== config.model ||
      pendingRoute.reasoningEffort !== config.reasoningEffort
    const routeIncomplete = pendingRoute.modelMode === 'fixed' && (pendingRoute.provider === '' || pendingRoute.model === '')
    const isRecommended = Object.keys(RECOMMENDED_ROUTE).every((key) => config[key] === RECOMMENDED_ROUTE[key])

    const cancelRouteTest = () => {
      routeTestSeqRef.current += 1
      routeTestAbortRef.current?.abort()
      routeTestAbortRef.current = null
      setTestingRoute(false)
      setRouteTestResult(null)
    }

    const resetRouteForm = () => {
      setModeText(null)
      setProviderText(null)
      setModelText(null)
      setEffortText(null)
      cancelRouteTest()
    }

    const runRouteTest = () => {
      if (busy || testingRoute || routeIncomplete || typeof runtime.testRoute !== 'function') return
      const seq = ++routeTestSeqRef.current
      routeTestAbortRef.current?.abort()
      const aborter = typeof AbortController === 'function' ? new AbortController() : null
      routeTestAbortRef.current = aborter
      setTestingRoute(true)
      setRouteTestResult(null)
      void Promise.resolve()
        .then(() => runtime.testRoute(pendingRoute, aborter?.signal))
        .then((res) => {
          if (!mountedRef.current || seq !== routeTestSeqRef.current) return
          if (routeTestAbortRef.current === aborter) routeTestAbortRef.current = null
          setTestingRoute(false)
          setRouteTestResult(res)
        })
        .catch(() => {
          if (!mountedRef.current || seq !== routeTestSeqRef.current) return
          if (routeTestAbortRef.current === aborter) routeTestAbortRef.current = null
          setTestingRoute(false)
          setRouteTestResult({ ok: false, error: 'route-unavailable' })
        })
    }

    const saveRoute = () => {
      if (busy || !routeDirty || routeIncomplete) return
      cancelRouteTest()
      void save(pendingRoute, 'settings.saved', { onSuccess: resetRouteForm })
    }

    /**
     * The mode dropdown applies at once, like the switches on this page, when
     * the resulting route is complete. A specific model without provider/model
     * ids stays pending so the fields can be filled in first.
     */
    const changeModelMode = (value) => {
      if (busy) return
      if (value === 'session') {
        // Switching to session mode should NOT overwrite saved fixed provider/model with dirty form drafts.
        void save({ modelMode: 'session' }, 'settings.saved', { onSuccess: resetRouteForm }).then((result) => {
          if (result.ok !== true) setModeText(value)
        })
        return
      }
      const next = { ...pendingRoute, modelMode: value }
      if (value === 'fixed' && (next.provider === '' || next.model === '')) {
        setModeText(value)
        return
      }
      void save(next, 'settings.saved', { onSuccess: resetRouteForm }).then((result) => {
        if (result.ok !== true) setModeText(value)
      })
    }

    /** One-click mode: write every option the mode owns, offer to undo. */
    const activePreset = matchPreset(config)
    const applyPreset = (id) => {
      if (busy || id === activePreset) return
      const patch = presetPatch(id, config)
      if (patch === null) return
      cancelRouteTest()
      const name = t(`preset.${id}.name`)
      const text = `${t('preset.applied').split('{name}').join(name)}${config.enabled === true ? '' : t('preset.appliedWhileOff')}`
      void save(patch, 'settings.saved', {
        text,
        withUndo: true,
        onSuccess: () => {
          resetRouteForm()
          setDrafts({})
          setFieldErrors({})
        },
      })
    }
    const undoLast = () => {
      if (busy || message === null || !message.undo) return
      cancelRouteTest()
      void save(message.undo, 'settings.undone', {
        onSuccess: () => {
          resetRouteForm()
          setDrafts({})
          setFieldErrors({})
          setPinnedDraft(null)
          setPinnedText('')
          setEditingPinnedIdx(-1)
          setEditingPinnedText('')
          setPinnedError('')
        },
      })
    }

    /** One click adds this page to the left sidebar, or takes it off again. */
    const sidebarOn = config.sidebarEntry === true
    const toggleSidebarEntry = () => {
      if (busy) return
      void save({ sidebarEntry: !sidebarOn }, sidebarOn ? 'settings.sidebarRemoved' : 'settings.sidebarAdded')
    }

    /** Interface language: applies at once, like the switches. */
    const languageSetting = config.language === LANGUAGE_AUTO || LANGUAGE_IDS.includes(config.language) ? config.language : LANGUAGE_AUTO
    const changeLanguage = (value) => {
      if (busy || value === languageSetting) return
      // The note is worded after the save, so it is already in the new language.
      void save({ language: value }, 'settings.languageSaved', { withUndo: true })
    }

    /** The recommended route is complete and known: one click applies it, with undo. */
    const useRecommended = () => {
      if (busy) return
      cancelRouteTest()
      void save({ ...RECOMMENDED_ROUTE }, 'settings.routeRecommendedSaved', { withUndo: true, onSuccess: resetRouteForm })
    }

    const onEnter = (action) => (event) => {
      if (event.key === 'Enter' && event.isComposing !== true && event.nativeEvent?.isComposing !== true && event.keyCode !== 229) action()
    }

    const help = (name, align, label) => h(NmpHelp, { name, text: tk(`help.${name}`), align, label })

    /**
     * One option row: title + "?" on the left, a control on the right, and an
     * optional note under the title (current state, warning or error).
     */
    const row = (name, title, control, options) => {
      const opts = options ?? {}
      return h(
        'div',
        {
          key: name,
          'data-nmp-row': name,
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '16px',
            paddingTop: opts.first ? 0 : '12px',
            borderTop: opts.first ? 'none' : NMP_DIVIDER,
            opacity: opts.dim ? 0.5 : 1,
          },
        },
        h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { style: { ...(opts.strong ? NMP_TITLE_STYLE : NMP_ROW_TITLE_STYLE), display: 'flex', alignItems: 'center' } }, title, help(opts.help ?? name, undefined, typeof title === 'string' ? title : '')),
          opts.note ? h('div', { 'data-nmp-note': name, style: { ...NMP_HINT_STYLE, color: opts.noteColor ?? NMP_HINT_STYLE.color } }, opts.note) : null,
        ),
        control,
      )
    }

    /** A numeric option: range from SETTING_LIMITS, saved on Enter or blur. */
    const numberRow = (field, options) => {
      const limits = SETTING_LIMITS[field]
      const opts = options ?? {}
      const current = Number(config[field])
      const error = fieldErrors[field] ?? ''
      const risky = error === '' && typeof limits.warnAbove === 'number' && current > limits.warnAbove
      const draftDirty = drafts[field] !== undefined && drafts[field].trim() !== String(config[field])
      return row(
        field,
        t(`settings.${field}`),
        h(
          'div',
          { style: nmpRowStyle('6px', { flex: 'none' }) },
          h('input', {
            type: 'number',
            min: limits.min,
            max: limits.max,
            step: limits.step,
            'data-nmp-setting': field,
            'aria-label': t(`settings.${field}`),
            'aria-invalid': error !== '' || undefined,
            'aria-describedby': error !== '' ? `nmp-err-${field}` : undefined,
            style: { ...FIELD_STYLE, width: '112px', border: `1px solid ${error !== '' ? NMP_DANGER : risky ? NMP_WARNING : NMP_CSS_BD}` },
            value: drafts[field] === undefined ? String(config[field]) : drafts[field],
            disabled: busy,
            onChange: (event) => {
              setDrafts((previous) => ({ ...previous, [field]: event.target.value }))
              if (fieldErrors[field]) setFieldErrors((previous) => ({ ...previous, [field]: '' }))
            },
            onBlur: (event) => {
              // Never hijack clicks on any interactive control (buttons, switches, help, summary, inputs);
              // inline Save button remains available for deterministic commit.
              if (event?.relatedTarget?.closest?.('button, select, input, textarea, summary, a, [role="switch"], [role="button"], [data-nmp-help], [data-nmp-preset]')) return
              saveNumber(field)
            },
            onKeyDown: onEnter(() => saveNumber(field)),
          }),
          draftDirty
            ? h(
                'button',
                {
                  type: 'button',
                  'data-nmp-save-number': field,
                  disabled: busy,
                  onClick: () => saveNumber(field),
                  style: { ...buttonStyle(busy), height: '28px', padding: '0 8px', border: `1px solid ${NMP_ACCENT}`, color: NMP_ACCENT },
                },
                t('settings.save'),
              )
            : null,
          h('span', { style: { ...NMP_HINT_STYLE, width: '34px' } }, t(`unit.${field}`)),
        ),
        {
          first: opts.first,
          dim: opts.dim,
          note: error !== '' ? h('span', { id: `nmp-err-${field}`, role: 'alert' }, error) : risky ? t(`warn.${field}`) : `${t('settings.rangeLabel')}${nmpNumber(limits.min)} – ${nmpNumber(limits.max)}${t('settings.defaultLabel')}${nmpNumber(DEFAULT_CONFIG[field])}`,
          noteColor: error !== '' ? NMP_DANGER : risky ? NMP_WARNING : undefined,
        },
      )
    }

    const group = (key, first) => h('div', { key: `group-${key}`, style: { ...NMP_GROUP_STYLE, paddingTop: first ? 0 : '16px', borderTop: first ? 'none' : NMP_DIVIDER } }, t(`settings.group.${key}`))
    const kbd = (label, key) => h('kbd', { key, style: NMP_KBD_STYLE }, label)

    const rows = []
    // The Host answers `status` with its own version. A different one means the
    // page was refreshed after an update but DSH has not been restarted yet.
    const hostVersion = configState.hostVersion
    const versionMismatch = configState.ready === true && configState.hostError === '' && hostVersion !== PLUGIN_VERSION
    const build = configState.hostError === '' ? configState.localBuild : null
    const checkBuild = build?.state === 'current' && build.runningId !== build.clientBuildId
    const buildNote = build?.canApply === true ? 'localUpdateAvailable'
      : build?.state === 'update-available' ? 'localUpdateUnavailable'
        : checkBuild ? 'localUpdateRefresh'
          : build?.state === 'legacy' && !versionMismatch ? 'localUpdateLegacy'
            : build?.state === 'unknown' ? 'localUpdateUnknown' : ''
    const buildReason = buildNote === 'localUpdateUnknown' && typeof build?.reason === 'string' && build.reason !== ''
      ? nmpCodeLabel(t, 'reason', build.reason) : ''
    const updateNote = update.phase === 'checking' ? 'localUpdateChecking'
      : update.phase === 'applied' ? 'localUpdateApplied'
        : update.phase === 'verified' ? 'localUpdateVerified'
          : update.phase === 'failed' ? ({
          'build-changed': 'localUpdateChanged',
          'restart-required': 'localUpdateUnavailable',
          unconfirmed: 'localUpdateUnconfirmed',
        }[update.failure] ?? 'localUpdateFailed') : ''
    // Header: what this is, which version, and the one-click sidebar entry.
    rows.push(
      h(
        'div',
        { 'data-nmp-setting': 'header', style: nmpColStyle('4px') },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 } },
            h('h2', { style: { margin: 0, fontSize: '18px', fontWeight: 600, color: NMP_CSS_FG1 } }, t('settings.title')),
            h(
              'span',
              {
                'data-nmp-setting': 'version',
                title: `${t('settings.versionLabel')} ${PLUGIN_VERSION}`,
                'aria-label': `${t('settings.versionLabel')} ${PLUGIN_VERSION}`,
                style: {
                  padding: '0 7px',
                  borderRadius: '9px',
                  border: `1px solid ${versionMismatch ? NMP_WARNING : NMP_CSS_BD}`,
                  color: versionMismatch ? NMP_WARNING : NMP_CSS_FG3,
                  fontFamily: NMP_MONO,
                  fontSize: '11px',
                  lineHeight: '18px',
                  whiteSpace: 'nowrap',
                },
              },
              `v${PLUGIN_VERSION}`,
            ),
          ),
          // Only offered where DSH has a left sidebar to add the entry to.
          configState.ready === true && shell.sidebarAvailable === true
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', flex: 'none' } },
                h(
                  'button',
                  {
                    type: 'button',
                    'data-nmp-setting': 'sidebarEntry',
                    'aria-pressed': sidebarOn,
                    disabled: busy || configState.hostError !== '',
                    onClick: toggleSidebarEntry,
                    style: {
                      ...buttonStyle(busy || configState.hostError !== ''),
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      ...(sidebarOn ? {} : { border: `1px solid ${NMP_ACCENT}`, color: NMP_ACCENT }),
                    },
                  },
                  nmpSidebarIcon(h, sidebarOn),
                  t(sidebarOn ? 'settings.sidebarRemove' : 'settings.sidebarAdd'),
                ),
                help('sidebarEntry', 'right', t(sidebarOn ? 'settings.sidebarRemove' : 'settings.sidebarAdd')),
              )
            : null,
        ),
        h('p', { style: { margin: 0, fontSize: '13px', lineHeight: '20px', color: NMP_CSS_FG3 } }, t('settings.desc')),
        versionMismatch
          ? h(
              'p',
              { 'data-nmp-setting': 'versionMismatch', role: 'status', style: { margin: 0, fontSize: '12px', lineHeight: '18px', color: NMP_WARNING } },
              (hostVersion === '' ? t('settings.versionHostOld') : t('settings.versionHostOther').split('{host}').join(hostVersion)).split('{version}').join(PLUGIN_VERSION),
            )
          : null,
        updateNote !== '' ? h('p', {
          'data-nmp-setting': 'localUpdateResult', role: 'status',
          style: { margin: 0, fontSize: '12px', lineHeight: '18px', color: update.phase === 'failed' ? NMP_WARNING : NMP_CSS_FG2 },
        }, t(`settings.${updateNote}`)) : null,
        buildNote !== '' && update.phase !== 'checking' && !(update.phase === 'failed' && update.failure === 'restart-required') ? h('div', {
          'data-nmp-setting': 'localBuild', style: { ...NMP_HINT_STYLE, display: 'flex', flexDirection: 'column', gap: '6px' },
        },
          h('div', { role: 'status' }, `${t(`settings.${buildNote}`)}${buildReason === '' ? '' : nmpBracket(t.language(), buildReason)}`),
          build.canApply ? h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '5px' } },
            h('div', { id: 'nmp-local-update-instructions' }, t('settings.localUpdateInstructions')),
            h('button', {
              type: 'button', 'data-nmp-setting': 'applyLocalUpdate', 'aria-describedby': 'nmp-local-update-instructions', disabled: busy,
              style: buttonStyle(busy), onClick: () => void runtime.applyLocalUpdate(build.installedId),
            }, t('settings.localUpdateApply')),
          ) : null,
        ) : null,
      ),
    )

    if (configState.ready !== true) {
      rows.push(h('div', { role: 'status', 'aria-live': 'polite', style: { ...CARD_STYLE, fontSize: '13px', color: NMP_CSS_FG3 } }, t('settings.loading')))
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '720px' } }, rows)
    }

    if (configState.hostError !== '') {
      rows.push(
        h(
          'div',
          { role: 'alert', style: { ...CARD_STYLE, gap: '4px', border: `1px solid ${NMP_DANGER}`, fontSize: '13px', color: NMP_DANGER } },
          h('div', null, t('settings.hostUnavailable')),
          h('div', { 'data-nmp-setting': 'hostError', style: { fontSize: '12px' } }, nmpCodeLabel(t, 'reason', configState.hostError)),
        ),
      )
    }

    // Ledger recovery reports its outcome next to the recovery controls.
    const canUndoMessage = message !== null && message.ok === true && message.undo !== null &&
      (message.revision === undefined || configState.revision === message.revision)
    if (message !== null && message.scope !== 'ledger') {
      rows.push(
        h(
          'div',
          {
            role: 'status',
            'data-nmp-setting': 'message',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              padding: '8px 12px',
              borderRadius: '8px',
              fontSize: '13px',
              border: `1px solid ${message.ok ? NMP_CSS_BD : NMP_DANGER}`,
              color: message.ok ? NMP_CSS_FG2 : NMP_DANGER,
            },
          },
          h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, message.text),
          canUndoMessage
            ? h(
                'button',
                { type: 'button', 'data-nmp-setting': 'undo', disabled: busy, onClick: undoLast, style: { ...buttonStyle(busy), height: '26px', flex: 'none' } },
                t('settings.undo'),
              )
            : message.ok === false && message.retry
              ? h(
                  'button',
                  {
                    type: 'button',
                    'data-nmp-setting': 'retrySave',
                    disabled: busy,
                    onClick: () => void save(message.retry.patch, message.retry.successKey, message.retry.options),
                    style: { ...buttonStyle(busy), height: '26px', flex: 'none', border: `1px solid ${NMP_ACCENT}`, color: NMP_ACCENT },
                  },
                  t('ghost.retry'),
                )
              : null,
        ),
      )
    }

    // ── Card 1: basics ──────────────────────────────────────────────────────
    const enabled = config.enabled === true
    const autoPredict = config.manualOnly !== true
    const showButton = config.showPredictButton !== false
    const requireInputFocus = config.requireInputFocus === true
    const sendOnTab = config.sendOnTab === true
    const isDefaultShortcut = (parseShortcut(config.predictShortcut) === null ? DEFAULT_PREDICT_SHORTCUT : config.predictShortcut) === DEFAULT_PREDICT_SHORTCUT

    rows.push(
      h(
        'div',
        { style: CARD_STYLE },
        row(
          'enabled',
          t('settings.enabled'),
          nmpSwitch(h, { name: 'enabled', checked: enabled, disabled: busy, label: t('settings.enabled'), onClick: () => toggle('enabled', !enabled, enabled ? 'settings.savedOff' : 'settings.savedOn') }),
          { first: true, strong: true, note: h(NmpLiveStateNote, { enabled, autoPredict, tk }) },
        ),
        row(
          'autoPredict',
          t('settings.autoPredict'),
          // The stored field is `manualOnly`; the switch shows its positive form.
          nmpSwitch(h, { name: 'manualOnly', checked: autoPredict, disabled: busy || !enabled, label: t('settings.autoPredict'), onClick: () => toggle('manualOnly', autoPredict, autoPredict ? 'settings.savedManual' : 'settings.savedAuto') }),
          { dim: !enabled },
        ),
        row(
          'predictButton',
          t('settings.predictButton'),
          nmpSwitch(h, { name: 'showPredictButton', checked: showButton, disabled: busy || !enabled, label: t('settings.predictButton'), onClick: () => toggle('showPredictButton', !showButton, 'settings.saved') }),
          { dim: !enabled },
        ),
        row(
          'requireInputFocus',
          t('settings.requireInputFocus'),
          nmpSwitch(h, { name: 'requireInputFocus', checked: requireInputFocus, disabled: busy || !enabled, label: t('settings.requireInputFocus'), onClick: () => toggle('requireInputFocus', !requireInputFocus, 'settings.saved') }),
          { dim: !enabled },
        ),
        row(
          'sendOnTab',
          t('settings.sendOnTab'),
          nmpSwitch(h, { name: 'sendOnTab', checked: sendOnTab, disabled: busy || !enabled,
            label: t('settings.sendOnTab'), onClick: () => {
              if (sendOnTab) toggle('sendOnTab', false, 'settings.saved')
              else setConfirmSend(true)
            } }),
          { dim: !enabled, note: sendOnTab ? t('settings.sendOnTabWarning') : '' },
        ),
        confirmSend && !sendOnTab && enabled ? h('div', {
          'data-nmp-setting': 'sendOnTabConfirm',
          role: 'alertdialog',
          'aria-label': t('settings.sendOnTab'),
          onKeyDown: (event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setConfirmSend(false)
            }
          },
          style: { padding: '10px 12px', borderRadius: '8px', border: `1px solid ${NMP_DANGER}`, fontSize: '12px', lineHeight: '18px' },
        },
          h('div', { role: 'alert' }, t('settings.sendOnTabWarning')),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' } },
            h('button', { type: 'button', 'data-nmp-setting': 'sendOnTabCancel', disabled: busy, onClick: () => setConfirmSend(false), style: buttonStyle(busy) }, t('settings.cancel')),
            h('button', { type: 'button', 'data-nmp-setting': 'sendOnTabEnable', disabled: busy, onClick: () => {
              setConfirmSend(false)
              toggle('sendOnTab', true, 'settings.saved')
            }, style: { ...buttonStyle(busy), border: `1px solid ${NMP_DANGER}`, color: NMP_DANGER } }, t('settings.sendOnTabEnable')),
          ),
        ) : null,
        row(
          'shortcut',
          t('settings.shortcut'),
          h(
            'div',
            { style: nmpRowStyle('8px', { flex: 'none' }) },
            !recording && !isDefaultShortcut
              ? h(
                  'button',
                  {
                    type: 'button',
                    'data-nmp-setting': 'shortcutReset',
                    disabled: busy || !enabled,
                    onClick: () => toggle('predictShortcut', DEFAULT_PREDICT_SHORTCUT, 'settings.shortcutSaved'),
                    style: { ...buttonStyle(busy || !enabled), border: 'none', background: 'transparent', color: NMP_CSS_FG3, padding: '0 4px' },
                  },
                  t('settings.shortcutReset'),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                'data-nmp-setting': 'predictShortcut',
                'aria-label': `${t('settings.shortcut')}: ${keyLabel}`,
                disabled: busy || !enabled,
                onClick: () => setRecording(!recording),
                style: {
                  ...buttonStyle(busy || !enabled),
                  minWidth: '96px',
                  fontFamily: recording ? 'inherit' : NMP_MONO,
                  border: `1px solid ${recording ? NMP_ACCENT : NMP_CSS_BD}`,
                  color: recording ? NMP_ACCENT : NMP_CSS_FG1,
                },
              },
              recording ? t('settings.shortcutPress') : keyLabel,
            ),
          ),
          { dim: !enabled, note: recording ? t('settings.shortcutRecording') : '', noteColor: NMP_ACCENT },
        ),
        row(
          'language',
          t('settings.language'),
          h(
            'select',
            {
              'data-nmp-setting': 'language',
              'aria-label': t('settings.language'),
              style: { ...FIELD_STYLE, width: '168px', flex: 'none' },
              value: languageSetting,
              disabled: busy,
              onChange: (event) => changeLanguage(event.target.value),
            },
            h('option', { value: LANGUAGE_AUTO }, t('settings.languageAuto')),
            // Each language under its own name, whatever language the page is in.
            LANGUAGE_IDS.map((id) => h('option', { key: id, value: id, lang: id }, NMP_LANGUAGE_NAMES[id])),
          ),
        ),
        // Key legend: everything the keyboard does, in one line.
        h(
          'div',
          {
            'data-nmp-setting': 'keys',
            style: { ...NMP_HINT_STYLE, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 14px', paddingTop: '12px', borderTop: NMP_DIVIDER },
          },
          sendOnTab ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            kbd('Tab', 'k1'), t('settings.keySend')) : null,
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            sendOnTab ? null : kbd('Tab', 'k1'), kbd('→', 'k2'), t('settings.keyAdopt')),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            kbd(formatPartialShortcut(), 'k2p'), t('settings.keyPartial')),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, kbd('Esc', 'k3'), t('settings.keyHide')),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, kbd(keyLabel, 'k4'), t('settings.keyPredict')),
          parseShortcut(config.predictShortcut)?.shift !== true
            ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, kbd(`Shift+${keyLabel}`, 'k5'), t('settings.keyPrev'))
            : null,
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, kbd(formatDeckShortcut(), 'k6'), t('settings.keyDeck')),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, kbd(formatDirectDigitShortcut(), 'k7'), t('settings.keyPick')),
        ),
        (() => {
          const toggleBtn = h('div', { style: nmpRowStyle('8px') },
            h('button', {
              type: 'button',
              'data-nmp-setting': 'sandboxToggle',
              'aria-expanded': sandboxOpen,
              onClick: () => setSandboxOpen((v) => !v),
              style: { ...buttonStyle(false), height: '24px', padding: '0 10px', fontSize: '12px' },
            }, `${sandboxOpen ? '▾' : '▸'} ${t('settings.sandboxToggle')}`),
          )
          if (!sandboxOpen) {
            return h('div', { 'data-nmp-sandbox': '', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } }, toggleBtn)
          }
          const samples = t('settings.sandboxSamples').split('|').map((s) => s.trim()).filter(Boolean)
          const activeSample = samples.length > 0 ? samples[sandboxIdx % samples.length] : ''
          const matchingIdx = sandboxDraft !== '' && !sandboxHidden
            ? samples.findIndex((s) => nmpPrefixMatches(s, sandboxDraft))
            : -1
          const shownCand = sandboxHidden
            ? ''
            : sandboxDraft === ''
              ? activeSample
              : matchingIdx >= 0
                ? samples[matchingIdx]
                : ''
          const ghostTail = shownCand !== '' && sandboxDraft.length <= shownCand.length
            ? shownCand.slice(sandboxDraft.length)
            : ''
          const parsedSc = parseShortcut(config.predictShortcut)
          const revSc = parsedSc && !parsedSc.shift ? { ...parsedSc, shift: true } : null
          const onSandboxKeyDown = (event) => {
            if (event.nativeEvent?.isComposing) return
            if (eventMatchesShortcut(event, parsedSc)) {
              event.preventDefault()
              if (sandboxHidden) {
                setSandboxHidden(false)
                setSandboxStatus('')
              } else if (samples.length > 1) {
                setSandboxIdx((i) => (i + 1) % samples.length)
                setSandboxStatus('')
              }
              return
            }
            if (revSc && eventMatchesShortcut(event, revSc) && samples.length > 1) {
              event.preventDefault()
              setSandboxHidden(false)
              setSandboxIdx((i) => (i - 1 + samples.length) % samples.length)
              setSandboxStatus('')
              return
            }
            if (event.key === 'Escape' && !sandboxHidden) {
              event.preventDefault()
              setSandboxHidden(true)
              setSandboxStatus(tk('settings.sandboxDismissed'))
              return
            }
            if (event.key === 'Tab' && shownCand !== '' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
              event.preventDefault()
              setSandboxDraft(shownCand)
              setSandboxStatus(t(sendOnTab && sandboxDraft === '' ? 'settings.sandboxSendStatus' : 'settings.sandboxDraftStatus'))
              return
            }
            if (event.key === 'ArrowRight' && ghostTail !== '') {
              const isPartial = (event.ctrlKey && !event.altKey && !event.metaKey) || (event.altKey && !event.ctrlKey && !event.metaKey)
              if (isPartial) {
                event.preventDefault()
                const chunk = nmpNextPartialChunk(ghostTail)
                if (chunk !== '') {
                  setSandboxDraft(sandboxDraft + chunk)
                  setSandboxStatus(t('settings.sandboxDraftStatus'))
                }
              } else if (!event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
                event.preventDefault()
                setSandboxDraft(shownCand)
                setSandboxStatus(t('settings.sandboxDraftStatus'))
              }
            }
          }
          return h(
            'div',
            { 'data-nmp-sandbox': '', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
            toggleBtn,
            h('div', {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                padding: '10px',
                borderRadius: '8px',
                border: NMP_BD1,
                background: NMP_CSS_BG1,
              },
            },
                h('div', { style: { ...NMP_HINT_STYLE, fontSize: '11px' } },
                  t('settings.sandboxHint').split('{partial}').join(formatPartialShortcut()).split('{key}').join(keyLabel),
                ),
                h('div', { style: { position: 'relative', display: 'flex', alignItems: 'center', gap: '6px' } },
                  h('div', { style: { position: 'relative', flex: 1, minWidth: 0 } },
                    ghostTail !== ''
                      ? h('div', {
                          'aria-hidden': 'true',
                          'data-nmp-sandbox-ghost': '',
                          style: {
                            position: 'absolute',
                            inset: 0,
                            display: 'flex',
                            alignItems: 'center',
                            padding: '0 10px',
                            fontSize: '13px',
                            color: NMP_CSS_CAP,
                            whiteSpace: 'pre',
                            overflow: 'hidden',
                            pointerEvents: 'none',
                          },
                        },
                        h('span', { style: { visibility: 'hidden' } }, sandboxDraft),
                        h('span', null, ghostTail),
                      )
                      : null,
                    h('input', {
                      type: 'text',
                      'data-nmp-sandbox-input': '',
                      'aria-label': t('settings.sandboxToggle'),
                      value: sandboxDraft,
                      onChange: (event) => {
                        setSandboxDraft(event.target.value)
                        setSandboxHidden(false)
                        setSandboxStatus('')
                      },
                      onKeyDown: onSandboxKeyDown,
                      style: { ...FIELD_STYLE, position: 'relative', background: 'transparent', fontSize: '13px' },
                    }),
                  ),
                  h('button', {
                    type: 'button',
                    'data-nmp-sandbox-reset': '',
                    onClick: () => {
                      setSandboxDraft('')
                      setSandboxHidden(false)
                      setSandboxIdx(0)
                      setSandboxStatus('')
                    },
                    style: { ...buttonStyle(false), height: '34px', fontSize: '12px', flex: 'none' },
                  }, t('settings.sandboxReset')),
                ),
                sandboxStatus !== ''
                  ? h('div', { 'data-nmp-sandbox-status': '', role: 'status', style: { ...NMP_HINT_STYLE, fontSize: '11px', color: NMP_ACCENT } }, sandboxStatus)
                  : null,
              ),
          )
        })(),
      ),
    )

    // ── Card 2: one-click modes ─────────────────────────────────────────────
    const presetFacts = (id) => {
      const values = PRESETS[id]
      return [
        t(values.manualOnly ? 'preset.fact.manual' : 'preset.fact.auto'),
        t(values.modelMode === 'fixed' ? 'preset.fact.fixed' : 'preset.fact.session'),
        t('preset.fact.context').split('{n}').join(String(values.contextMessages)),
        t('preset.fact.daily').split('{n}').join(nmpNumber(values.dailyRequestLimit)),
      ].join(t('preset.fact.separator'))
    }
    rows.push(
      h(
        'div',
        { 'data-nmp-setting': 'presets', style: CARD_STYLE },
        h(
          'div',
          null,
          h('div', { style: { ...NMP_TITLE_STYLE, display: 'flex', alignItems: 'center' } }, t('preset.title'), help('presets', undefined, t('preset.title'))),
          h(
            'div',
            { 'data-nmp-setting': 'presetNow', style: NMP_HINT_STYLE },
            activePreset === '' ? t('preset.custom') : `${t('preset.current')}${t(`preset.${activePreset}.name`)}`,
          ),
        ),
        h(
          'div',
          { role: 'group', 'aria-label': t('preset.title'), style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '10px' } },
          PRESET_IDS.map((id) => {
            const active = id === activePreset
            return h(
              'button',
              {
                key: id,
                type: 'button',
                'data-nmp-preset': id,
                'aria-pressed': active,
                disabled: busy,
                onClick: () => applyPreset(id),
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'stretch',
                  gap: '4px',
                  minWidth: 0,
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: `1px solid ${active ? NMP_ACCENT : NMP_CSS_BD}`,
                  boxShadow: active ? `inset 0 0 0 1px ${NMP_ACCENT}` : 'none',
                  background: NMP_CSS_BG1,
                  color: NMP_CSS_FG1,
                  fontFamily: 'inherit',
                  textAlign: 'start',
                  cursor: busy ? 'default' : active ? 'default' : 'pointer',
                  opacity: busy ? 0.6 : 1,
                },
              },
              h(
                'span',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                h(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '13px', lineHeight: '20px', fontWeight: 600 } },
                  t(`preset.${id}.name`),
                  id === RECOMMENDED_PRESET
                    ? h('span', { style: { padding: '0 5px', borderRadius: '4px', background: NMP_ACCENT, color: '#ffffff', fontSize: '10px', lineHeight: '16px', fontWeight: 600 } }, t('preset.recommended'))
                    : null,
                ),
                active ? h('span', { style: { fontSize: '11px', lineHeight: '18px', color: NMP_ACCENT, whiteSpace: 'nowrap' } }, t('preset.inUse')) : null,
              ),
              h('span', { style: { ...NMP_HINT_STYLE, color: NMP_CSS_FG2 } }, tk(`preset.${id}.desc`)),
              h('span', { style: NMP_HINT_STYLE }, presetFacts(id)),
            )
          }),
        ),
      ),
    )

    // ── Card 3: where suggestions come from ─────────────────────────────────
    const multi = config.multiCandidates !== false
    const habits = config.habitSuggestions !== false

    // Pinned phrases: a local draft of the whole list, written with one Save.
    const savedPinned = Array.isArray(config.pinnedPhrases) ? config.pinnedPhrases : []
    const pinnedList = pinnedDraft === null ? savedPinned : pinnedDraft
    const pinnedDirty = pinnedDraft !== null && (pinnedDraft.length !== savedPinned.length || pinnedDraft.some((text, index) => text !== savedPinned[index]))
    const pinnedProblemText = (problem) => {
      if (problem === 'empty') return t('settings.pinnedErrorEmpty')
      if (problem === 'too-long' || problem === 'too-many-bytes') return t('settings.pinnedErrorLong').split('{n}').join(String(PINNED_PHRASE_MAX_GRAPHEMES))
      if (problem === 'command') return t('settings.pinnedErrorCommand')
      if (problem === 'duplicate') return t('settings.pinnedErrorDuplicate')
      return t('settings.pinnedErrorInvalid')
    }
    const setPinnedIfChanged = (next) => {
      const sameAsSaved = next.length === savedPinned.length && next.every((item, idx) => item === savedPinned[idx])
      setPinnedDraft(sameAsSaved ? null : next)
    }
    const addPinned = () => {
      if (busy) return
      const text = pinnedText.trim()
      if (pinnedList.length >= PINNED_PHRASES_MAX) {
        setPinnedError(t('settings.pinnedErrorFull').split('{n}').join(String(PINNED_PHRASES_MAX)))
        return
      }
      const problem = pinnedPhraseProblem(text, pinnedList)
      if (problem !== '') {
        setPinnedError(pinnedProblemText(problem))
        return
      }
      setPinnedIfChanged([...pinnedList, text])
      setPinnedText('')
      setPinnedError('')
    }
    const movePinned = (index, delta) => {
      const target = Math.max(0, Math.min(pinnedList.length - 1, index + delta))
      if (busy || target === index) return
      if (editingPinnedIdx >= 0) {
        setEditingPinnedIdx(-1)
        setEditingPinnedText('')
      }
      const next = [...pinnedList]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      setPinnedIfChanged(next)
    }
    const removePinned = (index) => {
      if (busy) return
      if (editingPinnedIdx === index) {
        setEditingPinnedIdx(-1)
        setEditingPinnedText('')
      } else if (editingPinnedIdx > index) {
        setEditingPinnedIdx(editingPinnedIdx - 1)
      }
      setPinnedIfChanged(pinnedList.filter((_, position) => position !== index))
      setPinnedError('')
    }
    const startEditPinned = (index) => {
      if (busy || index < 0 || index >= pinnedList.length) return
      setEditingPinnedIdx(index)
      setEditingPinnedText(pinnedList[index])
      setPinnedError('')
    }
    const cancelEditPinned = () => {
      setEditingPinnedIdx(-1)
      setEditingPinnedText('')
      setPinnedError('')
    }
    const commitEditPinned = () => {
      if (busy || editingPinnedIdx < 0 || editingPinnedIdx >= pinnedList.length) return
      const trimmed = editingPinnedText.trim()
      if (trimmed === pinnedList[editingPinnedIdx]) {
        cancelEditPinned()
        return
      }
      const others = pinnedList.filter((_, i) => i !== editingPinnedIdx)
      const problem = pinnedPhraseProblem(trimmed, others)
      if (problem !== '') {
        setPinnedError(pinnedProblemText(problem))
        return
      }
      const next = [...pinnedList]
      next[editingPinnedIdx] = trimmed
      setPinnedIfChanged(next)
      setEditingPinnedIdx(-1)
      setEditingPinnedText('')
      setPinnedError('')
    }
    const applyStarterPack = (itemsKey) => {
      if (busy) return
      const items = t(itemsKey).split('|').map((l) => l.trim()).filter((l) => l !== '')
      if (items.length === 0) return
      const next = [...pinnedList]
      let firstProblem = ''
      for (const line of items) {
        if (next.length >= PINNED_PHRASES_MAX) {
          if (firstProblem === '') firstProblem = t('settings.pinnedErrorFull').split('{n}').join(String(PINNED_PHRASES_MAX))
          break
        }
        const problem = pinnedPhraseProblem(line, next)
        if (problem !== '') {
          if (problem !== 'duplicate' && firstProblem === '') firstProblem = pinnedProblemText(problem)
          continue
        }
        next.push(line)
      }
      if (next.length !== pinnedList.length) setPinnedIfChanged(next)
      setPinnedError(firstProblem)
    }
    const pastePinnedLines = (event) => {
      if (busy) return
      const raw = event?.clipboardData?.getData?.('text')
      if (typeof raw !== 'string') return
      const trimmedRaw = raw.trim()
      const looksJson = trimmedRaw.startsWith('[') || /^\{(?:\s*"|\s*\})/u.test(trimmedRaw)
      if (raw.length <= 16384 && !looksJson && !/[\r\n]/u.test(raw)) return
      event.preventDefault()
      const res = validatePinnedImport(raw, pinnedList)
      if (!res.ok) {
        if (res.reason === 'too-long') setPinnedError(t('settings.pinnedErrorLong').split('{n}').join('16384'))
        else if (res.reason === 'bad-json') setPinnedError(t('settings.pinnedImportBadJson'))
        else if (res.reason === 'full') setPinnedError(t('settings.pinnedErrorFull').split('{n}').join(String(PINNED_PHRASES_MAX)))
        else setPinnedError(pinnedProblemText(res.reason))
        return
      }
      if (res.added.length > 0) setPinnedIfChanged([...pinnedList, ...res.added])
      const summaryMsg = t('settings.pinnedImportResult').split('{added}').join(String(res.added.length)).split('{skipped}').join(String(res.skipped))
      setPinnedError('')
      setPinnedImportMsg(summaryMsg)
    }
    const discardPinned = () => {
      setPinnedDraft(null)
      setPinnedText('')
      setPinnedError('')
      setEditingPinnedIdx(-1)
      setEditingPinnedText('')
    }
    const savePinned = () => {
      if (busy) return
      let listToSave = [...pinnedList]
      const pendingInput = pinnedText.trim()
      if (pendingInput !== '') {
        if (listToSave.length >= PINNED_PHRASES_MAX) {
          setPinnedError(t('settings.pinnedErrorFull').split('{n}').join(String(PINNED_PHRASES_MAX)))
          return
        }
        const problem = pinnedPhraseProblem(pendingInput, listToSave)
        if (problem !== '') {
          setPinnedError(pinnedProblemText(problem))
          return
        }
        listToSave.push(pendingInput)
      }
      const changed = listToSave.length !== savedPinned.length || listToSave.some((text, index) => text !== savedPinned[index])
      if (!changed) return
      void save({ pinnedPhrases: listToSave }, 'settings.pinnedSaved', {
        withUndo: true,
        onSuccess: () => {
          setPinnedDraft(null)
          setPinnedText('')
          setPinnedError('')
          setEditingPinnedIdx(-1)
          setEditingPinnedText('')
        },
      })
    }
    const pinnedButton = (attribute, index, glyph, label, disabled, onClick) =>
      h(
        'button',
        {
          type: 'button',
          [attribute]: String(index),
          title: label,
          'aria-label': label,
          disabled,
          onClick,
          style: { ...buttonStyle(disabled), height: '26px', minWidth: '26px', padding: '0 6px', flex: 'none' },
        },
        glyph,
      )
    const pinnedBlock = h(
      'div',
      { key: 'pinned', 'data-nmp-setting': 'pinned', style: nmpColStyle('8px') },
      row(
        'pinned',
        t('settings.pinned'),
        h('span', { 'data-nmp-setting': 'pinnedCount', style: { ...NMP_HINT_STYLE, flex: 'none' } }, `${pinnedList.length} / ${PINNED_PHRASES_MAX}`),
        {
          note: t('settings.pinnedNote').split('{max}').join(String(PINNED_PHRASES_MAX)).split('{n}').join(String(PINNED_PHRASE_MAX_GRAPHEMES)),
        },
      ),
      h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('input', {
          type: 'text',
          'data-nmp-setting': 'pinnedInput',
          'aria-label': t('settings.pinned'),
          'aria-invalid': pinnedError !== '' || undefined,
          'aria-describedby': pinnedError !== '' ? 'nmp-pinned-error' : undefined,
          placeholder: t('settings.pinnedPlaceholder'),
          style: { ...FIELD_STYLE, border: `1px solid ${pinnedError !== '' ? NMP_DANGER : NMP_CSS_BD}` },
          value: pinnedText,
          maxLength: 200,
          disabled: busy,
          onChange: (event) => {
            setPinnedText(event.target.value)
            if (pinnedError !== '') setPinnedError('')
          },
          onPaste: pastePinnedLines,
          onKeyDown: (event) => {
            // Enter that confirms an input-method composition is not "add".
            if (event.key === 'Enter' && event.isComposing !== true && event.nativeEvent?.isComposing !== true && event.keyCode !== 229) addPinned()
          },
        }),
        h(
          'button',
          { type: 'button', 'data-nmp-setting': 'pinnedAdd', disabled: busy || pinnedList.length >= PINNED_PHRASES_MAX, onClick: addPinned, style: { ...buttonStyle(busy || pinnedList.length >= PINNED_PHRASES_MAX), height: '34px', flex: 'none' } },
          t('settings.pinnedAdd'),
        ),
      ),
      h(
        'div',
        { 'data-nmp-setting': 'pinnedMacros', style: nmpRowStyle('6px', { flexWrap: 'wrap' }) },
        h('span', { style: { ...NMP_HINT_STYLE, fontSize: '11px' } }, t('settings.pinnedMacroHint')),
        ['{cmd}', '{file}', '{error}'].map((token) =>
          h('button', {
            key: token,
            type: 'button',
            'data-nmp-macro': token,
            disabled: busy,
            onClick: () => setPinnedText((prev) => `${prev}${prev && !/\s$/u.test(prev) ? ' ' : ''}${token}`),
            style: {
              ...buttonStyle(busy),
              height: '22px',
              padding: '0 7px',
              fontSize: '11px',
              borderRadius: '999px',
              fontFamily: NMP_MONO,
            },
          }, `+ ${token}`),
        ),
      ),
      h(
        'div',
        { 'data-nmp-setting': 'pinnedPacks', style: nmpRowStyle('6px', { flexWrap: 'wrap' }) },
        h('span', { style: { ...NMP_HINT_STYLE, fontSize: '11px' } }, t('settings.pinnedPacksLabel')),
        h('button', {
          type: 'button',
          'data-nmp-starter-pack': 'dev',
          disabled: busy || pinnedList.length >= PINNED_PHRASES_MAX,
          onClick: () => applyStarterPack('settings.pinnedPackDevItems'),
          style: { ...buttonStyle(busy || pinnedList.length >= PINNED_PHRASES_MAX), height: '22px', padding: '0 8px', fontSize: '11px', borderRadius: '999px' },
        }, t('settings.pinnedPackDev')),
        h('button', {
          type: 'button',
          'data-nmp-starter-pack': 'review',
          disabled: busy || pinnedList.length >= PINNED_PHRASES_MAX,
          onClick: () => applyStarterPack('settings.pinnedPackReviewItems'),
          style: { ...buttonStyle(busy || pinnedList.length >= PINNED_PHRASES_MAX), height: '22px', padding: '0 8px', fontSize: '11px', borderRadius: '999px' },
        }, t('settings.pinnedPackReview')),
        h('button', {
          type: 'button',
          'data-nmp-setting': 'macroPreviewToggle',
          'aria-expanded': macroPreviewOpen !== null ? macroPreviewOpen : pinnedText.includes('{'),
          onClick: () => setMacroPreviewOpen((v) => !(v !== null ? v : pinnedText.includes('{'))),
          style: { ...buttonStyle(false), height: '22px', padding: '0 8px', fontSize: '11px', borderRadius: '999px' },
        }, t('settings.macroPreviewToggle')),
        h('button', {
          type: 'button',
          'data-nmp-setting': 'pinnedImportToggle',
          'aria-expanded': pinnedImportOpen,
          disabled: busy,
          onClick: () => { setPinnedImportOpen((v) => !v); setPinnedImportMsg('') },
          style: { ...buttonStyle(busy), height: '22px', padding: '0 8px', fontSize: '11px', borderRadius: '999px', marginInlineStart: 'auto' },
        }, t('settings.pinnedImport')),
        h('button', {
          type: 'button',
          'data-nmp-setting': 'pinnedExport',
          disabled: busy || pinnedList.length === 0,
          onClick: () => {
            const text = JSON.stringify(pinnedList, null, 2)
            const fallbackDownload = () => {
              let url = ''
              try {
                if (typeof Blob === 'function' && typeof URL?.createObjectURL === 'function' && typeof document?.createElement === 'function') {
                  url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
                  const a = document.createElement('a')
                  a.href = url
                  a.download = 'nmp-pinned-phrases.json'
                  document.body?.appendChild?.(a)
                  a.click?.()
                  a.remove?.()
                  setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 10000)
                  if (!mountedRef.current) return
                  setPinnedCopyFailed(false)
                  setPinnedCopied(true)
                  clearTimeout(pinnedCopiedTimerRef.current)
                  pinnedCopiedTimerRef.current = setTimeout(() => { if (mountedRef.current) setPinnedCopied(false) }, 2000)
                  return
                }
              } catch {
                if (url !== '') { try { URL.revokeObjectURL(url) } catch {} }
              }
              if (!mountedRef.current) return
              setPinnedCopied(false)
              setPinnedCopyFailed(true)
              clearTimeout(pinnedCopiedTimerRef.current)
              pinnedCopiedTimerRef.current = setTimeout(() => { if (mountedRef.current) setPinnedCopyFailed(false) }, 2000)
            }
            const write = globalThis.navigator?.clipboard?.writeText
            if (typeof write === 'function') {
              void Promise.resolve().then(() => write.call(globalThis.navigator.clipboard, text)).then(() => {
                if (!mountedRef.current) return
                setPinnedCopyFailed(false)
                setPinnedCopied(true)
                clearTimeout(pinnedCopiedTimerRef.current)
                pinnedCopiedTimerRef.current = setTimeout(() => { if (mountedRef.current) setPinnedCopied(false) }, 2000)
              }).catch(fallbackDownload)
            } else {
              fallbackDownload()
            }
          },
          style: { ...buttonStyle(busy || pinnedList.length === 0), height: '22px', padding: '0 8px', fontSize: '11px', borderRadius: '999px' },
        }, t(pinnedCopied ? 'settings.copied' : pinnedCopyFailed ? 'settings.copyFailed' : 'settings.pinnedExport')),
      ),
      pinnedImportOpen
        ? h('div', {
            'data-nmp-pinned-import': '',
            style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px 10px', borderRadius: '8px', border: NMP_BD1, background: NMP_CSS_BG1 },
          },
          h('div', { style: { ...NMP_HINT_STYLE, fontSize: '11px' } }, t('settings.pinnedImportHint')),
          h('textarea', {
            'data-nmp-pinned-import-input': '',
            'aria-label': t('settings.pinnedImport'),
            'aria-describedby': pinnedImportMsg !== '' ? 'nmp-pinned-import-msg' : undefined,
            rows: 3,
            value: pinnedImportText,
            placeholder: '["npm test", "git diff"]',
            onChange: (e) => { setPinnedImportText(e.target.value); if (pinnedImportMsg !== '') setPinnedImportMsg('') },
            onKeyDown: (e) => {
              if (e.key === 'Escape' && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                e.stopPropagation()
                setPinnedImportOpen(false)
              }
            },
            style: { ...FIELD_STYLE, height: 'auto', minHeight: '60px', padding: '6px 8px', fontSize: '12px', fontFamily: NMP_MONO, resize: 'vertical' },
          }),
          h('div', { style: nmpRowStyle('8px', { justifyContent: 'space-between' }) },
            h('span', { id: 'nmp-pinned-import-msg', role: 'status', 'aria-live': 'polite', style: { fontSize: '11px', color: NMP_CSS_FG2 } }, pinnedImportMsg),
            h('div', { style: nmpRowStyle('6px') },
              pinnedImportText !== ''
                ? h('button', {
                    type: 'button',
                    'data-nmp-pinned-import-clear': '',
                    disabled: busy,
                    onClick: () => { setPinnedImportText(''); setPinnedImportMsg('') },
                    style: { ...buttonStyle(busy), height: '24px', padding: '0 8px', fontSize: '11px' },
                  }, t('settings.discard'))
                : null,
              h('button', {
                type: 'button',
                'data-nmp-pinned-import-apply': '',
                disabled: busy || pinnedImportText.trim() === '',
                onClick: () => {
                  const res = validatePinnedImport(pinnedImportText, pinnedList)
                  if (!res.ok) {
                    setPinnedImportMsg(
                      res.reason === 'bad-json' ? t('settings.pinnedImportBadJson')
                        : res.reason === 'too-long' ? t('settings.pinnedErrorLong').split('{n}').join('16384')
                          : res.reason === 'full' ? t('settings.pinnedErrorFull').split('{n}').join(String(PINNED_PHRASES_MAX))
                            : pinnedProblemText(res.reason),
                    )
                    return
                  }
                  const msg = t('settings.pinnedImportResult').split('{added}').join(String(res.added.length)).split('{skipped}').join(String(res.skipped))
                  if (res.added.length > 0) {
                    void save({ pinnedPhrases: [...pinnedList, ...res.added] }, 'settings.pinnedSaved', {
                      withUndo: true,
                      onSuccess: () => {
                        setPinnedDraft(null)
                        setPinnedImportText('')
                        setPinnedImportMsg(msg)
                        setEditingPinnedIdx(-1)
                        setEditingPinnedText('')
                      },
                    })
                  } else {
                    setPinnedImportMsg(msg)
                  }
                },
                style: { ...buttonStyle(busy || pinnedImportText.trim() === ''), height: '24px', padding: '0 10px', fontSize: '11px' },
              }, t('settings.pinnedImport')),
            ),
          ),
        )
        : null,
      (macroPreviewOpen !== null ? macroPreviewOpen : pinnedText.includes('{'))
        ? (() => {
            const samples = { cmd: macroSampleCmd, file: macroSampleFile, error: macroSampleError }
            const targets = []
            if (pinnedText.trim().includes('{')) targets.push(pinnedText.trim())
            for (const item of pinnedList) {
              if (item.includes('{') && !targets.includes(item)) targets.push(item)
            }
            return h(
              'div',
              {
                'data-nmp-macro-preview': '',
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: NMP_BD1,
                  background: NMP_CSS_BG1,
                },
              },
              h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' } },
                h('input', { type: 'text', 'data-nmp-macro-sample': 'cmd', 'aria-label': '{cmd}', value: macroSampleCmd, placeholder: 'npm test', onChange: (e) => setMacroSampleCmd(e.target.value), style: { ...FIELD_STYLE, height: '26px', fontSize: '11px' } }),
                h('input', { type: 'text', 'data-nmp-macro-sample': 'file', 'aria-label': '{file}', value: macroSampleFile, placeholder: 'src/app.ts', onChange: (e) => setMacroSampleFile(e.target.value), style: { ...FIELD_STYLE, height: '26px', fontSize: '11px' } }),
                h('input', { type: 'text', 'data-nmp-macro-sample': 'error', 'aria-label': '{error}', value: macroSampleError, placeholder: 'TS2322', onChange: (e) => setMacroSampleError(e.target.value), style: { ...FIELD_STYLE, height: '26px', fontSize: '11px' } }),
              ),
              targets.slice(0, 5).map((tpl, idx) => {
                const pv = previewPinnedMacro(tpl, samples, config.maxSuggestionGraphemes)
                return h('div', { key: `${idx}:${tpl}`, style: { display: 'flex', flexDirection: 'column', gap: '2px', fontSize: '11px', color: NMP_CSS_FG2 } },
                  h('div', { style: { overflowWrap: 'anywhere' } }, `→ ${pv.expanded}`),
                  pv.unknownTokens.length > 0
                    ? h('div', { style: { color: NMP_DANGER } }, t('settings.macroPreviewUnknown').split('{tokens}').join(pv.unknownTokens.join(', ')))
                    : null,
                  pv.tooLong
                    ? h('div', { style: { color: NMP_WARNING } }, t('settings.macroPreviewTooLong').split('{n}').join(String(pv.length)).split('{max}').join(String(config.maxSuggestionGraphemes)))
                    : null,
                )
              }),
            )
          })()
        : null,
      pinnedError !== '' ? h('div', { id: 'nmp-pinned-error', 'data-nmp-setting': 'pinnedError', role: 'alert', style: { ...NMP_HINT_STYLE, color: NMP_DANGER } }, pinnedError) : null,
      !pinnedImportOpen && pinnedImportMsg !== '' ? h('div', { 'data-nmp-setting': 'pinnedImportMsg', role: 'status', style: { ...NMP_HINT_STYLE, color: NMP_CSS_FG2 } }, pinnedImportMsg) : null,
      pinnedList.length === 0
        ? h('div', { 'data-nmp-setting': 'pinnedEmpty', style: NMP_HINT_STYLE }, t('settings.pinnedEmpty'))
        : h(
            'div',
            { 'data-nmp-setting': 'pinnedList', role: 'list', style: nmpColStyle('4px') },
            pinnedList.map((text, index) =>
              h(
                'div',
                { key: `${index}:${text}`, role: 'listitem', 'data-nmp-pinned-row': String(index), style: nmpRowStyle('6px') },
                editingPinnedIdx === index
                  ? h('input', {
                      type: 'text',
                      'data-nmp-pinned-edit': String(index),
                      'aria-label': t('settings.pinned'),
                      autoFocus: true,
                      maxLength: 200,
                      disabled: busy,
                      value: editingPinnedText,
                      style: { ...FIELD_STYLE, height: '28px', flex: 1, minWidth: 0 },
                      onChange: (event) => {
                        setEditingPinnedText(event.target.value)
                        if (pinnedError !== '') setPinnedError('')
                      },
                      onBlur: commitEditPinned,
                      onKeyDown: (event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          event.stopPropagation()
                          cancelEditPinned()
                        } else if (event.key === 'Enter' && event.isComposing !== true && event.nativeEvent?.isComposing !== true && event.keyCode !== 229) {
                          event.preventDefault()
                          commitEditPinned()
                        }
                      },
                    })
                  : h('span', {
                      'data-nmp-pinned-text': String(index),
                      role: 'button',
                      tabIndex: busy ? -1 : 0,
                      onClick: () => startEditPinned(index),
                      onKeyDown: (event) => {
                        if (!busy && (event.key === 'Enter' || event.key === ' ')) {
                          event.preventDefault()
                          startEditPinned(index)
                        }
                      },
                      style: { flex: 1, minWidth: 0, fontSize: '13px', lineHeight: '20px', color: NMP_CSS_FG1, overflowWrap: 'anywhere', cursor: busy ? 'default' : 'text', display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' },
                    },
                      text,
                      /\{(?:cmd|file|error)\}/u.test(text)
                        ? h('span', {
                            'data-nmp-macro-pill': String(index),
                            style: { fontSize: '10px', lineHeight: '14px', padding: '0 4px', borderRadius: '4px', border: NMP_BD1, color: NMP_CSS_FG3, fontFamily: NMP_MONO },
                          }, '{}')
                        : null,
                    ),
                pinnedButton('data-nmp-pinned-up', index, '↑', t('settings.pinnedUp'), busy || index === 0, (e) => movePinned(index, e?.shiftKey ? -pinnedList.length : -1)),
                pinnedButton('data-nmp-pinned-down', index, '↓', t('settings.pinnedDown'), busy || index === pinnedList.length - 1, (e) => movePinned(index, e?.shiftKey ? pinnedList.length : 1)),
                pinnedButton('data-nmp-pinned-remove', index, '×', t('settings.pinnedRemove'), busy, () => removePinned(index)),
              ),
            ),
          ),
      (pinnedDirty || (pinnedText.trim() !== '' && pinnedList.length < PINNED_PHRASES_MAX))
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' } },
            h('span', { 'data-nmp-setting': 'pinnedDirty', style: { ...NMP_HINT_STYLE, marginInlineEnd: 'auto' } }, t('settings.unsaved')),
            h('button', { type: 'button', 'data-nmp-setting': 'pinnedDiscard', disabled: busy, onClick: discardPinned, style: buttonStyle(busy) }, t('settings.discard')),
            h(
              'button',
              { type: 'button', 'data-nmp-setting': 'pinnedSave', disabled: busy, onClick: savePinned, style: { ...buttonStyle(busy), border: `1px solid ${NMP_ACCENT}`, color: NMP_ACCENT } },
              t('settings.save'),
            ),
          )
        : null,
    )

    rows.push(
      h(
        'div',
        { style: CARD_STYLE },
        h('div', { style: NMP_TITLE_STYLE }, t('settings.sourcesTitle')),
        row(
          'habits',
          t('settings.habits'),
          nmpSwitch(h, { name: 'habitSuggestions', checked: habits, disabled: busy || !enabled, label: t('settings.habits'), onClick: () => toggle('habitSuggestions', !habits, 'settings.saved') }),
          { first: true, dim: !enabled },
        ),
        // Independent of the switch above: the user's own list.
        pinnedBlock,
        row(
          'multi',
          t('settings.multi'),
          nmpSwitch(h, { name: 'multiCandidates', checked: multi, disabled: busy || !enabled, label: t('settings.multi'), onClick: () => toggle('multiCandidates', !multi, 'settings.saved') }),
          { dim: !enabled },
        ),
      ),
    )

    // ── Card 4: which model predicts ────────────────────────────────────────
    const route = configState.route
    const routeLabels = {
      session: 'settings.routeSession',
      default: 'settings.routeDefault',
      fixed: 'settings.routeFixed',
      'fallback-session': 'settings.routeFallbackSession',
    }
    const fixedMode = pendingRoute.modelMode === 'fixed'
    const fixedTest = config.modelMode === 'fixed' && config.provider === 'fixed-test'
    let routeNow
    if (route !== null && route !== undefined && route.error !== undefined) {
      routeNow = h('div', { style: { fontSize: '12px', color: NMP_DANGER } }, `${t('settings.routeError')}${nmpCodeLabel(t, 'reason', route.error)}`)
    } else if (route === null || route === undefined) {
      routeNow = h('div', { style: NMP_HINT_STYLE }, fixedTest ? t('settings.routeFixedTest') : t('settings.routeUnknown'))
    } else {
      routeNow = h(
        'div',
        { style: route.source === 'fallback-session' ? { ...NMP_HINT_STYLE, color: NMP_WARNING } : NMP_HINT_STYLE },
        `${t(routeLabels[route.source] ?? 'settings.routeFixed')}${route.provider} / ${route.model}${route.reasoningEffort ? `${t('settings.routeEffortInline')}${route.reasoningEffort}` : ''}`,
      )
    }
    const routeField = (name, label, value, setter, placeholder, maxLen, align) => {
      const inputId = `nmp-route-${name}`
      return h(
        'div',
        { style: NMP_LABEL_STYLE },
        h('div', { style: { display: 'flex', alignItems: 'center' } }, h('label', { htmlFor: inputId }, label), help(name, align, typeof label === 'string' ? label : '')),
        h('input', {
          id: inputId,
          type: 'text',
          'data-nmp-setting': name,
          style: FIELD_STYLE,
          value,
          placeholder,
          maxLength: maxLen,
          disabled: busy,
          onChange: (event) => {
            setter(event.target.value)
            cancelRouteTest()
          },
          onKeyDown: onEnter(saveRoute),
        }),
      )
    }
    rows.push(
      h(
        'div',
        { style: CARD_STYLE },
        h(
          'div',
          null,
          h('div', { style: { ...NMP_TITLE_STYLE, display: 'flex', alignItems: 'center' } }, t('settings.routeTitle'), help('modelMode', undefined, t('settings.routeTitle'))),
          routeNow,
        ),
        h(
          'select',
          {
            'data-nmp-setting': 'modelMode',
            'aria-label': t('settings.routeTitle'),
            style: FIELD_STYLE,
            value: pendingRoute.modelMode,
            disabled: busy,
            onChange: (event) => {
              cancelRouteTest()
              changeModelMode(event.target.value)
            },
          },
          h('option', { value: 'fixed' }, t('settings.routeModeFixed')),
          h('option', { value: 'session' }, t('settings.routeModeSession')),
        ),
        fixedMode
          ? h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px' } },
              routeField('provider', t('settings.routeProvider'), providerText === null ? config.provider : providerText, setProviderText, RECOMMENDED_ROUTE.provider, 120),
              routeField('model', t('settings.routeModel'), modelText === null ? config.model : modelText, setModelText, RECOMMENDED_ROUTE.model, 120, 'right'),
              routeField('reasoningEffort', t('settings.routeEffort'), effortText === null ? config.reasoningEffort : effortText, setEffortText, t('settings.routeEffortAuto'), 60, 'right'),
            )
          : null,
        // Route test live result banner (zero-token prepareOnly check).
        routeTestResult !== null
          ? (() => {
              const ok = routeTestResult.ok === true && routeTestResult.value?.valid === true
              const val = routeTestResult.value ?? {}
              const isFallback = ok && val.source === 'fallback-session'
              const isFixedTest = ok && val.source === 'fixed-test'
              const cw = Number(val.contextWindow)
              const cwText = Number.isFinite(cw) && cw > 0
                ? t('settings.routeTestContext').split('{n}').join(cw >= 1000 ? `${Math.round(cw / 1000)}k` : String(cw))
                : ''
              const efforts = Array.isArray(val.supportedEfforts)
                ? val.supportedEfforts.filter((e) => typeof e === 'string' && e !== '')
                : []
              const effortsText = efforts.length > 0
                ? t('settings.routeTestEfforts').split('{list}').join(efforts.join('/'))
                : ''
              const text = isFixedTest
                ? t('settings.routeFixedTest')
                : ok
                  ? `${t(isFallback ? 'settings.routeTestFallback' : 'settings.routeTestOk')}${val.provider} / ${val.model}${val.effort ? `${t('settings.routeEffortInline')}${val.effort}` : ''}${cwText}${effortsText}`
                  : `${t('settings.routeTestFail')}${nmpCodeLabel(t, 'reason', routeTestResult.error || val.reason || 'route-unavailable')}`
              return h(
                'div',
                {
                  'data-nmp-setting': 'routeTestResult',
                  role: 'status',
                  style: {
                    fontSize: '12px',
                    lineHeight: '18px',
                    padding: '6px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${ok ? (isFallback ? NMP_WARNING : NMP_ACCENT) : NMP_DANGER}`,
                    color: ok ? (isFallback ? NMP_WARNING : NMP_CSS_FG2) : NMP_DANGER,
                    overflowWrap: 'anywhere',
                  },
                },
                text,
              )
            })()
          : null,
        // Action row: one-click zero-token route verification + recommended/save/discard controls.
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' } },
          routeIncomplete
            ? h('span', { style: { ...NMP_HINT_STYLE, color: NMP_DANGER, marginInlineEnd: 'auto' } }, t('settings.routeIncomplete'))
            : routeDirty
              ? h('span', { 'data-nmp-setting': 'routeDirty', style: { ...NMP_HINT_STYLE, marginInlineEnd: 'auto' } }, t('settings.unsaved'))
              : null,
          configState.capabilities?.routeTest === true && typeof runtime.testRoute === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  'data-nmp-setting': 'testRoute',
                  disabled: busy || testingRoute || routeIncomplete,
                  onClick: runRouteTest,
                  style: buttonStyle(busy || testingRoute || routeIncomplete),
                },
                t(testingRoute ? 'settings.routeTesting' : 'settings.routeTest'),
              )
            : null,
          // Not while the form has edits of its own: one pending change at a time.
          !isRecommended && !routeDirty
            ? h(
                'button',
                { type: 'button', 'data-nmp-setting': 'recommendedRoute', disabled: busy, onClick: useRecommended, style: buttonStyle(busy) },
                t('settings.routeRecommended'),
              )
            : null,
          routeDirty
            ? h('button', { type: 'button', disabled: busy, onClick: resetRouteForm, style: buttonStyle(busy) }, t('settings.discard'))
            : null,
          routeDirty
            ? h(
                'button',
                {
                  type: 'button',
                  'data-nmp-setting': 'saveRoute',
                  disabled: busy || routeIncomplete,
                  onClick: saveRoute,
                  style: { ...buttonStyle(busy || routeIncomplete), border: `1px solid ${NMP_ACCENT}`, color: NMP_ACCENT },
                },
                t('settings.save'),
              )
            : null,
        ),
      ),
    )

    // ── Card 5: results (last 7 days) + Hero KPI tiles + 7-day bar chart + today's allowance ──
    const summary = results !== null && results.available === true && results.summary !== null && typeof results.summary === 'object'
      ? results.summary
      : null
    const resultRows = []
    let resultHero = null
    let resultNote = ''
    if (summary !== null && Number(summary.requests) > 0) {
      const pct = (value) => (typeof value === 'number' ? `${value}%` : t('settings.noData'))
      const days = Array.isArray(summary.tokenDays) ? summary.tokenDays : []
      const totalInput = days.reduce((sum, day) => sum + (Number(day.input) || 0), 0)
      const totalOutput = days.reduce((sum, day) => sum + (Number(day.output) || 0), 0)
      const totalReasoning = days.reduce((sum, day) => sum + (Number(day.reasoning) || 0), 0)
      const totalCacheRead = Number(summary.callUsage?.cacheRead) || 0
      const savedChars = Math.max(0, Number(summary.savedChars) || 0)
      const savedMins = Number.isFinite(Number(summary.estimatedSavedMinutes)) ? Number(summary.estimatedSavedMinutes) : 0
      const kpiTile = (key, label, value, sub) => h(
        'div',
        {
          key,
          'data-nmp-kpi': key,
          style: {
            flex: '1 1 110px',
            minWidth: 0,
            padding: '8px 10px',
            borderRadius: '8px',
            border: NMP_BD1,
            background: 'var(--dsw-alias-bg-layer-2, transparent)',
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
          },
        },
        h('div', { style: { fontSize: '11px', color: NMP_CSS_FG3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, label),
        h('div', { style: { fontSize: '16px', fontWeight: 600, color: NMP_CSS_FG1, lineHeight: '22px' } }, value),
        sub ? h('div', { style: { fontSize: '10px', color: NMP_CSS_FG2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, sub) : null,
      )
      const recentDays = days.slice(-7)
      const maxDayReqs = Math.max(1, ...recentDays.map((d) => Number(d.requests) || 0))
      const dayBars = recentDays.length > 0
        ? h(
            'div',
            { 'data-nmp-day-chart': '', role: 'list', 'aria-label': t('settings.resultTitle'), style: { display: 'flex', alignItems: 'flex-end', gap: '4px', height: '40px', padding: '6px 0 2px' } },
            recentDays.map((d) => {
              const reqs = Number(d.requests) || 0
              const pctH = reqs > 0 ? Math.max(12, Math.round((reqs / maxDayReqs) * 100)) : 4
              const tip = `${d.day}: ${nmpNumber(reqs)} · ${t('settings.tokensIn')}${nmpNumber(Number(d.input) || 0)} / ${t('settings.tokensOut')}${nmpNumber(Number(d.output) || 0)}`
              return h('div', {
                key: d.day,
                role: 'listitem',
                tabIndex: 0,
                'aria-label': tip,
                title: tip,
                style: { flex: 1, height: '100%', display: 'flex', alignItems: 'flex-end' },
              }, h('div', {
                style: {
                  width: '100%',
                  height: `${pctH}%`,
                  borderRadius: '3px 3px 1px 1px',
                  background: reqs > 0 ? NMP_ACCENT : NMP_CSS_BD,
                  opacity: reqs > 0 ? 0.85 : 0.4,
                },
              }))
            }),
          )
        : null
      const modelAcc = Math.max(0, Number(summary.acceptedBySource?.model) || 0)
      const localAcc = Math.max(0, (Number(summary.acceptedBySource?.context) || 0) + (Number(summary.acceptedBySource?.habit) || 0) + (Number(summary.acceptedBySource?.pinned) || 0))
      const sourceDenom = modelAcc + localAcc
      const modelPct = sourceDenom > 0 ? Math.round((modelAcc / sourceDenom) * 100) : 0
      const localPct = sourceDenom > 0 ? Math.max(0, 100 - modelPct) : 0
      const sourceBreakdownBar = sourceDenom > 0
        ? h('div', { 'data-nmp-source-breakdown': '', style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '2px' } },
            h('div', { style: nmpRowStyle('8px', { fontSize: '11px', color: NMP_CSS_FG3, justifyContent: 'space-between' }) },
              h('span', null, t('settings.sourceBreakdown')),
              h('span', null, `${t('settings.sourceModel')} ${modelPct}% · ${t('settings.sourceLocal')} ${localPct}%`),
            ),
            h('div', { 'aria-hidden': 'true', style: { display: 'flex', height: '6px', borderRadius: '999px', overflow: 'hidden', background: NMP_CSS_BD } },
              modelPct > 0 ? h('div', { style: { width: `${modelPct}%`, background: NMP_ACCENT } }) : null,
              localPct > 0 ? h('div', { style: { width: `${localPct}%`, background: 'var(--dsw-alias-accent-success, #22a06b)' } }) : null,
            ),
            summary.sourceStats
              ? (() => {
                  const fmtRate = (label, e, tip) => {
                    const a = Math.max(0, Math.floor(Number(e?.accepted) || 0))
                    const sh = Math.max(0, Math.floor(Number(e?.shown) || 0))
                    const pct = sh > 0 ? ` (${Math.min(100, Math.round((a / sh) * 100))}%)` : ''
                    return h('span', { title: tip }, `${label} ${a}/${sh}${pct}`)
                  }
                  return h('div', { 'data-nmp-source-stats': '', style: { fontSize: '11px', color: NMP_CSS_FG3, display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
                    h('span', null, `${t('settings.sourceStats')}:`),
                    fmtRate(t('settings.sourceModel'), summary.sourceStats.model, t('settings.sourceModel')),
                    fmtRate(t('settings.sourceContext'), summary.sourceStats.context, t('ghost.localContext')),
                    fmtRate(t('settings.sourceHabit'), summary.sourceStats.habit, t('settings.sourceHabit')),
                    fmtRate(t('settings.sourcePinned'), summary.sourceStats.pinned, t('settings.sourcePinned')),
                    (typeof summary.acceptedReversedCount === 'number' ? summary.acceptedReversedCount : (Number(summary.intentReversedCount) || 0)) > 0
                      ? h('span', { style: { color: NMP_WARNING } }, typeof summary.acceptedReversedCount === 'number' && typeof summary.intentReversedRate === 'number'
                        ? `${t('settings.intentReversed')} ${summary.acceptedReversedCount} (${summary.intentReversedRate}%)`
                        : `${t('settings.intentReversed')} ${summary.intentReversedCount}`)
                      : null,
                  )
                })()
              : null,
          )
        : null
      const insights = computeTelemetryInsights(summary, configState.budget, config)
      const insightCards = insights.length > 0
        ? h('div', { 'data-nmp-telemetry-insights': '', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
            h('div', { style: { ...NMP_GROUP_STYLE, fontSize: '11px' } }, t('settings.insightTitle')),
            insights.map((ins) => {
              let msg = t(ins.textKey)
              if (ins.params) {
                for (const [pk, pv] of Object.entries(ins.params)) msg = msg.split(`{${pk}}`).join(pv)
              }
              let actLabel = t(ins.actionKey)
              if (ins.actionParams) {
                for (const [pk, pv] of Object.entries(ins.actionParams)) actLabel = actLabel.split(`{${pk}}`).join(pv)
              }
              return h('div', {
                key: ins.id,
                'data-nmp-insight': ins.id,
                style: nmpRowStyle('8px', {
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: NMP_BD1,
                  background: NMP_CSS_BG1,
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                }),
              },
                h('span', { style: { fontSize: '12px', color: NMP_CSS_FG2, flex: '1 1 200px' } }, msg),
                h('button', {
                  type: 'button',
                  disabled: busy,
                  onClick: () => void save(ins.patch, 'settings.saved', { withUndo: true }),
                  style: { ...buttonStyle(busy), height: '24px', padding: '0 10px', fontSize: '11px', flex: 'none' },
                }, actLabel),
              )
            }),
          )
        : null
      resultHero = h(
        'div',
        { 'data-nmp-telemetry-hero': '', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '6px' } },
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          kpiTile('accept', t('settings.kpiAccept'), pct(summary.acceptRate), typeof summary.acceptedUnalteredRate === 'number' ? `${t('settings.kpiUnaltered')} ${summary.acceptedUnalteredRate}%` : ''),
          kpiTile('kv', t('settings.kpiKvHit'), pct(summary.kvCacheHitRate), totalCacheRead > 0 ? `${t('settings.tokensCacheRead')}${nmpNumber(totalCacheRead)}` : ''),
          kpiTile('latency', t('settings.kpiLatency'), nmpSeconds(summary.latencyP50, t('settings.unitSeconds')), `P95 ${nmpSeconds(summary.latencyP95, t('settings.unitSeconds'))}`),
          kpiTile('saved', t('settings.kpiSaved'), `${nmpNumber(savedChars)}${t('settings.kpiChars')}`, savedMins > 0 ? `≈ ${savedMins} ${t('settings.kpiMin')}` : ''),
        ),
        sourceBreakdownBar,
        insightCards,
        dayBars,
      )
      resultRows.push([t('settings.resultRequests'), `${nmpNumber(summary.requests)}${t('settings.unitTimes')}`])
      const shownNum = Number(summary.shown) || 0
      const authShowRate = nmpComputeShowRate(summary)
      const showRateTxt = authShowRate !== null ? ` (${authShowRate}%)` : ''
      resultRows.push([t('settings.resultShown'), `${nmpNumber(shownNum)}${t('settings.unitItems')}${showRateTxt}`])
      if (summary.triggerStats && typeof summary.triggerStats === 'object') {
        const ta = summary.triggerStats.auto
        const tm = summary.triggerStats.manual
        const taShown = Math.max(0, Math.floor(Number(ta?.shown) || 0))
        const tmShown = Math.max(0, Math.floor(Number(tm?.shown) || 0))
        if (taShown > 0 || tmShown > 0) {
          const taAcc = Math.max(0, Math.floor(Number(ta?.accepted) || 0))
          const tmAcc = Math.max(0, Math.floor(Number(tm?.accepted) || 0))
          const taPct = taShown > 0 ? ` (${Math.min(100, Math.round((taAcc / taShown) * 100))}%)` : ''
          const tmPct = tmShown > 0 ? ` (${Math.min(100, Math.round((tmAcc / tmShown) * 100))}%)` : ''
          resultRows.push([t('settings.triggerBreakdown'), `auto ${taAcc}/${taShown}${taPct} · manual ${tmAcc}/${tmShown}${tmPct}`])
        }
      }
      // The rate covers the model's suggestions only; the user's own phrases taken are named apart.
      const ownAccepted = (Number(summary.acceptedBySource?.context) || 0) + (Number(summary.acceptedBySource?.habit) || 0) + (Number(summary.acceptedBySource?.pinned) || 0)
      resultRows.push([
        t('settings.resultAccepted'),
        `${nmpNumber(summary.accepted ?? 0)}${t('settings.unitItems')}${ownAccepted > 0 ? t('settings.resultAcceptedOwn').split('{n}').join(nmpNumber(ownAccepted)) : ''}${t('settings.resultAcceptedOf')}${pct(summary.acceptRate)}`,
      ])
      const reasons = Array.isArray(summary.abstainReasons)
        ? summary.abstainReasons.slice(0, 3).map((entry) => `${nmpCodeLabel(t, 'reason', entry.reason)} ×${entry.count}`).join(t('settings.listSeparator'))
        : ''
      resultRows.push([t('settings.resultAbstains'), `${nmpNumber(summary.abstains ?? 0)}${t('settings.unitTimes')}${reasons !== '' ? `${t('settings.resultReasons')}${reasons}` : ''}`])
      resultRows.push([
        t('settings.resultLatency'),
        `${t('settings.resultLatencyTypical')}${nmpSeconds(summary.latencyP50, t('settings.unitSeconds'))}${t('settings.listSeparator')}${t('settings.resultLatencySlow')}${nmpSeconds(summary.latencyP95, t('settings.unitSeconds'))}`,
      ])
      const tokenParts = [
        `${t('settings.tokensIn')}${nmpNumber(totalInput)}`,
        `${t('settings.tokensOut')}${nmpNumber(totalOutput)}`,
      ]
      if (totalReasoning > 0) tokenParts.push(`${t('settings.tokensReasoning')}${nmpNumber(totalReasoning)}`)
      if (totalCacheRead > 0) tokenParts.push(`${t('settings.tokensCacheRead')}${nmpNumber(totalCacheRead)}`)
      resultRows.push([t('settings.resultTokens'), tokenParts.join(t('settings.listSeparator'))])
    } else if (summary !== null) {
      resultNote = t('settings.resultEmpty')
    } else if (results !== null) {
      resultNote = t('settings.resultUnavailable')
    } else {
      resultNote = t('settings.resultLoading')
    }
    // 缺失或读不到请求记录时也必须提示，不能把不完整统计显示成正常空记录。
    if (summary !== null && (summary.incomplete === true || summary.partial === true || Number(summary.unreadableFiles) > 0 || summary.rotationFailing === true || Number(summary.orphanEvents) > 0)) {
      resultNote = t('settings.resultIncomplete')
        .split('{t}').join(nmpNumber(summary.droppedLines ?? 0))
        .split('{f}').join(nmpNumber(summary.unreadableFiles ?? 0))
        .split('{o}').join(nmpNumber(summary.orphanEvents ?? 0))
        .split('{r}').join(summary.rotationFailing === true ? t('settings.resultIncompleteYes') : nmpNumber(0))
    }
    const budget = configState.budget
    const ledgerActionsStyle = { display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }
    const ledgerButtonStyle = { ...buttonStyle(busy), height: 'auto', minHeight: '30px', maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }
    if (budget !== null && budget !== undefined) {
      // The daily limit counts three things: usage the provider reported, an
      // estimate for finished calls whose usage was not (fully) reported, and the
      // reservation of a call still running. The figure is their sum, and the two
      // that are not measured are named with their size.
      const reservedTokens = Math.max(0, Number(budget.reservedTokens) || 0)
      const estimatedTokens = Math.max(0, Number(budget.estimatedTokens) || 0)
      const usedTokens = (Number(budget.inputTokens) || 0) + (Number(budget.outputTokens) || 0) + (Number(budget.reasoningTokens) || 0) + estimatedTokens + reservedTokens
      const notes = `${estimatedTokens > 0 ? t('settings.budgetReserved').split('{n}').join(nmpNumber(estimatedTokens)) : ''}${reservedTokens > 0 ? t('settings.budgetInFlight').split('{n}').join(nmpNumber(reservedTokens)) : ''}`
      const clampPct = (used, limit) => {
        const u = Number(used)
        const l = Number(limit)
        if (!Number.isFinite(u) || !Number.isFinite(l) || l <= 0) return 0
        return Math.max(0, Math.min(100, Math.round((u / l) * 100)))
      }
      const reqPct = clampPct(budget.requests, budget.dailyRequestLimit)
      const tokPct = clampPct(usedTokens, budget.dailyTokenBudget)
      const barColor = (p) => (p >= 100 ? NMP_DANGER : p >= 80 ? NMP_WARNING : NMP_ACCENT)
      const budgetBar = (p, key, label, valueText) => h('div', {
        key,
        role: 'progressbar',
        'aria-label': label,
        'aria-valuetext': valueText,
        'aria-valuenow': p,
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        title: `${label}: ${valueText}`,
        style: { flex: 1, height: '4px', borderRadius: '2px', background: NMP_CSS_BD, overflow: 'hidden' },
      }, h('div', { style: { width: `${p}%`, height: '100%', background: barColor(p), transition: 'width 150ms ease' } }))
      resultRows.push([
        t('settings.budgetToday'),
        h('div', { style: nmpColStyle('4px') },
          h('div', null, `${nmpNumber(budget.requests)} / ${nmpNumber(budget.dailyRequestLimit)}${t('settings.unitTimes')}${t('settings.listSeparator')}${nmpNumber(usedTokens)} / ${nmpNumber(budget.dailyTokenBudget)} token${notes}`),
          h('div', { style: { display: 'flex', gap: '8px', maxWidth: '240px' } },
            budgetBar(reqPct, 'req', t('settings.dailyRequestLimit'), `${nmpNumber(budget.requests)} / ${nmpNumber(budget.dailyRequestLimit)} (${reqPct}%)`),
            budgetBar(tokPct, 'tok', t('settings.dailyTokenBudget'), `${nmpNumber(usedTokens)} / ${nmpNumber(budget.dailyTokenBudget)} (${tokPct}%)`),
          ),
        ),
      ])
      // 损坏/读失败暂停模型并显示恢复入口；正常结算未落盘仍按原机制重试。
      if (budget.ledgerState === 'corrupt') resultRows.push([t('settings.budgetLedger'), t('settings.budgetLedgerCorrupt')])
      else if (budget.ledgerState === 'read-error') resultRows.push([t('settings.budgetLedger'), t('settings.budgetLedgerReadError')])
      if (budget.persistPending === true) resultRows.push([t('settings.budgetLedger'), t('settings.budgetPersistPending')])
    }
    rows.push(
      h(
        'div',
        { style: CARD_STYLE },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
          h('div', { style: { ...NMP_TITLE_STYLE, display: 'flex', alignItems: 'center' } }, t('settings.resultTitle'), help('results', undefined, t('settings.resultTitle'))),
          h('button', {
            type: 'button',
            'data-nmp-setting': 'refreshResults',
            disabled: resultsBusy,
            onClick: () => {
              if (resultsBusy) return
              loadResultsNow()
              refreshStatusNow()
            },
            style: buttonStyle(resultsBusy),
          }, t('settings.refresh')),
        ),
        resultHero,
        resultNote !== '' ? h('div', { role: summary?.incomplete === true || (summary === null && results !== null) ? 'alert' : 'status', 'aria-live': 'polite', style: NMP_HINT_STYLE }, resultNote) : null,
        summary?.recordingPaused === true ? h('div', { style: { ...NMP_HINT_STYLE, color: NMP_WARNING } }, t('settings.recordingPaused')) : null,
        summary?.recordingGaps === true ? h('div', { style: { ...NMP_HINT_STYLE, color: NMP_WARNING } }, t('settings.recordingGaps')) : null,
        budget?.modelPaused === true ? h('div', { style: NMP_HINT_STYLE },
          h('div', { style: { color: NMP_WARNING } }, t('settings.ledgerPaused')),
          h('div', { style: ledgerActionsStyle },
            h('button', { type: 'button', 'data-nmp-setting': 'ledgerReload', disabled: busy, style: ledgerButtonStyle, onClick: () => void recoverLedger('reload') }, t('settings.ledgerReload')),
            h('button', {
              type: 'button', 'data-nmp-setting': 'ledgerReset', 'aria-expanded': confirmLedgerReset, disabled: busy, style: ledgerButtonStyle,
              onClick: () => {
                if (message?.scope === 'ledger') setMessage(null)
                setConfirmLedgerReset(!confirmLedgerReset)
              },
            }, t('settings.ledgerReset')),
          ),
          confirmLedgerReset ? h('div', {
            role: 'alertdialog',
            'aria-label': t('settings.ledgerReset'),
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setConfirmLedgerReset(false)
              }
            },
            style: { marginTop: '8px' },
          },
            h('div', { role: 'alert' }, t('settings.ledgerResetConfirm')),
            h('div', { style: ledgerActionsStyle },
              h('button', { type: 'button', 'data-nmp-setting': 'ledgerResetCancel', disabled: busy, style: ledgerButtonStyle, onClick: () => setConfirmLedgerReset(false) }, t('settings.cancel')),
              h('button', { type: 'button', 'data-nmp-setting': 'ledgerResetConfirm', disabled: busy, style: ledgerButtonStyle, onClick: () => void recoverLedger('reset', true) }, t('settings.ledgerResetConfirmButton')),
            ),
          ) : null,
        ) : null,
        message?.scope === 'ledger' ? h('div', {
          role: 'status', style: { ...NMP_HINT_STYLE, overflowWrap: 'anywhere', color: message.ok ? NMP_CSS_FG1 : NMP_DANGER },
        }, message.text) : null,
        resultRows.length > 0
          ? h(
              'div',
              { 'data-nmp-setting': 'results', style: { display: 'grid', gridTemplateColumns: 'minmax(110px, max-content) 1fr', columnGap: '16px', rowGap: '6px', fontSize: '13px', lineHeight: '20px' } },
              resultRows.flatMap(([label, value], index) => [
                h('div', { key: `l${index}`, style: { color: NMP_CSS_FG3 } }, label),
                h('div', { key: `v${index}`, style: { color: NMP_CSS_FG1 } }, value),
              ]),
            )
          : null,
      ),
    )

    // ── Folded: advanced options ────────────────────────────────────────────
    const redact = config.redactSecrets !== false
    const reuseMainPrefix = config.reuseMainPrefix === true
    const turnFacts = config.includeTurnFacts !== false
    const advancedChanged = NMP_ADVANCED_FIELDS.some((field) => config[field] !== DEFAULT_CONFIG[field])
    const restoreAdvanced = () => {
      if (busy) return
      const patch = {}
      for (const field of NMP_ADVANCED_FIELDS) {
        patch[field] = DEFAULT_CONFIG[field]
      }
      void save(patch, 'settings.advancedRestored', {
        withUndo: advancedChanged,
        onSuccess: () => {
          setDrafts({})
          setFieldErrors({})
          setFakeText(null)
          setConfirmSend(false)
          setConfirmRedact(false)
          setConfirmMainPrefix(false)
        },
      })
    }

    rows.push(
      h(
        'details',
        // Opens itself once when something inside needs attention (see needsAttention).
        {
          'data-nmp-setting': 'advanced',
          open: advancedOpen,
          onToggle: (event) => {
            const open = event.currentTarget.open === true
            nmpWriteAdvancedOpen(open)
            setAdvancedOpen(open)
          },
          style: { ...CARD_STYLE, display: 'block' },
        },
        h('summary', { style: { ...NMP_TITLE_STYLE, cursor: 'pointer' } }, t('settings.advanced')),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' } },

          group('trigger', true),
          numberRow('triggerDelayMs', { first: true, dim: !autoPredict }),
          numberRow('autoWindowMinutes', { dim: !autoPredict }),
          numberRow('manualLimit'),
          numberRow('candidateCount', { dim: !multi }),
          numberRow('habitMinCount', { dim: !habits }),

          group('content'),
          numberRow('contextMessages', { first: true }),
          numberRow('targetInputTokens'),
          row(
            'includeTurnFacts',
            t('settings.includeTurnFacts'),
            nmpSwitch(h, { name: 'includeTurnFacts', checked: turnFacts, disabled: busy, label: t('settings.includeTurnFacts'), onClick: () => toggle('includeTurnFacts', !turnFacts, 'settings.saved') }),
          ),
          row(
            'redactSecrets',
            t('settings.redactSecrets'),
            nmpSwitch(h, {
              name: 'redactSecrets',
              checked: redact,
              disabled: busy,
              label: t('settings.redactSecrets'),
              // Turning masking off needs a second, explicit confirmation.
              onClick: () => {
                if (busy) return
                if (redact) setConfirmRedact(true)
                else toggle('redactSecrets', true, 'settings.saved')
              },
            }),
            { note: redact ? '' : t('warn.redactSecrets'), noteColor: NMP_DANGER },
          ),
          confirmRedact && redact
            ? h(
                'div',
                {
                  'data-nmp-setting': 'redactConfirm',
                  role: 'alertdialog',
                  'aria-labelledby': 'nmp-redact-confirm-title',
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      setConfirmRedact(false)
                    }
                  },
                  style: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px 12px', borderRadius: '8px', border: `1px solid ${NMP_DANGER}`, fontSize: '12px', lineHeight: '18px', color: NMP_CSS_FG2 },
                },
                h('div', { id: 'nmp-redact-confirm-title', style: { color: NMP_DANGER, fontWeight: 600 } }, t('settings.redactConfirmTitle')),
                h('div', null, t('settings.redactConfirmBody')),
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                  h('button', { type: 'button', 'data-nmp-setting': 'redactCancel', disabled: busy, onClick: () => setConfirmRedact(false), style: buttonStyle(busy) }, t('settings.cancel')),
                  h(
                    'button',
                    {
                      type: 'button',
                      'data-nmp-setting': 'redactConfirmButton',
                      disabled: busy,
                      onClick: () => {
                        setConfirmRedact(false)
                        toggle('redactSecrets', false, 'settings.redactOff')
                      },
                      style: { ...buttonStyle(busy), border: `1px solid ${NMP_DANGER}`, color: NMP_DANGER },
                    },
                    t('settings.redactConfirmButton'),
                  ),
                ),
              )
            : null,
          row(
            'reuseMainPrefix',
            t('settings.reuseMainPrefix'),
            nmpSwitch(h, {
              name: 'reuseMainPrefix',
              checked: reuseMainPrefix,
              disabled: busy,
              label: t('settings.reuseMainPrefix'),
              onClick: () => {
                if (busy) return
                if (!reuseMainPrefix) setConfirmMainPrefix(true)
                else {
                  setConfirmMainPrefix(false)
                  toggle('reuseMainPrefix', false, 'settings.saved')
                }
              },
            }),
            {
              note: reuseMainPrefix ? (redact ? t('warn.reuseMainPrefixNeedsNoRedact') : t('warn.reuseMainPrefix')) : '',
              noteColor: reuseMainPrefix && redact ? NMP_WARNING : NMP_DANGER,
            },
          ),
          reuseMainPrefix && configState.mainPrefixStatus != null
            ? (() => {
                const mp = configState.mainPrefixStatus
                const chip = (ok, labelKey) => h(
                  'span',
                  {
                    key: labelKey,
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 8px',
                      borderRadius: '10px',
                      fontSize: '11px',
                      lineHeight: '16px',
                      border: `1px solid ${ok ? NMP_ACCENT : NMP_WARNING}`,
                      color: ok ? NMP_CSS_FG2 : NMP_WARNING,
                    },
                  },
                  `${ok ? '✓' : '✗'} ${t(labelKey)}`,
                )
                return h(
                  'div',
                  {
                    'data-nmp-setting': 'mainPrefixChecklist',
                    style: { display: 'flex', flexWrap: 'wrap', gap: '6px', paddingTop: '2px' },
                  },
                  chip(mp.redactOff === true, 'settings.mainPrefixCheckRedact'),
                  chip(mp.hostSupported === true, 'settings.mainPrefixCheckHost'),
                  chip(mp.sessionLogExcluded === true, 'settings.mainPrefixCheckLog'),
                  chip(config.modelMode === 'session', 'settings.mainPrefixCheckRoute'),
                )
              })()
            : null,
          confirmMainPrefix && !reuseMainPrefix
            ? h(
                'div',
                {
                  'data-nmp-setting': 'mainPrefixConfirm',
                  role: 'alertdialog',
                  'aria-labelledby': 'nmp-main-prefix-confirm-title',
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      setConfirmMainPrefix(false)
                    }
                  },
                  style: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px 12px', borderRadius: '8px', border: `1px solid ${NMP_DANGER}`, fontSize: '12px', lineHeight: '18px', color: NMP_CSS_FG2 },
                },
                h('div', { id: 'nmp-main-prefix-confirm-title', style: { color: NMP_DANGER, fontWeight: 600 } }, t('settings.mainPrefixConfirmTitle')),
                h('div', null, t('settings.mainPrefixConfirmBody')),
                redact ? h('div', { style: { color: NMP_WARNING } }, t('warn.reuseMainPrefixNeedsNoRedact')) : null,
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                  h('button', { type: 'button', 'data-nmp-setting': 'mainPrefixCancel', disabled: busy, onClick: () => setConfirmMainPrefix(false), style: buttonStyle(busy) }, t('settings.cancel')),
                  h(
                    'button',
                    {
                      type: 'button',
                      'data-nmp-setting': 'mainPrefixConfirmButton',
                      disabled: busy,
                      onClick: () => {
                        setConfirmMainPrefix(false)
                        toggle('reuseMainPrefix', true, redact ? 'settings.mainPrefixSavedInactive' : 'settings.mainPrefixOn')
                      },
                      style: { ...buttonStyle(busy), border: `1px solid ${NMP_DANGER}`, color: NMP_DANGER },
                    },
                    t('settings.mainPrefixConfirmButton'),
                  ),
                ),
              )
            : null,

          group('limits'),
          numberRow('maxSuggestionGraphemes', { first: true }),
          numberRow('maxOutputTokens'),
          numberRow('timeoutMs'),
          numberRow('dailyRequestLimit'),
          numberRow('dailyTokenBudget'),

          group('other'),
          row(
            'announce',
            t('settings.announce'),
            nmpSwitch(h, { name: 'announceSuggestions', checked: config.announceSuggestions !== false, disabled: busy, label: t('settings.announce'), onClick: () => toggle('announceSuggestions', config.announceSuggestions === false, 'settings.saved') }),
            { first: true },
          ),
          row(
            'fakeSuggestion',
            t('settings.fakeSuggestion'),
            h(
              'div',
              { style: { display: 'flex', gap: '8px', flex: 'none', width: 'min(260px, 55%)' } },
              h('input', {
                type: 'text',
                'data-nmp-setting': 'fakeSuggestion',
                'aria-label': t('settings.fakeSuggestion'),
                style: FIELD_STYLE,
                value: fakeText === null ? config.fakeSuggestion : fakeText,
                maxLength: 160,
                disabled: busy,
                onChange: (event) => setFakeText(event.target.value),
                onKeyDown: onEnter(saveFake),
              }),
              fakeText !== null && fakeText !== config.fakeSuggestion
                ? h(
                    'button',
                    { type: 'button', 'data-nmp-setting': 'saveFakeSuggestion', disabled: busy, onClick: saveFake, style: { ...buttonStyle(busy), height: '34px', flex: 'none' } },
                    t('settings.save'),
                  )
                : null,
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', paddingTop: '12px', borderTop: NMP_DIVIDER } },
            h('span', { style: NMP_HINT_STYLE }, advancedChanged ? t('settings.advancedChanged') : t('settings.advancedDefault')),
            h(
              'button',
              { type: 'button', 'data-nmp-setting': 'restoreAdvanced', disabled: busy || !advancedChanged, onClick: restoreAdvanced, style: buttonStyle(busy || !advancedChanged) },
              t('settings.restoreAdvanced'),
            ),
          ),

          h(NmpDiagnosticsSection, { configState, counters, budget, busy, statusBusy, refreshStatusNow, buttonStyle, group, summary: results?.available === true ? (results.summary ?? null) : null }),
        ),
      ),
    )

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '720px' } }, rows)
  }
}

/**
 * The Settings page as a global panel (opened from the left sidebar). The main
 * area gives a flex column with no padding or scrolling of its own, so this
 * wrapper supplies both and centres the page.
 */
export function createPanelComponent(react, Section) {
  const { createElement: h } = react
  return function NextMessagePredictorPanel() {
    return h(
      'div',
      {
        'data-nmp-panel': PANEL_ID,
        style: {
          boxSizing: 'border-box',
          flex: 1,
          minHeight: 0,
          height: '100%',
          overflowY: 'auto',
          // Clear the window controls where the frame does not already do so (macOS).
          padding: 'max(28px, calc(var(--dsh-frame-top-clearance, 0px) - var(--dsh-frame-chrome-top, 0px) + 12px)) clamp(20px, 4vw, 48px) 40px',
          color: NMP_CSS_FG1,
        },
      },
      h('div', { style: { maxWidth: '720px', margin: '0 auto' } }, h(Section, null)),
    )
  }
}

/** A labelled on/off switch button (`data-nmp-setting` = name). */
function nmpSwitch(h, options) {
  const { name, checked, disabled, label, onClick } = options
  return h(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': checked,
      'aria-label': label,
      'data-nmp-setting': name,
      disabled,
      onClick,
      style: {
        position: 'relative',
        flex: 'none',
        width: '40px',
        height: '22px',
        padding: 0,
        border: 'none',
        borderRadius: '11px',
        cursor: disabled ? 'default' : 'pointer',
        background: checked ? NMP_ACCENT : NMP_CSS_BD,
        transition: 'background 120ms ease',
      },
    },
    h('span', {
      style: {
        position: 'absolute',
        top: '3px',
        insetInlineStart: checked ? '21px' : '3px',
        width: '16px',
        height: '16px',
        borderRadius: '50%',
        background: '#ffffff',
        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)',
        transition: 'inset-inline-start 120ms ease',
      },
    }),
  )
}

/** Authoritative show-rate percentage (0-100, 1 decimal) or null when indeterminate. */
function nmpComputeShowRate(summary) {
  if (!summary || typeof summary !== 'object') return null
  if (typeof summary.showRate === 'number' && Number.isFinite(summary.showRate)) return summary.showRate
  const req = Number(summary.requests) || 0
  const shown = Number(summary.shown) || 0
  return req > 0 && shown <= req ? Math.round((shown / req) * 1000) / 10 : null
}

/** The Host's error text for a failed save, or a readable stand-in. */
function nmpSaveError(t, error) {
  return typeof error === 'string' && error !== '' ? nmpCodeLabel(t, 'reason', error) : t('settings.saveFailedUnknown')
}

/** 14 px "sidebar" glyph: a plus while off, the entry rows drawn in once added. */
function nmpSidebarIcon(h, on) {
  return h(
    'svg',
    { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
    h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2.2 }),
    h('path', { d: 'M6 2.5v11' }),
    on ? h('path', { d: 'M3.6 6h.9M3.6 8.2h.9' }) : h('path', { d: 'M10 6.3v3.4M8.3 8h3.4' }),
  )
}

function buttonStyle(busy) {
  return {
    height: '30px',
    padding: '0 12px',
    borderRadius: 'var(--dsw-radius-sm, 6px)',
    border: NMP_BD1,
    background: NMP_CSS_BG1,
    color: NMP_CSS_FG1,
    fontFamily: 'inherit',
    fontSize: '13px',
    cursor: busy ? 'default' : 'pointer',
    opacity: busy ? 0.6 : 1,
  }
}

/**
 * Settings nav icon, drawn in the style of DSH's own 16 px outline icons
 * (stroke = currentColor, round caps): a text line with a spark, i.e. "the
 * next line, predicted". Registered in the `settings.section.icon` slot.
 */
export function createSettingsIconComponent(react) {
  const { createElement: h } = react
  return function NextMessagePredictorIcon(props) {
    const size = typeof props?.size === 'number' ? props.size : 16
    return h(
      'svg',
      { 'data-nmp-icon': '', width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
      // Message bubble outline.
      h('path', { d: 'M8.6 2.4H4.2A2.2 2.2 0 0 0 2 4.6v5a2.2 2.2 0 0 0 2.2 2.2h.9v2l2.6-2h4.1A2.2 2.2 0 0 0 14 9.6V8.2' }),
      // Typed text and the predicted remainder.
      h('path', { d: 'M4.9 6.4h2.6M4.9 8.8h4.6' }),
      // Spark: the suggestion.
      h('path', { d: 'M12 1.4l.75 1.85L14.6 4l-1.85.75L12 6.6l-.75-1.85L9.4 4l1.85-.75z', fill: 'currentColor', stroke: 'none' }),
    )
  }
}
