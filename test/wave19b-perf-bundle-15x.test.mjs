import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { extractPositiveActionScopes, classifyDisplayDecision, isAskingHighImpactApproval } from '../src/host/semantic-filter.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { normalizeConfig, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_SESSION_STATE } from '../src/shared/protocol.js'

test('Wave 19B: lib/client.js stays strictly below 458 KB with front-coded __NMP_I18N_KEYS & optimal DP LZ77', () => {
  const bytes = statSync('lib/client.js').size
  assert.ok(bytes < 458_000, `expected lib/client.js < 458000 B, got ${bytes} B`)
  const bundle = readFileSync('lib/client.js', 'utf8')
  assert.ok(bundle.includes('const __NMP_I18N_KEYS = ['), 'must preserve __NMP_I18N_KEYS literal prefix')
  assert.ok(bundle.includes('.flatMap('), 'must front-code __NMP_I18N_KEYS with flatMap')
  assert.ok(bundle.includes('__lz: 2'), 'must keep V2 LZ77 decoder marker')
})

test('Wave 19B: semantic-filter EMPTY_SET & fast-path produce exact results', () => {
  const e1 = extractPositiveActionScopes('')
  const e2 = extractPositiveActionScopes('   ')
  assert.equal(e1, e2)
  assert.equal(e1.size, 0)
  const d = classifyDisplayDecision('Run tests', 'x'.repeat(2500), { evidenceStatus: 'readable', restrictions: new Set(), allowedScopes: new Set() })
  assert.equal(d.decision, 'allow')
  assert.equal(isAskingHighImpactApproval('Here is a harmless paragraph. '.repeat(60)), false)
  assert.equal(isAskingHighImpactApproval('现在推送到生产环境吗？'), true)
})

test('Wave 19B: handleSessionState short-circuits without calling verifyAnchor when resultCache and prewarmCache are empty', async () => {
  const { config } = normalizeConfig({ enabled: true, provider: 'fixed-test', modelMode: 'fixed' })
  let verifyCalls = 0
  const service = createPredictorService({
    config,
    configErrors: [],
    adapter: { sessionKnown: () => true },
    contextReader: {
      verifyAnchor: async () => {
        verifyCalls += 1
        return { ok: true, turn: 1, assistantSeq: 2, completedAt: 10, isCurrent: () => true }
      },
    },
    modelProvider: null,
    ledger: { flush: async () => {} },
    results: null,
    sessionState: {
      snapshot: () => ({ hostId: 'h1', sessionId: 's1', paused: false, pauseRevision: 0, turnRevision: 0, stateRevision: 0, terminal: '' }),
      subscribe: () => () => {},
      isOfferValid: () => true,
      resumedAt: () => 0,
    },
  })
  const res = await service.handle({
    operation: OPERATION_SESSION_STATE,
    schemaVersion: SCHEMA_VERSION,
    sessionId: 'sess-19b',
    anchor: { sessionId: 'sess-19b', branchEpoch: 'v1', turnId: 't1a2', completedEventSeq: 3, contextRevision: 'r1' },
    includeCachedOffer: true,
    expectedConfigRevision: service.revision,
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(verifyCalls, 0)
  service.dispose()
})
