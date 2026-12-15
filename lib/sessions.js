// Runs one or many WhatsApp accounts in the same Shadow process.
// "main" is the number in config.env; others are added with .pair and saved in data/sessions.json.
import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore, Browsers,
} from 'baileys'
import config from '../config.js'
import mainDb, { openDb } from './db.js'
import { handleMessage, rememberSent } from './handler.js'
import { onParticipants } from './events.js'
import { forgetGroup } from './context.js'
import { capture, chatSkipped } from './viewonce.js'
import { emergencyCleanup } from './cleanup.js'
import { buildMenu, sendMenu } from '../plugins/general.js'

const BACK_ONLINE_AFTER = 2 * 60_000 // only announce a reconnect if it was offline this long
const PAIR_COOLDOWN = 45_000 // after a refused pairing, wait this long before asking again

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// tell this account's owner(s) that Shadow is ready, with the menu
async function announce(s, reason) {
  const numbers = s.isMain ? config.OWNER_NUMBER : s.owners
  const mode = s.db.settings().mode || (s.isMain ? config.MODE : 'private')
  const header = reason === 'linked'
    ? `✅ *${config.BOT_NAME} is linked!*\nThis number now runs ${config.BOT_NAME}. You are its owner.`
    : reason === 'back'
      ? `🟢 *${config.BOT_NAME} is back online.*`
      : `🟢 *${config.BOT_NAME} is online.*`
  for (const n of numbers) {
    await sendMenu(s.sock, n + '@s.whatsapp.net', buildMenu({ name: 'Owner', mode, header }))
      .catch((e) => log(s, `could not send the online message to ${n}: ${e.message}`))
  }
}

const logger = pino({ level: 'silent' })
const REGISTRY = path.join(path.dirname(config.DATA_FILE), 'sessions.json')
const PAIR_TIMEOUT = 3 * 60_000

export const sessions = new Map() // id -> { id, sock, status, number, owners, isMain }

const readRegistry = () => {
  try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')) } catch { return [] }
}
const writeRegistry = (list) => {
  fs.mkdirSync(path.dirname(REGISTRY), { recursive: true })
  fs.writeFileSync(REGISTRY, JSON.stringify(list, null, 2))
}
export const registered = () => readRegistry()

// every phone number connected to Shadow: each linked number, its owners and sudo, the
// config owners, and the registered paired numbers. Used by the "connected-only" gate.
export function connectedNumbers() {
  const set = new Set(config.OWNER_NUMBER)
  for (const s of sessions.values()) {
    if (s.number) set.add(String(s.number).split(':')[0])
    for (const o of s.owners || []) set.add(o)
    try { for (const x of s.db?.settings().sudo || []) set.add(x) } catch {}
  }
  for (const r of readRegistry()) { set.add(r.id); if (r.owner) set.add(r.owner) }
  return set
}

let version
async function waVersion() {
  if (!version) version = (await fetchLatestBaileysVersion().catch(() => ({}))).version
  return version
}

const log = (s, text) => console.log(`[${s.isMain ? 'main' : s.id}] ${text}`)

// A full disk (ENOSPC) is recoverable: free space, then let the caller retry the write.
async function freeSpaceFor(s, what) {
  log(s, `disk full while saving ${what} — freeing space…`)
  await emergencyCleanup({
    activeIds: [...sessions.keys()],
    keepIds: readRegistry().map((r) => r.id),
  }).catch(() => {})
}

// Baileys stores every key in its own tiny file. A failed write (full disk, or the folder
// was deleted while the socket was still closing after an unpair) must never crash Shadow.
function guardedKeys(keys, s) {
  const store = makeCacheableSignalKeyStore(keys, logger)
  return {
    get: (type, ids) => store.get(type, ids),
    async set(data) {
      try {
        return await store.set(data)
      } catch (e) {
        if (e?.code === 'ENOENT') return // session is gone; nothing to save
        if (e?.code !== 'ENOSPC') throw e
        await freeSpaceFor(s, 'keys')
        try {
          return await store.set(data)
        } catch (e2) {
          log(s, `could not save keys (${e2.code || e2.message}); the next message will try again`)
          return
        }
      }
    },
  }
}

