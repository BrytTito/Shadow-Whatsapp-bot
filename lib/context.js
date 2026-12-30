// Turns a raw WhatsApp message into an easy "ctx" object that commands use.
import { getContentType, jidNormalizedUser, downloadMediaMessage } from 'baileys'
import config from '../config.js'
import mainDb from './db.js'

const groupCache = new Map() // jid -> { meta, at }
const lidCache = new Map() // owner number -> { lid, at }

async function ownerLid(sock, number) {
  const hit = lidCache.get(number)
  if (hit && (hit.lid || Date.now() - hit.at < 5 * 60_000)) return hit.lid
  const lid = await sock.signalRepository?.lidMapping?.getLIDForPN(number + '@s.whatsapp.net').catch(() => null)
  const v = lid ? jidNormalizedUser(lid) : null
  lidCache.set(number, { lid: v, at: Date.now() }) // a miss is tried again after 5 minutes
  return v
}

export async function groupMeta(sock, jid, fresh = false) {
  const hit = groupCache.get(jid)
  if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.meta
  const meta = await sock.groupMetadata(jid)
  groupCache.set(jid, { meta, at: Date.now() })
  return meta
}
export const forgetGroup = (jid) => groupCache.delete(jid)

const norm = (j) => (j ? jidNormalizedUser(j) : '')
export const digits = (j) => (j && j.endsWith('@s.whatsapp.net') ? j.split('@')[0].split(':')[0] : '')

// every id a participant can be known by (phone-number id and/or lid)
export const idsOf = (p) => [p.id, p.lid, p.phoneNumber].filter(Boolean).map(norm)

export function findParticipant(meta, ids) {
  const want = new Set(ids.filter(Boolean).map(norm))
  return meta.participants.find((p) => idsOf(p).some((i) => want.has(i)))
}

// unwrap ephemeral / view-once wrappers
export function unwrap(message) {
  let m = message
  for (let i = 0; i < 5 && m; i++) {
    const t = getContentType(m)
    if (['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage'].includes(t)) {
      m = m[t].message
    } else break
  }
  return m
}

export function textOf(m) {
  if (!m) return ''
  const t = getContentType(m)
  const c = m[t]
  if (typeof c === 'string') return c
  return c?.text || c?.caption || c?.selectedButtonId || c?.singleSelectReply?.selectedRowId || ''
}

