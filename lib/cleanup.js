// Disk housekeeping: Shadow keeps view-once media and a log file on the computer, so
// without a limit they would grow forever and eventually fill the disk. This module
// trims the log, expires old saved media and removes session folders that belong to
// numbers which are no longer linked (failed pairing attempts, old unpairs).
//
// Everything here is safe to call while the bot is running: files younger than an hour
// are never treated as orphans, and active session folders are never removed.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import { pruneSaved } from './viewonce.js'

const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000
const SAVED_ROOT = path.join('saved', 'viewonce')
const SESSION_ROOT = 'sessions'
const LOG_FILE = path.join('logs', 'shadow.log')
const STALE_TMP = 10 * 60 * 1000 // a temp file this old is not being written any more

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mb = (bytes) => (bytes / MB).toFixed(1)

// ---------- measuring ----------

/** Total size in bytes of every file under `dir` (0 when it does not exist). */
export function usage(dir) {
  let total = 0
  const walk = (d) => {
    let list
    try { list = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const f of list) {
      const file = path.join(d, f.name)
      if (f.isDirectory()) { walk(file); continue }
      try { total += fs.statSync(file).size } catch {}
    }
  }
  walk(dir)
  return total
}

/** Free space in MB on the drive Shadow runs on (null when it cannot be read). */
export function freeMB() {
  try {
    const st = fs.statfsSync('.')
    return (st.bavail * st.bsize) / MB
  } catch {
    return null
  }
}

/** How full the drive Shadow runs on is, as a percentage (null when unknown). */
export function diskPercent() {
  try {
    const st = fs.statfsSync('.')
    if (!st.blocks) return null
    return ((st.blocks - st.bfree) / st.blocks) * 100
  } catch {
    return null
  }
}

// ---------- log ----------

/**
 * Keep logs/shadow.log under LOG_MAX_MB. Keeps the newest half and drops whole lines,
 * so the file always starts with a real timestamp. Returns the bytes removed.
 */
export function rotateLog(file = LOG_FILE, maxMB = config.LOG_MAX_MB) {
  try {
    const { size } = fs.statSync(file)
    const max = maxMB * MB
    if (!(max > 0) || size <= max) return 0
    const keep = Math.floor(max / 2)
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(keep)
    fs.readSync(fd, buf, 0, keep, size - keep)
    fs.closeSync(fd)
    let text = buf.toString('utf8')
    const nl = text.indexOf('\n')
    if (nl >= 0) text = text.slice(nl + 1) // drop the half line at the top
    fs.writeFileSync(file, `${new Date().toISOString()} [log] trimmed older lines (was ${mb(size)} MB)\n${text}`)
    return Math.max(0, size - Buffer.byteLength(text))
  } catch {
    return 0
  }
}

// ---------- session folders ----------

/**
 * Delete temporary credential files and session folders that no longer belong to a
 * linked number (`keepIds`) or a running account (`activeIds`). Only folders older
 * than a day are removed, so a pairing that is still in progress is never touched.
 */
export async function cleanSessionDirs({ activeIds = [], keepIds = [] } = {}) {
  const active = new Set([...activeIds].map(String))
  const keep = new Set([...keepIds].map(String))
  let removed = 0
  let freed = 0

  const pruneTemp = async (dir) => {
    let list
    try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const f of list) {
      const file = path.join(dir, f.name)
      if (f.isDirectory()) continue
      if (!/\.(tmp|bak)$/i.test(f.name)) continue
      try {
        const st = fs.statSync(file)
        if (Date.now() - st.mtimeMs < STALE_TMP) continue
        fs.rmSync(file, { force: true })
        removed++
        freed += st.size
      } catch {}
    }
  }

  // the main account's folder (config.SESSION_DIR) plus every paired folder
  const dirs = [config.SESSION_DIR]
  try {
    for (const d of fs.readdirSync(SESSION_ROOT, { withFileTypes: true })) {
      if (d.isDirectory()) dirs.push(path.join(SESSION_ROOT, d.name))
    }
  } catch {}

  for (const dir of new Set(dirs)) {
    // Read the folder age BEFORE deleting temp files inside it: on Windows that write
    // refreshes the folder's own mtime, which would make every old folder look new.
    let ageMs
    try { ageMs = Date.now() - fs.statSync(dir).mtimeMs } catch { continue }
    await pruneTemp(dir)
    const id = path.basename(dir)
    if (dir === config.SESSION_DIR) continue // never delete the main login
    if (active.has(id) || keep.has(id)) continue
    if (ageMs < DAY) continue // maybe a pairing attempt, leave it alone
    const size = usage(dir)
    let ok = false
    for (let i = 0; i < 6 && !ok; i++) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
      ok = !fs.existsSync(dir)
      if (!ok) await sleep(150 * (i + 1))
    }
    if (ok) { removed += 1; freed += size }
  }

  return { removed, freed }
}

