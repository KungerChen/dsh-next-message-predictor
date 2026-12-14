import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createPredictorService } from '../src/host/predictor-service.js'

const NOW = Date.parse('2026-11-17T12:00:00Z')
const DAY = 86400000
const healthy = () => ({ schemaVersion: 2, budgetDays: {}, dispatches: {}, turns: {} })
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'nmp-policies-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'next-message-predictor')
  await mkdir(dir)
  return { home, dir, file: join(dir, 'ledger.json') }
}
const reserve = ledger => ledger.reserve({ dispatchKey: 'one', estimate: { inputTokens: 20, maxOutputTokens: 10 } })

test('D02: known outside-window generation is excluded, unknown association remains incomplete', async t => {
  const { home, dir } = await fixture(t)
  const boundary = NOW - 7 * DAY
  const rows = [
    { t: boundary - 60000, kind: 'request', outcome: 'offer', g: 'outside', nm: 1 },
    { t: boundary + 60000, kind: 'level', event: 'shown', g: 'outside' },
    { t: boundary + 120000, kind: 'outcome', event: 'accepted', g: 'outside', source: 'model' },
    { t: boundary + 180000, kind: 'request', outcome: 'offer', g: 'outside', nm: 1, cached: true },
    { t: boundary + 240000, kind: 'request', outcome: 'offer', g: 'inside', nm: 1 },
    { t: boundary + 300000, kind: 'outcome', event: 'accepted', g: 'inside', source: 'model' },
    { t: boundary + 310000, kind: 'outcome', event: 'accepted', g: 'inside', source: 'model' },
  ]
  const oldStamp = new Date(boundary - 30000).toISOString().replace(/[:.]/g, '-')
  await writeFile(join(dir, `events.${oldStamp}.jsonl`), JSON.stringify(rows[0]) + '\n')
  await writeFile(join(dir, 'events.jsonl'), rows.slice(1).map(x => JSON.stringify(x)).join('\n') + '\n')
  const summary = await createResultsLog({ homeDir: home, now: () => NOW }).summary(7)
  assert.equal(summary.offers, 1)
  assert.equal(summary.shown, 1)
  assert.equal(summary.accepted, 1)
  assert.equal(summary.orphanEvents, 0)
  assert.equal(summary.incomplete, false)
  rows.push({ t: NOW, kind: 'outcome', event: 'accepted', g: 'unknown' })
  await writeFile(join(dir, 'events.jsonl'), rows.slice(1).map(x => JSON.stringify(x)).join('\n') + '\n')
  const incomplete = await createResultsLog({ homeDir: home, now: () => NOW }).summary(7)
  assert.equal(incomplete.orphanEvents, 1)
  assert.equal(incomplete.incomplete, true)
})

test('D03: damaged ledger blocks reservations without overwriting evidence; reset requires confirmation', async t => {
  const { home, file, dir } = await fixture(t)
  const original = '{"schemaVersion":2,"budgetDays":"damaged"}'
  await writeFile(file, original)
  const ledger = createPersistentLedger({ homeDir: home, now: () => NOW })
  assert.deepEqual(await reserve(ledger), { ok: false, reason: 'ledger-paused' })
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(ledger.snapshot().modelPaused, true)
  assert.equal(ledger.snapshot().requests, 0)
  assert.equal((await ledger.recover({ mode: 'reset' })).ok, false)
  assert.equal((await ledger.recover({ mode: 'reload' })).ok, false)
  assert.equal((await ledger.recover({ mode: 'reset', confirm: true })).ok, true)
  assert.equal(ledger.snapshot().modelPaused, false)
  assert.ok((await readdir(dir)).some(name => name.startsWith('ledger.json.corrupt-')))
  assert.equal((await reserve(ledger)).ok, true)
})

