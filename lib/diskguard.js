// Disk guard: keeps Shadow alive when the host disk fills up.
//
// Free hosts give very little disk, and the view-once vault + logs grow over time.
// This trims them on a schedule and, when free space runs low, purges the oldest
// saved media (and rotates logs) until there is room again. After it recovers from a
// full disk it can reset the WhatsApp sockets, so sessions that failed to save their
// keys while the disk was full reconnect and re-sync cleanly ("decryptPreKey failed",
// "All encryptions failed"). It NEVER deletes the session/login files themselves.
import fs from 'node:fs'
import path from 'node:path'
import { statfs } from 'node:fs/promises'
import config from '../config.js'
import { restartAll } from './sessions.js'
import { forgetMissing } from './viewonce.js'

const VO_ROOT = path.join('saved', 'viewonce')
const LOG_FILE = path.join('logs', 'shadow.log')
const TMP_DIRS = ['session', 'sessions', 'saved', 'logs']
const RESET_COOLDOWN = 30 * 60_000

let busy = false
let lastReset = 0

async function freeMB() {
  try {
    const s = await statfs('.')
    return Math.floor((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024))
  } catch {
    return null // statfs not available on this Node/host: fall back to cap-only cleanup
  }
}

// every file under a folder, with size and mtime
function listFiles(dir) {
  const out = []
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()
    let items = []
    try { items = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const it of items) {
      const p = path.join(d, it.name)
      if (it.isDirectory()) stack.push(p)
      else { try { const st = fs.statSync(p); out.push({ p, size: st.size, mtime: st.mtimeMs }) } catch {} }
    }
  }
  return out
}

const rm = (p) => { try { fs.rmSync(p, { force: true }); return true } catch { return false } }

const mediaFiles = () => listFiles(VO_ROOT).filter((f) => !f.p.endsWith('index.json'))

// delete view-once media older than the age limit, then trim oldest-first until the
// folder is under the size cap
function enforceViewonceCaps() {
  const now = Date.now()
  const maxAge = Math.max(0, config.VIEWONCE_MAX_AGE_DAYS) * 86_400_000
  const maxBytes = Math.max(0, config.VIEWONCE_MAX_MB) * 1024 * 1024
  const kept = []
  for (const f of mediaFiles()) {
    if (maxAge && now - f.mtime > maxAge) rm(f.p)
    else kept.push(f)
  }
  kept.sort((a, b) => a.mtime - b.mtime) // oldest first
  let total = kept.reduce((n, f) => n + f.size, 0)
  while (maxBytes && total > maxBytes && kept.length) {
    const f = kept.shift()
    if (rm(f.p)) total -= f.size
  }
}

// remove half-written *.tmp files left behind by failed saves
function cleanTmp() {
  for (const d of TMP_DIRS) {
    if (!fs.existsSync(d)) continue
    for (const f of listFiles(d)) if (f.p.endsWith('.tmp')) rm(f.p)
  }
}

// rotate logs/shadow.log down to ~1MB when it is over the cap
function rotateLogs() {
  try {
    const st = fs.statSync(LOG_FILE)
    if (st.size > Math.max(1, config.LOG_MAX_MB) * 1024 * 1024) {
      const buf = fs.readFileSync(LOG_FILE)
      fs.writeFileSync(LOG_FILE, buf.subarray(Math.max(0, buf.length - 1024 * 1024)))
    }
  } catch {}
}

// when space is still tight after the caps, delete the oldest media until we clear the floor
async function purgeUntilFree(floorMB) {
  const files = mediaFiles().sort((a, b) => a.mtime - b.mtime) // oldest first
  let i = 0
  while (i < files.length) {
    const free = await freeMB()
    if (free === null || free >= floorMB) break
    for (let k = 0; k < 20 && i < files.length; k++, i++) rm(files[i].p)
  }
  return freeMB()
}

/** One cleanup pass. Pass { emergency: true } when triggered by an ENOSPC error. */
export async function sweep({ emergency = false } = {}) {
  if (busy) return
  busy = true
  try {
    enforceViewonceCaps()
    cleanTmp()
    rotateLogs()
    forgetMissing() // keep the in-memory index in sync with the files we just deleted

    const floor = Math.max(0, config.DISK_MIN_FREE_MB)
    let free = await freeMB()
    let recovered = false
    if (free !== null && floor && free < floor) {
      free = await purgeUntilFree(floor)
      recovered = true
      console.log(`[diskguard] low disk — purged old media, free now ~${free ?? '?'}MB`)
    }

    // after clearing a full disk, reset the sockets so keys that could not be written
    // get re-synced (fixes the decrypt/encrypt failures a full disk leaves behind)
    if ((emergency || recovered) && config.DISK_AUTO_RESET && Date.now() - lastReset > RESET_COOLDOWN) {
      lastReset = Date.now()
      console.log('[diskguard] disk recovered — resetting WhatsApp sessions')
      restartAll().catch((e) => console.error('[diskguard] reset failed:', e.message))
    }
  } catch (e) {
    console.error('[diskguard] sweep error:', e.message)
  } finally {
    busy = false
  }
}

export function startDiskGuard() {
  sweep().catch(() => {}) // once at startup
  const t = setInterval(() => sweep().catch(() => {}), Math.max(1, config.DISK_CHECK_MINUTES) * 60_000)
  t.unref?.()
  console.log(`[diskguard] on — floor ${config.DISK_MIN_FREE_MB}MB, media cap ${config.VIEWONCE_MAX_MB}MB, ` +
    `age ${config.VIEWONCE_MAX_AGE_DAYS}d, log cap ${config.LOG_MAX_MB}MB, every ${config.DISK_CHECK_MINUTES}min, ` +
    `auto-reset ${config.DISK_AUTO_RESET ? 'on' : 'off'}`)
}
