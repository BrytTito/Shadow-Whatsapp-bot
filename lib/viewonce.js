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
import { cloudEnabled, uploadFile, downloadBuffer } from './cloud.js'

export const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage']
const VO_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
const LIMIT = 2000
const DOWNLOAD_TIMEOUT = 30_000
const ROOT = path.join(process.env.SAVED_DIR || 'saved', 'viewonce')
const INDEX = path.join(ROOT, 'index.json')

const entries = new Map() // message id -> entry
let loaded = false

const accountOf = (sock) => String(sock?.shadow?.id || 'main')

// Every identity this account's saved media may be filed under: the session id ("main"
// for the number in config.env), the connected phone number, and its owner number(s).
// Saved entries can carry either, so lookups match all of them (never another number's).
export function accountIds(sock) {
  const s = sock?.shadow || {}
  const out = new Set()
  for (const raw of [s.id, s.number, ...(s.owners || [])]) {
    const v = String(raw ?? '').split('@')[0].split(':')[0].trim()
    if (v) out.add(v)
  }
  return [...out]
}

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
    if (!item?.id) continue
    // A local file can disappear between runs (Disk Cleanup / Storage Sense). If the
    // entry was already uploaded, keep its metadata so .storage can pull it from cloud.
    let exists = false
    try { exists = !!item.file && fs.existsSync(item.file) } catch {}
    if (!exists && !item.cloud) continue
    entries.set(item.id, { ...item, file: exists ? item.file : null })
  }
}

