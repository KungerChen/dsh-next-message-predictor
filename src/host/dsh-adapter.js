// Host capability adapter for dsh-next-message-predictor.
//
// Every DSH-specific host coupling lives here so the predictor service stays
// business logic. Each method is defensive: a missing capability returns a
// reason string instead of throwing, and the service degrades explicitly.
//
// Verified P0 facts (DSH Desktop/Web 0.2.2-rc.1):
// - `ctx.connection.fetch.register({ path, methods, requestBody, fetch })`
//   is the plugin HTTP surface; the host enforces the /api auth, Host/Origin
//   and owner chain before a plugin handler runs.
// - `ctx.sessions.get(id)` / `ctx.sessions.list()` exist on the host session
//   store (`dsh-session`), and `ctx.agents.get(id)` on the agent registry.
// - `ctx.fiber.entry` + `ctx.get('configEditor').edit(entry, change)` is the
//   documented way for a plugin to persist its own row config.
// - The `settings/document-updated` host event fires after a profile entry's
//   form values change.

import { dirname, isAbsolute } from 'node:path'
import { ENTRY_ID, ROUTE } from '../shared/config.js'
import { PLUGIN_BUILD_ID } from '../shared/build-id.js'
import { applyBuildUpdate, inspectLocalBuild, inspectLocalBuildAsync } from './build-integrity.js'

const ROUTE_REGISTERED = Symbol('nmp.route')
const BUILD_CACHE_TTL_MS = 15000
const UTF8_DECODER = new TextDecoder()

/**
 * Resolve a host service without assuming it is composed.
 * @param {object} ctx - Cordis plugin context.
 * @param {string} name - service key.
 */
