// Browser-side DOM helpers for dsh-next-message-predictor.
//
// Selector knowledge for the host composer lives here. Verified against
// DSH 0.2.2-rc.1 client (dsh-client-ui-conversation lib/client.js):
//   [data-composer-card]        composer card (position:relative container)
//   [data-composer-overlay]     zero-height anchor that hosts this slot
//   [data-composer-input]       shell-owned Lexical contenteditable
//   [data-composer-placeholder] native placeholder div (sibling AFTER the editor)
//   [data-composer-composing]   IME marker toggled on the editor root
//   [data-trigger-menu]         / and @ candidate menu (when open)
//   [role="dialog"][aria-modal="true"] shell modal (feedback dialog portals to body)
// This file is concatenated into the browser bundle: plain declarations only.

export const CARD_SELECTOR = '[data-composer-card]'
export const INPUT_SELECTOR = '[data-composer-input]'
export const PLACEHOLDER_SELECTOR = '[data-composer-placeholder]'
export const COMPOSING_ATTR = 'data-composer-composing'

/** Nearest composer card for one rendered anchor element, or null. */
export function findCard(anchor) {
  if (anchor === null || anchor === undefined) return null
  if (typeof anchor.closest !== 'function') return null
  return anchor.closest(CARD_SELECTOR)
}

/** The editable element inside one composer card, or null. */
export function findInput(card) {
  if (card === null || card === undefined) return null
  if (typeof card.querySelector !== 'function') return null
  return card.querySelector(INPUT_SELECTOR)
}

/** Whether the editor root carries the host IME composition marker. */
export function readComposing(input) {
  if (input === null || input === undefined) return false
  return typeof input.hasAttribute === 'function' && input.hasAttribute(COMPOSING_ATTR)
}

/** Whether a keyboard event belongs to an IME composition. */
export function isComposingEvent(event) {
  if (event === null || event === undefined) return false
  return event.isComposing === true || event.keyCode === 229
}

/** Whether the event target is inside this composer card. */
export function eventInsideCard(event, card) {
  if (event === null || event === undefined) return false
  if (card === null || card === undefined) return false
  const target = event.target
  if (target === null || target === undefined) return false
  if (typeof card.contains === 'function' && card.contains(target)) return true
  return target === card
}

/** Whether the editor itself is the focused control. */
export function editorHasFocus(input) {
  if (input === null || input === undefined) return false
  if (typeof document === 'undefined') return false
  return document.activeElement === input
}

/** Whether the editor is writable (DOM-level check; InputActions re-checks). */
export function readEditorWritable(input) {
  if (input === null || input === undefined) return false
  if (typeof input.getAttribute === 'function' && input.getAttribute('aria-disabled') === 'true') return false
  if (typeof input.getAttribute === 'function' && input.getAttribute('aria-readonly') === 'true') return false
  if (typeof input.isContentEditable === 'boolean' && input.isContentEditable === false) return false
  return true
}

/** Menus/popups rendered inside one composer card. */
const CARD_MENU_SELECTOR = '[aria-haspopup][aria-expanded="true"]'

/** Shell-level menus and dialogs may be rendered in a body portal. */
const PAGE_DIALOG_SELECTORS = [
  '[data-trigger-menu]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
]
export const PAGE_DIALOG_SELECTOR_STR = PAGE_DIALOG_SELECTORS.join(', ')
const POPUP_ROLES = new Set(['menu', 'listbox', 'dialog', 'alertdialog'])

function hasVisiblePopup(root, selector) {
  const list = root.querySelectorAll(selector)
  for (let i = 0; i < list.length; i += 1) {
    const node = list[i]
    if (node.closest('[hidden], [inert], [aria-hidden="true"], [data-nmp-deck], [data-nmp-deck-toggle]') !== null) continue
    if (node.getClientRects().length > 0 && window.getComputedStyle(node).visibility === 'visible') return true
  }
  return false
}

/** Whether a visible composer menu or page popup occupies the interaction. */
export function hasOpenMenuOrDialog(card) {
  if (typeof document === 'undefined' || document === null) return false
  if (card !== null && card !== undefined) {
    if (hasVisiblePopup(card, CARD_MENU_SELECTOR)) return true
  }
  return hasVisiblePopup(document, PAGE_DIALOG_SELECTOR_STR)
}

