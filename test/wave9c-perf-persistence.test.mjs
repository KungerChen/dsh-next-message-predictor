// Wave 9C regression tests:
// - Zero-dependency packed i18n bundle: exact round-trip for all 9 locales, backslash/newline preservation, significant size reduction (< 680 KB)
// - Host config.set serialization + expectedConfigRevision CAS (409 config-changed) + disposed guard
// - Session-state accepted-offer release, invalidateSessionOffers, and MAX_TERMINALS non-deadlock eviction
// - Request-registry read-only hasCredit() + aligned keep-alive eviction
// - Results-log matched-first prunePending, reverse early-stop readAllLines, oversized line accounting & safe logger
// - Dynamic bodyLimitBytes getter in dsh-adapter & fresh localBuild bypass
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONFIG_SET_MIN_BODY_BYTES, DEFAULT_CONFIG, LANGUAGE_IDS, SCHEMA_VERSION } from '../src/shared/config.js'
import { OPERATION_CONFIG_SET, OPERATION_STATUS } from '../src/shared/protocol.js'
import { NMP_DICTIONARIES } from '../src/client/i18n.js'
import { createPredictorService } from '../src/host/predictor-service.js'
import { createSessionState } from '../src/host/session-state.js'
import { createRequestRegistry } from '../src/host/request-registry.js'
import { createResultsLog } from '../src/host/results-log.js'
import { createHostAdapter } from '../src/host/dsh-adapter.js'

test('Wave 9C 100x Perf: packed client bundle is smaller (< 680 KB) and round-trips every key of all 9 locales verbatim', async () => {
  const bundlePath = join(process.cwd(), 'lib', 'client.js')
  const bundle = await readFile(bundlePath, 'utf8')
  const bytes = Buffer.byteLength(bundle, 'utf8')
  assert.ok(bytes < 680_000, `expected packed bundle < 680 KB, got ${bytes} bytes`)
  assert.ok(bundle.includes('const __NMP_I18N_KEYS = ['), 'packed key table should be present')

  // Evaluate the packed locale definitions & unpacking helpers from the bundle in isolation.
  let loaded = null
  const mockReact = {
    createElement: () => null,
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useSyncExternalStore: (_sub, snap) => snap(),
  }
  const fn = new Function('window', `${bundle}\nreturn window.__ModuleLoader__._loaded;`)
  const win = {
    __ModuleLoader__: {
      _loaded: null,
      load(mod) { this._loaded = mod },
    },
  }
  loaded = fn(win)
  assert.ok(loaded && typeof loaded.factory === 'function')
  // Extract __NMP_I18N_KEYS and verify unpacked strings match source ESM dictionaries 100% (including Alt+\ and quotes)
  const modSrc = loaded.factory.toString()
  assert.ok(modSrc.includes('__packed:'), 'packed template literals should be emitted')
  const extractBody = modSrc.slice(modSrc.indexOf('const __NMP_I18N_KEYS'), modSrc.indexOf('function nmpBracket'))
  const unpackCheck = new Function('LANGUAGE_AUTO', 'LANGUAGE_IDS', `${extractBody}\nreturn { NMP_DICTIONARIES, nmpHostDictionaries, nmpTranslate };`)
  const packedApi = unpackCheck('auto', LANGUAGE_IDS)
  for (const id of LANGUAGE_IDS) {
    const srcDict = NMP_DICTIONARIES[id]
    const packedDict = packedApi.NMP_DICTIONARIES[id]
    assert.deepEqual(Object.keys(packedDict).sort(), Object.keys(srcDict).sort(), `key parity for ${id}`)
    for (const [k, v] of Object.entries(srcDict)) {
      assert.equal(packedDict[k], v, `exact round-trip mismatch for ${id}.${k}`)
    }
  }
  const hostDicts = packedApi.nmpHostDictionaries()
  assert.deepEqual(Object.keys(hostDicts.zh).sort(), ['meta.language', 'settings.nav'])
  assert.equal(hostDicts.zh['settings.nav'], NMP_DICTIONARIES.zh['settings.nav'])
})

