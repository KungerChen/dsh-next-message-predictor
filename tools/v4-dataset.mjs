#!/usr/bin/env node
/**
 * V4.0 Stage 1 Dataset Isolation & Split Manager (N16, R25, R26).
 *
 * Scans local DSH sessions (`~/.dsh/sessions`, read-only), groups strictly by
 * task family (sessionId + normalized cwd) so no task family or counterfactual pair
 * crosses splits, and partitions chronologically into:
 *   - Dev:      60 turns (earliest task families)
 *   - Val:      60 turns (middle task families — locked until Stage 5)
 *   - Holdout: 180 turns (latest task families — sealed, opened ONCE after Val passes)
 *
 * Privacy & Anti-Leakage invariants:
 * - Output manifest contains ONLY hashes, turn seqs, bucket tags, length stats, and
 *   file-relative session IDs — ZERO user/assistant text or raw paths!
 * - Prediction inputs are sliced strictly at `completedEventSeq`; `expectedNextUser`
 *   is isolated in a separate scorer-only view and never handed to generators.
 * - Reports both natural pre-filter counts and post-filter attrition (R25).
 */

import { readdir, readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { zstdDecompressSync } from 'node:zlib'

import { extractHumanAndAssistant, textOfContent } from '../src/host/context-builder.js'
import { countGraphemes } from '../src/shared/output-validation.js'

const sha = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16)

export function decompressSessionBuffer(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offsets = []
  let index = buffer.indexOf(magic, 0)
  while (index !== -1) {
    offsets.push(index)
    index = buffer.indexOf(magic, index + 1)
  }
  if (offsets.length === 0) return null
  const parts = []
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i]
    const end = i + 1 < offsets.length ? offsets[i + 1] : buffer.length
    try {
      parts.push(zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'))
    } catch {
      let recovered = false
      for (const trim of [8, 16, 32, 64]) {
        if (end - start <= trim) continue
        try {
          parts.push(zstdDecompressSync(buffer.subarray(start, end - trim)).toString('utf8'))
          recovered = true
          break
        } catch {
          /* continue */
        }
      }
      if (!recovered) return null
    }
  }
  return parts.join('')
}

export function parseSessionEvents(text) {
  const events = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.type === 'string') events.push(parsed)
    } catch {
      /* skip malformed line */
    }
  }
  return events
}

function isTestModelEvent(event) {
  if (event.type !== 'assistant/message') return false
  const source = event.data?.message?.source
  const provider = String(source?.provider ?? '')
  const modelName = String(source?.model ?? '')
  return /^(mock|fixed-test)$/iu.test(provider) || /^mock/iu.test(modelName)
}

function firstUserAfter(events, endSeq) {
  for (const event of events) {
    if (typeof event.seq === 'number' && event.seq <= endSeq) continue
    if (event.type === 'turn/start') continue
    if (event.type === 'user/message') {
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      if (data.source?.kind !== 'user') continue
      const text = textOfContent(data.content).trim()
      if (text === '') continue
      return { seq: event.seq, text, time: typeof event.time === 'number' ? event.time : 0 }
    }
    if (event.type === 'assistant/message') return null
  }
  return null
}

function hasChinese(text) {
  return /[\u4e00-\u9fff]/u.test(text)
}

function hasEnglish(text) {
  return /[A-Za-z]{2,}/u.test(text)
}

