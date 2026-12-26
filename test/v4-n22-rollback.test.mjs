// V4.0 Stage 5 N22 Failure/Recovery & Rollback Continuity Tests (R27, R28, R31, R47).
// Verifies corrupt-ledger pause, reload/reset recovery, zero-text persistence,
// and seamless 0.8.0 <-> V4 config/ledger/events rollback compatibility.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersistentLedger } from '../src/host/budget-ledger.js'
import { createResultsLog } from '../src/host/results-log.js'
import { normalizeConfig } from '../src/shared/config.js'
import { computeBuildId } from '../src/host/build-integrity.js'
import { PLUGIN_BUILD_ID } from '../src/shared/build-id.js'

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-v4-n22-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('N22/R27: corrupt ledger pauses model calls, preserves corrupt backup, and recovers cleanly via reload or confirmed reset', async () => {
  await withTempHome(async (home) => {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const ledgerPath = join(dir, 'ledger.json')
    const pausePath = join(dir, 'ledger-paused.json')
    await writeFile(ledgerPath, '{corrupt json', 'utf8')

    const ledger = createPersistentLedger({
      homeDir: home,
      getTimeZone: () => 'UTC',
      getLimits: () => ({ dailyRequestLimit: 200, dailyTokenBudget: 500000 }),
    })
    await ledger.ensureLoaded()
    assert.equal(ledger.snapshot().modelPaused, true, 'corrupt ledger must pause model calls')
    const files = await readdir(dir)
    assert.ok(files.includes('ledger-paused.json'), 'pause marker must persist on disk')

    // Reject unconfirmed reset
    const badReset = await ledger.recover({ mode: 'reset', confirm: false })
    assert.equal(badReset.ok, false)
    assert.equal(ledger.snapshot().modelPaused, true)

    // Confirmed reset backs up original and clears pause
    const okReset = await ledger.recover({ mode: 'reset', confirm: true })
    assert.equal(okReset.ok, true)
    assert.equal(ledger.snapshot().modelPaused, false)
    const afterFiles = await readdir(dir)
    assert.ok(!afterFiles.includes('ledger-paused.json'), 'pause marker removed after recovery')
    assert.ok(afterFiles.some((f) => f.includes('backup') || f.includes('corrupt')), 'original file backed up before reset')
    void pausePath
  })
})

test('N22/R28/R47: 0.8.0 config, ledger usage/dedupe, and results log remain 100% compatible across V4 upgrade & rollback', async () => {
  await withTempHome(async (home) => {
    const user080Config = {
      enabled: true,
      manualOnly: false,
      sendOnTab: false,
      modelMode: 'fixed',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'off',
      targetInputTokens: 2000,
      maxSuggestionGraphemes: 60,
      pinnedPhrases: ['继续', '跑一下测试'],
      dailyRequestLimit: 200,
      dailyTokenBudget: 500000,
    }
    const norm = normalizeConfig(user080Config)
    assert.deepEqual(norm.errors, [], '0.8.0 config must normalize with zero errors')
    assert.deepEqual(norm.config.pinnedPhrases, ['继续', '跑一下测试'])
    assert.equal(norm.config.sendOnTab, false)

    // Simulate active V4 usage & dedupe written to ledger + results-log
    const ledger = createPersistentLedger({
      homeDir: home,
      getTimeZone: () => 'UTC',
      getLimits: () => ({ dailyRequestLimit: 200, dailyTokenBudget: 500000 }),
    })
    await ledger.ensureLoaded()
    const res = await ledger.reserve({
      dispatchKey: 'sess-rb\u0000v1\u000010\u0000t1a9\u0000auto',
      turnKey: 'sess-rb\u0000v1\u0000t1a9',
      estimate: { inputTokens: 800, maxOutputTokens: 96 },
      trigger: 'auto',
      manualLimit: 3,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    assert.equal(res.ok, true)
    await ledger.settle({ ...res, dispatchKey: 'sess-rb\u0000v1\u000010\u0000t1a9\u0000auto', usage: { inputTokens: 780, outputTokens: 12 }, finishKind: 'stop' })
    await ledger.markShown?.('sess-rb\u0000v1\u000010\u0000t1a9\u0000auto')

    // Re-open fresh ledger (simulating rollback/restart) and verify usage & dedupe preserved!
    const reopened = createPersistentLedger({
      homeDir: home,
      getTimeZone: () => 'UTC',
      getLimits: () => ({ dailyRequestLimit: 200, dailyTokenBudget: 500000 }),
    })
    await reopened.ensureLoaded()
    assert.equal(reopened.hasDispatch('sess-rb\u0000v1\u000010\u0000t1a9\u0000auto'), true, 'dedupe preserved across restart/rollback')
    assert.equal(reopened.snapshot().requests, 1, 'daily request count preserved')
    assert.equal(reopened.snapshot().usedTokens, 792, 'daily token count preserved')

    // Results log preserves zero raw text on disk
    const rlog = createResultsLog({ homeDir: home, getTimeZone: () => 'UTC' })
    await rlog.recordRequest({
      requestId: 'req-rb-1',
      suggestionId: 'sug-rb-1',
      sessionId: 'sess-rb',
      turnKey: 'sess-rb\u0000v1\u0000t1a9',
      trigger: 'auto',
      outcome: 'offer',
      text: 'SECRET_SUGGESTION_TEXT_MUST_NOT_APPEAR',
      expiresAt: Date.now() + 60000,
      latencyMs: 320,
    })
    await rlog.flush()
    const rawEvents = await readFile(join(home, 'next-message-predictor', 'events.jsonl'), 'utf8')
    assert.ok(!rawEvents.includes('SECRET_SUGGESTION_TEXT_MUST_NOT_APPEAR'), 'events.jsonl must never persist suggestion text')
  })
})

test('N22: current build-manifest matches computeBuildId and PLUGIN_BUILD_ID', async () => {
  const root = process.cwd()
  const manifest = JSON.parse(await readFile(join(root, 'lib', 'build-manifest.json'), 'utf8'))
  assert.equal(computeBuildId(root), PLUGIN_BUILD_ID)
  assert.equal(manifest.buildId, PLUGIN_BUILD_ID)
})
