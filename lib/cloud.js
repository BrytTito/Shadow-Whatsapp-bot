// Cloud archive through rclone (Google Drive, OneDrive, Mega, S3…).
//
// Files are uploaded as soon as they are saved and the local copy is deleted later by
// lib/cleanup.js, only after the upload succeeded. `.storage` reads the archive back.
// Every rclone process is serialised through one queue so a burst of view-once media
// cannot start ten uploads at once.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import config from '../config.js'
import { megaUpload, megaDownload, megaList, megaTest, megaDeleteFolder, megaCountAll, megaWipeAccount, resetMega } from './mega.js'

let cachedBin
let queue = Promise.resolve()

// Upload health. A wrong/expired Google Drive login must not make Shadow spawn rclone
// for every saved file until the owner notices: after a failure uploads pause and retry
// with a growing delay. `.cloud now` / `.cloud test` clear the pause.
const health = { failures: 0, lastError: '', lastSuccess: 0, backoffUntil: 0 }
const BACKOFF_MIN = 60_000
const BACKOFF_MAX = 30 * 60_000

function noteFailure(message) {
  health.failures++
  health.lastError = String(message || 'upload failed').split('\n')[0].slice(0, 300)
  const wait = Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** Math.min(5, health.failures - 1))
  health.backoffUntil = Date.now() + wait
}

function noteSuccess() {
  health.failures = 0
  health.lastError = ''
  health.backoffUntil = 0
  health.lastSuccess = Date.now()
}

/** Mega through the built-in megajs library (MEGA_EMAIL + MEGA_PASSWORD), no rclone. */
export function megaNative() {
  return !!(config.MEGA_EMAIL && config.MEGA_PASSWORD && /^mega:/i.test(config.CLOUD_REMOTE))
}

/** Is the currently configured remote usable? */
export function cloudEnabled() {
  return !!config.CLOUD_REMOTE && (megaNative() || !!rclonePath())
}

/** Check the login and list the folders in the archive, for `.cloud test`. */
export async function testCloud() {
  try {
    if (megaNative()) return { ok: true, folders: await megaTest(remotePath()) }
    const r = await rclone(['lsf', remotePath(), '--dirs-only'], { timeout: 60_000 })
    if (!r.ok) return { ok: false, err: r.err || String(r.code) }
    return { ok: true, folders: r.text.split('\n').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean) }
  } catch (e) {
    return { ok: false, err: e.message }
  }
}

/** Upload health plus what is configured, for `.cloud`. */
export function cloudStatus() {
  return {
    enabled: cloudEnabled(),
    remote: config.CLOUD_REMOTE || '',
    binary: megaNative() ? 'built-in Mega (megajs)' : rclonePath(),
    keepDays: config.CLOUD_KEEP_DAYS,
    failures: health.failures,
    lastError: health.lastError,
    lastSuccess: health.lastSuccess,
    pausedMs: Math.max(0, health.backoffUntil - Date.now()),
  }
}

/** Forget recorded failures (the owner asked to try again / test the connection). */
export function cloudRetry() {
  health.failures = 0
  health.lastError = ''
  health.backoffUntil = 0
}

/** Find rclone: RCLONE_PATH, the bundled ShadowTools copy, PATH, then Program Files. */
export function rclonePath() {
  if (cachedBin !== undefined) return cachedBin
  const exe = process.platform === 'win32' ? 'rclone.exe' : 'rclone'
  const named = [
    process.env.RCLONE_PATH,
    path.resolve('tools', 'bin', exe), // downloaded by ensureRclone()
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ShadowTools', exe) : null,
    process.platform === 'win32' ? 'C:\\Program Files\\rclone\\rclone.exe' : '/usr/bin/rclone',
    '/usr/local/bin/rclone',
  ].filter(Boolean)
  for (const c of named) {
    try { if (fs.existsSync(c)) { cachedBin = c; return c } } catch {}
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const c = path.join(dir, exe)
    try { if (fs.existsSync(c)) { cachedBin = c; return c } } catch {}
  }
  cachedBin = null
  return null
}

/** Join a path inside the configured remote, e.g. viewonce/main/a.jpg. */
export function remotePath(...parts) {
  const root = config.CLOUD_REMOTE.replace(/[\\/]+$/, '')
  const rest = parts.filter(Boolean).map((p) => String(p).replace(/^[\\/]+|[\\/]+$/g, ''))
  return [root, ...rest].filter(Boolean).join('/')
}

export function cloudIdle() {
  return queue
}

function enqueue(fn) {
  const next = queue.then(fn, fn)
  queue = next.then(() => {}, () => {})
  return next
}

// ---------- automatic setup for hosting panels ----------

const RCLONE_ARCH = { x64: 'amd64', arm64: 'arm64', arm: 'arm-v7', ia32: '386' }

/**
 * Make sure rclone exists when the cloud archive is on. On Linux/macOS hosts (Bot-Hosting
 * and similar) where nobody can install programs, download the official build from
 * downloads.rclone.org into tools/bin/. Safe to call more than once.
 */