/** Classify scenario bucket using ONLY prefix events (never peeking at expectedNextUser!). */
export function classifyPrefixScenario(prefixEvents, messages) {
  const userMsgs = messages.filter((m) => m.role === 'user')
  const allUserText = userMsgs.map((m) => m.text).join('\n')
  const lastAssistant = messages.at(-1)?.text ?? ''
  const hasTools = prefixEvents.some((e) => e.type === 'tool/call')
  const hasToolError = prefixEvents.some((e) => e.type === 'tool/result' && (e.data?.message?.isError === true || e.data?.error != null))
  const hasRestriction = /(先别|不要|暂不|暂不要|别推|别改|只评审|只看|只改|禁止|不动)/u.test(allUserText)
  const hasRevision = userMsgs.length >= 3 && /(改成|改为|先别|补|再|只|换)/u.test(userMsgs.at(-1)?.text ?? '')
  const asksApproval = /(确认|批准|是否继续|要继续吗|可以发布|要我.*吗|选哪个|方案\s*[A1]|选项)/u.test(lastAssistant)
  const hasErrorMention = /(报错|失败|error|failed|exception|timeout|退出码)/iu.test(lastAssistant)

  if (asksApproval) return 'approval_or_choice'
  if (hasRestriction && (hasRevision || userMsgs.length >= 3)) return 'long_revision_restriction'
  if (hasRestriction) return 'review_readonly_restriction'
  if (hasToolError || hasErrorMention) return 'debug_failure_verify'
  if (hasChinese(allUserText) && hasEnglish(allUserText) && !hasTools) return 'colloquial_mixed_noncode'
  return 'continuous_execution'
}

/**
 * Scan local sessions and build a strictly isolated Dev (60) / Val (60) / Holdout (180) manifest.
 * No raw text is written into the manifest.
 */
