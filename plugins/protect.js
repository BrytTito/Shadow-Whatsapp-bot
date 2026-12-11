// Group protection: anti-link, warnings, welcome and goodbye messages.
import config from '../config.js'
import db from '../lib/db.js'

const G = { category: 'protection', group: true, admin: true }
const at = (jid) => '@' + jid.split('@')[0]
const LINK = /(chat\.whatsapp\.com\/[A-Za-z0-9]+|whatsapp\.com\/channel\/|https?:\/\/\S+|www\.\S+|\b[a-z0-9-]+\.(com|net|org|xyz|me|io|ly|gg|link)\b\S*)/i

// adds a warning; kicks at the limit. Returns a message to send.
async function warn(ctx, target, reason) {
  const g = db.group(ctx.chat)
  g.warns[target] = (g.warns[target] || 0) + 1
  db.save()
  const n = g.warns[target]
  if (n >= config.WARN_LIMIT) {
    delete g.warns[target]; db.save()
    if (await ctx.isBotAdmin()) {
      await ctx.sock.groupParticipantsUpdate(ctx.chat, [target], 'remove')
      return { text: `🚫 ${at(target)} reached ${config.WARN_LIMIT} warnings and was removed.`, mentions: [target] }
    }
    return { text: `🚫 ${at(target)} reached the warning limit, but I'm not an admin so I can't remove them.`, mentions: [target] }
  }
  return { text: `⚠️ ${at(target)} warned (${n}/${config.WARN_LIMIT})${reason ? `\nReason: ${reason}` : ''}`, mentions: [target] }
}

export async function watch(ctx) {
  if (!ctx.isGroup || ctx.fromMe || !ctx.body) return false
  const g = db.group(ctx.chat)
  if (g.antilink === 'off' || !LINK.test(ctx.body)) return false
  if (ctx.isOwner || (await ctx.isAdmin())) return false // admins can post links
  if (!(await ctx.isBotAdmin())) return false
  // allow this group's own invite link
  const own = await ctx.sock.groupInviteCode(ctx.chat).catch(() => null)
  if (own && ctx.body.includes(own)) return false

  await ctx.sock.sendMessage(ctx.chat, { delete: ctx.msg.key })
  if (g.antilink === 'kick') {
    await ctx.sock.groupParticipantsUpdate(ctx.chat, [ctx.sender], 'remove')
    await ctx.sock.sendMessage(ctx.chat, { text: `🔗 Links aren't allowed. ${at(ctx.sender)} was removed.`, mentions: [ctx.sender] })
  } else if (g.antilink === 'warn') {
    await ctx.sock.sendMessage(ctx.chat, await warn(ctx, ctx.sender, 'Sent a link'))
  } else {
    await ctx.sock.sendMessage(ctx.chat, { text: `🔗 Links aren't allowed here, ${at(ctx.sender)}.`, mentions: [ctx.sender] })
  }
  return true
}

const onOff = (key, label) => ({
  ...G,
  usage: 'on|off',
  run(ctx) {
    const g = db.group(ctx.chat)
    const v = ctx.args[0]?.toLowerCase()
    if (!['on', 'off'].includes(v)) return ctx.reply(`${label} is *${g[key] ? 'on' : 'off'}*. Use ${config.PREFIX}${ctx.command} on / off`)
    g[key] = v === 'on'; db.save()
    return ctx.reply(`✅ ${label} turned *${v}*.`)
  },
})

const setText = (key, label) => ({
  ...G,
  usage: 'text',
  run(ctx) {
    if (!ctx.text) return ctx.reply(`Write the ${label} message. You can use @user, @group, @count and @desc.`)
    db.group(ctx.chat)[key] = ctx.text; db.save()
    return ctx.reply(`✅ ${label} message saved.`)
  },
})

export const commands = [
  {
    name: 'antilink', usage: 'off|delete|warn|kick', desc: 'Block links from non-admins', ...G,
    run(ctx) {
      const g = db.group(ctx.chat)
      const v = ctx.args[0]?.toLowerCase()
      if (!['off', 'delete', 'warn', 'kick'].includes(v)) return ctx.reply(`Anti-link is *${g.antilink}*.\nUse ${config.PREFIX}antilink off / delete / warn / kick`)
      g.antilink = v; db.save()
      return ctx.reply(`✅ Anti-link set to *${v}*.${v !== 'off' ? ' Make sure I am an admin.' : ''}`)
    },
  },
  {
    name: 'warn', usage: '@user [reason]', desc: `Warn someone (removed at ${config.WARN_LIMIT})`, ...G,
    async run(ctx) {
      const [t] = ctx.targets()
      if (!t) return ctx.reply('Tag or reply to the person to warn.')
      const reason = ctx.text.replace(/@\d+/g, '').trim()
      return ctx.reply(await warn(ctx, t, reason))
    },
  },
  {
    name: 'resetwarn', usage: '@user', desc: "Clear someone's warnings", ...G,
    run(ctx) {
      const [t] = ctx.targets()
      if (!t) return ctx.reply('Tag or reply to the person.')
      delete db.group(ctx.chat).warns[t]; db.save()
      return ctx.reply({ text: `✅ Warnings cleared for ${at(t)}.`, mentions: [t] })
    },
  },
  {
    name: 'warns', desc: 'List warnings in this group', category: 'protection', group: true,
    run(ctx) {
      const w = Object.entries(db.group(ctx.chat).warns)
      if (!w.length) return ctx.reply('Nobody has warnings. 😇')
      return ctx.reply({ text: '⚠️ Warnings:\n' + w.map(([j, n]) => `${at(j)}: ${n}/${config.WARN_LIMIT}`).join('\n'), mentions: w.map(([j]) => j) })
    },
  },
  { name: 'welcome', desc: 'Greet new members', ...onOff('welcome', 'Welcome') },
  { name: 'goodbye', desc: 'Say bye when members leave', ...onOff('goodbye', 'Goodbye') },
  { name: 'setwelcome', desc: 'Set the welcome message', ...setText('welcomeText', 'Welcome') },
  { name: 'setgoodbye', desc: 'Set the goodbye message', ...setText('goodbyeText', 'Goodbye') },
]