/** Detect transient popup changes while a send gesture is waiting on the Host. */
export function popupChangedDuringSend(records, card) {
  const isOwnDeck = (node) => typeof node?.closest === 'function' && node.closest('[data-nmp-deck], [data-nmp-deck-toggle]') !== null
  for (let r = 0; r < records.length; r += 1) {
    const record = records[r]
    if (isOwnDeck(record.target)) continue
    if (record.type === 'attributes') {
      if (record.attributeName === 'aria-expanded') {
        if (card.contains(record.target) && record.target.hasAttribute('aria-haspopup') &&
          (record.oldValue === 'true' || record.target.getAttribute('aria-expanded') === 'true')) return true
        continue
      }
      if (record.attributeName === 'role' && POPUP_ROLES.has(record.oldValue)) return true
      if (record.target.matches?.(PAGE_DIALOG_SELECTOR_STR)) return true
      continue
    }
    const added = record.addedNodes
    for (let i = 0; i < added.length; i += 1) {
      const node = added[i]
      if (!isOwnDeck(node) && (node.matches?.(PAGE_DIALOG_SELECTOR_STR) || node.querySelector?.(PAGE_DIALOG_SELECTOR_STR))) return true
    }
    const removed = record.removedNodes
    for (let i = 0; i < removed.length; i += 1) {
      const node = removed[i]
      if (!isOwnDeck(node) && (node.matches?.(PAGE_DIALOG_SELECTOR_STR) || node.querySelector?.(PAGE_DIALOG_SELECTOR_STR))) return true
    }
  }
  return false
}

/** Whether the page is currently visible (not a hidden tab / minimized window). */
export function pageVisible() {
  if (typeof document === 'undefined' || document === null) return false
  if (document.visibilityState === 'hidden') return false
  return true
}

/** Whether the browser window currently owns keyboard focus. */
export function pageFocused() {
  if (typeof document === 'undefined' || document === null) return false
  return typeof document.hasFocus !== 'function' || document.hasFocus() !== false
}

/** Find the native placeholder element inside one card. */
export function findPlaceholder(card) {
  if (card === null || card === undefined) return null
  if (typeof card.querySelector !== 'function') return null
  return card.querySelector(PLACEHOLDER_SELECTOR)
}

/**
 * Read the editor font/style geometry the ghost must mirror.
 * @returns {object | null} null when the editor cannot be measured yet.
 */
export function measureEditor(anchor, card, input) {
  if (anchor === null || card === null || input === null) return null
  const hostRect = anchor.getBoundingClientRect()
  const inputRect = input.getBoundingClientRect()
  if (inputRect.width < 8) return null
  const style = window.getComputedStyle(input)
  const fontSizePx = Number.parseFloat(style.fontSize)
  const lineHeightPx = Number.parseFloat(style.lineHeight) || (Number.isFinite(fontSizePx) ? fontSizePx * 1.5 : 20)
  // B09g: 用编辑器实际内边距与边框定位幽灵文字，与 nmpMeasureCaretPosition 保持同一坐标系。
  const paddingTop = Number.parseFloat(style.paddingTop) || 0
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0
  const paddingRight = Number.parseFloat(style.paddingRight) || 0
  const paddingBottom = Number.parseFloat(style.paddingBottom) || 0
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0
  const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0
  const borderRight = Number.parseFloat(style.borderRightWidth) || 0
  const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0
  const scrollbarW = input.clientWidth > 0 ? Math.max(0, input.offsetWidth - borderLeft - borderRight - input.clientWidth) : 0
  return {
    top: Math.round(inputRect.top - hostRect.top + borderTop + paddingTop),
    left: Math.round(inputRect.left - hostRect.left + borderLeft + paddingLeft),
    width: Math.max(48, Math.round(inputRect.width - borderLeft - borderRight - scrollbarW - paddingLeft - paddingRight)),
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    lineHeight: style.lineHeight,
    lineHeightPx,
    letterSpacing: style.letterSpacing,
    // Flat primitive box metrics so shallow sameEnv() comparison never re-renders on identical resize/scroll frames.
    padLeft: paddingLeft,
    padRight: paddingRight,
    padBottom: paddingBottom,
    borderLeft,
    borderRight,
    borderBottom,
    scrollbarW,
    direction: style.direction,
  }
}

/** Zero-allocation check whether an assistant node contains any visible non-whitespace text. */
function hasAssistantText(node) {
  if (node === null || typeof node !== 'object') return false
  const blocks = Array.isArray(node.blocks) ? node.blocks : []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.kind === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      return true
    }
  }
  return false
}

