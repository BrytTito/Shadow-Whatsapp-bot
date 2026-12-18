// Stickers and media tools.
import config from '../config.js'
import { imageToSticker, videoToSticker, stickerToImage, stickerToVideo, addExif } from '../lib/sticker.js'
import { capture, get, ensureMedia, resend, contentOf, hasMedia, allSaved, accountIds, cloudFirst, whereLine, clearSaved, chatSkipped } from '../lib/viewonce.js'
import { allDeleted, ensureDeletedMedia, contentOf as deletedContentOf, clearDeletedMedia } from '../lib/deleted.js'
import { cloudEnabled, listTree, remotePath, downloadBuffer, clearCount, clearCloud, megaNative } from '../lib/cloud.js'

// .storage clear asks for a second message within a minute before it deletes anything
const pendingClear = new Map() // requester -> expiry time
const CLEAR_WINDOW = 60_000

// .storage is for the main number only: OWNER_NUMBER, or the main account itself.
// Not a linked number's owner, and not an extra owner added with .addsudo.
const isMainNumber = (ctx) => (ctx.senderNumber && config.OWNER_NUMBER.includes(ctx.senderNumber)) || (ctx.fromMe && !!ctx.shadow?.isMain)

// ---------- cloud-only items for .storage ----------

const TYPE_BY_EXT = {
  jpg: 'imageMessage', jpeg: 'imageMessage', png: 'imageMessage',
  mp4: 'videoMessage', mov: 'videoMessage', '3gp': 'videoMessage',
  ogg: 'audioMessage', opus: 'audioMessage', mp3: 'audioMessage', m4a: 'audioMessage', aac: 'audioMessage',
  webp: 'stickerMessage',
}

/**
 * Files in the cloud archive that this server's index does not know about (uploaded by
 * another computer, or kept after the local index was lost). Names look like
 * "<account>/<timestamp>_<sender>.<ext>", which is all .storage needs to send them.
 */