// Windows keeps files locked for a moment after a socket closes, so give the delete a few
// tries instead of failing once and leaving a half-written session folder behind.
async function removeDir(dir, tries = 8) {
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      if (!fs.existsSync(dir)) return true
    } catch {}
    await sleep(150 * (i + 1))
  }
  return !fs.existsSync(dir)
}

/**
 * Start (or restart) one account.
 * opts: { id, dir, dataFile, owners, isMain, pairNumber, onCode(code), onLinked(), onFail(reason) }
 */
export async function startSession(opts) {
  const s = sessions.get(opts.id) || {
    id: opts.id, isMain: !!opts.isMain, owners: opts.owners || [], status: 'starting',
    db: opts.isMain ? mainDb : openDb(opts.dataFile), retries: 0, opts,
  }
  s.opts = { ...s.opts, ...opts }
  sessions.set(s.id, s)

  // A full disk can make even reading/creating the session folder fail. Free space and
  // try once more before giving up on this account.
  let authState
  try {
    authState = await useMultiFileAuthState(s.opts.dir)
  } catch (e) {
    if (e?.code !== 'ENOSPC') throw e
    await freeSpaceFor(s, 'the session folder')
    authState = await useMultiFileAuthState(s.opts.dir)
  }
  const { state, saveCreds } = authState
  const sock = makeWASocket({
    version: await waVersion(),
    logger,
    auth: { creds: state.creds, keys: guardedKeys(state.keys, s) },
    // pair as web (pairing codes only work on a web/desktop companion), then run as
    // android once linked (WhatsApp only sends view-once media to android companions)
    browser: (config.DEVICE === 'android' && state.creds.registered) ? Browsers.android('13') : Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  })
  sock.shadow = s
  s.sock = sock

  // remember every message Shadow sends so it never replies to itself
  const send = sock.sendMessage.bind(sock)
  sock.sendMessage = async (...a) => {
    const m = await send(...a)
    rememberSent(m?.key?.id)
    return m
  }

  // Credentials are the most important files Baileys writes. On a full disk, free space
  // and retry once; when the session folder was just removed (unpair), ignore the write.
  sock.ev.on('creds.update', () => {
    saveCreds().catch(async (e) => {
      if (e?.code === 'ENOENT') return
      if (e?.code === 'ENOSPC') {
        await freeSpaceFor(s, 'credentials')
        await saveCreds().catch((e2) => log(s, `could not save credentials (${e2.code || e2.message})`))
        return
      }
      log(s, `could not save credentials: ${e.message}`)
    })
  })

  const pairNumber = s.opts.pairNumber
  if (!state.creds.registered) s.justLinked = true // first time this number is linked
  let codeAsked = false
  const linked = () => sock.authState.creds.registered

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    // first-time login. WhatsApp only accepts a pairing-code request once the socket is
    // ready, which is when it sends the first QR, so we ask for the code then, once.
    if (qr && !linked()) {
      if (pairNumber && !codeAsked) {
        codeAsked = true
        try {
          const code = (await sock.requestPairingCode(pairNumber)).match(/.{1,4}/g).join('-')
          s.status = 'waiting for code'
          log(s, `🔑 Pairing code for ${pairNumber}: ${code}`)
          if (s.isMain) {
            console.log('WhatsApp > Linked devices > Link a device > Link with phone number instead')
            console.log('(the code works for about a minute)\n')
          }
          s.opts.onCode?.(code)
        } catch (e) {
          const msg = String(e?.message || e)
          log(s, `Could not get pairing code: ${msg}`)
          // WhatsApp answers "bad-request" when the number is wrong, the request came too
          // fast, or it arrived before the socket was ready. Waiting fixes all three.
          const refused = /bad-request|not-authorized|rate|too many|429|400/i.test(msg)
          if (s.isMain) {
            console.log('Check PAIR_NUMBER (country code + number, no + or spaces, and it must have WhatsApp).')
            console.log('Showing a QR code instead — or wait a minute and restart to try the code again.\n')
            s.opts.pairNumber = null
            return
          }
          return fail(s, refused
            ? 'WhatsApp refused the pairing request ("bad request"). Check the number is correct and has WhatsApp, turn off any VPN, then wait a minute before trying again. Repeated requests are rate-limited.'
            : `WhatsApp could not start pairing (${msg}). Try again in a minute.`)
        }
      } else if (!s.opts.pairNumber && s.isMain) {
        console.log('\nScan this QR: WhatsApp > Linked devices > Link a device\n')
        qrcode.generate(qr, { small: true })
      }
    }

    if (connection === 'open') {
      s.status = 'online'
      s.retries = 0
      s.number = sock.user?.id?.split(':')[0]
      clearTimeout(s.pairTimer)
      log(s, `✅ online as ${s.number}`)
      // menu to the owner: on first link, at every start, and after a long outage
      const reason = s.justLinked ? 'linked' : !s.greeted ? 'start' : s.offlineSince && Date.now() - s.offlineSince > BACK_ONLINE_AFTER ? 'back' : null
      s.justLinked = false; s.greeted = true; s.offlineSince = null
      if (reason) setTimeout(() => announce(s, reason).catch(() => {}), 3000)
      if (s.opts.onLinked) { const cb = s.opts.onLinked; s.opts.onLinked = null; cb(s.number) }
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (s.status === 'online' && !s.offlineSince) s.offlineSince = Date.now()
      if (s.stopped) return
      if (code === DisconnectReason.loggedOut) {
        s.status = 'logged out'
        log(s, '❌ Logged out.')
        if (s.isMain) {
          console.log('Delete the session folder and run start-shadow.bat to link again.')
          return
        }
        return removeSession(s.id, false)
      }
      // a paired account that never finished linking: don't keep making new codes
      if (!linked() && !s.isMain && code !== DisconnectReason.restartRequired) {
        return fail(s, codeAsked ? 'The code was not entered in time.' : 'Could not connect to WhatsApp. Try again.')
      }
      s.status = 'reconnecting'
      const wait = code === DisconnectReason.restartRequired ? 500 : Math.min(30_000, 2_000 * ++s.retries)
      log(s, `Connection closed (${code ?? 'unknown'}), reconnecting in ${Math.round(wait / 1000)}s…`)
      setTimeout(() => startSession({ id: s.id }).catch((e) => log(s, 'restart failed: ' + e.message)), wait)
    }
  })

  // When WhatsApp sends this linked device an EMPTY message (no content — e.g. some
  // view-once), ask the phone to resend it. If the phone is online it re-delivers the
  // real message, which then comes back through messages.upsert and is handled normally.
  const askedResend = new Set()
  async function maybeResend(msg) {
    if (typeof sock.requestPlaceholderResend !== 'function') return
    const empty = !msg.message || Object.keys(msg.message).length === 0
    if (!empty || msg.key.fromMe || askedResend.has(msg.key.id)) return
    // Stubs (revoked message, undecryptable message, …) have no content the phone can
    // send again. Asking for them only floods WhatsApp with pointless resend requests.
    if (msg.messageStubType !== undefined && msg.messageStubType !== null) return
    if (msg.key.remoteJid === 'status@broadcast') return
    askedResend.add(msg.key.id)
    if (askedResend.size > 300) askedResend.delete(askedResend.values().next().value)
    // Since Nov 2026 WhatsApp sends web-style linked devices only a placeholder for
    // view-once, and refuses to resend it. An Android-style link gets the real media.
    if (msg.key.isViewOnce) {
      log(s, `[viewonce] ${msg.key.remoteJid} sent a view-once placeholder (${msg.key.id}) — no media on a ${config.DEVICE} device. Set DEVICE=android and re-link to receive them.`)
      return
    }
    try {
      await sock.requestPlaceholderResend(msg.key)
      log(s, `[resend] asked the phone to resend empty message ${msg.key.id} in ${msg.key.remoteJid}${msg.key.isViewOnce ? ' (view-once)' : ''}`)
    } catch (e) {
      log(s, `[resend] could not request resend for ${msg.key.id}: ${e.message}`)
    }
  }

  // auto-watch / auto-like statuses, per this account's settings
  const likedStatus = new Set()
  async function handleStatus(msg) {
    if (msg?.key?.remoteJid !== 'status@broadcast' || msg.key.fromMe) return
    const st = s.db.settings()
    if (!st.autowatch && !st.autolike) return
    const author = msg.key.participant || msg.participant
    try {
      if (st.autowatch) await sock.readMessages([msg.key])
      if (st.autolike && msg.message && !likedStatus.has(msg.key.id)) {
        likedStatus.add(msg.key.id)
        if (likedStatus.size > 500) likedStatus.delete(likedStatus.values().next().value)
        await sock.sendMessage('status@broadcast', { react: { text: st.autolikeEmoji || '💚', key: msg.key } },
          author ? { statusJidList: [author] } : {})
      }
    } catch (e) {
      log(s, `[status] could not auto-handle ${msg.key.id}: ${e.message}`)
    }
  }

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    for (const msg of messages) {
      handleStatus(msg).catch(() => {})
      maybeResend(msg).catch(() => {})
      // View-once media that arrives while we were catching up lands in an "append"
      // batch, which never runs commands. Save it anyway so `.vv` can use it later.
      if (type !== 'notify') {
        const skip = chatSkipped(s.db?.settings(), msg.key)
        capture(sock, msg, skip ? { download: false, keep: false } : undefined)
      }
    }
    if (type !== 'notify') return
    for (const msg of messages) handleMessage(sock, msg).catch((e) => console.error('message error:', e))
  })
  sock.ev.on('messages.update', (updates) => {
    for (const u of updates) {
      const m = u.update?.message
      if (m && Object.keys(m).length) {
        handleMessage(sock, { key: u.key, message: m, pushName: u.update.pushName }).catch(() => {})
      }
    }
  })
  sock.ev.on('group-participants.update', (u) => {
    forgetGroup(u.id)
    onParticipants(sock, u).catch((e) => console.error('group event error:', e.message))
  })
  sock.ev.on('groups.update', (list) => list.forEach((g) => g.id && forgetGroup(g.id)))

  if (!s.isMain && !linked() && !s.pairTimer) {
    s.pairTimer = setTimeout(() => !linked() && fail(s, 'The code was not entered within 3 minutes.'), PAIR_TIMEOUT)
  }
  return s
}

