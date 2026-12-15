// Stickers and media tools.
import config from '../config.js'
import { imageToSticker, videoToSticker, stickerToImage, addExif } from '../lib/sticker.js'
import { capture, get, ensureMedia, resend, contentOf, hasMedia, allSaved } from '../lib/viewonce.js'

// View-once: catch the media as it arrives, save it, and reuse it for `.vv`/antivv.
// All the storage lives in lib/viewonce.js so it survives restarts.
export async function watch(ctx) {
  const entry = capture(ctx.sock, ctx.msg)
  if (!entry) return false
  console.log(`[viewonce] arrived in ${ctx.isGroup ? 'group' : 'chat'} from ${ctx.senderNumber || ctx.sender} on ${ctx.shadow.id}: ${entry.type} media=${hasMedia(entry.node)}`)

  // antivv: p = send to the owner privately, g = re-post in the same chat
  const mode = ctx.db.settings().antivv || 'off'
  if (mode === 'off' || ctx.fromMe) return false
  const buf = await ensureMedia(ctx.sock, entry)
  if (!buf) return false // WhatsApp gave this device no media to download
  const owner = ctx.shadow.isMain ? config.OWNER_NUMBER[0] : ctx.shadow.owners[0]
  const to = mode === 'g' ? ctx.chat : owner && owner + '@s.whatsapp.net'
  if (!to) return false
  const from = ctx.isGroup ? `${ctx.pushName} in ${(await ctx.meta())?.subject || 'a group'}` : ctx.pushName
  await resend(ctx.sock, to, entry, buf, `👀 View-once from ${from}`).catch((e) => console.error('[antivv] could not resend:', e.message))
  return false
}

const M = { category: 'media' }

// find the media the user means: what they sent, or what they replied to
function pick(ctx, kinds) {
  if (kinds.includes(ctx.type)) return { which: 'self', type: ctx.type, node: ctx.message[ctx.type] }
  if (ctx.quoted && kinds.includes(ctx.quoted.type)) return { which: 'quoted', type: ctx.quoted.type, node: ctx.quoted.message[ctx.quoted.type] }
  return null
}

