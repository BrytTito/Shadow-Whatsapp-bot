// Shadow — a WhatsApp bot built on the open-source Baileys library.
// Runs the main number from config.env plus any numbers paired with .pair
import http from 'node:http'
import fs from 'node:fs'
import util from 'node:util'
import config from './config.js'
import { loadPlugins } from './lib/handler.js'
import { startAll, sessions } from './lib/sessions.js'
import { startReminders } from './lib/reminders.js'
import { startDiskGuard, sweep } from './lib/diskguard.js'

const started = Date.now()

// also write everything shown in the window to logs/shadow.log (handy for fixing problems),
// capped so the log can never fill the disk, and ENOSPC-safe (a failed write is skipped,
// never crashes). The disk guard trims it too; this keeps it bounded between sweeps.
fs.mkdirSync('logs', { recursive: true })
const LOG_FILE = 'logs/shadow.log'
const LOG_CAP = Math.max(1, config.LOG_MAX_MB) * 1024 * 1024
let logBytes = 0
try { logBytes = fs.statSync(LOG_FILE).size } catch {}
function writeLog(line) {
  try {
    if (logBytes > LOG_CAP) {
      // keep roughly the last 1MB so recent history survives the trim
      try {
        const buf = fs.readFileSync(LOG_FILE)
        const keep = buf.subarray(Math.max(0, buf.length - 1024 * 1024))
        fs.writeFileSync(LOG_FILE, keep)
        logBytes = keep.length
      } catch { fs.writeFileSync(LOG_FILE, ''); logBytes = 0 }
    }
    fs.appendFileSync(LOG_FILE, line)
    logBytes += Buffer.byteLength(line)
  } catch { /* disk full or unwritable: skip file logging, keep the console output */ }
}
for (const level of ['log', 'error']) {
  const orig = console[level].bind(console)
  console[level] = (...a) => {
    orig(...a)
    writeLog(`${new Date().toISOString()} ${util.format(...a)}\n`)
  }
}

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
startReminders()
startDiskGuard()

// if any write fails because the disk is full, clean up immediately (debounced) instead
// of letting the bot grind on a full disk
let enospcPending = false
function onError(e) {
  const msg = e?.message || String(e)
  console.error('unhandled:', msg)
  if (/ENOSPC/i.test(msg) && !enospcPending) {
    enospcPending = true
    setTimeout(() => { enospcPending = false; sweep({ emergency: true }).catch(() => {}) }, 2000)
  }
}
process.on('unhandledRejection', onError)
process.on('uncaughtException', onError)
