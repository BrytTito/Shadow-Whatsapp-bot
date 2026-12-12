// Shadow — a WhatsApp bot built on the open-source Baileys library.
// Runs the main number from config.env plus any numbers paired with .pair
import http from 'node:http'
import fs from 'node:fs'
import util from 'node:util'
import config from './config.js'
import { loadPlugins } from './lib/handler.js'
import { startAll, sessions } from './lib/sessions.js'
import { startReminders } from './lib/reminders.js'

const started = Date.now()

// also write everything shown in the window to logs/shadow.log (handy for fixing problems)
fs.mkdirSync('logs', { recursive: true })
const logFile = fs.createWriteStream('logs/shadow.log', { flags: 'a' })
for (const level of ['log', 'error']) {
  const orig = console[level].bind(console)
  console[level] = (...a) => {
    orig(...a)
    logFile.write(`${new Date().toISOString()} ${util.format(...a)}\n`)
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

process.on('unhandledRejection', (e) => console.error('unhandled:', e?.message || e))
