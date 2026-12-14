// Multi-user: link more WhatsApp numbers to Shadow with a pairing code.
import config from '../config.js'
import { pairNumber, removeSession, sessions, registered } from '../lib/sessions.js'

// only the main owner(s) running this Shadow can pair / unpair numbers
const MAIN = { category: 'multi-user', owner: true }
const mainOnly = (ctx) => {
  if (ctx.shadow.isMain) return true
  ctx.reply('This command only works on the main Shadow number.')
  return false
}
const clean = (a) => (a || '').replace(/\D/g, '')

export const commands = [
  {
    name: 'pair', usage: 'number', short: 'Link another number to Shadow', desc: 'Link another WhatsApp number to Shadow (sends back a pairing code)', ...MAIN,
    async run(ctx) {
      if (!mainOnly(ctx)) return
      const number = clean(ctx.args[0])
      if (!number || number.startsWith('0') || number.length < 10) {
        return ctx.reply(`Use the full number with country code, no + or 0 at the start:\n${config.PREFIX}pair 233241234567`)
      }
      if (number === ctx.sock.user?.id?.split(':')[0]) return ctx.reply('That is this bot\'s own number.')
      await ctx.reply(`⏳ Getting a pairing code for ${number}…`)
      try {
        await pairNumber(number, {
          onCode: (code) => ctx.reply(
            `🔑 Pairing code for *${number}*:\n\n*${code}*\n\nOn that phone: WhatsApp › Linked devices › Link a device › *Link with phone number instead*, then type the code. It expires in about a minute.\n\n⚠️ Only pair numbers whose owners agree: Shadow will be able to read and send messages on that account.`,
          ),
          onLinked: (n) => ctx.reply(`✅ ${n} is linked! Shadow now runs on that number too, in private mode, so only its owner can use it. They can send ${config.PREFIX}menu from their own WhatsApp.`),
          onFail: (reason) => ctx.reply(`❌ Pairing ${number} failed: ${reason}\nSend ${config.PREFIX}pair ${number} to try again.`),
        })
      } catch (e) {
        // already pairing, cooling down after a refusal, or WhatsApp could not be reached
        await ctx.reply(`❌ Could not pair ${number}: ${e?.message || e}`).catch(() => {})
      }
    },
  },
  {
    name: 'unpair', usage: 'number', desc: 'Disconnect a paired number from Shadow', ...MAIN,
    async run(ctx) {
      if (!mainOnly(ctx)) return
      const number = clean(ctx.args[0])
      if (!sessions.has(number) && !registered().some((r) => r.id === number)) return ctx.reply(`${number || 'That number'} is not paired. See ${config.PREFIX}sessions`)
      await removeSession(number, true)
      return ctx.reply(`🔌 ${number} is disconnected and logged out.`)
    },
  },
  {
    name: 'sessions', aliases: ['paired'], desc: 'List every number Shadow is running on', ...MAIN,
    run(ctx) {
      if (!mainOnly(ctx)) return
      const lines = [...sessions.values()].map((s) => {
        const icon = s.status === 'online' ? '🟢' : s.status === 'waiting for code' ? '🟡' : '🔴'
        return `${icon} ${s.isMain ? `${s.number || 'main'} (main)` : s.id} — ${s.status}`
      })
      return ctx.reply(`📱 *Shadow numbers* (${lines.length})\n${lines.join('\n')}`)
    },
  },
]
