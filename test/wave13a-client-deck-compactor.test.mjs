import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_CONFIG, formatDeckShortcut, formatDirectDigitShortcut } from '../src/shared/config.js'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpNextPartialChunk, nmpSplitPartialChunks } from '../src/client/overlay.js'

const ROOT = path.resolve(import.meta.dirname, '..')

function baseEnv(overrides = {}) {
  return {
    sessionId: 's-13a',
    turnId: 't1a2',
    completedEventSeq: 3,
    branchEpoch: 'v1',
    contextRevision: '2:2',
    running: false,
    hasFinalText: true,
    sessionBlank: false,
    sessionRemoved: false,
    awaitingFirstTurn: false,
    canEdit: true,
    canManageSession: true,
    draft: '',
    draftRev: 1,
    occurrencesCount: 0,
    attachmentCount: 0,
    claimed: false,
    phase: 'plain',
    queuedCount: 0,
    composing: false,
    pendingInteraction: false,
    menuOpen: false,
    windowVisible: true,
    windowFocused: true,
    focused: true,
    inputMissing: false,
    ...overrides,
  }
}

test('Wave 13A P1-4: nmpNextPartialChunk handles apostrophes (don\'t/user\'s), punctuation inside paired delimiters, and CJK brackets', () => {
  // Apostrophes must NOT push an unclosed quote onto pairStack and swallow the whole sentence
  const c1 = nmpSplitPartialChunks("检查 user's 配置文件并重启服务")
  assert.ok(c1.length >= 2, `expected multi-chunk split despite apostrophe, got: ${JSON.stringify(c1)}`)
  assert.equal(c1.join(''), "检查 user's 配置文件并重启服务")

  const c2 = nmpSplitPartialChunks("请把 don't 和 can't 这两个词改一下")
  assert.equal(c2.join(''), "请把 don't 和 can't 这两个词改一下")
  assert.ok(!c2.some((x) => x.includes("don't 和 can't")), `apostrophes must not pair across words: ${JSON.stringify(c2)}`)

  // Punctuation inside paired delimiters must NOT slice the pair in half
  const c3 = nmpNextPartialChunk('检查 (a, b) 是否一致，然后继续测试')
  assert.ok(c3.includes('(a, b)'), `expected intact (a, b), got: ${JSON.stringify(c3)}`)

  const c4 = nmpNextPartialChunk('修复 "foo, bar" 后重新验证')
  assert.ok(c4.includes('"foo, bar"'), `expected intact "foo, bar", got: ${JSON.stringify(c4)}`)

  const c5 = nmpNextPartialChunk('把 `foo: bar` 和其余配置一起更新')
  assert.ok(c5.includes('`foo: bar`'), `expected intact backticks, got: ${JSON.stringify(c5)}`)

  // CJK brackets stay intact
  const c6 = nmpSplitPartialChunks('把「配置文件」和【日志】一起发给我看看')
  assert.equal(c6.join(''), '把「配置文件」和【日志】一起发给我看看')
  assert.ok(c6.some((x) => x.includes('「配置文件」')), `expected intact 「配置文件」, got: ${JSON.stringify(c6)}`)
  assert.ok(c6.some((x) => x.includes('【日志】')), `expected intact 【日志】, got: ${JSON.stringify(c6)}`)
})

test('Wave 13A Upgrade 2: Turn-0 manual starter prompt launcher (0 RPC, zero-send) + RAM-only recency boost for local type-ahead', async () => {
  const rpcs = []
  let clock = 1000
  const runtime = createClientRuntime({
    now: () => clock,
    rpc: async (op) => {
      rpcs.push(op)
      if (op === 'status') {
        return {
          ok: true,
          value: {
            config: {
              ...DEFAULT_CONFIG,
              enabled: true,
              sendOnTab: true,
              manualOnly: false,
              pinnedPhrases: ['继续排查日志', '继续跑全量测试', '只分析问题，不要改代码'],
            },
            configRevision: 1,
            capabilities: { connectionFetch: true, sendClaim: true },
            version: '0.9.1',
          },
        }
      }
      return { ok: true, value: {} }
    },
  })
  await runtime.loadStatus()
  rpcs.length = 0

  // Turn 0 empty composer: auto stays silent
  const turn0Env = baseEnv({ turnId: '', completedEventSeq: 0, hasFinalText: false, sessionBlank: true, awaitingFirstTurn: true, draft: '', draftRev: 1 })
  runtime.sync(turn0Env)
  assert.notEqual(runtime.assistStore.getSnapshot().status, 'offered')

  // Manual Alt+\ on Turn 0 opens 0ms starter prompt ring with 0 RPCs
  const launched = runtime.predictNow()
  assert.deepEqual(launched, { ok: true, local: true })
  assert.equal(rpcs.length, 0)
  const offer0 = runtime.assistStore.getSnapshot()
  assert.equal(offer0.status, 'offered')
  assert.equal(offer0.manualLocalPin, true)
  assert.equal(offer0.text, '继续排查日志')
  assert.equal(runtime.canDisplayOffer(turn0Env), true)

  // Cycling locally on Turn 0 moves to candidate #2
  assert.deepEqual(runtime.predictNow(), { ok: true, local: true })
  assert.equal(runtime.assistStore.getSnapshot().text, '继续跑全量测试')
  // Defense-in-depth: claimSend MUST still refuse manual Turn-0 local-pin with 0 RPCs
  assert.equal(await runtime.claimSend(runtime.assistStore.getSnapshot(), new AbortController().signal), 'send-unavailable')
  assert.equal(rpcs.length, 0)

  // Accept candidate #2 ("继续跑全量测试") -> records RAM recency boost!
  clock += 500
  const prep = runtime.prepareAdoption(turn0Env)
  assert.ok(prep && prep.text === '继续跑全量测试')
  runtime.markAccepted(prep)
  assert.equal(rpcs.length, 0)

  // Now typing "继续" on Turn 1 must rank "继续跑全量测试" FIRST ahead of "继续排查日志"
  runtime.sync(baseEnv({ draft: '继续', draftRev: 2 }))
  assert.equal(runtime.assistStore.getSnapshot().text, '继续跑全量测试', 'recently accepted local phrase must rank #1')
  assert.deepEqual(runtime.assistStore.getSnapshot().candidates, ['继续跑全量测试', '继续排查日志'])
  runtime.dispose()
})

