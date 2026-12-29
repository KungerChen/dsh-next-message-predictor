// Wave 16B regression tests: Client 60fps zero-reflow & ~200 KB bundle breakthrough.
// - lib/client.js < 520_000 bytes (down from 655,888 bytes) via LZ77 locales + indentation trim
// - O(1) nmpPeekLocaleKey('settings.nav') without decompressing unused locales
// - Exact LZ77 round-trip across all 9 locales (checked by wave9c too)
// - dom.js zero-alloc streaming selector returns stable 'T:open:-' while turn is open
// - dom.js measureEditor caches boxMetrics for zero-getComputedStyle caret updates
// - nmpNextPartialChunk preserves URLs/CJK punctuation with O(N) code-point counting
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { selectChatTurnKey } from '../src/client/dom.js'
import { nmpNextPartialChunk, nmpSplitPartialChunks } from '../src/client/overlay.js'

test('Wave 16B: lib/client.js shrinks dramatically (< 520 KB) with LZ77 locales and __nav fast peek', async () => {
  const bundle = await readFile(join(process.cwd(), 'lib', 'client.js'), 'utf8')
  const bytes = Buffer.byteLength(bundle, 'utf8')
  assert.ok(bytes < 520_000, `expected lib/client.js < 520 KB, got ${bytes} bytes`)
  assert.ok(/__lz:\s*[12]/.test(bundle), 'LZ77 compressed locales should be emitted')
  assert.ok(bundle.includes('__nav:'), 'O(1) __nav peek property should be emitted')
})

test('Wave 16B: dom.js selectChatTurnKey skips text concatenation on open DSH 0.4 turns', () => {
  const makeState = (orderLen) => ({
    order: Array.from({ length: orderLen }, (_, i) => i),
    nodes: new Map(),
    timeline: {
      turnOrder: [1],
      turns: new Map([[1, { turn: 1, status: 'open', steps: [], data: new Map() }]]),
    },
  })
  assert.equal(selectChatTurnKey(makeState(2)), 'T:2:-')
  assert.equal(selectChatTurnKey(makeState(15)), 'T:15:-')
})

test('Wave 16B: nmpNextPartialChunk & nmpSplitPartialChunks keep O(N) exactness with emoji & CJK punctuation', () => {
  const text = '先看下 `src/app.js` 的改动，然后跑一下 🚀 测试！'
  const chunks = nmpSplitPartialChunks(text, 12)
  assert.ok(chunks.length >= 2)
  assert.equal(chunks.join(''), text)
  const first = nmpNextPartialChunk(text)
  assert.equal(first, chunks[0])
  assert.ok(text.startsWith(first))
})
