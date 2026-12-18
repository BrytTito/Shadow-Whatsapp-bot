// Stickers and media tools.
import config from '../config.js'
import { imageToSticker, videoToSticker, stickerToImage, addExif } from '../lib/sticker.js'
import { capture, get, ensureMedia, resend, contentOf, hasMedia, allSaved, accountIds } from '../lib/viewonce.js'
import { allDeleted, ensureDeletedMedia, contentOf as deletedContentOf } from '../lib/deleted.js'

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
    // Every linked number can pull back the view-once media saved for its own account —
    // from this computer or, once cleanup moved it, from the cloud. Scoped by account, so
    // a paired number never sees the main number's media (or another pair's).
    name: 'fetch', aliases: ['pull'], ...M, owner: true,
    usage: '[count]',
    short: "Pull this number's saved view-once media",
    desc: 'Owner only (each linked number sees only its own): send every view-once photo/video/voice note saved for the number you are using, downloading it from the cloud when the local copy is gone',
    async run(ctx) {
      const accounts = accountIds(ctx.sock)
      // ctx.sock.shadow is always set in the real bot; fall back to the session id if not
      if (!accounts.length) accounts.push(String(ctx.shadow?.id || 'main'))
      // show the phone number when we know it ("main" is only this session's internal id)
      const label = String(ctx.shadow?.number || ctx.sock?.shadow?.number || accounts.find((a) => /^\d+$/.test(a)) || accounts[0] || 'main')
      const all = allSaved(accounts)
      if (!all.length) return ctx.reply(`🗄️ No view-once media saved for this number (${label}).`)
      const asked = Number(ctx.args.find((a) => /^\d+$/.test(a)))
      const LIMIT = Number.isFinite(asked) && asked > 0 ? Math.min(100, Math.floor(asked)) : 50
      const batch = all.slice(0, LIMIT)
      const cloudOnly = batch.filter((e) => !e.file && e.cloud).length
      // the requester's own chat, so running this in a group never leaks media there
      const to = ctx.fromMe
        ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.chat
      await ctx.reply(
        `☁️ *Fetch* — ${label}\nView-once saved: *${all.length}*` +
        (cloudOnly ? `  (${cloudOnly} will come from the cloud)` : '') + '\n' +
        (all.length > LIMIT ? `Sending the ${LIMIT} most recent to you privately…` : 'Sending them to you privately…'))
      let sent = 0, missing = 0, failed = 0, streak = 0
      for (const e of batch) {
        const buf = await ensureMedia(ctx.sock, e).catch(() => null)
        if (!buf?.length) { missing++; continue }
        const who = String(e.from || 'unknown').split('@')[0].split(':')[0]
        const when = new Date(e.at || Date.now()).toLocaleString('en-GB', { timeZone: config.TIMEZONE })
        const cap = `👀 View-once\n👤 ${who}\n🕒 ${when}${e.caption ? `\n📝 ${e.caption}` : ''}`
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
      if (missing) notes.push(`${missing} item${missing === 1 ? ' is' : 's are'} no longer available`)
      if (failed) notes.push(`${failed} could not be sent`)
      if (left > 0) notes.push(`${left} left for next time`)
      return ctx.reply(`✅ Fetched ${sent} item${sent === 1 ? '' : 's'} privately.${notes.length ? `\n${notes.join(', ')}.` : ''}`)
    },
  },
  {
    // Owner only: everything Shadow has kept — view-once media and deleted messages —
    // across all chats and linked numbers. Always sent privately to whoever asked.
    name: 'storage', aliases: ['vault', 'vvstorage'], ...M, owner: true,
    usage: '[vv|deleted] [count]',
    short: 'Send saved view-once + deleted media to you privately',
    desc: 'Owner only: every view-once photo/video and deleted message Shadow kept, across all chats and linked numbers, sent to you privately. Add "vv" or "deleted" to pick one kind, and a number to send only that many (max 100)',
    async run(ctx) {
      const words = ctx.args.map((a) => String(a).toLowerCase())
      const only = words.find((a) => ['vv', 'viewonce', 'deleted', 'deletes'].includes(a))
      const asked = Number(words.find((a) => /^\d+$/.test(a)))
      const LIMIT = Number.isFinite(asked) && asked > 0 ? Math.min(100, Math.floor(asked)) : 50

      const vv = only === 'deleted' || only === 'deletes'
        ? []
        : allSaved().map((e) => ({ ...e, source: 'vv' }))
      const del = only === 'vv' || only === 'viewonce'
        ? []
        : allDeleted().map((e) => ({ ...e, source: 'deleted' }))
      const all = [...vv, ...del].sort((a, b) => (b.at || 0) - (a.at || 0))
      if (!all.length) {
        const what = only === 'vv' || only === 'viewonce' ? 'view-once media'
          : only === 'deleted' || only === 'deletes' ? 'deleted messages' : 'view-once media or deleted messages'
        return ctx.reply(`🗄️ No ${what} saved yet.`)
      }

      const batch = all.slice(0, LIMIT)
      const k = all.reduce((m, e) => {
        const key = e.source === 'deleted' && e.kind === 'text' ? 'text' : e.type
        m[key] = (m[key] || 0) + 1
        return m
      }, {})
      // always the requester's own chat, so running this in a group never leaks media there
      const to = ctx.fromMe
        ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.chat
      const counts = [
        k.imageMessage ? `📷 ${k.imageMessage}` : '',
        k.videoMessage ? `🎥 ${k.videoMessage}` : '',
        k.audioMessage ? `🎙️ ${k.audioMessage}` : '',
        k.documentMessage ? `📄 ${k.documentMessage}` : '',
        k.text ? `💬 ${k.text}` : '',
      ].filter(Boolean).join('  ')
      await ctx.reply(
        `🗄️ *Shadow storage*\n👀 view-once: *${vv.length}*  🗑️ deleted: *${del.length}*` +
        (counts ? `\n${counts}` : '') +
        (all.length > LIMIT ? `\nSending the ${LIMIT} most recent to you privately…` : '\nSending them to you privately…'))

      let sent = 0, missing = 0, failed = 0, streak = 0
      for (const e of batch) {
        const who = String(e.from || 'unknown').split('@')[0].split(':')[0]
        const when = new Date(e.at || Date.now()).toLocaleString('en-GB', { timeZone: config.TIMEZONE })
        const place = e.group || (String(e.chat || '').endsWith('@g.us') ? 'a group' : 'a private chat')
        const deleted = e.source === 'deleted'
        // plain text someone deleted is re-sent as text; media is fetched (cloud if needed)
        if (deleted && e.kind === 'text') {
          try {
            await ctx.sock.sendMessage(to, {
              text: `🗑️ *Deleted message*\n👤 ${who}\n💬 ${place}\n🕒 ${when}\n\n${e.text || '(no text)'}`,
            })
            sent++
            streak = 0
          } catch {
            failed++
            if (++streak >= 3) break
          }
          await new Promise((r) => setTimeout(r, 600))
          continue
        }
        const buf = await (deleted ? ensureDeletedMedia(e) : ensureMedia(ctx.sock, e)).catch(() => null)
        if (!buf?.length) { missing++; continue }
        const cap = `${deleted ? '🗑️ Deleted' : '👀 View-once'}\n👤 ${who}\n💬 ${place}\n🔗 on ${e.account}\n🕒 ${when}` +
          (e.caption ? `\n📝 ${e.caption}` : '')
        try {
          await ctx.sock.sendMessage(to, deleted ? deletedContentOf(e, buf, cap) : contentOf(e, buf, cap))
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
      if (missing) notes.push(`${missing} item${missing === 1 ? ' is' : 's are'} no longer available`)
      if (failed) notes.push(`${failed} could not be sent`)
      if (left > 0) notes.push(`${left} left for next time`)
      return ctx.reply(`✅ Sent ${sent} item${sent === 1 ? '' : 's'} privately.${notes.length ? `\n${notes.join(', ')}.` : ''}`)
    },
  },
]