// ---------- full pass ----------

/** Trim saved media by size/age, trim the log and drop dead session folders. */
export async function runCleanup({ activeIds = [], keepIds = [], reason = 'scheduled' } = {}) {
  const rotated = rotateLog()
  const saved = pruneSaved({
    maxBytes: config.CACHE_MAX_MB > 0 ? config.CACHE_MAX_MB * MB : 0,
    maxAgeMs: config.CACHE_MAX_AGE_DAYS > 0 ? config.CACHE_MAX_AGE_DAYS * DAY : 0,
  })
  const session = await cleanSessionDirs({ activeIds, keepIds })
  const freed = saved.freed + session.freed
  const count = saved.removed + session.removed
  if (count || rotated) {
    console.log(`[cleanup] ${reason}: removed ${count} old file(s), freed ${mb(freed)} MB` +
      (rotated ? `, trimmed ${mb(rotated)} MB of log` : '') +
      ` (saved media kept: ${saved.kept})`)
  }
  return { ...saved, ...session, rotated, freed }
}

/**
 * Called before the disk gets critical. When free space drops below CACHE_MIN_FREE_MB,
 * delete the oldest saved media until there is room again (plus a little headroom).
 * `force` ignores the threshold (used when a write already failed with ENOSPC).
 */
export async function relieveDiskPressure({ activeIds = [], keepIds = [], headroomMB = 100, force = false } = {}) {
  const free = freeMB()
  const pct = diskPercent()
  const pctLimit = config.CACHE_CLEAN_AT_PERCENT
  const percentTriggered = pct !== null && pctLimit > 0 && pct >= pctLimit
  if (!force && !percentTriggered && (free === null || free >= config.CACHE_MIN_FREE_MB)) return null

  // At the percentage limit (99% by default), or when a write is already failing (ENOSPC),
  // take everything Shadow can spare: all saved media, dead session folders, trimmed log.
  const critical = force || percentTriggered || free === null || free < 50
  const need = ((config.CACHE_MIN_FREE_MB || 0) - (free || 0) + headroomMB) * MB
  const total = usage(SAVED_ROOT)
  const saved = pruneSaved({ maxBytes: critical ? 1 : Math.max(1, total - need), maxAgeMs: 0 })
  const session = await cleanSessionDirs({ activeIds, keepIds })
  const rotated = critical ? rotateLog(LOG_FILE, 0.25) : 0
  const after = freeMB()
  const afterPct = diskPercent()
  console.log(`[cleanup] disk ${pct === null ? '?' : `${pct.toFixed(1)}% full`} ` +
    `(${free === null ? '?' : free.toFixed(1)} MB free): removed ${saved.removed + session.removed} file(s) ` +
    `(${mb(saved.freed + session.freed)} MB)` +
    (rotated ? `, trimmed ${mb(rotated)} MB of log` : '') +
    ` → ${after === null ? '?' : after.toFixed(1)} MB free`)
  const stillFull = afterPct !== null
    ? pctLimit > 0 && afterPct >= pctLimit
    : after !== null && after < config.CACHE_MIN_FREE_MB
  if (stillFull) {
    console.log('[cleanup] still low on space. Shadow has removed everything it can; free some disk space ' +
      'or lower CACHE_CLEAN_AT_PERCENT / CACHE_MIN_FREE_MB in config.env.')
  }
  return { free: after, percent: afterPct, rotated, ...saved, ...session }
}

let lastEmergency = 0

/**
 * Clean up immediately after a write failed with ENOSPC. Calls are coalesced so a burst
 * of failed credential writes does not run the cleanup a hundred times.
 */
export async function emergencyCleanup({ activeIds = [], keepIds = [] } = {}) {
  if (Date.now() - lastEmergency < 20_000) return null
  lastEmergency = Date.now()
  return relieveDiskPressure({ activeIds, keepIds, headroomMB: 200, force: true })
}