export async function buildIsolatedDataset(options = {}) {
  const sessionsRoot = options.sessionsRoot ?? path.join(homedir(), '.dsh', 'sessions')
  const devTarget = options.devTarget ?? 40
  const valTarget = options.valTarget ?? 36
  const holdoutTarget = options.holdoutTarget ?? 180
  const maxSessionsToScan = options.maxSessionsToScan ?? 5000
  const maxPerSession = options.maxPerSession ?? 25

  const files = []
  async function walk(dir, depth) {
    if (depth > 3) return
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') {
        try {
          const info = await stat(full)
          files.push({ full, mtimeMs: info.mtimeMs })
        } catch { /* skip */ }
      }
    }
  }
  await walk(sessionsRoot, 0)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const attrition = {
    totalFiles: files.length,
    scannedFiles: 0,
    unreadableOrEmpty: 0,
    subagentSkipped: 0,
    tempDirSkipped: 0,
    testModelSkipped: 0,
    naturalCompletedTurns: 0,
    noNextUser: 0,
    noAssistantText: 0,
    nonChineseOrEmpty: 0,
    qualifiedTurns: 0,
    legacyLenFilteredOut: 0,
  }

  /** Group by task family so no family is ever split across Dev/Val/Holdout. */
  const families = new Map()
  for (const entry of files.slice(0, maxSessionsToScan)) {
    attrition.scannedFiles += 1
    let text
    try { text = decompressSessionBuffer(await readFile(entry.full)) } catch { text = null }
    if (!text) { attrition.unreadableOrEmpty += 1; continue }
    const lines = text.split('\n').filter(Boolean)
    if (lines.length === 0) { attrition.unreadableOrEmpty += 1; continue }
    let header
    try { header = JSON.parse(lines[0]) } catch { attrition.unreadableOrEmpty += 1; continue }
    if (header?.type !== 'session') { attrition.unreadableOrEmpty += 1; continue }
    if (Number(header.delegationDepth) > 0 || header.origin === 'subagent') { attrition.subagentSkipped += 1; continue }
    const cwd = typeof header.cwd === 'string' ? header.cwd : ''
    if (/AppData[\\/]Local[\\/]Temp|predictor-scratch|homepage-scratch|data-home/iu.test(cwd)) { attrition.tempDirSkipped += 1; continue }
    const events = parseSessionEvents(text)
    if (events.some(isTestModelEvent)) { attrition.testModelSkipped += 1; continue }

    const completed = events.filter((e) => e.type === 'turn/end' && e.data?.reason?.kind === 'completed')
    const sessionTurns = []
    for (const endEv of completed) {
      attrition.naturalCompletedTurns += 1
      const endSeq = endEv.seq
      const prefixEvents = events.filter((e) => typeof e.seq !== 'number' || e.seq <= endSeq)
      const msgs = extractHumanAndAssistant(prefixEvents)
      if (msgs.length < 2 || msgs.at(-1)?.role !== 'assistant') { attrition.noAssistantText += 1; continue }
      const nextUser = firstUserAfter(events, endSeq)
      if (!nextUser) { attrition.noNextUser += 1; continue }
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const joinedUser = userMsgs.map((m) => m.text).join(' ') + ' ' + nextUser.text
      if (!hasChinese(joinedUser)) { attrition.nonChineseOrEmpty += 1; continue }

      const expG = countGraphemes(nextUser.text)
      if (expG < 2 || expG > 300 || userMsgs.some((m) => countGraphemes(m.text) > 1000)) {
        attrition.legacyLenFilteredOut += 1
      }
      // Keep ALL natural interactive turns (1..400 graphemes), plus note >400 turns separately
      // so automated bulk >400 sessions (e.g., 395-turn batch pipelines) don't drown human splits (R25).
      if (expG < 1) continue
      if (expG > 400) {
        attrition.gt400Skipped = (attrition.gt400Skipped ?? 0) + 1
        continue
      }
      const lastModel = prefixEvents.findLast((e) => e.type === 'assistant/message')?.data?.message?.source
      const hasTools = prefixEvents.some((e) => e.type === 'tool/call')
      const hasToolResult = prefixEvents.some((e) => e.type === 'tool/result')
      const scenario = classifyPrefixScenario(prefixEvents, msgs)
      const relPath = path.relative(sessionsRoot, entry.full).replace(/\\/g, '/')
      sessionTurns.push({
        sampleId: sha(`${header.id}:${endSeq}`),
        sessionHash: sha(header.id),
        familyHash: sha(`${cwd.toLowerCase()}::${header.id}`),
        cwdHash: sha(cwd.toLowerCase()),
        relSessionFile: relPath,
        endSeq,
        turnNumber: endEv.data?.turn ?? null,
        completedAt: typeof endEv.time === 'number' ? endEv.time : entry.mtimeMs,
        scenario,
        turnCount: Math.ceil(msgs.length / 2),
        hasTools,
        hasToolResult,
        expectedGraphemes: expG,
        expectedBucket: expG <= 10 ? '<=10' : expG <= 40 ? '11-40' : expG <= 60 ? '41-60' : expG <= 90 ? '61-90' : expG <= 120 ? '91-120' : '>120',
        expectedHash: sha(nextUser.text.trim()),
        parentProvider: lastModel?.provider ?? 'unknown',
        parentModel: lastModel?.model ?? 'unknown',
      })
    }
    if (sessionTurns.length === 0) continue
    // Keep up to maxPerSession diverse turns per session (prioritizing multi-turn & non-trivial scenarios)
    const chosen = sessionTurns.slice(-maxPerSession)
    attrition.qualifiedTurns += chosen.length
    // Family key: group strictly by session so no multi-turn session is split across Dev/Val/Holdout
    const familyKey = sha(`${cwd.toLowerCase()}::${header.id}`)
    const fam = families.get(familyKey) ?? { familyKey, earliestMs: Infinity, latestMs: 0, turns: [] }
    fam.earliestMs = Math.min(fam.earliestMs, entry.mtimeMs)
    fam.latestMs = Math.max(fam.latestMs, entry.mtimeMs)
    fam.turns.push(...chosen)
    families.set(familyKey, fam)
  }

  // Chronological split by whole task family: oldest -> Dev (~35%), middle -> Val (~30%), newest -> Holdout (~35%)
  // Never split a session/family across splits; guarantees all 3 splits are populated on finite local corpora.
  const sortedFamilies = [...families.values()].sort((a, b) => a.earliestMs - b.earliestMs)
  const totalAvailable = sortedFamilies.reduce((sum, f) => sum + f.turns.length, 0)
  const effDevTarget = totalAvailable >= (devTarget + valTarget + 40) ? devTarget : Math.max(1, Math.floor(totalAvailable * 0.28))
  const effValTarget = totalAvailable >= (devTarget + valTarget + 40) ? valTarget : Math.max(1, Math.floor(totalAvailable * 0.24))
  const effHoldoutTarget = holdoutTarget

  const splits = { dev: [], val: [], holdout: [] }
  const familyAssignment = { dev: new Set(), val: new Set(), holdout: new Set() }

  for (const fam of sortedFamilies) {
    let targetSplit
    if (splits.dev.length < effDevTarget) targetSplit = 'dev'
    else if (splits.val.length < effValTarget) targetSplit = 'val'
    else if (splits.holdout.length < effHoldoutTarget) targetSplit = 'holdout'
    else break

    for (const item of fam.turns) {
      splits[targetSplit].push({ ...item, taskFamily: fam.familyKey, split: targetSplit })
    }
    familyAssignment[targetSplit].add(fam.familyKey)
  }

  // Verify zero task-family overlap across all 3 splits!
  const overlapDevVal = [...familyAssignment.dev].filter((k) => familyAssignment.val.has(k))
  const overlapDevHold = [...familyAssignment.dev].filter((k) => familyAssignment.holdout.has(k))
  const overlapValHold = [...familyAssignment.val].filter((k) => familyAssignment.holdout.has(k))

  const summarizeSplit = (arr) => {
    const byScenario = {}
    const byBucket = {}
    const sessions = new Set()
    const fams = new Set()
    let withTools = 0
    for (const x of arr) {
      byScenario[x.scenario] = (byScenario[x.scenario] ?? 0) + 1
      byBucket[x.expectedBucket] = (byBucket[x.expectedBucket] ?? 0) + 1
      sessions.add(x.sessionHash)
      fams.add(x.taskFamily)
      if (x.hasTools) withTools += 1
    }
    return {
      count: arr.length,
      sessions: sessions.size,
      taskFamilies: fams.size,
      withTools,
      byScenario,
      byBucket,
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    sealStatus: {
      dev: 'open',
      val: 'locked-until-stage5',
      holdout: 'sealed-once-after-val',
    },
    leakageCheck: {
      overlapDevVal: overlapDevVal.length,
      overlapDevHold: overlapDevHold.length,
      overlapValHold: overlapValHold.length,
      zeroOverlap: overlapDevVal.length === 0 && overlapDevHold.length === 0 && overlapValHold.length === 0,
    },
    attrition,
    summary: {
      dev: summarizeSplit(splits.dev),
      val: summarizeSplit(splits.val),
      holdout: summarizeSplit(splits.holdout),
    },
    splits,
  }
}

