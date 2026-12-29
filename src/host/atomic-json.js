import { appendFile, copyFile, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RETRY_DELAYS_MS = [15, 30, 60, 120, 240]

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function isExistingDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Retry transient Windows file-lock errors (EPERM/EACCES/EBUSY) on readFile. */
export async function readFileWithRetry(file, options) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(file, options)
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : ''
      if (!TRANSIENT_FS_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error
      await delay(RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Retry transient Windows file-lock errors (EPERM/EACCES/EBUSY) on rename. */
export async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : ''
      if (!TRANSIENT_FS_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error
      if (code !== 'EBUSY' && await isExistingDirectory(to)) throw error
      await delay(RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Retry transient Windows file-lock errors (EPERM/EACCES/EBUSY) on stat. */
export async function statWithRetry(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await stat(file)
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : ''
      if (!TRANSIENT_FS_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error
      await delay(RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Retry transient Windows file-lock errors (EPERM/EACCES/EBUSY) on appendFile. */
export async function appendFileWithRetry(file, data, options) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await appendFile(file, data, options)
      return
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : ''
      if (!TRANSIENT_FS_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error
      await delay(RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Retry transient Windows file-lock errors (EPERM/EACCES/EBUSY) on copyFile. */
export async function copyFileWithRetry(src, dest) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await copyFile(src, dest)
      return
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : ''
      if (!TRANSIENT_FS_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error
      await delay(RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Retry transient Windows file-lock errors on unlink; ENOENT is treated as already removed. */
export async function unlinkWithRetry(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(file)
      return
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : ''
      if (code === 'ENOENT') return
      if (!TRANSIENT_FS_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw error
      await delay(RETRY_DELAYS_MS[attempt])
    }
  }
}

const ensuredDirs = new Set()
const MAX_ENSURED_DIRS = 64

function markDirEnsured(dir) {
  if (ensuredDirs.has(dir)) ensuredDirs.delete(dir)
  else if (ensuredDirs.size >= MAX_ENSURED_DIRS) ensuredDirs.delete(ensuredDirs.values().next().value)
  ensuredDirs.add(dir)
}

/** Same-directory replacement; a failed write leaves the previous file intact. */
export async function writeJsonAtomic(file, value) {
  const dir = dirname(file)
  let temp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  let handle
  let created = false
  try {
    if (!ensuredDirs.has(dir)) {
      await mkdir(dir, { recursive: true })
      markDirEnsured(dir)
    } else {
      markDirEnsured(dir)
    }
    try {
      handle = await open(temp, 'wx', 0o600)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        ensuredDirs.delete(dir)
        await mkdir(dir, { recursive: true })
        markDirEnsured(dir)
        handle = await open(temp, 'wx', 0o600)
      } else if (error?.code === 'EEXIST') {
        temp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
        handle = await open(temp, 'wx', 0o600)
      } else {
        throw error
      }
    }
    created = true
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await renameWithRetry(temp, file)
    created = false
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    if (created) await unlinkWithRetry(temp).catch(() => {})
  }
}