function fail(s, reason) {
  clearTimeout(s.pairTimer)
  s.pairTimer = null
  const cb = s.opts.onFail
  s.opts.onFail = null
  pairing.delete(s.id)
  pairCooldown.set(s.id, Date.now() + PAIR_COOLDOWN)
  log(s, 'pairing cancelled: ' + reason)
  // Remove the half-made folder only after the socket is closed. Doing this synchronously
  // here deleted the folder while Baileys was still writing creds.json.tmp, which produced
  // the "unhandled: ENOENT ... creds.json.tmp" errors.
  removeSession(s.id, false)
    .catch((e) => log(s, 'could not remove the session folder: ' + e.message))
    .finally(() => { try { cb?.(reason) } catch (e) { log(s, 'pairing callback failed: ' + e.message) } })
}

// one pairing attempt per number at a time, plus a short cooldown after a refusal
const pairing = new Map() // number -> when the attempt started
const pairCooldown = new Map() // number -> do not ask WhatsApp again before this time

/** Pair a new number. Calls back with the code, then when linked (or failed). */
export async function pairNumber(number, { onCode, onLinked, onFail }) {
  if (sessions.get(number)?.status === 'online') throw new Error(`${number} is already linked.`)
  const startedAt = pairing.get(number)
  if (startedAt && Date.now() - startedAt < PAIR_TIMEOUT) {
    throw new Error(`A pairing request for ${number} is already running. Enter the code on that phone, or wait 3 minutes before asking for a new one.`)
  }
  const waitUntil = pairCooldown.get(number) || 0
  if (Date.now() < waitUntil) {
    const secs = Math.ceil((waitUntil - Date.now()) / 1000)
    throw new Error(`WhatsApp refused the last request for ${number}. Wait ${secs}s before trying again — asking repeatedly gets the number rate-limited.`)
  }
  if (sessions.has(number)) await removeSession(number, false)
  const dir = path.join('sessions', number)
  await removeDir(dir) // start from a clean folder, never reuse a half-written one
  pairing.set(number, Date.now())
  try {
    return await startSession({
      id: number, dir, dataFile: path.join(path.dirname(config.DATA_FILE), `${number}.json`),
      owners: [number], pairNumber: number, onCode, onFail,
      onLinked(n) {
        pairing.delete(number)
        pairCooldown.delete(number)
        const list = readRegistry().filter((r) => r.id !== number)
        list.push({ id: number, owner: number, added: new Date().toISOString() })
        writeRegistry(list)
        onLinked?.(n)
      },
    })
  } catch (e) {
    pairing.delete(number)
    throw e
  }
}

