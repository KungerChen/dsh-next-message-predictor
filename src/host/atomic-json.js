import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Same-directory replacement; a failed write leaves the previous file intact. */
export async function writeJsonAtomic(file, value) {
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  let handle
  let created = false
  try {
    await mkdir(dirname(file), { recursive: true })
    handle = await open(temp, 'wx')
    created = true
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, file)
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    if (created) await unlink(temp).catch(() => {})
  }
}
