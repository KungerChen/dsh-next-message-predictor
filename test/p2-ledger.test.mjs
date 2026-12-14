// P2 持久账本测试（临时目录，无网络）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersistentLedger, dayKey } from '../src/host/budget-ledger.js'

async function tempHome() {
  return mkdtemp(join(tmpdir(), 'nmp-ledger-'))
}

function limits(overrides) {
  return { dailyRequestLimit: 200, dailyTokenBudget: 500000, ...(overrides ?? {}) }
}

test('reserve persists dispatch and budget, survives reload', async () => {
  const home = await tempHome()
  try {
    const now = () => 1700000000000
    const ledger = createPersistentLedger({ homeDir: home, now, getTimeZone: () => 'UTC', getLimits: () => limits() })
    const result = await ledger.reserve({
      dispatchKey: 's1\u0000v1\u00001\u0000a7',
      estimate: { inputTokens: 100, maxOutputTokens: 256 },
      trigger: 'auto',
      provider: 'p',
      model: 'm',
      configRevision: 7,
    })
    assert.equal(result.ok, true)
    // B05：新派发尚未展示，不算“已派发”，允许重启后补发一次。
    assert.equal(ledger.hasDispatch('s1\u0000v1\u00001\u0000a7'), false)
    assert.equal(ledger.snapshot().unshownDispatches, 1)
    const snapshot = ledger.snapshot()
    assert.equal(snapshot.requests, 1)
    assert.equal(snapshot.reservedTokens, 356)
    const onDisk = JSON.parse(await readFile(ledger.filePath, 'utf8'))
    assert.ok(onDisk.dispatches['s1\u0000v1\u00001\u0000a7'])
    // 展示后账本标记 shown，同一回合不再补发。
    await ledger.markShown('s1\u0000v1\u00001\u0000a7')
    assert.equal(ledger.hasDispatch('s1\u0000v1\u00001\u0000a7'), true)
    // 新实例（模拟重启）能读到派发记录与展示状态。
    const reloaded = createPersistentLedger({ homeDir: home, now, getTimeZone: () => 'UTC', getLimits: () => limits() })
    await reloaded.ensureLoaded()
    assert.equal(reloaded.hasDispatch('s1\u0000v1\u00001\u0000a7'), true)
    assert.equal(reloaded.snapshot().requests, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('B05: unshown dispatch may be retried once, shown or used-up dispatch is refused', async () => {
  const home = await tempHome()
  try {
    const ledger = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    const first = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 1, maxOutputTokens: 1 } })
    assert.equal(first.ok, true)
    // 未展示：允许一次（模拟 Host 重启后补发）。
    const retry = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 1, maxOutputTokens: 1 } })
    assert.equal(retry.ok, true)
    // 重试额度用尽。
    const third = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 1, maxOutputTokens: 1 } })
    assert.equal(third.ok, false)
    assert.equal(third.reason, 'already-dispatched')
    // 已展示的派发：立刻拒绝任何重派。
    const shownKey = 'k2'
    assert.equal((await ledger.reserve({ dispatchKey: shownKey, estimate: { inputTokens: 1, maxOutputTokens: 1 } })).ok, true)
    await ledger.markShown(shownKey)
    const afterShown = await ledger.reserve({ dispatchKey: shownKey, estimate: { inputTokens: 1, maxOutputTokens: 1 } })
    assert.equal(afterShown.ok, false)
    assert.equal(afterShown.reason, 'already-dispatched')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('B05: legacy dispatch records without shown are treated as shown', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dir, { recursive: true })
    const now = 1700000000000
    await writeFile(
      join(dir, 'ledger.json'),
      JSON.stringify({
        schemaVersion: 1,
        dispatches: { old: { at: now, day: '2023-11-14', trigger: 'auto', provider: 'p', model: 'm', configRevision: 1 } },
        budgetDays: {},
        updatedAt: now,
      }),
      'utf8',
    )
    const ledger = createPersistentLedger({ homeDir: home, now: () => now, getTimeZone: () => 'UTC', getLimits: () => limits() })
    await ledger.ensureLoaded()
    assert.equal(ledger.hasDispatch('old'), true)
    assert.equal((await ledger.reserve({ dispatchKey: 'old', estimate: { inputTokens: 1, maxOutputTokens: 1 } })).ok, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('daily request and token limits refuse without writing', async () => {
  const home = await tempHome()
  try {
    const ledger = createPersistentLedger({
      homeDir: home,
      getLimits: () => limits({ dailyRequestLimit: 1, dailyTokenBudget: 500 }),
    })
    const first = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 100, maxOutputTokens: 100 } })
    assert.equal(first.ok, true)
    const requestLimited = await ledger.reserve({ dispatchKey: 'k2', estimate: { inputTokens: 1, maxOutputTokens: 1 } })
    assert.equal(requestLimited.ok, false)
    assert.equal(requestLimited.reason, 'daily-request-limit')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  const home2 = await tempHome()
  try {
    const ledger = createPersistentLedger({
      homeDir: home2,
      getLimits: () => limits({ dailyRequestLimit: 100, dailyTokenBudget: 300 }),
    })
    const result = await ledger.reserve({ dispatchKey: 'big', estimate: { inputTokens: 200, maxOutputTokens: 200 } })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'daily-token-budget')
  } finally {
    await rm(home2, { recursive: true, force: true })
  }
})

