// Ghost overlay component for dsh-next-message-predictor.
//
// Rendered into the session-scoped `conversation.input.overlay` slot. It owns
// presentation and the two composer gestures:
// - Tab: native adoption, with an opt-in Host grant before native submission;
// - ArrowRight: native adoption only;
// - Esc: dismiss for this turn.
// Eligibility, dedupe and request lifecycle live in the controller. The ghost
// is an independent paint layer outside the contenteditable, so it never enters
// the draft, clipboard or send payload.
// This file is concatenated into the browser bundle: plain declarations only.

import {
  GHOST_MARKER,
  PAGE_DIALOG_SELECTOR_STR,
  editorHasFocus,
  eventInsideCard,
  findCard,
  findInput,
  findPlaceholder,
  hasOpenMenuOrDialog,
  isComposingEvent,
  measureEditor,
  pageFocused,
  pageVisible,
  parseChatTurnKey,
  popupChangedDuringSend,
  readCanEdit,
  readComposing,
  readEditorWritable,
  selectChatTurnKey,
} from './dom.js'
import { DEFAULT_PREDICT_SHORTCUT, PINNED_PHRASE_MAX_GRAPHEMES, eventMatchesShortcut, formatDeckShortcut, formatPartialShortcut, formatShortcut, isAltGraphEvent, nmpPrefixMatches, parseShortcut, pinnedPhraseProblem } from '../shared/config.js'
import { nmpLookupCode } from './labels.js'
import { SEND_CLAIM_TIMEOUT_MS } from '../shared/protocol.js'
import { nmpPrepareComposerUndo } from './editor-history.js'

const EMPTY_NODES = []
const NMP_INLINE_SKIP_TAGS = new Set(['CODE', 'PRE', 'STRONG', 'EM', 'BR', 'SVG', 'PATH', 'B', 'I', 'U', 'S'])
export const NMP_CSS_BD = 'var(--dsw-alias-border-l2)'
export const NMP_CSS_BG1 = 'var(--dsw-alias-bg-layer-1)'
export const NMP_CSS_FG1 = 'var(--dsw-alias-label-primary)'
export const NMP_CSS_FG2 = 'var(--dsw-alias-label-secondary)'
export const NMP_CSS_FG3 = 'var(--dsw-alias-label-tertiary)'
export const NMP_CSS_HOV = 'var(--dsw-alias-interactive-bg-hover)'
export const NMP_CSS_CAP = 'var(--dsw-alias-label-caption)'
export const NMP_BD1 = '1px solid ' + NMP_CSS_BD
export const NMP_MONO = 'var(--ds-font-family-code, monospace)'
export const nmpColStyle = (gap, extra) => ({ display: 'flex', flexDirection: 'column', gap, ...extra })
const nmpTextStyle = (g) => ({ fontFamily: g.fontFamily, fontSize: g.fontSize, fontWeight: g.fontWeight, lineHeight: g.lineHeight, letterSpacing: g.letterSpacing, color: NMP_CSS_CAP })
const nmpContChipStyle = (left, bg) => ({ display: 'inline-block', flex: 'none', marginInlineStart: left, padding: '0 4px', borderRadius: '4px', border: NMP_BD1, background: bg, color: NMP_CSS_FG3, font: 'inherit', fontSize: '10px', lineHeight: '15px', verticalAlign: 'middle', textIndent: 0, pointerEvents: 'auto', cursor: 'pointer' })
const nmpChipBtnStyle = (extra) => ({ flex: 'none', pointerEvents: 'auto', border: NMP_BD1, borderRadius: '6px', background: NMP_CSS_BG1, color: NMP_CSS_FG3, font: 'inherit', fontSize: '11px', lineHeight: '18px', padding: '0 6px', cursor: 'pointer', ...extra })
const NMP_IS_MAC = typeof navigator === 'object' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
const NMP_IS_LINUX = !NMP_IS_MAC && typeof navigator === 'object' && /Linux|X11/i.test(navigator.platform || navigator.userAgent || '')
const NMP_PARTIAL_SHORTCUT_LABEL = formatPartialShortcut()
const NMP_DECK_SHORTCUT_LABEL = formatDeckShortcut()

/**
 * N20 (R23 / R30 / R46): Verify from actual rendered layout whether the full suggestion
 * text is visible without two-line clamp or overflow. When unmeasurable or clipped, returns
 * false so send-on-Tab downgrades strictly to draft-only fill (never direct submit).
 */
export function nmpIsFullPreviewVisible(textEl) {
  if (textEl === null || textEl === undefined) return false
  if (textEl.isConnected === false) return false
  const sh = Number(textEl.scrollHeight)
  const ch = Number(textEl.clientHeight)
  const sw = Number(textEl.scrollWidth)
  const cw = Number(textEl.clientWidth)
  if (!Number.isFinite(sh) || !Number.isFinite(ch) || !Number.isFinite(sw) || !Number.isFinite(cw)) return false
  if (ch <= 0 || cw < 48) return false
  if (sh > ch + 1 || sw > cw + 1) return false
  const parent = textEl.parentElement
  if (parent != null && typeof textEl.getBoundingClientRect === 'function' && typeof parent.getBoundingClientRect === 'function') {
    const tr = textEl.getBoundingClientRect()
    const pr = parent.getBoundingClientRect()
    if (pr.height > 0 && tr.bottom > pr.bottom + 1.5) return false
  }
  return true
}

let _nmpWordSeg
function getNmpWordSegmenter() {
  if (_nmpWordSeg === undefined) {
    _nmpWordSeg = typeof Intl === 'object' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter('zh', { granularity: 'word' })
      : null
  }
  return _nmpWordSeg
}

const NMP_OPEN_TO_CLOSE = { '`': '`', '(': ')', '[': ']', '"': '"', "'": "'", '（': '）', '“': '”', '‘': '’', '「': '」', '『': '』', '【': '】', '《': '》' }

function nmpIsApostrophe(str, idx) {
  return str[idx] === "'" && idx > 0 && idx + 1 < str.length && /[A-Za-z0-9]/u.test(str[idx - 1]) && /[A-Za-z]/u.test(str[idx + 1])
}

function nmpArePairsBalanced(str) {
  const stack = []
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (nmpIsApostrophe(str, i)) continue
    if (stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop()
    } else if (Object.prototype.hasOwnProperty.call(NMP_OPEN_TO_CLOSE, ch)) {
      stack.push(NMP_OPEN_TO_CLOSE[ch])
    }
  }
  return stack.length === 0
}

/** Extract the next meaningful word or clause chunk for Ctrl/Alt+ArrowRight partial adoption without splitting identifiers, line:col, URLs, or paired delimiters. */
export function nmpNextPartialChunk(text) {
  if (typeof text !== 'string' || text === '') return ''
  // Short clause boundary first (CJK fullwidth punct or ASCII punct followed by whitespace/EOL so `1,000` & `a.co?x=1` & `https://` & `line:42` stay intact).
  const punctMatch = /^(?:[^，。；：！？,;:?!\n]|[,;:?!](?!\s|$)){1,16}(?:[，。；：！？]|[,;:?!](?=\s|$))[ \t]*/u.exec(text)
  if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(text)) {
    if (
      punctMatch &&
      Array.from(punctMatch[0]).length <= 10 &&
      Array.from(punctMatch[0]).length < Array.from(text).length &&
      nmpArePairsBalanced(punctMatch[0])
    ) {
      return punctMatch[0]
    }
    const chars = Array.from(text)
    if (chars.length <= 5) return text
    // Use Intl.Segmenter word boundaries so mixed "检查 config.js" / "运行 `git status`" / "访问 https://example.com" / "(a, b)" / "「配置」" stay intact!
    const wordSeg = getNmpWordSegmenter()
    if (wordSeg !== null) {
      let acc = ''
      let wordCount = 0
      const pairStack = []
      let pairOpenLen = 0
      const segs = [...wordSeg.segment(text)]
      let accCodePoints = 0
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i].segment
        const segOffset = segs[i].index
        const nextSeg = segs[i + 1]?.segment ?? ''
        const nextNextSeg = segs[i + 2]?.segment ?? ''
        const prevEndsConnector = /[./_:\\\-?=&%#@`(["'（“‘「『【《]$/u.test(acc)
        const isUrlPunctGlue = /^[:?=&%#]+$/u.test(seg) && nextSeg !== '' && !/^\s+$/u.test(nextSeg)
        const nextIsUrlPunctGlue = /^[:?=&%#]+$/u.test(nextSeg) && nextNextSeg !== '' && !/^\s+$/u.test(nextNextSeg)
        const isPrefixGlue = /^[@`(["'（“‘「『【《]+$/u.test(seg) && nextSeg !== '' && !/^\s+$/u.test(nextSeg)
        const isConnector = /^[./_\\-]+$/u.test(seg) || isUrlPunctGlue || isPrefixGlue
        // Update bounded paired-delimiter stack character-by-character (skipping contractions/possessives like don't / user's).
        const wasInPair = pairStack.length > 0
        for (let k = 0; k < seg.length; k += 1) {
          const ch = seg[k]
          if (nmpIsApostrophe(text, segOffset + k)) continue
          if (pairStack.length > 0 && pairStack[pairStack.length - 1] === ch) {
            pairStack.pop()
          } else if (Object.prototype.hasOwnProperty.call(NMP_OPEN_TO_CLOSE, ch) && pairStack.length < 4) {
            if (pairStack.length === 0) pairOpenLen = accCodePoints + k
            pairStack.push(NMP_OPEN_TO_CLOSE[ch])
          }
        }
        acc += seg
        // Count code points in O(seg.length) instead of O(N^2) Array.from(acc).length.
        for (let m = 0; m < seg.length; m += 1) {
          const cc = seg.charCodeAt(m)
          if (cc >= 0xd800 && cc <= 0xdbff && m + 1 < seg.length) {
            const lo = seg.charCodeAt(m + 1)
            if (lo >= 0xdc00 && lo <= 0xdfff) m += 1
          }
          accCodePoints += 1
        }
        if (!isConnector && !prevEndsConnector && seg.trim() !== '') wordCount += 1
        const accLen = accCodePoints
        // Stay inside open paired delimiter up to bounded 24-char span (measured from delimiter open) so
        // `` `git commit -m "fix"` `` / `(a, b)` / `"foo, bar"` / `「配置」` stay intact.
        if (pairStack.length > 0 && (accLen - pairOpenLen) < 24) continue
        // Glue trailing path/URL connector (`Rust_` before `(programming_language)`) with following token.
        const accEndsConnector = /[./_\\-]$/u.test(acc) && nextSeg !== '' && !/^\s+$/u.test(nextSeg)
        if (isConnector || accEndsConnector || /^[./_\\-]+$/u.test(nextSeg) || nextIsUrlPunctGlue) continue
        if (wasInPair && pairStack.length === 0 && accLen < 3) continue
        if ((wordCount >= 2 && accLen >= 3) || accLen >= 6) {
          let k = i + 1
          // Absorb trailing closing delimiters & CJK clause punctuation before optional horizontal whitespace.
          while (k < segs.length && /^[`)\]"'”’）」』】》，。；：！？]+$/u.test(segs[k].segment)) {
            acc += segs[k].segment
            k += 1
          }
          if (k < segs.length && /^[ \t]+$/u.test(segs[k].segment)) acc += segs[k].segment
          break
        }
      }
      if (acc !== '') return acc
    }
    return chars.slice(0, Math.min(6, Math.ceil(chars.length / 2))).join('')
  }
  // Latin / code: include any leading whitespace (including newline) + next token + trailing horizontal space.
  const wordMatch = /^\s*\S+[ \t]*/u.exec(text)
  return wordMatch ? wordMatch[0] : text
}

/** Partition remaining ghost text into bounded clickable partial-adoption chunks (max 12). */
export function nmpSplitPartialChunks(text, maxChunks = 12) {
  if (typeof text !== 'string' || text === '') return []
  const limit = Number.isInteger(maxChunks) && maxChunks >= 1 ? maxChunks : 12
  const chunks = []
  let rest = text
  while (rest !== '' && chunks.length < limit - 1) {
    const chunk = nmpNextPartialChunk(rest)
    if (chunk === '' || chunk.length >= rest.length) break
    chunks.push(chunk)
    rest = rest.slice(chunk.length)
  }
  if (rest !== '') chunks.push(rest)
  return chunks
}

/** Normalize Lexical's NBSP (`\u00A0`) trailing space to ASCII space without stripping newlines. */
export function nmpReadPlainInputText(input) {
  if (!input || typeof input.textContent !== 'string') return ''
  return input.textContent.replace(/\u00A0/gu, ' ')
}

function nmpLastTextNode(node) {
  if (!node) return null
  if (node.nodeType === 3) return node.nodeValue && node.nodeValue.length > 0 ? node : null
  for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i -= 1) {
    const found = nmpLastTextNode(node.childNodes[i])
    if (found) return found
  }
  return null
}

/** Fail-closed caret pixel measurement inside the composer for type-ahead prefix continuation. */
export function nmpMeasureCaretPosition(anchor, input, expectedDraft, lineHeightPx = 20, cachedBox = null) {
  if (!anchor || !input || !input.isConnected || typeof window === 'undefined' || typeof window.getSelection !== 'function') return null
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!range.collapsed || (range.startContainer !== input && !input.contains(range.startContainer))) return null
  // Strict end-of-draft verification: fast-path the common end-of-text-node case before allocating two Ranges.
  if (typeof expectedDraft === 'string' && typeof document !== 'undefined' && typeof document.createRange === 'function') {
    const fastEndMatch =
      range.startContainer.nodeType === 3 &&
      range.startOffset === range.startContainer.nodeValue.length &&
      range.startContainer === nmpLastTextNode(input) &&
      nmpReadPlainInputText(input) === expectedDraft
    if (!fastEndMatch) {
      try {
        const afterRange = document.createRange()
        afterRange.setStart(range.endContainer, range.endOffset)
        afterRange.setEnd(input, input.childNodes.length)
        if (afterRange.toString().replace(/\u00A0/gu, ' ') !== '') return null
        const beforeRange = document.createRange()
        beforeRange.setStart(input, 0)
        beforeRange.setEnd(range.startContainer, range.startOffset)
        if (beforeRange.toString().replace(/\u00A0/gu, ' ') !== expectedDraft) return null
      } catch {
        return null
      }
    }
  }
  const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null
  let rect = rects && rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect()
  if (!rect || rect.height <= 0) {
    let textNode = null
    let endOffset = 0
    if (range.startContainer.nodeType === 3 && range.startOffset > 0) {
      textNode = range.startContainer
      endOffset = range.startOffset
    } else if (range.startContainer.nodeType === 1 && range.startOffset > 0) {
      for (let i = range.startOffset - 1; i >= 0; i -= 1) {
        const candidate = nmpLastTextNode(range.startContainer.childNodes[i])
        if (candidate) {
          textNode = candidate
          endOffset = candidate.nodeValue.length
          break
        }
      }
    }
    if (!textNode) {
      const fallback = nmpLastTextNode(input)
      if (fallback) {
        textNode = fallback
        endOffset = fallback.nodeValue.length
      }
    }
    if (textNode && endOffset > 0) {
      try {
        // Surrogate-pair safe step-back so astral emoji / CJK Ext-B never splits mid-codepoint.
        let step = 1
        if (endOffset >= 2) {
          const lo = textNode.nodeValue.charCodeAt(endOffset - 1)
          const hi = textNode.nodeValue.charCodeAt(endOffset - 2)
          if (lo >= 0xDC00 && lo <= 0xDFFF && hi >= 0xD800 && hi <= 0xDBFF) step = 2
        }
        const probe = document.createRange()
        probe.setStart(textNode, Math.max(0, endOffset - step))
        probe.setEnd(textNode, endOffset)
        const r = probe.getBoundingClientRect()
        if (r && r.height > 0) rect = { left: r.right, right: r.right, top: r.top, bottom: r.bottom, height: r.height, width: 1 }
      } catch {
        return null
      }
    }
  }
  if (!rect || rect.height <= 0) return null
  let dir = cachedBox?.direction
  let padLeft = cachedBox?.padLeft ?? cachedBox?.paddingLeft
  let padRight = cachedBox?.padRight ?? cachedBox?.paddingRight
  let padBottom = cachedBox?.padBottom ?? cachedBox?.paddingBottom
  let borderLeft = cachedBox?.borderLeft
  let borderRight = cachedBox?.borderRight
  let borderBottom = cachedBox?.borderBottom
  if (cachedBox === null || cachedBox === undefined) {
    const cs = window.getComputedStyle(input)
    dir = cs.direction
    padLeft = Number.parseFloat(cs.paddingLeft) || 0
    padRight = Number.parseFloat(cs.paddingRight) || 0
    padBottom = Number.parseFloat(cs.paddingBottom) || 0
    borderLeft = Number.parseFloat(cs.borderLeftWidth) || 0
    borderRight = Number.parseFloat(cs.borderRightWidth) || 0
    borderBottom = Number.parseFloat(cs.borderBottomWidth) || 0
  }
  const scrollbarW = cachedBox !== null && cachedBox !== undefined && typeof cachedBox.scrollbarW === 'number'
    ? cachedBox.scrollbarW
    : (input.clientWidth > 0 ? Math.max(0, input.offsetWidth - borderLeft - borderRight - input.clientWidth) : 0)
  if (dir === 'rtl') return null
  const inputRect = input.getBoundingClientRect()
  const anchorRect = anchor.getBoundingClientRect()
  const contentLeft = inputRect.left + borderLeft + padLeft
  const contentWidth = Math.max(48, inputRect.width - borderLeft - borderRight - scrollbarW - padLeft - padRight)
  if (rect.top < inputRect.top - 4 || rect.bottom > inputRect.bottom + 4) return null
  if (rect.left < contentLeft - 2 || rect.left > inputRect.right - borderRight - scrollbarW - padRight + 2) return null
  const lh = Number.isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx : rect.height
  const lineTop = rect.top - Math.max(0, (lh - rect.height) / 2)
  const maxHeightPx = Math.min(lh * 2 + 4, Math.max(0, inputRect.bottom - borderBottom - padBottom - lineTop))
  if (maxHeightPx < lh * 0.8) return null
  const indentPx = Math.max(0, rect.left - contentLeft)
  const singleLine = maxHeightPx < lh * 1.8
  if (indentPx > contentWidth - 56 && singleLine) return null
  const topPx = lineTop - anchorRect.top
  return { topPx, indentPx, maxHeightPx, singleLine }
}