function tryGetService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/** Create the host adapter bound to one plugin fiber. */
export function createHostAdapter(ctx) {
  /** @type {(() => void) | undefined} */
  let disposeRoute

  const connection = tryGetService(ctx, 'connection')
  // Resolve sessions & configEditor lazily: DSH 0.3.0 may start or restart them after apply().
  const getConfigEditor = () => tryGetService(ctx, 'configEditor')
  const getSessions = () => tryGetService(ctx, 'sessions')

  let cachedBuild = null
  let cachedBuildAt = 0
  let inflightBuildInspect = null
  let buildInspectGen = 0
  const monotonicNow = () => (typeof performance === 'object' && typeof performance.now === 'function' ? performance.now() : Date.now())
  const invalidateBuildCache = () => {
    buildInspectGen += 1
    cachedBuild = null
    cachedBuildAt = 0
    inflightBuildInspect = null
  }
  const storeBuildCache = (result, gen) => {
    if (gen !== buildInspectGen) return result
    if (result?.state !== 'unknown') {
      cachedBuild = result
      cachedBuildAt = monotonicNow()
    } else {
      cachedBuild = null
      cachedBuildAt = 0
    }
    return result
  }
  const resolveProfileDir = () => {
    const dir = tryGetService(ctx, 'profileContext')?.dir
    if (typeof dir === 'string' && isAbsolute(dir)) return dir
    const doc = getConfigEditor()?.documentPath
    return typeof doc === 'string' && isAbsolute(doc) ? dirname(doc) : undefined
  }
  const inspectLocalBuildFresh = () => {
    const gen = ++buildInspectGen
    inflightBuildInspect = null
    const hmr = tryGetService(ctx, 'hmr')
    const available = typeof hmr?.runExclusive === 'function' && typeof hmr?.reconcileProfile === 'function'
    return storeBuildCache(inspectLocalBuild(resolveProfileDir(), available, undefined, PLUGIN_BUILD_ID), gen)
  }
  const localBuild = (options) => {
    if (options?.fresh !== true && cachedBuild !== null && monotonicNow() - cachedBuildAt < BUILD_CACHE_TTL_MS) return cachedBuild
    return inspectLocalBuildFresh()
  }
  const localBuildAsync = async (options) => {
    const isFresh = options?.fresh === true
    if (!isFresh && cachedBuild !== null && monotonicNow() - cachedBuildAt < BUILD_CACHE_TTL_MS) return cachedBuild
    if (!isFresh && inflightBuildInspect !== null) return inflightBuildInspect
    const gen = isFresh ? ++buildInspectGen : buildInspectGen
    const hmr = tryGetService(ctx, 'hmr')
    const available = typeof hmr?.runExclusive === 'function' && typeof hmr?.reconcileProfile === 'function'
    const promise = inspectLocalBuildAsync(resolveProfileDir(), available, undefined, PLUGIN_BUILD_ID)
      .then((res) => storeBuildCache(res, gen))
      .finally(() => {
        if (inflightBuildInspect === promise) inflightBuildInspect = null
      })
    inflightBuildInspect = promise
    return promise
  }
  async function applyLocalUpdate(targetBuildId, signal, isActive) {
    invalidateBuildCache()
    return applyBuildUpdate({
      hmr: tryGetService(ctx, 'hmr'),
      inspect: () => localBuildAsync({ fresh: true }),
      entryId: ENTRY_ID,
      targetBuildId,
      signal,
      isActive,
    })
  }

  /**
   * Whether the host can prove the session exists and is live.
   *
   * `ctx.sessions.get(id)` is the authoritative live session store. A cold
   * session that no agent holds open is not resolvable through it; the P2
   * authoritative read (`ctx.sessionQuery.readSurface`) will cover that case.
   * @returns {true | false | undefined} undefined = no session store composed.
   */
  function sessionKnown(sessionId) {
    try {
      const sessions = getSessions()
      if (sessions !== undefined && typeof sessions.get === 'function') {
        return sessions.get(sessionId) != null
      }
    } catch {
      return undefined
    }
    return undefined
  }

  /** A live subagent is outside the predictor's editable conversation scope. */
  function sessionManageable(sessionId) {
    try {
      const session = getSessions()?.get(sessionId)
      return session != null && session.header?.origin !== 'subagent'
    } catch {
      return false
    }
  }

  /** Read the resolved row config plus the live entry id, best effort. */
  function currentEntryConfig() {
    try {
      const fiber = ctx.fiber
      const entry = fiber !== undefined ? fiber.entry : undefined
      if (entry === undefined) return undefined
      const options = entry.options ?? {}
      return { id: options.id, config: options.config }
    } catch {
      return undefined
    }
  }

  /**
   * Persist a partial config patch through the profile config editor.
   *
   * The editor validates the complete candidate, serializes the write with
   * other profile changes, and (for ordinary fields) restarts this plugin so
   * `apply` rebuilds state from the new config.
   * @returns {Promise<{ok: true, config: object, restarted: boolean} | {ok: false, error: string}>}
   */
  async function persistConfig(patch) {
    const entry = (() => {
      try {
        return ctx.fiber !== undefined ? ctx.fiber.entry : undefined
      } catch {
        return undefined
      }
    })()
    if (entry === undefined) return { ok: false, error: 'plugin entry is unavailable' }
    const configEditor = getConfigEditor()
    if (configEditor === undefined || typeof configEditor.edit !== 'function') {
      return { ok: false, error: 'config editor is unavailable in this composition' }
    }
    let next
    try {
      await configEditor.edit(entry, (current) => {
        next = { ...current, ...patch }
        return next
      })
    } catch (error) {
      const code = error !== null && typeof error === 'object' && typeof error.code === 'string' && /^[A-Z0-9_-]{2,32}$/i.test(error.code)
        ? error.code
        : 'config-write-failed'
      return { ok: false, error: code }
    }
    invalidateBuildCache()
    return { ok: true, config: next ?? {}, restarted: true }
  }

  /**
   * Register the single POST route and return its disposer.
   *
   * `requestBody: 'streaming'` is deliberate: the buffered mode lets the
   * framework read up to its global cap (hundreds of MiB) before the plugin
   * sees the request, so the 8 KiB protocol cap would only limit later
   * processing. Streaming mode lets this handler bound its own read.
   *
   * @param {(body: unknown, request: Request) => Promise<{status: number, body: unknown}>} handle
   * @param {{bodyLimitBytes?: number, configSetMinBytes?: number}} [options] - `configSetMinBytes`:
   *   a `config.set` request may be this large even when `bodyLimitBytes` is lower (the
   *   config schema bounds a patch on its own; a whole pinned-phrase list must stay savable).
   *   Every other operation is held to `bodyLimitBytes`.
   */
  function registerRoute(handle, options) {
    if (connection === undefined || connection.fetch === undefined || typeof connection.fetch.register !== 'function') {
      return { ok: false, error: 'connection.fetch is unavailable' }
    }
    const rawBodyLimit = options === undefined ? undefined : options.bodyLimitBytes
    const resolveBodyLimit = () => normalizeLimit(typeof rawBodyLimit === 'function' ? rawBodyLimit() : rawBodyLimit)
    const configSetMin = Number.isFinite(options?.configSetMinBytes) ? Math.min(1024 * 1024, Math.max(0, Math.round(options.configSetMinBytes))) : 0
    const tooLarge = (limit) => jsonResponse(413, {
      ok: false,
      error: { code: 'request-too-large', message: `request body exceeds ${limit} bytes` },
    })
    disposeRoute = connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        const bodyLimit = resolveBodyLimit()
        const readLimit = Math.max(bodyLimit, configSetMin)
        const declaredLength = contentLengthOf(request)
        if (declaredLength !== undefined && declaredLength > readLimit) return tooLarge(readLimit)
        let text
        let size = 0
        try {
          const read = await readBoundedText(request, readLimit)
          text = read.text
          size = read.size
        } catch (error) {
          if (error !== null && typeof error === 'object' && error.code === 'too-large') return tooLarge(readLimit)
          return jsonResponse(400, { ok: false, error: { code: 'bad-body', message: 'request body could not be read' } })
        }
        let body
        try {
          body = JSON.parse(text)
        } catch {
          return jsonResponse(400, { ok: false, error: { code: 'bad-json', message: 'request body must be JSON' } })
        }
        // Only a config write gets the larger allowance.
        if (size > bodyLimit && !(body !== null && typeof body === 'object' && body.operation === 'config.set')) return tooLarge(bodyLimit)
        try {
          const response = await handle(body, request)
          return jsonResponse(response.status, response.body)
        } catch {
          // The service has its own guard; this one covers anything outside it,
          // so the browser always receives JSON it can read.
          return jsonResponse(500, { ok: false, error: { code: 'internal-error', message: 'the plugin failed to handle this request' } })
        }
      },
    })
    return { ok: true, dispose: disposeRoute, route: ROUTE, bodyLimitBytes: resolveBodyLimit() }
  }

  return {
    ENTRY_ID,
    ROUTE,
    connectionAvailable: connection !== undefined && connection.fetch !== undefined,
    get configEditorAvailable() {
      const editor = getConfigEditor()
      return editor !== undefined && typeof editor.edit === 'function'
    },
    sessionKnown,
    sessionManageable,
    sendClaimAvailable: () => typeof tryGetService(ctx, 'sessionController')?.state === 'function',
    readSessionState: (sessionId, signal) => tryGetService(ctx, 'sessionController')?.state?.({ sessionId }, signal),
    localBuild,
    localBuildAsync,
    applyLocalUpdate,
    connection,
    currentEntryConfig,
    persistConfig,
    registerRoute,
    /** Capability report for status/diagnostics; never a permission proof. */
    capabilities() {
      // Resolve optional services on demand: DSH 0.3.0 may start services after apply().
      const agents = tryGetService(ctx, 'agents')
      const editor = getConfigEditor()
      const sessions = getSessions()
      return {
        connectionFetch: connection !== undefined && connection.fetch !== undefined,
        configEditor: editor !== undefined && typeof editor.edit === 'function',
        sessionStore: sessions !== undefined && typeof sessions.get === 'function',
        agentRegistry: agents !== undefined && typeof agents.get === 'function',
      }
    },
    /** Buffer limit is enforced by the HTTP framework; report the observed header for diagnostics. */
    contentLength(request) {
      try {
        const raw = request.headers.get('content-length')
        const value = raw === null ? undefined : Number(raw)
        return Number.isFinite(value) ? value : undefined
      } catch {
        return undefined
      }
    },
  }
}

/** Build a JSON Response (Node 24 / browser-compatible global). */
export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** Clamp the protocol body limit into a safe plugin-side range. */
function normalizeLimit(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 8192
  return Math.min(1024 * 1024, Math.max(1024, Math.round(n)))
}

/** Read `content-length` without trusting it as the only bound. */
function contentLengthOf(request) {
  try {
    const raw = request.headers.get('content-length')
    const value = raw === null ? undefined : Number(raw)
    return Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Read the request stream up to `limit` bytes; reject the rest. Returns the text and its size in bytes. */
async function readBoundedText(request, limit) {
  if (request.body === null || request.body === undefined) return { text: '', size: 0 }
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done === true) break
      size += value.byteLength
      if (size > limit) {
        const error = new Error('request body too large')
        error.code = 'too-large'
        await reader.cancel().catch(() => {})
        throw error
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already cancelled */
    }
  }
  if (chunks.length === 0) return { text: '', size: 0 }
  if (chunks.length === 1) return { text: UTF8_DECODER.decode(chunks[0]), size }
  const combined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: UTF8_DECODER.decode(combined), size }
}