function writeIndex() {
  try {
    fs.mkdirSync(ROOT, { recursive: true })
    const list = [...entries.values()]
      .filter((e) => e.file || e.cloud)
      .map(({ id, account, type, caption, mimetype, ptt, file, cloud, from, at }) => ({ id, account, type, caption, mimetype, ptt, file, cloud, from, at }))
    // Write next to the real file and rename, so a crash never leaves half an index.
    const tmp = `${INDEX}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2))
    fs.renameSync(tmp, INDEX)
  } catch (e) {
    console.error('[viewonce] could not write the index:', e.message)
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
    // the index is a cache: drop the bytes too, not just the record
    if (entry?.file) { try { fs.rmSync(entry.file, { force: true }) } catch {} }
  }
}

const sizeOf = (file) => { try { return fs.statSync(file).size } catch { return 0 } }

// ---------- cloud ----------

// Upload one saved copy and remember where it went. The local file stays until cleanup.
// One upload per entry at a time: the background archive and a send that waits for the
// cloud copy share the same promise instead of uploading the file twice.
function archive(entry) {
  if (!entry?.file || entry.noKeep || entry.cloud || !cloudEnabled()) return Promise.resolve(entry?.cloud || null)
  if (entry.uploading) return entry.uploading
  entry.uploading = (async () => {
    const cloud = await uploadFile(entry.file, `viewonce/${entry.account || 'main'}`)
    if (!cloud) return null
    entry.cloud = cloud
    writeIndex()
    return cloud
  })().finally(() => { delete entry.uploading })
  return entry.uploading
}

/**
 * Upload first, send second: wait (up to `waitMs`) for the media to be saved and copied
 * to the cloud. Resolves to the cloud path, or null when cloud is off or it failed —
 * callers still send the media then, so nothing is lost when the cloud is down.
 */
export async function cloudFirst(entry, waitMs = 120_000) {
  if (!entry || entry.noKeep || !cloudEnabled()) return null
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

/** Caption line saying where the copy is kept. */
export function whereLine(entry) {
  if (entry?.noKeep) return ''
  if (entry?.cloud) return `\n☁️ Cloud: ${entry.cloud}`
  if (cloudEnabled()) return `\n⚠️ Cloud upload failed${entry?.file ? ` — kept on the server: ${entry.file}` : ''}`
  return entry?.file ? `\n💾 Saved: ${entry.file}` : ''
}

/** Ensure an entry has a cloud copy; returns the remote path (or null). */
export async function uploadEntry(entry) {
  if (!entry) return null
  if (entry.cloud) return entry.cloud
  return archive(entry)
}

/** Upload every saved file that has no cloud copy yet (cleanup and `.cloud now`). */
export async function archiveSaved({ deadlineMs = 0 } = {}) {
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
export function pendingSaved() {
  readIndex()
  return [...entries.values()].filter((e) => e.file && !e.cloud && sizeOf(e.file) > 0)
}

// ---------- capture ----------

/**
 * Remember a view-once message and start downloading its media.
 * Works for live messages and for ones replayed from an offline/history batch.
 * Returns the entry, or null when the message is not view-once media.
 */
export function capture(sock, msg, { download = true, keep = true } = {}) {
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
  // keep=false: a chat left out with `.autovv skip` — never write it to disk or the cloud
  if (!keep) entry.noKeep = true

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
    delete entry.error
    if (entry.noKeep) {
      console.log(`[viewonce] fetched ${entry.type} from ${entry.from} (skipped chat: not saved or uploaded)`)
      return buf
    }
    entry.file = saveFile(entry, buf)
    writeIndex()
    console.log(`[viewonce] saved ${entry.type} from ${entry.from} (${buf.length} bytes) -> ${entry.file}`)
    // keep a cloud copy immediately; cleanup removes the local file after CLOUD_KEEP_DAYS
    void archive(entry)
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

// every saved view-once entry across all accounts and chats, most recent first.
// Pass an account id (or a list from accountIds(sock)) to get only that number's
// media — used by `.fetch`.
export function allSaved(account) {
  readIndex()
  const want = new Set(
    (Array.isArray(account) ? account : account ? [account] : [])
      .map((a) => String(a)).filter(Boolean),
  )
  return [...entries.values()]
    .filter((e) => !want.size || want.has(String(e.account)))
    .filter((e) => (e.file ? fs.existsSync(e.file) : !!e.cloud))
    .sort((a, b) => (b.at || 0) - (a.at || 0))
}

/**
 * Trim the saved-media cache. Deletes the oldest local files until the folder is under
 * `maxBytes` and removes anything older than `maxAgeMs`. Entries that already have a
 * cloud copy are removed once they are older than `cloudKeepMs` (CLOUD_KEEP_DAYS) and
 * keep their metadata so `.storage` can still pull them back. With `requireCloud` a file
 * is never removed before it reached the cloud. Returns what was removed locally.
 */
export function pruneSaved({ maxBytes = 0, maxAgeMs = 0, cloudKeepMs = null, requireCloud = false } = {}) {
  readIndex()
  const now = Date.now()
  let removed = 0
  let freed = 0

  // A file deleted outside Shadow: keep the entry only if the cloud has it.
  for (const [id, e] of entries) {
    if (e.file && fs.existsSync(e.file)) continue
    if (e.cloud) { e.file = null; continue }
    entries.delete(id)
    removed++
  }

  const ordered = [...entries.values()]
    .filter((e) => e.file)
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
    if (!e.cloud) entries.delete(e.id)
    removed++
    freed += size
  }

  // orphan files left on disk by a crash (not in the index). Give fresh ones an hour so
  // a download that is being written right now is never deleted. Never touch the cloud.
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
 * Get the bytes for an entry: local copy, cloud copy, or download on demand when the
 * message still carries usable media keys (this is what `.vv` does).
 */
export async function ensureMedia(sock, entry) {
  if (!entry) return null
  const have = await bufferOf(entry)
  if (have) return have
  if (entry.cloud) {
    const buf = await downloadBuffer(entry.cloud)
    if (buf) entry.buffer = buf
    return buf
  }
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
  await cloudFirst(entry)
  const text = `${caption}${entry.caption ? `\n${entry.caption}` : ''}${whereLine(entry)}`
  return sock.sendMessage(to, contentOf(entry, buf, text))
}

/** `.storage clear`: forget every saved view-once and delete the local copies. */
export function clearSaved() {
  readIndex()
  let removed = 0
  for (const e of entries.values()) {
    if (e.file) { try { fs.rmSync(e.file, { force: true }); removed++ } catch {} }
  }
  entries.clear()
  writeIndex()
  return removed
}

/**
 * Is this chat left out with `.autovv skip` on this account? `settings` is the account's
 * db settings; works from a raw message key (DMs can arrive as a phone jid or a lid).
 */
export function chatSkipped(settings, key = {}, senderNumber = '') {
  const list = settings?.antivvSkip
  if (!list || typeof list !== 'object') return false
  const chat = key.remoteJid || ''
  if (list[chat]) return true
  if (chat.endsWith('@g.us')) return false
  const nums = [senderNumber, key.remoteJidAlt, key.senderPn, key.participantAlt]
    .map((j) => String(j || '').split('@')[0].split(':')[0].replace(/\D/g, ''))
    .filter(Boolean)
  return nums.some((n) => !!list[`${n}@s.whatsapp.net`])
}