function nmpReadAdoption(runtime, painted, card, input) {
  if (!painted || input === null || !input.isConnected || !editorHasFocus(input)) return null
  if (input.childElementCount > 0 && input.querySelector?.('[data-composer-quote], [data-composer-chip]')) return null
  const env = runtime.getLatestEnv()
  if (env === null || env.sessionId !== painted.sessionId) return null
  const expectedDraft = typeof painted.matchedPrefix === 'string' ? painted.matchedPrefix : ''
  const offer = runtime.prepareAdoption({
    ...env,
    canEdit: env.canEdit === true && readEditorWritable(input) && nmpReadPlainInputText(input) === expectedDraft &&
      (input.getAttribute('data-phase') ?? 'plain') === 'plain',
    composing: runtime.signalsStore.getSnapshot().composing === true || readComposing(input),
    menuOpen: env.pendingInteraction === true || hasOpenMenuOrDialog(card),
    windowVisible: pageVisible(),
    windowFocused: pageFocused(),
    focused: editorHasFocus(input),
  })
  return offer?.suggestionId === painted.suggestionId && offer.index === painted.candidateIndex ? offer : null
}

/** Commit only the painted candidate and only through the native synchronous edit. */
export function nmpAdoptSuggestion({ runtime, painted, card, actions, send = false }) {
  const input = findInput(card)
  if (typeof actions?.captureInsertion !== 'function' || typeof actions?.insertText !== 'function') return false
  const readOffer = () => nmpReadAdoption(runtime, painted, card, input)
  const offer = readOffer()
  if (offer === null) return false
  const textToInsert = typeof offer.insertText === 'string' ? offer.insertText : offer.text
  const expectedOffset = typeof offer.matchedPrefix === 'string' ? offer.matchedPrefix.length : 0
  // Strict zero-send invariant: partial / continuation completion NEVER calls submit().
  const allowSend = send && expectedOffset === 0
  let span = actions.captureInsertion()
  if (span == null || span.start !== span.end || span.start !== expectedOffset) return false
  if (span.draftRev !== offer.draftRev) {
    runtime.markInsertRejected(offer)
    return false
  }
  if (span.start === 0 && !nmpPrepareComposerUndo(input, () => {
    if (!input.isConnected || findInput(card) !== input || runtime.assistStore.getSnapshot() !== painted ||
      readOffer() === null) return false
    const currentSpan = actions.captureInsertion()
    if (currentSpan?.draftRev !== offer.draftRev || currentSpan.start !== 0 || currentSpan.end !== 0) return false
    span = currentSpan
    return true
  })) return false
  if (actions.insertText(textToInsert, span) !== true) {
    runtime.markInsertRejected(offer)
    return false
  }
  if (allowSend) {
    try {
      actions.submit()
    } catch {
      runtime.noteSendFeedback(offer.sessionId, 'send-outcome-unknown')
    }
  }
  runtime.markAccepted(allowSend ? { ...offer, sent: true } : offer)
  return true
}

/** Commit an arbitrary strict prefix of the remaining suggestion into the draft without ever submitting. */
export function nmpAdoptPrefixChunk({ runtime, painted, card, actions, prefixText }) {
  const input = findInput(card)
  if (typeof actions?.captureInsertion !== 'function' || typeof actions?.insertText !== 'function') return false
  const offer = nmpReadAdoption(runtime, painted, card, input)
  if (offer === null) return false
  const remaining = typeof offer.insertText === 'string' ? offer.insertText : offer.text
  if (typeof prefixText !== 'string' || prefixText === '' || !remaining.startsWith(prefixText)) return false
  // Final chunk completes the suggestion -> delegate to full draft-only adoption & markAccepted.
  if (prefixText === remaining) return nmpAdoptSuggestion({ runtime, painted, card, actions, send: false })
  const expectedOffset = typeof offer.matchedPrefix === 'string' ? offer.matchedPrefix.length : 0
  let span = actions.captureInsertion()
  if (span == null || span.start !== span.end || span.start !== expectedOffset) return false
  if (span.draftRev !== offer.draftRev) {
    runtime.markInsertRejected(offer)
    return false
  }
  if (span.start === 0 && !nmpPrepareComposerUndo(input, () => {
    if (!input.isConnected || findInput(card) !== input || runtime.assistStore.getSnapshot() !== painted ||
      nmpReadAdoption(runtime, painted, card, input) === null) return false
    const currentSpan = actions.captureInsertion()
    if (currentSpan?.draftRev !== offer.draftRev || currentSpan.start !== 0 || currentSpan.end !== 0) return false
    span = currentSpan
    return true
  })) return false
  if (actions.insertText(prefixText, span) !== true) {
    runtime.markInsertRejected(offer)
    return false
  }
  // Synchronously advance continuation state so rapid Ctrl+→ / chunk click / Tab never races post-paint effects.
  const postSpan = actions.captureInsertion()
  if (typeof runtime.notePartialInserted === 'function') {
    runtime.notePartialInserted(offer, prefixText, postSpan?.draftRev)
  }
  return true
}

/** Commit a partial prefix (Ctrl+ArrowRight) into the draft without submitting; keeps remaining suffix alive for multi-step adoption. */
export function nmpAdoptPartialSuggestion({ runtime, painted, card, actions }) {
  const input = findInput(card)
  const offer = nmpReadAdoption(runtime, painted, card, input)
  if (offer === null) return false
  const remaining = typeof offer.insertText === 'string' ? offer.insertText : offer.text
  const chunk = nmpNextPartialChunk(remaining)
  if (chunk === '') return false
  return nmpAdoptPrefixChunk({ runtime, painted, card, actions, prefixText: chunk })
}

/**
 * A send gesture that did not submit: fill the draft when the suggestion is still
 * adoptable, otherwise leave the offer as it is, and always say it was not sent.
 * Never submits; a rejected or unconfirmed send must not reach the host submit
 * path. Returns whether the draft was filled.
 */
export function nmpFallbackToDraft({ runtime, painted, card, input, actions, reason }) {
  const inserted = nmpReadAdoption(runtime, painted, card, input) !== null &&
    nmpAdoptSuggestion({ runtime, painted, card, actions, send: false })
  runtime.noteSendFeedback(painted.sessionId, inserted ? 'send-draft-only' : reason)
  return inserted
}

/** Wait for one Host grant without allowing a stale gesture or truncated preview to submit (N20/R30/R46). */
export async function nmpClaimAndAdopt({ runtime, painted, card, input, actions, signal, isCurrent, checkFullPreview }) {
  const started = performance.now()
  const reason = await runtime.claimSend(painted, signal)
  if (signal.aborted || !isCurrent() || input !== findInput(card) || nmpReadAdoption(runtime, painted, card, input) === null) return
  if (performance.now() - started >= SEND_CLAIM_TIMEOUT_MS) {
    // Hit the exact timeout boundary before external fallback timer fired: fill draft only and report.
    nmpFallbackToDraft({ runtime, painted, card, input, actions, reason: 'send-interrupted' })
    return
  }
  if (typeof checkFullPreview === 'function' && checkFullPreview() !== true) {
    // Preview narrowed / truncated while waiting for Host grant: never submit; fill draft only if still valid.
    nmpFallbackToDraft({ runtime, painted, card, input, actions, reason: 'send-draft-only' })
    return
  }
  if (reason === '') {
    // The Host already consumed this turn's grant: insert and submit exactly once;
    // if the insertion is refused, say so instead of failing silently.
    if (!nmpAdoptSuggestion({ runtime, painted, card, actions, send: true })) {
      runtime.noteSendFeedback(painted.sessionId, 'send-interrupted')
    }
    return
  }
  // Denied, timed out or unable to send: Tab no longer does nothing. The key was
  // already claimed for the gesture, so fill the draft (never submit) and report.
  nmpFallbackToDraft({ runtime, painted, card, input, actions, reason })
}

/** Subscribe to a tiny store with the current snapshot. */
function useStore(react, store) {
  return react.useSyncExternalStore(store.subscribe, store.getSnapshot)
}

/**
 * Build the overlay component bound to one client runtime.
 * @param {object} react - host-provided React namespace.
 * @param {object} runtime - controller runtime.
 * @param {(key: string) => string} t - translate for the plugin namespace.
 */
