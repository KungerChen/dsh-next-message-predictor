// 辅助模型调用（Host）。
//
// 约束（P0 契约 §5 已核实）：
// - `ctx.llm.stream(GenerateOptions)` 直连调用不会自动重试：一次调用 ≈ 一次
//   provider dispatch（方案“自动模型重试 0”）；
// - 不传 `sessionId`/`tools`/`toolHistory`：这不是会话请求，不能触发 checkpoint、
//   标题或工具相关中间件；
// - `reasoningEffort` 只能传模型 `resolveModelInfo().reasoning.efforts` 里的 id；
//   默认取列表首项（参考实现做法）并记录实际值，用户可显式配置；
// - `finish.kind !== 'stop'`（max-tokens/aborted/error）一律弃权，不解析半截输出；
// - usage 可能缺失；取消不视为零成本，由预算层保守处理。
//
// 本模块只依赖注入的 getter，便于单测替换。

import { randomUUID } from 'node:crypto'
import { estimateTokens } from '../shared/prompt.js'
import { mergeCumulativeUsage, normalizeAdapterUsage } from './usage-accounting.js'

/** 低成本档位偏好（B09f）：优先 off/none/minimal，再退回模型 advertised 首项。 */
const PREFERRED_EFFORTS = ['off', 'none', 'minimal', 'no-thinking', 'disabled', 'low']

/** 判断 prepare 错误是否属于“路由不可用”（O04 才回退会话模型）。 */
function isRouteUnavailableError(message) {
  if (/unsupported-reasoning-effort/i.test(message)) return false
  return /(provider|model|route|not.?configured|not.?found|unknown|no such|invalid)/i.test(message)
}

/**
 * 选择要传的 reasoning effort：显式配置优先且必须被模型支持；否则优先低成本档位。
 *
 * @param {{strict?: boolean}} [options] - strict（默认）：显式配置的档位不被支持时
 *   报错，不静默切换。strict:false 用于“不是用户为它填写档位的那个模型”
 *   （跟随会话模型、固定路由不可用时回退的会话模型）：设置页在这些情况下不显示
 *   档位输入框，默认值 `off` 又不是每个模型都有，报错只会让预测一直不可用，
 *   所以退回自动选择（低成本档位优先）。
 */
export function pickReasoningEffort(modelInfo, configured, options) {
  const efforts = modelInfo !== null && modelInfo !== undefined && modelInfo.reasoning !== undefined && Array.isArray(modelInfo.reasoning.efforts)
    ? modelInfo.reasoning.efforts
    : []
  const ids = efforts
    .map((effort) => (effort !== null && typeof effort === 'object' && typeof effort.id === 'string' ? effort.id : undefined))
    .filter((id) => typeof id === 'string')
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit !== '') {
    if (ids.includes(explicit)) return { ok: true, effort: explicit, reason: 'explicit' }
    // 显式配置了不受支持的档位：不静默切换，返回可解释的错误。
    if (options?.strict !== false) return { ok: false, reason: `unsupported-reasoning-effort:${explicit}`, supported: ids }
  }
  if (ids.length > 0) {
    const preferred = PREFERRED_EFFORTS.find((id) => ids.includes(id))
    return { ok: true, effort: preferred ?? ids[0], reason: preferred === undefined ? 'lowest-advertised' : 'preferred-low-cost' }
  }
  return { ok: true, effort: undefined, reason: 'model-default' }
}

/**
 * @param {object} deps
 * @param {() => object | undefined} deps.getLlm
 * @param {() => {provider?: string, model?: string, reasoningEffort?: string} | undefined} deps.getDefaultModel
 * @param {(event: object) => void} [deps.onEvent] - 诊断回调（不含正文）。
 */
