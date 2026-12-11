// Shadow — a WhatsApp bot built on the open-source Baileys library.
import http from 'node:http'
import fs from 'node:fs'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore, Browsers,
} from 'baileys'
import config from './config.js'
import { loadPlugins, handleMessage, rememberSent } from './lib/handler.js'
import { onParticipants } from './lib/events.js'
import { forgetGroup } from './lib/context.js'

const logger = pino({ level: 'silent' })
const started = Date.now()
let status = 'starting'

// small web page so hosts see the bot as alive (and uptime monitors can ping it)
if (config.PORT) {
  http.createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`${config.BOT_NAME} is ${status}. Up ${Math.round((Date.now() - started) / 60000)} min.`)
  }).listen(config.PORT, () => console.log(`Web check on port ${config.PORT}`))
}

const n = await loadPlugins()
console.log(`🖤 ${config.BOT_NAME} starting — ${n} commands loaded`)

let retries = 0
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(config.SESSION_DIR)
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }))

  const sock = makeWASocket({
    version,
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  })

  // remember every message Shadow sends so it never replies to itself
  const send = sock.sendMessage.bind(sock)
  sock.sendMessage = async (...a) => {
    const m = await send(...a)
    rememberSent(m?.key?.id)
    return m
  }

  sock.ev.on('creds.update', saveCreds)

  // first-time login: pairing code if PAIR_NUMBER is set, otherwise a QR code.
  // WhatsApp only accepts a pairing-code request once the socket is ready, which is
  // when it sends the first QR — so we ask for the code at that moment, once.
  let pairingAsked = false
  let usePairing = !!config.PAIR_NUMBER

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && usePairing && !pairingAsked && !sock.authState.creds.registered) {
      pairingAsked = true
      try {
        const code = await sock.requestPairingCode(config.PAIR_NUMBER)
        console.log(`\n🔑 Pairing code: ${code.match(/.{1,4}/g).join('-')}`)
        console.log('WhatsApp > Linked devices > Link a device > Link with phone number instead')
        console.log('(the code works for about a minute)\n')
      } catch (e) {
        console.error('Could not get pairing code:', e?.message || e)
        console.error('Check PAIR_NUMBER (country code + number, no + or spaces). Showing a QR code instead.\n')
        usePairing = false
      }
    }
    if (qr && !usePairing) {
      console.log('\nScan this QR: WhatsApp > Linked devices > Link a device\n')
      qrcode.generate(qr, { small: true })
    }
    if (connection === 'open') {
      status = 'online'
      retries = 0
      console.log(`✅ ${config.BOT_NAME} is online as ${sock.user?.id?.split(':')[0]}`)
    }
    if (connection === 'close') {
      status = 'reconnecting'
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        status = 'logged out'
        console.log('❌ Logged out. Delete the session folder and link again.')
        return
      }
      const wait = Math.min(30_000, 2_000 * ++retries)
      console.log(`Connection closed (${code ?? 'unknown'}), reconnecting in ${wait / 1000}s…`)
      setTimeout(start, wait)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      handleMessage(sock, msg).catch((e) => console.error('message error:', e))
    }
  })

  sock.ev.on('group-participants.update', (u) => {
    forgetGroup(u.id)
    onParticipants(sock, u).catch((e) => console.error('group event error:', e.message))
  })
  sock.ev.on('groups.update', (list) => list.forEach((g) => g.id && forgetGroup(g.id)))
}

if (config.PAIR_NUMBER && (config.PAIR_NUMBER.startsWith('0') || config.PAIR_NUMBER.length < 10)) {
  console.log(`⚠️ PAIR_NUMBER "${config.PAIR_NUMBER}" looks wrong. Use the full international number with`)
  console.log('   the country code and no leading 0 — e.g. 0241234567 in Ghana becomes 233241234567.\n')
}

fs.mkdirSync(config.SESSION_DIR, { recursive: true })
start()
process.on('unhandledRejection', (e) => console.error('unhandled:', e?.message || e))
