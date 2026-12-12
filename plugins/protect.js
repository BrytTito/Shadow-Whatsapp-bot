// Group protection: anti-link, anti-flood, anti-tag, warnings, welcome and goodbye messages.
import config from '../config.js'

const G = { category: 'protection', group: true, admin: true }
const at = (jid) => '@' + jid.split('@')[0]
const LINK = /(chat\.whatsapp\.com\/[A-Za-z0-9]+|whatsapp\.com\/channel\/|https?:\/\/\S+|www\.\S+|\b[a-z0-9-]+\.(com|net|org|xyz|me|io|ly|gg|link)\b\S*)/i

// how many warnings before someone is removed here (.warnlimit overrides WARN_LIMIT)
const limitOf = (g) => {
  const n = Number(g.warnLimit)
  return n >= 1 ? n : config.WARN_LIMIT
}

// adds a warning; kicks at the limit. Returns a message to send.
async function warn(ctx, target, reason) {
  const g = ctx.db.group(ctx.chat)
  const limit = limitOf(g)
  g.warns[target] = (g.warns[target] || 0) + 1
  ctx.db.save()
  const n = g.warns[target]
  if (n >= limit) {
    delete g.warns[target]; ctx.db.save()
    if (await ctx.isBotAdmin()) {
      await ctx.sock.groupParticipantsUpdate(ctx.chat, [target], 'remove')
      return { text: `🚫 ${at(target)} reached ${limit} warnings and was removed.`, mentions: [target] }
    }
    return { text: `🚫 ${at(target)} reached the warning limit, but I'm not an admin so I can't remove them.`, mentions: [target] }
  }
  return { text: `⚠️ ${at(target)} warned (${n}/${limit})${reason ? `\nReason: ${reason}` : ''}`, mentions: [target] }
}

// ---------- anti-flood ----------
const floods = new Map() // "chat|sender" -> recent message times

async function flood(ctx) {
  const cfg = ctx.db.group(ctx.chat).antiflood
  if (!cfg?.on || ctx.isOwner || (await ctx.isAdmin())) return false
  const max = Math.max(2, Number(cfg.max) || 8)
  const seconds = Math.max(2, Number(cfg.seconds) || 10)
  const key = ctx.chat + '|' + ctx.sender
  const now = Date.now()
  const hits = (floods.get(key) || []).filter((t) => now - t < seconds * 1000)
  hits.push(now)
  floods.set(key, hits)
  if (floods.size > 2000) floods.clear() // don't grow forever in busy groups
  if (hits.length <= max) return false

  floods.delete(key)
  if (await ctx.isBotAdmin()) await ctx.sock.sendMessage(ctx.chat, { delete: ctx.msg.key }).catch(() => {})
  await ctx.sock.sendMessage(ctx.chat, await warn(ctx, ctx.sender, `Sent ${hits.length} messages in ${seconds}s`))
  return true
}

// ---------- anti-tag ----------
async function massTag(ctx) {
  const g = ctx.db.group(ctx.chat)
  if (g.antitag === 'off' || !ctx.mentions.length) return false
  if (ctx.isOwner || (await ctx.isAdmin())) return false
  const limit = Math.max(3, Number(g.antitagLimit) || 10)
  if (ctx.mentions.length < limit) return false

  if (await ctx.isBotAdmin()) await ctx.sock.sendMessage(ctx.chat, { delete: ctx.msg.key }).catch(() => {})
  if (g.antitag === 'kick') {
    await ctx.sock.groupParticipantsUpdate(ctx.chat, [ctx.sender], 'remove').catch(() => {})
    await ctx.sock.sendMessage(ctx.chat, {
      text: `🚫 Tagging ${ctx.mentions.length} people at once isn't allowed. ${at(ctx.sender)} was removed.`,
      mentions: [ctx.sender],
    })
  } else if (g.antitag === 'warn') {
    await ctx.sock.sendMessage(ctx.chat, await warn(ctx, ctx.sender, `Tagged ${ctx.mentions.length} people at once`))
  } else {
    await ctx.sock.sendMessage(ctx.chat, {
      text: `🔇 Please don't tag ${ctx.mentions.length} people at once.`,
      mentions: [ctx.sender],
    })
  }
  return true
}

export async function watch(ctx) {
  if (!ctx.isGroup || ctx.fromMe) return false
  if (await flood(ctx)) return true
  if (await massTag(ctx)) return true
  if (!ctx.body) return false

  const g = ctx.db.group(ctx.chat)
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
    const g = ctx.db.group(ctx.chat)
    const v = ctx.args[0]?.toLowerCase()
    if (!['on', 'off'].includes(v)) return ctx.reply(`${label} is *${g[key] ? 'on' : 'off'}*. Use ${config.PREFIX}${ctx.command} on / off`)
    g[key] = v === 'on'; ctx.db.save()
    return ctx.reply(`✅ ${label} turned *${v}*.`)
  },
})

const setText = (key, label) => ({
  ...G,
  usage: 'text',
  run(ctx) {
    if (!ctx.text) return ctx.reply(`Write the ${label} message. You can use @user, @group, @count and @desc.`)
    ctx.db.group(ctx.chat)[key] = ctx.text; ctx.db.save()
    return ctx.reply(`✅ ${label} message saved.`)
  },
})

