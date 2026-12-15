// .autosave: send the owner a private copy of every status people post.
// .save <number>: send the owner the statuses one person has up right now.
//
// Nothing is kept on the server, because a busy number would fill it. The media is downloaded
// and uploaded again, so the copy in the chat stays after the status itself expires.
import { downloadMediaMessage, getContentType } from 'baileys'
import config from '../config.js'
import { unwrap, textOf } from './context.js'

const KIND = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio' }
const DAY = 24 * 60 * 60_000
const MAX_BYTES = 25 * 1024 * 1024 // bigger files are forwarded instead, to keep memory low
const MAX_WAITING = 100
export const timing = { gap: 2_000, download: 60_000 } // tests make these short

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const seen = new Set() // account + status id, so a repeated delivery is saved once

// One status at a time across every number: low memory, and no burst of messages.
let queue = Promise.resolve()
let waiting = 0

// where this account's copies go: the main owner, or a linked number's own chat
function ownerChat(sock, account) {
  const own = String(sock.user?.id || '').split('@')[0].split(':')[0]
  const n = (account.isMain ? config.OWNER_NUMBER[0] : account.owners?.[0]) || own
  return n ? n + '@s.whatsapp.net' : null
}

const fetchMedia = (sock, msg, message) => Promise.race([
  downloadMediaMessage({ key: msg.key, message }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage }),
  new Promise((_, no) => { setTimeout(() => no(new Error('download timed out')), timing.download).unref?.() }),
])

// the useful parts of a status, or null for reactions, delete notices and encryption messages
function parse(msg) {
  if (msg?.key?.remoteJid !== 'status@broadcast' || msg.key.fromMe || !msg.message) return null
  const posted = Number(msg.messageTimestamp || 0) * 1000 || Date.now()
  if (Date.now() - posted > DAY) return null
  const message = unwrap(msg.message)
  const type = getContentType(message)
  const kind = KIND[type]
  const text = textOf(message)
  if (!kind && !(['conversation', 'extendedTextMessage'].includes(type) && text)) return null
  return { msg, message, node: message[type], kind, text, posted }
}

const bare = (j) => String(j || '').split('@')[0].split(':')[0]

// the poster's phone number; WhatsApp often hides it behind a "lid" id
async function numberOf(sock, msg) {
  const ids = [msg.key.participantAlt, msg.key.participant, msg.participant].filter(Boolean)
  const pn = ids.find((j) => j.endsWith('@s.whatsapp.net'))
  if (pn) return bare(pn)
  const lid = ids.find((j) => j.endsWith('@lid'))
  const found = lid && await sock.signalRepository?.lidMapping?.getPNForLID(lid).catch(() => null)
  return found ? bare(found) : ''
}

// Statuses from the last 24 hours, in memory only, so .save <number> can find them. Only the
// WhatsApp message is held here, not the photo or video itself.
const recent = new Map() // account id -> Map(status id -> parsed status)
const MAX_RECENT = 300

export function noteStatus(account, msg) {
  if (msg?.key?.remoteJid !== 'status@broadcast') return
  if (!recent.has(account.id)) recent.set(account.id, new Map())
  const mine = recent.get(account.id)
  const proto = msg.message?.protocolMessage
  if (proto?.type === 0 && proto.key?.id) { mine.delete(proto.key.id); return } // they removed it
  const st = parse(msg)
  if (!st || mine.has(msg.key.id)) return
  mine.set(msg.key.id, st)
  for (const [id, x] of mine) if (Date.now() - x.posted > DAY) mine.delete(id)
  while (mine.size > MAX_RECENT) mine.delete(mine.keys().next().value)
}

/** The statuses this account has seen from one phone number in the last 24 hours, oldest first. */
export async function statusesOf(sock, account, number) {
  const out = []
  for (const st of recent.get(account.id)?.values() || []) {
    if (Date.now() - st.posted <= DAY && await numberOf(sock, st.msg) === number) out.push(st)
  }
  return out.sort((a, b) => a.posted - b.posted)
}

function enqueue(sock, account, to, st, download, wanted = () => true) {
  waiting++
  const job = queue.then(async () => {
    if (!wanted()) return false
    const number = await numberOf(sock, st.msg)
    const who = [st.msg.pushName, number && `+${number}`].filter(Boolean).join(' · ') || 'Unknown'
    const when = new Date(st.posted).toLocaleString('en-GB', { timeZone: config.TIMEZONE })
    const caption = `📥 *Status saved*\n👤 ${who}\n🕒 ${when}${st.text ? `\n\n${st.text}` : ''}`
    await deliver(sock, to, { ...st, caption, download })
    await sleep(timing.gap)
    return true
  }).catch((e) => {
    console.error(`[status] could not save one on ${account.id}: ${e.message}`)
    return false
  }).finally(() => { waiting-- })
  queue = job
  return job
}

/** Queue a copy of one new status when .autosave is on. Resolves to true when it was sent. */
export async function saveStatus(sock, account, msg, download = fetchMedia) {
  const on = () => { const s = account.db.settings(); return !!s.autosave && !s.botOff }
  const st = on() && parse(msg)
  const to = st && ownerChat(sock, account)
  if (!to) return false
  const id = `${account.id}/${msg.key.id}`
  if (seen.has(id)) return false
  if (waiting >= MAX_WAITING) {
    console.error(`[status] too many waiting on ${account.id}, skipped one`)
    return false
  }
  seen.add(id)
  if (seen.size > 2000) seen.delete(seen.values().next().value)
  return enqueue(sock, account, to, st, download, on)
}

/** Send these statuses to the account's owner. Returns how many arrived. */
export async function sendStatuses(sock, account, list, download = fetchMedia) {
  const to = ownerChat(sock, account)
  if (!to) return 0
  const done = await Promise.all(list.map((st) => enqueue(sock, account, to, st, download)))
  return done.filter(Boolean).length
}

async function deliver(sock, to, { msg, message, node, kind, caption, download }) {
  if (!kind) return sock.sendMessage(to, { text: caption })
  let buf = null
  if (Number(node.fileLength || 0) <= MAX_BYTES) {
    buf = await download(sock, msg, message).catch((e) => { console.error(`[status] ${e.message}, forwarding instead`); return null })
  }
  if (!buf?.length || kind === 'audio') await sock.sendMessage(to, { text: caption }) // no caption on these
  if (!buf?.length) return sock.sendMessage(to, { forward: { key: msg.key, message } })
  if (kind === 'audio') return sock.sendMessage(to, { audio: buf, mimetype: node.mimetype || 'audio/ogg; codecs=opus', ptt: !!node.ptt })
  return sock.sendMessage(to, { [kind]: buf, caption, mimetype: node.mimetype || undefined })
}
