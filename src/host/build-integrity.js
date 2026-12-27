// Deterministic identity for installed runtime inputs; generated files are excluded.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LOADED_ROOT = realpathSync(resolve(fileURLToPath(new URL('../..', import.meta.url))))
const ID_PATTERN = /^[a-f0-9]{64}$/
const ROOT_FILES = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'icon.svg', 'scripts/build-client.mjs']
const DIRECTORIES = ['src/client', 'src/host', 'src/shared', 'locale']
const EXCLUDED = new Set(['src/shared/build-id.js'])

export function computeBuildId(root) {
  const files = [...ROOT_FILES]
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(name)
      else if (entry.isFile() && !EXCLUDED.has(name)) files.push(name)
      else if (!entry.isFile()) throw new Error('unsupported runtime entry')
    }
  }
  for (const dir of DIRECTORIES) walk(dir)
  files.sort()
  const hash = createHash('sha256')
  for (const name of files) {
    const raw = readFileSync(join(root, ...name.split('/')))
    // Normalize CRLF -> LF on text runtime inputs so Windows & Linux checkouts compute identical buildIds.
    const text = raw.toString('utf8').replace(/\r\n/g, '\n')
    const bytes = Buffer.from(text, 'utf8')
    hash.update(`${Buffer.byteLength(name)}:${name}:${bytes.length}:`)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

export function sha256File(path) {
  const normalized = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  return createHash('sha256').update(Buffer.from(normalized, 'utf8')).digest('hex')
}

export async function computeBuildIdAsync(root) {
  const files = [...ROOT_FILES]
  const walk = async (dir) => {
    const entries = await readdir(join(root, dir), { withFileTypes: true })
    for (const entry of entries) {
      const name = `${dir}/${entry.name}`
      if (entry.isDirectory()) await walk(name)
      else if (entry.isFile() && !EXCLUDED.has(name)) files.push(name)
      else if (!entry.isFile()) throw new Error('unsupported runtime entry')
    }
  }
  await Promise.all(DIRECTORIES.map((dir) => walk(dir)))
  files.sort()
  // Read files asynchronously in small batches so Host event loop & SSE streaming never stall.
  const contents = new Array(files.length)
  const BATCH = 16
  for (let start = 0; start < files.length; start += BATCH) {
    const slice = files.slice(start, start + BATCH)
    const batchTexts = await Promise.all(
      slice.map((name) => readFile(join(root, ...name.split('/')), 'utf8')),
    )
    for (let i = 0; i < batchTexts.length; i += 1) contents[start + i] = batchTexts[i]
  }
  const hash = createHash('sha256')
  for (let i = 0; i < files.length; i += 1) {
    const name = files[i]
    const bytes = Buffer.from(contents[i].replace(/\r\n/g, '\n'), 'utf8')
    hash.update(`${Buffer.byteLength(name)}:${name}:${bytes.length}:`)
    hash.update(bytes)
  }
  return hash.digest('hex')
}

export async function inspectLocalBuildAsync(profileDir, canReload, loadedRoot = LOADED_ROOT, runningId) {
  const unknown = (reason) => ({ runningId, installedId: null, state: 'unknown', canApply: false, reason })
  if (!ID_PATTERN.test(runningId)) return unknown('running-build-unknown')
  if (typeof profileDir !== 'string' || profileDir === '') return unknown('profile-unavailable')
  let installedRoot
  try {
    installedRoot = await realpath(join(profileDir, 'node_modules', 'dsh-next-message-predictor'))
  } catch (error) {
    return unknown(errorCode(error) === 'ENOENT' ? 'installation-missing' : 'installation-unreadable')
  }
  try {
    if (relative(installedRoot, loadedRoot) !== '' || relative(loadedRoot, installedRoot) !== '') return unknown('installation-moved')
    let manifest
    try {
      manifest = JSON.parse(await readFile(join(installedRoot, 'lib', 'build-manifest.json'), 'utf8'))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return unknown('manifest-missing')
      if (error instanceof SyntaxError) return unknown('manifest-invalid')
      return unknown('manifest-unreadable')
    }
    if (!ID_PATTERN.test(manifest?.buildId) || !ID_PATTERN.test(manifest?.clientSha256)) return unknown('manifest-invalid')
    let computedId
    let clientSha
    let clientText
    try {
      ;[computedId, clientText] = await Promise.all([
        computeBuildIdAsync(installedRoot),
        readFile(join(installedRoot, 'lib', 'client.js'), 'utf8'),
      ])
      clientSha = createHash('sha256').update(Buffer.from(clientText.replace(/\r\n/g, '\n'), 'utf8')).digest('hex')
    } catch {
      return unknown('build-unreadable')
    }
    if (computedId !== manifest.buildId || clientSha !== manifest.clientSha256) return unknown('build-incomplete')
    let generated
    try {
      generated = await readFile(join(installedRoot, 'src', 'shared', 'build-id.js'), 'utf8')
    } catch {
      return unknown('build-unreadable')
    }
    if (!new RegExp(`^// Generated by scripts/build-client\\.mjs\\. Do not edit\\.\\r?\\nexport const PLUGIN_BUILD_ID = '${manifest.buildId}'\\r?\\n$`).test(generated) ||
      !clientText.includes(`const PLUGIN_BUILD_ID = '${manifest.buildId}'`)) return unknown('build-incomplete')
    const state = manifest.buildId === runningId ? 'current' : 'update-available'
    return { runningId, installedId: manifest.buildId, state, canApply: state === 'update-available' && canReload, reason: canReload ? '' : 'update-unavailable' }
  } catch {
    return unknown('build-unavailable')
  }
}

export function inspectLocalBuild(profileDir, canReload, loadedRoot = LOADED_ROOT, runningId) {
  const unknown = (reason) => ({ runningId, installedId: null, state: 'unknown', canApply: false, reason })
  if (!ID_PATTERN.test(runningId)) return unknown('running-build-unknown')
  if (typeof profileDir !== 'string' || profileDir === '') return unknown('profile-unavailable')
  let installedRoot
  try {
    installedRoot = realpathSync(join(profileDir, 'node_modules', 'dsh-next-message-predictor'))
  } catch (error) {
    // 细分可操作原因；未知异常继续安全降级为 unknown（绝不当作“允许更新”）。
    return unknown(errorCode(error) === 'ENOENT' ? 'installation-missing' : 'installation-unreadable')
  }
  try {
    if (relative(installedRoot, loadedRoot) !== '' || relative(loadedRoot, installedRoot) !== '') return unknown('installation-moved')
    let manifest
    try {
      manifest = JSON.parse(readFileSync(join(installedRoot, 'lib', 'build-manifest.json'), 'utf8'))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return unknown('manifest-missing')
      if (error instanceof SyntaxError) return unknown('manifest-invalid')
      return unknown('manifest-unreadable')
    }
    if (!ID_PATTERN.test(manifest?.buildId) || !ID_PATTERN.test(manifest?.clientSha256)) return unknown('manifest-invalid')
    let computedId
    let clientSha
    let clientText
    try {
      computedId = computeBuildId(installedRoot)
      clientText = readFileSync(join(installedRoot, 'lib', 'client.js'), 'utf8')
      // Hash the already-loaded clientText directly (CRLF-normalized) instead of reading lib/client.js twice.
      clientSha = createHash('sha256').update(Buffer.from(clientText.replace(/\r\n/g, '\n'), 'utf8')).digest('hex')
    } catch {
      return unknown('build-unreadable')
    }
    if (computedId !== manifest.buildId || clientSha !== manifest.clientSha256) return unknown('build-incomplete')
    let generated
    try {
      generated = readFileSync(join(installedRoot, 'src', 'shared', 'build-id.js'), 'utf8')
    } catch {
      return unknown('build-unreadable')
    }
    if (!new RegExp(`^// Generated by scripts/build-client\\.mjs\\. Do not edit\\.\\r?\\nexport const PLUGIN_BUILD_ID = '${manifest.buildId}'\\r?\\n$`).test(generated) ||
      !clientText.includes(`const PLUGIN_BUILD_ID = '${manifest.buildId}'`)) return unknown('build-incomplete')
    const state = manifest.buildId === runningId ? 'current' : 'update-available'
    return { runningId, installedId: manifest.buildId, state, canApply: state === 'update-available' && canReload, reason: canReload ? '' : 'update-unavailable' }
  } catch {
    return unknown('build-unavailable')
  }
}

/** 错误码（不输出可能含路径/凭据的完整消息）。 */
function errorCode(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
}

export async function applyBuildUpdate({ hmr, inspect, entryId, targetBuildId, signal, isActive = () => true }) {
  if (typeof hmr?.runExclusive !== 'function' || typeof hmr?.reconcileProfile !== 'function') return 'update-unavailable'
  try {
    return await hmr.runExclusive(async () => {
      const current = await inspect()
      if (!isActive() || signal?.aborted || current.state !== 'update-available' || current.installedId !== targetBuildId || !current.canApply) return 'build-changed'
      const result = await hmr.reconcileProfile([entryId])
      if (!Array.isArray(result?.pending) || !Array.isArray(result?.warnings)) return 'reconcile-failed'
      if (result.restartReason || result.pending.length) return 'restart-required'
      if (result.warnings.length) return 'reconcile-failed'
      return ''
    })
  } catch {
    return 'reconcile-failed'
  }
}