export const commands = [
  {
    name: 'antilink', usage: 'off|delete|warn|kick', short: 'Block links from non-admins', desc: 'Block links from non-admins', ...G,
    run(ctx) {
      const g = ctx.db.group(ctx.chat)
      const v = ctx.args[0]?.toLowerCase()
      if (!['off', 'delete', 'warn', 'kick'].includes(v)) return ctx.reply(`Anti-link is *${g.antilink}*.\nUse ${config.PREFIX}antilink off / delete / warn / kick`)
      g.antilink = v; ctx.db.save()
      return ctx.reply(`✅ Anti-link set to *${v}*.${v !== 'off' ? ' Make sure I am an admin.' : ''}`)
    },
  },
  {
    name: 'antiflood', usage: 'off | 8 10', desc: 'Warn people who send too many messages too fast', ...G,
    run(ctx) {
      const g = ctx.db.group(ctx.chat)
      const f = g.antiflood || {}
      const v = (ctx.args[0] || '').toLowerCase()
      if (!v) {
        return ctx.reply(f.on
          ? `🌊 Anti-flood is *on*: more than ${f.max} messages in ${f.seconds}s earns a warning.`
          : `🌊 Anti-flood is *off*. Use ${config.PREFIX}antiflood 8 10 to allow 8 messages per 10 seconds.`)
      }
      if (['off', 'stop'].includes(v)) {
        g.antiflood = { ...f, on: false }; ctx.db.save()
        return ctx.reply('✅ Anti-flood turned off.')
      }
      const max = Number(v)
      const seconds = Number(ctx.args[1] ?? 10)
      if (!Number.isInteger(max) || max < 2 || max > 50) {
        return ctx.reply(`Use a message count from 2 to 50, e.g. ${config.PREFIX}antiflood 8 10`)
      }
      if (!Number.isInteger(seconds) || seconds < 2 || seconds > 300) {
        return ctx.reply(`Use a window from 2 to 300 seconds, e.g. ${config.PREFIX}antiflood 8 10`)
      }
      g.antiflood = { on: true, max, seconds }; ctx.db.save()
      return ctx.reply(`✅ Anti-flood on: more than *${max}* messages in *${seconds}s* earns a warning.`)
    },
  },
  {
    name: 'antitag', usage: 'off|delete|warn|kick [limit]', desc: 'Stop people tagging everyone at once', ...G,
    run(ctx) {
      const g = ctx.db.group(ctx.chat)
      const v = (ctx.args[0] || '').toLowerCase()
      if (!['off', 'delete', 'warn', 'kick'].includes(v)) {
        return ctx.reply(`Anti-tag is *${g.antitag}* (limit ${g.antitagLimit} mentions).\n` +
          `Use ${config.PREFIX}antitag off / delete / warn / kick, and optionally a limit like ${config.PREFIX}antitag warn 8`)
      }
      g.antitag = v
      const n = Number(ctx.args[1])
      if (Number.isInteger(n) && n >= 3 && n <= 50) g.antitagLimit = n
      ctx.db.save()
      return ctx.reply(`✅ Anti-tag set to *${v}*${v === 'off' ? '' : ` (${g.antitagLimit}+ mentions)`}.`)
    },
  },
  {
    name: 'warn', usage: '@user [reason]', desc: 'Warn someone (removed at the warning limit)', ...G,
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
      delete ctx.db.group(ctx.chat).warns[t]; ctx.db.save()
      return ctx.reply({ text: `✅ Warnings cleared for ${at(t)}.`, mentions: [t] })
    },
  },
  {
    name: 'warnlimit', usage: 'number|off', desc: 'How many warnings before someone is removed here', ...G,
    run(ctx) {
      const g = ctx.db.group(ctx.chat)
      const v = (ctx.args[0] || '').toLowerCase()
      if (!v) {
        return ctx.reply(`The warning limit here is *${limitOf(g)}*. Use ${config.PREFIX}warnlimit 3, ` +
          `or ${config.PREFIX}warnlimit off for the default (${config.WARN_LIMIT}).`)
      }
      if (['off', 'reset', 'default'].includes(v)) {
        g.warnLimit = 0; ctx.db.save()
        return ctx.reply(`✅ Warning limit back to the default (${config.WARN_LIMIT}).`)
      }
      const n = Number(v)
      if (!Number.isInteger(n) || n < 1 || n > 20) return ctx.reply('Pick a whole number from 1 to 20.')
      g.warnLimit = n; ctx.db.save()
      return ctx.reply(`✅ People are removed after *${n}* warning${n === 1 ? '' : 's'}.`)
    },
  },
  {
    name: 'warns', desc: 'List warnings in this group', category: 'protection', group: true,
    run(ctx) {
      const w = Object.entries(ctx.db.group(ctx.chat).warns)
      const limit = limitOf(ctx.db.group(ctx.chat))
      if (!w.length) return ctx.reply('Nobody has warnings. 😇')
      return ctx.reply({ text: '⚠️ Warnings:\n' + w.map(([j, n]) => `${at(j)}: ${n}/${limit}`).join('\n'), mentions: w.map(([j]) => j) })
    },
  },
  { name: 'welcome', desc: 'Greet new members', ...onOff('welcome', 'Welcome') },
  { name: 'goodbye', desc: 'Say bye when members leave', ...onOff('goodbye', 'Goodbye') },
  { name: 'setwelcome', desc: 'Set the welcome message', ...setText('welcomeText', 'Welcome') },
  { name: 'setgoodbye', desc: 'Set the goodbye message', ...setText('goodbyeText', 'Goodbye') },
]
