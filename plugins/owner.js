// Owner tools: extra owner numbers (sudo) and anti-delete.
import config from '../config.js'
import { findParticipant, digits } from '../lib/context.js'

const O = { category: 'owner', owner: true }

// turn a mention / reply / typed number into a plain phone number
async function numberOf(ctx) {
  const typed = ctx.args.map((a) => a.replace(/\D/g, '')).find((n) => n.length >= 9)
  if (typed) return typed.startsWith('0') ? null : typed
  const [t] = ctx.targets()
  if (!t) return null
  if (digits(t)) return digits(t)
  if (ctx.isGroup) { // a hidden-number (lid) mention: look up their phone number in the group
    const p = findParticipant(await ctx.meta(), [t])
    if (p?.phoneNumber) return digits(p.phoneNumber)
  }
  return null
}

// ---------- anti-delete ----------
const cache = new Map() // message id -> message, for the last few hundred messages
const MAX = 500

export async function watch(ctx) {
  const mode = ctx.db.settings().antidelete || 'off'
  const proto = ctx.message?.protocolMessage
  if (proto && proto.type === 0 && proto.key?.id) { // 0 = REVOKE: someone deleted for everyone
    const original = cache.get(proto.key.id)
    cache.delete(proto.key.id)
    if (mode === 'off' || !original) return true
    const whoJid = ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.sender
    const who = '@' + whoJid.split('@')[0]
    const where = ctx.isGroup ? (await ctx.meta())?.subject || 'a group' : 'a private chat'
    const time = new Date().toLocaleString('en-GB', { timeZone: config.TIMEZONE })
    // send to this account's owner: the main owner, or for a paired account its own number
    const ownerNum = ctx.shadow.isMain ? config.OWNER_NUMBER[0] : ctx.shadow.owners[0]
    const to = mode === 'chat' ? ctx.chat : ownerNum + '@s.whatsapp.net'
    if (mode !== 'chat' && !ownerNum) return true
    await ctx.sock.sendMessage(to, {
      text: `🗑️ *Deleted message*\n👤 ${who}\n💬 ${where}\n🕒 ${time}`,
      mentions: [whoJid],
    })
    await ctx.sock.sendMessage(to, { forward: original }).catch(() => {})
    return true
  }
  if (mode !== 'off' && !ctx.fromMe && ctx.type && ctx.type !== 'protocolMessage' && ctx.type !== 'reactionMessage') {
    cache.set(ctx.msg.key.id, ctx.msg)
    if (cache.size > MAX) cache.delete(cache.keys().next().value)
  }
  return false
}

export const commands = [
  {
    name: 'addsudo', aliases: ['addowner'], usage: 'number | @user', desc: 'Give another number owner powers', ...O,
    async run(ctx) {
      const n = await numberOf(ctx)
      if (!n) return ctx.reply(`Give a full number with country code (e.g. ${config.PREFIX}addsudo 233241234567), or tag / reply to them.`)
      const s = ctx.db.settings(); s.sudo = [...new Set([...(s.sudo || []), n])]; ctx.db.save()
      return ctx.reply(`✅ ${n} is now an owner.`)
    },
  },
  {
    name: 'delsudo', aliases: ['delowner'], usage: 'number | @user', desc: 'Remove an extra owner', ...O,
    async run(ctx) {
      const n = await numberOf(ctx)
      const s = ctx.db.settings()
      if (!n || !(s.sudo || []).includes(n)) return ctx.reply('That number is not an extra owner. See ' + config.PREFIX + 'sudolist')
      s.sudo = s.sudo.filter((x) => x !== n); ctx.db.save()
      return ctx.reply(`🗑️ ${n} is no longer an owner.`)
    },
  },
  {
    name: 'sudolist', aliases: ['owners'], desc: 'List everyone with owner powers', ...O,
    run(ctx) {
      const main = config.OWNER_NUMBER.map((n) => `• ${n} (main, from config.env)`)
      const extra = (ctx.db.settings().sudo || []).map((n) => `• ${n}`)
      return ctx.reply(`👑 *Owners*\n${[...main, ...extra].join('\n') || 'None set'}`)
    },
  },
  {
    name: 'antidelete', usage: 'on|chat|off', short: 'Catch deleted messages', desc: 'Catch messages people delete (on = sent to you privately, chat = re-posted in the same chat)', ...O,
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      if (!['on', 'chat', 'off'].includes(v)) return ctx.reply(`Anti-delete is *${ctx.db.settings().antidelete || 'off'}*.\nUse ${config.PREFIX}antidelete on / chat / off`)
      ctx.db.settings().antidelete = v; ctx.db.save()
      if (v === 'off') cache.clear()
      return ctx.reply(`✅ Anti-delete *${v}*.${v === 'on' ? ' Deleted messages will be sent to your private chat.' : ''}${v !== 'off' ? '\nIt only catches messages sent after it was turned on.' : ''}`)
    },
  },
]