test('D03: a read failure stays paused across restart, missing file and midnight; repaired data can be rechecked', async t => {
  const { home, file } = await fixture(t)
  await mkdir(file)
  const first = createPersistentLedger({ homeDir: home, now: () => NOW })
  await first.ensureLoaded()
  assert.equal(first.snapshot().modelPaused, true)
  await rm(file, { recursive: true })
  const restarted = createPersistentLedger({ homeDir: home, now: () => NOW + DAY })
  assert.equal((await reserve(restarted)).reason, 'ledger-paused')
  assert.equal((await restarted.recover({ mode: 'reload' })).ok, false)
  await writeFile(file, JSON.stringify(healthy()))
  assert.equal((await restarted.recover({ mode: 'reload' })).ok, true)
  const loaded = createPersistentLedger({ homeDir: home, now: () => NOW + DAY })
  assert.equal((await reserve(loaded)).ok, true)
})

test('D04: failed rotation caps the file, persists the gap, throttles retries and resumes after recovery', async t => {
  const { home, dir } = await fixture(t)
  let instant = NOW
  const logs = []
  const stamp = new Date(instant).toISOString().replace(/[:.]/g, '-')
  const blocker = join(dir, `events.${stamp}.jsonl`)
  await mkdir(blocker)
  const make = () => createResultsLog({ homeDir: home, now: () => instant, maxBytes: 2048, logger: text => logs.push(text) })
  let log = make()
  const record = n => log.recordRequest({ requestId: `r${n}`, sessionId: 's', turnKey: 't', trigger: 'auto', outcome: 'abstain', reason: 'model-abstained' })
  for (let i = 0; i < 100; i++) await record(i)
  await log.flush()
  const capped = await stat(join(dir, 'events.jsonl'))
  assert.ok(capped.size <= 4096)
  assert.equal((await log.summary(7)).recordingPaused, true)
  assert.equal(logs.filter(x => x.includes('results rotate failed')).length, 1)
  await rm(blocker, { recursive: true })
  log = make()
  await record('restart')
  await log.flush()
  assert.equal((await stat(join(dir, 'events.jsonl'))).size, capped.size, 'restart cannot skip the retry delay')
  assert.equal((await log.summary(7)).recordingGaps, true)
  instant += 10 * 60000
  await record('recovered')
  await log.flush()
  const recovered = await log.summary(7)
  assert.equal(recovered.recordingPaused, false)
  assert.equal(recovered.rotationFailing, false)
  assert.equal(recovered.recordingGaps, true)
  assert.equal(recovered.incomplete, true)
  const restarted = await make().summary(7)
  assert.equal(restarted.recordingGaps, true)
  instant += 8 * DAY
  assert.equal((await make().summary(7)).recordingGaps, false)
})

test('D03/D04: ledger recovery validates the protocol; paused statistics do not block predictions or charging', async t => {
  const { home, file, dir } = await fixture(t)
  await writeFile(file, '{broken')
  await writeFile(join(dir, 'events-state.json'), JSON.stringify({
    schemaVersion: 1, nextRotateAt: NOW + 600000, rotationFailing: true, pausedSince: NOW, gaps: [],
  }))
  const results = createResultsLog({ homeDir: home, now: () => NOW })
  const ledger = createPersistentLedger({ homeDir: home, now: () => NOW })
  let modelCalls = 0, contextReads = 0
  const service = createPredictorService({
    config: { enabled: true, pinnedPhrases: ['继续第二项'], habitSuggestions: false, targetInputTokens: 16000 },
    ledger, results, now: () => NOW,
    adapter: { connectionAvailable: true, sessionKnown: () => true, capabilities: () => ({ connectionFetch: true }) },
    contextReader: {
      verifyAnchor: async () => ({ ok: true, isCurrent: () => true }),
      read: async () => { contextReads++; return { ok: true, messages: [], input: '合成上下文', estimatedTokens: 1 } },
    },
    modelProvider: {
      resolveRoute: () => ({ ok: true, provider: 'mock', model: 'mock' }),
      previewRoute: () => ({}),
      produce: async () => { modelCalls++; return { kind: 'raw', text: '{"suggestion":"开始第三项"}', finishKind: 'stop', usage: { inputTokens: 20, outputTokens: 4 }, route: { provider: 'mock', model: 'mock' } } },
    },
  })
  t.after(() => service.dispose())
  const request = (trigger, id) => ({ schemaVersion: 1, operation: 'predict', requestId: id, viewId: 'v', trigger,
    anchor: { sessionId: 'synthetic', branchEpoch: '', turnId: 'turn', completedEventSeq: 7, contextRevision: '' } })
  const status = await service.handle({ schemaVersion: 1, operation: 'status' })
  assert.equal(status.body.value.budget.modelPaused, true, 'first status waits for ledger loading')
  const automatic = await service.handle(request('auto', 'auto'))
  assert.equal(automatic.body.result.reason, 'ledger-paused')
  const manual = await service.handle(request('manual', 'manual'))
  assert.equal(manual.body.result.kind, 'offer')
  assert.equal(manual.body.result.fallback, true)
  assert.equal(manual.body.result.modelReason, 'ledger-paused')
  assert.equal(modelCalls, 0)
  assert.equal(contextReads, 0)
  assert.equal(ledger.snapshot().requests, 0)
  const invalid = await service.handle({ schemaVersion: 2, operation: 'ledger.recover', mode: 'reset', confirm: true })
  assert.equal(invalid.status, 400)
  const unconfirmed = await service.handle({ schemaVersion: 1, operation: 'ledger.recover', mode: 'reset', confirm: 'true' })
  assert.equal(unconfirmed.body.error.code, 'ledger-confirm-required')
  const recovered = await service.handle({ schemaVersion: 1, operation: 'ledger.recover', mode: 'reset', confirm: true })
  assert.equal(recovered.body.value.recovered, true)
  const after = await service.handle(request('auto', 'after-recovery'))
  assert.equal(after.body.result.kind, 'offer', JSON.stringify({ response: after.body, modelCalls, budget: ledger.snapshot() }))
  assert.equal(modelCalls, 1)
  assert.equal(ledger.snapshot().requests, 1)
  await results.flush()
  assert.equal((await results.summary(7)).recordingPaused, true)
  assert.equal((await results.summary(7)).requests, 0, 'paused statistics cannot discard the ledger charge')
})

