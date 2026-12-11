// Utilities: AFK, auto-reply filters, delete, poll, quoted info.
import config from '../config.js'

const T = { category: 'tools' }
const at = (jid) => '@' + jid.split('@')[0]
const ago = (t) => {
  const m = Math.floor((Date.now() - t) / 60000)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export async function watch(ctx) {
  if (!ctx.body && !ctx.mentions.length && !ctx.quoted) return false

  // AFK: coming back clears it; mentioning someone AFK gets a notice
  const me = ctx.db.user(ctx.sender)
  if (me.afk && !(ctx.isCmd && ctx.command === 'afk')) {
    const since = ago(me.afk.since)
    delete me.afk; ctx.db.save()
    await ctx.reply(`👋 Welcome back ${ctx.pushName}! You were AFK for ${since}.`)
  }
  const pinged = [...ctx.mentions, ctx.quoted?.sender].filter(Boolean)
  for (const j of new Set(pinged)) {
    const u = ctx.db.raw().users[j]
    if (u?.afk) await ctx.reply({ text: `💤 ${at(j)} is AFK (${ago(u.afk.since)})${u.afk.reason ? `: ${u.afk.reason}` : ''}`, mentions: [j] })
  }

  // filters: auto-replies to exact words in this chat
  if (!ctx.isCmd && ctx.body) {
    const f = ctx.db.group(ctx.chat).filters
    const reply = f[ctx.body.trim().toLowerCase()]
    if (reply) await ctx.reply(reply)
  }
  return false
}

export const commands = [
  {
    name: 'afk', usage: '[reason]', desc: "Tell people you're away", ...T,
    run(ctx) {
      ctx.db.user(ctx.sender).afk = { since: Date.now(), reason: ctx.text }; ctx.db.save()
      return ctx.reply(`💤 You're now AFK${ctx.text ? `: ${ctx.text}` : ''}. Send any message to come back.`)
    },
  },
  {
    name: 'filter', usage: 'word | reply', desc: 'Auto-reply when someone sends a word', ...T,
    async run(ctx) {
      if (ctx.isGroup && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can set filters.')
      const f = ctx.db.group(ctx.chat).filters
      if (!ctx.text) {
        const k = Object.keys(f)
        return ctx.reply(k.length ? '📝 Filters here:\n' + k.map((x) => '• ' + x).join('\n') : `No filters. Add one: ${config.PREFIX}filter hi | Hello there!`)
      }
      const [word, ...rest] = ctx.text.split('|')
      const reply = rest.join('|').trim()
      if (!word.trim() || !reply) return ctx.reply(`Use: ${config.PREFIX}filter word | reply`)
      f[word.trim().toLowerCase()] = reply; ctx.db.save()
      return ctx.reply(`✅ I'll reply to "${word.trim()}".`)
    },
  },
  {
    name: 'stop', usage: 'word', desc: 'Remove an auto-reply filter', ...T,
    async run(ctx) {
      if (ctx.isGroup && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can remove filters.')
      const f = ctx.db.group(ctx.chat).filters
      const k = ctx.text.toLowerCase()
      if (!f[k]) return ctx.reply('No filter called that.')
      delete f[k]; ctx.db.save()
      return ctx.reply(`🗑️ Filter "${k}" removed.`)
    },
  },
  {
    name: 'del', aliases: ['delete'], usage: '(reply to message)', desc: "Delete a message (Shadow's own, or anyone's if admin)", ...T,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to the message to delete.')
      const mine = [ctx.sock.user?.id, ctx.sock.user?.lid].filter(Boolean).map((j) => j.split(':')[0].split('@')[0])
      const quotedIsMine = mine.includes(String(ctx.quoted.sender || '').split(':')[0].split('@')[0])
      if (!quotedIsMine) {
        if (!ctx.isGroup) return ctx.reply('I can only delete my own messages here.')
        if (!ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can delete other people\'s messages.')
        if (!(await ctx.isBotAdmin())) return ctx.reply('Make me an admin first.')
      }
      return ctx.sock.sendMessage(ctx.chat, {
        delete: { remoteJid: ctx.chat, id: ctx.quoted.id, participant: ctx.quoted.sender, fromMe: quotedIsMine },
      })
    },
  },
  {
    name: 'poll', usage: 'question | option1 | option2 …', desc: 'Create a poll', ...T,
    run(ctx) {
      const [name, ...values] = ctx.text.split('|').map((s) => s.trim()).filter(Boolean)
      if (!name || values.length < 2) return ctx.reply(`Use: ${config.PREFIX}poll Best food? | Jollof | Waakye | Banku`)
      return ctx.sock.sendMessage(ctx.chat, { poll: { name, values: values.slice(0, 12), selectableCount: 1 } })
    },
  },
  {
    name: 'jid', desc: 'Show the ID of this chat (or of who you reply to)', ...T,
    run: (ctx) => ctx.reply(ctx.quoted?.sender || ctx.chat),
  },
]