export const commands = [
  {
    name: 'sticker', aliases: ['s', 'stiker'], short: 'Image/GIF/video → sticker', usage: '(reply to image/video)', desc: 'Turn an image, GIF or short video into a sticker. Add "crop" to fill the square.', ...M,
    async run(ctx) {
      const media = pick(ctx, ['imageMessage', 'videoMessage'])
      if (!media) return ctx.reply(`Send or reply to an image/video with ${config.PREFIX}sticker`)
      if (media.type === 'videoMessage' && (media.node.seconds || 0) > 15) return ctx.reply('Video must be 15 seconds or less.')
      await ctx.react('⏳')
      const buf = await ctx.download(media.which)
      const crop = ctx.args.includes('crop')
      const [pack, author] = ctx.text.replace('crop', '').includes('|')
        ? ctx.text.replace('crop', '').split('|').map((s) => s.trim())
        : [config.STICKER_PACK, config.STICKER_AUTHOR]
      const opts = { pack: pack || config.STICKER_PACK, author: author || config.STICKER_AUTHOR, crop }
      const sticker = media.type === 'videoMessage' ? await videoToSticker(buf, opts) : await imageToSticker(buf, opts)
      await ctx.reply({ sticker })
      return ctx.react('✅')
    },
  },
  {
    name: 'take', aliases: ['steal'], usage: 'pack | author', desc: "Rename a sticker's pack and author", ...M,
    async run(ctx) {
      const media = pick(ctx, ['stickerMessage'])
      if (!media) return ctx.reply('Reply to a sticker.')
      const [pack, author] = (ctx.text || `${config.STICKER_PACK}|${config.STICKER_AUTHOR}`).split('|').map((s) => s.trim())
      const buf = await ctx.download(media.which)
      return ctx.reply({ sticker: await addExif(buf, pack || config.STICKER_PACK, author || ctx.pushName) })
    },
  },
  {
    name: 'toimg', aliases: ['photo'], usage: '(reply to sticker)', desc: 'Turn a sticker back into an image', ...M,
    async run(ctx) {
      const media = pick(ctx, ['stickerMessage'])
      if (!media) return ctx.reply('Reply to a sticker.')
      const buf = await ctx.download(media.which)
      return ctx.reply({ image: await stickerToImage(buf), caption: '🖼️ Here you go' })
    },
  },
  {
    name: 'vv', usage: '(reply to view-once)', short: 'Reveal + save a view-once', desc: 'Re-send a view-once photo/video/voice note to you privately (owner only)', ...M, owner: true,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to a view-once message with ' + config.PREFIX + 'vv')
      const id = ctx.quoted.id
      // Two copies may hold the media: the one you replied to (filled in when you reply
      // from the phone that received the view-once) and the one Shadow saved when the
      // message arrived. Register both, then use whichever actually has the bytes.
      const quoted = capture(ctx.sock, {
        key: { remoteJid: ctx.chat, id, participant: ctx.quoted.sender },
        message: ctx.quoted.raw || ctx.quoted.message,
      })
      const saved = get(id)
      const usable = (e) => e && (e.buffer || e.file || e.node?.mediaKey || e.node?.url || e.node?.directPath)
      const picked = usable(saved) ? saved : usable(quoted) ? quoted : saved || quoted
      // what WhatsApp actually sent — written to logs/shadow.log for troubleshooting
      const describe = (e) => e
        ? `${e.type}{saved:${!!(e.file || e.buffer)},directPath:${!!e.node?.directPath},url:${!!e.node?.url},mediaKey:${!!e.node?.mediaKey}}`
        : 'none'
      console.log(`[vv] account ${ctx.shadow.id} fromMe=${ctx.fromMe} quotedKeys=${Object.keys(ctx.quoted.raw || {}).join(',')} quoted=${describe(quoted)} saved=${describe(saved)}`)
      if (!picked) return ctx.reply('Reply to a view-once photo, video or voice note.')

      await ctx.react('⏳')
      const buf = await ensureMedia(ctx.sock, picked).catch(() => null)
      if (!buf) {
        const advice = config.DEVICE === 'android'
          ? 'WhatsApp sent a placeholder instead of the media this time. Ask the sender to resend it.'
          : 'Since Nov 2026 WhatsApp withholds view-once media from web-style linked devices.\nFix: add DEVICE=android to config.env, delete the session folder and link again (experimental — WhatsApp Business numbers may refuse).'
        return ctx.reply(`😕 No view-once media on this device.\n${advice}`)
      }
      const caption = `👀 View-once${picked.caption ? `: ${picked.caption}` : ''}${picked.file ? `\n💾 Saved: ${picked.file}` : ''}`
      // send to whoever asked, in their private chat (not the group)
      const to = ctx.fromMe ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.sender
      await ctx.sock.sendMessage(to, contentOf(picked, buf, caption))
      return ctx.react('✅')
    },
  },
  {
    name: 'autovv', aliases: ['antivv'], usage: 'p|g|off', short: 'Auto-save view-once (no reply needed)', desc: 'Auto-save & reveal view-once without replying .vv: p = saved + sent to you privately, g = re-posted in the same chat, off = off', ...M, owner: true,
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      if (!['p', 'g', 'off'].includes(v)) {
        return ctx.reply(`Auto view-once is *${ctx.db.settings().antivv || 'off'}*.\n${config.PREFIX}autovv p – auto-save every view-once + send it to you privately\n${config.PREFIX}autovv g – auto-save + re-post it in the same chat\n${config.PREFIX}autovv off – turn it off`)
      }
      ctx.db.settings().antivv = v; ctx.db.save()
      return ctx.reply(v === 'off' ? '✅ Auto view-once turned off.' : `✅ Auto view-once on: view-once messages will be ${v === 'p' ? 'downloaded, saved and sent to you privately as a normal photo/video' : 're-posted in the same chat'} automatically — no need to reply ${config.PREFIX}vv.\nWorks only where WhatsApp gives this linked device the media.`)
    },
  },
  {
    // Owner only: every view-once Shadow has saved across all chats and linked numbers.
    // The media is always sent privately to whoever asked, never into a group.
    name: 'storage', aliases: ['vault', 'vvstorage'], ...M, owner: true,
    usage: '[count]',
    short: 'List saved view-once media (sent to you privately)',
    desc: 'Owner only: all saved view-once media across every chat and linked number, sent to you privately. Add a number to send only that many (max 100)',
    async run(ctx) {
      const all = allSaved()
      if (!all.length) return ctx.reply('🗄️ No view-once media saved yet.')
      const asked = Number(ctx.args[0])
      const LIMIT = Number.isFinite(asked) && asked > 0 ? Math.min(100, Math.floor(asked)) : 50
      const batch = all.slice(0, LIMIT)
      const k = all.reduce((m, e) => ((m[e.type] = (m[e.type] || 0) + 1), m), {})
      // always the requester's own chat, so running this in a group never leaks media there
      const to = ctx.fromMe
        ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.chat
      await ctx.reply(
        `🗄️ *View-once storage*\nTotal saved: *${all.length}*  (📷 ${k.imageMessage || 0}  🎥 ${k.videoMessage || 0}  🎙️ ${k.audioMessage || 0})\n` +
        (all.length > LIMIT ? `Sending the ${LIMIT} most recent to you privately…` : 'Sending them to you privately…'))
      let sent = 0, missing = 0, failed = 0, streak = 0
      for (const e of batch) {
        const buf = await ensureMedia(ctx.sock, e).catch(() => null)
        if (!buf?.length) { missing++; continue }
        const who = String(e.from || 'unknown').split('@')[0].split(':')[0]
        const when = new Date(e.at || Date.now()).toLocaleString('en-GB', { timeZone: config.TIMEZONE })
        const cap = `👤 ${who}\n🔗 on ${e.account}\n🕒 ${when}${e.caption ? `\n📝 ${e.caption}` : ''}`
        try {
          await ctx.sock.sendMessage(to, contentOf(e, buf, cap))
          sent++
          streak = 0
        } catch {
          failed++
          // WhatsApp is likely rate-limiting. Stop instead of hammering it with the rest.
          if (++streak >= 3) break
        }
        await new Promise((r) => setTimeout(r, 600))
      }
      const left = batch.length - sent - missing - failed
      const notes = []
      if (missing) notes.push(`${missing} file${missing === 1 ? ' was' : 's were'} already deleted`)
      if (failed) notes.push(`${failed} could not be sent`)
      if (left > 0) notes.push(`${left} left for next time`)
      return ctx.reply(`✅ Sent ${sent} item${sent === 1 ? '' : 's'} privately.${notes.length ? `\n${notes.join(', ')}.` : ''}`)
    },
  },
]