test('Wave 13A P1-3: compactJsChunk preserves multi-line template literals, inline trailing code after block comments, and regexes', () => {
  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts/build-client.mjs'), 'utf8')
  const start = buildSrc.indexOf('const REGEX_PRECEDING_KEYWORDS')
  const end = buildSrc.indexOf('/** Escape one locale value')
  assert.ok(start > 0 && end > start)
  const fn = new Function(`${buildSrc.slice(start, end)}\nreturn compactJsChunk;`)
  const compactJsChunk = fn()

  const sample = [
    '// leading comment',
    '/* tag */ const x = 1',
    '/* multi',
    '   end */ function f(v) { return v / 2 }',
    'const re = /foo\\/bar\\/*baz/gi',
    'const tpl = `line1',
    '',
    '// keep inside template',
    '/* keep block inside template',
    '*/',
    '${x + /* strip inside expr */ 2}',
    'lineEnd`',
  ].join('\n')

  const compacted = compactJsChunk(sample)
  const evalResult = new Function(`${compacted}\nreturn { x, f2: f(6), re: re.source, tpl };`)()
  assert.equal(evalResult.x, 1)
  assert.equal(evalResult.f2, 3)
  assert.equal(evalResult.re, 'foo\\/bar\\/*baz')
  assert.equal(evalResult.tpl, 'line1\n\n// keep inside template\n/* keep block inside template\n*/\n3\nlineEnd')
})

test('Wave 13A P1-1, P1-2, P1-5, P2-1..P2-3 & Upgrades 1 & 3: Overlay, Settings & Config invariants', () => {
  assert.ok(['Option+↓', 'Alt+↓'].includes(formatDeckShortcut()))
  assert.ok(['Ctrl+1–5', 'Alt+Shift+1–5', 'Alt+1–5'].includes(formatDirectDigitShortcut()))

  const overlaySrc = fs.readFileSync(path.join(ROOT, 'src/client/overlay.js'), 'utf8')
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/client/settings.js'), 'utf8')

  // P1-1: synchronous visibleRef helper, N20 measuredFullPreviewKeyRef guardrail, left-button-only chunk click
  assert.ok(overlaySrc.includes('syncVisibleRefFromStore'))
  assert.ok(overlaySrc.includes('measuredFullPreviewKeyRef'))
  assert.ok(overlaySrc.includes('if (event.button !== 0) return'))

  // P1-2 & Upgrade 1: deck scrollIntoView, pointer-move-gated hover, continuation deck, keyboard footer
  assert.ok(overlaySrc.includes('deckPointerPosRef'))
  assert.ok(overlaySrc.includes("scrollIntoView?.({ block: 'nearest' })"))
  assert.ok(overlaySrc.includes('data-nmp-deck-footer'))
  assert.ok(overlaySrc.includes('showMultiLineChips'))

  // P2-1: opposite-modifier guard & scoped useLayoutEffect deps
  assert.ok(overlaySrc.includes('oppositeModHeld'))

  // P2-2 & Upgrade 3: NmpHelp window Escape handler + Settings key legend badges
  assert.ok(settingsSrc.includes("window.addEventListener('keydown', onEsc, true)"))
  assert.ok(settingsSrc.includes('formatDeckShortcut()'))
  assert.ok(settingsSrc.includes('formatDirectDigitShortcut()'))
})