export function createOverlayComponent(react, runtime, t) {
  const { createElement: h, useEffect, useLayoutEffect, useMemo, useRef, useState } = react
  let warnedMissingProps = false

  return function NextMessageGhostOverlay(props) {
    const { sessionId, useInput, inputActions, useSession, useChat, useSessionStatus } = props
    const anchorRef = useRef(null)
    const textRef = useRef(null)
    const deckRef = useRef(null)
    const deckRowIndicesRef = useRef([])
    const deckPointerPosRef = useRef({ x: -1, y: -1 })
    const deckScrollbarDragRef = useRef(false)
    const deckScrollbarCleanupRef = useRef(null)
    useEffect(() => () => {
      deckScrollbarCleanupRef.current?.()
      deckScrollbarCleanupRef.current = null
    }, [])
    const partialModHeldRef = useRef(false)
    const measuredFullPreviewKeyRef = useRef('')
    const inputActionsRef = useRef(inputActions)
    inputActionsRef.current = inputActions
    const visibleRef = useRef(null)
    const sendingRef = useRef(null)
    const adoptRef = useRef(null)
    const syncVisibleRefFromStore = () => {
      const s = runtime.assistStore.getSnapshot()
      // Never promote null -> offered before React paints & measures fit/caretPos (P1-2).
      if (visibleRef.current !== null && s.status === 'offered' && visibleRef.current.suggestionId === s.suggestionId) {
        visibleRef.current = s
      } else if (s.status !== 'offered') {
        visibleRef.current = null
      }
      return visibleRef.current
    }
    const [geometry, setGeometry] = useState(null)
    const [caretPos, setCaretPos] = useState(null)
    const [fit, setFit] = useState(null)
    // Fail-closed until rendered layout actually measures textRef as unclipped (N20/R23/R46).
    const [fullPreview, setFullPreview] = useState(false)
    const [domEnv, setDomEnv] = useState(null)
    const [partialModHeld, setPartialModHeld] = useState(false)
    const [hoverChunkIdx, setHoverChunkIdx] = useState(-1)
    const [deckOpen, setDeckOpen] = useState(false)
    const [deckFilter, setDeckFilter] = useState('')
    const [deckFilterFocused, setDeckFilterFocused] = useState(false)
    const [deckRect, setDeckRect] = useState(null)
    const deckListId = typeof react.useId === 'function' ? react.useId() : 'nmp-deck-list'
    const lastAnnouncedRef = useRef({ key: '', text: '' })
    const deckOpenRef = useRef(false)
    deckOpenRef.current = deckOpen
    const fullPreviewRef = useRef(false)
    fullPreviewRef.current = fullPreview

    if (typeof useChat !== 'function' || typeof useSession !== 'function' || typeof useInput !== 'function') {
      if (!warnedMissingProps) {
        warnedMissingProps = true
        console.warn('[next-message-predictor] conversation.input.overlay props are incomplete; ghost stays off')
      }
    }

    const draft = typeof useInput === 'function' ? useInput((state) => state.draft) : ''
    const draftRev = typeof useInput === 'function' ? useInput((state) => state.draftRev) : 0
    const occurrences = typeof useInput === 'function' ? useInput((state) => state.occurrences) : EMPTY_NODES
    const attachmentIds = typeof useInput === 'function' ? useInput((state) => state.attachmentIds) : EMPTY_NODES
    const claim = typeof useInput === 'function' ? useInput((state) => state.claim) : undefined
    const phase = typeof useInput === 'function' ? useInput((state) => state.phase) : 'plain'
    const queue = typeof useInput === 'function' ? useInput((state) => state.queue) : EMPTY_NODES
    const running = typeof useSession === 'function' ? useSession((state) => state.running === true) : false
    const sessionBlank = typeof useSession === 'function' ? useSession((state) => state.blank === true) : false
    const sessionRemoved = typeof useSession === 'function' ? useSession((state) => state.removed === true) : false
    const awaitingFirstTurn =
      typeof useSession === 'function' ? useSession((state) => state.awaitingFirstTurn === true) : false
    const subagent = typeof useSession === 'function' ? useSession((state) => state.subagent ?? null) : null
    // Single primitive-string useChat selector: observes in-place DSH 0.4+ `turn-tail` mutations
    // while avoiding React re-renders during streaming token frames.
    const chatTurnKey = typeof useChat === 'function' ? useChat(selectChatTurnKey) : 'T:0:-'
    const chatParsed = useMemo(() => parseChatTurnKey(chatTurnKey), [chatTurnKey])
    const candidate = chatParsed.candidate
    const nodeCount = chatParsed.nodeCount
    const pendingInteraction =
      typeof useSessionStatus === 'function' && typeof sessionId === 'string'
        ? useSessionStatus((map) => (map === undefined || map === null ? undefined : map.get(sessionId)?.pendingInteraction))
        : undefined
    const assist = useStore(react, runtime.assistStore)
    const prevCandidatesLenRef = useRef(0)
    useEffect(() => {
      const curLen = assist.candidates.length
      const droppedFromMulti = prevCandidatesLenRef.current >= 2 && curLen < 2
      prevCandidatesLenRef.current = curLen
      if (!deckOpen || curLen < 2) {
        if (deckOpen && deckFilterFocused) {
          const ae = document.activeElement
          if (!ae || ae === document.body || !ae.isConnected) {
            findInput(findCard(anchorRef.current))?.focus?.()
          }
        }
        if (deckOpen && (curLen === 0 || (droppedFromMulti && fullPreviewRef.current !== false))) {
          setDeckOpen(false)
        }
        setDeckFilter('')
        setDeckFilterFocused(false)
      }
    }, [deckOpen, assist.candidates.length])
    const configState = useStore(react, runtime.configStore)
    const sessionState = useStore(react, runtime.sessionStore)
    const signals = useStore(react, runtime.signalsStore)
    const notice = useStore(react, runtime.noticeStore)
    // Subscribed for the interface language: render again when it changes.
    useStore(react, runtime.shellStore)
    // Strings name the predict shortcut as `{key}`; show whatever the user set.
    const keyLabel = useMemo(() => formatShortcut(configState.config.predictShortcut), [configState.config.predictShortcut])
    const tk = (key) => t(key).split('{key}').join(keyLabel)

    // Observe editor changes within the composer. Portal changes refresh the
    // snapshot only when the visible menu state changes.
    useEffect(() => {
      const card = findCard(anchorRef.current)
      if (card === null) return undefined
      let scheduled
      let portalScheduled
      let compositionEndTimer
      let menuOpen = hasOpenMenuOrDialog(card)
      const initInput = findInput(card)
      let writable = readEditorWritable(initInput)
      let hasInput = initInput !== null
      const signalsStoreGetComposing = () => runtime.signalsStore.getSnapshot().composing === true
      const syncComposing = () => runtime.noteComposing(readComposing(findInput(card)))
      const onMutation = (records) => {
        const input = findInput(card)
        const anchorEl = anchorRef.current
        // Ignore our own overlay DOM updates AND plain Lexical typing childList mutations inside input.
        if (Array.isArray(records) && records.every((r) => {
          const target = r?.target
          if (target == null) return false
          if (anchorEl !== null && anchorEl.contains(target)) return true
          if (r.type === 'childList' && input !== null && (target === input || input.contains(target))) return true
          return false
        })) return
        if (scheduled !== undefined) return
        scheduled = setTimeout(() => {
          scheduled = undefined
          const curInput = findInput(card)
          const nextMenuOpen = hasOpenMenuOrDialog(card)
          const nextWritable = readEditorWritable(curInput)
          const nextHasInput = curInput !== null
          const prevComposing = signalsStoreGetComposing()
          const nextComposing = readComposing(curInput)
          runtime.noteComposing(nextComposing)
          if (nextMenuOpen !== menuOpen || nextComposing !== prevComposing || nextWritable !== writable || nextHasInput !== hasInput) {
            menuOpen = nextMenuOpen
            writable = nextWritable
            hasInput = nextHasInput
            runtime.noteDomMutation()
          }
        }, 80)
      }
      const onPortalMutation = (records) => {
        if (portalScheduled !== undefined) return
        // Ignore streaming chat token mutations and our own overlay anchor DOM updates.
        const anchorEl = anchorRef.current
        const relevant = Array.isArray(records) && records.some((record) => {
          const target = record?.target
          if (anchorEl !== null && target != null && anchorEl.contains(target)) return false
          if (record.type === 'attributes') {
            const attr = record.attributeName
            if (attr === 'role' || attr === 'aria-modal') return true
            if (target?.matches?.(PAGE_DIALOG_SELECTOR_STR)) return true
            return menuOpen && (attr === 'hidden' || attr === 'inert' || attr === 'aria-hidden')
          }
          for (const node of record.addedNodes) {
            if (node && node.nodeType === 1 && !(anchorEl !== null && anchorEl.contains(node))) {
              if (node.matches?.(PAGE_DIALOG_SELECTOR_STR) || (!NMP_INLINE_SKIP_TAGS.has(node.tagName) && node.firstElementChild !== null && node.querySelector?.(PAGE_DIALOG_SELECTOR_STR))) return true
            }
          }
          for (const node of record.removedNodes) {
            if (node && node.nodeType === 1 && !(anchorEl !== null && anchorEl.contains(node))) {
              if (node.matches?.(PAGE_DIALOG_SELECTOR_STR) || (!NMP_INLINE_SKIP_TAGS.has(node.tagName) && node.firstElementChild !== null && node.querySelector?.(PAGE_DIALOG_SELECTOR_STR))) return true
            }
          }
          return false
        })
        if (!relevant) return
        portalScheduled = setTimeout(() => {
          portalScheduled = undefined
          const nextMenuOpen = hasOpenMenuOrDialog(card)
          if (menuOpen === nextMenuOpen) return
          menuOpen = nextMenuOpen
          runtime.noteDomMutation()
        }, 80)
      }
      let observer
      let portalObserver
      if (typeof MutationObserver === 'function') {
        observer = new MutationObserver(onMutation)
        observer.observe(card, {
          attributes: true,
          attributeFilter: ['data-composer-composing', 'aria-expanded', 'aria-modal', 'role', 'aria-disabled', 'aria-readonly', 'contenteditable'],
          childList: true,
          subtree: true,
        })
        if (document.body) {
          portalObserver = new MutationObserver(onPortalMutation)
          portalObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['role', 'aria-modal', 'hidden', 'inert', 'aria-hidden'],
            childList: true,
            subtree: true,
          })
        }
      }
      const onCompositionStart = (event) => {
        if (eventInsideCard(event, card)) runtime.noteComposing(true)
      }
      const onCompositionEnd = (event) => {
        if (!eventInsideCard(event, card)) return
        onMutation()
        clearTimeout(compositionEndTimer)
        compositionEndTimer = setTimeout(syncComposing, 0)
      }
      const onFocusOut = (event) => {
        if (eventInsideCard(event, card)) syncComposing()
      }
      document.addEventListener('compositionstart', onCompositionStart, true)
      document.addEventListener('compositionend', onCompositionEnd, true)
      document.addEventListener('focusout', onFocusOut, true)
      syncComposing()
      return () => {
        if (observer !== undefined) observer.disconnect()
        portalObserver?.disconnect()
        if (scheduled !== undefined) clearTimeout(scheduled)
        if (portalScheduled !== undefined) clearTimeout(portalScheduled)
        clearTimeout(compositionEndTimer)
        document.removeEventListener('compositionstart', onCompositionStart, true)
        document.removeEventListener('compositionend', onCompositionEnd, true)
        document.removeEventListener('focusout', onFocusOut, true)
        runtime.noteComposing(false)
      }
    }, [sessionId])

    useLayoutEffect(() => () => sendingRef.current?.abort(), [sessionId, inputActions])
    useEffect(() => () => runtime.detachView(sessionId), [sessionId])
    useEffect(() => runtime.noteLegacy(chatParsed), [chatParsed])

    const env = useMemo(() => (domEnv === null ? null : {
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      turnId: candidate === null ? '' : `t${candidate.turn}a${candidate.assistantSeq}`,
      completedEventSeq: candidate === null ? 0 : candidate.completedEventSeq,
      branchEpoch: 'v1',
      contextRevision: `${nodeCount}:${candidate === null ? 0 : candidate.assistantSeq}`,
      running,
      hasFinalText: candidate !== null,
      sessionBlank,
      sessionRemoved,
      awaitingFirstTurn,
      canManageSession: subagent === null && !sessionRemoved,
      draft: typeof draft === 'string' ? draft : '',
      draftRev: typeof draftRev === 'number' ? draftRev : 0,
      occurrencesCount: Array.isArray(occurrences) ? occurrences.length : 0,
      attachmentCount: Array.isArray(attachmentIds) ? attachmentIds.length : 0,
      claimed: claim !== undefined && claim !== null,
      phase: typeof phase === 'string' ? phase : 'plain',
      queuedCount: Array.isArray(queue) ? queue.length : 0,
      pendingInteraction: pendingInteraction !== undefined && pendingInteraction !== null,
      ...domEnv,
    }), [
      sessionId, candidate, nodeCount, running, sessionBlank, sessionRemoved, awaitingFirstTurn, subagent,
      draft, draftRev, occurrences, attachmentIds, claim, phase, queue, pendingInteraction, domEnv,
    ])

    // Compute the current view snapshot from React-owned state plus DOM facts;
    // run in useLayoutEffect before browser paint so type-ahead / partial-adopt / backspace never flicker 1 frame.
    // Split domEnv (7 DOM fields) from React-derived fields so typing never causes an extra synchronous setEnv render.
    useLayoutEffect(() => {
      const anchor = anchorRef.current
      const card = findCard(anchor)
      const input = findInput(card)
      const session = {
        blank: sessionBlank,
        removed: sessionRemoved,
        awaitingFirstTurn,
        subagent,
      }
      const nextDom = {
        canEdit: readCanEdit(input, session),
        composing: signals.composing === true || readComposing(input),
        menuOpen:
          (pendingInteraction !== undefined && pendingInteraction !== null) || hasOpenMenuOrDialog(card),
        windowVisible: pageVisible(),
        windowFocused: pageFocused(),
        focused: editorHasFocus(input) || (deckOpenRef.current && (deckFilterFocused || deckRef.current?.contains?.(document.activeElement) === true)),
        inputMissing: input === null,
      }
      const nextEnv = {
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        turnId: candidate === null ? '' : `t${candidate.turn}a${candidate.assistantSeq}`,
        completedEventSeq: candidate === null ? 0 : candidate.completedEventSeq,
        branchEpoch: 'v1',
        contextRevision: `${nodeCount}:${candidate === null ? 0 : candidate.assistantSeq}`,
        running,
        hasFinalText: candidate !== null,
        sessionBlank,
        sessionRemoved,
        awaitingFirstTurn,
        canManageSession: subagent === null && !sessionRemoved,
        draft: typeof draft === 'string' ? draft : '',
        draftRev: typeof draftRev === 'number' ? draftRev : 0,
        occurrencesCount: Array.isArray(occurrences) ? occurrences.length : 0,
        attachmentCount: Array.isArray(attachmentIds) ? attachmentIds.length : 0,
        claimed: claim !== undefined && claim !== null,
        phase: typeof phase === 'string' ? phase : 'plain',
        queuedCount: Array.isArray(queue) ? queue.length : 0,
        pendingInteraction: pendingInteraction !== undefined && pendingInteraction !== null,
        ...nextDom,
      }
      setDomEnv((previous) => (sameEnv(previous, nextDom) ? previous : nextDom))
      runtime.sync(nextEnv)
    }, [
      sessionId, candidate, nodeCount, running, sessionBlank, sessionRemoved, awaitingFirstTurn, subagent,
      draft, draftRev, occurrences, attachmentIds, claim, phase, queue,
      signals.composing, signals.menuTick, pendingInteraction,
      configState, sessionState, deckOpen, deckFilterFocused,
    ])

    const isPrefixMatched =
      assist.matchedPrefix !== '' &&
      draft === assist.matchedPrefix &&
      nmpPrefixMatches(assist.text, draft)

    const visible =
      assist.status === 'offered' &&
      assist.text !== '' &&
      env !== null &&
      env.sessionId === sessionId &&
      !running &&
      (candidate?.completedEventSeq ?? 0) === assist.completedEventSeq &&
      (draft === '' || isPrefixMatched) &&
      draftRev === assist.offerDraftRev &&
      signals.composing !== true &&
      runtime.canDisplayOffer(env)

    // Manual trigger feedback: same grey text position as a suggestion, but it is
    // not a suggestion (no Tab, no ghost marker). Only for this session's empty input.
    const DECK_INTENTS = [
      ['continue', 'ghost.intentContinue'],
      ['verify', 'ghost.intentVerify'],
      ['explain', 'ghost.intentExplain'],
      ['shorter', 'ghost.intentShorter'],
    ]
    const intentLabelOf = (intentId) => {
      const hit = DECK_INTENTS.find(([id]) => id === intentId)
      return hit ? t(hit[1]) : ''
    }
    let noticeText = ''
    if (!visible && ['predicting', 'none'].includes(notice.kind) && notice.sessionId === sessionId && draft === '' && signals.composing !== true) {
      if (notice.kind === 'predicting') {
        const iLabel = notice.intent ? intentLabelOf(notice.intent) : ''
        noticeText = iLabel !== '' ? `${t('ghost.predicting')} · ${iLabel}` : t('ghost.predicting')
      } else {
        // "The model had nothing to say" needs no further explanation.
        const reasonText = notice.reason === 'model-abstained' ? '' : nmpLookupCode(t, 'reason', notice.reason)
        noticeText = reasonText === '' ? t('ghost.none') : `${t('ghost.none')}${t('ghost.noneBecause')}${reasonText}`
      }
    }
    // A "no suggestion" notice leaves by itself (longer on retryable errors or abstain steer pills); typing or a new turn clears it sooner.
    const isRetryableNoticeReason = notice.kind === 'none' && ['timeout', 'transport', 'busy', 'stream-failed'].includes(notice.reason)
    const isSteerableAbstain = notice.kind === 'none' && (notice.reason === 'model-abstained' || notice.reason === 'repeated-suggestion') &&
      Boolean(env?.turnId) && typeof runtime.canSteerManually === 'function' && runtime.canSteerManually()
    const isSteerableAbstainRef = useRef(false)
    isSteerableAbstainRef.current = isSteerableAbstain
    const isRetryableNoticeRef = useRef(false)
    isRetryableNoticeRef.current = isRetryableNoticeReason
    useEffect(() => {
      if (notice.kind !== 'none' && notice.kind !== 'send-feedback' && notice.kind !== 'pin-feedback') return undefined
      const delayMs = isRetryableNoticeRef.current || isSteerableAbstainRef.current ? 6000 : 3500
      const timer = setTimeout(() => runtime.clearNotice(), delayMs)
      return () => clearTimeout(timer)
    }, [notice.kind, notice.at, notice.seq])
    useEffect(() => {
      // A send/pin note stays readable after its own draft fill or reload toast;
      // it still clears on a session switch or after the 3.5 s timer above.
      if (notice.kind === 'send-feedback') {
        if (notice.sessionId !== sessionId) runtime.clearNotice()
      } else if (notice.kind === 'pin-feedback') {
        if (notice.sessionId !== '' && notice.sessionId !== sessionId) runtime.clearNotice()
      } else if (notice.kind !== '' && (draft !== '' || notice.sessionId !== sessionId)) runtime.clearNotice()
    }, [notice.kind, notice.sessionId, draft, sessionId])

    // Always-there "predict" button at the right edge of the empty input: the
    // mouse equivalent of Alt+\. Hidden while typing (it would sit on the text),
    // while a suggestion shows (that has its own chips) and while a request runs.
    const wantButton =
      configState.ready === true &&
      configState.config.enabled === true &&
      configState.config.showPredictButton !== false &&
      sessionState.available === true &&
      sessionState.sessionId === sessionId &&
      !sessionState.paused &&
      !sessionState.pending &&
      sessionState.terminal !== 'accepted' &&
      !visible &&
      env !== null &&
      env.sessionId === sessionId &&
      draft === '' &&
      env.canEdit === true &&
      env.phase === 'plain' &&
      signals.composing !== true &&
      assist.status !== 'requesting' &&
      assist.status !== 'conflict' &&
      notice.kind !== 'predicting' &&
      notice.kind !== 'pin-feedback' &&
      notice.kind !== 'send-feedback' &&
      noticeText === ''

    // Consolidate geometry need so state transitions (wantButton -> predicting -> offered -> send-feedback)
    // do not tear down ResizeObserver or flash geometry to null.
    const needGeometry = visible || noticeText !== '' || wantButton ||
      (notice.kind === 'send-feedback' && notice.sessionId === sessionId) ||
      (notice.kind === 'pin-feedback' && (notice.sessionId === '' || notice.sessionId === sessionId))
    useLayoutEffect(() => {
      if (!needGeometry) {
        setGeometry(null)
        return undefined
      }
      const anchor = anchorRef.current
      const card = findCard(anchor)
      const input = findInput(card)
      if (anchor === null || card === null || input === null) return undefined
      let rafId = 0
      const measure = () => {
        const next = measureEditor(anchor, card, input)
        setGeometry((previous) => sameEnv(previous, next) ? previous : next)
      }
      const scheduleMeasure = () => {
        if (rafId !== 0) return
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => {
            rafId = 0
            measure()
          })
        } else {
          measure()
        }
      }
      const onScroll = (event) => {
        const target = event?.target
        if (target !== window && target !== document && !(typeof Node === 'function' && target instanceof Node && (target.contains(card) || card.contains(target)))) {
          return
        }
        scheduleMeasure()
      }
      measure()
      const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleMeasure) : null
      if (observer !== null) {
        observer.observe(input)
        observer.observe(card)
      }
      window.addEventListener('resize', scheduleMeasure)
      window.addEventListener('scroll', onScroll, true)
      return () => {
        if (rafId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        if (observer !== null) observer.disconnect()
        window.removeEventListener('resize', scheduleMeasure)
        window.removeEventListener('scroll', onScroll, true)
        setGeometry(null)
      }
    }, [sessionId, needGeometry, env?.inputMissing])

    const isContinuation = visible && assist.matchedPrefix !== '' && draft === assist.matchedPrefix && nmpPrefixMatches(assist.text, draft)
    // Measure exact caret pixel position for type-ahead prefix continuation (fail-closed: null hides continuation).
    useLayoutEffect(() => {
      if (!isContinuation || !env?.focused || geometry === null) {
        setCaretPos(null)
        return undefined
      }
      const card = findCard(anchorRef.current)
      const input = findInput(card)
      let rafId = 0
      const updateCaret = () => {
        const curInput = input?.isConnected ? input : findInput(findCard(anchorRef.current))
        const next = nmpMeasureCaretPosition(anchorRef.current, curInput, draft, geometry.lineHeightPx, geometry)
        setCaretPos((prev) => (
          prev && next &&
          Math.abs(prev.topPx - next.topPx) < 0.5 &&
          Math.abs(prev.indentPx - next.indentPx) < 0.5 &&
          Math.abs((prev.maxHeightPx ?? 0) - (next.maxHeightPx ?? 0)) < 0.5 &&
          prev.singleLine === next.singleLine
            ? prev
            : next
        ))
        return next
      }
      const scheduleCaret = () => {
        if (rafId !== 0) return
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => {
            rafId = 0
            updateCaret()
          })
        } else {
          updateCaret()
        }
      }
      const onSelChange = () => {
        const curInput = input?.isConnected ? input : findInput(findCard(anchorRef.current))
        if (curInput !== null && document.activeElement !== curInput) return
        scheduleCaret()
      }
      if (updateCaret() === null) scheduleCaret()
      document.addEventListener('selectionchange', onSelChange)
      input?.addEventListener('scroll', scheduleCaret, { passive: true })
      window.addEventListener('resize', scheduleCaret)
      return () => {
        if (rafId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        document.removeEventListener('selectionchange', onSelChange)
        input?.removeEventListener('scroll', scheduleCaret)
        window.removeEventListener('resize', scheduleCaret)
      }
    }, [isContinuation, env?.focused, geometry, draft, draftRev])

    // The suggestion owns Tab once it has been measured and painted (`showGhost`).
    // A long one is not hidden any more: it is clamped to two lines with an
    // ellipsis and Tab still fills in the complete text (B08).
    // Guard against ResizeObserver oscillation when sendOnTab toggles button width at a 2-line boundary:
    // include focus & sendOnTab state in measureKey so focusing a previously-blurred composer can re-enable fullPreview!
    const fullPreviewLatchRef = useRef({ key: '', lockedFalse: false })
    useLayoutEffect(() => {
      if (!visible || geometry === null || isContinuation) {
        if (isContinuation && visible && geometry !== null) {
          setFit((prev) => (prev !== null && prev.suggestionId === assist.suggestionId ? prev : { suggestionId: assist.suggestionId }))
        } else {
          setFit((prev) => (prev === null ? prev : null))
        }
        setFullPreview((prev) => (prev === false ? prev : false))
        fullPreviewLatchRef.current = { key: '', lockedFalse: false }
        return undefined
      }
      const measureKey = `${assist.suggestionId}:${assist.candidateIndex}:${Math.round(geometry.width)}:${env?.focused ? 1 : 0}:${configState.config.sendOnTab ? 1 : 0}`
      if (fullPreviewLatchRef.current.key !== measureKey) {
        fullPreviewLatchRef.current = { key: measureKey, lockedFalse: false }
      }
      setFit((prev) => (prev !== null && prev.suggestionId === assist.suggestionId ? prev : { suggestionId: assist.suggestionId }))
      const currentPreviewKey = `${assist.suggestionId}:${assist.candidateIndex}`
      const checkFull = () => {
        if (partialModHeldRef.current === true) return
        const ok = nmpIsFullPreviewVisible(textRef.current)
        if (!ok) {
          fullPreviewLatchRef.current.lockedFalse = true
          measuredFullPreviewKeyRef.current = ''
          setFullPreview(false)
        } else if (!fullPreviewLatchRef.current.lockedFalse) {
          measuredFullPreviewKeyRef.current = currentPreviewKey
          setFullPreview(true)
        }
      }
      checkFull()
      const textEl = textRef.current
      if (textEl === null || typeof ResizeObserver !== 'function') return undefined
      let checkFullRaf = 0
      const scheduleCheckFull = () => {
        if (checkFullRaf !== 0) return
        if (typeof requestAnimationFrame === 'function') {
          checkFullRaf = requestAnimationFrame(() => { checkFullRaf = 0; checkFull() })
        } else {
          checkFull()
        }
      }
      const observer = new ResizeObserver(scheduleCheckFull)
      observer.observe(textEl)
      return () => {
        if (checkFullRaf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(checkFullRaf)
        observer.disconnect()
      }
    }, [visible, isContinuation, geometry, assist.text, assist.suggestionId, assist.candidateIndex, assist.candidates.length, env?.focused, configState.config.sendOnTab])

    const showGhost = visible && geometry !== null && fit !== null && fit.suggestionId === assist.suggestionId && (!isContinuation || caretPos !== null)
    useLayoutEffect(() => {
      visibleRef.current = showGhost ? assist : null
      // Revoke even if a later render restores the previous draft or candidate.
      if (!showGhost || !env?.focused || !env?.canEdit || draft !== '' ||
        draftRev !== assist.offerDraftRev || running || phase !== 'plain' ||
        attachmentIds?.length || occurrences?.length || queue?.length || claim || pendingInteraction) {
        sendingRef.current?.abort()
      }
    }, [showGhost, assist, env, draft, draftRev, running, phase, attachmentIds, occurrences, queue, claim, pendingInteraction])
    // O01: 只有真正画到输入框上的建议才上报 shown（用于展示率/采纳率）。
    const shownReportedRef = useRef('')
    useLayoutEffect(() => {
      if (showGhost) runtime.noteDisplay('', true)
      else if (assist.status === 'offered' && env?.sessionId === sessionId) {
        runtime.noteDisplay(runtime.displayBlocker(env) || 'display-unavailable')
      } else if (runtime.displayStore.getSnapshot().shown) runtime.noteDisplay('')
    }, [showGhost, assist, env, sessionId])
    useEffect(() => {
      if (!showGhost) return
      const shownKey = `${assist.suggestionId}:${assist.candidateIndex}`
      if (assist.suggestionId === '' || shownReportedRef.current === shownKey) return
      shownReportedRef.current = shownKey
      runtime.noteShown()
    }, [showGhost, assist.suggestionId, assist.candidateIndex, runtime])
    const showNotice = !showGhost && noticeText !== '' && geometry !== null
    useLayoutEffect(() => {
      if ((!showGhost || isContinuation) && !showNotice) return undefined
      const placeholder = findPlaceholder(findCard(anchorRef.current))
      if (placeholder === null) return undefined
      const previousVisibility = placeholder.style.visibility
      placeholder.style.visibility = 'hidden'
      placeholder.setAttribute('data-nmp-placeholder', '')
      return () => {
        placeholder.style.visibility = previousVisibility
        placeholder.removeAttribute('data-nmp-placeholder')
      }
    }, [showGhost, isContinuation, showNotice, sessionId])

    const adopt = (event, painted = visibleRef.current, draftOnly = false) => {
      if (painted === null || visibleRef.current !== painted) return
      const card = findCard(anchorRef.current)
      const input = findInput(card)
      const actions = inputActionsRef.current
      const config = runtime.configStore.getSnapshot()
      // N20 (R23 / R46): Never upgrade a draft-only preview, unmeasured candidate, or continuation to direct send in the same operation;
      // check measuredFullPreviewKeyRef + painted.matchedPrefix so rapid Alt+2 -> Tab or Ctrl+→ -> Tab never direct-sends an unmeasured text!
      const paintedContinuation = isContinuation || (typeof painted.matchedPrefix === 'string' && painted.matchedPrefix !== '')
      const paintedLocalPin = painted.provisional === true || (typeof painted.suggestionId === 'string' &&
        (painted.suggestionId.startsWith('local-pin:') || painted.suggestionId.startsWith('local-undo:') || painted.suggestionId.startsWith('local-provisional:')))
      const paintedContextOnly = painted.fallback === true || painted.sources?.[painted.candidateIndex] === 'context'
      const paintedRestoredAfterUndo = painted.restoredAfterUndo === true
      const measuredForPainted = measuredFullPreviewKeyRef.current === `${painted.suggestionId}:${painted.candidateIndex}` &&
        textRef.current?.textContent === painted.text
      const previewCompleteNow = !paintedContinuation && !paintedLocalPin && !paintedContextOnly && !paintedRestoredAfterUndo && fullPreview && measuredForPainted && nmpIsFullPreviewVisible(textRef.current)
      const send = !draftOnly && !paintedContinuation && !paintedLocalPin && !paintedContextOnly && !paintedRestoredAfterUndo && config.config.sendOnTab === true && previewCompleteNow
      const stopKey = () => {
        event?.preventDefault()
        event?.stopPropagation()
      }
      if (sendingRef.current !== null) {
        if (send) {
          stopKey()
          return
        }
        sendingRef.current.abort()
      }
      if (!send || typeof actions?.submit !== 'function' || /^[/／@＠]/u.test(painted.text.trimStart()) ||
        config.capabilities.sendClaim !== true) {
        if (nmpAdoptSuggestion({ runtime, painted, card, actions })) {
          stopKey()
          if (!draftOnly && !paintedContinuation && !paintedLocalPin && !paintedContextOnly && !paintedRestoredAfterUndo && config.config.sendOnTab === true) runtime.noteSendFeedback(painted.sessionId, 'send-draft-only')
        }
        return
      }
      if (nmpReadAdoption(runtime, painted, card, input) === null) return
      stopKey()
      const aborter = new AbortController()
      sendingRef.current = aborter
      const { signal } = aborter
      const session = runtime.sessionStore.getSnapshot()
      const isCurrent = () => !signal.aborted && visibleRef.current === painted &&
        inputActionsRef.current === actions && config.revision === runtime.configStore.getSnapshot().revision &&
        session === runtime.sessionStore.getSnapshot() && painted === runtime.assistStore.getSnapshot()
      const abort = () => aborter.abort()
      const check = () => { if (!isCurrent() || nmpReadAdoption(runtime, painted, card, input) === null) abort() }
      const watch = [
        runtime.configStore.subscribe(check), runtime.assistStore.subscribe(check),
        runtime.sessionStore.subscribe(check), runtime.signalsStore.subscribe(check),
      ]
      const events = ['focusout', 'beforeinput', 'compositionstart', 'visibilitychange']
      // Mutations may include a popup that opened and closed before delivery.
      const observer = typeof MutationObserver === 'function' ? new MutationObserver((records) => {
        if (popupChangedDuringSend(records, card) ||
          records.some((record) => record.type === 'attributes' && record.target === input &&
            ['data-phase', 'aria-disabled', 'aria-readonly', 'contenteditable', 'data-composer-composing'].includes(record.attributeName))) abort()
        else check()
      }) : null
      observer?.observe(document.body, {
        subtree: true, childList: true, attributes: true, attributeOldValue: true,
        attributeFilter: ['role', 'hidden', 'aria-hidden', 'aria-expanded', 'aria-modal',
          'aria-haspopup', 'data-trigger-menu', 'data-phase', 'aria-disabled', 'aria-readonly',
          'contenteditable', 'data-composer-composing', 'inert'],
      })
      for (const name of events) document.addEventListener(name, abort, true)
      document.addEventListener('selectionchange', abort)
      window.addEventListener('blur', abort)
      const timer = setTimeout(() => {
        // A claim that never answered must not swallow Tab either: fill the draft
        // when it is still adoptable, and report that nothing was sent.
        if (isCurrent()) nmpFallbackToDraft({ runtime, painted, card, input, actions, reason: 'send-interrupted' })
        abort()
      }, SEND_CLAIM_TIMEOUT_MS)
      const cleanup = () => {
        clearTimeout(timer)
        observer?.disconnect()
        document.removeEventListener('selectionchange', abort)
        signal.removeEventListener('abort', cleanup)
        for (const name of events) document.removeEventListener(name, abort, true)
        window.removeEventListener('blur', abort)
        for (const unsubscribe of watch) unsubscribe()
        if (sendingRef.current === aborter) sendingRef.current = null
      }
      signal.addEventListener('abort', cleanup, { once: true })
      void nmpClaimAndAdopt({
        runtime,
        painted,
        card,
        input,
        actions,
        signal,
        isCurrent,
        checkFullPreview: () => nmpIsFullPreviewVisible(textRef.current),
      })
        .catch(() => { if (isCurrent()) runtime.noteSendFeedback(painted.sessionId, 'send-interrupted') })
        .finally(cleanup)
    }
    // Keep keyboard handler bound to the latest adopt closure (with fresh fullPreview).
    adoptRef.current = adopt

    // Tab adopts, Esc dismisses (or cancels in-flight prediction) — captured before
    // the composer keymap and only for this exact card/editor/offer.
    useEffect(() => {
      let cachedShortcutRaw = ''
      let cachedShortcutParsed = parseShortcut(DEFAULT_PREDICT_SHORTCUT)
      let cachedReverseParsed = cachedShortcutParsed && !cachedShortcutParsed.shift ? { ...cachedShortcutParsed, shift: true } : null
      const readParsedShortcut = () => {
        const raw = runtime.configStore.getSnapshot().config.predictShortcut
        if (raw !== cachedShortcutRaw) {
          cachedShortcutRaw = raw
          cachedShortcutParsed = parseShortcut(raw) ?? parseShortcut(DEFAULT_PREDICT_SHORTCUT)
          cachedReverseParsed = cachedShortcutParsed !== null && !cachedShortcutParsed.shift
            ? { ...cachedShortcutParsed, shift: true }
            : null
        }
        return { parsedShortcut: cachedShortcutParsed, reverseShortcut: cachedReverseParsed }
      }
      const isMacPlatform = NMP_IS_MAC
      const isLinuxPlatform = NMP_IS_LINUX
      const previewModKey = isMacPlatform ? 'Alt' : 'Control'
      let lastPartialRepeatAt = 0
      const onKeyUp = (event) => {
        if (event.key === 'Control' || event.key === 'Alt') {
          setPartialModHeld(false)
          setHoverChunkIdx(-1)
        }
      }
      const onWindowBlur = () => {
        setPartialModHeld(false)
        setHoverChunkIdx(-1)
        setDeckOpen(false)
      }
      const onVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.hidden) {
          setPartialModHeld(false)
          setHoverChunkIdx(-1)
          setDeckOpen(false)
        }
      }
      const onFocusOutMod = () => {
        setPartialModHeld(false)
        setHoverChunkIdx(-1)
      }
      const onPointerDownOutside = (event) => {
        if (!deckOpenRef.current) return
        const target = event?.target
        if (target && typeof target.closest === 'function' && (target.closest('[data-nmp-deck]') || target.closest('[data-nmp-deck-toggle]'))) return
        setDeckOpen(false)
      }
      const onKeyDown = (event) => {
        const oppositeModHeld = previewModKey === 'Control' ? event.altKey : event.ctrlKey
        if (event.key === previewModKey && !event.repeat && visibleRef.current && !oppositeModHeld && !event.shiftKey && !event.metaKey) {
          const isAltGr = isAltGraphEvent(event)
          const modInput = findInput(findCard(anchorRef.current))
          if (!isAltGr && editorHasFocus(modInput)) setPartialModHeld(true)
          else {
            setPartialModHeld(false)
            setHoverChunkIdx(-1)
          }
        } else if (event.key !== 'ArrowRight' && event.key !== 'Control' && event.key !== 'Alt') {
          setPartialModHeld(false)
          setHoverChunkIdx(-1)
        }
        if (event.defaultPrevented === true) return
        const partialChord = event.key === 'ArrowRight' && !event.shiftKey && !event.metaKey &&
          ((event.ctrlKey && !event.altKey) || (event.altKey && !event.ctrlKey))
        if (event.repeat === true) {
          if (event.key === 'Tab' && sendingRef.current !== null && !isComposingEvent(event)) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          // Smooth key-repeat for Up/Down inside open Candidate Deck Popover.
          if (
            deckOpenRef.current && visibleRef.current &&
            (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
            !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
            !isComposingEvent(event) && runtime.signalsStore.getSnapshot().composing !== true
          ) {
            const ownCard = findCard(anchorRef.current)
            const input = ownCard ? findInput(ownCard) : null
            if (input && editorHasFocus(input)) {
              event.preventDefault()
              event.stopPropagation()
              deckPointerPosRef.current = { x: -1, y: -1 }
              const rows = deckRowIndicesRef.current
              if (rows.length > 0) {
                const cur = visibleRef.current
                const pos = rows.indexOf(cur.candidateIndex)
                const nextIdx = event.key === 'ArrowDown'
                  ? rows[pos >= 0 ? (pos + 1) % rows.length : 0]
                  : rows[pos >= 0 ? (pos - 1 + rows.length) % rows.length : rows.length - 1]
                if (runtime.selectCandidateIndex?.(nextIdx)) syncVisibleRefFromStore()
              }
            }
            return
          }
          // 100x UX: Fluid throttled (~90ms) word-glide when holding Ctrl+→ / Option+→ while a suggestion is adoptable.
          if (partialChord && visibleRef.current && !isComposingEvent(event) && runtime.signalsStore.getSnapshot().composing !== true) {
            const target = event.target
            const ownCard = findCard(anchorRef.current)
            const input = ownCard ? findInput(ownCard) : null
            const expectedDraftNow = typeof visibleRef.current.matchedPrefix === 'string' ? visibleRef.current.matchedPrefix : ''
            if (
              target && input && editorHasFocus(input) && input.contains(target) &&
              !readComposing(input) && !hasOpenMenuOrDialog(ownCard) &&
              nmpReadPlainInputText(input) === expectedDraftNow &&
              nmpReadAdoption(runtime, visibleRef.current, ownCard, input) !== null
            ) {
              const sel = window.getSelection()
              const range = sel !== null && sel.rangeCount > 0 ? sel.getRangeAt(0) : null
              if (range !== null && range.collapsed && (range.startContainer === input || input.contains(range.startContainer))) {
                event.preventDefault()
                event.stopPropagation()
                const ts = Date.now()
                if (ts - lastPartialRepeatAt >= 90) {
                  lastPartialRepeatAt = ts
                  sendingRef.current?.abort()
                  if (nmpAdoptPartialSuggestion({ runtime, painted: visibleRef.current, card: ownCard, actions: inputActionsRef.current })) {
                    syncVisibleRefFromStore()
                  }
                }
              }
            }
          }
          return
        }
        // The predict shortcut (Alt+\ unless changed in settings) asks for one
        // prediction now; Shift+shortcut steps backward; platform-safe digit chord jumps directly to candidate 1..5; Alt+ArrowDown toggles Candidate Deck.
        const { parsedShortcut, reverseShortcut } = readParsedShortcut()
        const manualChord = eventMatchesShortcut(event, parsedShortcut)
        const reverseChord = !manualChord && reverseShortcut !== null && eventMatchesShortcut(event, reverseShortcut)
        const deckToggleChord = !manualChord && !reverseChord && !isAltGraphEvent(event) &&
          event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowDown'
        const directDigitMod = !isAltGraphEvent(event) && (
          isMacPlatform
            ? (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey)
            : isLinuxPlatform
              ? (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey)
              : (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey)
        )
        const directDigitMatch = !manualChord && !reverseChord && directDigitMod &&
          typeof event.code === 'string' && /^Digit([1-5])$/.exec(event.code)
        if (!manualChord && !reverseChord && !partialChord && !directDigitMatch && !deckToggleChord && (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey)) return
        if (isComposingEvent(event)) return
        if (runtime.signalsStore.getSnapshot().composing === true) return
        const target = event.target
        if (target === null || target === undefined) return
        if (typeof target.isContentEditable !== 'boolean' || target.isContentEditable !== true) return
        const ownCard = findCard(anchorRef.current)
        if (ownCard === null) return
        if (!eventInsideCard(event, ownCard)) return
        const input = findInput(ownCard)
        if (!editorHasFocus(input) || !input.contains(target)) return
        // Candidate Deck Popover keyboard navigation (always draft-only adoption on Enter/Tab; Esc closes deck only).
        if (deckOpenRef.current && visibleRef.current && !deckToggleChord && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setDeckOpen(false)
            return
          }
          if (readComposing(input) || hasOpenMenuOrDialog(ownCard)) return
          if (event.key === '/' && (typeof visibleRef.current.matchedPrefix !== 'string' || visibleRef.current.matchedPrefix === '')) {
            const filterEl = deckRef.current?.querySelector?.('[data-nmp-deck-filter]')
            if (filterEl && typeof filterEl.focus === 'function') {
              event.preventDefault()
              event.stopPropagation()
              filterEl.focus()
              return
            }
          }
          const rows = deckRowIndicesRef.current
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            deckPointerPosRef.current = { x: -1, y: -1 }
            if (rows.length > 0) {
              const cur = visibleRef.current
              const pos = rows.indexOf(cur.candidateIndex)
              const nextIdx = event.key === 'ArrowDown'
                ? rows[pos >= 0 ? (pos + 1) % rows.length : 0]
                : rows[pos >= 0 ? (pos - 1 + rows.length) % rows.length : rows.length - 1]
              if (runtime.selectCandidateIndex?.(nextIdx)) syncVisibleRefFromStore()
            }
            return
          }
          if (event.key === 'Home' || event.key === 'End') {
            if (rows.length > 0) {
              event.preventDefault()
              event.stopPropagation()
              deckPointerPosRef.current = { x: -1, y: -1 }
              const targetIdx = event.key === 'Home' ? rows[0] : rows[rows.length - 1]
              if (runtime.selectCandidateIndex?.(targetIdx)) syncVisibleRefFromStore()
            }
            return
          }
          if (/^[1-9]$/u.test(event.key)) {
            const slot = Number(event.key) - 1
            if (slot < rows.length) {
              event.preventDefault()
              event.stopPropagation()
              const targetIdx = rows[slot]
              if (targetIdx !== visibleRef.current.candidateIndex && !runtime.selectCandidateIndex?.(targetIdx)) {
                setDeckOpen(false)
                return
              }
              setDeckOpen(false)
              const latestPainted = syncVisibleRefFromStore()
              adoptRef.current?.(event, latestPainted, true)
              return
            }
          }
          if (event.key === 'Delete') {
            const cur = visibleRef.current
            if (cur && (typeof cur.matchedPrefix !== 'string' || cur.matchedPrefix === '') && nmpReadPlainInputText(input) === '' && rows.includes(cur.candidateIndex)) {
              event.preventDefault()
              event.stopPropagation()
              if (runtime.dismissCandidate?.(cur.candidateIndex)) syncVisibleRefFromStore()
              return
            }
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault()
            event.stopPropagation()
            if (rows.length === 0) {
              setDeckOpen(false)
              return
            }
            const cur = visibleRef.current
            if (!rows.includes(cur.candidateIndex)) runtime.selectCandidateIndex?.(rows[0])
            setDeckOpen(false)
            const latestPainted = syncVisibleRefFromStore()
            adoptRef.current?.(event, latestPainted, true)
            return
          }
        }
        if (deckToggleChord && visibleRef.current) {
          const cur = visibleRef.current
          const inContinuation = typeof cur.matchedPrefix === 'string' && cur.matchedPrefix !== ''
          // Keep macOS Option+↓ free for paragraph nav while typing in continuation mode; allow Alt+↓ on Win/Linux when >1 continuation match.
          const continuationMatches = inContinuation
            ? cur.candidates.filter((c) => nmpPrefixMatches(c, cur.matchedPrefix)).length
            : 0
          const canOpenDeckNow = inContinuation
            ? (!isMacPlatform && continuationMatches > 1)
            : true
          if (canOpenDeckNow && !readComposing(input) && !hasOpenMenuOrDialog(ownCard)) {
            event.preventDefault()
            event.stopPropagation()
            deckPointerPosRef.current = { x: -1, y: -1 }
            setDeckOpen((open) => !open)
            return
          }
        }
        if (reverseChord && visibleRef.current) {
          if (readComposing(input) || hasOpenMenuOrDialog(ownCard)) return
          // Always consume reverseChord while a suggestion is visible so macOS Option+Shift+\ never types `»` into the composer.
          event.preventDefault()
          event.stopPropagation()
          if (runtime.stepPreviousCandidate()) syncVisibleRefFromStore()
          return
        }
        if (directDigitMatch && visibleRef.current && Array.isArray(visibleRef.current.candidates) && visibleRef.current.candidates.length > 1) {
          const cur = visibleRef.current
          const slot = Number(directDigitMatch[1]) - 1
          let targetIdx = slot
          if (typeof cur.matchedPrefix === 'string' && cur.matchedPrefix !== '') {
            const matchingIndices = []
            for (let i = 0; i < cur.candidates.length; i += 1) {
              if (nmpPrefixMatches(cur.candidates[i], cur.matchedPrefix)) matchingIndices.push(i)
            }
            targetIdx = slot < matchingIndices.length ? matchingIndices[slot] : -1
          }
          if (targetIdx >= 0 && targetIdx < cur.candidates.length && !readComposing(input) && !hasOpenMenuOrDialog(ownCard)) {
            if (runtime.selectCandidateIndex?.(targetIdx)) {
              syncVisibleRefFromStore()
              event.preventDefault()
              event.stopPropagation()
              return
            }
          }
        }
        if (manualChord) {
          // Off means off: with the feature disabled the key is left alone.
          if (runtime.configStore.getSnapshot().config.enabled !== true) return
          const state = runtime.sessionStore.getSnapshot()
          if (state.paused || state.pending) return
          if (readComposing(input) || hasOpenMenuOrDialog(ownCard) || runtime.getLatestEnv()?.pendingInteraction === true) return
          event.preventDefault()
          event.stopPropagation()
          const res = runtime.predictNow()
          if (res?.local === true) syncVisibleRefFromStore()
          return
        }
        if (event.key === 'Escape' && !visibleRef.current) {
          if (!readComposing(input) && !hasOpenMenuOrDialog(ownCard) && runtime.cancelInflight()) {
            event.preventDefault()
            event.stopPropagation()
          }
          return
        }
        if (!visibleRef.current) return
        if (event.key === 'Tab') {
          adoptRef.current?.(event)
          return
        }
        // O06: 空草稿或匹配前缀续写时右方向键填入；Ctrl+ArrowRight（macOS Alt+ArrowRight）支持按词/按子句多步部分采纳！
        const expectedDraftNow = typeof visibleRef.current.matchedPrefix === 'string' ? visibleRef.current.matchedPrefix : ''
        if (event.key === 'ArrowRight' && nmpReadPlainInputText(input) === expectedDraftNow) {
          const selection = window.getSelection()
          if (selection !== null && selection.rangeCount > 0) {
            const range = selection.getRangeAt(0)
            if (range.collapsed && (range.startContainer === input || input.contains(range.startContainer))) {
              const isPartialModifier = (event.ctrlKey && !event.metaKey && !event.altKey) || (event.altKey && !event.ctrlKey && !event.metaKey)
              if (isPartialModifier) {
                sendingRef.current?.abort()
                if (nmpAdoptPartialSuggestion({ runtime, painted: visibleRef.current, card: ownCard, actions: inputActionsRef.current })) {
                  lastPartialRepeatAt = Date.now()
                  const nextAssist = runtime.assistStore.getSnapshot()
                  visibleRef.current = nextAssist.status === 'offered' ? nextAssist : null
                  event.preventDefault()
                  event.stopPropagation()
                }
                return
              }
              if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
                adoptRef.current?.(event, visibleRef.current, true)
              }
            }
          }
          return
        }
        if (event.key === 'Escape') {
          const currentEnv = runtime.getLatestEnv()
          const liveEscEnv = currentEnv !== null
            ? { ...currentEnv, focused: editorHasFocus(input), windowFocused: pageFocused(), windowVisible: pageVisible() }
            : null
          if (!readComposing(input) && !hasOpenMenuOrDialog(ownCard) && runtime.dismissCurrent(liveEscEnv)) {
            event.preventDefault()
            event.stopPropagation()
          }
        }
      }
      document.addEventListener('keydown', onKeyDown, true)
      document.addEventListener('keyup', onKeyUp, true)
      document.addEventListener('visibilitychange', onVisibilityChange)
      document.addEventListener('focusout', onFocusOutMod, true)
      document.addEventListener('pointerdown', onPointerDownOutside, true)
      window.addEventListener('blur', onWindowBlur)
      return () => {
        document.removeEventListener('keydown', onKeyDown, true)
        document.removeEventListener('keyup', onKeyUp, true)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        document.removeEventListener('focusout', onFocusOutMod, true)
        document.removeEventListener('pointerdown', onPointerDownOutside, true)
        window.removeEventListener('blur', onWindowBlur)
      }
    }, [])

    const continuationMatchList = isContinuation
      ? assist.candidates.reduce((acc, text, idx) => {
          if (nmpPrefixMatches(text, draft)) acc.push(idx)
          return acc
        }, [])
      : []
    const canOpenDeck = showGhost && (!isContinuation || continuationMatchList.length > 1)

    partialModHeldRef.current = partialModHeld
    const provLockedRef = useRef(false)
    useEffect(() => {
      const wantLock = deckOpen || partialModHeld
      if (provLockedRef.current !== wantLock) {
        provLockedRef.current = wantLock
        runtime.setProvisionalInteractionLocked?.(wantLock)
      }
      return () => {
        if (provLockedRef.current) {
          provLockedRef.current = false
          runtime.setProvisionalInteractionLocked?.(false)
        }
      }
    }, [deckOpen, partialModHeld])

    useEffect(() => {
      if (!showGhost || !env?.focused) {
        setPartialModHeld(false)
        setHoverChunkIdx(-1)
      }
      if (!canOpenDeck) {
        setDeckOpen(false)
        setDeckFilter('')
      }
    }, [showGhost, env?.focused, canOpenDeck, assist.suggestionId])

    useEffect(() => {
      setHoverChunkIdx(-1)
    }, [assist.candidateIndex, assist.matchedPrefix])

    // Keep the keyboard-selected item scrolled into view inside the Candidate Deck Popover.
    useEffect(() => {
      if (!deckOpen) return
      const container = deckRef.current
      const el = container?.querySelector?.('[aria-selected="true"]')
      if (!container || !el) return
      const cRect = container.getBoundingClientRect?.()
      const eRect = el.getBoundingClientRect?.()
      if (cRect && eRect && eRect.top >= cRect.top && eRect.bottom <= cRect.bottom) return
      el.scrollIntoView?.({ block: 'nearest' })
    }, [deckOpen, assist.candidateIndex, deckFilter])

    // Viewport-safe fixed coordinates for Candidate Deck Popover (cached containing-block ancestor, rAF-throttled).
    useLayoutEffect(() => {
      if (!deckOpen || !showGhost || geometry === null || anchorRef.current === null) {
        setDeckRect(null)
        return undefined
      }
      let rafId = 0
      // Cache fixed-containing-block ancestor once when deck opens (never walk getComputedStyle on every scroll frame).
      let cachedCbEl = null
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        let el = anchorRef.current.parentElement
        while (el && el !== document.documentElement) {
          const cs = window.getComputedStyle(el)
          if (
            (cs.transform && cs.transform !== 'none') ||
            (cs.filter && cs.filter !== 'none') ||
            (cs.backdropFilter && cs.backdropFilter !== 'none') ||
            (cs.perspective && cs.perspective !== 'none') ||
            /\b(?:paint|layout|strict|content)\b/u.test(cs.contain || '') ||
            /\b(?:transform|filter|perspective)\b/u.test(cs.willChange || '')
          ) {
            cachedCbEl = {
              el,
              borderLeft: Number.parseFloat(cs.borderLeftWidth) || 0,
              borderTop: Number.parseFloat(cs.borderTopWidth) || 0,
              borderBottom: Number.parseFloat(cs.borderBottomWidth) || 0,
            }
            break
          }
          el = el.parentElement
        }
      }
      const updateDeckRect = () => {
        rafId = 0
        const anchor = anchorRef.current
        if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return
        const rect = anchor.getBoundingClientRect()
        const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1024
        const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 768
        let cbLeft = 0
        let cbTop = 0
        let cbBottomOffset = 0
        if (cachedCbEl !== null && cachedCbEl.el.isConnected) {
          const cbr = cachedCbEl.el.getBoundingClientRect()
          cbLeft = cbr.left + cachedCbEl.borderLeft
          cbTop = cbr.top + cachedCbEl.borderTop
          cbBottomOffset = vh - (cbr.bottom - cachedCbEl.borderBottom)
        }
        const anchorTopVp = rect.top + (isContinuation && caretPos !== null ? caretPos.topPx : geometry.top)
        const width = Math.min(Math.max(200, geometry.width), Math.max(160, vw - 16))
        const rawLeft = rect.left + geometry.left
        const clampedLeft = Math.max(8, Math.min(rawLeft, vw - width - 8))
        const openBelow = anchorTopVp < 140
        const topVp = openBelow ? Math.min(vh - 72, anchorTopVp + (geometry.lineHeightPx || 20) * 2 + 10) : undefined
        const availPx = openBelow
          ? Math.max(64, vh - topVp - 8)
          : Math.max(64, anchorTopVp - 16)
        const maxHeight = Math.min(220, availPx)
        const nextRect = {
          left: clampedLeft - cbLeft,
          width,
          top: openBelow ? topVp - cbTop : undefined,
          bottom: openBelow ? undefined : Math.max(8, vh - anchorTopVp + 8) - cbBottomOffset,
          maxHeight,
        }
        setDeckRect((prev) =>
          prev !== null &&
          prev.left === nextRect.left &&
          prev.width === nextRect.width &&
          prev.top === nextRect.top &&
          prev.bottom === nextRect.bottom &&
          prev.maxHeight === nextRect.maxHeight
            ? prev
            : nextRect,
        )
      }
      const scheduleDeckRect = (event) => {
        // Ignore scrolling inside the deck popover itself.
        if (event?.type === 'scroll' && deckRef.current !== null && event.target !== null && (event.target === deckRef.current || deckRef.current.contains(event.target))) {
          return
        }
        if (rafId !== 0) return
        if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(updateDeckRect)
        else updateDeckRect()
      }
      updateDeckRect()
      window.addEventListener('resize', scheduleDeckRect)
      window.addEventListener('scroll', scheduleDeckRect, true)
      return () => {
        if (rafId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        window.removeEventListener('resize', scheduleDeckRect)
        window.removeEventListener('scroll', scheduleDeckRect, true)
      }
    }, [deckOpen, showGhost, geometry, isContinuation, caretPos])

    const sendOnTab = configState.config.sendOnTab === true
    const sources = Array.isArray(assist.sources) ? assist.sources : []
    const currentSource = sources[assist.candidateIndex] ?? 'model'
    const isLocalPinOffer = assist.provisional === true || (typeof assist.suggestionId === 'string' &&
      (assist.suggestionId.startsWith('local-pin:') || assist.suggestionId.startsWith('local-undo:') || assist.suggestionId.startsWith('local-provisional:')))
    const isContextOnlyOffer = assist.fallback === true || currentSource === 'context'
    const willSend = !isContinuation && !isLocalPinOffer && !isContextOnlyOffer && assist.restoredAfterUndo !== true && sendOnTab && fullPreview && configState.capabilities.sendClaim === true &&
      typeof inputActions?.submit === 'function' && !/^[/／@＠]/u.test(assist.text.trimStart())
    const announce = configState.config.announceSuggestions !== false
    // Nothing left to switch to and no manual predictions left on this reply.
    const anotherAvailable = runtime.canOfferAnother()
    const anotherMode = typeof runtime.nextAnotherMode === 'function' ? runtime.nextAnotherMode() : (anotherAvailable ? 'model' : 'none')
    // Which source the entry on screen comes from. The user's own phrases (habit,
    // pinned) are marked on the chip; the mark's slot is kept for the whole ring
    // so stepping through it never shifts the layout, even in a narrow composer.
    const ringHasLocal = sources.some((source) => source !== 'model')
    const localHint = currentSource === 'context'
      ? t('ghost.localContext')
      : currentSource === 'habit'
        ? t('ghost.localHabit')
        : currentSource === 'pinned'
          ? t('ghost.localPinned')
          : ''
    const parsedShortcutObj = useMemo(() => parseShortcut(configState.config.predictShortcut), [configState.config.predictShortcut])
    const canReverseShortcut = parsedShortcutObj !== null && parsedShortcutObj.shift !== true
    const anotherBase = !anotherAvailable
      ? t('ghost.anotherNone')
      : anotherMode === 'local'
        ? tk('ghost.anotherLocalHint')
        : tk('ghost.anotherModelHint')
    const anotherTitle = anotherAvailable && assist.candidates.length > 1 && canReverseShortcut
      ? `${anotherBase} · ${tk('ghost.prevHint')}`
      : anotherBase
    const chipTitle = localHint === '' ? anotherTitle : `${localHint} ${anotherTitle}`
    const adoptHintText = assist.restoredAfterUndo === true
      ? t('ghost.undoRestoredHint')
      : t(willSend ? 'ghost.sendHint' : sendOnTab ? 'ghost.sendUnavailable' : 'ghost.adoptHint')
    const adoptBtnTitle = assist.restoredAfterUndo === true
      ? adoptHintText
      : `${adoptHintText} · ${NMP_PARTIAL_SHORTCUT_LABEL} ${t('settings.keyPartial')}`
    const localMarkInline = currentSource !== 'model' ? nmpSourceMark(h, currentSource, localHint) : null
    const compactChips = geometry !== null && geometry.width < 360
    const adoptBaseLabel = compactChips ? 'Tab' : t(willSend ? 'ghost.send' : 'ghost.adopt')
    const adoptLabel = assist.restoredAfterUndo === true ? `↺ ${adoptBaseLabel}` : adoptBaseLabel
    const stableAdoptMinWidth = sendOnTab && !compactChips
      ? `${Math.max(t('ghost.adopt').length, t('ghost.send').length) + 2}ch`
      : undefined
    const continuationSuffix = isContinuation ? assist.text.slice(draft.length) : ''
    const activeHoverChunks = useMemo(() => (
      partialModHeld && env?.focused
        ? nmpSplitPartialChunks(isContinuation ? continuationSuffix : assist.text, 12)
        : null
    ), [partialModHeld, env?.focused, isContinuation, continuationSuffix, assist.text])
    const continuationNextChunk = isContinuation && partialModHeld ? (activeHoverChunks?.[0] ?? '') : ''
    const fullNextChunk = !isContinuation && partialModHeld && env?.focused ? (activeHoverChunks?.[0] ?? '') : ''
    const renderInteractiveChunks = (chunks, fullText, onAfterAdopt) => {
      if (!Array.isArray(chunks) || chunks.length <= 1) {
        const single = isContinuation ? continuationNextChunk : fullNextChunk
        if (single !== '' && single.length < fullText.length) {
          return [
            h('span', { key: 'nc', style: { color: NMP_CSS_FG2, textDecoration: 'underline', textDecorationStyle: 'dotted' } }, single),
            fullText.slice(single.length),
          ]
        }
        return fullText
      }
      const highlightUntil = hoverChunkIdx >= 0 ? hoverChunkIdx : 0
      const hoveringAny = hoverChunkIdx >= 0
      return chunks.map((chunk, idx) =>
        h('span', {
          key: idx,
          'data-nmp-chunk-idx': String(idx),
          onMouseEnter: () => setHoverChunkIdx(idx),
          onMouseLeave: () => setHoverChunkIdx((prev) => (prev === idx ? -1 : prev)),
          onMouseDown: (event) => {
            if (event.button !== 0) return
            event.preventDefault()
            event.stopPropagation()
            const prefixText = chunks.slice(0, idx + 1).join('')
            const ownCard = findCard(anchorRef.current)
            const input = findInput(ownCard)
            if (input && !editorHasFocus(input)) input.focus?.()
            sendingRef.current?.abort()
            const targetPainted = visibleRef.current ?? assist
            if (nmpAdoptPrefixChunk({ runtime, painted: targetPainted, card: ownCard, actions: inputActionsRef.current, prefixText })) {
              syncVisibleRefFromStore()
              setHoverChunkIdx(-1)
              onAfterAdopt?.()
            }
          },
          onClick: (event) => {
            event.preventDefault()
            event.stopPropagation()
          },
          style: {
            pointerEvents: 'auto',
            cursor: 'pointer',
            borderRadius: '2px',
            ...(idx <= highlightUntil
              ? {
                  color: hoveringAny ? NMP_CSS_FG1 : NMP_CSS_FG2,
                  ...(hoveringAny
                    ? {
                        background: NMP_CSS_HOV,
                        boxShadow: 'inset 0 -1.5px 0 var(--dsw-alias-accent-primary, #4d6bfe)',
                      }
                    : { textDecoration: 'underline', textDecorationStyle: 'dotted' }),
                }
              : hoveringAny ? { opacity: 0.55 } : null),
          },
        }, chunk),
      )
    }
    const partialShortcutLabel = NMP_PARTIAL_SHORTCUT_LABEL
    const deckShortcutLabel = NMP_DECK_SHORTCUT_LABEL
    const isMacRender = NMP_IS_MAC
    const continuationAvailWidth = caretPos !== null && geometry !== null ? Math.max(0, geometry.width - caretPos.indentPx) : 0
    const showSingleLineChips = continuationAvailWidth >= (continuationMatchList.length > 1 ? 136 : 96)
    const multiContChipsReserve = continuationMatchList.length > 1 ? 88 : 44
    const showMultiLineChips = caretPos === null || geometry === null || caretPos.indentPx <= geometry.width - multiContChipsReserve - 36
    const showContinuationChips = caretPos !== null && (caretPos.singleLine === true ? showSingleLineChips : showMultiLineChips)
    const ghost = visible && geometry !== null && isContinuation
      ? (caretPos !== null
          ? h(
              'div',
              {
                'data-nmp-ghost': showGhost ? '' : undefined,
                'data-nmp-continuation': '',
                'data-nmp-source': currentSource,
                'data-composer-ghost': showGhost ? GHOST_MARKER : undefined,
                style: caretPos.singleLine === true
                  ? {
                      position: 'absolute',
                      top: `${caretPos.topPx}px`,
                      left: `${geometry.left + caretPos.indentPx}px`,
                      width: `${continuationAvailWidth}px`,
                      maxHeight: `${caretPos.maxHeightPx ?? ((geometry.lineHeightPx || 20) + 4)}px`,
                      display: 'flex',
                      alignItems: 'center',
                      ...nmpTextStyle(geometry),
                      overflow: 'hidden',
                      pointerEvents: 'none',
                      userSelect: 'none',
                      zIndex: 2,
                    }
                  : {
                      position: 'absolute',
                      top: `${caretPos.topPx}px`,
                      left: `${geometry.left}px`,
                      width: `${geometry.width}px`,
                      maxHeight: `${caretPos.maxHeightPx ?? ((geometry.lineHeightPx || 20) * 2 + 4)}px`,
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '6px',
                      ...nmpTextStyle(geometry),
                      whiteSpace: 'pre-wrap',
                      overflow: 'hidden',
                      pointerEvents: 'none',
                      userSelect: 'none',
                      zIndex: 2,
                    },
              },
              h(
                'span',
                {
                  ref: textRef,
                  'data-nmp-upgrading': assist.upgrading === true ? '' : undefined,
                  style: caretPos.singleLine === true
                    ? { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'pre', opacity: assist.upgrading === true ? 0.72 : 1, transition: 'opacity 140ms ease' }
                    : {
                        flex: '1 1 auto',
                        minWidth: 0,
                        textIndent: `${caretPos.indentPx}px`,
                        overflowWrap: 'anywhere',
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                        opacity: assist.upgrading === true ? 0.72 : 1,
                        transition: 'opacity 140ms ease',
                      },
                },
                activeHoverChunks !== null
                  ? renderInteractiveChunks(activeHoverChunks, continuationSuffix)
                  : continuationSuffix,
              ),
              showContinuationChips
                ? h(
                    'button',
                    {
                      type: 'button',
                      'data-nmp-adopt': '',
                      tabIndex: -1,
                      title: assist.restoredAfterUndo === true
                        ? t('ghost.undoRestoredHint')
                        : `${t('ghost.adoptHint')} · ${partialShortcutLabel} ${t('settings.keyPartial')}`,
                      'aria-label': assist.restoredAfterUndo === true ? t('ghost.undoRestoredHint') : t('ghost.adoptHint'),
                      onMouseDown: (event) => { event.preventDefault(); event.stopPropagation() },
                      onClick: (event) => { event.stopPropagation(); adopt(undefined, assist, true) },
                      style: nmpContChipStyle(caretPos.singleLine === true ? '6px' : 0, NMP_CSS_BG1),
                    },
                    (assist.restoredAfterUndo === true ? '↺ ' : '') + (continuationMatchList.length > 1
                      ? `Tab ${continuationMatchList.indexOf(assist.candidateIndex) + 1}/${continuationMatchList.length}`
                      : 'Tab'),
                  )
                : null,
              continuationMatchList.length > 1 && showContinuationChips
                ? h(
                    'button',
                    {
                      type: 'button',
                      'data-nmp-deck-toggle': '',
                      'aria-haspopup': 'listbox',
                      'aria-controls': deckOpen ? deckListId : undefined,
                      'aria-expanded': deckOpen,
                      tabIndex: -1,
                      title: isMacRender
                        ? `${continuationMatchList.indexOf(assist.candidateIndex) + 1}/${continuationMatchList.length}`
                        : `${continuationMatchList.indexOf(assist.candidateIndex) + 1}/${continuationMatchList.length} (${deckShortcutLabel})`,
                      'aria-label': `${continuationMatchList.indexOf(assist.candidateIndex) + 1}/${continuationMatchList.length}`,
                      onMouseDown: (event) => { event.preventDefault(); event.stopPropagation() },
                      onClick: (event) => {
                        event.stopPropagation()
                        deckPointerPosRef.current = { x: -1, y: -1 }
                        const inp = findInput(findCard(anchorRef.current))
                        if (inp && !editorHasFocus(inp)) inp.focus?.()
                        setDeckOpen((open) => !open)
                      },
                      style: nmpContChipStyle(caretPos.singleLine === true ? '4px' : 0, deckOpen ? NMP_CSS_HOV : NMP_CSS_BG1),
                    },
                    '▾',
                  )
                : null,
              continuationMatchList.length > 1 && showContinuationChips
                ? h(
                    'button',
                    {
                      type: 'button',
                      'data-nmp-continuation-next': '',
                      tabIndex: -1,
                      title: tk('ghost.anotherLocalHint'),
                      'aria-label': tk('ghost.anotherLocalHint'),
                      onMouseDown: (event) => { event.preventDefault(); event.stopPropagation() },
                      onClick: (event) => {
                        event.stopPropagation()
                        const res = runtime.predictNow()
                        if (res?.local === true) syncVisibleRefFromStore()
                      },
                      style: nmpContChipStyle(caretPos.singleLine === true ? '4px' : 0, NMP_CSS_BG1),
                    },
                    '↻',
                  )
                : null,
              env.focused && !compactChips && showContinuationChips && (caretPos.singleLine === true ? continuationAvailWidth : geometry.width - caretPos.indentPx) >= 260 && continuationSuffix.length >= 18
                ? h('span', {
                    'data-nmp-partial-cue': '',
                    style: {
                      flex: 'none',
                      fontSize: '10px',
                      lineHeight: '18px',
                      color: NMP_CSS_FG3,
                      opacity: 0.65,
                      pointerEvents: 'none',
                      whiteSpace: 'nowrap',
                      marginInlineStart: '4px',
                    },
                  }, NMP_PARTIAL_SHORTCUT_LABEL)
                : null,
            )
          : null)
      : visible && geometry !== null
      ? h(
          'div',
          {
            'data-nmp-ghost': showGhost ? '' : undefined,
            'data-nmp-source': currentSource,
            'data-composer-ghost': showGhost ? GHOST_MARKER : undefined,
            'aria-hidden': !showGhost ? 'true' : undefined,
            style: {
              position: 'absolute',
              top: `${geometry.top}px`,
              left: `${geometry.left}px`,
              width: `${geometry.width}px`,
              maxHeight: `${(geometry.lineHeightPx || 20) * 2 + 4}px`,
              display: 'flex',
              alignItems: 'flex-start',
              gap: '8px',
              visibility: showGhost ? 'visible' : 'hidden',
              ...nmpTextStyle(geometry),
              whiteSpace: 'pre-wrap',
              overflow: 'hidden',
              pointerEvents: 'none',
              userSelect: 'none',
              zIndex: 2,
            },
          },
          h('span', {
            ref: textRef,
            'data-nmp-upgrading': assist.upgrading === true ? '' : undefined,
            style: {
              flex: 1,
              minWidth: 0,
              overflowWrap: 'anywhere',
              opacity: assist.upgrading === true ? 0.72 : 1,
              transition: 'opacity 140ms ease',
              // B08: 超过两行显示省略号；Tab 采纳仍使用完整文本。始终保持 pointerEvents: 'none' 避免拦截原生右键/粘贴/拖拽！
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              pointerEvents: 'none',
            },
          }, activeHoverChunks !== null
            ? renderInteractiveChunks(activeHoverChunks, assist.text)
            : assist.text),
          env.focused ? h(
            'button',
            {
              type: 'button',
              'data-nmp-adopt': '',
              title: adoptBtnTitle,
              'aria-label': adoptHintText,
              tabIndex: -1,
              onMouseDown: (event) => event.preventDefault(),
              onClick: () => adopt(undefined, assist),
              style: nmpChipBtnStyle({ minWidth: stableAdoptMinWidth, textAlign: 'center', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '3px' }),
            },
            localMarkInline,
            adoptLabel,
            !compactChips
              ? h('kbd', {
                  'data-nmp-kbd-cue': '',
                  style: {
                    fontSize: '9px',
                    lineHeight: '13px',
                    padding: '0 3px',
                    borderRadius: '3px',
                    border: NMP_BD1,
                    color: NMP_CSS_FG3,
                    fontFamily: NMP_MONO,
                    opacity: 0.8,
                  },
                }, willSend ? 'Tab ↵' : 'Tab')
              : null,
          ) : h('span', {
            'data-nmp-focus-hint': '',
            style: {
              maxWidth: '45%',
              flexShrink: 1,
              textAlign: 'end',
              overflowWrap: 'anywhere',
              color: NMP_CSS_FG2,
              fontSize: '11px',
              lineHeight: '15px',
            },
          }, t(willSend ? 'ghost.focusToSend' : 'ghost.focusToAdopt')),
          assist.candidates.length > 1
            ? h(
                'button',
                {
                  type: 'button',
                  'data-nmp-prev': '',
                  title: canReverseShortcut ? tk('ghost.prevHint') : t('settings.keyPrev'),
                  'aria-label': canReverseShortcut ? tk('ghost.prevHint') : t('settings.keyPrev'),
                  tabIndex: -1,
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => { if (runtime.stepPreviousCandidate()) syncVisibleRefFromStore() },
                  style: nmpChipBtnStyle({ padding: '0 5px' }),
                },
                '‹',
              )
            : null,
          assist.candidates.length > 1 && !compactChips
            ? (() => {
                const total = assist.candidates.length
                const winSize = Math.min(5, total)
                const winStart = total <= 5 ? 0 : Math.max(0, Math.min(assist.candidateIndex - 2, total - winSize))
                const visibleIndices = []
                for (let i = winStart; i < winStart + winSize; i += 1) visibleIndices.push(i)
                return h(
                  'span',
                  {
                    'data-nmp-candidate-dots': '',
                    style: { display: 'inline-flex', alignItems: 'center', gap: '0px', flex: 'none', pointerEvents: 'auto', alignSelf: 'center' },
                  },
                  visibleIndices.map((idx) =>
                    h('button', {
                      key: idx,
                      type: 'button',
                      'data-nmp-dot': String(idx),
                      'data-nmp-dot-source': sources[idx] ?? 'model',
                      'aria-pressed': idx === assist.candidateIndex,
                      tabIndex: -1,
                      title: `${idx < 5 ? `${isMacRender ? 'Ctrl' : (NMP_IS_LINUX ? 'Alt+Shift' : 'Alt')}+${idx + 1} · ` : ''}${idx + 1}/${total}: ${assist.candidates[idx]}`,
                      'aria-label': `${idx + 1}/${total}`,
                      onMouseDown: (event) => event.preventDefault(),
                      onClick: () => { if (runtime.selectCandidateIndex?.(idx)) syncVisibleRefFromStore() },
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: '18px',
                        height: '12px',
                        padding: 0,
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                      },
                    }, h('span', {
                      style: {
                        display: 'block',
                        boxSizing: 'border-box',
                        width: idx === assist.candidateIndex ? '10px' : '5px',
                        height: '5px',
                        borderRadius: '999px',
                        background: (sources[idx] ?? 'model') === 'model'
                          ? (idx === assist.candidateIndex ? NMP_CSS_FG2 : NMP_CSS_BD)
                          : (idx === assist.candidateIndex ? NMP_CSS_FG2 : 'transparent'),
                        border: (sources[idx] ?? 'model') === 'model' ? 'none' : '1.5px solid ' + NMP_CSS_FG2,
                        transition: 'width 120ms ease',
                      },
                    })),
                  ),
                )
              })()
            : null,
          canOpenDeck
            ? h(
                'button',
                {
                  type: 'button',
                  'data-nmp-deck-toggle': '',
                  'aria-haspopup': 'listbox',
                  'aria-controls': deckOpen ? deckListId : undefined,
                  'aria-expanded': deckOpen,
                  title: `${assist.candidateIndex + 1}/${assist.candidates.length} (${deckShortcutLabel})`,
                  'aria-label': `${assist.candidateIndex + 1}/${assist.candidates.length}`,
                  tabIndex: -1,
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => {
                    const nextOpen = !deckOpen
                    if (nextOpen) {
                      const input = findInput(findCard(anchorRef.current))
                      if (input && !editorHasFocus(input)) input.focus?.()
                      deckPointerPosRef.current = { x: -1, y: -1 }
                    }
                    setDeckOpen(nextOpen)
                  },
                  style: nmpChipBtnStyle({ background: deckOpen ? NMP_CSS_HOV : NMP_CSS_BG1, padding: '0 5px' }),
                },
                !fullPreview && assist.candidates.length <= 1 ? '…' : '▾',
              )
            : null,
          env.focused && !compactChips && !isContinuation && geometry.width >= 480 && assist.text.length >= 18
            ? h('span', {
                'data-nmp-partial-cue': '',
                style: {
                  flex: 'none',
                  fontSize: '10px',
                  lineHeight: '18px',
                  color: NMP_CSS_FG3,
                  opacity: 0.65,
                  pointerEvents: 'none',
                  whiteSpace: 'nowrap',
                },
              }, NMP_PARTIAL_SHORTCUT_LABEL)
            : null,
          // "Another one": same as pressing Alt+\ while the suggestion is showing.
          h(
            'button',
            {
              type: 'button',
              'data-nmp-another': '',
              'data-nmp-another-mode': anotherMode,
              'data-nmp-upgrading': assist.upgrading === true ? '' : undefined,
              title: chipTitle,
              'aria-label': chipTitle,
              'aria-disabled': anotherAvailable ? undefined : 'true',
              tabIndex: -1,
              onMouseDown: (event) => event.preventDefault(),
              onClick: () => {
                if (anotherAvailable) {
                  const res = runtime.predictNow()
                  if (res?.local === true) syncVisibleRefFromStore()
                }
              },
              style: {
                flex: 'none',
                pointerEvents: 'auto',
                border: NMP_BD1,
                borderRadius: '6px',
                background: NMP_CSS_BG1,
                color: NMP_CSS_FG3,
                font: 'inherit',
                fontSize: '11px',
                lineHeight: '18px',
                padding: '0 6px',
                cursor: anotherAvailable ? 'pointer' : 'default',
                opacity: anotherAvailable ? (assist.upgrading === true ? 0.72 : 1) : 0.45,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                whiteSpace: 'nowrap',
              },
            },
            ringHasLocal ? nmpSourceMark(h, currentSource, localHint) : null,
            compactChips
              ? (assist.candidates.length > 1 ? `${anotherMode === 'local' ? '›' : '↻'} ${assist.candidateIndex + 1}/${assist.candidates.length}` : '↻')
              : (assist.candidates.length > 1 ? `${t('ghost.another')} ${assist.candidateIndex + 1}/${assist.candidates.length}${anotherMode === 'local' ? ' ›' : ' ↻'}` : t('ghost.another')),
          ),
        )
      : null

    if (showGhost && announce && !(deckOpen && deckFilterFocused)) {
      const annKey = `${assist.suggestionId}:${assist.candidateIndex}:${isContinuation ? 'c' : ''}${willSend ? 'w' : ''}`
      const suffix = assist.candidates.length > 1 ? ` (${assist.candidateIndex + 1}/${assist.candidates.length})` : ''
      const body = isContinuation ? continuationSuffix : assist.text
      const sendHint = willSend ? ` (${t('ghost.send')})` : ''
      const nextText = `${body}${suffix}${sendHint}`
      if (lastAnnouncedRef.current.key !== annKey || lastAnnouncedRef.current.text !== nextText) {
        lastAnnouncedRef.current = { key: annKey, text: nextText }
      }
    } else if (!(deckOpen && deckFilterFocused) && lastAnnouncedRef.current.text !== '') {
      lastAnnouncedRef.current = { key: '', text: '' }
    }
    const srLiveRegion = announce
      ? h('span', {
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
          style: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' },
        }, lastAnnouncedRef.current.text)
      : null

    const retryableNotice = isRetryableNoticeReason
    const noticeNode = showNotice
      ? h(
          'div',
          {
            'data-nmp-notice': notice.kind,
            role: 'status',
            'aria-live': 'polite',
            style: {
              position: 'absolute',
              top: `${geometry.top}px`,
              left: `${geometry.left}px`,
              // Leave full composer width for status notice & Cancel/Retry chip.
              width: `${Math.max(40, geometry.width)}px`,
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              ...nmpTextStyle(geometry),
              fontStyle: 'italic',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              pointerEvents: 'none',
              userSelect: 'none',
              zIndex: 2,
            },
          },
          h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, noticeText),
          notice.kind === 'predicting'
            ? h('button', {
                type: 'button',
                'data-nmp-cancel-predict': '',
                tabIndex: -1,
                onMouseDown: (event) => event.preventDefault(),
                onClick: () => runtime.cancelInflight(),
                style: nmpChipBtnStyle({ fontStyle: 'normal' }),
              }, `${t('ghost.cancel')} (Esc)`)
            : retryableNotice
              ? h('button', {
                  type: 'button',
                  'data-nmp-retry-predict': '',
                  tabIndex: -1,
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: () => runtime.predictNow(),
                  style: nmpChipBtnStyle({ fontStyle: 'normal', color: NMP_CSS_FG2 }),
                }, t('ghost.retry'))
              : isSteerableAbstain
                ? h('span', {
                    'data-nmp-abstain-steer': '',
                    style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flex: 'none', pointerEvents: 'auto', fontStyle: 'normal' },
                  },
                  h('span', { style: { fontSize: '10px', color: NMP_CSS_FG3 } }, t('ghost.abstainSteerHint')),
                  DECK_INTENTS.slice(0, 3).map(([intentId, labelKey]) =>
                    h('button', {
                      key: intentId,
                      type: 'button',
                      'data-nmp-steer-intent': intentId,
                      tabIndex: -1,
                      onMouseDown: (event) => event.preventDefault(),
                      onClick: () => runtime.predictNow({ intent: intentId }),
                      style: nmpChipBtnStyle({ fontStyle: 'normal', fontSize: '10px', lineHeight: '16px', padding: '0 6px', borderRadius: '999px', color: NMP_CSS_FG2 }),
                    }, t(labelKey)),
                  ),
                )
              : null,
        )
      : null

    const baseDeckIndices = isContinuation
      ? continuationMatchList
      : assist.candidates.map((_, idx) => idx)
    const trimmedDeckFilter = assist.candidates.length >= 2 ? deckFilter.trim().toLowerCase() : ''
    const deckRowIndices = trimmedDeckFilter === ''
      ? baseDeckIndices
      : baseDeckIndices.filter((idx) => (assist.candidates[idx] ?? '').toLowerCase().includes(trimmedDeckFilter))
    deckRowIndicesRef.current = deckRowIndices
    useEffect(() => {
      if (deckOpen && deckRowIndices.length > 0 && !deckRowIndices.includes(assist.candidateIndex)) {
        if (runtime.selectCandidateIndex?.(deckRowIndices[0])) syncVisibleRefFromStore()
      }
    }, [deckOpen, trimmedDeckFilter, assist.candidateIndex, assist.candidates.length, isContinuation, draft, baseDeckIndices.length])
    const renderFilteredText = (text) => {
      if (trimmedDeckFilter === '') return text
      const pos = text.toLowerCase().indexOf(trimmedDeckFilter)
      if (pos < 0) return text
      return [
        text.slice(0, pos),
        h('mark', { key: 'hl', style: { background: 'var(--dsw-alias-accent-primary-soft, rgba(77,107,254,0.22))', color: 'inherit', borderRadius: '2px', padding: '0 1px' } }, text.slice(pos, pos + trimmedDeckFilter.length)),
        text.slice(pos + trimmedDeckFilter.length),
      ]
    }

    const effectiveDeckIdx = deckRowIndices.includes(assist.candidateIndex)
      ? assist.candidateIndex
      : (deckRowIndices[0] ?? -1)
    const candidateDeckPopover = deckOpen && canOpenDeck && deckRect !== null
      ? h(
          'div',
          {
            ref: deckRef,
            'data-nmp-deck': '',
            role: 'region',
            'aria-label': t('ghost.adopt'),
            onMouseDown: (event) => {
              const el = deckRef.current
              const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
              const hasScrollbar = el != null && el.scrollHeight > el.clientHeight && el.clientWidth > 0
              const isRtl = geometry?.direction === 'rtl'
              const innerLeft = rect !== null ? rect.left + (el.clientLeft || 0) : 0
              const onScrollbar = rect !== null && hasScrollbar && (
                isRtl
                  ? event.clientX < innerLeft
                  : event.clientX >= innerLeft + el.clientWidth
              )
              if (onScrollbar) {
                deckScrollbarDragRef.current = true
                deckScrollbarCleanupRef.current?.()
                const finishDrag = (refocus) => {
                  deckScrollbarCleanupRef.current?.()
                  deckScrollbarCleanupRef.current = null
                  if (!deckScrollbarDragRef.current) return
                  deckScrollbarDragRef.current = false
                  if (refocus) {
                    const input = findInput(findCard(anchorRef.current))
                    if (input && !editorHasFocus(input)) input.focus?.()
                  }
                }
                const onWinUp = () => finishDrag(true)
                const onWinBlur = () => finishDrag(false)
                window.addEventListener('mouseup', onWinUp, true)
                window.addEventListener('blur', onWinBlur)
                deckScrollbarCleanupRef.current = () => {
                  window.removeEventListener('mouseup', onWinUp, true)
                  window.removeEventListener('blur', onWinBlur)
                }
              } else {
                event.preventDefault()
                event.stopPropagation()
              }
            },
            onMouseUp: () => {
              if (deckScrollbarDragRef.current) {
                deckScrollbarCleanupRef.current?.()
                deckScrollbarCleanupRef.current = null
                deckScrollbarDragRef.current = false
                if (!deckFilterFocused && !deckRef.current?.contains?.(document.activeElement)) {
                  const input = findInput(findCard(anchorRef.current))
                  if (input && !editorHasFocus(input)) input.focus?.()
                }
              }
            },
            style: {
              position: 'fixed',
              left: `${deckRect.left}px`,
              width: `${deckRect.width}px`,
              ...(deckRect.top !== undefined ? { top: `${deckRect.top}px` } : { bottom: `${deckRect.bottom}px` }),
              maxHeight: `${deckRect.maxHeight ?? 220}px`,
              overflowY: 'auto',
              padding: '4px',
              borderRadius: '8px',
              border: NMP_BD1,
              background: NMP_CSS_BG1,
              color: NMP_CSS_FG1,
              boxShadow: '0 6px 20px rgba(0, 0, 0, 0.2)',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
              pointerEvents: 'auto',
              zIndex: 9999,
            },
          },
          env?.turnId && !isContinuation && typeof runtime.canSteerManually === 'function' && runtime.canSteerManually() ? h('div', {
            'data-nmp-intent-bar': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 4px 4px',
              borderBottom: '1px solid ' + NMP_CSS_BD,
              flexWrap: 'wrap',
            },
          }, DECK_INTENTS.map(([intentId, labelKey]) =>
            h('button', {
              key: intentId,
              type: 'button',
              'data-nmp-intent': intentId,
              tabIndex: -1,
              onMouseDown: (event) => { event.preventDefault(); event.stopPropagation() },
              onClick: (event) => {
                event.stopPropagation()
                findInput(findCard(anchorRef.current))?.focus?.()
                setDeckOpen(false)
                setDeckFilter('')
                runtime.predictNow({ intent: intentId })
              },
              style: {
                flex: 'none',
                border: NMP_BD1,
                borderRadius: '999px',
                background: 'var(--dsw-alias-bg-layer-2, transparent)',
                color: NMP_CSS_FG2,
                font: 'inherit',
                fontSize: '10px',
                lineHeight: '16px',
                padding: '0 7px',
                cursor: 'pointer',
              },
            }, t(labelKey)),
          )) : null,
          assist.candidates.length >= 2 ? h('div', {
            style: { display: 'flex', alignItems: 'center', gap: '4px' },
          },
            h('input', {
              type: 'text',
              role: 'combobox',
              'aria-expanded': true,
              'aria-autocomplete': 'list',
              'data-nmp-deck-filter': '',
              'aria-controls': deckListId,
              'aria-activedescendant': effectiveDeckIdx >= 0 ? `${deckListId}-opt-${effectiveDeckIdx}` : undefined,
              value: deckFilter,
              placeholder: t('ghost.deckFilterPlaceholder'),
              'aria-label': t('ghost.deckFilterPlaceholder'),
              onMouseDown: (event) => event.stopPropagation(),
              onClick: (event) => event.stopPropagation(),
              onFocus: () => setDeckFilterFocused(true),
              onBlur: () => setDeckFilterFocused(false),
              onChange: (event) => setDeckFilter(event.target.value),
              onKeyDown: (event) => {
                if (isComposingEvent(event)) return
                if (!isAltGraphEvent(event) && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowDown') {
                  event.preventDefault()
                  event.stopPropagation()
                  findInput(findCard(anchorRef.current))?.focus?.()
                  setDeckOpen(false)
                  return
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (deckFilter !== '') setDeckFilter('')
                  else {
                    findInput(findCard(anchorRef.current))?.focus?.()
                    setDeckOpen(false)
                  }
                  return
                }
                const rows = deckRowIndicesRef.current
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (rows.length > 0) {
                    deckPointerPosRef.current = { x: -1, y: -1 }
                    const pos = rows.indexOf(assist.candidateIndex)
                    const targetIdx = event.key === 'ArrowDown'
                      ? rows[pos >= 0 ? (pos + 1) % rows.length : 0]
                      : rows[pos >= 0 ? (pos - 1 + rows.length) % rows.length : rows.length - 1]
                    if (runtime.selectCandidateIndex?.(targetIdx)) syncVisibleRefFromStore()
                  }
                  return
                }
                if ((event.key === 'Home' || event.key === 'End') && deckFilter === '' && rows.length > 0) {
                  event.preventDefault()
                  event.stopPropagation()
                  deckPointerPosRef.current = { x: -1, y: -1 }
                  const targetIdx = event.key === 'Home' ? rows[0] : rows[rows.length - 1]
                  if (targetIdx !== assist.candidateIndex && runtime.selectCandidateIndex?.(targetIdx)) syncVisibleRefFromStore()
                  return
                }
                if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                  if (rows.length === 0) {
                    if (event.key === 'Tab') {
                      event.preventDefault()
                      event.stopPropagation()
                      findInput(findCard(anchorRef.current))?.focus?.()
                      setDeckOpen(false)
                      setDeckFilter('')
                    }
                    return
                  }
                  event.preventDefault()
                  event.stopPropagation()
                  const targetIdx = rows.includes(assist.candidateIndex) ? assist.candidateIndex : rows[0]
                  if (targetIdx !== assist.candidateIndex && !runtime.selectCandidateIndex?.(targetIdx)) return
                  const input = findInput(findCard(anchorRef.current))
                  if (input && !editorHasFocus(input)) input.focus?.()
                  setDeckOpen(false)
                  setDeckFilter('')
                  const latestPainted = syncVisibleRefFromStore()
                  adoptRef.current?.(event, latestPainted, true)
                }
              },
              style: {
                flex: 1,
                minWidth: 0,
                boxSizing: 'border-box',
                padding: '3px 6px',
                borderRadius: '5px',
                border: NMP_BD1,
                background: 'transparent',
                color: NMP_CSS_FG1,
                font: 'inherit',
                fontSize: '11px',
                outline: 'none',
              },
            }),
            trimmedDeckFilter !== '' ? h('span', {
              'data-nmp-deck-filter-count': '',
              style: {
                flex: 'none',
                fontSize: '10px',
                color: NMP_CSS_FG3,
                fontFamily: NMP_MONO,
                paddingInlineEnd: '2px',
              },
            }, `${deckRowIndices.length}/${baseDeckIndices.length}`) : null,
          ) : null,
          deckRowIndices.length === 0 && trimmedDeckFilter !== ''
            ? h('div', {
                'data-nmp-deck-empty': '',
                role: 'status',
                'aria-live': 'polite',
                style: {
                  padding: '8px',
                  fontSize: '11px',
                  color: NMP_CSS_FG3,
                  textAlign: 'center',
                },
              }, t('ghost.none'))
            : null,
          h('div', {
            id: deckListId,
            role: 'listbox',
            'aria-label': t('ghost.adopt'),
            style: { display: 'flex', flexDirection: 'column', gap: '2px' },
          },
          deckRowIndices.map((idx, rowNum) => {
            const candText = assist.candidates[idx]
            const active = idx === effectiveDeckIdx
            const src = sources[idx] ?? 'model'
            const srcHint = src === 'context' ? t('ghost.localContext') : src === 'habit' ? t('ghost.localHabit') : src === 'pinned' ? t('ghost.localPinned') : ''
            const remainingForRow = isContinuation ? candText.slice(draft.length) : candText
            const rowChunks = active && partialModHeld && env?.focused
              ? (candText === assist.text ? activeHoverChunks : nmpSplitPartialChunks(remainingForRow, 12))
              : null
            return h(
              'div',
              {
                key: `${idx}:${candText}`,
                style: {
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '2px',
                  width: '100%',
                  borderRadius: '6px',
                  background: active ? NMP_CSS_HOV : 'transparent',
                },
              },
              h(
                'div',
                {
                  id: `${deckListId}-opt-${idx}`,
                  role: 'option',
                  'aria-selected': active,
                  'data-nmp-deck-item': String(idx),
                  tabIndex: -1,
                  onMouseDown: (event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  },
                  onMouseMove: (event) => {
                    const prev = deckPointerPosRef.current
                    if (prev.x === event.clientX && prev.y === event.clientY) return
                    deckPointerPosRef.current = { x: event.clientX, y: event.clientY }
                    if (idx !== assist.candidateIndex && runtime.selectCandidateIndex?.(idx)) {
                      setHoverChunkIdx(-1)
                      syncVisibleRefFromStore()
                    }
                  },
                  onClick: (event) => {
                    event.stopPropagation()
                    const input = findInput(findCard(anchorRef.current))
                    if (input && !editorHasFocus(input)) input.focus?.()
                    if (idx !== assist.candidateIndex && !runtime.selectCandidateIndex?.(idx)) {
                      setDeckOpen(false)
                      return
                    }
                    setDeckOpen(false)
                    setDeckFilter('')
                    const latestAssist = syncVisibleRefFromStore()
                    adopt(undefined, latestAssist, true)
                  },
                  style: {
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '8px',
                    flex: 1,
                    minWidth: 0,
                    textAlign: 'start',
                    paddingBlock: '6px',
                    paddingInline: '8px 6px',
                    border: 'none',
                    background: 'transparent',
                    color: active ? NMP_CSS_FG1 : NMP_CSS_FG2,
                    fontFamily: geometry?.fontFamily ?? 'inherit',
                    fontSize: geometry?.fontSize ?? '13px',
                    lineHeight: geometry?.lineHeight ?? '1.4',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    cursor: 'pointer',
                    boxSizing: 'border-box',
                  },
                },
                h('span', {
                  style: {
                    flex: 'none',
                    minWidth: '16px',
                    fontSize: '11px',
                    color: NMP_CSS_FG3,
                    fontFamily: NMP_MONO,
                  },
                }, `${rowNum + 1}.`),
                h('span', { style: { flex: 1, minWidth: 0 } },
                  isContinuation
                    ? [
                        h('span', { key: 'pf', style: { opacity: 0.55 } }, candText.slice(0, draft.length)),
                        rowChunks !== null
                          ? renderInteractiveChunks(rowChunks, remainingForRow, () => setDeckOpen(false))
                          : renderFilteredText(remainingForRow),
                      ]
                    : rowChunks !== null
                      ? renderInteractiveChunks(rowChunks, candText, () => setDeckOpen(false))
                      : renderFilteredText(candText),
                ),
                src !== 'model' ? nmpSourceMark(h, src, srcHint) : null,
              ),
              (src !== 'pinned' && !isLocalPinOffer && pinnedPhraseProblem(candText, []) === '') || assist.candidates.length > 1
                ? h('div', {
                    style: { display: 'flex', alignItems: 'center', gap: '2px', flex: 'none', paddingBlockStart: '6px', paddingInlineEnd: '6px' },
                  },
                  src !== 'pinned' && !isLocalPinOffer && pinnedPhraseProblem(candText, []) === ''
                    ? h('button', {
                        type: 'button',
                        tabIndex: -1,
                        'data-nmp-deck-pin': String(idx),
                        title: t('ghost.pinOne'),
                        'aria-label': t('ghost.pinOne'),
                        onMouseDown: (event) => { event.preventDefault(); event.stopPropagation() },
                        onClick: (event) => {
                          event.stopPropagation()
                          findInput(findCard(anchorRef.current))?.focus?.()
                          setDeckOpen(false)
                          setDeckFilter('')
                          void runtime.pinSuggestion?.(candText)
                        },
                        style: {
                          flex: 'none',
                          border: 'none',
                          background: 'transparent',
                          padding: '0 2px',
                          fontSize: '11px',
                          lineHeight: '16px',
                          borderRadius: '4px',
                          opacity: active ? 0.85 : 0.45,
                          cursor: 'pointer',
                        },
                      }, '📌')
                    : null,
                  assist.candidates.length > 1
                    ? h('button', {
                        type: 'button',
                        tabIndex: -1,
                        'data-nmp-deck-dismiss': String(idx),
                        title: t('ghost.dismissOne'),
                        'aria-label': t('ghost.dismissOne'),
                        onMouseDown: (event) => { event.preventDefault(); event.stopPropagation() },
                        onClick: (event) => {
                          event.stopPropagation()
                          if (runtime.dismissCandidate?.(idx)) syncVisibleRefFromStore()
                        },
                        style: {
                          flex: 'none',
                          border: 'none',
                          background: 'transparent',
                          padding: '0 3px',
                          fontSize: '11px',
                          lineHeight: '16px',
                          borderRadius: '4px',
                          color: NMP_CSS_FG3,
                          opacity: active ? 0.85 : 0.45,
                          cursor: 'pointer',
                        },
                      }, '×')
                    : null,
                )
                : null,
            )
          })),
          h('div', {
            'data-nmp-deck-footer': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              padding: '3px 8px 2px',
              marginTop: '2px',
              borderTop: NMP_BD1,
              fontSize: '10px',
              lineHeight: '14px',
              color: NMP_CSS_FG3,
              userSelect: 'none',
            },
          }, `↑↓${assist.candidates.length > 1 ? ' · 1–9' : ''} · Enter/Tab${sendOnTab ? ` (${t('ghost.adopt')})` : ''}${isContinuation || assist.candidates.length <= 1 ? '' : ' · Del'} · Esc · ${partialShortcutLabel}`),
        )
      : null

    return h(
      'div',
      {
        ref: anchorRef,
        'data-nmp-anchor': '',
        style: { position: 'absolute', top: 0, left: 0, right: 0, height: 0, pointerEvents: 'none' },
      },
      srLiveRegion,
      candidateDeckPopover,
      ghost,
      noticeNode,
      notice.kind === 'pin-feedback' && (notice.sessionId === '' || notice.sessionId === sessionId)
        ? h('div', {
          'data-nmp-pin-feedback': '',
          role: 'status',
          'aria-atomic': 'true',
          style: {
            position: 'absolute',
            top: geometry !== null ? `${Math.max(0, geometry.top - (showGhost ? 26 : 0))}px` : '4px',
            right: undefined,
            insetInlineEnd: '8px',
            zIndex: 3,
            padding: '2px 6px',
            borderRadius: '4px',
            background: NMP_CSS_BG1,
            border: NMP_BD1,
            color: NMP_CSS_FG2,
            fontSize: '11px',
          },
        }, notice.reason === 'pinned-ok'
          ? t('ghost.pinSaved').split('{n}').join(String(notice.count ?? '')).split('{max}').join(String(notice.max ?? ''))
          : notice.reason === 'pinned-full'
            ? t('ghost.pinFull').split('{max}').join(String(notice.max ?? 10))
            : notice.reason === 'already-pinned'
              ? t('ghost.pinDuplicate')
              : notice.reason === 'too-long'
                ? t('settings.pinnedErrorLong').split('{n}').join(String(PINNED_PHRASE_MAX_GRAPHEMES))
                : t('reason.invalid-config'))
        : null,
      notice.kind === 'send-feedback' && notice.sessionId === sessionId
        ? h('div', {
          'data-nmp-send-feedback': '',
          role: 'status',
          style: {
            position: 'absolute',
            top: geometry !== null ? `${Math.max(0, geometry.top - (showGhost ? 26 : 0))}px` : '4px',
            right: undefined,
            insetInlineEnd: '8px',
            zIndex: 3,
            padding: '2px 6px',
            borderRadius: '4px',
            background: NMP_CSS_BG1,
            color: NMP_CSS_FG2,
            fontSize: '11px',
          },
        }, t(notice.reason === 'send-draft-only' ? 'ghost.sendDraftOnly' :
          notice.reason === 'send-outcome-unknown' ? 'ghost.sendNotConfirmed' : 'ghost.sendNotSent'))
        : null,
      wantButton && geometry !== null
        ? h(
            'button',
            {
              type: 'button',
              'data-nmp-predict': '',
              title: tk('ghost.predictHint'),
              'aria-label': tk('ghost.predictHint'),
              tabIndex: -1,
              // Keep the caret in the input: the click must not move focus.
              onMouseDown: (event) => event.preventDefault(),
              onClick: () => {
                if (!env?.focused) {
                  findInput(findCard(anchorRef.current))?.focus?.()
                }
                runtime.predictNow()
              },
              style: {
                position: 'absolute',
                top: `${geometry.top}px`,
                // Logical inline-end edge of the editor's text area (respects RTL).
                ...(geometry.direction === 'rtl'
                  ? { left: `${geometry.left}px` }
                  : { left: `${geometry.left + geometry.width}px`, transform: 'translateX(-100%)' }),
                pointerEvents: 'auto',
                border: NMP_BD1,
                borderRadius: '6px',
                background: NMP_CSS_BG1,
                color: NMP_CSS_FG3,
                fontFamily: geometry.fontFamily,
                fontSize: '11px',
                lineHeight: '18px',
                padding: '0 6px',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                zIndex: 2,
              },
            },
            t('ghost.predict'),
          )
        : null,
    )
  }
}