/** Disconnect and forget a paired number. logout=true also logs it out on the phone. */
export async function removeSession(id, logout = true) {
  const s = sessions.get(id)
  const dir = s?.opts?.dir || path.join('sessions', id)
  if (s) {
    s.stopped = true
    clearTimeout(s.pairTimer)
    s.pairTimer = null
    sessions.delete(id) // stop handling new messages for it immediately
    if (logout) await s.sock?.logout().catch(() => {})
    try { s.sock?.end(undefined) } catch {}
    // give the socket a moment to flush and release its files before deleting the folder
    await sleep(logout ? 800 : 300)
  }
  writeRegistry(readRegistry().filter((r) => r.id !== id))
  const gone = await removeDir(dir)
  if (!gone) console.error(`[${id}] could not fully delete its session folder; it will be cleaned on the next start`)
  return gone
}

/** Reconnect ONE session (its own socket) without touching the others or the process.
 *  Reuses the saved login, so the number comes back without re-pairing. */
export async function restartSession(id) {
  const s = sessions.get(id)
  if (!s) throw new Error(`${id} is not running`)
  s.stopped = true // stop the close handler from auto-reconnecting the old socket
  clearTimeout(s.pairTimer)
  try { s.sock?.end(new Error('manual reboot')) } catch {}
  await new Promise((r) => setTimeout(r, 1200)) // let the old close event bail out
  s.stopped = false
  s.retries = 0
  s.offlineSince = null
  return startSession({ id: s.id }) // keeps stored opts (dir, creds, owners)
}

/** Reconnect every running session's socket (used by the owner's .reboot). */
export async function restartAll() {
  for (const id of [...sessions.keys()]) {
    await restartSession(id).catch((e) => console.error(`[${id}] restart failed:`, e.message))
  }
}

/** Start the main account, then every number paired before. */
export async function startAll() {
  fs.mkdirSync(config.SESSION_DIR, { recursive: true })
  const main = { id: 'main', isMain: true, dir: config.SESSION_DIR, pairNumber: config.PAIR_NUMBER }
  try {
    await startSession(main)
  } catch (e) {
    // a full disk must not leave the bot running with no account at all
    if (e?.code !== 'ENOSPC') throw e
    await emergencyCleanup({ keepIds: readRegistry().map((r) => r.id) })
    await startSession(main)
  }
  for (const r of readRegistry()) {
    if (!fs.existsSync(path.join('sessions', r.id, 'creds.json'))) continue
    await startSession({
      id: r.id, dir: path.join('sessions', r.id),
      dataFile: path.join(path.dirname(config.DATA_FILE), `${r.id}.json`),
      owners: [r.owner || r.id],
    }).catch((e) => console.error(`[${r.id}] could not start:`, e.message))
  }
}
