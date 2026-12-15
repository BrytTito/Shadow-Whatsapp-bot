// Utilities: AFK, filters, delete, poll, reminders, notes, calculator, dictionary,
// QR codes, saving media, voice-note switches and quoted info.
import fs from 'node:fs'
import path from 'node:path'
import QRCode from 'qrcode'
import config from '../config.js'
import { calc, pretty } from '../lib/calc.js'
import { statusesOf, sendStatuses } from '../lib/status.js'
import { addReminder, human, parseWhen } from '../lib/reminders.js'

const T = { category: 'tools' }
const at = (jid) => '@' + jid.split('@')[0]
const ago = (t) => {
  const m = Math.floor((Date.now() - t) / 60000)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export async function watch(ctx) {
  if (!ctx.body && !ctx.mentions.length && !ctx.quoted) return false

  // AFK: coming back clears it; mentioning someone AFK gets a notice
  const me = ctx.db.user(ctx.sender)
  if (me.afk && !(ctx.isCmd && ctx.command === 'afk')) {
    const since = ago(me.afk.since)
    delete me.afk; ctx.db.save()
    await ctx.reply(`👋 Welcome back ${ctx.pushName}! You were AFK for ${since}.`)
  }
  const pinged = [...ctx.mentions, ctx.quoted?.sender].filter(Boolean)
  for (const j of new Set(pinged)) {
    const u = ctx.db.raw().users[j]
    if (u?.afk) await ctx.reply({ text: `💤 ${at(j)} is AFK (${ago(u.afk.since)})${u.afk.reason ? `: ${u.afk.reason}` : ''}`, mentions: [j] })
  }

  // filters: auto-replies to exact words in this chat
  if (!ctx.isCmd && ctx.body) {
    const f = ctx.db.group(ctx.chat).filters
    const reply = f[ctx.body.trim().toLowerCase()]
    if (reply) await ctx.reply(reply)
  }
  return false
}

// only admins (or the owner) may change group-wide notes
const canEdit = async (ctx) => !ctx.isGroup || ctx.isOwner || (await ctx.isAdmin())

const MEDIA = { imageMessage: 'jpg', videoMessage: 'mp4', audioMessage: 'ogg', stickerMessage: 'webp', documentMessage: 'bin' }

export const commands = [
  {
    name: 'afk', usage: '[reason]', desc: "Tell people you're away", ...T,
    run(ctx) {
      ctx.db.user(ctx.sender).afk = { since: Date.now(), reason: ctx.text }; ctx.db.save()
      return ctx.reply(`💤 You're now AFK${ctx.text ? `: ${ctx.text}` : ''}. Send any message to come back.`)
    },
  },
  {
    name: 'filter', usage: 'word | reply', desc: 'Auto-reply when someone sends a word', ...T,
    async run(ctx) {
      if (ctx.isGroup && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can set filters.')
      const f = ctx.db.group(ctx.chat).filters
      if (!ctx.text) {
        const k = Object.keys(f)
        return ctx.reply(k.length ? '📝 Filters here:\n' + k.map((x) => '• ' + x).join('\n') : `No filters. Add one: ${config.PREFIX}filter hi | Hello there!`)
      }
      const [word, ...rest] = ctx.text.split('|')
      const reply = rest.join('|').trim()
      if (!word.trim() || !reply) return ctx.reply(`Use: ${config.PREFIX}filter word | reply`)
      f[word.trim().toLowerCase()] = reply; ctx.db.save()
      return ctx.reply(`✅ I'll reply to "${word.trim()}".`)
    },
  },
  {
    name: 'stop', usage: 'word', desc: 'Remove an auto-reply filter', ...T,
    async run(ctx) {
      if (ctx.isGroup && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can remove filters.')
      const f = ctx.db.group(ctx.chat).filters
      const k = ctx.text.toLowerCase()
      if (!f[k]) return ctx.reply('No filter called that.')
      delete f[k]; ctx.db.save()
      return ctx.reply(`🗑️ Filter "${k}" removed.`)
    },
  },
  {
    name: 'del', aliases: ['delete'], usage: '(reply to message)', desc: "Delete a message (Shadow's own, or anyone's if admin)", ...T,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to the message to delete.')
      const mine = [ctx.sock.user?.id, ctx.sock.user?.lid].filter(Boolean).map((j) => j.split(':')[0].split('@')[0])
      const quotedIsMine = mine.includes(String(ctx.quoted.sender || '').split(':')[0].split('@')[0])
      if (!quotedIsMine) {
        if (!ctx.isGroup) return ctx.reply('I can only delete my own messages here.')
        if (!ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can delete other people\'s messages.')
        if (!(await ctx.isBotAdmin())) return ctx.reply('Make me an admin first.')
      }
      return ctx.sock.sendMessage(ctx.chat, {
        delete: { remoteJid: ctx.chat, id: ctx.quoted.id, participant: ctx.quoted.sender, fromMe: quotedIsMine },
      })
    },
  },
  {
    name: 'poll', usage: 'question | option1 | option2 …', desc: 'Create a poll', ...T,
    run(ctx) {
      const [name, ...values] = ctx.text.split('|').map((s) => s.trim()).filter(Boolean)
      if (!name || values.length < 2) return ctx.reply(`Use: ${config.PREFIX}poll Best food? | Jollof | Waakye | Banku`)
      return ctx.sock.sendMessage(ctx.chat, { poll: { name, values: values.slice(0, 12), selectableCount: 1 } })
    },
  },
  {
    name: 'jid', desc: 'Show the ID of this chat (or of who you reply to)', ...T,
    run: (ctx) => ctx.reply(ctx.quoted?.sender || ctx.chat),
  },
  {
    name: 'remind', aliases: ['reminder'], usage: '10m text', desc: 'Remind you later (survives restarts)', ...T,
    run(ctx) {
      const parsed = parseWhen(ctx.text)
      if (!parsed) return ctx.reply(`Use: ${config.PREFIX}remind 10m drink water\nUnits: s, m, h, d — for example 1h30m.`)
      if (!parsed.text) return ctx.reply(`Add what to remind you about: ${config.PREFIX}remind 10m drink water`)
      addReminder({ account: ctx.shadow?.id, chat: ctx.chat, sender: ctx.sender, text: parsed.text, at: Date.now() + parsed.ms })
      return ctx.reply(`⏰ Okay, I'll remind you in ${human(parsed.ms)}:\n_"${parsed.text}"_`)
    },
  },
  {
    name: 'note', usage: '[name | text]', desc: 'Save and share notes in this chat', ...T,
    async run(ctx) {
      const notes = ctx.db.group(ctx.chat).notes
      const args = ctx.text.trim()

      if (!args) {
        const names = Object.keys(notes)
        return ctx.reply(names.length
          ? `📝 *Notes here*\n${names.map((n) => '• ' + n).join('\n')}\n\nRead one with ${config.PREFIX}note name`
          : `No notes yet. Save one with ${config.PREFIX}note address | 12 Main St`)
      }

      const del = args.match(/^(?:del|delete|remove)\s+(.+)$/i)
      if (del) {
        if (!(await canEdit(ctx))) return ctx.reply('Only admins can remove notes.')
        const name = del[1].trim().toLowerCase()
        if (!notes[name]) return ctx.reply(`No note called "${name}".`)
        delete notes[name]; ctx.db.save()
        return ctx.reply(`🗑️ Note "${name}" removed.`)
      }

      const [head, ...rest] = args.split('|')
      const name = head.trim().toLowerCase()
      const body = rest.join('|').trim()
      if (body || (ctx.quoted?.text && !notes[name])) {
        if (!(await canEdit(ctx))) return ctx.reply('Only admins can save notes.')
        if (!name) return ctx.reply(`Use: ${config.PREFIX}note address | 12 Main St`)
        notes[name] = body || ctx.quoted.text
        ctx.db.save()
        return ctx.reply(`✅ Saved note "${name}".`)
      }
      if (notes[name]) return ctx.reply(`📝 *${name}*\n${notes[name]}`)
      return ctx.reply(`No note called "${name}". See ${config.PREFIX}note for the list.`)
    },
  },
  {
    name: 'calc', aliases: ['calculate'], usage: '2*(3+4)', desc: 'Do arithmetic safely', ...T,
    run(ctx) {
      try {
        return ctx.reply(`🧮 *${ctx.text.trim()} = ${pretty(calc(ctx.text))}*`)
      } catch (e) {
        return ctx.reply(`🚫 ${e.message}`)
      }
    },
  },
  {
    name: 'define', aliases: ['dictionary'], usage: 'word', desc: 'Look up a word in the dictionary', ...T,
    async run(ctx) {
      const word = ctx.text.trim().split(/\s+/)[0]
      if (!word) return ctx.reply(`Use: ${config.PREFIX}define serendipity`)
      let res
      try {
        res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`)
      } catch {
        return ctx.reply("😕 I couldn't reach the dictionary. Check Shadow's internet and try again.")
      }
      if (!res.ok) return ctx.reply(`😕 No definition found for "${word}".`)
      const data = await res.json().catch(() => null)
      const entry = Array.isArray(data) ? data[0] : null
      const meanings = (entry?.meanings || []).slice(0, 2).map((m) => {
        const d = m.definitions?.find((x) => x.definition)
        return d ? `• _${m.partOfSpeech || 'word'}_ — ${d.definition}` : ''
      }).filter(Boolean)
      if (!meanings.length) return ctx.reply(`😕 No definition found for "${word}".`)
      return ctx.reply(`📖 *${entry.word || word}*\n${meanings.join('\n')}`)
    },
  },
  {
    name: 'qr', usage: 'text or link', desc: 'Turn text or a link into a QR code', ...T,
    async run(ctx) {
      if (!ctx.text) return ctx.reply(`Use: ${config.PREFIX}qr https://example.com`)
      if (ctx.text.length > 1000) return ctx.reply('That is too long for a QR code (max 1000 characters).')
      const png = await QRCode.toBuffer(ctx.text, { type: 'png', margin: 1, width: 512 })
      return ctx.sock.sendMessage(ctx.chat, { image: png, caption: `🔳 QR code for:\n${ctx.text}` }, { quoted: ctx.msg })
    },
  },
  {
    name: 'save', usage: 'number | (reply to media)', short: "Save someone's status, or the media you reply to",
    desc: "Any connected number: give a number to get the statuses that person has up now, sent to your private chat. Or reply to a photo, video, voice note or document to keep it in saved/", category: 'status',
    personal: (ctx) => /\d/.test(ctx.text) && !MEDIA[ctx.quoted?.type] && !MEDIA[ctx.type], // the number form only
    async run(ctx) {
      const which = ctx.quoted?.type && MEDIA[ctx.quoted.type] ? 'quoted' : MEDIA[ctx.type] ? 'self' : null
      if (!which && /\d/.test(ctx.text)) return saveStatusOf(ctx)
      if (!which) return ctx.reply(`Reply to a photo, video, voice note, sticker or document.\nOr save someone's status: ${config.PREFIX}save 233241234567`)
      const node = which === 'quoted' ? ctx.quoted.message[ctx.quoted.type] : ctx.message[ctx.type]
      const buf = await ctx.download(which)
      const when = new Date().toISOString().slice(0, 10)
      const who = String((ctx.quoted?.sender || ctx.sender) || 'unknown').split('@')[0].split(':')[0].replace(/\D/g, '') || 'unknown'
      let ext = '.' + MEDIA[which === 'quoted' ? ctx.quoted.type : ctx.type]
      if (which === 'quoted' && ctx.quoted.type === 'documentMessage') {
        const given = path.extname(node?.fileName || '').toLowerCase().replace(/[^.a-z0-9]/g, '')
        if (given) ext = given.slice(0, 8)
      }
      const name = `${when}-${who}-${Date.now()}${ext}`
      const dir = path.join('saved', 'media')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, name), buf)
      return ctx.reply(`💾 Saved ${Math.round(buf.length / 1024)} KB to *saved/media/${name}*`)
    },
  },
  {
    name: 'tovn', aliases: ['tovoicenote'], usage: '(reply to audio)', desc: 'Resend an audio clip as a voice note', ...T,
    run: (ctx) => audio(ctx, true),
  },
  {
    name: 'toaudio', aliases: ['tomusic'], usage: '(reply to audio)', desc: 'Resend a voice note as a normal audio file', ...T,
    run: (ctx) => audio(ctx, false),
  },
]

// .save <number>: the statuses that person has up now, to the owner's private chat
async function saveStatusOf(ctx) {
  const number = ctx.text.replace(/\D/g, '').replace(/^2330(?=\d{9}$)/, '233')
  if (number.startsWith('0') || number.length < 10 || number.length > 15) {
    return ctx.reply(`Use the full number with country code, no 0 at the start: ${config.PREFIX}save 233241234567`)
  }
  if (number.startsWith('233') && number.length !== 12) {
    return ctx.reply(`${number} has ${number.length} digits. A Ghana number needs 12, like 233241234567. Please check it.`)
  }
  const list = await statusesOf(ctx.sock, ctx.shadow, number)
  if (!list.length) {
    return ctx.reply(`📭 I have not seen a status from ${number} in the last 24 hours.\nI only see statuses posted after my last restart, from people who share them with this WhatsApp number.`)
  }
  await ctx.reply(`📥 Saving ${list.length} status${list.length === 1 ? '' : 'es'} from ${number}…`)
  const ok = await sendStatuses(ctx.sock, ctx.shadow, list)
  return ctx.reply(ok === list.length ? `✅ Sent ${ok} to your private chat.` : `⚠️ Sent ${ok} of ${list.length} to your private chat. The rest could not be fetched.`)
}

async function audio(ctx, ptt) {
  const which = ctx.quoted?.type === 'audioMessage' ? 'quoted' : ctx.type === 'audioMessage' ? 'self' : null
  if (!which) return ctx.reply('Reply to a voice note or an audio file.')
  const node = which === 'quoted' ? ctx.quoted.message.audioMessage : ctx.message.audioMessage
  const buf = await ctx.download(which)
  return ctx.sock.sendMessage(ctx.chat, {
    audio: buf,
    ptt,
    mimetype: node?.mimetype || 'audio/ogg; codecs=opus',
  })
}