test('D03: failed repair or backup never clears the durable pause', async t => {
  const { home, file, dir } = await fixture(t)
  await mkdir(file)
  const ledger = createPersistentLedger({ homeDir: home, now: () => NOW })
  await ledger.ensureLoaded()
  assert.equal((await ledger.recover({ mode: 'reset', confirm: true })).ok, false)
  assert.equal(ledger.snapshot().modelPaused, true)
  assert.ok((await stat(join(dir, 'ledger-paused.json'))).isFile())
  await rm(file, { recursive: true })
  const repaired = healthy()
  repaired.budgetDays['2026-11-17'] = { requests: 9, inputTokens: 1000 }
  await writeFile(file, JSON.stringify(repaired))
  assert.equal((await ledger.recover({ mode: 'reload' })).ok, true)
  assert.equal(ledger.snapshot().requests, 9)
  assert.equal(ledger.snapshot().inputTokens, 1000)
  assert.equal((await ledger.recover({ mode: 'reset', confirm: true })).reason, 'ledger-not-paused')
})

test('D04: production 10 MiB cap and damaged gap metadata remain visible after restart', async t => {
  const { home, dir } = await fixture(t)
  const file = join(dir, 'events.jsonl')
  await writeFile(file, 'x'.repeat(10 * 1024 * 1024))
  const stamp = new Date(NOW).toISOString().replace(/[:.]/g, '-')
  await mkdir(join(dir, `events.${stamp}.jsonl`))
  const log = createResultsLog({ homeDir: home, now: () => NOW })
  await log.recordRequest({ requestId: 'r', outcome: 'abstain', reason: 'test' })
  await log.flush()
  assert.equal((await stat(file)).size, 10 * 1024 * 1024)
  assert.equal((await log.summary(7)).recordingPaused, true)
  await writeFile(join(dir, 'events-state.json'), '{damaged')
  const restarted = createResultsLog({ homeDir: home, now: () => NOW + 600001 })
  await restarted.recordRequest({ requestId: 'r2', outcome: 'abstain', reason: 'test' })
  await restarted.flush()
  const status = await restarted.summary(7)
  assert.equal(status.recordingStateError, true)
  assert.equal(status.recordingPaused, true)
  assert.equal(status.incomplete, true)
  assert.equal(await readFile(join(dir, 'events-state.json'), 'utf8'), '{damaged')
  assert.equal((await stat(file)).size, 10 * 1024 * 1024)
})
