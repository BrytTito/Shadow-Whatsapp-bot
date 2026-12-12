// Reminders that survive restarts: kept in data/reminders.json and checked every 15s.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import { sessions } from './sessions.js'

const FILE = path.join(path.dirname(config.DATA_FILE), 'reminders.json')
const TICK = 15_000
const GIVE_UP_AFTER = 7 * 24 * 3_600_000 // stop retrying after a week offline

const read = () => {
  try {
    const v = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    return Array.isArray(v) ? v : []
  } catch { return [] }
}

const list = read()
let timer = null

function flush() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(list, null, 2))
  } catch (e) {
    console.error('could not save reminders:', e.message)
  }
}

const UNITS = {
  s: 1000, sec: 1000,
  m: 60_000, min: 60_000,
  h: 3_600_000, hr: 3_600_000,
  d: 86_400_000, day: 86_400_000,
}

/** "1h30m drink water" -> { ms, text }. Returns null when there is no valid time. */
export function parseWhen(input) {
  const text = String(input || '').trim()
  const matches = [...text.matchAll(/(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|s|m|h|d)(?![a-z])/gi)]
  if (!matches.length) return null
  let ms = 0
  for (const m of matches) ms += Number(m[1]) * UNITS[m[2][0].toLowerCase()]
  const last = matches.at(-1)
  const rest = text.slice(last.index + last[0].length).replace(/^[\s,:-]+/, '').trim()
  return ms > 0 ? { ms, text: rest } : null
}

/** 5_400_000 -> "1h 30m" */
export function human(ms) {
  const total = Math.round(ms / 1000)
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const parts = []
  if (d) parts.push(d + 'd')
  if (h) parts.push(h + 'h')
  if (m) parts.push(m + 'm')
  if (s && !d && !h && !m) parts.push(s + 's')
  return parts.join(' ') || 'a moment'
}

export function addReminder({ account = 'main', chat, sender, text, at }) {
  list.push({ account, chat, sender, text, at })
  list.sort((a, b) => a.at - b.at)
  while (list.length > 500) list.shift() // older ones first, so this drops the oldest
  flush()
}

async function deliver(r) {
  const sock = sessions.get(r.account)?.sock
  if (!sock) return false
  const at = r.sender ? '@' + String(r.sender).split('@')[0] : ''
  await sock.sendMessage(r.chat, {
    text: `⏰ *Reminder*${at ? ' for ' + at : ''}\n${r.text}`,
    mentions: r.sender ? [r.sender] : [],
  })
  return true
}

/** Send every reminder that is due. Returns how many went out. */
export async function checkReminders(now = Date.now()) {
  const due = list.filter((r) => r.at <= now)
  let sent = 0
  for (const r of due) {
    if (now - r.at > GIVE_UP_AFTER) {
      list.splice(list.indexOf(r), 1)
      continue
    }
    try {
      if (await deliver(r)) {
        list.splice(list.indexOf(r), 1)
        sent++
      }
    } catch (e) {
      console.error('reminder failed:', e.message)
    }
  }
  if (due.length) flush()
  return sent
}

export function startReminders() {
  if (timer) return
  timer = setInterval(() => checkReminders().catch(() => {}), TICK)
  timer.unref?.()
  checkReminders().catch(() => {})
}
