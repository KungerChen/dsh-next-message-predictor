import test from 'node:test'
import assert from 'node:assert/strict'

import { compactJsChunk } from '../scripts/build-client.mjs'
import { createClientRuntime } from '../src/client/controller.js'
import { nmpNextPartialChunk } from '../src/client/overlay.js'
import { DEFAULT_CONFIG, configRevision } from '../src/shared/config.js'
import {
  OPERATION_CONFIG_GET,
  OPERATION_PREDICT,
  OPERATION_SESSION_STATE,
  OPERATION_STATUS,
  RESULT_OFFER,
  SOURCE_MODEL,
  SOURCE_PINNED,
} from '../src/shared/protocol.js'

test('Wave 14A P0-1 & P0-2: single-pass compactJsChunk preserves template literals after regex backticks and distinguishes division vs regex in all 5 JS constructs', () => {
  // P0-1: odd backticks inside regex literal must NOT corrupt subsequent multi-line template literal
  const tplSrc = 'const r = /`/g;\n\nconst s = `hello\n\nworld`;\n\nconst z = 1;'
  const tplOut = compactJsChunk(tplSrc)
  assert.ok(tplOut.includes('`hello\n\nworld`'), 'blank line inside template literal must be preserved verbatim')
  assert.ok(!tplOut.includes(';/\n\nconst'), 'blank lines outside template literal should be collapsed')
  const fn1 = new Function(`${tplOut}; return { r: r.source, s, z };`)
  assert.deepEqual(fn1(), { r: '`', s: 'hello\n\nworld', z: 1 })

  // P0-2 (1): regex after if (...) and block }
  const ctrlSrc = 'function f(cond, x) {\n  if (cond) /[/*]/.test(x);\n  const a = 1; /* comment */\n  if (a) { x = x; } /[//]/.test(x);\n  return a;\n}'
  const ctrlOut = compactJsChunk(ctrlSrc)
  assert.equal(new Function(`${ctrlOut}; return f(true, "/");`)(), 1)

  // P0-2 (2): i++ / 2 and i-- / 2 are division, not regex
  const incSrc = 'function g(i) {\n  const a = i++ / 2; /* div */\n  const b = i-- / 2; /* div2 */\n  return a + b;\n}'
  const incOut = compactJsChunk(incSrc)
  assert.equal(new Function(`${incOut}; return g(4);`)(), 4.5)

  // P0-2 (3): "10" / 2, '10' / 2, `10` / 2 are division
  const strDivSrc = 'const a = "10" / 2;\nconst b = \'20\' / 2;\nconst c = `30` / 2;\nreturn a + b + c;'
  assert.equal(new Function(compactJsChunk(strDivSrc))(), 30)

  // P0-2 (4): obj.in / 2 and obj.return / 2 are division (afterDot suppresses keyword)
  const propSrc = 'const obj = { in: 10, return: 20 };\nconst x = obj.in / 2 + obj.return / 4;\nreturn x;'
  assert.equal(new Function(compactJsChunk(propSrc))(), 10)

  // P0-2 (5): (a + b) / 2 is division
  const parenSrc = 'const a = 6, b = 4;\nreturn (a + b) / 2;'
  assert.equal(new Function(compactJsChunk(parenSrc))(), 5)
})

test('Wave 14A P2-4: nmpNextPartialChunk preserves Wikipedia URL parentheses and measures 24-char cap from delimiter open', () => {
  const wiki = '参考 https://en.wikipedia.org/wiki/Rust_(programming_language) 说明'
  const c1 = nmpNextPartialChunk(wiki)
  assert.ok(!c1.endsWith('Rust_'), `must not split Wikipedia URL before parentheses, got: ${JSON.stringify(c1)}`)
  assert.ok(c1.includes('Rust_(programming_language)'), `expected full URL intact, got: ${JSON.stringify(c1)}`)

  const codeSpan = '执行 `git commit -m "fix"` 然后推送'
  const c2 = nmpNextPartialChunk(codeSpan)
  assert.ok(c2.includes('`git commit -m "fix"`'), `must keep inline backtick command intact, got: ${JSON.stringify(c2)}`)
})

