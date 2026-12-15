// Menu, ping, alive, owner, mode.
import os from 'node:os'
import fs from 'node:fs'
import config from '../config.js'
import { commandList } from '../lib/handler.js'

const started = Date.now()
const uptime = () => {
  let s = Math.floor((Date.now() - started) / 1000)
  const d = Math.floor(s / 86400); s %= 86400
  const h = Math.floor(s / 3600); s %= 3600
  const m = Math.floor(s / 60)
  return `${d ? d + 'd ' : ''}${h}h ${m}m`
}

// the menu picture: your own (MENU_IMAGE, or media/menu.jpg), else the one that ships with Shadow
export const menuImage = () => [config.MENU_IMAGE, 'media/menu.jpg', 'media/default-menu.jpg'].find((f) => {
  try { return !!f && fs.statSync(f).size > 0 } catch { return false }
})

// send the menu with its picture when there is one, else as text
export async function sendMenu(sock, jid, text, opts = {}) {
  const file = menuImage()
  if (file) {
    try {
      return await sock.sendMessage(jid, { image: fs.readFileSync(file), caption: text }, opts)
    } catch (e) {
      console.error(`[menu] picture ${file} failed, sending text:`, e.message)
    }
  } else console.log('[menu] no picture found, sending text')
  return sock.sendMessage(jid, { text }, opts)
}

// a few words about a command for the menu
// an icon per command category, shown on the menu
const CAT_ICON = {
  general: '🌟', owner: '👑', system: '⚙️', 'multi-user': '📱',
  status: '👀', group: '👥', protection: '🛡️', media: '🎞️', tools: '🧰', ai: '🤖', fun: '🎮',
}

// pack command names into rows that stay narrow enough to read on a phone
function columns(names, width = 30) {
  const lines = []
  let row = ''
  for (const n of names) {
    const next = row ? `${row}  ${n}` : n
    if (row && next.length > width) { lines.push(row); row = n } else row = next
  }
  if (row) lines.push(row)
  return lines
}

// the menu text, also sent automatically when Shadow is linked or comes back online
export function buildMenu({ name = 'User', mode = config.MODE, header = '' } = {}) {
  const p = config.PREFIX
  const ORDER = ['general', 'owner', 'system', 'multi-user', 'status', 'group', 'protection', 'media', 'tools', 'ai', 'fun']
  const cats = {}
  for (const c of commandList) if (!c.hidden) (cats[c.category] ||= []).push(c)
  const sorted = Object.entries(cats).sort(([a], [b]) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99))
  const now = new Date().toLocaleString('en-GB', { timeZone: config.TIMEZONE, hour12: false })
  const total = commandList.filter((c) => !c.hidden).length
  const B = config.BOT_NAME.toUpperCase()

  let t = header ? header + '\n\n' : ''
  t += `╭━━━〔 🥷 *${B}* 〕━━━━⊷\n`
  t += `┃❍ 👋 Hey *${name}*\n`
  t += `┃❍ 👑 Owner: ${config.OWNER_NAME}\n`
  t += `┃❍ 🔣 Prefix:  [ ${p} ]\n`
  t += `┃❍ 🌐 Mode: ${mode}\n`
  t += `┃❍ ⏱️ Uptime: ${uptime()}\n`
  t += `┃❍ 🕒 ${now}\n`
  t += `┃❍ 📦 ${total} commands\n`
  t += `╰━━━━━━━━━━━━━⊷\n`
  t += `\n       _${config.BOT_NAME}, always in the shadows_\n`
  for (const [cat, list] of sorted) {
    const icon = CAT_ICON[cat] || '✦'
    const names = list.map((c) => `${p}${c.name}`)
    t += `\n╭──❒ ${icon} *${cat.toUpperCase()}* _(${list.length})_\n`
    for (const line of columns(names)) t += `┃ ${line}\n`
    t += `╰━━━━━━━━━━━⊷\n`
  }
  t += `\n› _Type ${p}help <command> for details._`
  return t
}

export const commands = [
  {
    name: 'menu', aliases: ['help', 'list'], category: 'general', desc: 'Show all commands',
    async run(ctx) {
      const p = config.PREFIX
      if (ctx.args[0]) {
        const c = commandList.find((c) => !c.hidden && (c.name === ctx.args[0] || c.aliases?.includes(ctx.args[0])))
        if (!c) return ctx.reply('No command called ' + ctx.args[0])
        return ctx.reply(`*${p}${c.name}* ${c.usage || ''}\n${c.desc}${c.aliases?.length ? `\nAlso: ${c.aliases.map((a) => p + a).join(', ')}` : ''}`)
      }
      const t = buildMenu({ name: ctx.pushName, mode: ctx.mode })
      return sendMenu(ctx.sock, ctx.chat, t, { quoted: ctx.msg })
    },
  },
  {
    name: 'ping', category: 'general', desc: 'Check how fast Shadow responds',
    async run(ctx) {
      const t = Date.now()
      const m = await ctx.reply('🏓 Pinging…')
      await ctx.sock.sendMessage(ctx.chat, { text: `🏓 Pong! ${Date.now() - t} ms`, edit: m.key })
    },
  },
  {
    name: 'alive', category: 'general', desc: 'Show that Shadow is running',
    run: (ctx) => ctx.reply(`🖤 *${config.BOT_NAME}* is alive!\n⏱️ Uptime: ${uptime()}\n💾 RAM: ${Math.round(process.memoryUsage().rss / 1048576)} MB\n🖥️ ${os.platform()}`),
  },
  {
    name: 'owner', category: 'general', desc: "Get the owner's contact",
    async run(ctx) {
      const num = config.OWNER_NUMBER[0]
      if (!num) return ctx.reply('No owner number set.')
      const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${config.OWNER_NAME}\nTEL;type=CELL;waid=${num}:+${num}\nEND:VCARD`
      return ctx.reply({ contacts: { displayName: config.OWNER_NAME, contacts: [{ vcard }] } })
    },
  },
  {
    name: 'mode', usage: 'public|private', category: 'owner', owner: true, desc: 'Let everyone use Shadow, or only you',
    run(ctx) {
      const m = ctx.args[0]?.toLowerCase()
      if (!['public', 'private'].includes(m)) return ctx.reply(`Mode is *${ctx.mode}*. Use ${config.PREFIX}mode public or private`)
      ctx.db.settings().mode = m; ctx.db.save()
      return ctx.reply(`✅ Mode set to *${m}*.`)
    },
  },
]