async function cloudOnly(source, known) {
  const list = await listTree(source === 'vv' ? 'viewonce' : 'deleted')
  if (!list) return { items: [], ok: false }
  const items = []
  for (const f of list) {
    const cloud = remotePath(source === 'vv' ? 'viewonce' : 'deleted', f.Path)
    if (known.has(cloud) || /(^|\/)index\.json$/.test(f.Path)) continue
    const parts = f.Path.split('/')
    const name = parts.pop()
    const ext = (name.split('.').pop() || '').toLowerCase()
    let type = TYPE_BY_EXT[ext] || 'documentMessage'
    if (source === 'vv' && type === 'stickerMessage') type = 'imageMessage'
    const m = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?_([^.]+)\./)
    const at = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5] || '000'}Z`) : Date.parse(f.ModTime) || 0
    items.push({
      id: `cloud:${cloud}`, source, cloud, type, at,
      kind: 'media', account: parts[0] || 'main', from: m ? m[6] : 'unknown',
      fileName: name, mimetype: type === 'audioMessage' && ext === 'ogg' ? 'audio/ogg; codecs=opus' : '',
      ptt: type === 'audioMessage' ? ext === 'ogg' : undefined, remoteOnly: true,
    })
  }
  return { items, ok: true }
}

// View-once: catch the media as it arrives, save it, and reuse it for `.vv`/antivv.
// All the storage lives in lib/viewonce.js so it survives restarts.
export async function watch(ctx) {
  // a chat left out with `.autovv skip`: remember the message only in memory (so an
  // explicit .vv still works) — nothing is downloaded, saved or uploaded
  const skipped = isSkipped(ctx)
  const entry = capture(ctx.sock, ctx.msg, skipped ? { download: false, keep: false } : undefined)
  if (!entry) return false
  console.log(`[viewonce] arrived in ${ctx.isGroup ? 'group' : 'chat'} from ${ctx.senderNumber || ctx.sender} on ${ctx.shadow.id}: ${entry.type} media=${hasMedia(entry.node)}`)

  // antivv: p = send to the owner privately, g = re-post in the same chat
  const mode = ctx.db.settings().antivv || 'off'
  if (mode === 'off' || ctx.fromMe) return false
  if (skipped) return false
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

// ---------- auto view-once: chats to leave out ----------

const skipList = (ctx) => {
  const s = ctx.db.settings()
  if (!s.antivvSkip || typeof s.antivvSkip !== 'object') s.antivvSkip = {}
  return s.antivvSkip // jid -> label shown in `.autovv skipped`
}

function isSkipped(ctx) {
  const s = ctx.db.settings()
  if (s.antivvSkip?.[ctx.chat]) return true
  // a DM can arrive as a phone jid or as a lid; match the sender's number too
  return !ctx.isGroup && chatSkipped(s, ctx.msg?.key, ctx.senderNumber)
}

/** Which chat `.autovv skip|unskip` means: a number given, else the chat it is sent in. */
async function skipTarget(ctx) {
  const num = ctx.args.slice(1).join('').replace(/\D/g, '')
  if (num.length >= 8) return { jid: `${num}@s.whatsapp.net`, label: `+${num}` }
  if (ctx.isGroup) return { jid: ctx.chat, label: (await ctx.meta())?.subject || 'this group' }
  const n = String(ctx.chat).split('@')[0].split(':')[0]
  return { jid: ctx.chat, label: ctx.fromMe ? `this chat (${n})` : ctx.pushName || n }
}

async function autovvSkip(ctx, sub) {
  const list = skipList(ctx)
  if (sub === 'skipped' || sub === 'list') {
    const items = Object.entries(list)
    if (!items.length) return ctx.reply(`🙈 No chats are left out. Auto view-once works everywhere.\nSend ${config.PREFIX}autovv skip in a chat (or ${config.PREFIX}autovv skip <number>) to leave it out.`)
    return ctx.reply(`🙈 *Auto view-once is OFF in:*\n${items.map(([j, l], i) => `${i + 1}. ${l}${String(l).includes(j.split('@')[0]) ? '' : ` (${j.split('@')[0]})`}`).join('\n')}\n\n${config.PREFIX}autovv unskip <number> — turn one back on\n${config.PREFIX}autovv unskip all — turn all back on`)
  }
  if (sub === 'unskip' && String(ctx.args[1] || '').toLowerCase() === 'all') {
    const n = Object.keys(list).length
    ctx.db.settings().antivvSkip = {}; ctx.db.save()
    return ctx.reply(`✅ Auto view-once is back on in all ${n} chat(s).`)
  }
  // `.autovv unskip 2` = item 2 of `.autovv skipped`
  const pick = Number(ctx.args[1])
  if (sub === 'unskip' && Number.isInteger(pick) && pick > 0 && String(ctx.args[1]).length <= 3) {
    const entry = Object.entries(list)[pick - 1]
    if (!entry) return ctx.reply(`There is no number ${pick} in ${config.PREFIX}autovv skipped.`)
    delete list[entry[0]]; ctx.db.save()
    return ctx.reply(`✅ Auto view-once is back on for ${entry[1]}.`)
  }
  const t = await skipTarget(ctx)
  if (sub === 'skip') {
    list[t.jid] = t.label; ctx.db.save()
    const mode = ctx.db.settings().antivv || 'off'
    return ctx.reply(`🙈 Auto view-once is now OFF for ${t.label}. Every other chat stays ${mode === 'off' ? 'as set (auto view-once is currently off everywhere)' : 'on'}.\nView-once from there is no longer saved or uploaded to the cloud.\nUndo: ${config.PREFIX}autovv unskip${ctx.args[1] ? ' ' + ctx.args.slice(1).join(' ') : ''}`)
  }
  if (!list[t.jid]) return ctx.reply(`${t.label} was not left out. See ${config.PREFIX}autovv skipped.`)
  delete list[t.jid]; ctx.db.save()
  return ctx.reply(`✅ Auto view-once is back on for ${t.label}.`)
}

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
    name: 'tovid', aliases: ['tovideo'], usage: '(reply to a sticker)', short: 'Sticker → video (MP4)', desc: 'Turn an animated or still sticker into a short MP4 video', ...M,
    async run(ctx) {
      const media = pick(ctx, ['stickerMessage'])
      if (!media) return ctx.reply('Reply to a sticker.')
      await ctx.react('⏳')
      try {
        const video = await stickerToVideo(await ctx.download(media.which))
        await ctx.reply({ video, mimetype: 'video/mp4', caption: '🎥 Here is your video' })
        return ctx.react('✅')
      } catch (e) {
        await ctx.react('❌')
        return ctx.reply(`Could not make a video: ${e.message}`)
      }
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
      await cloudFirst(picked) // keep the cloud copy before showing it to anyone
      const caption = `👀 View-once${picked.caption ? `: ${picked.caption}` : ''}${whereLine(picked)}`
      // send to whoever asked, in their private chat (not the group)
      const to = ctx.fromMe ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.sender
      await ctx.sock.sendMessage(to, contentOf(picked, buf, caption))
      return ctx.react('✅')
    },
  },
  {
    name: 'autovv', aliases: ['antivv'], usage: 'p|g|off | skip|unskip [number] | skipped', short: 'Auto-save view-once (no reply needed)', desc: 'Auto-save & reveal view-once without replying .vv: p = saved + sent to you privately, g = re-posted in the same chat, off = off. "skip" turns it off for ONE chat (send it in that chat, or add a number) while every other chat stays on — view-once from there is then not saved or uploaded either; "unskip" turns that chat back on; "skipped" lists them', ...M, owner: true,
    run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      if (['skip', 'unskip', 'skipped', 'list'].includes(v)) return autovvSkip(ctx, v)
      if (!['p', 'g', 'off'].includes(v)) {
        return ctx.reply(`Auto view-once is *${ctx.db.settings().antivv || 'off'}*.\n${config.PREFIX}autovv p – auto-save every view-once + send it to you privately\n${config.PREFIX}autovv g – auto-save + re-post it in the same chat\n${config.PREFIX}autovv off – turn it off\n${config.PREFIX}autovv skip – turn it off for just this chat (or skip <number>)\n${config.PREFIX}autovv skipped – chats it is off in`)
      }
      ctx.db.settings().antivv = v; ctx.db.save()
      return ctx.reply(v === 'off' ? '✅ Auto view-once turned off.' : `✅ Auto view-once on: view-once messages will be ${v === 'p' ? 'downloaded, saved and sent to you privately as a normal photo/video' : 're-posted in the same chat'} automatically — no need to reply ${config.PREFIX}vv.\nWorks only where WhatsApp gives this linked device the media.`)
    },
  },
  {
    // Every connected number can pull back the view-once media saved for the number it is
    // using — from this computer's index or anywhere in the cloud archive under that
    // account. Media always goes privately to whoever asked, never into a group.
    name: 'fetch', aliases: ['pull'], ...M, owner: true,
    usage: '[count|all]',
    short: "Pull this number's saved view-once media",
    desc: 'Owner only: each connected number pulls the view-once photos/videos/voice notes saved for the number running it (including copies in the cloud), sent to you privately. Add a number for only that many (max 100), or "all" for everything',
    async run(ctx) {
      const accounts = accountIds(ctx.sock)
      // ctx.sock.shadow is always set in the real bot; fall back to the session id if not
      if (!accounts.length) accounts.push(String(ctx.shadow?.id || 'main'))
      const want = new Set(accounts)
      // show the phone number when we know it ("main" is only this session's internal id)
      const label = String(ctx.shadow?.number || ctx.sock?.shadow?.number || accounts.find((a) => /^\d+$/.test(a)) || accounts[0] || 'main')
        .split('@')[0].split(':')[0]
      const words = ctx.args.map((a) => String(a).toLowerCase())
      const asked = Number(words.find((a) => /^\d+$/.test(a)))
      const everything = words.includes('all')
      const LIMIT = everything ? Infinity : Number.isFinite(asked) && asked > 0 ? Math.min(100, Math.floor(asked)) : 50

      const items = allSaved(accounts).map((e) => ({ ...e, source: 'vv' }))
      // add files in this number's cloud folders that this computer's index does not know
      // (uploaded from another computer, or after the local index was cleared)
      let cloudNote = ''
      if (cloudEnabled()) {
        await ctx.react('⏳')
        const known = new Set(items.map((e) => e.cloud).filter(Boolean))
        const r = await cloudOnly('vv', known)
        if (r.ok) items.push(...r.items.filter((e) => want.has(String(e.account))))
        else cloudNote = '\n⚠️ Could not read the cloud archive, showing this server only.'
      }
      const all = items.sort((a, b) => (b.at || 0) - (a.at || 0))
      if (!all.length) return ctx.reply(`🗄️ No view-once media saved for this number (${label}).`)

      const batch = Number.isFinite(LIMIT) ? all.slice(0, LIMIT) : all
      const fromCloud = batch.filter((e) => e.remoteOnly || (!e.file && e.cloud)).length
      // always the requester's own chat, so running this in a group never leaks media there
      const to = ctx.fromMe
        ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.chat
      await ctx.reply(
        `☁️ *Fetch* — ${label}\n👀 View-once saved: *${all.length}*` +
        (fromCloud ? ` · ${fromCloud} from the cloud` : '') + cloudNote +
        (all.length > batch.length ? `\nSending the ${batch.length} most recent to you privately (${config.PREFIX}fetch all for everything)…` : '\nSending them to you privately…'))

      let sent = 0, missing = 0, failed = 0, streak = 0
      for (const e of batch) {
        const who = String(e.from || 'unknown').split('@')[0].split(':')[0]
        const when = new Date(e.at || Date.now()).toLocaleString('en-GB', { timeZone: config.TIMEZONE })
        const buf = await (e.remoteOnly ? downloadBuffer(e.cloud) : ensureMedia(ctx.sock, e)).catch(() => null)
        if (!buf?.length) { missing++; continue }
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
    // Main number only: the view-once media Shadow has kept (deleted messages with `.storage deleted`),
    // across all chats and linked numbers. Always sent privately to whoever asked.
    name: 'storage', aliases: ['vault', 'vvstorage'], ...M, owner: true,
    usage: '[count|all] | deleted | clear',
    short: 'Send saved view-once media to you privately',
    desc: 'Main number only: every view-once photo/video Shadow kept, across all chats and linked numbers, sent to you privately. "deleted" sends deleted messages instead. Add a number to send only that many (max 100), or "all" for everything. Includes everything in the cloud archive. "clear" permanently deletes EVERYTHING in the Mega account (every file, Rubbish Bin included) plus the saved media on the server (asks to confirm first)',
    async run(ctx) {
      // linked numbers and extra owners (.addsudo) may not open, send or clear storage
      if (!isMainNumber(ctx)) return ctx.reply('🔒 Storage is for the main number only.')
      const words = ctx.args.map((a) => String(a).toLowerCase())
      if (words[0] === 'clear') return clearStorage(ctx, words[1] === 'confirm')
      // view-once only, unless deleted messages are asked for by name
      const only = words.find((a) => ['vv', 'viewonce', 'deleted', 'deletes'].includes(a)) || 'vv'
      const asked = Number(words.find((a) => /^\d+$/.test(a)))
      const everything = words.includes('all')
      const LIMIT = everything ? Infinity : Number.isFinite(asked) && asked > 0 ? Math.min(100, Math.floor(asked)) : 50

      const vv = only === 'deleted' || only === 'deletes'
        ? []
        : allSaved().map((e) => ({ ...e, source: 'vv' }))
      const del = only === 'vv' || only === 'viewonce'
        ? []
        : allDeleted().map((e) => ({ ...e, source: 'deleted' }))
      // add everything uploaded to the cloud archive, not only what this server's index lists
      let cloudNote = ''
      if (cloudEnabled()) {
        await ctx.react('⏳')
        const known = new Set([...vv, ...del].map((e) => e.cloud).filter(Boolean))
        if (only !== 'deleted' && only !== 'deletes') {
          const r = await cloudOnly('vv', known)
          vv.push(...r.items)
          if (!r.ok) cloudNote = '\n⚠️ Could not read the cloud archive, showing this server only.'
        }
        if (only !== 'vv' && only !== 'viewonce') {
          const r = await cloudOnly('deleted', known)
          del.push(...r.items)
          if (!r.ok) cloudNote = '\n⚠️ Could not read the cloud archive, showing this server only.'
        }
      }
      const all = [...vv, ...del].sort((a, b) => (b.at || 0) - (a.at || 0))
      if (!all.length) {
        const what = only === 'vv' || only === 'viewonce' ? 'view-once media'
          : only === 'deleted' || only === 'deletes' ? 'deleted messages' : 'view-once media or deleted messages'
        return ctx.reply(`🗄️ No ${what} saved yet.`)
      }

      const batch = Number.isFinite(LIMIT) ? all.slice(0, LIMIT) : all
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
        `🗄️ *Shadow storage*\n${only === 'vv' || only === 'viewonce' ? `👀 view-once: *${vv.length}*` : `🗑️ deleted: *${del.length}*`}` +
        (counts ? `\n${counts}` : '') + cloudNote +
        (cloudEnabled() ? `\n☁️ ${all.filter((e) => e.cloud).length} in the cloud` : '') +
        (all.length > batch.length ? `\nSending the ${batch.length} most recent to you privately (${config.PREFIX}storage all for everything)…` : '\nSending them to you privately…'))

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
        const buf = await (e.remoteOnly ? downloadBuffer(e.cloud)
          : deleted ? ensureDeletedMedia(e) : ensureMedia(ctx.sock, e)).catch(() => null)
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

async function clearStorage(ctx, confirmed) {
  const who = ctx.senderNumber || ctx.sender
  const vvLocal = allSaved().length
  const delLocal = allDeleted().filter((e) => e.kind !== 'text').length
  if (!confirmed || !(pendingClear.get(who) > Date.now())) {
    let cloudCount = ''
    if (cloudEnabled()) {
      const n = await clearCount()
      const where = megaNative() ? `your WHOLE Mega account (${config.MEGA_EMAIL}), Rubbish Bin included — not only Shadow's files` : remotePath()
      cloudCount = n === null ? `\n☁️ Cloud: could not count the files in ${where}` : `\n☁️ Cloud: *${n}* file(s) in ${where}`
    }
    pendingClear.set(who, Date.now() + CLEAR_WINDOW)
    return ctx.reply(
      '⚠️ *Clear storage*\n' +
      `This permanently deletes EVERYTHING ${megaNative() ? 'in your Mega account' : 'in the cloud archive folder'}, plus every saved view-once and deleted-message photo/video/voice note on the server.\n` +
      `💾 On the server: 👀 ${vvLocal} view-once, 🗑️ ${delLocal} deleted media${cloudCount}\n` +
      'Deleted *text* messages are kept. This cannot be undone.\n\n' +
      `Send *${config.PREFIX}storage clear confirm* within 1 minute to go ahead.`)
  }
  pendingClear.delete(who)
  await ctx.react('⏳')
  const notes = []
  let cloudRemoved = 0
  if (cloudEnabled()) {
    // Mega: the whole account; another remote: the whole archive folder
    const r = await clearCloud()
    if (!r.ok) notes.push(`⚠️ Could not clear the cloud: ${String(r.err || '').split('\n')[0]}`)
    else cloudRemoved = r.removed || 0
  }
  const local = clearSaved() + clearDeletedMedia()
  await ctx.react('✅')
  return ctx.reply(
    '🧹 *Storage cleared*\n' +
    `💾 ${local} file(s) removed from the server` +
    (cloudEnabled() ? `\n☁️ ${cloudRemoved} file(s) removed from the cloud` : '') +
    (notes.length ? `\n${notes.join('\n')}` : ''))
}
