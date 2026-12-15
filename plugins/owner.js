// Owner tools: extra owner numbers (sudo), anti-delete, stats, backups and broadcast.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import config from '../config.js'
import { findParticipant, digits, idsOf } from '../lib/context.js'
import { commandList, stats } from '../lib/handler.js'
import mainDb, { discardAll } from '../lib/db.js'
import { sessions, registered } from '../lib/sessions.js'
import { remember as rememberDeleted, cloudFirst as deletedCloudFirst } from '../lib/deleted.js'
import { cloudEnabled } from '../lib/cloud.js'

const O = { category: 'owner', owner: true }

// turn a mention / reply / typed number into a plain phone number
async function numberOf(ctx) {
  // "+233 24 123 4567" arrives as several words, so fall back to joining the digits
  const parts = ctx.args.filter((a) => /^[+\d()-]+$/.test(a)).map((a) => a.replace(/\D/g, ''))
  const typed = parts.find((n) => n.length >= 9) || (parts.join('').length >= 9 ? parts.join('') : null)
  // 2330241234567 is 233241234567 with the local 0 left in
  if (typed) return typed.startsWith('0') ? null : typed.replace(/^2330(?=\d{9}$)/, '233')
  const [t] = ctx.targets()
  if (!t) return null
  if (digits(t)) return digits(t)
  if (ctx.isGroup) { // a hidden-number (lid) mention: look up their phone number in the group
    const p = findParticipant(await ctx.meta(), [t])
    if (p?.phoneNumber) return digits(p.phoneNumber)
  }
  return null
}

// ---------- stats / backup / broadcast helpers ----------
const up = (ms) => {
  let s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86400); s %= 86400
  const h = Math.floor(s / 3600); s %= 3600
  return `${d ? d + 'd ' : ''}${h}h ${Math.floor(s / 60)}m`
}

const MEDIA = {
  imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio',
  documentMessage: 'document', stickerMessage: 'sticker',
}

// what to send for .broadcast / .message: the typed text, or the media being replied to
async function broadcastContent(ctx, text = ctx.text) {
  const which = ctx.quoted?.type && MEDIA[ctx.quoted.type] ? 'quoted' : MEDIA[ctx.type] ? 'self' : null
  if (!which) return text ? { text } : null
  const type = which === 'quoted' ? ctx.quoted.type : ctx.type
  const node = which === 'quoted' ? ctx.quoted.message[type] : ctx.message[type]
  const buf = await ctx.download(which)
  const caption = text || undefined
  switch (MEDIA[type]) {
    case 'image': return { image: buf, caption }
    case 'video': return { video: buf, caption }
    case 'audio': return { audio: buf, mimetype: node?.mimetype || 'audio/ogg; codecs=opus', ptt: !!node?.ptt }
    case 'document': return { document: buf, mimetype: node?.mimetype || 'application/octet-stream', fileName: node?.fileName || 'file', caption }
    default: return { sticker: buf }
  }
}

// the real owner: OWNER_NUMBER, or the main account itself. Not sudo, and not a linked number's owner.
const isTopOwner = (ctx) => config.OWNER_NUMBER.includes(ctx.senderNumber) || (ctx.fromMe && ctx.shadow.isMain)
const pause = () => new Promise((r) => setTimeout(r, 1200)) // go easy on WhatsApp

const simple = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

