// Shadow — a WhatsApp bot built on the open-source Baileys library.
// Runs the main number from config.env plus any numbers paired with .pair
import './tools/patch-baileys.mjs' // must run before anything imports baileys
import http from 'node:http'
import fs from 'node:fs'
import util from 'node:util'
import config from './config.js'
import { loadPlugins } from './lib/handler.js'
import { startAll, sessions, registered } from './lib/sessions.js'
import sharp from 'sharp'
import { ensureRclone } from './lib/cloud.js'
import { runCleanup, relieveDiskPressure, emergencyCleanup, rotateLog, freeMB } from './lib/cleanup.js'

const started = Date.now()

// Small hosts kill the whole bot when it runs out of memory, and the panel then restarts it.
// sharp (stickers/images) keeps a big cache and one worker per CPU by default: turn that down.
sharp.cache(false)
sharp.concurrency(1)

// also write everything shown in the window to logs/shadow.log (handy for fixing problems).
// Trim it first: on a full disk an unbounded log is the first thing that must go.
fs.mkdirSync('logs', { recursive: true })
rotateLog()

let logFile
function openLog() {
  const stream = fs.createWriteStream('logs/shadow.log', { flags: 'a' })
  stream.on('error', () => {
    // usually ENOSPC. Stop writing, free space, then open the file again in a minute.
    stream.destroy()
    setTimeout(() => { rotateLog(); logFile = openLog() }, 60_000).unref()
  })
  return stream
}
logFile = openLog()
for (const level of ['log', 'error']) {
  const orig = console[level].bind(console)
  console[level] = (...a) => {
    orig(...a)
    if (!logFile.destroyed) {
      try { logFile.write(`${new Date().toISOString()} ${util.format(...a)}\n`) } catch {}
    }
  }
}

const activeIds = () => [...sessions.keys()]
const keepIds = () => registered().map((r) => r.id)
const cleanup = (reason) =>
  runCleanup({ activeIds: activeIds(), keepIds: keepIds(), reason })
    .catch((e) => console.error('[cleanup] failed:', e.message))

// Clean up BEFORE logging in. If the disk is full, Baileys cannot write session files and
// every message fails with ENOSPC, which is exactly what this removes.
await cleanup('startup')
if ((freeMB() ?? Infinity) < config.CACHE_MIN_FREE_MB) {
  await relieveDiskPressure({ activeIds: activeIds(), keepIds: keepIds(), headroomMB: 200 }).catch(() => {})
}

// cloud archive on a hosting panel: fetch rclone if it is missing (no-op otherwise)
await ensureRclone().catch((e) => console.error('[cloud] setup failed:', e.message))

// small web page so hosts see the bot as alive (and uptime monitors can ping it)
if (config.PORT) {
  http.createServer((_, res) => {
    const list = [...sessions.values()].map((s) => `${s.isMain ? 'main' : s.id}: ${s.status}`).join('\n')
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`${config.BOT_NAME} — up ${Math.round((Date.now() - started) / 60000)} min\n${list}`)
  }).listen(config.PORT, () => console.log(`Web check on port ${config.PORT}`))
}

if (config.PAIR_NUMBER && (config.PAIR_NUMBER.startsWith('0') || config.PAIR_NUMBER.length < 10)) {
  console.log(`⚠️ PAIR_NUMBER "${config.PAIR_NUMBER}" looks wrong. Use the full international number with`)
  console.log('   the country code and no leading 0 — e.g. 0241234567 in Ghana becomes 233241234567.\n')
}

const n = await loadPlugins()
console.log(`🖤 ${config.BOT_NAME} starting — ${n} commands loaded`)
await startAll()

// keep the disk tidy while running: a full pass every 6 hours, and a check every minute
// that switches to auto-clean as soon as the drive reaches CACHE_CLEAN_AT_PERCENT (99%).
setInterval(() => cleanup('scheduled'), 6 * 60 * 60_000).unref()
setInterval(
  () => relieveDiskPressure({ activeIds: activeIds(), keepIds: keepIds() })
    .catch((e) => console.error('[cleanup] disk check failed:', e.message)),
  60_000,
).unref()

// A single bad message or broken file must never take Shadow down: before this handler
// existed, any stray error thrown outside a command killed the process and the host restarted
// it (the "keeps shutting down and restarting" loop). Log it and carry on instead.
process.on('uncaughtException', (e) => {
  if (e?.code === 'ENOSPC') {
    console.error('crash avoided: disk is full — freeing space:', e?.message || e)
    emergencyCleanup({ activeIds: activeIds(), keepIds: keepIds() }).catch(() => {})
    return
  }
  console.error('crash avoided:', e?.stack || e?.message || e)
})

// memory note in the log every 15 minutes, so the next restart can be traced to RAM or not
const mem = () => Math.round(process.memoryUsage().rss / 1048576)
setInterval(() => console.log(`[memory] ${mem()} MB in use, ${sessions.size} number(s)`), 15 * 60_000).unref()
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[stop] host sent ${sig} after ${Math.round((Date.now() - started) / 60000)} min (memory ${mem()} MB)`)
    process.exit(0)
  })
}

process.on('unhandledRejection', (e) => {
  if (e?.code === 'ENOSPC') {
    console.error('unhandled: disk is full — freeing space:', e?.message || e)
    emergencyCleanup({ activeIds: activeIds(), keepIds: keepIds() }).catch(() => {})
    return
  }
  console.error('unhandled:', e?.message || e)
})
