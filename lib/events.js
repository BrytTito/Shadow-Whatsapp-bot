// Group events: bans, rules, welcome and goodbye messages.
import mainDb from './db.js'
import { groupMeta } from './context.js'

const fill = (tpl, vars) => tpl.replace(/@(\w+)/g, (m, k) => (k in vars ? vars[k] : m))
const at = (jid) => '@' + jid.split('@')[0]
// a comparable token: 233241234567 from "233241234567@s.whatsapp.net" or "233241234567:4@lid"
const token = (jid) => (jid ? String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') : '')
const idsOf = (p) => (typeof p === 'string' ? [p] : [p.id, p.lid, p.phoneNumber].filter(Boolean))
// prefer the phone-number id so the kick also works on older WhatsApp versions
const jidOf = (p) => (typeof p === 'string' ? p : p.phoneNumber || p.id)

export async function onParticipants(sock, { id, participants, action }) {
  const db = sock.shadow?.db || mainDb
  const g = db.group(id)

  let meta = null
  const metaNow = async () => (meta ||= await groupMeta(sock, id, true))

  // 1. banned people who found a way back in are removed again
  const bans = new Set((g.bans || []).map(token).filter(Boolean))
  const banned = participants.filter((p) => idsOf(p).some((j) => bans.has(token(j))))
  if (action === 'add' && banned.length) {
    const jids = banned.map(jidOf).filter(Boolean)
    await sock.groupParticipantsUpdate(id, jids, 'remove')
      .then(() => sock.sendMessage(id, {
        text: `🚫 Removed ${jids.map(at).join(', ')} — banned from this group.`,
        mentions: jids,
      }))
      .catch((e) => console.error('could not remove banned member:', e.message))
  }

  const welcome = action === 'add' ? participants.filter((p) => !banned.includes(p)) : []
  const leaving = action === 'remove' ? participants : []

  // 2. a private copy of the rules for everyone new
  if (welcome.length && g.rules) {
    const subject = (await metaNow())?.subject || 'this group'
    const text = `📜 *Rules — ${subject}*\n\n${g.rules}\n\n_Please follow them so you are not removed._`
    for (const p of welcome) {
      const jid = jidOf(p)
      if (!jid?.endsWith('@s.whatsapp.net')) continue // private ids cannot be messaged reliably
      await sock.sendMessage(jid, { text }).catch(() => {}) // they may have DMs closed
    }
  }

  const add = g.welcome && welcome.length > 0
  const remove = g.goodbye && leaving.length > 0
  if (!add && !remove) return

  const info = await metaNow()
  for (const p of add ? welcome : leaving) {
    const jid = jidOf(p)
    const tag = '@' + jid.split('@')[0]
    const text = fill(add ? g.welcomeText : g.goodbyeText, {
      user: tag,
      group: info.subject,
      count: info.participants.length,
      desc: info.desc || '',
    })
    let pic = null
    if (add) pic = await sock.profilePictureUrl(jid, 'image').catch(() => null)
    const mentions = [jid]
    if (pic) await sock.sendMessage(id, { image: { url: pic }, caption: text, mentions })
    else await sock.sendMessage(id, { text, mentions })
  }
}