// .broadcast Group Name | message: one post in that group that quietly notifies every member
async function broadcastToGroup(ctx, name, text) {
  const p = config.PREFIX
  if (!simple(name)) return ctx.reply(`Write the group name first: ${p}broadcast Group Name | message`)
  const all = Object.values(await ctx.sock.groupFetchAllParticipating())
  const ids = [...ctx.senderIds, ctx.senderNumber && `${ctx.senderNumber}@s.whatsapp.net`]
  // only groups this person may post to, so nobody can discover Shadow's other groups
  const allowed = all.filter((g) => isTopOwner(ctx) || findParticipant({ participants: g.participants || [] }, ids)?.admin)
  let found = allowed.filter((g) => simple(g.subject) === simple(name))
  if (!found.length) found = allowed.filter((g) => simple(g.subject).includes(simple(name)))
  if (!found.length) {
    return ctx.reply(isTopOwner(ctx)
      ? `❌ I am not in a group called "${name}". Nothing was sent.\nFor every group, use ${p}broadcast all | message`
      : `❌ I found no group called "${name}" where you are an admin. Nothing was sent.`)
  }
  if (found.length > 1) {
    return ctx.reply(`❌ More than one group matches "${name}". Nothing was sent. Use the full name:\n${found.map((g) => `• ${g.subject}`).join('\n')}`)
  }
  const content = await broadcastContent(ctx, text)
  if (!content) return ctx.reply(`Write the message after the | sign: ${p}broadcast ${found[0].subject} | message`)
  const [g] = found
  const mentions = (g.participants || []).map((m) => idsOf(m)[0]).filter(Boolean)
  try {
    await ctx.sock.sendMessage(g.id, { ...content, mentions })
  } catch (e) {
    return ctx.reply(`❌ Could not post in *${g.subject}*: ${e.message}`)
  }
  return ctx.reply(`✅ Sent to *${g.subject}* (${mentions.length} members notified).`)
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
    if (!original) return true
    const where = ctx.isGroup ? (await ctx.meta())?.subject || 'a group' : 'a private chat'
    // Keep a copy of whatever was deleted — text and media — even when forwarding is off.
    // This is what `.storage` sends back and what the cloud archive uploads.
    let kept = null
    try {
      kept = rememberDeleted(ctx.sock, original, {
        account: ctx.shadow.id,
        chat: ctx.chat,
        group: ctx.isGroup ? where : '',
      })
    } catch (e) {
      console.error('[deleted] could not archive:', e.message)
    }
    if (mode === 'off') return true
    const whoJid = ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.sender
    const who = '@' + whoJid.split('@')[0]
    const time = new Date().toLocaleString('en-GB', { timeZone: config.TIMEZONE })
    // send to this account's owner: the main owner, or for a paired account its own number
    const ownerNum = ctx.shadow.isMain ? config.OWNER_NUMBER[0] : ctx.shadow.owners[0]
    const to = mode === 'chat' ? ctx.chat : ownerNum + '@s.whatsapp.net'
    if (mode !== 'chat' && !ownerNum) return true
    // media goes to the cloud archive first, then to the owner
    let cloudLine = ''
    if (kept?.kind === 'media' && cloudEnabled()) {
      const cloud = await deletedCloudFirst(kept)
      cloudLine = cloud ? `\n☁️ Cloud: ${cloud}` : '\n⚠️ Cloud upload failed (kept on the server)'
    }
    await ctx.sock.sendMessage(to, {
      text: `🗑️ *Deleted message*\n👤 ${who}\n💬 ${where}\n🕒 ${time}${cloudLine}`,
      mentions: [whoJid],
    })
    await ctx.sock.sendMessage(to, { forward: original }).catch(() => {})
    return true
  }
  // Remember every incoming message (not only when antidelete is on), so a
  // delete-for-everyone can still be archived after the fact.
  if (!ctx.fromMe && ctx.type && ctx.type !== 'protocolMessage' && ctx.type !== 'reactionMessage') {
    cache.set(ctx.msg.key.id, ctx.msg)
    if (cache.size > MAX) cache.delete(cache.keys().next().value)
  }
  return false
}

