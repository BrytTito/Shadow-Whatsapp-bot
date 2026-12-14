// View-once media: catch it the moment it arrives and keep a copy on this computer.
//
// WhatsApp only gives a linked device (this bot) the media of a view-once message
// once, and the download link expires. So we download immediately, write the file to
// saved/viewonce/<account>/ and remember it in saved/viewonce/index.json. `.vv` and
// antivv can then resend it later — even after a restart.
import fs from 'node:fs'
import path from 'node:path'
import { downloadMediaMessage, getContentType } from 'baileys'
import { unwrap } from './context.js'

export const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage']
const VO_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
const LIMIT = 300
const DOWNLOAD_TIMEOUT = 30_000
const ROOT = path.join('saved', 'viewonce')
const INDEX = path.join(ROOT, 'index.json')

const entries = new Map() // message id -> entry
let loaded = false

const accountOf = (sock) => String(sock?.shadow?.id || 'main')

// a media node we can actually fetch (a bare `viewOnce: true` has nothing to download)
export const hasMedia = (node) => !!(node?.mediaKey && (node?.directPath || node?.url))

function timeout(promise, ms, label) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

function extOf(type) {
  return type === 'imageMessage' ? 'jpg' : type === 'videoMessage' ? 'mp4' : 'ogg'
}

function whoOf(key = {}) {
  return String(key.participantAlt || key.participant || key.remoteJidAlt || key.remoteJid || 'unknown')
    .split('@')[0].split(':')[0].replace(/[^0-9a-z]/gi, '') || 'unknown'
}

// ---------- index on disk ----------

function readIndex() {
  if (loaded) return
  loaded = true
  let list = []
  try { list = JSON.parse(fs.readFileSync(INDEX, 'utf8')) } catch { return }
  if (!Array.isArray(list)) return
  for (const item of list) {
    if (!item?.id || !item.file) continue
    // A file can disappear between runs (Disk Cleanup / Storage Sense). Forget those
    // entries instead of offering media that can never be recovered.
    let exists = false
    try { exists = fs.existsSync(item.file) } catch {}
    if (exists) entries.set(item.id, { ...item })
  }
}