/** A compact, keyboard-accessible control in the Host's composer toolbar. */
export function createSessionPauseComponent(react, runtime, t) {
  const { createElement: h } = react
  return function SessionPauseControl({ sessionId }) {
    const configState = useStore(react, runtime.configStore)
    const state = useStore(react, runtime.sessionStore)
    const control = useStore(react, runtime.sessionControlStore)
    useStore(react, runtime.shellStore)
    if (!configState.config.enabled || control.sessionId !== sessionId || !control.show || state.sessionId !== sessionId) return null
    const error = state.reason === '' ? '' : nmpLookupCode(t, 'reason', state.reason)
    const sessionReady = state.available === true || state.pauseAvailable === true
    const disabled = state.pending || !sessionReady || !control.canEdit
    const hint = error || t(state.paused ? 'ghost.sessionResumeHint' : 'ghost.sessionPauseHint')
    return h('span', { style: { position: 'relative', display: 'inline-flex', flex: 'none' } },
      h('button', {
        type: 'button',
        // Static toggle label paired with aria-pressed for unambiguous screen-reader polarity; dynamic tooltip in title.
        'aria-label': t('ghost.sessionPause'),
        'aria-pressed': state.paused,
        'aria-busy': state.pending || undefined,
        'data-nmp-session-toggle': '',
        'data-nmp-session-state': state.pending ? 'pending' : !sessionReady ? 'unavailable' : state.paused ? 'paused' : 'active',
        title: hint,
        disabled,
        onMouseDown: (event) => event.preventDefault(),
        onClick: () => void runtime.toggleSessionPause(sessionId),
        style: {
          display: 'inline-grid',
          placeItems: 'center',
          width: '26px',
          height: '26px',
          padding: 0,
          border: NMP_BD1,
          borderRadius: '6px',
          background: state.paused ? NMP_CSS_HOV : 'transparent',
          color: NMP_CSS_FG2,
          opacity: disabled ? 0.5 : 1,
          cursor: state.pending ? 'progress' : disabled ? 'default' : 'pointer',
        },
      }, h('svg', {
        width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, state.paused ? h('path', { d: 'M5.5 3.5l7 4.5-7 4.5z' }) : h('path', { d: 'M6 4v8m4-8v8' }))),
      error === '' ? null : h('span', {
        role: 'status',
        style: {
          position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)',
        },
      }, error),
    )
  }
}

