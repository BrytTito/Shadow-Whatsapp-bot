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

// send the menu with its picture when there is one (media/menu.jpg), else as text
export async function sendMenu(sock, jid, text, opts = {}) {
  if (config.MENU_IMAGE && fs.existsSync(config.MENU_IMAGE)) {
    try {
      return await sock.sendMessage(jid, { image: fs.readFileSync(config.MENU_IMAGE), caption: text }, opts)
    } catch (e) {
      console.error('menu picture failed, sending text:', e.message)
    }
  }
  return sock.sendMessage(jid, { text }, opts)
}

// a few words about a command for the menu
const short = (c) => {
  const d = (c.short || c.desc || '').split(/ \(|\. |: | — /)[0]
  return d.length > 48 ? d.slice(0, 46).trimEnd() + '…' : d
}

// the menu text, also sent automatically when Shadow is linked or comes back online
export function buildMenu({ name = 'User', mode = config.MODE, header = '' } = {}) {
  const p = config.PREFIX
  const ORDER = ['general', 'owner', 'system', 'multi-user', 'group', 'protection', 'media', 'tools', 'ai', 'fun']
  const cats = {}
  for (const c of commandList) if (!c.hidden) (cats[c.category] ||= []).push(c)
  const sorted = Object.entries(cats).sort(([a], [b]) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99))
  const now = new Date().toLocaleString('en-GB', { timeZone: config.TIMEZONE })
  let t = header ? header + '\n\n' : ''
  t += `╭═══ *${config.BOT_NAME.toUpperCase()}* ═══⊷\n`
  t += `┃ 👤 User: ${name}\n┃ 🔣 Prefix: ${p}\n┃ ⏱️ Uptime: ${uptime()}\n┃ 🕒 ${now}\n┃ 📦 Commands: ${commandList.filter((c) => !c.hidden).length}\n`
  t += `┃ 🌐 Mode: ${mode}\n╰═══════════════⊷\n`
  for (const [cat, list] of sorted) {
    t += `\n╭─❏ *${cat.toUpperCase()}*\n`
    for (const c of list) t += `│ ${p}${c.name}${c.usage ? ' ' + c.usage : ''}\n│   _${short(c)}_\n`
    t += '╰─────────────\n'
  }
  return t
}

export const commands = [
  {
    name: 'menu', aliases: ['help', 'list'], category: 'general', desc: 'Show all commands',
    async run(ctx) {
      const p = config.PREFIX
      let t = buildMenu({ name: ctx.pushName, mode: ctx.mode })
      t += `\nType ${p}help <command> for details.`
      if (ctx.args[0]) {
        const c = commandList.find((c) => !c.hidden && (c.name === ctx.args[0] || c.aliases?.includes(ctx.args[0])))
        if (!c) return ctx.reply('No command called ' + ctx.args[0])
        return ctx.reply(`*${p}${c.name}* ${c.usage || ''}\n${c.desc}${c.aliases?.length ? `\nAlso: ${c.aliases.map((a) => p + a).join(', ')}` : ''}`)
      }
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
