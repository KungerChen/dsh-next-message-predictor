// Wave 5D regression tests: Settings UI route-test race/rejection, sessionStorage Undo revision safety,
// 4th mainPrefixChecklist chip, budget progressbar clamping, protocol/config control-char & AltGraph
// guards, and CRLF-normalized sha256File build integrity.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULT_CONFIG, checkConfigField, parseShortcut } from '../src/shared/config.js'
import { OPERATION_PREDICT, TRIGGER_AUTO, validatePredictRequest, validateTurnAnchor } from '../src/shared/protocol.js'
import { sha256File } from '../src/host/build-integrity.js'
import { PLUGIN_VERSION } from '../src/shared/version.js'
import { createStore } from '../src/client/controller.js'
import { createSettingsComponent } from '../src/client/settings.js'
import { NMP_LOCALE_ZH } from '../src/client/locales/zh.js'

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

function createMiniReact() {
  const slots = new Map()
  const cleanups = []
  let current = null
  let cursor = 0
  const pendingEffects = []
  const listFor = () => {
    let list = slots.get(current)
    if (!list) {
      list = []
      slots.set(current, list)
    }
    return list
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const list = listFor()
      const idx = cursor++
      if (!(idx in list)) list[idx] = typeof initial === 'function' ? initial() : initial
      return [list[idx], (val) => { list[idx] = typeof val === 'function' ? val(list[idx]) : val }]
    },
    useEffect(effect, deps) {
      const list = listFor()
      const idx = cursor++
      const prev = list[idx]
      if (prev === undefined || deps === undefined || deps.length !== prev.length || deps.some((d, i) => d !== prev[i])) {
        list[idx] = deps ?? []
        pendingEffects.push(effect)
      }
    },
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useRef(val) {
      const list = listFor()
      const idx = cursor++
      if (!(idx in list)) list[idx] = { current: val }
      return list[idx]
    },
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
  const expand = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node === 'string' || typeof node === 'number') return [String(node)]
    if (Array.isArray(node)) return node.flatMap(expand)
    if (typeof node.type === 'function') {
      const saved = [current, cursor]
      current = node.type
      cursor = 0
      const out = node.type({ ...node.props, children: node.children })
      ;[current, cursor] = saved
      return expand(out)
    }
    return [{ type: node.type, props: node.props, children: node.children.flatMap(expand) }]
  }
  const render = (el) => {
    pendingEffects.length = 0
    const tree = expand(el)
    while (pendingEffects.length > 0) {
      const fn = pendingEffects.shift()
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
    return tree
  }
  const unmount = () => {
    while (cleanups.length > 0) {
      try { cleanups.pop()() } catch {}
    }
  }
  return { react, render, unmount }
}

function findAll(nodes, pred, out = []) {
  for (const node of nodes) {
    if (node && typeof node === 'object') {
      if (pred(node)) out.push(node)
      if (Array.isArray(node.children)) findAll(node.children, pred, out)
    }
  }
  return out
}

function findByAttr(nodes, attr, val) {
  return findAll(nodes, (n) => n.props?.[attr] === val)[0] ?? null
}

function textOf(node) {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

test('Wave 5D: protocol & config reject control chars, non-boolean cacheOnly, and AltGraph shortcut', () => {
  const baseAnchor = { sessionId: 's1', branchEpoch: 'b0', turnId: 't1', completedEventSeq: 1, contextRevision: 'r1' }
  assert.equal(validateTurnAnchor(baseAnchor), '')
  assert.notEqual(validateTurnAnchor({ ...baseAnchor, branchEpoch: 'b0\u0000x' }), '')
  assert.notEqual(validateTurnAnchor({ ...baseAnchor, contextRevision: 'r1\nInjected' }), '')

  const validPeek = validatePredictRequest({
    schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'req1', viewId: 'v1',
    anchor: baseAnchor, trigger: TRIGGER_AUTO, cacheOnly: true,
  })
  assert.equal(validPeek.ok, true)
  assert.equal(validPeek.request.cacheOnly, true)

  const invalidPeek = validatePredictRequest({
    schemaVersion: 1, operation: OPERATION_PREDICT, requestId: 'req1', viewId: 'v1',
    anchor: baseAnchor, trigger: TRIGGER_AUTO, cacheOnly: 'yes',
  })
  assert.equal(invalidPeek.ok, false)

  assert.equal(parseShortcut('Ctrl+AltGraph'), null, 'AltGraph must not be accepted as a shortcut key')
  assert.equal(checkConfigField('provider', 'deepseek\nfoo').ok, false)
  assert.equal(checkConfigField('model', 'model\u0000x').ok, false)
  assert.equal(checkConfigField('reasoningEffort', 'low\u001b').ok, false)
  assert.equal(checkConfigField('provider', 'deepseek-official').ok, true)
})

test('Wave 5D: sha256File normalizes CRLF and LF identically', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nmp-sha256-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const f1 = join(dir, 'lf.js')
  const f2 = join(dir, 'crlf.js')
  await writeFile(f1, 'const a = 1\nconst b = 2\n', 'utf8')
  await writeFile(f2, 'const a = 1\r\nconst b = 2\r\n', 'utf8')
  assert.equal(sha256File(f1), sha256File(f2))
})

