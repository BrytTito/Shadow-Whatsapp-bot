// Menu, ping, alive, owner, mode.
import os from 'node:os'
import config from '../config.js'
import db from '../lib/db.js'
import { commandList } from '../lib/handler.js'

const started = Date.now()
const uptime = () => {
  let s = Math.floor((Date.now() - started) / 1000)
  const d = Math.floor(s / 86400); s %= 86400
  const h = Math.floor(s / 3600); s %= 3600
  const m = Math.floor(s / 60)
  return `${d ? d + 'd ' : ''}${h}h ${m}m`
}

export const commands = [
  {
    name: 'menu', aliases: ['help', 'list'], category: 'general', desc: 'Show all commands',
    async run(ctx) {
      const p = config.PREFIX
      const cats = {}
      for (const c of commandList) (cats[c.category] ||= []).push(c)
      const now = new Date().toLocaleString('en-GB', { timeZone: config.TIMEZONE })
      let t = `╭═══ *${config.BOT_NAME.toUpperCase()}* ═══⊷\n`
      t += `┃ 👤 User: ${ctx.pushName}\n┃ 🔣 Prefix: ${p}\n┃ ⏱️ Uptime: ${uptime()}\n┃ 🕒 ${now}\n┃ 📦 Commands: ${commandList.length}\n`
      t += `┃ 🌐 Mode: ${db.settings().mode || config.MODE}\n╰═══════════════⊷\n`
      for (const [cat, list] of Object.entries(cats)) {
        t += `\n╭─❏ *${cat.toUpperCase()}*\n`
        for (const c of list) t += `│ ${p}${c.name}${c.usage ? ' ' + c.usage : ''}\n`
        t += '╰─────────────\n'
      }
      t += `\nType ${p}help <command> for details.`
      if (ctx.args[0]) {
        const c = commandList.find((c) => c.name === ctx.args[0] || c.aliases?.includes(ctx.args[0]))
        if (!c) return ctx.reply('No command called ' + ctx.args[0])
        return ctx.reply(`*${p}${c.name}* ${c.usage || ''}\n${c.desc}${c.aliases?.length ? `\nAlso: ${c.aliases.map((a) => p + a).join(', ')}` : ''}`)
      }
      return ctx.reply(t)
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
      if (!['public', 'private'].includes(m)) return ctx.reply(`Mode is *${db.settings().mode || config.MODE}*. Use ${config.PREFIX}mode public or private`)
      db.settings().mode = m; db.save()
      return ctx.reply(`✅ Mode set to *${m}*.`)
    },
  },
]