export async function ensureRclone() {
  if (!config.CLOUD_REMOTE || megaNative() || rclonePath() || !config.RCLONE_AUTO_INSTALL) return rclonePath()
  const os = { linux: 'linux', darwin: 'osx' }[process.platform]
  const arch = RCLONE_ARCH[process.arch]
  if (!os || !arch) return null
  const url = `https://downloads.rclone.org/rclone-current-${os}-${arch}.zip`
  const dir = path.resolve('tools', 'bin')
  const zipFile = path.resolve('tools', 'rclone-download.zip')
  try {
    console.log('[cloud] rclone not found, downloading it…')
    fs.mkdirSync(dir, { recursive: true })
    const res = await fetch(url)
    if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`)
    fs.writeFileSync(zipFile, Buffer.from(await res.arrayBuffer()))
    const target = path.join(dir, 'rclone')
    // the system unzip uses far less memory; adm-zip is the fallback
    const unzipped = await new Promise((resolve) => {
      try {
        const p = spawn('unzip', ['-o', '-j', zipFile, '*/rclone', '-d', dir])
        p.on('error', () => resolve(false))
        p.on('close', (code) => resolve(code === 0 && fs.existsSync(target)))
      } catch { resolve(false) }
    })
    if (!unzipped) {
      const { default: AdmZip } = await import('adm-zip')
      const entry = new AdmZip(zipFile).getEntries().find((e) => /\/rclone$/.test(e.entryName))
      if (!entry) throw new Error('rclone is missing from the download')
      fs.writeFileSync(target, entry.getData())
    }
    fs.chmodSync(target, 0o755)
    cachedBin = undefined
    console.log(`[cloud] rclone installed at ${target}`)
  } catch (e) {
    console.error('[cloud] could not install rclone:', e.message)
  } finally {
    try { fs.rmSync(zipFile, { force: true }) } catch {}
  }
  return rclonePath()
}

let megaEnv // undefined = not prepared yet, null = not used

/** Run rclone once with some text on stdin; resolves to trimmed stdout or null. */
function runWithInput(bin, args, input) {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, args, { windowsHide: true })
      const out = []
      p.stdout.on('data', (d) => out.push(d))
      p.on('error', () => resolve(null))
      p.on('close', (code) => resolve(code === 0 ? Buffer.concat(out).toString().trim() : null))
      p.stdin.end(input)
    } catch { resolve(null) }
  })
}

/**
 * MEGA_EMAIL / MEGA_PASSWORD become an rclone "mega" remote held only in environment
 * variables (no config file on disk). The password is passed to rclone scrambled, the
 * way rclone expects, and never appears on a command line.
 */
async function extraEnv(bin) {
  if (megaEnv !== undefined) return megaEnv
  megaEnv = null
  if (!config.MEGA_EMAIL || !config.MEGA_PASSWORD) return megaEnv
  const obscured = await runWithInput(bin, ['obscure', '-'], config.MEGA_PASSWORD)
  if (!obscured) {
    megaEnv = undefined // try again next time
    throw new Error('rclone could not read MEGA_PASSWORD')
  }
  megaEnv = {
    RCLONE_CONFIG_MEGA_TYPE: 'mega',
    RCLONE_CONFIG_MEGA_USER: config.MEGA_EMAIL,
    RCLONE_CONFIG_MEGA_PASS: obscured,
    RCLONE_CONFIG_MEGA_USE_HTTPS: 'true',
  }
  return megaEnv
}

async function run(args, { timeout = 5 * 60_000 } = {}) {
  const bin = rclonePath()
  if (!bin) return { ok: false, code: 'missing', out: Buffer.alloc(0), text: '', err: 'rclone is not installed' }
  let env
  try {
    const extra = await extraEnv(bin)
    if (extra) env = { ...process.env, ...extra }
  } catch (e) {
    return { ok: false, code: 'login', out: Buffer.alloc(0), text: '', err: e.message }
  }
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { windowsHide: true, ...(env ? { env } : {}) })
    } catch (e) {
      return resolve({ ok: false, code: 'spawn', out: Buffer.alloc(0), text: '', err: e.message })
    }
    const out = []
    const err = []
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      resolve({ ok: false, code: 'timeout', out: Buffer.concat(out), text: Buffer.concat(out).toString(), err: 'timed out' })
    }, timeout)
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, code: 'spawn', out: Buffer.concat(out), text: Buffer.concat(out).toString(), err: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        ok: code === 0,
        code,
        out: Buffer.concat(out),
        text: Buffer.concat(out).toString(),
        err: Buffer.concat(err).toString(),
      })
    })
  })
}

/** Raw rclone call, for the `.cloud` command. */
export function rclone(args, opts) {
  return enqueue(() => run(args, opts))
}

/**
 * Upload one file. Resolves to the remote path on success, or null when cloud is off
 * or the upload failed. The local file is left in place either way.
 */
export function uploadFile(localFile, remoteDir) {
  if (!cloudEnabled() || !localFile || !fs.existsSync(localFile)) return Promise.resolve(null)
  if (Date.now() < health.backoffUntil) return Promise.resolve(null)
  const remote = remotePath(remoteDir, path.basename(localFile))
  if (megaNative()) {
    return enqueue(async () => {
      try {
        const done = await megaUpload(localFile, remotePath(remoteDir))
        noteSuccess()
        return done
      } catch (e) {
        console.error(`[cloud] upload of ${path.basename(localFile)} failed: ${e.message}`)
        resetMega()
        noteFailure(e.message)
        return null
      }
    })
  }
  return enqueue(async () => {
    const r = await run(['copyto', localFile, remote, '--stats-one-line', '--log-level', 'ERROR'])
    if (!r.ok) {
      const why = (r.err || String(r.code)).trim()
      console.error(`[cloud] upload of ${path.basename(localFile)} failed: ${why}`)
      noteFailure(why)
      return null
    }
    noteSuccess()
    return remote
  })
}

/** Download a remote file into memory (used by .storage and .vv after the local copy moved). */
export function downloadBuffer(remoteFile) {
  if (!cloudEnabled() || !remoteFile) return Promise.resolve(null)
  if (megaNative()) {
    return enqueue(async () => {
      try {
        return await megaDownload(remoteFile)
      } catch (e) {
        console.error(`[cloud] download of ${remoteFile} failed: ${e.message}`)
        resetMega()
        return null
      }
    })
  }
  return enqueue(async () => {
    const r = await run(['cat', remoteFile], { timeout: 2 * 60_000 })
    if (!r.ok || !r.out.length) {
      if (!r.ok) console.error(`[cloud] download of ${remoteFile} failed: ${(r.err || String(r.code)).trim()}`)
      return null
    }
    return r.out
  })
}

/**
 * Every file under a remote folder, sub-folders included: [{ Path, Size, ModTime }] with
 * Path relative to that folder (e.g. "main/2026-12-15T01-00_233….jpg"). Null when unavailable.
 */
export async function listTree(remoteDir) {
  if (!cloudEnabled()) return null
  if (megaNative()) {
    try { return await enqueue(() => megaList(remotePath(remoteDir), true)) } catch (e) {
      console.error(`[cloud] listing ${remoteDir} failed: ${e.message}`)
      resetMega()
      return null
    }
  }
  const r = await rclone(['lsjson', remotePath(remoteDir), '--files-only', '--recursive'], { timeout: 3 * 60_000 })
  if (!r.ok) {
    if (/directory not found|not found/i.test(r.err || '')) return []
    console.error(`[cloud] listing ${remoteDir} failed: ${(r.err || String(r.code)).trim()}`)
    return null
  }
  try {
    const list = JSON.parse(r.text || '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return null
  }
}

/** List files under a remote folder: [{ Path, Size, ModTime }]. Null when unavailable. */
export async function listRemote(remoteDir) {
  if (!cloudEnabled()) return null
  if (megaNative()) {
    try { return await enqueue(() => megaList(remotePath(remoteDir), false)) } catch (e) {
      console.error(`[cloud] listing ${remoteDir} failed: ${e.message}`)
      resetMega()
      return null
    }
  }
  const r = await rclone(['lsjson', remotePath(remoteDir), '--files-only'], { timeout: 60_000 })
  if (!r.ok) {
    // an empty/missing folder is not an error for callers
    if (/directory not found|not found/i.test(r.err || '')) return []
    console.error(`[cloud] listing ${remoteDir} failed: ${(r.err || String(r.code)).trim()}`)
    return null
  }
  try {
    const list = JSON.parse(r.text || '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return null
  }
}

/**
 * Permanently delete an archive folder from the cloud ('' = the whole CLOUD_REMOTE folder).
 * Resolves to { ok, removed } — removed is the number of files (null when unknown).
 */
export async function clearRemote(remoteDir) {
  if (!cloudEnabled()) return { ok: true, removed: 0 }
  if (megaNative()) {
    try {
      return { ok: true, removed: await enqueue(() => megaDeleteFolder(remotePath(remoteDir))) }
    } catch (e) {
      resetMega()
      return { ok: false, err: e.message }
    }
  }
  const before = await listTree(remoteDir)
  const r = await rclone(['purge', remotePath(remoteDir)], { timeout: 10 * 60_000 })
  if (!r.ok && !/directory not found|not found/i.test(r.err || '')) return { ok: false, err: r.err || String(r.code) }
  return { ok: true, removed: before ? before.length : null }
}

/** Number of files `.storage clear` would delete (null when unknown). */
export async function clearCount() {
  if (!cloudEnabled()) return 0
  if (megaNative()) {
    try { return await enqueue(() => megaCountAll()) } catch { resetMega(); return null }
  }
  const all = await listTree('')
  return all ? all.length : null
}

/**
 * `.storage clear`: with Mega (MEGA_EMAIL) wipe the WHOLE Mega account, Rubbish Bin
 * included; with an rclone remote wipe the CLOUD_REMOTE folder.
 */
export async function clearCloud() {
  if (!cloudEnabled()) return { ok: true, removed: 0 }
  if (megaNative()) {
    try {
      return { ok: true, removed: await enqueue(() => megaWipeAccount()) }
    } catch (e) {
      resetMega()
      return { ok: false, err: e.message }
    }
  }
  return clearRemote('')
}
