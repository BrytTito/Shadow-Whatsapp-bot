// Tiny JSON database: one file per WhatsApp account, saved shortly after each change.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'

const groupDefaults = () => ({
  welcome: false,
  welcomeText: 'Welcome @user to *@group* 👋\nYou are member number @count.',
  antilink: 'off', // off | delete | warn | kick
  warns: {},
  warnLimit: 0, // 0 = use WARN_LIMIT from config.env
  filters: {},
  bans: [], // phone numbers / lid numbers that are removed again if they rejoin
  rules: '',
  antiflood: { on: false, max: 8, seconds: 10 },
  antitag: 'off', // off | delete | warn | kick
  antitagLimit: 10,
  notes: {},
  trivia: {},
  voiceReply: true, // answer incoming voice notes with a synthesized voice note when TTS works
})

const open = new Map() // file -> db
const saves = new Set() // pending debounced saves, so .restore can cancel them

export function openDb(file) {
  if (open.has(file)) return open.get(file)
  let data = { groups: {}, users: {}, settings: {} }
  try {
    if (fs.existsSync(file)) data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (e) {
    console.error(`Could not read ${file}, starting fresh:`, e.message)
  }
  let timer = null
  const db = {
    file,
    group(id) {
      data.groups[id] = { ...groupDefaults(), ...(data.groups[id] || {}) }
      return data.groups[id]
    },
    user(id) {
      if (!data.users[id]) data.users[id] = {}
      return data.users[id]
    },
    settings: () => data.settings,
    raw: () => data,
    save() {
      clearTimeout(timer)
      saves.delete(timer)
      timer = setTimeout(() => { saves.delete(timer); db.flush() }, 500)
      saves.add(timer)
    },
    flush() {
      clearTimeout(timer)
      saves.delete(timer)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2))
      fs.renameSync(file + '.tmp', file)
    },
  }
  open.set(file, db)
  return db
}

// save every open database right now (before a restart)
export function flushAll() {
  for (const db of open.values()) { try { db.flush() } catch {} }
}

// cancel pending saves without writing (used by .restore, which replaces the files)
export function discardAll() {
  for (const t of saves) clearTimeout(t)
  saves.clear()
}

// the main account's database (the number in PAIR_NUMBER / config.env)
export default openDb(config.DATA_FILE)