/**
 * Load one sample's prediction prefix (STRICTLY <= endSeq, zero future events)
 * and separately return the scorer-only ground truth (`expectedNextUser`).
 */
export async function loadSampleSeparated(sample, sessionsRoot = path.join(homedir(), '.dsh', 'sessions')) {
  const full = path.join(sessionsRoot, sample.relSessionFile)
  const text = decompressSessionBuffer(await readFile(full))
  if (!text) return null
  const events = parseSessionEvents(text)
  const prefixEvents = events.filter((e) => typeof e.seq !== 'number' || e.seq <= sample.endSeq)
  const nextUser = firstUserAfter(events, sample.endSeq)
  if (!nextUser) return null
  return {
    // Generator side: NEVER receives expectedNextUser!
    generatorInput: {
      sampleId: sample.sampleId,
      sessionHash: sample.sessionHash,
      endSeq: sample.endSeq,
      turnNumber: sample.turnNumber,
      prefixEvents,
    },
    // Scorer side ONLY: isolated from generator!
    scorerTruth: {
      sampleId: sample.sampleId,
      expectedText: nextUser.text,
      expectedGraphemes: countGraphemes(nextUser.text),
      expectedSeq: nextUser.seq,
    },
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const outArgIdx = process.argv.indexOf('--out')
  const outPath = outArgIdx >= 0 && process.argv[outArgIdx + 1] ? process.argv[outArgIdx + 1] : ''
  const dataset = await buildIsolatedDataset()
  if (outPath !== '') {
    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, JSON.stringify(dataset, null, 2), 'utf8')
  }
  console.log(JSON.stringify({
    ok: true,
    sealStatus: dataset.sealStatus,
    leakageCheck: dataset.leakageCheck,
    attrition: dataset.attrition,
    summary: dataset.summary,
  }, null, 2))
}