export async function buildContext(sock, msg) {
  const message = unwrap(msg.message)
  const type = getContentType(message)
  const chat = msg.key.remoteJid
  const isGroup = chat.endsWith('@g.us')
  const fromMe = !!msg.key.fromMe

  // the sender, in every format we can find
  const senderIds = fromMe
    ? [sock.user?.id, sock.user?.lid]
    : isGroup
      ? [msg.key.participant, msg.key.participantAlt]
      : [chat, msg.key.remoteJidAlt]
  const sender = norm(senderIds.find(Boolean))
  let senderNumber = senderIds.map(norm).map(digits).find(Boolean) || ''
  // newer WhatsApp often hides the number behind a "lid" id: ask Baileys for the real number
  if (!senderNumber) {
    for (const id of senderIds.filter((j) => j && j.endsWith('@lid'))) {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID(id).catch(() => null)
      if (digits(norm(pn || ''))) { senderNumber = digits(norm(pn)); break }
    }
  }

  const body = textOf(message)
  const prefix = config.PREFIX
  // Commands use PREFIX (default '.'); a leading '/command' also works, so /help,
  // /reset, /voice on|off and /ask work without changing the configured prefix.
  const slashCmd = body.startsWith('/') && !body.startsWith(config.PREFIX) && /^\/[a-z0-9_-]+(?:\s|$)/i.test(body)
  const usedPrefix = body.startsWith(prefix) ? prefix : slashCmd ? '/' : ''
  const isCmd = !!body && !!usedPrefix
  const [rawCmd, ...args] = isCmd ? body.slice(usedPrefix.length).trim().split(/\s+/) : ['']
  const command = (rawCmd || '').toLowerCase()
  const text = isCmd ? body.slice(usedPrefix.length).trim().slice(rawCmd.length).trim() : body

  const contextInfo = message?.[type]?.contextInfo || {}
  const quotedMessage = contextInfo.quotedMessage ? unwrap(contextInfo.quotedMessage) : null
  const quoted = quotedMessage
    ? {
        message: quotedMessage,
        type: getContentType(quotedMessage),
        sender: contextInfo.participant,
        id: contextInfo.stanzaId,
        text: textOf(quotedMessage),
        raw: contextInfo.quotedMessage, // still wrapped (e.g. view-once)
      }
    : null
  const mentions = contextInfo.mentionedJid || []

  // which account this is (main, or a number paired with .pair) and its own settings
  const shadow = sock.shadow || { id: 'main', isMain: true, db: mainDb, owners: [] }
  const db = shadow.db
  const owners = [...config.OWNER_NUMBER, ...shadow.owners, ...(db.settings().sudo || [])]
  let isOwner = fromMe || (!!senderNumber && owners.includes(senderNumber))
  // still unknown? look up each owner's hidden "lid" id and compare
  if (!isOwner && !senderNumber) {
    const lids = senderIds.filter((j) => j && j.endsWith('@lid')).map(norm)
    for (const n of lids.length ? owners : []) {
      if (lids.includes(await ownerLid(sock, n))) { isOwner = true; senderNumber = n; break }
    }
  }

  // the same lookup for people approved with .allowai, or they would look like strangers
  if (!isOwner && !senderNumber && !isGroup && shadow.isMain) {
    const lids = senderIds.filter((j) => j && j.endsWith('@lid')).map(norm)
    for (const n of lids.length ? mainDb.settings().aiAllowed || [] : []) {
      if (lids.includes(await ownerLid(sock, n))) { senderNumber = n; break }
    }
  }

  // The boss runs the whole bot (the main account's owners). A paired number's owner only
  // controls that one number, so things the boss must approve check this, not isOwner.
  const isBoss = shadow.isMain ? isOwner : !!senderNumber && config.OWNER_NUMBER.includes(senderNumber)
  // your own "message yourself" chat
  const isSelfChat = fromMe && [sock.user?.id, sock.user?.lid].map(norm).filter(Boolean)
    .some((id) => id === norm(chat) || id === norm(msg.key.remoteJidAlt))

  const ctx = {
    isBoss, isSelfChat,
    sock, msg, message, type, chat, isGroup, fromMe, sender, senderIds, senderNumber, db, shadow,
    // paired accounts start in private mode so only their owner can use them
    mode: db.settings().mode || (shadow.isMain ? config.MODE : 'private'),
    pushName: msg.pushName || 'User',
    body, isCmd, command, args, text, quoted, mentions, isOwner, prefix,

    async reply(content, opts = {}) {
      const c = typeof content === 'string' ? { text: content } : content
      return sock.sendMessage(chat, c, { quoted: msg, ...opts })
    },
    react: (emoji) => sock.sendMessage(chat, { react: { text: emoji, key: msg.key } }),
    async meta(fresh) { return isGroup ? groupMeta(sock, chat, fresh) : null },
    async isAdmin() {
      if (!isGroup) return false
      const p = findParticipant(await ctx.meta(), senderIds)
      return !!p?.admin
    },
    async isBotAdmin() {
      if (!isGroup) return false
      const p = findParticipant(await ctx.meta(), [sock.user?.id, sock.user?.lid])
      return !!p?.admin
    },
    // the people a command is aimed at: @mentions, else the replied-to person, else numbers typed
    targets() {
      if (mentions.length) return mentions
      if (quoted?.sender) return [quoted.sender]
      return args.map((a) => a.replace(/\D/g, '')).filter((n) => n.length >= 8).map((n) => n + '@s.whatsapp.net')
    },
    async download(which = 'self') {
      const source = which === 'quoted'
        ? { key: { remoteJid: chat, id: quoted.id, participant: quoted.sender }, message: quoted.message }
        : { ...msg, message }
      return downloadMediaMessage(source, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage })
    },
  }
  return ctx
}
