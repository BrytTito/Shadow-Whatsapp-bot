// Welcome / goodbye messages when people join or leave a group.
import mainDb from './db.js'
import { groupMeta } from './context.js'

const fill = (tpl, vars) => tpl.replace(/@(\w+)/g, (m, k) => (k in vars ? vars[k] : m))

export async function onParticipants(sock, { id, participants, action }) {
  const db = sock.shadow?.db || mainDb
  const g = db.group(id)
  const add = action === 'add' && g.welcome
  const remove = action === 'remove' && g.goodbye
  if (!add && !remove) return

  const meta = await groupMeta(sock, id, true)
  for (const p of participants) {
    const jid = typeof p === 'string' ? p : p.phoneNumber || p.id
    const tag = '@' + jid.split('@')[0]
    const text = fill(add ? g.welcomeText : g.goodbyeText, {
      user: tag,
      group: meta.subject,
      count: meta.participants.length,
      desc: meta.desc || '',
    })
    let pic = null
    if (add) pic = await sock.profilePictureUrl(jid, 'image').catch(() => null)
    const mentions = [jid]
    if (pic) await sock.sendMessage(id, { image: { url: pic }, caption: text, mentions })
    else await sock.sendMessage(id, { text, mentions })
  }
}
