// Group management: kick, add, promote, demote, tagall, hidetag, open/close, link, info.
const G = { category: 'group', group: true }
const ADMIN = { ...G, admin: true, botAdmin: true }
const at = (jid) => '@' + jid.split('@')[0]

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
]