test('settle records reported usage and counts unknown usage conservatively', async () => {
  const home = await tempHome()
  try {
    const ledger = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 50, maxOutputTokens: 50 } })
    await ledger.settle({ reservedTokens: 100, usage: { inputTokens: 30, outputTokens: 5, reasoningTokens: 2 } })
    let snapshot = ledger.snapshot()
    assert.equal(snapshot.inputTokens, 30)
    assert.equal(snapshot.outputTokens, 5)
    assert.equal(snapshot.reasoningTokens, 2)
    assert.equal(snapshot.reservedTokens, 0)
    await ledger.reserve({ dispatchKey: 'k2', estimate: { inputTokens: 50, maxOutputTokens: 50 } })
    await ledger.settle({ reservedTokens: 100, usage: undefined, markUnknown: true })
    snapshot = ledger.snapshot()
    assert.equal(snapshot.unknownUsage, 1)
    // 0.4.1: the call is over, so the charge is an estimate, not a reservation.
    // Without any detail about how the call ended, the estimate is the whole reservation.
    assert.equal(snapshot.reservedTokens, 0)
    assert.equal(snapshot.estimatedTokens, 100)
    assert.equal(snapshot.usedTokens, 30 + 5 + 2 + 100)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('settlement after midnight applies usage and reservations to the dispatch day', async () => {
  const home = await tempHome()
  try {
    // 05:59:59Z is one second before midnight in America/Chicago (UTC-6 in November).
    let instant = Date.parse('2026-11-10T05:59:59Z')
    const ledger = createPersistentLedger({ homeDir: home, now: () => instant, getTimeZone: () => 'America/Chicago' })
    const previous = await ledger.reserve({ dispatchKey: 'before-midnight', estimate: { inputTokens: 50, maxOutputTokens: 50 } })
    instant += 2000
    const next = await ledger.reserve({ dispatchKey: 'after-midnight', estimate: { inputTokens: 50, maxOutputTokens: 50 } })
    await ledger.settle({ ...previous, usage: { inputTokens: 30, outputTokens: 5 } })
    assert.equal(ledger.snapshot().reservedTokens, 100)
    assert.equal(ledger.snapshot().inputTokens, 0)
    const { budgetDays } = JSON.parse(await readFile(ledger.filePath, 'utf8'))
    assert.equal(budgetDays[previous.day].reservedTokens, 0)
    assert.equal(budgetDays[previous.day].inputTokens, 30)
    await ledger.settle({ ...next, dispatchKey: 'after-midnight', notDispatched: true })
    assert.equal(ledger.snapshot().requests, 0)
    assert.equal(ledger.snapshot().reservedTokens, 0)
    assert.equal(ledger.hasDispatch('after-midnight'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('stale dispatches and old budget days are pruned on load', async () => {
  const home = await tempHome()
  try {
    const ledger = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await ledger.ensureLoaded()
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(home, 'next-message-predictor'), { recursive: true })
    const oldAt = Date.now() - 48 * 60 * 60 * 1000
    const oldDay = dayKey(Date.now() - 10 * 24 * 60 * 60 * 1000, 'UTC')
    await writeFile(
      ledger.filePath,
      JSON.stringify({
        schemaVersion: 1,
        dispatches: {
          old: { at: oldAt },
          fresh: { at: Date.now() },
        },
        budgetDays: {
          [oldDay]: { requests: 5, inputTokens: 1, outputTokens: 1, reasoningTokens: 0, unknownUsage: 0, reservedTokens: 0 },
        },
      }),
      'utf8',
    )
    const reloaded = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await reloaded.ensureLoaded()
    assert.equal(reloaded.hasDispatch('old'), false)
    assert.equal(reloaded.hasDispatch('fresh'), true)
    assert.equal(reloaded.snapshot().requests, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('dayKey follows the configured IANA time zone', () => {
  const instant = Date.parse('2026-11-10T02:00:00Z')
  assert.equal(dayKey(instant, 'UTC'), '2026-11-10')
  assert.equal(dayKey(instant, 'America/Chicago'), '2026-11-09')
  assert.equal(dayKey(instant, 'Not/AZone'), '2026-11-10')
})

test('ledger: a failed settlement write keeps the charge in memory and retries without double counting', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    const ledger = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    const reservation = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 100, maxOutputTokens: 50 } })
    assert.equal(reservation.ok, true)
    // 用目录占据账本文件位置：rename 目标不可写，模拟受控写失败（不依赖真实文件锁）。
    const ledgerFile = join(dir, 'ledger.json')
    await rm(ledgerFile)
    await mkdir(ledgerFile, { recursive: true })
    const saved = await ledger.settle({ ...reservation, dispatchKey: 'k1', finishKind: 'stop', usage: { inputTokens: 30, outputTokens: 5 } })
    assert.equal(saved, false)
    let snapshot = ledger.snapshot()
    assert.equal(snapshot.persistPending, true)
    assert.equal(snapshot.inputTokens, 30, 'the actual charge stays in memory')
    assert.equal(snapshot.outputTokens, 5)
    assert.equal(snapshot.reservedTokens, 0)
    // 本次失败没有留下 temp 文件
    assert.equal((await readdir(dir)).some((name) => name.endsWith('.tmp')), false)
    // 释放阻塞后，下一次串行操作会补写未落盘的结算
    await rm(ledgerFile, { recursive: true, force: true })
    const next = await ledger.reserve({ dispatchKey: 'k2', estimate: { inputTokens: 10, maxOutputTokens: 5 } })
    assert.equal(next.ok, true)
    snapshot = ledger.snapshot()
    assert.equal(snapshot.persistPending, false)
    assert.equal(snapshot.inputTokens, 30, 'the settlement is not applied twice')
    const onDisk = JSON.parse(await readFile(ledgerFile, 'utf8'))
    assert.equal(onDisk.budgetDays[snapshot.day].inputTokens, 30)
    assert.equal(onDisk.budgetDays[snapshot.day].outputTokens, 5)
    assert.equal(onDisk.budgetDays[snapshot.day].requests, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a failed reserve rolls back without claiming a pending settlement is on disk', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    const ledger = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    const first = await ledger.reserve({ dispatchKey: 'k1', estimate: { inputTokens: 100, maxOutputTokens: 50 } })
    assert.equal(first.ok, true)
    const ledgerFile = join(dir, 'ledger.json')
    await rm(ledgerFile)
    await mkdir(ledgerFile, { recursive: true })
    const failed = await ledger.reserve({
      dispatchKey: 'k2', estimate: { inputTokens: 10, maxOutputTokens: 5 }, trigger: 'auto', turnKey: 't1',
    })
    assert.deepEqual(failed, { ok: false, reason: 'ledger-write-failed' })
    const snapshot = ledger.snapshot()
    assert.equal(snapshot.requests, 1, 'the failed reservation is rolled back')
    assert.equal(snapshot.reservedTokens, 150, 'only the first reservation remains')
    assert.equal(snapshot.persistPending, false, 'no settlement is waiting for a write after the rollback')
    assert.equal(ledger.hasDispatch('k2'), false)
    assert.deepEqual(ledger.turnCalls('t1'), { auto: 0, manual: 0 })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('ledger: corrupt, unreadable and missing files are told apart', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'ledger.json')
    // 1) 首次不存在是正常状态，不是损坏
    const fresh = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await fresh.ensureLoaded()
    assert.equal(fresh.snapshot().ledgerState, 'missing')
    // 2) 有效 JSON 但不是账本对象：损坏 + 留副本，不当成首次启动
    await writeFile(file, '[1,2,3]', 'utf8')
    const corrupt = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await corrupt.ensureLoaded()
    const corrupted = corrupt.snapshot()
    assert.equal(corrupted.ledgerState, 'corrupt')
    assert.equal(corrupted.requests, 0)
    assert.ok((await readdir(dir)).some((name) => name.startsWith('ledger.json.corrupt-')))
    // 3) 读失败（目录占位）与“不存在”区分
    await rm(file, { recursive: true, force: true })
    await mkdir(file, { recursive: true })
    const unreadable = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await unreadable.ensureLoaded()
    assert.equal(unreadable.snapshot().ledgerState, 'read-error')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('ledger: JSON that parses but is structurally damaged is reported instead of an empty ok ledger', async () => {
  const home = await tempHome()
  try {
    const dir = join(home, 'next-message-predictor')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'ledger.json')
    const cases = [
      ['missing maps in a v2 ledger', '{"schemaVersion":2}', 'invalid-structure'],
      ['budgetDays is a string', '{"schemaVersion":2,"dispatches":{},"turns":{},"budgetDays":"damaged"}', 'invalid-structure'],
      ['dispatches is null', '{"schemaVersion":2,"dispatches":null,"turns":{},"budgetDays":{}}', 'invalid-structure'],
      ['turns is an array', '{"schemaVersion":2,"dispatches":{},"turns":[],"budgetDays":{}}', 'invalid-structure'],
      ['unsupported schema version', '{"schemaVersion":99,"dispatches":{},"turns":{},"budgetDays":{}}', 'unsupported-version'],
      ['a record whose fields cannot be used', '{"schemaVersion":2,"dispatches":{"k":{"at":"yesterday"}},"turns":{},"budgetDays":{}}', 'data-dropped'],
    ]
    for (const [label, text, reason] of cases) {
      await writeFile(file, text, 'utf8')
      const ledger = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
      await ledger.ensureLoaded()
      const snapshot = ledger.snapshot()
      assert.equal(snapshot.ledgerState, 'corrupt', label)
      assert.equal(snapshot.ledgerError, reason, label)
      assert.equal(snapshot.requests, 0, label)
      const backups = (await readdir(dir)).filter((name) => name.startsWith('ledger.json.corrupt-'))
      assert.ok(backups.length > 0, label)
      // 备份必须是被判定损坏的原文，逐字节一致。
      assert.equal(await readFile(join(dir, backups[0]), 'utf8'), text, label)
      for (const name of backups) await rm(join(dir, name), { force: true })
      // D03=B：未经显式恢复不能预留，也不能把原始损坏文件覆盖成正常空账本。
      const written = await ledger.reserve({ dispatchKey: `after-${reason}`, estimate: { inputTokens: 10, maxOutputTokens: 10 } })
      assert.deepEqual(written, { ok: false, reason: 'ledger-paused' }, label)
      assert.equal(await readFile(file, 'utf8'), text, label)
      assert.equal(ledger.snapshot().ledgerState, 'corrupt', label)
      assert.equal((await ledger.recover({ mode: 'reset', confirm: true })).ok, true, label)
      assert.equal(ledger.snapshot().modelPaused, false, label)
      await rm(dir, { recursive: true, force: true })
      await mkdir(dir, { recursive: true })
    }
    // 合法的空账本与旧版 v1（没有 turns）仍是 ok。
    await writeFile(file, '{"schemaVersion":2,"dispatches":{},"turns":{},"budgetDays":{}}', 'utf8')
    const current = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await current.ensureLoaded()
    assert.equal(current.snapshot().ledgerState, 'ok')
    await writeFile(file, '{"schemaVersion":1,"dispatches":{},"budgetDays":{}}', 'utf8')
    const legacy = createPersistentLedger({ homeDir: home, getLimits: () => limits() })
    await legacy.ensureLoaded()
    assert.equal(legacy.snapshot().ledgerState, 'ok')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
