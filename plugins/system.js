// .update (check GitHub for new code), .update now (install it and restart), .reboot
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import AdmZip from 'adm-zip'
import config from '../config.js'
import { flushAll } from '../lib/db.js'
import { restartSession, restartAll } from '../lib/sessions.js'

const REPO = process.env.UPDATE_REPO || 'BrytTito/Shadow-Whatsapp-bot'
const BRANCH = process.env.UPDATE_BRANCH || 'main'
const VERSION_FILE = path.join(path.dirname(config.DATA_FILE), 'version.json')
const RESTART_CODE = 3 // start-shadow.bat starts Shadow again when it exits with this
// never overwritten by an update: your settings, logins, data and the running start script
const KEEP = [/^config\.env$/, /^session\//, /^sessions\//, /^data\//, /^logs\//, /^saved\//, /^media\/menu\./, /^node_modules\//, /\.bat$/]

const SYS = { category: 'system', owner: true }

const current = () => { try { return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')).sha } catch { return null } }
const gh = async (url) => {
  const res = await fetch(url, { headers: { 'user-agent': 'shadow-bot', accept: 'application/vnd.github+json' } })
  if (!res.ok) throw new Error(`GitHub said ${res.status}`)
  return res
}

export function reboot(code = RESTART_CODE) {
  flushAll()
  setTimeout(() => process.exit(code), 1500)
}

function npmInstall() {
  return new Promise((resolve) => {
    const p = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], { shell: true, stdio: 'inherit' })
    p.on('close', resolve)
    p.on('error', () => resolve(1))
  })
}

export const commands = [
  {
    name: 'update', usage: '[now]', short: 'Check for updates · now = install + restart', desc: 'Check GitHub for a newer Shadow; "update now" installs it and restarts the whole bot (new code is shared by every number, so all numbers reconnect). Any number\'s owner can run it.', ...SYS,
    async run(ctx) {
      const latest = await (await gh(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`)).json()
      const have = current()

      if (ctx.args[0]?.toLowerCase() !== 'now') {
        if (have === latest.sha) return ctx.reply(`✅ Shadow is up to date (${latest.sha.slice(0, 7)}).`)
        let changes = ''
        if (have) {
          const cmp = await (await gh(`https://api.github.com/repos/${REPO}/compare/${have}...${latest.sha}`)).json().catch(() => null)
          changes = (cmp?.commits || []).slice(-10).map((c) => '• ' + c.commit.message.split('\n')[0]).join('\n')
        }
        return ctx.reply(`🆕 *Update available* (${latest.sha.slice(0, 7)})\n${changes || '• ' + latest.commit.message.split('\n')[0]}\n\nSend *${config.PREFIX}update now* to install it.`)
      }

      if (have === latest.sha) return ctx.reply('✅ Already up to date. Nothing to install.')
      await ctx.reply('⬇️ Downloading the latest Shadow…')
      const zipBuf = Buffer.from(await (await gh(`https://codeload.github.com/${REPO}/zip/refs/heads/${BRANCH}`)).arrayBuffer())
      const zip = new AdmZip(zipBuf)
      const oldPkg = fs.existsSync('package.json') ? fs.readFileSync('package.json', 'utf8') : ''
      let written = 0
      for (const e of zip.getEntries()) {
        if (e.isDirectory) continue
        const rel = e.entryName.split('/').slice(1).join('/') // drop the "repo-main/" top folder
        if (!rel || KEEP.some((r) => r.test(rel))) continue
        fs.mkdirSync(path.dirname(rel) || '.', { recursive: true })
        fs.writeFileSync(rel, e.getData())
        written++
      }
      fs.mkdirSync(path.dirname(VERSION_FILE), { recursive: true })
      fs.writeFileSync(VERSION_FILE, JSON.stringify({ sha: latest.sha, at: new Date().toISOString() }))
      if (fs.readFileSync('package.json', 'utf8') !== oldPkg) {
        await ctx.reply('📦 Installing new packages…')
        await npmInstall()
      }
      await ctx.reply(`✅ Updated ${written} files to ${latest.sha.slice(0, 7)}. Restarting…`)
      reboot()
    },
  },
  {
    name: 'reboot', aliases: ['restart'], short: 'Restart your number (owner: all numbers)', desc: 'Reconnect your own number. Run from the main owner number it reconnects every linked number; from any other number it reconnects only that one. No new code — use .update now for that.', ...SYS,
    async run(ctx) {
      // the main bot owner reboots every socket; any other number reboots only its own
      const isMainOwner = (ctx.senderNumber && config.OWNER_NUMBER.includes(ctx.senderNumber)) || (ctx.fromMe && ctx.shadow.isMain)
      try {
        if (isMainOwner) {
          await ctx.reply('🔄 Reconnecting *all* linked numbers… back in a few seconds.')
          await restartAll()
        } else {
          await ctx.reply('🔄 Reconnecting this number… back in a few seconds.')
          await restartSession(ctx.shadow.id)
        }
      } catch (e) {
        await ctx.reply('❌ Could not reconnect: ' + e.message).catch(() => {})
      }
    },
  },
]