export function createModelProvider(deps) {
  const getLlm = deps.getLlm
  const onEvent = typeof deps.onEvent === 'function' ? deps.onEvent : () => {}

  /** 解析路由：跟随当前会话或固定 provider/model。 */
  function resolveRoute(config, selection) {
    if (config.modelMode === 'fixed') {
      const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
      const model = typeof config.model === 'string' ? config.model.trim() : ''
      if (provider === '' || model === '') return { ok: false, reason: 'no-route:fixed-route-incomplete' }
      return { ok: true, provider, model, source: 'fixed' }
    }
    if (typeof selection?.provider !== 'string' || !selection.provider || typeof selection.model !== 'string' || !selection.model) {
      return { ok: false, reason: 'no-route:no-session-selection' }
    }
    return {
      ok: true,
      provider: selection.provider,
      model: selection.model,
      source: 'session',
    }
  }

  function previewRoute(config) {
    const route = resolveRoute(config, config.modelMode === 'session' ? deps.getDefaultModel?.() : undefined)
    return route.ok && route.source === 'session' ? { ...route, source: 'default' } : route
  }

  /**
   * Prepare a model call without starting any stream or provider IO (N05, N08).
   * Resolves the final route, `prepared.config` (`maxTokens`, `reasoningEffort`),
   * and `modelInfo` BEFORE budget reservation so final token/window checks use the
   * exact effective route.
   */
  async function prepareOnly(call) {
    const llm = getLlm()
    if (llm === undefined || llm === null) return { ok: false, reason: 'llm-service-unavailable' }
    let route = call.route
    if (!route?.ok) return { ok: false, reason: route?.reason || 'no-route' }
    const maxTokens = Math.max(1, Number(call.config?.maxOutputTokens) || 256)
    const signal = call.signal
    if (signal?.aborted) return { ok: false, reason: 'cancelled' }
    const allowFallback = call.allowFallback !== false
    const fallbackOnly = call.fallbackOnly === true
    let prepared
    let resolvedModelInfo
    const runFallbackPrepare = async (primaryErrorMessage) => {
      // Prefer the active session's model before falling back to the global default model.
      const sessionSel = call.sessionSelection
      const fallback = (
        sessionSel !== undefined && sessionSel !== null &&
        typeof sessionSel.provider === 'string' && sessionSel.provider !== '' &&
        typeof sessionSel.model === 'string' && sessionSel.model !== '' &&
        (sessionSel.provider !== route.provider || sessionSel.model !== route.model)
      ) ? sessionSel : deps.getDefaultModel?.()
      if (
        fallback !== undefined && fallback !== null &&
        typeof fallback.provider === 'string' && fallback.provider !== '' &&
        typeof fallback.model === 'string' && fallback.model !== '' &&
        (fallback.provider !== route.provider || fallback.model !== route.model)
      ) {
        onEvent({ kind: 'route-fallback', from: `${route.provider}/${route.model}`, to: `${fallback.provider}/${fallback.model}` })
        resolvedModelInfo = undefined
        try {
          prepared = await llm.prepareCall({ provider: fallback.provider, model: fallback.model, maxTokens }, signal, (controls, model) => {
            resolvedModelInfo = model
            const picked = pickReasoningEffort(model, call.config?.reasoningEffort, { strict: false })
            if (picked.ok === false) throw new Error(picked.reason)
            if (picked.effort === undefined) return controls
            return { ...controls, reasoningEffort: picked.effort }
          })
          route = { ok: true, provider: fallback.provider, model: fallback.model, source: 'fallback-session' }
          return null
        } catch (fallbackError) {
          if (signal?.aborted) return { ok: false, reason: 'cancelled' }
          const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
          return { ok: false, reason: `fallback-failed:${fallbackMessage.slice(0, 120)}` }
        }
      }
      return { ok: false, reason: `prepare-failed:${primaryErrorMessage.slice(0, 120)}` }
    }
    if (fallbackOnly && route.source === 'fixed') {
      const rawReason = typeof call.primaryErrorReason === 'string' && call.primaryErrorReason !== ''
        ? call.primaryErrorReason.replace(/^prepare-failed:/u, '')
        : 'primary-unavailable'
      const fbErr = await runFallbackPrepare(rawReason)
      if (fbErr !== null) return fbErr
    } else {
      try {
        prepared = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens }, signal, (controls, model) => {
          resolvedModelInfo = model
          const picked = pickReasoningEffort(model, call.config?.reasoningEffort, { strict: route.source === 'fixed' })
          if (picked.ok === false) throw new Error(picked.reason)
          if (picked.effort === undefined) return controls
          return { ...controls, reasoningEffort: picked.effort }
        })
      } catch (error) {
        if (signal?.aborted) return { ok: false, reason: 'cancelled' }
        const message = error instanceof Error ? error.message : String(error)
        onEvent({ kind: 'llm-prepare-failed', reason: message.slice(0, 200) })
        const eligibleFallback = route.source === 'fixed' && isRouteUnavailableError(message)
        if (allowFallback && eligibleFallback) {
          const fbErr = await runFallbackPrepare(message)
          if (fbErr !== null) return fbErr
        } else {
          return { ok: false, reason: `prepare-failed:${message.slice(0, 120)}`, ...(eligibleFallback ? { fallbackEligible: true } : {}) }
        }
      }
    }
    if (signal?.aborted) return { ok: false, reason: 'cancelled' }
    if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') {
      return { ok: false, reason: 'prepare-failed:no stream' }
    }
    const preparedConfig = prepared.config !== null && typeof prepared.config === 'object' ? prepared.config : {}
    const endpoint = typeof preparedConfig.endpoint === 'string' && preparedConfig.endpoint !== ''
      ? preparedConfig.endpoint
      : typeof prepared.endpoint === 'string' && prepared.endpoint !== '' ? prepared.endpoint : undefined
    const resolvedRoute = endpoint !== undefined ? { ...route, endpoint } : route
    return {
      ok: true,
      prepared,
      route: resolvedRoute,
      plannedRoute: { provider: call.route.provider, model: call.route.model, source: call.route.source },
      config: preparedConfig,
      modelInfo: resolvedModelInfo ?? prepared.model ?? null,
    }
  }

  /**
   * 调用辅助模型。
   * @param {{input: string, config: object, route: object, signal?: AbortSignal, preparedHandle?: object, allowFallback?: boolean}} call
   * @returns {Promise<{kind:'raw', text:string, usage?:object, finishKind:string, route:object, effort?:string, elapsedMs:number}
   *   | {kind:'abstain', reason:string, detail?:string}
   *   | {kind:'unavailable', reason:string, detail?:string}>}
   */
  async function produce(call) {
    const started = Date.now()
    const signal = call.signal
    const maxTokens = Math.max(1, Number(call.config.maxOutputTokens) || 256)
    let prepared
    let route
    let plannedRoute
    if (call.preparedHandle?.ok === true && call.preparedHandle.prepared) {
      prepared = call.preparedHandle.prepared
      route = call.preparedHandle.route
      plannedRoute = call.preparedHandle.plannedRoute
    } else {
      const prep = await prepareOnly(call)
      if (!prep.ok) return { kind: 'unavailable', reason: prep.reason, dispatched: false }
      prepared = prep.prepared
      route = prep.route
      plannedRoute = prep.plannedRoute
    }
    if (signal?.aborted) return { kind: 'unavailable', reason: 'cancelled', dispatched: false }
    const preparedConfig = prepared.config !== null && typeof prepared.config === 'object' ? prepared.config : {}
    const effort = preparedConfig.reasoningEffort
    const callId = `nmp-call-${randomUUID()}`
    const actualRoute = { provider: route.provider, model: route.model, source: route.source }
    onEvent({
      kind: 'llm-dispatch',
      callId,
      provider: route.provider,
      model: route.model,
      effort: effort ?? 'default',
      maxTokens: preparedConfig.maxTokens ?? maxTokens,
      routeSource: route.source,
    })
    let text = ''
    let usage
    let finishKind = 'missing'
    let failure
    let sawToolCall = false
    let toolCallChunks = 0
    let streamInvalidReason = ''
    // Lightweight incremental JSON structure scanner for fail-fast abort on runaway/prose streams.
    // Valid JSON (and fenced JSON) streams are NEVER aborted early so providers always emit final usage!
    const MAX_STREAM_CHARS = 8192
    let scanPos = 0
    let scanStarted = false
    let scanDepth = 0
    let scanInStr = false
    let scanEsc = false
    let scanClosedAt = -1
    let trailingTotal = 0
    // Depth-1 root-key & value-type fail-fast state machine (zero allocation on hot path).
    // States: 0=after '{' expect key or '}', 1=reading root key, 2=after key expect ':',
    //         3=after ':' expect value start, 4=reading value, 5=after value expect '}' (reject ',')
    let rootState = 0
    let rootKeyBuf = ''
    let rootKeyHasEsc = false
    let rootKeyIsMulti = false
    let rootValStart = ''
    let rootArrayDepth = 0
    let rootExpectComma = false
    let rootNullPos = 0
    let rootWsRun = 0
    let fenceWsPos = -1
    const allowMulti = call.allowMulti === true
    const decodeRootKey = (raw) => {
      if (!raw.includes('\\')) return raw
      try {
        const parsed = JSON.parse(`"${raw}"`)
        return typeof parsed === 'string' ? parsed : ''
      } catch {
        return ''
      }
    }
    const checkStreamValidity = () => {
      if (text.length > MAX_STREAM_CHARS) return 'output-response-too-large'
      if (!scanStarted) {
        while (scanPos < text.length && /[\uFEFF\s]/u.test(text[scanPos])) scanPos += 1
        if (scanPos >= text.length) {
          return scanPos > 128 ? 'output-invalid-json' : ''
        }
        if (scanPos > 128) return 'output-invalid-json'
        const leading = text.slice(scanPos)
        if (leading.startsWith('```')) {
          const nl = leading.indexOf('\n')
          if (nl < 0) {
            if (leading.length > 16 || (leading.length >= 8 && !/^```(?:json)?[ \t]*\r?$/iu.test(leading))) {
              return 'output-invalid-json'
            }
            return ''
          }
          const fenceHeader = leading.slice(0, nl)
          if (!/^```(?:json)?[ \t]*\r?$/iu.test(fenceHeader)) {
            return 'output-invalid-json'
          }
          let afterPos = scanPos + nl + 1
          fenceWsPos = afterPos
          while (afterPos < text.length && /\s/u.test(text[afterPos])) afterPos += 1
          if (afterPos - fenceWsPos > 128) return 'output-invalid-json'
          if (afterPos >= text.length) return ''
          if (text[afterPos] !== '{') {
            return text.length - afterPos >= 8 ? 'output-invalid-json' : ''
          }
          scanStarted = true
          scanPos = afterPos
        } else if (leading[0] === '`') {
          // Wait up to 3 chars in case a ```json fence is arriving one char per delta.
          if (leading.length < 3 && /^`{1,2}$/u.test(leading)) return ''
          return leading.length >= 8 ? 'output-invalid-json' : ''
        } else if (leading[0] !== '{') {
          return leading.length >= 8 ? 'output-invalid-json' : ''
        } else {
          scanStarted = true
        }
      }
      if (scanClosedAt < 0) {
        for (; scanPos < text.length; scanPos += 1) {
          const ch = text[scanPos]
          if (scanInStr) {
            if (scanEsc) {
              scanEsc = false
              if (scanDepth === 1 && rootState === 1) {
                rootKeyHasEsc = true
                if (rootKeyBuf.length >= 96) return 'output-unexpected-fields'
                rootKeyBuf += `\\${ch}`
              }
            } else if (ch === '\\') {
              scanEsc = true
            } else if (ch === '"') {
              scanInStr = false
              if (scanDepth === 1 && rootState === 1) {
                const decodedKey = rootKeyHasEsc ? decodeRootKey(rootKeyBuf) : rootKeyBuf
                if (decodedKey === 'suggestion') {
                  rootKeyIsMulti = false
                  rootKeyHasEsc = false
                  rootState = 2
                } else if (allowMulti && decodedKey === 'suggestions') {
                  rootKeyIsMulti = true
                  rootKeyHasEsc = false
                  rootState = 2
                } else {
                  return 'output-unexpected-fields'
                }
              } else if (scanDepth === 1 && rootState === 4 && rootValStart === '"' && rootArrayDepth === 0) {
                rootState = 5
              }
            } else if (scanDepth === 1 && rootState === 1) {
              if (rootKeyBuf.length >= 96) return 'output-unexpected-fields'
              rootKeyBuf += ch
            }
          } else if (scanDepth === 1) {
            if (rootState === 0) {
              if (/\s/u.test(ch)) { rootWsRun += 1; if (rootWsRun > 128) return 'output-invalid-json'; continue }
              rootWsRun = 0
              if (ch === '"') { scanInStr = true; rootKeyBuf = ''; rootKeyHasEsc = false; rootState = 1 }
              else if (ch === '}') { scanDepth = 0; scanClosedAt = scanPos; scanPos += 1; break }
              else return 'output-invalid-json'
            } else if (rootState === 2) {
              if (/\s/u.test(ch)) { rootWsRun += 1; if (rootWsRun > 128) return 'output-invalid-json'; continue }
              rootWsRun = 0
              if (ch === ':') rootState = 3
              else return 'output-invalid-json'
            } else if (rootState === 3) {
              if (/\s/u.test(ch)) { rootWsRun += 1; if (rootWsRun > 128) return 'output-invalid-json'; continue }
              rootWsRun = 0
              if (rootKeyIsMulti) {
                if (ch === '[' || ch === 'n') {
                  rootValStart = ch
                  rootState = 4
                  rootArrayDepth = ch === '[' ? 1 : 0
                  rootNullPos = ch === 'n' ? 1 : 0
                } else {
                  return 'output-suggestion-not-string'
                }
              } else {
                if (ch === '"' || ch === 'n') {
                  rootValStart = ch
                  rootState = 4
                  rootNullPos = ch === 'n' ? 1 : 0
                  if (ch === '"') scanInStr = true
                } else {
                  return 'output-suggestion-not-string'
                }
              }
            } else if (rootState === 4) {
              if (ch === '}') {
                if (rootValStart === '[' && rootArrayDepth > 0) return 'output-invalid-json'
                if (rootValStart === 'n' && rootNullPos !== 4) return 'output-invalid-json'
                // Closing brace ends scalar null value cleanly (never early-abort {"suggestion":null} before finish/usage).
                scanDepth = 0
                scanClosedAt = scanPos
                scanPos += 1
                break
              }
              if (rootValStart === '[') {
                if (rootNullPos > 0) {
                  const expectNull = 'null'
                  if (ch !== expectNull[rootNullPos]) return 'output-suggestion-not-string'
                  rootNullPos += 1
                  if (rootNullPos === 4) { rootNullPos = 0; rootExpectComma = true }
                  continue
                }
                if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { rootWsRun += 1; if (rootWsRun > 256) return 'output-invalid-json'; continue }
                rootWsRun = 0
                if (ch === '[' || ch === '{') return 'output-suggestion-not-string'
                if (ch === ']') {
                  rootArrayDepth -= 1
                  if (rootArrayDepth === 0) rootState = 5
                } else if (rootExpectComma) {
                  if (ch !== ',') return 'output-invalid-json'
                  rootExpectComma = false
                } else if (ch === '"') {
                  scanInStr = true
                  rootExpectComma = true
                } else if (ch === 'n') {
                  rootNullPos = 1
                } else {
                  return 'output-suggestion-not-string'
                }
              } else if (rootValStart === 'n') {
                const expectNull = 'null'
                if (rootNullPos < 4) {
                  if (ch !== expectNull[rootNullPos]) return 'output-invalid-json'
                  rootNullPos += 1
                  if (rootNullPos === 4) rootState = 5
                } else {
                  if (ch === ',') return 'output-unexpected-fields'
                  if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') rootState = 5
                  else return 'output-invalid-json'
                }
              } else if (ch === '"') {
                scanInStr = true
              } else if (ch === '{') {
                scanDepth += 1
              }
            } else if (rootState === 5) {
              if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { rootWsRun += 1; if (rootWsRun > 256) return 'output-invalid-json'; continue }
              rootWsRun = 0
              if (ch === ',') return 'output-unexpected-fields'
              if (ch === '}') { scanDepth = 0; scanClosedAt = scanPos; scanPos += 1; break }
              return 'output-invalid-json'
            }
          } else if (ch === '"') {
            scanInStr = true
          } else if (ch === '{') {
            scanDepth += 1
          } else if (ch === '}') {
            scanDepth -= 1
            if (scanDepth === 0) {
              scanClosedAt = scanPos
              scanPos += 1
              break
            }
          }
        }
      }
      if (scanClosedAt >= 0) {
        const trailing = text.slice(scanClosedAt + 1)
        const trimmedTrailing = trailing.trim()
        const allowCloseFence = fenceWsPos >= 0 && /^`{1,3}$/u.test(trimmedTrailing)
        if (trailing.length > 128 || (trimmedTrailing !== '' && !allowCloseFence)) {
          return 'output-invalid-json'
        }
        scanPos = text.length
      }
      return ''
    }
    const streamAbort = new AbortController()
    const streamSignal = signal !== undefined && signal !== null
      ? AbortSignal.any([signal, streamAbort.signal])
      : streamAbort.signal
    const streamPayload = {
      ...preparedConfig,
      ...(call.system !== undefined ? { system: call.system } : {}),
      messages: Array.isArray(call.messages)
        ? call.messages
        : [{ role: 'user', content: [{ type: 'text', text: call.input }] }],
      ...(Array.isArray(call.tools) ? { tools: call.tools } : {}),
      ...(typeof call.sessionId === 'string' && call.sessionId !== '' ? { sessionId: call.sessionId } : {}),
      ...(typeof call.purpose === 'string' && call.purpose !== '' ? { purpose: call.purpose } : {}),
      signal: streamSignal,
    }
    try {
      let streamChunkCount = 0
      const MAX_STREAM_CHUNKS = 4096
      for await (const chunk of prepared.stream(streamPayload)) {
        streamChunkCount += 1
        if (streamChunkCount > MAX_STREAM_CHUNKS) {
          streamInvalidReason = 'output-response-too-large'
          streamAbort.abort()
          break
        }
        if (chunk === null || typeof chunk !== 'object') continue
        if (chunk.type === 'tool-call' || chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
          sawToolCall = true
          toolCallChunks += 1
          // Abort long streaming tool calls early while allowing trailing usage/finish on compact tool-call chunks.
          if (toolCallChunks >= 4) {
            streamAbort.abort()
            break
          }
        } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          if (text.length + chunk.text.length > MAX_STREAM_CHARS) {
            streamInvalidReason = 'output-response-too-large'
            streamAbort.abort()
            break
          }
          text += chunk.text
          const invalid = checkStreamValidity()
          if (invalid !== '') {
            streamInvalidReason = invalid
            streamAbort.abort()
            break
          }
        } else if (chunk.type === 'usage' && chunk.usage) {
          const hasPositive = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens']
            .some((field) => Number.isFinite(chunk.usage[field]) && chunk.usage[field] > 0)
          const hasExplicitCacheZero = chunk.usage.cacheReadTokens === 0 || chunk.usage.cacheWriteTokens === 0
          if (hasPositive || (usage !== undefined && hasExplicitCacheZero)) {
            usage = mergeCumulativeUsage(usage, chunk.usage)
          }
        } else if (chunk.type === 'finish') {
          finishKind = chunk.reason !== null && typeof chunk.reason === 'object' && typeof chunk.reason.kind === 'string'
            ? chunk.reason.kind
            : 'unknown'
          if (chunk.reason !== null && typeof chunk.reason === 'object' && chunk.reason.failure !== undefined) {
            failure = chunk.reason.failure
          }
        }
      }
    } catch (error) {
      if (streamInvalidReason !== '') {
        const elapsedMs = Date.now() - started
        onEvent({ kind: 'llm-failfast', callId, reason: streamInvalidReason, elapsedMs })
        return {
          kind: 'abstain',
          reason: streamInvalidReason,
          dispatched: true,
          callId,
          route: actualRoute,
          plannedRoute,
          effort,
          ...(usage !== undefined ? { partialUsage: usage } : {}),
          finishKind: 'aborted',
          observedOutputTokens: estimateTokens(text),
          elapsedMs,
        }
      }
      if (sawToolCall) {
        const elapsedMs = Date.now() - started
        return {
          kind: 'abstain',
          reason: 'tool-call-in-prediction',
          dispatched: true,
          callId,
          route: actualRoute,
          plannedRoute,
          effort,
          ...(usage !== undefined ? { partialUsage: usage } : {}),
          finishKind: 'aborted',
          observedOutputTokens: estimateTokens(text),
          elapsedMs,
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      onEvent({ kind: 'llm-threw', callId, reason: message.slice(0, 200) })
      // 流中途断开：已经收到的用量（常见的是先报告的输入 token）和已收到的文字交给
      // 预算层，只估算缺的部分。这份用量不完整，所以不放进 usage。
      return {
        kind: 'unavailable',
        reason: `stream-failed:${message.slice(0, 120)}`,
        finishKind: 'threw',
        dispatched: true,
        callId,
        route: actualRoute,
        plannedRoute,
        effort,
        ...(usage !== undefined ? { partialUsage: usage } : {}),
        observedOutputTokens: estimateTokens(text),
      }
    }
    const elapsedMs = Date.now() - started
    const normalizedUsage = usage !== undefined ? normalizeAdapterUsage(usage, { mode: call.usageMode }) : undefined
    if (streamInvalidReason !== '') {
      onEvent({ kind: 'llm-failfast', callId, reason: streamInvalidReason, elapsedMs })
      return {
        kind: 'abstain',
        reason: streamInvalidReason,
        dispatched: true,
        callId,
        route: actualRoute,
        plannedRoute,
        effort,
        ...(usage !== undefined ? { partialUsage: usage } : {}),
        finishKind: 'aborted',
        observedOutputTokens: estimateTokens(text),
        elapsedMs,
      }
    }
    onEvent({ kind: 'llm-finish', callId, finish: finishKind, elapsedMs, usage: usage === undefined ? 'unknown' : 'reported' })
    if (sawToolCall) {
      const toolAborted = streamAbort.signal.aborted || finishKind === 'missing' || finishKind === 'aborted' || finishKind === 'error'
      return {
        kind: 'abstain',
        reason: 'tool-call-in-prediction',
        dispatched: true,
        callId,
        route: actualRoute,
        plannedRoute,
        effort,
        ...(toolAborted
          ? (usage !== undefined ? { partialUsage: usage } : {})
          : { usage, normalizedUsage }),
        finishKind: toolAborted ? (finishKind === 'missing' ? 'aborted' : finishKind) : finishKind,
        observedOutputTokens: estimateTokens(text),
        elapsedMs,
      }
    }
    if (finishKind !== 'stop') {
      const reasonCode = failure !== undefined && failure !== null && typeof failure.code === 'string' ? failure.code : ''
      return {
        kind: 'abstain',
        reason: `finish-${finishKind}${reasonCode === '' ? '' : `:${reasonCode}`}`,
        dispatched: true,
        callId,
        route: actualRoute,
        plannedRoute,
        effort,
        usage,
        normalizedUsage,
        finishKind,
        observedOutputTokens: estimateTokens(text),
        detail: failure !== undefined && failure !== null && typeof failure.message === 'string' ? failure.message.slice(0, 160) : undefined,
        elapsedMs,
      }
    }
    return { kind: 'raw', text, usage, normalizedUsage, finishKind, dispatched: true, callId, route: actualRoute, plannedRoute, effort, elapsedMs }
  }

  return { produce, prepareOnly, resolveRoute, previewRoute, pickReasoningEffort }
}