/**
 * 11 px mark on the "another" chip for one of the user's own phrases: a pin
 * for a pinned phrase, a loop arrow for a message repeated in this session.
 * For a model candidate the slot stays, invisible, so the chip keeps its width.
 */
function nmpSourceMark(h, source, label) {
  const local = source === 'context' || source === 'habit' || source === 'pinned'
  return h(
    'span',
    {
      'data-nmp-source-mark': local ? source : '',
      title: local ? label : undefined,
      style: { display: 'inline-flex', width: '11px', height: '11px', flex: 'none', visibility: local ? 'visible' : 'hidden' },
    },
    h(
      'svg',
      { width: 11, height: 11, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
      source === 'context'
        ? h('path', { d: 'M9 1.5L3.5 9H8l-1 5.5L12.5 7H8l1-5.5z' })
        : source === 'pinned'
          ? h('path', { d: 'M6 2.5h4M7 2.5v4L4.5 9h7L9 6.5v-4M8 9v4.5' })
          : h('path', { d: 'M3 8a5 5 0 0 1 8.6-3.5M13 8a5 5 0 0 1-8.6 3.5M11.8 2.2v2.5H9.3M4.2 13.8v-2.5h2.5' }),
    ),
  )
}

function sameEnv(previous, next) {
  if (previous === next) return true
  if (previous === null || next === null) return false
  for (const key of Object.keys(next)) {
    if (previous[key] !== next[key]) return false
  }
  return true
}