/** Text blocks of one assistant node, for "has final assistant text" checks. */
export function assistantText(node) {
  if (node === null || typeof node !== 'object') return ''
  const blocks = Array.isArray(node.blocks) ? node.blocks : []
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.kind === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Find the latest finished turn with visible assistant text.
 *
 * Client-visible limits (documented as a P1/P2 gap): the raw
 * `turn/end.reason.kind` is not exposed to slot components. `legacy.turnEnds`
 * gives the turn/end event sequence and non-completed turns additionally append
 * a `turn-error` / `turn-max-tokens` view node, so those derived rows are
 * excluded here. The Host also checks the raw completion event.
 *
 * @param {readonly any[]} nodes - `useChat(state => state.legacy.nodes)`.
 * @param {Map<number, number> | undefined} turnEnds - `useChat(state => state.legacy.turnEnds)`.
 * @returns {{turn:number, assistantSeq:number, completedEventSeq:number, text:string} | null}
 */
export function lastCompletedTurn(nodes, turnEnds) {
  if (!Array.isArray(nodes)) return null
  let sawUserTail = false
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i]
    if (node === null || typeof node !== 'object') continue
    if (node.kind === 'user' || node.kind === 'steering') {
      // A user message newer than the last assistant node means the next turn
      // already started; never attribute the older assistant text to it.
      sawUserTail = true
      continue
    }
    if (node.kind !== 'assistant') continue
    if (sawUserTail) return null
    if (node.interrupted === true) return null
    const turn = typeof node.turn === 'number' ? node.turn : 0
    const endSeq = turnEnds !== undefined && turnEnds !== null && typeof turnEnds.get === 'function'
      ? turnEnds.get(turn)
      : undefined
    if (typeof endSeq !== 'number') return null
    if (!hasAssistantText(node)) return null
    let failed = false
    for (let j = nodes.length - 1; j >= 0; j -= 1) {
      const other = nodes[j]
      if (other === null || typeof other !== 'object') continue
      if (typeof other.turn === 'number' && other.turn < turn) break
      if ((other.kind === 'turn-error' || other.kind === 'turn-max-tokens') && other.turn === turn) {
        failed = true
        break
      }
    }
    if (failed) return null
    return {
      turn,
      assistantSeq: typeof node.seq === 'number' ? node.seq : 0,
      completedEventSeq: endSeq,
      text: assistantText(node),
    }
  }
  return null
}

/**
 * Find the latest finished turn from DSH 0.4+ `ChatSnapshot` (`timeline`, `order`, `nodes`).
 * Supports `turn-tail` TurnLocation data with fallback to `steps[*].data.get('assistant-step')`.
 * Returns null if the turn is still open, did not end with `reason.kind === 'completed'`,
 * was interrupted, has no visible assistant text, or has a newer user/steering node after `turn/end`.
 * @returns {{turn:number, assistantSeq:number, completedEventSeq:number, text:string} | null}
 */
export function lastCompletedTurnFromTimeline(timeline, order, nodeStore) {
  if (timeline === null || typeof timeline !== 'object') return null
  const turnOrder = timeline.turnOrder
  const turns = timeline.turns
  if (!Array.isArray(turnOrder) || turnOrder.length === 0 || turns === null || typeof turns?.get !== 'function') return null
  const lastTurnNum = turnOrder[turnOrder.length - 1]
  const turnLoc = turns.get(lastTurnNum)
  if (turnLoc === null || typeof turnLoc !== 'object') return null
  if (turnLoc.status !== 'closed') return null
  const endEvent = turnLoc.end
  if (endEvent === null || typeof endEvent !== 'object' || typeof endEvent.seq !== 'number') return null
  const endReason = endEvent.data?.reason?.kind
  if (endReason !== 'completed') return null
  const completedEventSeq = endEvent.seq
  // Reject if a newer user/steering/turn-trigger node already appeared after this turn/end.
  // Scan up to the last 32 order entries without breaking early on fractional synthetic anchorSeq offsets.
  if (Array.isArray(order) && nodeStore !== null && typeof nodeStore?.get === 'function') {
    const start = Math.max(0, order.length - 32)
    for (let i = order.length - 1; i >= start; i -= 1) {
      const node = nodeStore.get(order[i])
      if (node === null || typeof node !== 'object') continue
      const nodeSeq = typeof node.anchorSeq === 'number' ? node.anchorSeq : typeof node.seq === 'number' ? node.seq : -1
      if (nodeSeq <= completedEventSeq) continue
      if (
        node.kind === 'turn-trigger' ||
        node.kind === 'user' ||
        node.kind === 'steering' ||
        (node.kind === 'message' && node.data?.role === 'user')
      ) {
        return null
      }
    }
  }
  const tail = typeof turnLoc.data?.get === 'function' ? turnLoc.data.get('turn-tail') : undefined
  if (tail !== null && typeof tail === 'object') {
    if (tail.closing === null || typeof tail.closing !== 'object') return null
    const closing = tail.closing
    if (closing.status === 'interrupted') return null
    const text = assistantText(closing)
    const assistantSeq = typeof closing.finalNode?.seq === 'number' ? closing.finalNode.seq : 0
    if (text === '' || assistantSeq <= 0) return null
    return {
      turn: typeof turnLoc.turn === 'number' ? turnLoc.turn : lastTurnNum,
      assistantSeq,
      completedEventSeq,
      text,
    }
  }
  const steps = Array.isArray(turnLoc.steps) ? turnLoc.steps : []
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const stepData = typeof steps[i]?.data?.get === 'function' ? steps[i].data.get('assistant-step') : undefined
    if (stepData === null || typeof stepData !== 'object') continue
    if (stepData.status === 'interrupted') return null
    if (stepData.finalNode === undefined || stepData.finalNode === null) continue
    const text = assistantText(stepData)
    const assistantSeq = typeof stepData.finalNode.seq === 'number' ? stepData.finalNode.seq : 0
    if (text === '' || assistantSeq <= 0) continue
    return {
      turn: typeof turnLoc.turn === 'number' ? turnLoc.turn : lastTurnNum,
      assistantSeq,
      completedEventSeq,
      text,
    }
  }
  return null
}

