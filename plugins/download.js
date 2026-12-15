// .download: save the video or photos behind a social media link.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'
import { withDownload, linksIn, siteOf, siteNames, DownloadError } from '../lib/download.js'
import { cloudEnabled, uploadFile } from '../lib/cloud.js'

const CLOUD_WAIT = 2 * 60_000 // then send anyway, the upload carries on
const within = (job, ms) => {
  let timer
  return Promise.race([job, new Promise((r) => { timer = setTimeout(() => r(undefined), ms) })]).finally(() => clearTimeout(timer))
}

// Upload every file; resolves to how many arrived.
async function toCloud(files, ctx) {
  // the names have to be unique in the cloud, and say when and for whom
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
  for (const f of files) {
    const named = path.join(path.dirname(f.file), `${stamp}_${ctx.senderNumber || 'unknown'}_${path.basename(f.file)}`)
    fs.renameSync(f.file, named)
    f.file = named
  }
  let saved = 0
  for (const f of files) if (await uploadFile(f.file, `downloads/${ctx.shadow.id}`)) saved++
  if (saved < files.length) console.error(`[download] ${files.length - saved} of ${files.length} file(s) did not reach the cloud`)
  return saved
}

export const commands = [
  {
    name: 'download', aliases: ['dl'], usage: '(reply to a link) | link', short: 'Download from TikTok, YouTube, IG…',
    desc: `Reply to a message with a link, or type the link after the command, to get its video or photos. Works with ${siteNames.join(', ')}`, category: 'media',
    async run(ctx) {
      const links = [...linksIn(ctx.text), ...linksIn(ctx.quoted?.text)]
      if (!links.length) return ctx.reply(`Reply to a message that has a link with *${config.PREFIX}download*, or type ${config.PREFIX}download <link>`)
      const link = links.find(siteOf)
      if (!link) return ctx.reply(`I cannot download from that site. I can do:\n${siteNames.join(', ')}`)
      await ctx.react('⏳')
      try {
        await withDownload(link, async (files, site) => {
          // cloud first, like all other media
          const upload = cloudEnabled() ? toCloud(files, ctx) : null
          let cloudLine = ''
          if (upload) {
            const saved = await within(upload, CLOUD_WAIT)
            if (ctx.isOwner) cloudLine = saved === files.length ? '\n☁️ Saved to the cloud' : saved === undefined ? '\n☁️ Still uploading to the cloud' : '\n⚠️ Cloud upload failed'
          }
          for (const [i, f] of files.entries()) {
            const caption = `📥 ${site}${files.length > 1 ? ` (${i + 1}/${files.length})` : ''}${i ? '' : cloudLine}`
            const media = { url: f.file } // read from disk, so big videos do not fill the memory
            await ctx.reply(f.kind === 'document' ? { document: media, mimetype: f.mimetype, fileName: path.basename(f.file), caption }
              : f.kind === 'audio' ? { audio: media, mimetype: f.mimetype }
                : { [f.kind]: media, mimetype: f.mimetype, caption })
          }
          // the files are deleted from the server after this, so let a slow upload finish first
          if (upload) await within(upload, 2 * CLOUD_WAIT)
        })
        return ctx.react('✅')
      } catch (e) {
        await ctx.react('❌')
        if (!(e instanceof DownloadError)) console.error('[download] failed:', e.message)
        return ctx.reply(`❌ ${e instanceof DownloadError ? e.message : 'Something went wrong with that download. Try again later.'}`)
      }
    },
  },
]
