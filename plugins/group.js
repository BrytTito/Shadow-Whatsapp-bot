// Group management: kick, add, promote, demote, tagall, hidetag, open/close, link, info,
// bans, disappearing messages, pinned messages, rules and reports.
import config from '../config.js'
import { findParticipant } from '../lib/context.js'

const G = { category: 'group', group: true }
const ADMIN = { ...G, admin: true, botAdmin: true }
const at = (jid) => '@' + jid.split('@')[0]
// comparable token: the digits of a phone-number id or a hidden (lid) id
const token = (jid) => (jid ? String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') : '')

// every id we know for a target, so a ban also works when WhatsApp hides the number
async function tokensFor(ctx, jid) {
  const out = new Set()
  if (jid.endsWith('@s.whatsapp.net')) out.add(token(jid))
  else {
    const p = findParticipant(await ctx.meta(), [jid])
    for (const id of [p?.phoneNumber, p?.id, p?.lid]) if (id) out.add(token(id))
  }
  if (!out.size) out.add(token(jid))
  out.delete('')
  return [...out]
}

async function act(ctx, action, past) {
  const targets = ctx.targets()
  if (!targets.length) return ctx.reply(`Tag someone, reply to their message, or type their number.`)
  const res = await ctx.sock.groupParticipantsUpdate(ctx.chat, targets, action)
  const ok = res.filter((r) => r.status === '200').map((r) => r.jid)
  const failed = res.length - ok.length
  let t = ok.length ? `✅ ${past}: ${ok.map(at).join(', ')}` : ''
  if (failed) t += `${t ? '\n' : ''}⚠️ ${failed} could not be ${past.toLowerCase()} (check the number or their privacy settings).`
  return ctx.reply({ text: t, mentions: ok })
}

export const commands = [
  { name: 'kick', usage: '@user', desc: 'Remove someone from the group', ...ADMIN, run: (c) => act(c, 'remove', 'Removed') },
  { name: 'add', usage: 'number', desc: 'Add someone by number', ...ADMIN, run: (c) => act(c, 'add', 'Added') },
  { name: 'promote', usage: '@user', desc: 'Make someone an admin', ...ADMIN, run: (c) => act(c, 'promote', 'Promoted') },
  { name: 'demote', usage: '@user', desc: 'Remove someone as admin', ...ADMIN, run: (c) => act(c, 'demote', 'Demoted') },
  {
    name: 'tagall', usage: '[message]', desc: 'Mention everyone in a list', ...G, admin: true,
    async run(ctx) {
      const meta = await ctx.meta()
      const jids = meta.participants.map((p) => p.id)
      const t = `📢 *${ctx.text || 'Attention everyone!'}*\n\n` + jids.map((j) => '➤ ' + at(j)).join('\n')
      return ctx.sock.sendMessage(ctx.chat, { text: t, mentions: jids })
    },
  },
  {
    name: 'hidetag', aliases: ['tag'], usage: 'message', desc: 'Mention everyone without showing the list', ...G, admin: true,
    async run(ctx) {
      const meta = await ctx.meta()
      const text = ctx.text || ctx.quoted?.text || '📢'
      return ctx.sock.sendMessage(ctx.chat, { text, mentions: meta.participants.map((p) => p.id) })
    },
  },
  {
    name: 'close', aliases: ['mute'], desc: 'Only admins can send messages', ...ADMIN,
    async run(ctx) { await ctx.sock.groupSettingUpdate(ctx.chat, 'announcement'); return ctx.reply('🔒 Group closed: only admins can send messages.') },
  },
  {
    name: 'open', aliases: ['unmute'], desc: 'Everyone can send messages', ...ADMIN,
    async run(ctx) { await ctx.sock.groupSettingUpdate(ctx.chat, 'not_announcement'); return ctx.reply('🔓 Group open: everyone can send messages.') },
  },
  {
    name: 'link', desc: "Get the group's invite link", ...G, botAdmin: true,
    async run(ctx) { return ctx.reply('🔗 https://chat.whatsapp.com/' + (await ctx.sock.groupInviteCode(ctx.chat))) },
  },
  {
    name: 'revoke', desc: 'Reset the invite link', ...ADMIN,
    async run(ctx) { return ctx.reply('♻️ New link: https://chat.whatsapp.com/' + (await ctx.sock.groupRevokeInvite(ctx.chat))) },
  },
  {
    name: 'setname', usage: 'new name', desc: 'Change the group name', ...ADMIN,
    async run(ctx) {
      if (!ctx.text) return ctx.reply('Give the new name.')
      await ctx.sock.groupUpdateSubject(ctx.chat, ctx.text); return ctx.reply('✅ Name changed.')
    },
  },
  {
    name: 'setdesc', usage: 'text', desc: 'Change the group description', ...ADMIN,
    async run(ctx) {
      await ctx.sock.groupUpdateDescription(ctx.chat, ctx.text || ''); return ctx.reply('✅ Description updated.')
    },
  },
  {
    name: 'ginfo', aliases: ['groupinfo'], desc: 'Show group details', ...G,
    async run(ctx) {
      const m = await ctx.meta(true)
      const admins = m.participants.filter((p) => p.admin)
      const created = m.creation ? new Date(m.creation * 1000).toDateString() : 'unknown'
      return ctx.reply({
        text: `👥 *${m.subject}*\n👤 Members: ${m.participants.length}\n🛡️ Admins: ${admins.map((a) => at(a.id)).join(', ')}\n📅 Created: ${created}\n🔒 ${m.announce ? 'Only admins can send' : 'Everyone can send'}\n\n${m.desc || ''}`,
        mentions: admins.map((a) => a.id),
      })
    },
  },
  {
    name: 'admins', desc: 'Mention the group admins', ...G,
    async run(ctx) {
      const m = await ctx.meta()
      const admins = m.participants.filter((p) => p.admin).map((p) => p.id)
      return ctx.reply({ text: '🛡️ Admins:\n' + admins.map(at).join('\n'), mentions: admins })
    },
  },
  {
    name: 'leave', desc: 'Make Shadow leave this group', ...G, owner: true,
    async run(ctx) { await ctx.reply('👋 Bye!'); return ctx.sock.groupLeave(ctx.chat) },
  },
  {
    name: 'ban', usage: '@user [reason]', desc: 'Ban someone (removed now, and again if they rejoin)', ...ADMIN,
    async run(ctx) {
      const targets = ctx.targets()
      if (!targets.length) return ctx.reply('Tag someone, reply to their message, or type their number.')
      const g = ctx.db.group(ctx.chat)
      const reason = ctx.text.replace(/@\d+/g, '').trim()
      const added = new Set()
      for (const t of targets) {
        for (const n of await tokensFor(ctx, t)) {
          if (!g.bans.includes(n)) { g.bans.push(n); added.add(n) }
        }
      }
      ctx.db.save()
      const res = await ctx.sock.groupParticipantsUpdate(ctx.chat, targets, 'remove').catch(() => [])
      const removed = res.filter((r) => r.status === '200').length
      return ctx.reply({
        text: `🚫 Banned ${targets.map(at).join(', ')}${reason ? ` (_${reason}_)` : ''}.\n` +
          (removed ? 'Removed from the group now.' : "I couldn't remove them now — make me an admin.") +
          '\nThey will be removed again if they rejoin.',
        mentions: targets,
      })
    },
  },
  {
    name: 'unban', usage: '@user', desc: 'Let a banned person rejoin', ...ADMIN,
    async run(ctx) {
      const targets = ctx.targets()
      if (!targets.length) return ctx.reply('Tag them, reply to their message, or type their number.')
      const g = ctx.db.group(ctx.chat)
      const gone = new Set()
      for (const t of targets) {
        for (const n of await tokensFor(ctx, t)) {
          const i = g.bans.indexOf(n)
          if (i >= 0) { g.bans.splice(i, 1); gone.add(n) }
        }
      }
      ctx.db.save()
      if (!gone.size) return ctx.reply('That person was not banned.')
      return ctx.reply({ text: `✅ Unbanned ${targets.map(at).join(', ')}.`, mentions: targets })
    },
  },
  {
    name: 'banlist', desc: 'Show everyone banned from this group', ...G,
    run(ctx) {
      const bans = ctx.db.group(ctx.chat).bans || []
      if (!bans.length) return ctx.reply('Nobody is banned. 🕊️')
      return ctx.reply('🚫 *Banned here*\n' + bans.map((n) => '+ ' + n).join('\n'))
    },
  },
  {
    name: 'ephemeral', aliases: ['disappear'], usage: 'off|24h|7d|90d', desc: 'Turn disappearing messages on or off', ...ADMIN,
    async run(ctx) {
      const TIMES = { off: 0, '24h': 86400, '7d': 604800, '90d': 7776000 }
      const v = (ctx.args[0] || '').toLowerCase()
      if (!(v in TIMES)) return ctx.reply(`Use ${config.PREFIX}ephemeral off / 24h / 7d / 90d`)
      await ctx.sock.groupToggleEphemeral(ctx.chat, TIMES[v])
      return ctx.reply(v === 'off' ? '✅ Disappearing messages turned off.' : `✅ New messages disappear after *${v}*.`)
    },
  },
  {
    name: 'pin', usage: '(reply to a message)', desc: 'Pin a message in this group for 24 hours', ...ADMIN,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to the message you want to pin.')
      const key = { remoteJid: ctx.chat, id: ctx.quoted.id, participant: ctx.quoted.sender, fromMe: false }
      await ctx.sock.sendMessage(ctx.chat, { pin: key, type: 1, time: 86400 })
      return ctx.reply('📌 Pinned for 24 hours.')
    },
  },
  {
    name: 'unpin', usage: '(reply to the pinned message)', desc: 'Remove a pinned message', ...ADMIN,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to the pinned message.')
      const key = { remoteJid: ctx.chat, id: ctx.quoted.id, participant: ctx.quoted.sender, fromMe: false }
      await ctx.sock.sendMessage(ctx.chat, { pin: key, type: 2, time: 86400 })
      return ctx.reply('📌 Unpinned.')
    },
  },
  {
    name: 'rules', desc: "Show this group's rules", ...G,
    run(ctx) {
      const rules = ctx.db.group(ctx.chat).rules
      return ctx.reply(rules ? `📜 *Rules*\n${rules}` : `No rules set yet. Admins can add them with ${config.PREFIX}setrules`)
    },
  },
  {
    name: 'setrules', usage: 'text | off', desc: 'Rules new members get in a private message', ...G, admin: true,
    run(ctx) {
      const g = ctx.db.group(ctx.chat)
      const text = ctx.text.trim()
      if (!text) return ctx.reply(`Write the rules, or use ${config.PREFIX}setrules off to remove them.`)
      if (['off', 'clear', 'none'].includes(text.toLowerCase())) {
        g.rules = ''; ctx.db.save()
        return ctx.reply('🗑️ Rules removed. New members no longer get a private message.')
      }
      g.rules = text; ctx.db.save()
      return ctx.reply('✅ Rules saved. New members get them in a private message.')
    },
  },
  {
    name: 'report', usage: '(reply to a message)', desc: 'Send a reported message to the admins privately', ...G,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to the message you want to report.')
      const meta = await ctx.meta()
      const botNums = [ctx.sock.user?.id, ctx.sock.user?.lid]
        .filter(Boolean).map((j) => String(j).split(':')[0].split('@')[0])
      const admins = meta.participants
        .filter((p) => p.admin)
        .map((p) => p.phoneNumber || p.id)
        .filter((j) => j?.endsWith('@s.whatsapp.net'))
      const owners = config.OWNER_NUMBER.map((n) => n + '@s.whatsapp.net')
      const to = [...new Set([...admins, ...owners])].filter((j) => {
        const num = j.split('@')[0]
        return num !== ctx.senderNumber && !botNums.includes(num)
      })
      if (!to.length) return ctx.reply('I could not find an admin to send this to.')
      const who = ctx.senderNumber ? '+' + ctx.senderNumber : at(ctx.sender)
      const text = `🚨 *Report from ${meta.subject || 'a group'}*\n👤 ${who}` +
        `${ctx.text ? `\n💬 ${ctx.text}` : ''}\n\n> ${(ctx.quoted.text || '(media)').slice(0, 500)}`
      const forward = {
        key: { remoteJid: ctx.chat, id: ctx.quoted.id, participant: ctx.quoted.sender, fromMe: false },
        message: ctx.quoted.raw,
      }
      let ok = 0
      for (const jid of to) {
        try {
          await ctx.sock.sendMessage(jid, { text })
          await ctx.sock.sendMessage(jid, { forward })
          ok++
        } catch { /* they may have DMs closed */ }
      }
      return ctx.reply(`✅ Report sent to ${ok} admin${ok === 1 ? '' : 's'} privately.`)
    },
  },
]