/**
 * Single primitive-string `useChat` selector compatible with both DSH 0.2/0.3 (`legacy`)
 * and DSH 0.4+ (`ChatSnapshot` with mutable `nodes` / in-place `turn-tail` updates).
 * Returns an Object.is-stable string so streaming token frames trigger zero React re-renders
 * while in-place `turn-tail` / `assistant-step` updates are always observed immediately.
 */
export function selectChatTurnKey(state) {
  // Prefer authoritative DSH 0.4+ `timeline` whenever present; fall back to `legacy` on DSH 0.2/0.3 or hybrid empty-timeline snapshots.
  const hasTimeline = Array.isArray(state?.timeline?.turnOrder) && state.timeline.turnOrder.length > 0 && typeof state?.timeline?.turns?.get === 'function'
  if (hasTimeline) {
    const orderLen = Array.isArray(state?.order) ? state.order.length : 0
    const c = lastCompletedTurnFromTimeline(state.timeline, state.order, state.nodes)
    return c === null
      ? `T:${orderLen}:-`
      : `T:${orderLen}:${c.turn}:${c.assistantSeq}:${c.completedEventSeq}`
  }
  const legacyNodes = state?.legacy?.nodes
  if (Array.isArray(legacyNodes) && legacyNodes.length > 0) {
    const c = lastCompletedTurn(legacyNodes, state?.legacy?.turnEnds)
    return c === null
      ? `L:${legacyNodes.length}:-`
      : `L:${legacyNodes.length}:${c.turn}:${c.assistantSeq}:${c.completedEventSeq}`
  }
  const orderLen = Array.isArray(state?.order) ? state.order.length : 0
  return `T:${orderLen}:-`
}

/** Parse the primitive key returned by `selectChatTurnKey` (preserves turn === 0 / seq === 0 via explicit `-` sentinel). */
export function parseChatTurnKey(key) {
  if (typeof key !== 'string') return { mode: 'T', nodeCount: 0, candidate: null }
  const parts = key.split(':')
  const mode = parts[0] === 'L' ? 'L' : 'T'
  const nodeCount = Number(parts[1]) || 0
  if (parts.length < 5 || parts[2] === '-') return { mode, nodeCount, candidate: null }
  const turn = Number(parts[2])
  const assistantSeq = Number(parts[3])
  const completedEventSeq = Number(parts[4])
  return {
    mode,
    nodeCount,
    candidate: Number.isFinite(turn) && turn >= 0 && Number.isFinite(assistantSeq) && assistantSeq >= 0 && Number.isFinite(completedEventSeq) && completedEventSeq >= 0
      ? { turn, assistantSeq, completedEventSeq }
      : null,
  }
}

/** Whether the client can edit the composer right now (DOM + session facts). */
export function readCanEdit(input, session) {
  if (!readEditorWritable(input)) return false
  if (session === null || session === undefined) return false
  if (session.removed === true) return false
  if (session.subagent != null) return false
  return true
}

/** O07: the value this plugin writes to `data-composer-ghost`. */
export const GHOST_MARKER = 'dsh-next-message-predictor'

/**
 * O07: detect another ghost-text plugin in the composer.
 * `[data-composer-ghost]` with a different namespace, or the legacy
 * `window.__composerPredict` global, means this plugin should step aside.
 * Pure function over injected document/window so it can be unit-tested.
 * @returns {{source:string}|null}
 */
export function detectGhostConflict(doc, win, ownNamespace) {
  if (doc === null || doc === undefined || typeof doc.querySelectorAll !== 'function') return null
  const nodes = doc.querySelectorAll('[data-composer-ghost]')
  for (const node of nodes) {
    const value = node !== null && node !== undefined && typeof node.getAttribute === 'function'
      ? node.getAttribute('data-composer-ghost')
      : null
    if (value !== ownNamespace) return { source: `composer-ghost:${value ?? ''}` }
  }
  if (win !== null && win !== undefined && typeof win.__composerPredict !== 'undefined') {
    return { source: 'composer-predict-global' }
  }
  return null
}
