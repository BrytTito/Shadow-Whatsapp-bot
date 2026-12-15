// Cloud archive: status, a manual push, and a connection test (Google Drive via rclone).
import fs from 'node:fs'
import config from '../config.js'
import { cloudStatus, cloudRetry, rclone, remotePath } from '../lib/cloud.js'
import { archiveSaved, pendingSaved } from '../lib/viewonce.js'
import { archiveDeleted, pendingDeleted } from '../lib/deleted.js'

const O = { category: 'owner', owner: true }
const MB = 1024 * 1024
const sizeOf = (file) => { try { return fs.statSync(file).size } catch { return 0 } }

const when = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { timeZone: config.TIMEZONE }) : 'never')
const humanSize = (bytes) => (bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
const minutes = (ms) => Math.max(1, Math.round(ms / 60_000))
const line = (err) => String(err || '').trim().split('\n').filter(Boolean).slice(-1)[0] || 'unknown error'

export const commands = [
  {
    name: 'cloud', aliases: ['drive', 'archive'], usage: '[now|test|status]', ...O,
    short: 'Cloud archive status, push now, test Drive',
    desc: 'Owner only: show where Shadow uploads saved view-once media and deleted messages (Google Drive through rclone). "now" uploads everything immediately, "test" checks the connection',
    async run(ctx) {
      const sub = (ctx.args[0] || 'status').toLowerCase()
      const s = cloudStatus()

      if (sub === 'test') {
        if (!config.CLOUD_REMOTE) return ctx.reply('☁️ Cloud archive is off. Set CLOUD_REMOTE (e.g. gdrive:Shadow) in config.env, then restart Shadow.')
        if (!s.binary) return ctx.reply('☁️ rclone is not installed. Install it (or set RCLONE_PATH in config.env) and try again.')
        cloudRetry()
        await ctx.reply(`🧪 Testing ${config.CLOUD_REMOTE}…`)
        const r = await rclone(['lsd', remotePath(), '--max-depth', '1'], { timeout: 60_000 })
        if (!r.ok) {
          return ctx.reply(`❌ ${config.CLOUD_REMOTE} is not reachable.\n${line(r.err || r.code)}\n\n` +
            'If the login expired, run "rclone config reconnect gdrive:" on this computer.')
        }
        return ctx.reply(`✅ ${config.CLOUD_REMOTE} works.\n${r.text.trim() || '(no folders yet — Shadow will create them on the first upload)'}`)
      }

      if (sub === 'now' || sub === 'sync' || sub === 'upload') {
        if (!s.enabled) {
          return ctx.reply(config.CLOUD_REMOTE
            ? '☁️ rclone is not installed, so nothing can be uploaded. Set RCLONE_PATH in config.env.'
            : '☁️ Cloud archive is off. Set CLOUD_REMOTE=gdrive:Shadow in config.env, then restart Shadow.')
        }
        const vv = pendingSaved()
        const del = pendingDeleted()
        const total = vv.length + del.length
        if (!total) return ctx.reply('☁️ Everything is already in the cloud. Nothing to upload.')
        cloudRetry()
        await ctx.reply(`☁️ Uploading ${total} file${total === 1 ? '' : 's'} (${vv.length} view-once, ${del.length} deleted)…`)
        const a = await archiveSaved()
        const b = await archiveDeleted()
        const uploaded = a.uploaded + b.uploaded
        const failed = a.failed + b.failed
        const after = cloudStatus()
        return ctx.reply(`☁️ Upload finished.\n✅ ${uploaded} uploaded${failed ? `\n⚠️ ${failed} failed${after.lastError ? `: ${after.lastError}` : ''}` : ''}` +
          (failed ? '\nThey stay on this computer and Shadow retries later.' : ''))
      }

      // status
      const vv = pendingSaved()
      const del = pendingDeleted()
      const savedTotal = allBytes()
      const waiting = vv.length + del.length
      const head = s.enabled
        ? `✅ On — \`${s.remote}\``
        : config.CLOUD_REMOTE ? '❌ Off — rclone is not installed' : '❌ Off — CLOUD_REMOTE is empty'
      const t = [
        '☁️ *Cloud archive*',
        head,
        s.binary ? `rclone: ${s.binary}` : 'rclone: not found',
        `Local copies: kept ${config.CLOUD_KEEP_DAYS} day${config.CLOUD_KEEP_DAYS === 1 ? '' : 's'} after upload`,
        `Waiting to upload: *${waiting}* (👀 ${vv.length} view-once, 🗑️ ${del.length} deleted)`,
        `Last upload: ${when(s.lastSuccess)}`,
      ]
      if (s.pausedMs > 0) t.push(`⏸️ Uploads paused for ${minutes(s.pausedMs)} more min after: ${s.lastError}`)
      t.push(
        '',
        `🗄️ Saved now: ${vv.length} file(s)` + (savedTotal ? ` (${humanSize(savedTotal)} on this computer)` : ''),
        `Commands: ${config.PREFIX}cloud now — upload everything now`,
        `${config.PREFIX}cloud test — check Google Drive`,
      )
      return ctx.reply(t.filter((x) => x !== null).join('\n'))
    },
  },
]

// bytes currently held for view-once + deleted media (0 when nothing is saved)
function allBytes() {
  let total = 0
  for (const list of [pendingSaved(), pendingDeleted()]) {
    for (const e of list) {
      try { total += sizeOf(e.file) } catch {}
    }
  }
  return total
}
