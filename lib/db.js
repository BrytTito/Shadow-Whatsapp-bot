// Tiny JSON database: one file per WhatsApp account, saved shortly after each change.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'

const groupDefaults = () => ({
  welcome: false,
  goodbye: false,
  welcomeText: 'Welcome @user to *@group* 👋\nYou are member number @count.',
  goodbyeText: '@user left the group. 👋',
  antilink: 'off', // off | delete | warn | kick
  warns: {},
  filters: {},
})

const open = new Map() // file -> db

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
      timer = setTimeout(() => db.flush(), 500)
    },
    flush() {
      clearTimeout(timer)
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

// the main account's database (the number in PAIR_NUMBER / config.env)
export default openDb(config.DATA_FILE)