function writeIndex() {
  try {
    fs.mkdirSync(ROOT, { recursive: true })
    const list = [...entries.values()]
      .filter((e) => e.file)
      .map(({ id, account, type, caption, mimetype, ptt, file, from, at }) => ({ id, account, type, caption, mimetype, ptt, file, from, at }))
    // Write next to the real file and rename, so a crash never leaves half an index.
    const tmp = `${INDEX}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2))
    fs.renameSync(tmp, INDEX)
  } catch (e) {
    console.error('[viewonce] could not write the index:', e.message)
  }
}

function trim() {
  while (entries.size > LIMIT) {
    const id = entries.keys().next().value
    const entry = entries.get(id)
    entries.delete(id)
    // the index is a cache: drop the bytes too, not just the record
    if (entry?.file) { try { fs.rmSync(entry.file, { force: true }) } catch {} }
  }
}

const sizeOf = (file) => { try { return fs.statSync(file).size } catch { return 0 } }

// ---------- capture ----------

/**
 * Remember a view-once message and start downloading its media.
 * Works for live messages and for ones replayed from an offline/history batch.
 * Returns the entry, or null when the message is not view-once media.
 */
export function capture(sock, msg, { download = true } = {}) {
  readIndex()
  if (!msg?.message || !msg.key?.id) return null

  const message = unwrap(msg.message)
  const type = getContentType(message)
  if (!MEDIA_TYPES.includes(type)) return null
  const node = message[type]
  const wrapped = VO_KEYS.some((k) => msg.message[k])
  if (!wrapped && !node?.viewOnce) return null

  const id = msg.key.id
  const prev = entries.get(id)
  const entry = prev || { id, account: accountOf(sock), at: Date.now(), from: whoOf(msg.key) }
  entry.at = Date.now()
  entry.key = msg.key
  entry.type = type
  entry.caption = node?.caption || entry.caption || ''
  entry.mimetype = node?.mimetype || entry.mimetype || ''
  entry.ptt = node?.ptt ?? entry.ptt

  // A stripped copy (WhatsApp sends the wrapper without media keys to some devices)
  // must never replace a copy we already have or one that can still be downloaded.
  const better = !prev?.node || hasMedia(node)
  if (better) entry.node = node
  if (better) entry.message = message
  entries.set(id, entry)
  trim()

  if (download && !entry.buffer && !entry.file && !entry.ready && hasMedia(entry.node)) {
    entry.ready = downloadEntry(sock, entry)
  }
  return entry
}

async function downloadEntry(sock, entry) {
  try {
    const buf = await timeout(
      downloadMediaMessage(
        { key: entry.key, message: entry.message },
        'buffer', {},
        { reuploadRequest: sock.updateMediaMessage },
      ),
      DOWNLOAD_TIMEOUT, 'view-once download',
    )
    entry.buffer = buf
    entry.file = saveFile(entry, buf)
    delete entry.error
    writeIndex()
    console.log(`[viewonce] saved ${entry.type} from ${entry.from} (${buf.length} bytes) -> ${entry.file}`)
    return buf
  } catch (e) {
    entry.error = e.message
    console.error(`[viewonce] could not fetch ${entry.id} from ${entry.from}: ${e.message}`)
    return null
  }
}

function saveFile(entry, buf) {
  try {
    const dir = path.join(ROOT, String(entry.account || 'main'))
    fs.mkdirSync(dir, { recursive: true })
    // milliseconds keep two messages from the same sender in the same second apart
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
    const file = path.join(dir, `${stamp}_${whoOf(entry.key)}.${extOf(entry.type)}`)
    fs.writeFileSync(file, buf)
    return file
  } catch (e) {
    console.error('[viewonce] could not save to disk:', e.message)
    return null
  }
}

// ---------- reading back ----------

export function get(id) {
  readIndex()
  return entries.get(id) || null
}

// every saved view-once entry across all accounts and chats, most recent first
export function allSaved() {
  readIndex()
  return [...entries.values()]
    .filter((e) => !e.file || fs.existsSync(e.file))
    .sort((a, b) => (b.at || 0) - (a.at || 0))
}

/**
 * Trim the saved-media cache. Deletes the oldest files until the folder is under
 * `maxBytes` and removes anything older than `maxAgeMs`. Returns what was removed.
 * Used by lib/cleanup.js on a schedule and when the disk is nearly full.
 */
export function pruneSaved({ maxBytes = 0, maxAgeMs = 0 } = {}) {
  readIndex()
  const now = Date.now()
  let removed = 0
  let freed = 0

  // forget records whose file was deleted outside Shadow
  for (const [id, e] of entries) {
    if (!e.file || !fs.existsSync(e.file)) { entries.delete(id); removed++ }
  }

  const ordered = [...entries.values()]
    .filter((e) => e.file)
    .sort((a, b) => (a.at || 0) - (b.at || 0))

  const doomed = new Set()
  if (maxAgeMs > 0) {
    for (const e of ordered) if (now - (e.at || 0) > maxAgeMs) doomed.add(e)
  }
  if (maxBytes > 0) {
    let total = ordered.reduce((n, e) => n + sizeOf(e.file), 0)
    for (const e of ordered) {
      if (total <= maxBytes) break
      if (!doomed.has(e)) { doomed.add(e); total -= sizeOf(e.file) }
    }
  }

  for (const e of doomed) {
    const size = sizeOf(e.file)
    try { fs.rmSync(e.file, { force: true }) } catch {}
    entries.delete(e.id)
    removed++
    freed += size
  }

  // orphan files left on disk by a crash (not in the index). Give fresh ones an hour so
  // a download that is being written right now is never deleted.
  try {
    const known = new Set([...entries.values()].map((e) => e.file && path.resolve(e.file)).filter(Boolean))
    for (const d of fs.readdirSync(ROOT, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const dir = path.join(ROOT, d.name)
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile()) continue
        const file = path.join(dir, f.name)
        if (known.has(path.resolve(file))) continue
        let st
        try { st = fs.statSync(file) } catch { continue }
        if (now - st.mtimeMs < 60 * 60 * 1000) continue
        try { fs.rmSync(file, { force: true }); removed++; freed += st.size } catch {}
      }
    }
  } catch {}

  if (removed) writeIndex()
  return { removed, freed, kept: entries.size }
}

async function bufferOf(entry) {
  if (!entry) return null
  if (entry.buffer) return entry.buffer
  if (entry.file) {
    try { return fs.readFileSync(entry.file) } catch { /* file was deleted */ }
  }
  if (entry.ready) return entry.ready
  return null
}

/**
 * Get the bytes for an entry, downloading on demand when the message still carries
 * usable media keys (this is what `.vv` does when the copy was not saved at arrival).
 */
export async function ensureMedia(sock, entry) {
  if (!entry) return null
  const have = await bufferOf(entry)
  if (have) return have
  if (!entry.message || !entry.key || !entry.node?.mediaKey) return null
  entry.ready = entry.ready || downloadEntry(sock, entry)
  return entry.ready
}

export function contentOf(entry, buf, caption) {
  if (entry.type === 'imageMessage') return { image: buf, caption }
  if (entry.type === 'videoMessage') return { video: buf, caption }
  return { audio: buf, mimetype: entry.mimetype || 'audio/ogg; codecs=opus', ptt: entry.ptt !== false }
}

export async function resend(sock, to, entry, buf, caption) {
  const file = entry.file
  const text = `${caption}${entry.caption ? `\n${entry.caption}` : ''}${file ? `\n💾 Saved: ${file}` : ''}`
  return sock.sendMessage(to, contentOf(entry, buf, text))
}