test('Wave 5D: Settings route test cancels on edit, handles rejection, renders fixed-test, 4th mainPrefix chip, safe budget bars, and sessionStorage Undo safety', async (t) => {
  // Stub sessionStorage
  const storeMap = new Map()
  const origStorage = globalThis.sessionStorage
  globalThis.sessionStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)) },
    removeItem: (k) => { storeMap.delete(k) },
  }
  t.after(() => { globalThis.sessionStorage = origStorage })

  const tFn = (key) => NMP_LOCALE_ZH[key] ?? key
  tFn.language = () => 'zh'

  let resolveTest = null
  let rejectNextTest = false
  let saveResult = { ok: false, error: 'config-write-failed' }
  const savedPatches = []

  const configStore = createStore({
    ready: true,
    revision: 100,
    config: {
      ...DEFAULT_CONFIG,
      enabled: true,
      modelMode: 'fixed',
      provider: 'p1',
      model: 'm1',
      reuseMainPrefix: true,
      redactSecrets: false,
      fakeSuggestion: 'custom-fake',
    },
    hostVersion: PLUGIN_VERSION,
    hostError: '',
    configErrors: [],
    capabilities: { routeTest: true },
    mainPrefixStatus: { enabled: true, redactOff: true, hostSupported: true, sessionLogExcluded: true },
    budget: {
      day: '2026-01-01',
      requests: Number.NaN,
      dailyRequestLimit: 0,
      inputTokens: -50,
      outputTokens: 0,
      reasoningTokens: 0,
      estimatedTokens: 0,
      reservedTokens: 0,
      dailyTokenBudget: 1000,
    },
    diagnostics: {},
  })

  const runtime = {
    configStore,
    assistStore: createStore({ status: 'idle', reason: '' }),
    displayStore: createStore({ reason: '', shown: false }),
    updateStore: createStore({ phase: '', failure: '' }),
    shellStore: createStore({ sidebarAvailable: false }),
    loadResults: async () => ({ available: true, summary: { requests: 0 } }),
    loadStatus: async () => {},
    saveConfig: async (patch) => {
      savedPatches.push(patch)
      return saveResult
    },
    testRoute: () => new Promise((resolve, reject) => {
      if (rejectNextTest) {
        rejectNextTest = false
        reject(new Error('network exploded'))
        return
      }
      resolveTest = resolve
    }),
  }

  const mini = createMiniReact()
  const Settings = createSettingsComponent(mini.react, runtime, tFn)
  let tree = mini.render(mini.react.createElement(Settings, null))

  // 1. 4th mainPrefixChecklist chip must render and reflect modelMode='fixed' (✗)
  const checklist = findByAttr(tree, 'data-nmp-setting', 'mainPrefixChecklist')
  assert.ok(checklist, 'mainPrefixChecklist rendered')
  assert.equal(checklist.children.length, 4, 'checklist has 4 chips including route')
  assert.ok(textOf(checklist).includes(`✗ ${NMP_LOCALE_ZH['settings.mainPrefixCheckRoute']}`))

  // 2. Budget progressbars clamp NaN/negative/0-limit safely to 0 and have aria-label + aria-valuetext
  const bars = findAll(tree, (n) => n.props?.role === 'progressbar')
  assert.equal(bars.length, 2)
  for (const bar of bars) {
    assert.equal(bar.props['aria-valuenow'], 0)
    assert.ok(typeof bar.props['aria-label'] === 'string' && bar.props['aria-label'].length > 0)
    assert.ok(typeof bar.props['aria-valuetext'] === 'string' && bar.props['aria-valuetext'].length > 0)
  }

  // 3. Route test race: start test, edit provider -> cancels in-flight test; late resolve ignored
  findByAttr(tree, 'data-nmp-setting', 'testRoute').props.onClick()
  await tick(0)
  tree = mini.render(mini.react.createElement(Settings, null))
  assert.equal(textOf(findByAttr(tree, 'data-nmp-setting', 'testRoute')), NMP_LOCALE_ZH['settings.routeTesting'])
  const staleResolve = resolveTest
  assert.equal(typeof staleResolve, 'function')
  findByAttr(tree, 'data-nmp-setting', 'provider').props.onChange({ target: { value: 'p2' } })
  tree = mini.render(mini.react.createElement(Settings, null))
  assert.equal(textOf(findByAttr(tree, 'data-nmp-setting', 'testRoute')), NMP_LOCALE_ZH['settings.routeTest'], 'editing provider cancels testing state')
  staleResolve({ ok: true, value: { valid: true, provider: 'p1', model: 'm1' } })
  await tick()
  tree = mini.render(mini.react.createElement(Settings, null))
  assert.equal(findByAttr(tree, 'data-nmp-setting', 'routeTestResult'), null, 'stale route test result must be ignored')

  // 4. Route test rejection does not leave button stuck
  rejectNextTest = true
  findByAttr(tree, 'data-nmp-setting', 'testRoute').props.onClick()
  await tick()
  tree = mini.render(mini.react.createElement(Settings, null))
  assert.equal(textOf(findByAttr(tree, 'data-nmp-setting', 'testRoute')), NMP_LOCALE_ZH['settings.routeTest'])
  assert.ok(findByAttr(tree, 'data-nmp-setting', 'routeTestResult'), 'rejected route test renders error banner')

  // 5. fixed-test routeTestResult renders localized routeFixedTest text
  findByAttr(tree, 'data-nmp-setting', 'testRoute').props.onClick()
  await tick(0)
  resolveTest({ ok: true, value: { valid: true, source: 'fixed-test', provider: 'fixed-test', model: 'fixed-test' } })
  await tick()
  tree = mini.render(mini.react.createElement(Settings, null))
  assert.equal(textOf(findByAttr(tree, 'data-nmp-setting', 'routeTestResult')), NMP_LOCALE_ZH['settings.routeFixedTest'])

  // 6. Failed save must NOT persist ok:false error to sessionStorage
  saveResult = { ok: false, error: 'config-write-failed' }
  findByAttr(tree, 'data-nmp-setting', 'restoreAdvanced').props.onClick()
  await tick()
  assert.equal(storeMap.get('dsh-next-message-predictor.settings.savedMessage'), undefined, 'error banner must not be persisted in sessionStorage')
  assert.equal(savedPatches.at(-1).fakeSuggestion, '', 'restoreAdvanced resets fakeSuggestion')

  // 7. Successful save with Undo persists to sessionStorage BEFORE unmount, and stale revision hides Undo
  saveResult = { ok: true, value: { configRevision: 200 } }
  let resolveSave = null
  runtime.saveConfig = (patch) => new Promise((resolve) => {
    savedPatches.push(patch)
    resolveSave = resolve
  })
  findByAttr(tree, 'data-nmp-setting', 'restoreAdvanced').props.onClick()
  // Simulate plugin reload unmounting the Settings component before saveConfig resolves
  mini.unmount()
  resolveSave(saveResult)
  await tick()
  const rawSaved = storeMap.get('dsh-next-message-predictor.settings.savedMessage')
  assert.ok(rawSaved, 'successful Undo banner persisted across unmount')
  const parsedSaved = JSON.parse(rawSaved)
  assert.equal(parsedSaved.ok, true)
  assert.equal(parsedSaved.revision, 200)
  assert.equal(parsedSaved.undo.fakeSuggestion, 'custom-fake')

  // Remount with mismatched revision (999 != 200) -> Undo button must be hidden
  configStore.set({ ...configStore.getSnapshot(), revision: 999 })
  const mini2 = createMiniReact()
  const Settings2 = createSettingsComponent(mini2.react, runtime, tFn)
  const tree2 = mini2.render(mini2.react.createElement(Settings2, null))
  assert.ok(findByAttr(tree2, 'data-nmp-setting', 'message'), 'message banner still shown')
  assert.equal(findByAttr(tree2, 'data-nmp-setting', 'undo'), null, 'stale revision must hide Undo button')
  mini2.unmount()
})
