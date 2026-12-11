// Stickers and media tools.
import config from '../config.js'
import { downloadMediaMessage } from 'baileys'
import { imageToSticker, videoToSticker, stickerToImage, addExif } from '../lib/sticker.js'
import { unwrap } from '../lib/context.js'

// keep the full copy of view-once messages as they arrive, so .vv can open them later
const viewOnce = new Map()
const VO_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
export function watch(ctx) {
  const raw = ctx.msg.message || {}
  const inner = ctx.message?.[ctx.type]
  if (VO_KEYS.some((k) => raw[k]) || inner?.viewOnce) {
    viewOnce.set(ctx.msg.key.id, ctx.msg)
    if (viewOnce.size > 200) viewOnce.delete(viewOnce.keys().next().value)
  }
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
    name: 'sticker', aliases: ['s', 'stiker'], usage: '(reply to image/video)', desc: 'Turn an image, GIF or short video into a sticker. Add "crop" to fill the square.', ...M,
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
    name: 'vv', usage: '(reply to view-once)', desc: 'Re-send a view-once photo/video/voice note to you privately (owner only)', ...M, owner: true,
    async run(ctx) {
      if (!ctx.quoted) return ctx.reply('Reply to a view-once message with ' + config.PREFIX + 'vv')
      // Two copies may hold the media: the quoted copy (filled in when you reply from the phone
      // that received the view-once) and the full copy Shadow saved when it arrived. Use whichever has it.
      const MEDIA = ['imageMessage', 'videoMessage', 'audioMessage']
      const pick = (m) => { const t = Object.keys(m || {}).find((k) => MEDIA.includes(k)); return t ? { message: m, type: t, node: m[t] } : null }
      const saved = viewOnce.get(ctx.quoted.id)
      const options = [pick(ctx.quoted.message), saved && pick(unwrap(saved.message))].filter(Boolean)
      if (!options.length) return ctx.reply('Reply to a view-once photo, video or voice note.')
      const found = options.find((o) => o.node.directPath || o.node.url)
      // what WhatsApp actually sent — written to logs/shadow.log for troubleshooting
      const describe = (o) => o ? `${o.type}{directPath:${!!o.node.directPath},url:${!!o.node.url},mediaKey:${!!o.node.mediaKey}}` : 'none'
      console.log(`[vv] account ${ctx.shadow.id} fromMe=${ctx.fromMe} quotedKeys=${Object.keys(ctx.quoted.raw || {}).join(',')} quoted=${describe(pick(ctx.quoted.message))} saved=${describe(saved && pick(unwrap(saved.message)))}`)
      if (!found) {
        return ctx.reply("😕 WhatsApp didn't send this view-once's media to Shadow. View-once media only goes to the phone it was sent to, so reply with .vv from *that phone*, on a number that's linked to Shadow (use .pair to link it).")
      }
      const { message, type, node } = found
      const original = found.message === ctx.quoted.message ? null : saved
      await ctx.react('⏳')
      const buf = await downloadMediaMessage(
        { key: original?.key || { remoteJid: ctx.chat, id: ctx.quoted.id, participant: ctx.quoted.sender }, message },
        'buffer', {}, { reuploadRequest: ctx.sock.updateMediaMessage },
      )
      const caption = `👀 View-once${node.caption ? `: ${node.caption}` : ''}`
      const content = type === 'imageMessage' ? { image: buf, caption }
        : type === 'videoMessage' ? { video: buf, caption }
          : { audio: buf, mimetype: node.mimetype || 'audio/ogg; codecs=opus', ptt: true }
      // send to whoever asked, in their private chat (not the group)
      const to = ctx.fromMe ? ctx.sock.user.id.split(':')[0] + '@s.whatsapp.net'
        : ctx.senderNumber ? ctx.senderNumber + '@s.whatsapp.net' : ctx.sender
      await ctx.sock.sendMessage(to, content)
      return ctx.react('✅')
    },
  },
]