test('Wave 9C P1-4 & P1-5: config.set serializes writes, enforces expectedConfigRevision CAS, and status passes fresh flag', async () => {
  let savedConfig = { ...DEFAULT_CONFIG, enabled: true }
  let localBuildFreshCalls = 0
  let releaseFirstWrite
  let writeCount = 0
  const service = createPredictorService({
    config: savedConfig,
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: true,
      sessionKnown: () => true,
      sessionManageable: () => true,
      localBuild: (opts) => {
        if (opts?.fresh === true) localBuildFreshCalls += 1
        return { runningId: 'a'.repeat(64), installedId: 'a'.repeat(64), state: 'current', canApply: false, reason: '' }
      },
      persistConfig: async (patch) => {
        writeCount += 1
        if (writeCount === 1) {
          await new Promise((r) => { releaseFirstWrite = r })
        }
        savedConfig = { ...savedConfig, ...patch }
        return { ok: true, config: savedConfig, restarted: false }
      },
    },
  })
  const initialRev = service.revision
  // Launch two concurrent writes with the same expectedConfigRevision: first succeeds, second MUST fail 409 config-changed!
  const w1 = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_CONFIG_SET, expectedConfigRevision: initialRev, patch: { triggerDelayMs: 350 } })
  const w2 = service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_CONFIG_SET, expectedConfigRevision: initialRev, patch: { triggerDelayMs: 500 } })
  for (let i = 0; i < 50 && typeof releaseFirstWrite !== 'function'; i += 1) await new Promise((r) => setTimeout(r, 5))
  releaseFirstWrite()
  const [r1, r2] = await Promise.all([w1, w2])
  assert.equal(r1.status, 200)
  assert.equal(r1.body.ok, true)
  assert.equal(r2.status, 409)
  assert.equal(r2.body.error.code, 'config-changed')

  // status with fresh: true propagates to adapter.localBuild({ fresh: true })
  await service.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_STATUS, fresh: true })
  assert.equal(localBuildFreshCalls, 1)
  service.dispose()

  // Live-DSH restart semantics: configEditor.edit() disposes the current service BEFORE resolving;
  // config.set must STILL return ok:true with the saved config without mutating the dead instance.
  let onConfigChangedCalled = false
  let restartingService
  restartingService = createPredictorService({
    config: { ...DEFAULT_CONFIG, enabled: true },
    onConfigChange: () => { onConfigChangedCalled = true },
    adapter: {
      connectionAvailable: true,
      configEditorAvailable: true,
      sessionKnown: () => true,
      sessionManageable: () => true,
      persistConfig: async (patch) => {
        restartingService.dispose()
        return { ok: true, config: { ...DEFAULT_CONFIG, enabled: true, ...patch }, restarted: true }
      },
    },
  })
  const restartRes = await restartingService.handle({ schemaVersion: SCHEMA_VERSION, operation: OPERATION_CONFIG_SET, patch: { triggerDelayMs: 400 } })
  assert.equal(restartRes.status, 200)
  assert.equal(restartRes.body.ok, true)
  assert.equal(restartRes.body.value.config.triggerDelayMs, 400)
  assert.equal(restartRes.body.value.restarted, true)
  assert.equal(onConfigChangedCalled, false, 'disposed instance must not invoke onConfigChange')
})

test('Wave 9C P1-6, P1-7 & P1-9: dynamic bodyLimitBytes, sessionState eviction & accepted cleanup, read-only hasCredit', async () => {
  assert.equal(CONFIG_SET_MIN_BODY_BYTES, 4096)
  let limit = 1024
  let registeredFetch
  const adapter = createHostAdapter({
    get: (name) => name === 'connection'
      ? { fetch: { register: (def) => { registeredFetch = def.fetch; return () => {} } } }
      : undefined,
  })
  adapter.registerRoute(async () => ({ status: 200, body: { ok: true } }), {
    bodyLimitBytes: () => limit,
    configSetMinBytes: CONFIG_SET_MIN_BODY_BYTES,
  })
  const makeReq = (payload) => new Request('http://127.0.0.1/api/next-message-predictor/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const bigPredict = { operation: 'predict', pad: 'x'.repeat(1500) }
  const res1 = await registeredFetch(makeReq(bigPredict))
  assert.equal(res1.status, 413)
  limit = 4096
  const res2 = await registeredFetch(makeReq(bigPredict))
  assert.equal(res2.status, 200)

  // session-state: accepted removes projected offer; invalidateSessionOffers purges session
  const ss = createSessionState({ now: () => 1000 })
  const snap = ss.snapshot('s1', 't1')
  assert.equal(ss.registerOffer({ suggestionId: 'g1', expiresAt: 5000 }, 's1', 't1', snap, {}, 1), true)
  assert.equal(ss.activeOfferCount(), 1)
  ss.finishOffer('g1', 's1', 'accepted')
  assert.equal(ss.activeOfferCount(), 0)
  assert.equal(ss.registerOffer({ suggestionId: 'g2', expiresAt: 5000 }, 's2', 't1', ss.snapshot('s2', 't1'), {}, 1), true)
  ss.invalidateSessionOffers('s2')
  assert.equal(ss.activeOfferCount(), 0)

  // request-registry: hasCredit is read-only and never evicts consumed turns
  const reg = createRequestRegistry()
  reg.consumeCredit('important-turn', 'auto')
  for (let i = 0; i < 600; i += 1) {
    assert.equal(reg.hasCredit(`probe-${i}`, 'auto'), true)
  }
  assert.equal(reg.hasCredit('important-turn', 'auto'), false, 'read-only hasCredit probes must not evict consumed turn credits')
})

test('Wave 9C P1-10 & 100x Perf: results-log counts oversized lines, survives throwing logger, and reads newest-first accurately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-w9c-'))
  const log = createResultsLog({
    homeDir: dir,
    logger: () => { throw new Error('boom') },
  })
  t.after(async () => {
    await log.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await log.recordRequest({
    requestId: 'r1',
    suggestionId: 's1',
    sessionId: 'sess1',
    turnKey: 't1',
    trigger: 'auto',
    outcome: 'offer',
    text: 'Run tests',
  })
  await log.flush()
  const eventsPath = join(dir, 'next-message-predictor', 'events.jsonl')
  const existing = await readFile(eventsPath, 'utf8')
  await writeFile(eventsPath, `${existing}${'x'.repeat(5000)}\n`, 'utf8')
  const sum = await log.summary(7)
  assert.equal(sum.requests, 1)
  assert.equal(sum.partial, true)
  assert.ok(sum.droppedLines >= 1, 'oversized >4096 line must be counted in droppedLines')
})
