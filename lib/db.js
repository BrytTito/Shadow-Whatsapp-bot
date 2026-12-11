// Tiny JSON database: everything lives in one file and is saved shortly after each change.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'

const file = config.DATA_FILE
let data = { groups: {}, users: {}, settings: {} }

try {
  if (fs.existsSync(file)) data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }
} catch (e) {
  console.error('Could not read database, starting fresh:', e.message)
}

let timer = null
function save() {
  clearTimeout(timer)
  timer = setTimeout(() => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2))
    fs.renameSync(file + '.tmp', file)
  }, 500)
}

const groupDefaults = () => ({
  welcome: false,
  goodbye: false,
  welcomeText: 'Welcome @user to *@group* 👋\nYou are member number @count.',
  goodbyeText: '@user left the group. 👋',
  antilink: 'off', // off | delete | warn | kick
  warns: {},
  filters: {},
})

export default {
  group(id) {
    if (!data.groups[id]) data.groups[id] = groupDefaults()
    data.groups[id] = { ...groupDefaults(), ...data.groups[id] }
    return data.groups[id]
  },
  user(id) {
    if (!data.users[id]) data.users[id] = {}
    return data.users[id]
  },
  settings: () => data.settings,
  save,
  raw: () => data,
}