export const commands = [
  {
    name: 'shadow', usage: 'on|off', short: "Turn THIS number's bot on/off", desc: "Turn this number's Shadow on or off on its own, without touching the other linked numbers. When off it ignores everything until you send .shadow on.", ...O,
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      const off = ctx.db.settings().botOff === true
      if (!['on', 'off'].includes(v)) {
        return ctx.reply(`🖤 This number's Shadow is *${off ? 'off 😴' : 'on ✅'}*.\n${config.PREFIX}shadow on – start responding\n${config.PREFIX}shadow off – stop responding (only you can switch it back on)`)
      }
      ctx.db.settings().botOff = v === 'off'; ctx.db.save()
      return ctx.reply(v === 'on' ? '✅ Shadow is now *on* for this number.' : '😴 Shadow is now *off* for this number. Send *.shadow on* to wake it.')
    },
  },
  {
    name: 'connectedonly', aliases: ['linkedonly'], usage: 'on|off', short: 'Only linked numbers can use commands', desc: 'When on, only numbers linked to Shadow (the paired accounts) and owners can use commands; everyone else is ignored', ...O,
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      const co = ctx.db.settings().connectedOnly
      const cur = co === undefined ? config.CONNECTED_ONLY === 'on' : co
      if (!['on', 'off'].includes(v)) return ctx.reply(`Connected-only is *${cur ? 'on' : 'off'}* (this number only).\n${config.PREFIX}connectedonly on – only linked numbers + owners can use commands\n${config.PREFIX}connectedonly off – anyone can (still subject to mode)`)
      ctx.db.settings().connectedOnly = v === 'on'; ctx.db.save()
      return ctx.reply(`✅ Connected-only *${v}*.${v === 'on' ? ' Numbers not linked to Shadow are now ignored.' : ''}`)
    },
  },
  {
    name: 'autowatch', aliases: ['autoview', 'autoseen'], usage: 'on|off', short: 'Auto-view everyone\'s statuses', desc: 'Automatically view (mark seen) every status update people post', ...O, category: 'status',
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      const cur = !!ctx.db.settings().autowatch
      if (!['on', 'off'].includes(v)) return ctx.reply(`Auto-watch status is *${cur ? 'on' : 'off'}* (this number).\n${config.PREFIX}autowatch on – view every status automatically\n${config.PREFIX}autowatch off – stop`)
      ctx.db.settings().autowatch = v === 'on'; ctx.db.save()
      return ctx.reply(`✅ Auto-watch status *${v}*.`)
    },
  },
  {
    name: 'autolike', aliases: ['autoreact'], usage: 'on|off | <emoji>', short: 'Auto-like everyone\'s statuses', desc: 'Automatically react to every status update. Optionally set the emoji, e.g. .autolike ❤️', ...O, category: 'status',
    run(ctx) {
      const a = ctx.args[0]?.toLowerCase()
      const s = ctx.db.settings()
      const cur = !!s.autolike
      // a single non-on/off argument is treated as the reaction emoji (and turns it on)
      if (ctx.args[0] && !['on', 'off'].includes(a)) {
        s.autolike = true; s.autolikeEmoji = ctx.args[0]; ctx.db.save()
        return ctx.reply(`✅ Auto-like status *on* with ${ctx.args[0]} (this number).`)
      }
      if (!['on', 'off'].includes(a)) return ctx.reply(`Auto-like status is *${cur ? 'on' : 'off'}*${cur ? ` (${s.autolikeEmoji || '💚'})` : ''} (this number).\n${config.PREFIX}autolike on – react to every status\n${config.PREFIX}autolike ❤️ – react with a chosen emoji\n${config.PREFIX}autolike off – stop`)
      s.autolike = a === 'on'; ctx.db.save()
      return ctx.reply(`✅ Auto-like status *${a}*${a === 'on' ? ` with ${s.autolikeEmoji || '💚'}` : ''}.`)
    },
  },
  {
    name: 'autosave', aliases: ['savestatus'], usage: 'on|off', short: 'Save everyone\'s statuses to your chat', desc: 'Any connected number: get a private copy of every status people post on your WhatsApp (photos, videos, voice notes and text)', ...O, category: 'status', personal: true,
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      const s = ctx.db.settings()
      const p = config.PREFIX
      if (!['on', 'off'].includes(v)) return ctx.reply(`Auto-save status is *${s.autosave ? 'on' : 'off'}* (this number).\n${p}autosave on – send me a copy of every status\n${p}autosave off – stop`)
      s.autosave = v === 'on'; ctx.db.save()
      return ctx.reply(v === 'on'
        ? '✅ Auto-save status *on* (this number). New statuses will be sent to your private chat.'
        : '✅ Auto-save status *off* (this number).')
    },
  },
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
    name: 'allowai', usage: '[number | @user] | del number', short: 'Let someone use AI auto-reply', desc: 'Approve someone to switch AI auto-reply on in their chats', ...O,
    async run(ctx) {
      // one list for the whole bot, so a paired number can never approve itself
      if (!ctx.isBoss) return ctx.reply(`🔒 Only the main bot owner can approve AI. Ask ${config.AI_GATEKEEPER} for permission or contact boss ${config.AI_NAME}.`)
      const s = mainDb.settings()
      s.aiAllowed = [...new Set(s.aiAllowed || [])]
      const p = config.PREFIX
      const del = ['del', 'delete', 'remove'].includes(ctx.args[0]?.toLowerCase())
      const wantsList = ['list', 'all'].includes(ctx.args[0]?.toLowerCase())
        || (!ctx.args.length && !ctx.mentions.length && !ctx.quoted?.sender)

      if (wantsList) {
        const list = s.aiAllowed.map((n) => `• ${n}`)
        return ctx.reply([
          '🤖 *AI auto-reply access*',
          list.length ? list.join('\n') : 'Nobody else is approved yet.',
          '',
          `Approve: ${p}allowai 233241234567`,
          `Remove: ${p}allowai del 233241234567`,
          'The owner always has access.',
        ].join('\n'))
      }

      const n = await numberOf(ctx)
      if (!n) return ctx.reply(`Give a full number with country code (e.g. ${p}allowai 233241234567), or tag / reply to them.`)
      if ([...config.OWNER_NUMBER, ...(s.sudo || [])].includes(n)) {
        return ctx.reply(`👑 ${n} is already an owner, so they do not need approval.`)
      }

      if (del) {
        if (!s.aiAllowed.includes(n)) return ctx.reply(`${n} is not on the AI auto-reply list.`)
        s.aiAllowed = s.aiAllowed.filter((x) => x !== n); mainDb.save()
        return ctx.reply(`🗑️ ${n} can no longer switch AI auto-reply on.`)
      }
      if (s.aiAllowed.includes(n)) return ctx.reply(`${n} is already approved for AI auto-reply.`)
      s.aiAllowed.push(n); mainDb.save()
      return ctx.reply([
        `✅ ${n} can now switch AI auto-reply on.`,
        `If ${config.BOT_NAME} runs on their number: they open their own chat (message yourself) and send ${p}autoreply on. ${config.AI_NAME} then answers every private message they receive.`,
        `Otherwise: they send ${p}autoreply on in their private chat with this bot.`,
      ].join('\n'))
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
  {
    name: 'stats', desc: 'Owner dashboard: uptime, memory, logins and counters', ...O,
    run(ctx) {
      const mem = process.memoryUsage()
      const all = [...sessions.values()]
      const online = all.filter((s) => s.status === 'online').length
      const raw = ctx.db.raw()
      return ctx.reply([
        `📊 *${config.BOT_NAME} stats*`,
        `⏱️ Bot up: ${up(Date.now() - stats.started)}`,
        `💾 RAM: ${Math.round(mem.rss / 1048576)} MB`,
        `🖥️ ${os.platform()} · Node ${process.version}`,
        `📨 Messages handled: ${stats.messages}`,
        `⚙️ Commands run: ${stats.commands}`,
        `🔗 Logins online: ${online}/${all.length}`,
        `👥 Groups in settings: ${Object.keys(raw.groups || {}).length}`,
        `🙋 People seen: ${Object.keys(raw.users || {}).length}`,
        `📦 Commands available: ${commandList.length}`,
      ].join('\n'))
    },
  },
  {
    name: 'backup', aliases: ['backupdb'], desc: 'Send a zip of the data folder to you', ...O,
    async run(ctx) {
      const dir = path.dirname(config.DATA_FILE)
      if (!dir || dir === '.') return ctx.reply('Set DATA_FILE to a folder (like data/database.json) before using backup.')
      if (!fs.existsSync(dir)) return ctx.reply('There is no data folder to back up yet.')
      const zip = new AdmZip()
      zip.addLocalFolder(dir, 'data')
      const buf = zip.toBuffer()
      const day = new Date().toISOString().slice(0, 10)
      return ctx.sock.sendMessage(ctx.chat, {
        document: buf,
        mimetype: 'application/zip',
        fileName: `shadow-data-${day}.zip`,
        caption: `💾 Backup of ${dir}/ (${Math.round(buf.length / 1024)} KB)`,
      }, { quoted: ctx.msg })
    },
  },
  {
    name: 'restore', desc: 'Replace the data folder from a replied .zip backup', ...O,
    async run(ctx) {
      if (ctx.quoted?.type !== 'documentMessage') return ctx.reply('Reply to a Shadow backup .zip file.')
      const buf = await ctx.download('quoted')
      let zip
      try { zip = new AdmZip(buf) } catch { return ctx.reply('That file is not a zip I can read.') }
      const entries = zip.getEntries().filter((e) => !e.isDirectory
        && /^data\/[^/]+\.json$/.test(e.entryName) && e.entryName !== 'data/version.json')
      if (!entries.length) return ctx.reply('That zip has no data/*.json files, so I left everything alone.')

      discardAll() // stop pending saves from writing the old data back over the restored files
      const dir = path.dirname(config.DATA_FILE)
      for (const e of entries) {
        const name = e.entryName.replace(/^data\//, '')
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, name), e.getData())
      }
      await ctx.reply(`✅ Restored ${entries.length} settings file${entries.length === 1 ? '' : 's'}. Restarting to load them…`)
      setTimeout(() => process.exit(3), 1000) // 3 = start-shadow.bat starts Shadow again
    },
  },
  {
    name: 'broadcast', aliases: ['bc'], usage: '[group name |] message', short: 'Message one group, or all groups',
    desc: 'Group admins: post to one group by name and notify everyone in it. Owner: leave out the name to send to every group', category: 'group',
    async run(ctx) {
      const bar = ctx.text.indexOf('|')
      const name = bar < 0 ? '' : ctx.text.slice(0, bar).trim()
      const text = ctx.text.slice(bar + 1).trim()
      if (bar >= 0 && simple(name) !== 'all') return broadcastToGroup(ctx, name, text)
      if (!isTopOwner(ctx)) {
        return ctx.reply(`🔒 Only the owner can send to every group.\nGroup admins: ${config.PREFIX}broadcast Group Name | message`)
      }
      const content = await broadcastContent(ctx, text)
      if (!content) return ctx.reply(`Write a message, or reply to a photo/video/voice note: ${config.PREFIX}broadcast Hello everyone`)
      const all = await ctx.sock.groupFetchAllParticipating().catch(() => ({}))
      const groups = Object.keys(all || {}).filter((j) => j.endsWith('@g.us'))
      if (!groups.length) return ctx.reply('I am not in any groups.')

      await ctx.reply(`📣 Broadcasting to ${groups.length} group${groups.length === 1 ? '' : 's'}…`)
      let ok = 0
      let failed = 0
      for (let i = 0; i < groups.length; i++) {
        try {
          await ctx.sock.sendMessage(groups[i], content)
          ok++
        } catch { failed++ }
        if (i < groups.length - 1) await pause()
      }
      return ctx.reply(`✅ Broadcast sent to *${ok}* group${ok === 1 ? '' : 's'}.${failed ? `\n⚠️ ${failed} failed.` : ''}`)
    },
  },
  {
    name: 'message', aliases: ['msg'], usage: 'message', short: 'DM every linked number', desc: 'Send a private message to every number linked to Shadow (owner number only)', ...O,
    async run(ctx) {
      if (!isTopOwner(ctx)) return ctx.reply('🔒 Only the main owner can message the linked numbers.')
      const own = (ctx.sock.user?.id || '').split('@')[0].split(':')[0]
      // the list on disk too, so a number that is offline right now still gets it
      const linked = new Set([...registered().map((r) => r.id), ...[...sessions.values()].filter((x) => !x.isMain).map((x) => x.id)])
      linked.delete(own)
      linked.delete(ctx.senderNumber)
      if (!linked.size) return ctx.reply(`No other numbers are linked yet. Use ${config.PREFIX}pair to add one.`)
      const content = await broadcastContent(ctx)
      if (!content) return ctx.reply(`Write a message, or reply to a photo/video/voice note: ${config.PREFIX}message Hello everyone`)
      const label = '📩 *Message from the Shadow owner*'
      if (content.text) content.text = `${label}\n\n${content.text}`
      else if (content.image || content.video || content.document) content.caption = content.caption ? `${label}\n\n${content.caption}` : label

      const failed = []
      const list = [...linked]
      for (let i = 0; i < list.length; i++) {
        try { await ctx.sock.sendMessage(`${list[i]}@s.whatsapp.net`, content) } catch { failed.push(list[i]) }
        if (i < list.length - 1) await pause()
      }
      const ok = list.length - failed.length
      return ctx.reply(`${ok ? '✅' : '❌'} Message sent to *${ok}* of ${list.length} linked number${list.length === 1 ? '' : 's'}.${failed.length ? `\n⚠️ Failed: ${failed.join(', ')}` : ''}`)
    },
  },
]
