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

/** Is the currently configured remote usable? */
export function cloudEnabled() {
  return !!config.CLOUD_REMOTE && !!rclonePath()
}

/** Upload health plus what is configured, for `.cloud`. */
export function cloudStatus() {
  return {
    enabled: cloudEnabled(),
    remote: config.CLOUD_REMOTE || '',
    binary: rclonePath(),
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

function run(args, { timeout = 5 * 60_000 } = {}) {
  const bin = rclonePath()
  if (!bin) return Promise.resolve({ ok: false, code: 'missing', out: Buffer.alloc(0), text: '', err: 'rclone is not installed' })
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { windowsHide: true })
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
  return enqueue(async () => {
    const r = await run(['cat', remoteFile], { timeout: 2 * 60_000 })
    if (!r.ok || !r.out.length) {
      if (!r.ok) console.error(`[cloud] download of ${remoteFile} failed: ${(r.err || String(r.code)).trim()}`)
      return null
    }
    return r.out
  })
}

/** List files under a remote folder: [{ Path, Size, ModTime }]. Null when unavailable. */
export async function listRemote(remoteDir) {
  if (!cloudEnabled()) return null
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
