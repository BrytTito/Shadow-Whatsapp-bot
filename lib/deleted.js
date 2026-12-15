// Deleted messages: keep a copy of anything someone deletes for everyone.
//
// WhatsApp forwards the "revoke" to every device but not the message it removed, so the
// bot remembers the last few hundred messages in memory (plugins/owner.js) and writes the
// original here when the delete arrives. Media goes to saved/deleted/<account>/, the
// index is saved/deleted/index.json, and every file is uploaded to the cloud right away.
// lib/cleanup.js removes the local copy later, only after the upload succeeded.
import fs from 'node:fs'
import path from 'node:path'
import { downloadMediaMessage, getContentType } from 'baileys'
import { unwrap, textOf } from './context.js'
import { cloudEnabled, uploadFile, downloadBuffer } from './cloud.js'

const ROOT = path.join(process.env.SAVED_DIR || 'saved', 'deleted')
const INDEX = path.join(ROOT, 'index.json')
const LIMIT = 2000
const DOWNLOAD_TIMEOUT = 60_000
const VO_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
// media worth keeping; documents keep their own extension
const MEDIA_EXT = { imageMessage: 'jpg', videoMessage: 'mp4', audioMessage: 'ogg', stickerMessage: 'webp' }
const FIELDS = ['id', 'account', 'kind', 'type', 'text', 'caption', 'mimetype', 'ptt', 'fileName', 'file', 'cloud', 'from', 'chat', 'group', 'at']

const entries = new Map() // message id -> entry
let loaded = false

function timeout(promise, ms, label) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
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
    if (!item?.id) continue
    const isMedia = item.kind === 'media'
    // A local file can vanish between runs. Keep the record only when the cloud has a
    // copy (or when the message was text, which lives in the index itself).
    let exists = false
    try { exists = !!item.file && fs.existsSync(item.file) } catch {}
    if (isMedia && !exists && !item.cloud) continue
    entries.set(item.id, { ...item, file: exists ? item.file : null })
  }
}