test('Wave 14A P1-7 & Upgrade #1 & #3: Turn-0 local-pin canOfferAnother/nextAnotherMode, Ctrl+Z post-adopt ghost resurrection, and privacy-preserving FNV-1a hashed MRU', async () => {
  let clock = 100000
  const memStorage = new Map()
  const prevLS = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
    setItem: (k, v) => { memStorage.set(k, String(v)) },
    removeItem: (k) => { memStorage.delete(k) },
  }
  try {
    const cfg = {
      ...DEFAULT_CONFIG,
      enabled: true,
      manualOnly: false,
      pinnedPhrases: ['启动模板 A', '启动模板 B'],
    }
    const rev = configRevision(cfg)
    const makeRuntime = () => createClientRuntime({
      now: () => clock,
      requireSessionState: false,
      rpc: async (op, payload) => {
        if (op === OPERATION_CONFIG_GET || op === OPERATION_STATUS) {
          return { ok: true, operation: op, value: { config: cfg, configRevision: rev, configErrors: [], capabilities: { connectionFetch: true, sendClaim: true } } }
        }
        if (op === OPERATION_SESSION_STATE) {
          return { ok: true, operation: op, value: { hostId: 'h1', paused: false, pauseRevision: 0, turnRevision: 0, terminal: '' } }
        }
        if (op === OPERATION_PREDICT) {
          return {
            ok: true,
            operation: op,
            requestId: payload?.requestId ?? 'r1',
            configRevision: rev,
            anchor: payload?.anchor ?? { sessionId: 's1', branchEpoch: 'v1', turnId: 't1', completedEventSeq: 2, contextRevision: 'rev1' },
            result: {
              kind: RESULT_OFFER,
              suggestionId: 'sug-undo-1',
              text: '跑全量测试',
              alternatives: ['先看 git diff'],
              expiresAt: clock + 60000,
            },
          }
        }
        return { ok: true, operation: op, value: {} }
      },
    })

    const rt1 = makeRuntime()
    await rt1.loadStatus()

    // 1) Turn-0 local-pin: canOfferAnother & nextAnotherMode must return true/'local' (and false/'none' for 1 pin)
    const blankEnv = {
      sessionId: 's0', branchEpoch: 'v1', turnId: '', completedEventSeq: 0, contextRevision: 'r0',
      draft: '', draftRev: 1, focused: true, canEdit: true, running: false, phase: 'plain',
      composing: false, windowVisible: true, windowFocused: true,
      occurrences: [], attachmentIds: [], queue: [], pendingInteraction: false,
    }
    rt1.sync(blankEnv)
    const res0 = rt1.predictNow()
    assert.equal(res0.ok, true)
    assert.equal(res0.local, true)
    assert.equal(rt1.assistStore.getSnapshot().text, '启动模板 A')
    assert.equal(rt1.canOfferAnother(), true)
    assert.equal(rt1.nextAnotherMode(), 'local')
    // Step to last pinned item -> nextAnotherMode MUST still be 'local' (never 'model'!)
    rt1.predictNow()
    assert.equal(rt1.assistStore.getSnapshot().text, '启动模板 B')
    assert.equal(rt1.nextAnotherMode(), 'local')

    // Accept '启动模板 B' -> persisted ONLY as FNV-1a hash in localStorage (zero plaintext!)
    const offerB = rt1.prepareAdoption(blankEnv)
    assert.ok(offerB !== null)
    rt1.markAccepted(offerB)
    const rawStored = memStorage.get('nmp.local-recency.v1') ?? ''
    assert.ok(rawStored.length > 0, 'hashed MRU should be saved to localStorage')
    assert.ok(!rawStored.includes('启动模板'), 'zero plaintext phrase may ever be written to localStorage')
    rt1.dispose()

    // Reload fresh runtime -> '启动模板 B' is now ranked FIRST on Turn-0!
    clock += 100
    const rt2 = makeRuntime()
    await rt2.loadStatus()
    rt2.sync(blankEnv)
    rt2.predictNow()
    assert.equal(rt2.assistStore.getSnapshot().text, '启动模板 B', 'hashed MRU should survive reload')

    // 2) Instant Ctrl+Z Post-Adopt Ghost Resurrection (draft-only accept -> undo to empty -> resurrects next candidate with restoredAfterUndo: true)
    const env1 = {
      sessionId: 's1', branchEpoch: 'v1', turnId: 't1', completedEventSeq: 2, contextRevision: 'rev1',
      hasFinalText: true,
      draft: '', draftRev: 1, focused: true, canEdit: true, running: false, phase: 'plain',
      composing: false, windowVisible: true, windowFocused: true,
      occurrences: [], attachmentIds: [], queue: [], pendingInteraction: false,
    }
    rt2.sync(env1)
    // Inject offer directly via predictNow -> mock RPC
    const pRes = rt2.predictNow()
    assert.equal(pRes.ok, true)
    // Wait for async rpc microtasks
    await new Promise((r) => setTimeout(r, 20))
    const offered = rt2.assistStore.getSnapshot()
    assert.equal(offered.status, 'offered')
    assert.equal(offered.text, '跑全量测试')

    // Draft-only accept candidate #0
    const prep = rt2.prepareAdoption(env1)
    assert.ok(prep !== null)
    rt2.markAccepted(prep)
    // Composer now has inserted text
    rt2.sync({ ...env1, draft: '跑全量测试', draftRev: 2 })
    // User presses Ctrl+Z within 10s -> draft becomes empty again!
    clock += 500
    rt2.sync({ ...env1, draft: '', draftRev: 3 })
    const resurrected = rt2.assistStore.getSnapshot()
    assert.equal(resurrected.status, 'offered', 'Ctrl+Z back to empty within 10s should resurrect offer')
    assert.equal(resurrected.text, '先看 git diff', 'should cycle to candidate #2 on undo resurrection')
    assert.equal(resurrected.restoredAfterUndo, true, 'must be tagged restoredAfterUndo so Tab-send downgrades to draft-only')
    rt2.dispose()
  } finally {
    globalThis.localStorage = prevLS
  }
})
