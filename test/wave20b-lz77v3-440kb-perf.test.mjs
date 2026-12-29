import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { redactSecrets, extractTurnConstraints } from '../src/host/context-builder.js'
import { detectConversationLanguage } from '../src/shared/prompt.js'
import { lastCompletedTurn } from '../src/client/dom.js'

test('Wave 20B: LZ77 V3 + safe identifier shortening + micro-helpers slash lib/client.js strictly below 445 KB', () => {
  const bytes = statSync('lib/client.js').size
  assert.ok(bytes < 445_000, `expected lib/client.js < 445000 B, got ${bytes} B`)
  const bundle = readFileSync('lib/client.js', 'utf8')
  assert.ok(bundle.includes('const _iA=Array.isArray'))
  assert.ok(bundle.includes('const __NMP_I18N_KEYS = ['))
  assert.ok(bundle.includes('__lz: 2'))
})

test('Wave 20B: fastHash128 redaction & constraint caching preserve exact correctness', () => {
  const r1 = redactSecrets('api_key = "sk_live_abcdefghijklmno12345"')
  const r2 = redactSecrets('api_key = "sk_live_abcdefghijklmno12345"')
  assert.equal(r1.text, r2.text)
  assert.ok(r1.redactions >= 1)
  const c1 = extractTurnConstraints([{ role: 'user', text: '不要推送到远端' }])
  assert.ok(c1.restrictions.has('push'))
  assert.equal(detectConversationLanguage([{ role: 'user', text: 'npm test' }, { role: 'user', text: 'Please check why tests fail' }]), 'en')
  assert.equal(detectConversationLanguage([{ role: 'user', text: '帮我检查为什么报错' }]), 'zh')
})

test('Wave 20B: dom.js lastCompletedTurn uses hasAssistantText fast path & handles turn-error safely', () => {
  const nodes = [
    { kind: 'assistant', turn: 1, seq: 2, blocks: [{ kind: 'text', text: 'Done!' }] },
    { kind: 'turn-error', turn: 1 },
  ]
  const turnEnds = new Map([[1, 3]])
  assert.equal(lastCompletedTurn(nodes, turnEnds), null)
  const okNodes = [{ kind: 'assistant', turn: 2, seq: 5, blocks: [{ kind: 'text', text: 'Ready!' }] }]
  assert.equal(lastCompletedTurn(okNodes, new Map([[2, 6]]))?.text, 'Ready!')
})