function writeIndex() {
  try {
    fs.mkdirSync(ROOT, { recursive: true })
    const list = [...entries.values()]
      .filter((e) => e.kind === 'text' || e.file || e.cloud)
      .map((e) => Object.fromEntries(FIELDS.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])))
    // Write next to the real file and rename, so a crash never leaves half an index.
    const tmp = `${INDEX}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2))
    fs.renameSync(tmp, INDEX)
  } catch (e) {
    console.error('[deleted] could not write the index:', e.message)
  }
}

/** Persist the index after an external change (cleanup moves files to cloud). */
export function saveIndex() {
  writeIndex()
}

function trim() {
  while (entries.size > LIMIT) {
    const id = entries.keys().next().value
    const entry = entries.get(id)
    entries.delete(id)
    // the local file is only a cache of the cloud copy
    if (entry?.file) { try { fs.rmSync(entry.file, { force: true }) } catch {} }
  }
}

const sizeOf = (file) => { try { return fs.statSync(file).size } catch { return 0 } }

// ---------- cloud ----------

// Upload one saved copy and remember where it went. The local file stays until cleanup.
// one upload per entry at a time (see lib/viewonce.js)
function archive(entry) {
  if (!entry?.file || entry.cloud || !cloudEnabled()) return Promise.resolve(entry?.cloud || null)
  if (entry.uploading) return entry.uploading
  entry.uploading = (async () => {
    const cloud = await uploadFile(entry.file, `deleted/${entry.account || 'main'}`)
    if (!cloud) return null
    entry.cloud = cloud
    writeIndex()
    return cloud
  })().finally(() => { delete entry.uploading })
  return entry.uploading
}

/** Upload first, send second (see cloudFirst in lib/viewonce.js). */
export async function cloudFirst(entry, waitMs = 120_000) {
  if (!entry || entry.kind !== 'media' || !cloudEnabled()) return null
  if (entry.cloud) return entry.cloud
  let timer
  const limit = new Promise((r) => { timer = setTimeout(() => r(null), waitMs) })
  try {
    return await Promise.race([
      (async () => { if (entry.ready) await entry.ready.catch(() => null); return archive(entry) })(),
      limit,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Ensure an entry has a cloud copy; returns the remote path (or null). */
export async function uploadEntry(entry) {
  if (!entry) return null
  if (entry.cloud) return entry.cloud
  return archive(entry)
}

/** Upload every local copy that has no cloud copy yet (used by cleanup and `.cloud now`). */
export async function archiveDeleted({ deadlineMs = 0 } = {}) {
  readIndex()
  if (!cloudEnabled()) return { uploaded: 0, failed: 0 }
  const started = Date.now()
  const pending = [...entries.values()].filter((e) => e.file && !e.cloud && sizeOf(e.file) > 0)
  let uploaded = 0
  let failed = 0
  for (const e of pending) {
    if (deadlineMs > 0 && Date.now() - started > deadlineMs) break
    if (await archive(e)) uploaded++
    else failed++
  }
  return { uploaded, failed }
}

/** Entries whose local file has not reached the cloud yet. */
export function pendingDeleted() {
  readIndex()
  return [...entries.values()].filter((e) => e.kind === 'media' && e.file && !e.cloud && sizeOf(e.file) > 0)
}

// ---------- capture ----------

function extOf(entry) {
  if (MEDIA_EXT[entry.type]) return MEDIA_EXT[entry.type]
  const ext = path.extname(entry.fileName || '').slice(1).toLowerCase()
  return ext && /^[a-z0-9]{1,8}$/.test(ext) ? ext : 'bin'
}

/**
 * Remember a message that is about to be deleted. Text is kept in the index; media is
 * downloaded in the background (the download link dies with the message) and uploaded.
 * Returns the entry, or null when the message has nothing worth keeping.
 */
export function remember(sock, msg, { account = 'main', chat = '', group = '' } = {}) {
  readIndex()
  const id = msg?.key?.id
  if (!id || !msg?.message) return null
  if (entries.has(id)) return entries.get(id)

  const message = unwrap(msg.message)
  const type = getContentType(message)
  if (!message || !type) return null
  const node = message[type]
  const text = textOf(message)
  const isMedia = Object.prototype.hasOwnProperty.call(MEDIA_EXT, type) || type === 'documentMessage'
  const downloadable = !!node?.mediaKey && (!!node?.directPath || !!node?.url)
  // a view-once message is already archived by lib/viewonce.js — do not store it twice
  if (VO_KEYS.some((k) => msg.message[k]) || node?.viewOnce) return null
  if (!text && !(isMedia && downloadable)) return null

  const entry = {
    id,
    account: String(account || 'main'),
    kind: isMedia && downloadable ? 'media' : 'text',
    type,
    text,
    caption: node?.caption || '',
    mimetype: node?.mimetype || '',
    ptt: node?.ptt ?? undefined,
    fileName: node?.fileName || '',
    from: whoOf(msg.key),
    chat: chat || msg.key.remoteJid || '',
    group: group || '',
    at: Date.now(),
  }
  entries.set(id, entry)
  trim()
  writeIndex()
  if (entry.kind === 'media') {
    entry.ready = downloadEntry(sock, entry, msg, message).catch(() => null)
  }
  return entry
}

async function downloadEntry(sock, entry, msg, message) {
  try {
    const buf = await timeout(
      downloadMediaMessage({ key: msg.key, message }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage }),
      DOWNLOAD_TIMEOUT, 'deleted-message download',
    )
    if (!buf?.length) throw new Error('empty download')
    entry.buffer = buf
    entry.file = saveFile(entry, buf)
    delete entry.error
    writeIndex()
    console.log(`[deleted] saved ${entry.type} from ${entry.from} (${buf.length} bytes) -> ${entry.file}`)
    // keep a cloud copy immediately; cleanup removes the local file later
    void archive(entry)
    return buf
  } catch (e) {
    entry.error = e.message
    console.error(`[deleted] could not fetch ${entry.id} from ${entry.from}: ${e.message}`)
    return null
  }
}

function saveFile(entry, buf) {
  try {
    const dir = path.join(ROOT, String(entry.account || 'main'))
    fs.mkdirSync(dir, { recursive: true })
    // milliseconds keep two messages from the same sender in the same second apart
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
    const file = path.join(dir, `${stamp}_${whoOf({ remoteJid: entry.from })}.${extOf(entry)}`)
    fs.writeFileSync(file, buf)
    return file
  } catch (e) {
    console.error('[deleted] could not save to disk:', e.message)
    return null
  }
}

// ---------- reading back ----------

// every deleted message Shadow kept, across all accounts and chats, most recent first
export function allDeleted() {
  readIndex()
  return [...entries.values()]
    .filter((e) => (e.kind === 'text' ? !!e.text : e.file ? fs.existsSync(e.file) : !!e.cloud))
    .sort((a, b) => (b.at || 0) - (a.at || 0))
}

/**
 * Trim the deleted-message cache. Media files older than `maxAgeMs` (or `cloudKeepMs`
 * when they already have a cloud copy) and the oldest files above `maxBytes` are removed.
 * With `requireCloud` a file is never removed before it reached the cloud. Text records
 * stay in the index. Returns what was removed locally.
 */
export function pruneDeleted({ maxBytes = 0, maxAgeMs = 0, cloudKeepMs = null, requireCloud = false } = {}) {
  readIndex()
  const now = Date.now()
  let removed = 0
  let freed = 0

  // A file deleted outside Shadow: keep the entry only if the cloud has it.
  for (const [id, e] of entries) {
    if (e.kind !== 'media') continue
    if (e.file && fs.existsSync(e.file)) continue
    if (e.cloud) { e.file = null; continue }
    entries.delete(id)
    removed++
  }

  const ordered = [...entries.values()]
    .filter((e) => e.kind === 'media' && e.file)
    .sort((a, b) => (a.at || 0) - (b.at || 0))

  const doomed = new Set()
  for (const e of ordered) {
    const limit = e.cloud && cloudKeepMs !== null ? (cloudKeepMs > 0 ? cloudKeepMs : 1) : maxAgeMs
    if (limit > 0 && now - (e.at || 0) > limit) doomed.add(e)
  }
  if (maxBytes > 0) {
    let total = ordered.reduce((n, e) => n + sizeOf(e.file), 0)
    for (const e of ordered) {
      if (total <= maxBytes) break
      if (!doomed.has(e)) { doomed.add(e); total -= sizeOf(e.file) }
    }
  }

  for (const e of doomed) {
    if (requireCloud && !e.cloud) continue // never lose the only copy
    const size = sizeOf(e.file)
    try { fs.rmSync(e.file, { force: true }) } catch {}
    e.file = null
    removed++
    freed += size
  }

  if (removed) writeIndex()
  return { removed, freed, kept: entries.size }
}

/** Bytes for an entry: local copy, cloud copy, or the download that is still running. */
export async function ensureDeletedMedia(entry) {
  if (!entry) return null
  if (entry.buffer) return entry.buffer
  if (entry.file) {
    try { return fs.readFileSync(entry.file) } catch { /* moved to the cloud */ }
  }
  if (entry.ready) {
    const buf = await entry.ready.catch(() => null)
    if (buf) return buf
  }
  if (entry.cloud) {
    const buf = await downloadBuffer(entry.cloud)
    if (buf) entry.buffer = buf
    return buf
  }
  return null
}

export function contentOf(entry, buf, caption) {
  if (entry.type === 'imageMessage') return { image: buf, caption }
  if (entry.type === 'videoMessage') return { video: buf, caption }
  if (entry.type === 'audioMessage') return { audio: buf, mimetype: entry.mimetype || 'audio/ogg; codecs=opus', ptt: !!entry.ptt }
  if (entry.type === 'stickerMessage') return { sticker: buf }
  return {
    document: buf,
    mimetype: entry.mimetype || 'application/octet-stream',
    fileName: entry.fileName || `deleted-${entry.id}`,
    caption,
  }
}

/**
 * `.storage clear`: forget every deleted media item and delete the local copies.
 * Deleted *text* messages are kept (they are not media and were never uploaded).
 */
export function clearDeletedMedia() {
  readIndex()
  let removed = 0
  for (const [id, e] of entries) {
    if (e.kind === 'text') continue
    if (e.file) { try { fs.rmSync(e.file, { force: true }); removed++ } catch {} }
    entries.delete(id)
  }
  writeIndex()
  return removed
}
