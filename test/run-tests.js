// Offline tests: fake WhatsApp socket, real command code. Run: node test/run-tests.js
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const TMP = path.join(os.tmpdir(), 'shadow-test-data')
process.env.DATA_FILE = path.join(TMP, 'database.json')
process.env.SAVED_DIR = path.join(TMP, 'saved') // keep test media out of the real saved/ folder
process.env.OWNER_NUMBER = '233500000009'
process.env.MEGA_EMAIL = ''
process.env.CLOUD_REMOTE = '' // tests stay offline even when the real config.env has a cloud remote
process.env.PREFIX = '.'
process.env.CLOUDFLARE_ACCOUNT_ID = ''
process.env.CLOUDFLARE_API_TOKEN = ''
process.env.GEMINI_API_KEY = '' // tests must never call the AI service
fs.rmSync(TMP, { recursive: true, force: true })

const { loadPlugins, handleMessage, commandList, rememberSent } = await import('../lib/handler.js')
const { imageToSticker, videoToSticker, stickerToImage } = await import('../lib/sticker.js')
const { onParticipants } = await import('../lib/events.js')
const db = (await import('../lib/db.js')).default
const config = (await import('../config.js')).default

const GROUP = '120363000000000001@g.us'
const BOT = '233500000001@s.whatsapp.net'
const ADMIN = '233500000002@s.whatsapp.net'
const MEMBER = '233500000003@s.whatsapp.net'
const MEMBER_LID = '9990003@lid'
const OWNER = '233500000009@s.whatsapp.net'

let sent = []
let calls = []
let botIsAdmin = true
const sock = {
  user: { id: '233500000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
  async sendMessage(jid, content) { sent.push({ jid, content }); return { key: { id: 'S' + sent.length, remoteJid: jid } } },
  async groupMetadata() {
    return {
      id: GROUP, subject: 'Test Group', desc: 'desc', creation: 1700000000, announce: false,
      participants: [
        { id: '9990001@lid', phoneNumber: BOT, admin: botIsAdmin ? 'admin' : null },
        { id: '9990002@lid', phoneNumber: ADMIN, admin: 'superadmin' },
        { id: MEMBER_LID, phoneNumber: MEMBER, admin: null },
      ],
    }
  },
  async groupParticipantsUpdate(jid, list, action) { calls.push(['participants', action, list]); return list.map((j) => ({ status: '200', jid: j })) },
  async groupSettingUpdate(jid, s) { calls.push(['setting', s]) },
  async groupFetchAllParticipating() { return { [GROUP]: { id: GROUP, subject: 'Test Group' } } },
  async groupInviteCode() { return 'ABCDEF123' },
  async profilePictureUrl() { throw new Error('none') },
}

let n = 0
const msg = (text, { from = MEMBER, alt, group = true, mentions, quoted, fromMe = false } = {}) => ({
  key: group
    ? { remoteJid: GROUP, id: 'M' + ++n, fromMe, participant: from, participantAlt: alt }
    : { remoteJid: from, id: 'M' + ++n, fromMe },
  pushName: 'Tester',
  message: mentions || quoted
    ? { extendedTextMessage: { text, contextInfo: { mentionedJid: mentions, ...(quoted || {}) } } }
    : { conversation: text },
})
const send = async (...a) => { sent = []; calls = []; await handleMessage(sock, msg(...a)); return sent.map((s) => s.content.text || s.content.caption || JSON.stringify(Object.keys(s.content))).join('\n') }

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms))
const replies = () => sent.map((s) => s.content.text || s.content.caption || (s.content.audio ? `[audio ${s.content.mimetype}]` : '')).filter(Boolean).join('\n')
const waitFor = async (fn, ms = 1000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(10) } return false }
const watchSend = async (text, opts = {}, ms = 50) => { await send(text, opts); await wait(ms); return replies() }
const geminiJson = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 })

let passed = 0
const test = async (name, fn) => { await fn(); passed++; console.log('✓', name) }

const count = await loadPlugins('plugins')
await test(`loads ${count} commands`, () => assert.ok(count >= 40))

await test('menu lists categories', async () => {
  const t = await send('.menu')
  assert.ok(sent[0].content.image || sent[0].content.text) // picture + caption when media/menu.jpg exists
  for (const c of ['GENERAL', 'GROUP', 'PROTECTION', 'MEDIA', 'AI']) assert.match(t, new RegExp(c))
})
await test('menu still has its picture when MENU_IMAGE points to a missing file', async () => {
  const config = (await import('../config.js')).default
  const { menuImage } = await import('../plugins/general.js')
  const old = config.MENU_IMAGE
  config.MENU_IMAGE = 'menu.jpg' // what the live host is set to, with no such file there
  try {
    assert.equal(menuImage(), 'media/default-menu.jpg')
    await send('.menu')
    assert.deepEqual(sent[0].content.image, fs.readFileSync('media/default-menu.jpg'))
    assert.match(sent[0].content.caption, /SHADOW/)
  } finally { config.MENU_IMAGE = old }
})
await test('help for one command', async () => assert.match(await send('.help kick'), /Remove someone/))
await test('ping replies', async () => assert.match(await send('.ping'), /Pinging/))
await test('unknown command is ignored', async () => assert.equal(await send('.nothing'), ''))
await test('plain chat is ignored', async () => assert.equal(await send('hello'), ''))

await test('member cannot kick', async () => {
  assert.match(await send('.kick', { mentions: [ADMIN] }), /Only group admins/)
  assert.equal(calls.length, 0)
})
await test('admin (lid sender) can kick by mention', async () => {
  const t = await send('.kick', { from: '9990002@lid', alt: ADMIN, mentions: [MEMBER] })
  assert.deepEqual(calls[0], ['participants', 'remove', [MEMBER]]); assert.match(t, /Removed/)
})
await test('kick by reply', async () => {
  await send('.kick', { from: ADMIN, quoted: { participant: MEMBER_LID, stanzaId: 'Q1', quotedMessage: { conversation: 'hi' } } })
  assert.deepEqual(calls[0], ['participants', 'remove', [MEMBER_LID]])
})
await test('owner can kick without being admin', async () => {
  await send('.kick', { from: OWNER, mentions: [MEMBER] }); assert.equal(calls[0][1], 'remove')
})
await test('bot must be admin', async () => {
  botIsAdmin = false
  const { forgetGroup } = await import('../lib/context.js'); forgetGroup(GROUP)
  assert.match(await send('.kick', { from: ADMIN, mentions: [MEMBER] }), /Make me an admin/)
  botIsAdmin = true; forgetGroup(GROUP)
})
await test('close / open group', async () => {
  await send('.close', { from: ADMIN }); assert.deepEqual(calls[0], ['setting', 'announcement'])
  await send('.open', { from: ADMIN }); assert.deepEqual(calls[0], ['setting', 'not_announcement'])
})
await test('removed commands are gone, and old goodbye / persona settings do nothing', async () => {
  const { commands } = await import('../lib/handler.js')
  const gone = ['alive', 'owner', 'persona', 'aireset', 'take', 'steal', 'tovid', 'tovideo', 'tagall', 'admins', 'setname', 'setdesc',
    'link', 'revoke', 'pin', 'unpin', 'ephemeral', 'disappear', 'goodbye', 'setgoodbye']
  assert.deepEqual(gone.filter((n) => commands.has(n)), [])
  const { onParticipants } = await import('../lib/events.js')
  Object.assign(db.group(GROUP), { goodbye: true, goodbyeText: 'bye @user', persona: 'a pirate' })
  sent = []
  await onParticipants(sock, { id: GROUP, action: 'remove', participants: [{ id: MEMBER }] })
  assert.equal(sent.length, 0)
})
await test('hidetag mentions everyone', async () => {
  await send('.hidetag meeting now', { from: ADMIN })
  assert.equal(sent[0].content.mentions.length, 3); assert.match(sent[0].content.text, /meeting now/)
})
await test('group command in DM is refused', async () => assert.match(await send('.hidetag', { group: false, from: ADMIN }), /only works in groups/))

await test('antilink delete', async () => {
  await send('.antilink delete', { from: ADMIN })
  const t = await send('join https://chat.whatsapp.com/XYZ', { from: MEMBER })
  assert.ok(sent.some((s) => s.content.delete)); assert.match(t, /Links aren't allowed/)
})
await test('antilink ignores admins and own group link', async () => {
  assert.equal(await send('see https://example.com', { from: ADMIN }), '')
  assert.equal(await send('our link https://chat.whatsapp.com/ABCDEF123', { from: MEMBER }), '')
})
await test('antilink warn then kick at limit', async () => {
  await send('.antilink warn', { from: ADMIN })
  assert.match(await send('www.spam.com', { from: MEMBER }), /warned \(1\/3\)/)
  await send('www.spam.com', { from: MEMBER })
  const t = await send('www.spam.com', { from: MEMBER })
  assert.match(t, /removed/); assert.equal(calls.at(-1)[1], 'remove')
  await send('.antilink off', { from: ADMIN })
})
await test('warn / warns / resetwarn', async () => {
  assert.match(await send('.warn spamming', { from: ADMIN, mentions: [MEMBER] }), /1\/3/)
  assert.match(await send('.warns', { from: MEMBER }), /1\/3/)
  assert.match(await send('.resetwarn', { from: ADMIN, mentions: [MEMBER] }), /cleared/)
})
await test('welcome on + message on join', async () => {
  await send('.welcome on', { from: ADMIN })
  await send('.setwelcome Hey @user, welcome to @group (@count)', { from: ADMIN })
  sent = []
  await onParticipants(sock, { id: GROUP, action: 'add', participants: [{ id: MEMBER_LID, phoneNumber: MEMBER }] })
  assert.equal(sent[0].content.text, 'Hey @233500000003, welcome to Test Group (3)')
})

await test('ai without key explains', async () => assert.match(await send('.ai hello'), /GEMINI_API_KEY/))

await test('private mode blocks others, owner still works', async () => {
  await send('.mode private', { from: OWNER })
  assert.equal(await send('.ping', { from: MEMBER }), '')
  assert.match(await send('.ping', { from: OWNER }), /Pinging/)
  await send('.mode public', { from: OWNER })
})
await test('owner-only command refused for others', async () => assert.match(await send('.mode private', { from: ADMIN }), /Only the owner/))
await test('ignores its own sent messages', async () => {
  rememberSent('S77')
  sent = []; await handleMessage(sock, { ...msg('.ping', { fromMe: true }), key: { remoteJid: GROUP, id: 'S77', fromMe: true } })
  assert.equal(sent.length, 0)
  // but you typing a command from the bot's own number still works
  assert.match(await send('.ping', { fromMe: true, from: BOT }), /Pinging/)
})

await test('addsudo gives owner powers, delsudo removes them', async () => {
  assert.match(await send('.mode private', { from: ADMIN }), /Only the owner/)
  assert.match(await send('.addsudo 233500000002', { from: OWNER }), /now an owner/)
  assert.match(await send('.sudolist', { from: ADMIN }), /233500000002/)
  assert.match(await send('.delsudo', { from: OWNER, mentions: [ADMIN] }), /no longer an owner/)
  assert.match(await send('.sudolist', { from: ADMIN }), /Only the owner/)
})
await test('addsudo by @lid mention resolves the real number', async () => {
  assert.match(await send('.addsudo', { from: OWNER, mentions: [MEMBER_LID] }), /233500000003 is now an owner/)
  await send('.delsudo 233500000003', { from: OWNER })
})
await test('antidelete sends deleted message to owner', async () => {
  await send('.antidelete on', { from: OWNER })
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'SECRET1', participant: MEMBER }, pushName: 'M', message: { conversation: 'oops secret' } })
  sent = []
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'REV1', participant: MEMBER }, message: { protocolMessage: { type: 0, key: { id: 'SECRET1', remoteJid: GROUP } } } })
  assert.equal(sent[0].jid, OWNER); assert.match(sent[0].content.text, /Deleted message[\s\S]*233500000003[\s\S]*Test Group/)
  assert.equal(sent[1].content.forward.message.conversation, 'oops secret')
  await send('.antidelete off', { from: OWNER })
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'S2', participant: MEMBER }, message: { conversation: 'x' } })
  sent = []
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'REV2', participant: MEMBER }, message: { protocolMessage: { type: 0, key: { id: 'S2' } } } })
  assert.equal(sent.length, 0)
})

await test('deleted messages are archived even when forwarding is off', async () => {
  const { allDeleted } = await import('../lib/deleted.js')
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'KEEP1', participant: MEMBER }, pushName: 'M', message: { conversation: 'deleted but kept' } })
  sent = []
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'REV3', participant: MEMBER }, message: { protocolMessage: { type: 0, key: { id: 'KEEP1' } } } })
  assert.equal(sent.length, 0) // antidelete is off: nothing is forwarded
  const kept = allDeleted().find((e) => e.id === 'KEEP1')
  assert.ok(kept, 'message kept for .storage')
  assert.equal(kept.text, 'deleted but kept')
  assert.equal(kept.kind, 'text')
  assert.equal(kept.group, 'Test Group')
})
await test('.storage sends deleted messages privately, never into the group', async () => {
  sent = []
  await handleMessage(sock, msg('.storage deleted', { from: OWNER }))
  assert.ok(sent[0].jid === GROUP && /Shadow storage[\s\S]*deleted: \*[1-9]/.test(sent[0].content.text), 'header counts deleted messages')
  // two messages deleted in the same millisecond can come in either order, so look through them all
  const item = sent.find((s) => s.jid === OWNER && /deleted but kept/.test(s.content.text))
  assert.ok(item && /Deleted message[\s\S]*Test Group[\s\S]*deleted but kept/.test(item.content.text), 'text sent to the owner')
  assert.ok(!sent.some((s) => s.jid === GROUP && s.content.text && /deleted but kept/.test(s.content.text)), 'group never receives it')
})
await test('.storage alone is view-once only', async () => {
  assert.doesNotMatch(await send('.storage', { from: OWNER }), /deleted/i)
})
await test('.fetch is owner-only and each number only pulls its own media', async () => {
  const { openDb } = await import('../lib/db.js')
  const { accountIds, capture, saveIndex } = await import('../lib/viewonce.js')
  assert.match(await send('.fetch', { from: MEMBER }), /Only the owner/)

  const mainFile = path.join(TMP, 'fetch-main.json')
  const pairedFile = path.join(TMP, 'fetch-paired.json')
  fs.rmSync(mainFile, { force: true }); fs.rmSync(pairedFile, { force: true })
  // the real main session: internal id "main", connected phone number in shadow.number
  const mainSock = { ...sock, shadow: { id: 'main', isMain: true, number: '233500000009', owners: [], db: openDb(mainFile) } }
  const pairedSock = { ...sock, shadow: { id: '233500000005', isMain: false, number: '233500000005', owners: ['233500000005'], db: openDb(pairedFile) } }
  assert.deepEqual(accountIds(mainSock), ['main', '233500000009'])
  assert.deepEqual(accountIds(pairedSock), ['233500000005'])

  // one entry filed under "main" (new saves) and one under the phone number (older
  // saves) both belong to the main number; the paired number has its own entry
  const seed = (base, shadowId, id, bytes) => {
    const e = capture({ ...base, shadow: { ...base.shadow, id: shadowId } }, {
      key: { remoteJid: GROUP, id, participant: MEMBER },
      message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, caption: bytes } } } },
    }, { download: false })
    const dir = path.join(process.env.SAVED_DIR, 'viewonce', String(e.account))
    fs.mkdirSync(dir, { recursive: true })
    e.file = path.join(dir, `${id}.jpg`)
    fs.writeFileSync(e.file, Buffer.from(bytes))
  }
  seed(mainSock, 'main', 'FETCH-M1', 'main-number-media')
  seed(mainSock, '233500000009', 'FETCH-N1', 'older-number-media')
  seed(pairedSock, '233500000005', 'FETCH-P1', 'paired-number-media')
  saveIndex()

  // main number with a count: one private item, header lists both saves
  sent = []
  await handleMessage(mainSock, msg('.fetch 1', { from: OWNER }))
  const header = sent.find((s) => s.content.text && /Fetch/.test(s.content.text))
  assert.ok(header, 'sends a fetch header')
  assert.match(header.content.text, /Fetch.*233500000009/)
  assert.match(header.content.text, /View-once saved: \*2\*/) // "main" + phone number entries
  assert.match(sent.find((s) => s.content.text && /Fetched/.test(s.content.text))?.content.text || '', /Fetched 1 item privately/)
  assert.ok(!sent.some((s) => s.jid === GROUP && (s.content.image || s.content.video)), 'never posts media into a group')

  // main number pulls all: both of its entries, private, never the paired one
  sent = []
  await handleMessage(mainSock, msg('.fetch', { from: OWNER }))
  const mainMedia = sent.filter((s) => s.jid === OWNER && s.content.image)
  const mainBytes = mainMedia.map((s) => s.content.image.toString()).sort()
  assert.deepEqual(mainBytes, ['main-number-media', 'older-number-media'])
  assert.ok(!sent.some((s) => s.content.image?.toString().includes('paired-number-media')))

  // the paired number pulls only its own media, to its own private chat
  sent = []
  await handleMessage(pairedSock, msg('.fetch', { from: '233500000005@s.whatsapp.net' }))
  const pairedHeader = sent.find((s) => s.content.text && /Fetch/.test(s.content.text))
  assert.match(pairedHeader.content.text, /Fetch.*233500000005/)
  assert.match(pairedHeader.content.text, /View-once saved: \*1\*/)
  const pairedMedia = sent.filter((s) => s.jid === '233500000005@s.whatsapp.net' && s.content.image)
  assert.equal(pairedMedia.length, 1)
  assert.equal(pairedMedia[0].content.image.toString(), 'paired-number-media')
  assert.ok(!sent.some((s) => /main-number-media|older-number-media/.test(s.content.image?.toString() || '')), 'never sees the main number media')
})
await test('.cloud reports when it is off and refuses to sync', async () => {
  const t = await send('.cloud', { from: OWNER })
  assert.match(t, /Cloud archive/)
  assert.match(t, /Off/)
  assert.match(await send('.cloud now', { from: OWNER }), /Cloud archive is off/)
})

await test('paired account: separate settings, private by default, its owner can use it', async () => {
  const { openDb } = await import('../lib/db.js')
  const pairedFile = path.join(TMP, 'paired.json')
  fs.rmSync(pairedFile, { force: true })
  const paired = { ...sock, shadow: { id: '233500000005', isMain: false, owners: ['233500000005'], db: openDb(pairedFile) } }
  const go = async (text, opts) => { sent = []; await handleMessage(paired, msg(text, opts)); return sent.map((x) => x.content.text || '').join('\n') }
  assert.equal(await go('.ping', { from: MEMBER }), '') // strangers ignored (private)
  assert.match(await go('.ping', { from: '233500000005@s.whatsapp.net' }), /Pinging/) // its owner works
  assert.match(await go('.ping', { from: OWNER }), /Pinging/) // main owner too
  await go('.antilink kick', { from: '233500000005@s.whatsapp.net' })
  assert.equal(paired.shadow.db.group(GROUP).antilink, 'kick')
  assert.equal(db.group(GROUP).antilink, 'off') // main account untouched
  assert.match(await go('.sessions', { from: OWNER }), /only works on the main/)
})
await test('pair rejects local-format numbers', async () => {
  assert.match(await send('.pair 0241234567', { from: OWNER }), /full number with country code/)
  assert.match(await send('.pair 233500000003', { from: MEMBER }), /Only the owner/)
})

await test('owner messaging from a hidden lid id is still recognised', async () => {
  const lidSock = { ...sock, signalRepository: { lidMapping: {
    getPNForLID: async (l) => (l === '7770009@lid' ? '233500000009@s.whatsapp.net' : null),
    getLIDForPN: async (p) => (p === '233500000009@s.whatsapp.net' ? '8880009@lid' : null),
  } } }
  const dm = (id, text) => ({ key: { remoteJid: id, id: 'L' + ++n }, pushName: 'O', message: { conversation: text } })
  sent = []; await handleMessage(lidSock, dm('7770009@lid', '.sudolist')); assert.match(sent[0].content.text, /Owners/)
  sent = []; await handleMessage(lidSock, dm('8880009@lid', '.sudolist')); assert.match(sent[0].content.text, /Owners/)
  sent = []; await handleMessage(lidSock, dm('1234@lid', '.sudolist')); assert.match(sent[0].content.text, /Only the owner/)
})

await test('vv explains when WhatsApp gave no media', async () => {
  const t = await send('.vv', { from: OWNER, quoted: { participant: MEMBER, stanzaId: 'VO9', quotedMessage: { imageMessage: { viewOnce: true } } } })
  assert.match(t, /No view-once media on this device/)
})
await test('vv remembers view-once messages as they arrive', async () => {
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'VO1', participant: MEMBER }, message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, caption: 'hi' } } } } })
  const t = await send('.vv', { from: OWNER, quoted: { participant: MEMBER, stanzaId: 'VO1', quotedMessage: { imageMessage: { viewOnce: true } } } })
  assert.match(t, /No view-once media on this device/) // neither copy has media in this fake one
})

await test('view-once copies merge without losing the downloadable one', async () => {
  const { capture, get } = await import('../lib/viewonce.js')
  const key = { remoteJid: GROUP, id: 'VO7', participant: MEMBER }
  const full = { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, caption: 'hello', mediaKey: 'k', directPath: '/x' } } } }
  capture(sock, { key, message: full }, { download: false })
  assert.equal(get('VO7').caption, 'hello')
  // WhatsApp sometimes hands a device the wrapper stripped of media keys; that copy
  // must not replace the one that can still be downloaded.
  capture(sock, { key, message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } } }, { download: false })
  assert.equal(get('VO7').node.directPath, '/x')
})

await test('online menu: header plus full command list', async () => {
  const { buildMenu } = await import('../plugins/general.js')
  const t = buildMenu({ name: 'Owner', mode: 'private', header: '🟢 back online' })
  assert.match(t, /^🟢 back online\n\n╭━━━〔 🥷 \*SHADOW\*/); assert.match(t, /MULTI-USER/); assert.match(t, /Mode: private/)
})

await test('antivv p/g/off toggles and ignores view-once without media', async () => {
  assert.match(await send('.antivv p', { from: OWNER }), /sent to you privately/)
  assert.equal(db.settings().antivv, 'p')
  sent = []
  await handleMessage(sock, { key: { remoteJid: GROUP, id: 'VO5', participant: MEMBER }, pushName: 'M', message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } } })
  assert.equal(sent.length, 0) // no media from WhatsApp -> nothing to send, no crash
  assert.match(await send('.antivv off', { from: OWNER }), /turned off/)
  assert.match(await send('.antivv p', { from: MEMBER }), /Only the owner/)
})

// ---------- new command pack ----------
await test('ban / banlist / unban', async () => {
  await send('.ban', { from: ADMIN, mentions: [MEMBER] })
  assert.ok(db.group(GROUP).bans.includes('233500000003'))
  assert.match(await send('.banlist', { from: MEMBER }), /233500000003/)
  assert.match(await send('.unban', { from: ADMIN, mentions: [MEMBER] }), /Unbanned/)
  assert.ok(!db.group(GROUP).bans.includes('233500000003'))
})

await test('banned members are removed when they rejoin', async () => {
  db.group(GROUP).bans = ['233500000003']; db.save()
  sent = []; calls = []
  await onParticipants(sock, { id: GROUP, action: 'add', participants: [{ id: MEMBER_LID, phoneNumber: MEMBER }] })
  assert.equal(calls[0][1], 'remove')
  assert.deepEqual(calls[0][2], [MEMBER])
  db.group(GROUP).bans = []; db.save()
})

await test('setrules / rules and a private copy on join', async () => {
  assert.match(await send('.setrules Be kind | No spam', { from: ADMIN }), /Rules saved/)
  assert.match(await send('.rules', { from: MEMBER }), /Be kind \| No spam/)
  sent = []
  await onParticipants(sock, { id: GROUP, action: 'add', participants: [{ id: MEMBER_LID, phoneNumber: MEMBER }] })
  assert.ok(sent.some((s) => s.jid === MEMBER && /Rules/.test(s.content.text || '')), 'rules sent privately')
  await send('.setrules off', { from: ADMIN })
  assert.equal(db.group(GROUP).rules, '')
})

await test('report forwards to the admins privately', async () => {
  sent = []
  await send('.report please look', { from: MEMBER, quoted: { participant: ADMIN, stanzaId: 'R1', quotedMessage: { conversation: 'bad thing' } } })
  assert.ok(sent.some((s) => s.jid === ADMIN && /Report/.test(s.content.text || '')))
  assert.ok(sent.some((s) => s.jid === OWNER))
  assert.match(sent.at(-1).content.text, /sent to 2 admins/)
})

await test('antiflood warns a fast sender', async () => {
  const FLOODER = '233500000007@s.whatsapp.net'
  await send('.antiflood 3 10', { from: ADMIN })
  for (let i = 0; i < 3; i++) await send('spam ' + i, { from: FLOODER })
  assert.match(await send('spam 3', { from: FLOODER }), /warned \(1\/3\)/)
  await send('.antiflood off', { from: ADMIN })
  assert.equal(db.group(GROUP).antiflood.on, false)
})

await test('antitag warns mass mentions', async () => {
  await send('.antitag warn 3', { from: ADMIN })
  await send('.resetwarn', { from: ADMIN, mentions: [MEMBER] })
  assert.match(await send('look', { from: MEMBER, mentions: [ADMIN, OWNER, BOT] }), /warned \(1\/3\)/)
  await send('.resetwarn', { from: ADMIN, mentions: [MEMBER] })
  await send('.antitag off', { from: ADMIN })
  assert.equal(db.group(GROUP).antitag, 'off')
})

await test('warnlimit changes the kick threshold', async () => {
  await send('.warnlimit 2', { from: ADMIN })
  await send('.resetwarn', { from: ADMIN, mentions: [MEMBER] })
  assert.match(await send('.warn one', { from: ADMIN, mentions: [MEMBER] }), /1\/2/)
  assert.match(await send('.warn two', { from: ADMIN, mentions: [MEMBER] }), /removed/)
  await send('.warnlimit off', { from: ADMIN })
})

await test('stats shows counters for the owner', async () => {
  const t = await send('.stats', { from: OWNER })
  assert.match(t, /Messages handled:/)
  assert.match(t, /Commands run:/)
  assert.match(t, /Logins online:/)
  assert.match(await send('.stats', { from: MEMBER }), /Only the owner/)
})

await test('backup sends a zip of the data folder', async () => {
  db.flush() // make sure database.json is on disk before zipping
  await send('.backup', { from: OWNER })
  const doc = sent.find((s) => s.content.document)
  assert.ok(doc, 'document sent')
  assert.match(doc.content.fileName, /^shadow-data-.*\.zip$/)
  const AdmZip = (await import('adm-zip')).default
  const zip = new AdmZip(doc.content.document)
  assert.ok(zip.getEntries().some((e) => e.entryName === 'data/database.json'))
})

await test('restore asks for a zip', async () => {
  assert.match(await send('.restore', { from: OWNER }), /Reply to a Shadow backup/)
})

await test('broadcast is owner-only and sends to groups', async () => {
  assert.match(await send('.broadcast hi', { from: MEMBER }), /Only the owner/)
  const t = await send('.broadcast hi all', { from: OWNER })
  assert.ok(sent.some((s) => s.jid === GROUP && s.content.text === 'hi all'))
  assert.match(t, /Broadcast sent to \*1\* group/)
})

await test('broadcast to one named group: its admins and the owner only', async () => {
  const OTHER = '120363000000000002@g.us'
  const old = sock.groupFetchAllParticipating
  const people = [{ id: '9990002@lid', phoneNumber: ADMIN, admin: 'admin' }, { id: MEMBER_LID, phoneNumber: MEMBER, admin: null }]
  sock.groupFetchAllParticipating = async () => ({
    [GROUP]: { id: GROUP, subject: 'Test Group', participants: people },
    [OTHER]: { id: OTHER, subject: 'Secret Group', participants: people.map((x) => ({ ...x, admin: null })) },
  })
  const posts = () => sent.filter((s) => s.content.mentions)
  try {
    assert.match(await send('.broadcast test  group | Exam | moved', { from: ADMIN, group: false }), /Sent to \*Test Group\* \(2 members/)
    assert.deepEqual(posts(), [{ jid: GROUP, content: { text: 'Exam | moved', mentions: ['9990002@lid', MEMBER_LID] } }])
    await send('.broadcast Test Group | hi', { from: '9990002@lid', alt: ADMIN }); assert.equal(posts().length, 1)
    assert.match(await send('.broadcast Test Group | hi', { from: MEMBER }), /no group called/); assert.equal(sent.length, 1)
    assert.match(await send('.broadcast Secret Group | hi', { from: ADMIN }), /no group called/); assert.equal(sent.length, 1)
    assert.match(await send('.broadcast hi', { from: ADMIN }), /Only the owner/); assert.equal(sent.length, 1)
    assert.match(await send('.broadcast Tset | hi', { from: OWNER }), /Nothing was sent/); assert.equal(sent.length, 1)
    assert.match(await send('.broadcast group | hi', { from: OWNER }), /More than one/); assert.equal(sent.length, 1)
    assert.match(await send('.broadcast Secret Group |', { from: OWNER }), /after the \| sign/); assert.equal(sent.length, 1)
    await send('.broadcast Secret Group | hi', { from: OWNER }); assert.equal(posts()[0].jid, OTHER)
    assert.match(await send('.broadcast all | hi', { from: OWNER }), /\*2\* groups/)
  } finally { sock.groupFetchAllParticipating = old }
})

await test('message DMs every linked number, main owner only', async () => {
  const { sessions } = await import('../lib/sessions.js')
  const before = new Map(sessions)
  sessions.clear()
  try {
    assert.match(await send('.message hi', { from: OWNER }), /No other numbers/)
    for (const id of ['233500000071', '233500000072', '233500000009']) sessions.set(id, { id, isMain: false, owners: [id], status: 'offline' })
    assert.match(await send('.message hi', { from: MEMBER }), /Only the owner/); assert.equal(sent.length, 1)
    assert.match(await send('.message', { from: OWNER }), /Write a message/); assert.equal(sent.length, 1)
    assert.match(await send('.message Update tonight', { from: OWNER }), /sent to \*2\* of 2/)
    assert.deepEqual(sent.slice(0, 2).map((s) => s.jid), ['233500000071@s.whatsapp.net', '233500000072@s.whatsapp.net']) // not the sender
    assert.match(sent[0].content.text, /Message from the Shadow owner\*\n\nUpdate tonight/)
    // a linked number's own owner may not message everyone, or broadcast to every group
    const linked = { ...sock, shadow: { id: '233500000071', isMain: false, owners: ['233500000071'], db: { settings: () => ({}), group: () => ({}), save() {} } } }
    for (const cmd of ['.message hi', '.broadcast hi']) {
      sent = []
      await handleMessage(linked, msg(cmd, { fromMe: true }))
      assert.equal(sent.length, 1); assert.match(sent[0].content.text, /🔒/)
    }
  } finally { sessions.clear(); for (const [k, v] of before) sessions.set(k, v) }
})

await test('autosave sends the owner a copy of each new status', async () => {
  const { saveStatus, timing } = await import('../lib/status.js')
  const gap = timing.gap
  timing.gap = 1
  const account = { id: 'main', isMain: true, owners: [], db }
  const status = (id, message, extra = {}) => ({ key: { remoteJid: 'status@broadcast', id, participant: MEMBER_LID, participantAlt: MEMBER, ...extra.key }, pushName: 'Ama', messageTimestamp: extra.at || Math.floor(Date.now() / 1000), message })
  const photo = { imageMessage: { caption: 'beach day', mimetype: 'image/jpeg', fileLength: 10 } }
  const ok = async () => Buffer.from('pic')
  try {
    assert.match(await send('.autosave on', { from: MEMBER }), /Only numbers connected/)
    sent = []
    assert.equal(await saveStatus(sock, account, status('a0', photo), ok), false) // off by default
    assert.match(await send('.autosave on', { from: OWNER }), /on\*/)
    sent = []
    assert.equal(await saveStatus(sock, account, status('a1', photo), ok), true)
    assert.equal(sent.length, 1); assert.equal(sent[0].jid, OWNER)
    assert.equal(sent[0].content.image.toString(), 'pic')
    assert.match(sent[0].content.caption, /Ama · \+233500000003[\s\S]*beach day/)
    assert.equal(await saveStatus(sock, account, status('a1', photo), ok), false) // delivered twice
    assert.equal(await saveStatus(sock, account, status('a2', photo, { at: 1700000000 }), ok), false) // old
    assert.equal(await saveStatus(sock, account, status('a3', photo, { key: { fromMe: true } }), ok), false)
    assert.equal(await saveStatus(sock, account, status('a4', { protocolMessage: { type: 0 } }), ok), false)
    assert.equal(sent.length, 1)
    await saveStatus(sock, account, status('a5', { extendedTextMessage: { text: 'good morning' } }), ok)
    assert.match(sent[1].content.text, /good morning/)
    await saveStatus(sock, account, status('a6', { audioMessage: { ptt: true } }), ok)
    assert.match(sent[2].content.text, /Ama/); assert.equal(sent[3].content.ptt, true)
    // a failed download still reaches the owner, and does not block the next one
    await saveStatus(sock, account, status('a7', photo), async () => { throw new Error('gone') })
    assert.ok(sent[5].content.forward)
    // a linked number's copies go to that number, not the main owner
    const mine = { autosave: true }
    const linked = { id: '233500000071', isMain: false, owners: ['233500000071'], db: { settings: () => mine } }
    await saveStatus(sock, linked, status('a1', photo), ok)
    assert.equal(sent.at(-1).jid, '233500000071@s.whatsapp.net')
    mine.botOff = true
    assert.equal(await saveStatus(sock, linked, status('a8', photo), ok), false)
    await send('.autosave off', { from: OWNER })
    assert.equal(await saveStatus(sock, account, status('a9', photo), ok), false)
  } finally { timing.gap = gap }
})

await test('every connected number can use .autosave and .save for itself', async () => {
  const { sessions } = await import('../lib/sessions.js')
  const { noteStatus, timing } = await import('../lib/status.js')
  const { openDb } = await import('../lib/db.js')
  const gap = timing.gap
  timing.gap = 1
  const id = '233500000002' // ADMIN's own linked number
  const account = { id, isMain: false, owners: [id], status: 'online', db: openDb(path.join(TMP, 'linked-status.json')) }
  const own = { ...sock, user: { id: id + ':3@s.whatsapp.net' }, shadow: account }
  const type = async (text) => { sent = []; await handleMessage(own, msg(text, { fromMe: true })) }
  sessions.set(id, account)
  try {
    await type('.autosave on')
    assert.match(sent[0].content.text, /Auto-save status \*on/)
    assert.equal(account.db.settings().autosave, true); assert.ok(!db.settings().autosave)
    // the main Shadow reads the same group: it stays quiet instead of refusing them
    assert.equal(await send('.autosave on', { from: ADMIN }), '')
    account.status = 'offline'
    assert.match(await send('.autosave on', { from: ADMIN }), /Only numbers connected/)
  } finally { sessions.delete(id); timing.gap = gap }
})

await test('download: links, sites and safety', async () => {
  const { linksIn, siteOf, photosIn } = await import('../lib/download.js')
  assert.deepEqual(linksIn('see https://vm.tiktok.com/ZM1/, or youtu.be/abc?t=1!'), ['https://vm.tiktok.com/ZM1/', 'https://youtu.be/abc?t=1'])
  assert.equal(siteOf('https://www.snapchat.com/spotlight/x'), 'Snapchat')
  for (const bad of ['http://127.0.0.1/x', 'http://169.254.169.254/latest', 'https://tiktok.com.evil.net/a', 'https://eviltiktok.com/a', 'file:///etc/passwd', 'https://tiktok.com@evil.net/a', 'http://youtube.com:8080/a']) assert.equal(siteOf(bad), null, bad)
  assert.deepEqual(photosIn('<meta property="og:image" content="https://i.x/a.jpg?a=1&amp;b=2">', 'Pinterest'), ['https://i.x/a.jpg?a=1&b=2'])
  assert.deepEqual(photosIn('<meta property="og:type" content="video.other"><meta property="og:image" content="https://i.x/a.jpg">', 'Facebook'), []) // a thumbnail is not the video
  const slides = { __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: { imagePost: { images: [{ imageURL: { urlList: ['https://p/1'] } }, { imageURL: { urlList: ['https://p/2'] } }] } } } } } }
  assert.deepEqual(photosIn(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(slides)}</script>`, 'TikTok'), ['https://p/1', 'https://p/2'])
})

if (process.platform !== 'win32') await test('download sends the files, then clears them from the server', async () => {
  const sharp = (await import('sharp')).default
  const dir = path.join(TMP, 'saved', 'downloads')
  // stands in for yt-dlp: what it does depends on the link
  const fake = path.join(TMP, 'fake-ytdlp')
  fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('fs'), a = process.argv, link = a.at(-1), out = a[a.indexOf('-o') + 1].replace('%(autonumber)02d', '01')
if (process.env.OWNER_NUMBER || process.env.GEMINI_API_KEY !== undefined) { console.error('leaked settings'); process.exit(1) }
if (a.at(-2) !== '--') process.exit(9)
if (link.includes('good')) fs.writeFileSync(out.replace('%(ext)s', 'mp4'), 'video')
else if (link.includes('slow')) { fs.writeFileSync(out.replace('%(ext)s', 'mp4'), Buffer.alloc(41 * 1024 * 1024)) }
else if (link.includes('yt')) { console.error('ERROR: Sign in to confirm you\u2019re not a bot'); process.exit(1) }
else { console.error('ERROR: no video in this post'); process.exit(1) }
`, { mode: 0o755 })
  process.env.YTDLP_PATH = fake
  const realFetch = globalThis.fetch
  const jpg = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
  const asked = []
  globalThis.fetch = async (u) => {
    asked.push(String(u))
    if (u.includes('/pin/inside')) return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/admin' } })
    if (u.includes('/pin/')) return new Response('<meta property="og:image" content="https://i.pinimg.com/a.png">')
    if (u.includes('pinimg')) return new Response(jpg)
    return new Response('', { status: 404 })
  }
  // look at the file while it is being sent: it is gone afterwards
  const seen = []
  const s2 = { ...sock, async sendMessage(jid, c) { const m = c.video || c.image; if (m) { seen.push({ c, bytes: fs.readFileSync(m.url) }) } return sock.sendMessage(jid, c) } }
  const go = async (text, opts) => { sent = []; seen.length = 0; await handleMessage(s2, msg(text, opts)); return sent.map((s) => s.content.text || '').join('') }
  const left = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
  try {
    assert.match(await go('.download'), /Reply to a message that has a link/)
    assert.match(await go('.download http://127.0.0.1/x'), /cannot download from that site/)
    // the way it is meant to be used: a reply to the link
    await go('.download', { quoted: { stanzaId: 'x', participant: ADMIN, quotedMessage: { conversation: 'watch https://vm.tiktok.com/good/' } } })
    assert.equal(seen.length, 1); assert.equal(seen[0].bytes.toString(), 'video'); assert.match(seen[0].c.caption, /TikTok/)
    assert.deepEqual(left(), [])
    await go('.dl https://pinterest.com/pin/1')
    assert.equal((await sharp(seen[0].bytes).metadata()).format, 'jpeg')
    asked.length = 0
    assert.match(await go('.dl https://pinterest.com/pin/inside'), /could not get anything/)
    assert.ok(!asked.some((u) => u.includes('127.0.0.1')), 'never follows a redirect into the host')
    assert.match(await go('.dl https://youtube.com/yt'), /YouTube is blocking this server/)
    assert.match(await go('.dl https://youtube.com/slow'), /too big/)
    assert.deepEqual(left(), [])
  } finally { globalThis.fetch = realFetch; delete process.env.YTDLP_PATH }
})

await test('transcribe and summarise ask for a message', async () => {
  assert.match(await send('.transcribe'), /Reply to a voice note/)
  assert.match(await send('.summarise'), /Reply to the long message/)
})

await test('autoreply needs owner approval and remembers the chat', async () => {
  const config = (await import('../config.js')).default
  const savedKey = config.GEMINI_API_KEY
  config.GEMINI_API_KEY = '' // tests must never call the AI service
  try {
    assert.match(await send('.autoreply on', { from: MEMBER }), /only the bot owner/i)
    assert.match(await send('.autoreply on', { from: OWNER }), /is \*on\* in this chat/)
    assert.equal(db.group(GROUP).autoReply, true)
    assert.match(await send('.autoreply', { from: OWNER }), /All chats: \*on\*/)
    // without a Gemini key the watcher stays quiet instead of crashing
    assert.equal(await send('hello everyone', { from: MEMBER }), '')
    await send('.autoreply off', { from: OWNER })
    assert.equal(db.group(GROUP).autoReply, false)
  } finally {
    config.GEMINI_API_KEY = savedKey
  }
})

await test('autoreply master switch and private-chat mode', async () => {
  assert.match(await send('.autoreply all off', { from: OWNER }), /suspended/)
  assert.equal(db.settings().autoreply, false)
  await send('.autoreply all on', { from: OWNER })
  assert.equal(db.settings().autoreply, true)
  assert.match(await send('.autoreply dms on', { from: OWNER }), /any private chat/)
  assert.equal(db.settings().autoreplyDms, true)
  await send('.autoreply dms off', { from: OWNER })
  assert.equal(db.settings().autoreplyDms, false)
})

await test('allowai approves and revokes AI access', async () => {
  assert.match(await send('.allowai 233500000003', { from: MEMBER }), /Only the owner/)
  assert.match(await send('.allowai', { from: OWNER }), /Nobody else is approved/)
  assert.match(await send('.allowai 233500000009', { from: OWNER }), /already an owner/)
  assert.match(await send('.allowai 233500000003', { from: OWNER }), /can now switch/)
  assert.deepEqual(db.settings().aiAllowed, ['233500000003'])
  assert.match(await send('.allowai 233500000003', { from: OWNER }), /already approved/)
  assert.match(await send('.allowai del 233500000003', { from: OWNER }), /can no longer/)
  assert.match(await send('.allowai del 233500000003', { from: OWNER }), /not on the AI auto-reply list/)
  // a mention works too
  await send('.allowai', { from: OWNER, mentions: [MEMBER] })
  assert.deepEqual(db.settings().aiAllowed, ['233500000003'])
  await send('.allowai del', { from: OWNER, mentions: [MEMBER] })
  assert.deepEqual(db.settings().aiAllowed, [])
})

await test('only the owner toggles group AI; approved numbers toggle their own DM', async () => {
  await send('.allowai 233500000003', { from: OWNER }) // MEMBER
  await send('.allowai 233500000002', { from: OWNER }) // ADMIN
  // in a group only the owner may switch AI chatting — not approved numbers, not admins
  assert.match(await send('.autoreply on', { from: MEMBER }), /only the bot owner/i)
  assert.match(await send('.autoreply on', { from: ADMIN }), /only the bot owner/i)
  assert.equal(db.group(GROUP).autoReply, false)
  // the owner can
  assert.match(await send('.autoreply on', { from: OWNER }), /is \*on\* in this chat/)
  assert.equal(db.group(GROUP).autoReply, true)
  await send('.autoreply off', { from: OWNER })
  assert.equal(db.group(GROUP).autoReply, false)
  // a private chat needs no owner — an approved number switches its own on
  assert.match(await send('.autoreply on', { from: MEMBER, group: false }), /is \*on\* in this chat/)
  assert.equal(db.group(MEMBER).autoReply, true)
  // only the owner controls all / dms
  assert.match(await send('.autoreply all off', { from: ADMIN }), /Goddess Amanda/)
  // clean up, then revoke
  await send('.autoreply off', { from: MEMBER, group: false })
  await send('.allowai del 233500000003', { from: OWNER })
  await send('.allowai del 233500000002', { from: OWNER })
  // revoked: a non-approved number can't switch its own DM on either
  assert.match(await send('.autoreply on', { from: MEMBER, group: false }), /Goddess Amanda/)
})

await test('tito starts and stops a private chat', async () => {
  const config = (await import('../config.js')).default
  const savedKey = config.GEMINI_API_KEY
  config.GEMINI_API_KEY = '' // tests must never call the AI service
  try {
    // the command is for private chats only
    assert.match(await send('.tito', { from: MEMBER }), /approved admin/)
    // nobody can switch it on without the owner's approval
    assert.match(await send('.tito', { from: MEMBER, group: false }), /Goddess Amanda/)
    assert.equal(db.group(MEMBER).autoReply, false)
    await send('.allowai 233500000003', { from: OWNER })
    // it needs a Gemini key before it can switch on
    assert.match(await send('.tito what is up', { from: MEMBER, group: false }), /not set up/)
    assert.match(await send('.tito', { from: MEMBER, group: false }), /not set up/)
    assert.equal(db.group(MEMBER).autoReply, false)

    config.GEMINI_API_KEY = 'test-key'
    // the owner can still pause everyone
    await send('.autoreply all off', { from: OWNER })
    assert.match(await send('.tito', { from: MEMBER, group: false }), /paused/)
    await send('.autoreply all on', { from: OWNER })

    // the user can start and stop it himself in his own private chat
    assert.match(await send('.tito', { from: MEMBER, group: false }), /can talk to \*Tito\*/)
    assert.equal(db.group(MEMBER).autoReply, true)
    assert.match(await send('.tito off', { from: MEMBER, group: false }), /will stop answering/)
    assert.equal(db.group(MEMBER).autoReply, false)
  } finally {
    config.GEMINI_API_KEY = savedKey
  }
})

await test('auto-reply only answers approved people in private chats', async () => {
  const config = (await import('../config.js')).default
  const saved = { key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, fetch: globalThis.fetch }
  let asked = 0
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  globalThis.fetch = async () => { asked++; return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'hey' }] } }] }) } }
  const says = async (from) => { const n = asked; await send('hello there', { from, group: false }); await new Promise((r) => setTimeout(r, 30)); return asked > n }
  try {
    await send('.allowai del 233500000003', { from: OWNER })
    // a chat somebody switched on earlier without approval stays quiet now
    db.group(MEMBER).autoReply = true
    delete db.group(MEMBER).autoReplyBy
    assert.equal(await says(MEMBER), false)
    await send('.allowai 233500000003', { from: OWNER })
    assert.equal(await says(MEMBER), true)
    // a chat the owner switched on himself works without approval
    Object.assign(db.group(ADMIN), { autoReply: true, autoReplyBy: 'owner' })
    assert.equal(await says(ADMIN), true)
    Object.assign(db.group(ADMIN), { autoReply: false })
  } finally {
    await send('.allowai del 233500000003', { from: OWNER })
    db.group(MEMBER).autoReply = false
    config.GEMINI_API_KEY = saved.key
    config.AUTOREPLY_DELAY = saved.delay
    globalThis.fetch = saved.fetch
  }
})

await test('a paired number needs .allowai before it can use auto-reply', async () => {
  const config = (await import('../config.js')).default
  const { openDb } = await import('../lib/db.js')
  const saved = { key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, fetch: globalThis.fetch }
  const userDb = openDb(path.join(TMP, '233500000077.json'))
  const SELF = '233500000077@s.whatsapp.net'
  const out = []
  let asked = 0
  let n = 0
  const user = {
    ...sock, user: { id: '233500000077:3@s.whatsapp.net', lid: '9990077:3@lid' },
    shadow: { id: '233500000077', isMain: false, owners: ['233500000077'], db: userDb },
    async sendMessage(jid, c) { out.push({ jid, text: c.text }); return { key: { id: 'P' + out.length } } },
  }
  const go = async (chat, text, fromMe) => {
    const before = out.length
    await handleMessage(user, { key: { remoteJid: chat, fromMe, id: 'pair' + n++ }, message: { conversation: text }, pushName: 'x' })
    await new Promise((r) => setTimeout(r, 30))
    return out.slice(before).map((o) => o.text).join('\n')
  }
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  globalThis.fetch = async () => { asked++; return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'tito here' }] } }] }) } }
  try {
    // not approved: no way to switch it on, and they cannot approve themselves
    for (const c of ['.autoreply on', '.autoreply dms on', '.autoreply all on', '.tito']) assert.match(await go(SELF, c, true), /Goddess Amanda/, c)
    assert.match(await go(GROUP, '.autoreply on', true), /Goddess Amanda/)
    assert.match(await go(SELF, '.allowai 233500000077', true), /Only the main bot owner/)
    userDb.settings().autoreplyDms = true // switched on before this rule existed
    assert.equal(await go('233500000081@s.whatsapp.net', 'hi', false), '')
    userDb.settings().autoreplyDms = false
    // approved: one command in their own chat answers everybody who writes to them
    await send('.allowai 233500000077', { from: OWNER })
    assert.match(await go('9990077@lid', '.autoreply on', true), /every private message/)
    assert.equal(await go('233500000082@s.whatsapp.net', 'hi', false), 'tito here')
    assert.equal(await go('9990083@lid', 'hi', false), 'tito here')
    assert.equal(await go(GROUP, 'hi', false), '')
    assert.equal(await go('1203@newsletter', 'hi', false), '')
    // the owner takes it back: replies stop at once
    await send('.allowai del 233500000077', { from: OWNER })
    assert.equal(await go('233500000084@s.whatsapp.net', 'hi', false), '')
    assert.equal(asked, 2)
    assert.match(await go(SELF, '.autoreply off', true), /is \*off\*/)
  } finally {
    config.GEMINI_API_KEY = saved.key
    config.AUTOREPLY_DELAY = saved.delay
    globalThis.fetch = saved.fetch
  }
})

await test('allowai works for hidden numbers and loosely typed numbers', async () => {
  const hidden = '9990088@lid' // WhatsApp shows only this id, never the phone number
  const lidSock = { ...sock, signalRepository: { lidMapping: {
    getPNForLID: async () => null,
    getLIDForPN: async (pn) => (pn.startsWith('233500000088@') ? hidden : null),
  } } }
  const ask = async () => {
    sent = []
    await handleMessage(lidSock, { key: { remoteJid: hidden, fromMe: false, id: 'lid' + Math.random() }, message: { conversation: '.autoreply on' }, pushName: 'x' })
    return sent.map((s) => s.content.text).join('\n')
  }
  assert.match(await ask(), /Goddess Amanda/)
  assert.match(await send('.allowai +233 50 000 0088', { from: OWNER }), /233500000088 can now switch/)
  assert.match(await ask(), /is \*on\* in this chat/)
  await send('.allowai del 233500000088', { from: OWNER })
  assert.match(await ask(), /Goddess Amanda/)
  // tagging somebody puts their hidden id in the text; that id is not a phone number
  assert.match(await send('.allowai @123456789012345', { from: OWNER, mentions: [MEMBER_LID] }), /233500000003 can now switch/)
  await send('.allowai del 233500000003', { from: OWNER })
  // 233 followed by the local 0 is the same number
  assert.match(await send('.allowai 2330500000088', { from: OWNER }), /233500000088 can now switch/)
  assert.match(await send('.allowai del 233500000088', { from: OWNER }), /can no longer/)
})

await test('slash /help works and /voice toggles per chat', async () => {
  assert.match(await send('/help ping'), /Check how fast/)
  assert.match(await send('/help'), /SHADOW/)
  const saved = db.group(GROUP).voiceReply
  try {
    assert.equal(db.group(GROUP).voiceReply, true)
    assert.match(await send('/voice off', { from: ADMIN }), /are \*off\*/)
    assert.equal(db.group(GROUP).voiceReply, false)
    assert.match(await send('/voice on', { from: MEMBER }), /Only group admins/)
    assert.equal(db.group(GROUP).voiceReply, false)
    assert.match(await send('/voice', { from: MEMBER }), /Voice replies.*\*off\*/)
    assert.match(await send('/voice on', { from: OWNER }), /are \*on\*/)
    assert.equal(db.group(GROUP).voiceReply, true)
  } finally {
    db.group(GROUP).voiceReply = saved
  }
})

await test('groups need a trigger; private chats answer naturally', async () => {
  const TG = '120363000000000099@g.us'
  const DM = '233500000080@s.whatsapp.net'
  const saved = {
    key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, cooldown: config.AI_COOLDOWN_SECONDS,
    limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS, triggers: config.AI_GROUP_TRIGGERS,
    fetch: globalThis.fetch,
  }
  const bodies = []
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  const g = db.group(TG)
  const gdm = db.group(DM)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, dmAutoReply: gdm.autoReply, dmAutoReplyBy: gdm.autoReplyBy }
  g.autoReply = true; g.autoReplyBy = 'owner'
  gdm.autoReply = true; gdm.autoReplyBy = 'owner'; gdm.voiceReply = false
  globalThis.fetch = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return geminiJson('group answer') }
  let n = 0
  const tgMsg = (text, { from = MEMBER, mentions, quoted } = {}) => ({
    key: { remoteJid: TG, id: 'TG' + (++n), fromMe: false, participant: from },
    pushName: 'Tester',
    message: mentions || quoted
      ? { extendedTextMessage: { text, contextInfo: { mentionedJid: mentions, ...(quoted || {}) } } }
      : { conversation: text },
  })
  const tgSend = async (text, opts = {}) => {
    sent = []; calls = []
    await handleMessage(sock, tgMsg(text, opts))
    await wait(50)
    return replies()
  }
  try {
    // no trigger: ignored even though auto-reply is on
    assert.equal(await tgSend('hello everyone'), '')
    assert.equal(bodies.length, 0)
    // bot name at the start is stripped from the prompt
    assert.match(await tgSend('Tito what is two plus two'), /group answer/)
    assert.match(bodies[0].contents.at(-1).parts[0].text, /^\[Tester\]: what is two plus two$/i)
    // @mention and reply-to-bot work without a name
    assert.match(await tgSend('what is up', { mentions: [BOT] }), /group answer/)
    assert.match(await tgSend('and this', { quoted: { participant: BOT, stanzaId: 'Q1', quotedMessage: { conversation: 'hi' } } }), /group answer/)
    assert.equal(bodies.length, 3)
    // trigger list is configurable
    config.AI_GROUP_TRIGGERS = ['hey shadow']
    assert.equal(await tgSend('Tito are you there'), '')
    assert.match(await tgSend('hey shadow are you there'), /group answer/)
    assert.match(bodies[3].contents.at(-1).parts[0].text, /\[Tester\]: are you there$/)
    // /ask works as a direct group command too
    assert.match(await tgSend('/ask quick question'), /group answer/)
    assert.equal(bodies[4].contents.at(-1).parts[0].text, 'quick question')
    // private chats do not need a trigger
    assert.match(await watchSend('hello privately', { from: DM, group: false }), /group answer/)
    assert.equal(bodies[5].contents.at(-1).parts[0].text, 'hello privately')
  } finally {
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window, AI_GROUP_TRIGGERS: saved.triggers,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(TG), { autoReply: prev.autoReply, autoReplyBy: prev.autoReplyBy })
    Object.assign(db.group(DM), { autoReply: prev.dmAutoReply, autoReplyBy: prev.dmAutoReplyBy, voiceReply: true })
  }
})

await test('conversation history is limited and /reset clears it', async () => {
  const DM = '233500000081@s.whatsapp.net'
  const saved = {
    key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, cooldown: config.AI_COOLDOWN_SECONDS,
    limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS, history: config.AI_HISTORY_LIMIT,
    fetch: globalThis.fetch,
  }
  const bodies = []
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  config.AI_HISTORY_LIMIT = 2
  const g = db.group(DM)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, voiceReply: g.voiceReply }
  g.autoReply = true; g.autoReplyBy = 'owner'; g.voiceReply = false
  globalThis.fetch = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return geminiJson('answer ' + bodies.length) }
  try {
    await watchSend('first', { from: DM, group: false })
    await watchSend('second', { from: DM, group: false })
    await watchSend('third', { from: DM, group: false })
    assert.equal(bodies[0].contents.length, 1)
    assert.equal(bodies[2].contents.length, 5, 'two saved turns plus the new question')
    assert.match(await send('/reset', { from: DM, group: false }), /Cleared the recent conversation/i)
    await watchSend('fourth', { from: DM, group: false })
    assert.equal(bodies[3].contents.length, 1, 'history cleared')
    config.AI_HISTORY_LIMIT = 0
    await watchSend('fifth', { from: DM, group: false })
    await watchSend('sixth', { from: DM, group: false })
    assert.equal(bodies[4].contents.length, 1)
    assert.equal(bodies[5].contents.length, 1, 'zero history keeps no memory')
  } finally {
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window, AI_HISTORY_LIMIT: saved.history,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(DM), prev)
  }
})

await test('Gemini rate limits, empty replies, bad keys and long answers are handled', async () => {
  const DM = '233500000082@s.whatsapp.net'
  const saved = {
    key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, cooldown: config.AI_COOLDOWN_SECONDS,
    limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS, fetch: globalThis.fetch,
  }
  const bodies = []
  let mode = '429'
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  const g = db.group(DM)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, voiceReply: g.voiceReply }
  g.autoReply = true; g.autoReplyBy = 'owner'; g.voiceReply = false
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body))
    if (mode === '429') return new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status: 429 })
    if (mode === 'empty') return new Response(JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }), { status: 200 })
    if (mode === '401') return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 401 })
    if (mode === 'long') return geminiJson('word '.repeat(1500).trim())
    return geminiJson('normal answer')
  }
  try {
    mode = '429'
    assert.match(await watchSend('hello', { from: DM, group: false }), /too many requests/i)
    mode = 'ok'
    assert.match(await watchSend('hello again', { from: DM, group: false }), /normal answer/)
    assert.equal(bodies[1].contents.length, 1, 'a failed turn is not stored in history')
    mode = 'empty'
    assert.match(await watchSend('empty please', { from: DM, group: false }), /did not return an answer/)
    mode = '401'
    assert.match(await watchSend('auth please', { from: DM, group: false }), /refused the API key/)
    mode = 'long'
    sent = []
    await handleMessage(sock, msg('long answer please', { from: DM, group: false }))
    await wait(80)
    const texts = sent.filter((s) => s.content.text).map((s) => s.content.text)
    assert.ok(texts.length > 1, 'long answers are split into several WhatsApp messages')
    assert.ok(texts.every((t) => t.length <= 3500))
    assert.ok(texts.join(' ').includes('word'))
  } finally {
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(DM), prev)
  }
})

await test('duplicate messages are processed once and own messages are ignored', async () => {
  const DM = '233500000083@s.whatsapp.net'
  const saved = {
    key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, cooldown: config.AI_COOLDOWN_SECONDS,
    limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS, fetch: globalThis.fetch,
  }
  let asked = 0
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  const g = db.group(DM)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, voiceReply: g.voiceReply }
  g.autoReply = true; g.autoReplyBy = 'owner'; g.voiceReply = false
  globalThis.fetch = async () => { asked++; return geminiJson('once only') }
  try {
    const dup = msg('hello once', { from: DM, group: false })
    sent = []
    await handleMessage(sock, dup)
    await wait(50)
    await handleMessage(sock, dup)
    await wait(50)
    assert.equal(asked, 1, 'same message id is only processed once')
    assert.equal(sent.filter((s) => s.content.text === 'once only').length, 1)
    sent = []
    await handleMessage(sock, msg('talking to myself', { from: DM, group: false, fromMe: true }))
    await wait(50)
    assert.equal(asked, 1, 'own messages never trigger a reply')
    assert.equal(sent.length, 0)
  } finally {
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(DM), prev)
  }
})

await test('per-chat rate limit and cooldown stop bursts', async () => {
  const D1 = '233500000084@s.whatsapp.net'
  const D2 = '233500000085@s.whatsapp.net'
  const saved = {
    key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, cooldown: config.AI_COOLDOWN_SECONDS,
    limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS, fetch: globalThis.fetch,
  }
  let asked = 0
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 2
  config.AI_RATE_WINDOW_SECONDS = 60
  const g1 = db.group(D1), g2 = db.group(D2)
  const p1 = { autoReply: g1.autoReply, autoReplyBy: g1.autoReplyBy, voiceReply: g1.voiceReply }
  const p2 = { autoReply: g2.autoReply, autoReplyBy: g2.autoReplyBy, voiceReply: g2.voiceReply }
  Object.assign(g1, { autoReply: true, autoReplyBy: 'owner', voiceReply: false })
  Object.assign(g2, { autoReply: true, autoReplyBy: 'owner', voiceReply: false })
  globalThis.fetch = async () => { asked++; return geminiJson('rate ok') }
  try {
    await watchSend('one', { from: D1, group: false }, 60)
    await watchSend('two', { from: D1, group: false }, 60)
    await watchSend('three', { from: D1, group: false }, 60)
    assert.equal(asked, 2, 'third request in the window is dropped')
    config.AI_RATE_LIMIT = 100
    config.AI_COOLDOWN_SECONDS = 5
    await watchSend('first', { from: D2, group: false }, 60)
    await watchSend('too soon', { from: D2, group: false }, 60)
    assert.equal(asked, 3, 'cooldown blocks an immediate follow-up in the same chat')
  } finally {
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(D1), p1); Object.assign(db.group(D2), p2)
  }
})

let audioSeq = 0
const makeAudioCtx = (chat, buf, opts = {}) => {
  const box = { downloaded: 0 }
  const ctx = {
    fromMe: false, isCmd: false, type: 'audioMessage', chat, isGroup: false, body: '', pushName: 'Tester',
    sender: chat, senderNumber: chat.split('@')[0], senderIds: [chat], mentions: [], quoted: null,
    msg: { key: { remoteJid: chat, id: 'AUDIO' + (++audioSeq), fromMe: false } },
    message: { audioMessage: { mimetype: opts.mimetype || 'audio/ogg; codecs=opus', ptt: true, seconds: 2, ...(opts.fileLength !== undefined ? { fileLength: opts.fileLength } : {}) } },
    db, shadow: { id: 'main', isMain: true, db, owners: [] },
    sock: { user: { id: '233500000001:7@s.whatsapp.net', lid: '9990001:7@lid' } },
    box,
    async download(which) {
      box.downloaded++
      if (opts.download) return opts.download(which)
      return buf
    },
    async reply(content) { sent.push({ jid: chat, content }); return { key: { id: 'RA' + sent.length } } },
    async react() {},
  }
  return ctx
}

await test('voice notes are transcribed and answered with an OGG/Opus voice note', async () => {
  const { watch } = await import('../plugins/ai.js')
  const { voiceEngines } = await import('../lib/voice.js')
  const saved = {
    engines: { ...voiceEngines }, key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY,
    cooldown: config.AI_COOLDOWN_SECONDS, limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS,
    voice: config.TITO_VOICE, fetch: globalThis.fetch,
  }
  const chat = '233500000090@s.whatsapp.net'
  const g = db.group(chat)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, voiceReply: g.voiceReply }
  const calls = []
  const seen = {}
  const buf = Buffer.from('fake-ogg-audio')
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  config.TITO_VOICE = 'en-NG-AbeoNeural'
  Object.assign(g, { autoReply: true, autoReplyBy: 'owner', voiceReply: true })
  globalThis.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body))
    return calls.length === 1 ? geminiJson('what is the capital of Ghana') : geminiJson('**Accra** is the capital 😊')
  }
  voiceEngines.synthesize = async (text, mp3) => { seen.text = text; seen.mp3 = mp3; fs.writeFileSync(mp3, 'mp3-bytes') }
  voiceEngines.toVoiceNote = async (mp3, ogg) => { seen.ogg = ogg; assert.ok(fs.existsSync(mp3)); fs.writeFileSync(ogg, Buffer.from('OGG-DATA')) }
  sent = []
  try {
    const ctx = makeAudioCtx(chat, buf)
    await watch(ctx)
    assert.ok(await waitFor(() => sent.some((s) => s.content?.audio)), 'voice reply arrives')
    const audioMsg = sent.find((s) => s.content?.audio)
    assert.equal(audioMsg.content.audio.toString(), 'OGG-DATA')
    assert.equal(audioMsg.content.mimetype, 'audio/ogg; codecs=opus')
    assert.equal(audioMsg.content.ptt, true)
    assert.equal(ctx.box.downloaded, 1)
    assert.equal(calls.length, 2)
    const inline = calls[0].contents[0].parts.find((p) => p.inline_data)
    assert.equal(inline.inline_data.mime_type, 'audio/ogg')
    assert.equal(inline.inline_data.data, buf.toString('base64'))
    assert.match(calls[1].contents.at(-1).parts[0].text, /what is the capital of Ghana/)
    assert.equal(seen.text, 'Accra is the capital')
    assert.ok(seen.mp3 && seen.ogg)
    assert.equal(fs.existsSync(path.dirname(seen.mp3)), false, 'temporary voice files are removed')
  } finally {
    Object.assign(voiceEngines, saved.engines)
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window, TITO_VOICE: saved.voice,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(chat), prev)
  }
})

await test('voice replies fall back to text when off or TTS fails, cleaning temp files', async () => {
  const { watch } = await import('../plugins/ai.js')
  const { voiceEngines } = await import('../lib/voice.js')
  const saved = {
    engines: { ...voiceEngines }, key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY,
    cooldown: config.AI_COOLDOWN_SECONDS, limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS,
    voice: config.TITO_VOICE, fetch: globalThis.fetch,
  }
  const chat = '233500000091@s.whatsapp.net'
  const g = db.group(chat)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, voiceReply: g.voiceReply }
  let fetches = 0
  let synth = 0
  let tempDir = null
  config.GEMINI_API_KEY = 'test-key'
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  config.TITO_VOICE = 'en-NG-AbeoNeural'
  Object.assign(g, { autoReply: true, autoReplyBy: 'owner', voiceReply: true })
  globalThis.fetch = async () => { fetches++; return geminiJson(fetches % 2 === 1 ? 'spoken transcript' : 'answer text') }
  voiceEngines.synthesize = async (text, mp3) => { synth++; tempDir = path.dirname(mp3); fs.writeFileSync(mp3, 'mp3'); throw new Error('TTS down') }
  voiceEngines.toVoiceNote = async () => { throw new Error('should not run') }
  const hasAnswer = () => sent.some((s) => s.content === 'answer text' || s.content?.text === 'answer text')
  sent = []
  try {
    // /voice off: text reply, no TTS attempt
    db.group(chat).voiceReply = false
    await watch(makeAudioCtx(chat, Buffer.from('a1')))
    assert.ok(await waitFor(hasAnswer))
    assert.equal(synth, 0)
    assert.equal(fetches, 2)
    await wait(20)
    // voice on + TTS failure: text fallback and temp folder removed
    db.group(chat).voiceReply = true
    sent = []
    await watch(makeAudioCtx(chat, Buffer.from('a2')))
    assert.ok(await waitFor(hasAnswer))
    assert.equal(synth, 1)
    assert.equal(fetches, 4)
    assert.ok(tempDir)
    assert.equal(fs.existsSync(tempDir), false, 'temporary voice files are removed on failure')
    assert.ok(!sent.some((s) => s.content?.audio))
    await wait(20)
    // TTS disabled globally: text fallback without trying the engine
    config.TITO_VOICE = 'off'
    sent = []
    await watch(makeAudioCtx(chat, Buffer.from('a3')))
    assert.ok(await waitFor(hasAnswer))
    assert.equal(synth, 1)
    assert.equal(fetches, 6)
  } finally {
    Object.assign(voiceEngines, saved.engines)
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window, TITO_VOICE: saved.voice,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(chat), prev)
  }
})

await test('audio validation and missing Gemini key explain the problem', async () => {
  const { watch } = await import('../plugins/ai.js')
  const saved = {
    key: config.GEMINI_API_KEY, delay: config.AUTOREPLY_DELAY, cooldown: config.AI_COOLDOWN_SECONDS,
    limit: config.AI_RATE_LIMIT, window: config.AI_RATE_WINDOW_SECONDS, fetch: globalThis.fetch,
  }
  const chat = '233500000092@s.whatsapp.net'
  const g = db.group(chat)
  const prev = { autoReply: g.autoReply, autoReplyBy: g.autoReplyBy, voiceReply: g.voiceReply }
  config.AUTOREPLY_DELAY = 0
  config.AI_COOLDOWN_SECONDS = 0
  config.AI_RATE_LIMIT = 100
  config.AI_RATE_WINDOW_SECONDS = 60
  Object.assign(g, { autoReply: true, autoReplyBy: 'owner', voiceReply: false })
  sent = []
  try {
    config.GEMINI_API_KEY = ''
    let ctx = makeAudioCtx(chat, Buffer.from('x'))
    await watch(ctx)
    assert.ok(await waitFor(() => sent.length > 0))
    assert.match(sent[0].content, /GEMINI_API_KEY/)
    assert.equal(ctx.box.downloaded, 0)
    await wait(20)

    config.GEMINI_API_KEY = 'test-key'
    sent = []
    ctx = makeAudioCtx(chat, Buffer.from('x'), { fileLength: 20 * 1024 * 1024 })
    await watch(ctx)
    assert.ok(await waitFor(() => sent.length > 0))
    assert.match(sent[0].content, /too big/)
    assert.equal(ctx.box.downloaded, 0)
    await wait(20)

    sent = []
    ctx = makeAudioCtx(chat, Buffer.from('x'), { mimetype: 'video/mp4' })
    await watch(ctx)
    assert.ok(await waitFor(() => sent.length > 0))
    assert.match(sent[0].content, /not an audio type/)
    assert.equal(ctx.box.downloaded, 0)
    await wait(20)

    sent = []
    ctx = makeAudioCtx(chat, Buffer.from('x'), { mimetype: 'audio/ogg' })
    globalThis.fetch = async () => geminiJson('(silence)')
    await watch(ctx)
    assert.ok(await waitFor(() => sent.length > 0))
    assert.match(sent[0].content, /could not hear any speech/)
    assert.equal(ctx.box.downloaded, 1)
  } finally {
    Object.assign(config, {
      GEMINI_API_KEY: saved.key, AUTOREPLY_DELAY: saved.delay, AI_COOLDOWN_SECONDS: saved.cooldown,
      AI_RATE_LIMIT: saved.limit, AI_RATE_WINDOW_SECONDS: saved.window,
    })
    globalThis.fetch = saved.fetch
    Object.assign(db.group(chat), prev)
  }
})

await test('.say is owner-only and speech cleanup strips markdown, links and emojis', async () => {
  const { voiceEngines, cleanForSpeech } = await import('../lib/voice.js')
  const saved = { engines: { ...voiceEngines }, voice: config.TITO_VOICE }
  const seen = {}
  config.TITO_VOICE = 'en-NG-AbeoNeural'
  voiceEngines.synthesize = async (text, mp3) => { seen.text = text; fs.writeFileSync(mp3, 'mp3') }
  voiceEngines.toVoiceNote = async (mp3, ogg) => { fs.writeFileSync(ogg, Buffer.from('OGG')) }
  try {
    assert.equal(cleanForSpeech('**Bold** 😊 see https://example.com'), 'Bold see a link')
    assert.ok(cleanForSpeech('word '.repeat(300), 50).length <= 53)
    assert.match(await send('.say hi', { from: MEMBER }), /Only the owner/)
    await send('.say Hello **there**', { from: OWNER })
    const audioMsg = sent.find((s) => s.content.audio)
    assert.ok(audioMsg)
    assert.equal(audioMsg.content.audio.toString(), 'OGG')
    assert.equal(audioMsg.content.mimetype, 'audio/ogg; codecs=opus')
    assert.equal(audioMsg.content.ptt, true)
    assert.equal(seen.text, 'Hello there')
  } finally {
    Object.assign(voiceEngines, saved.engines)
    config.TITO_VOICE = saved.voice
  }
})

await test('imagine makes pictures for free, with a backup service', async () => {
  const config = (await import('../config.js')).default
  const { timing } = await import('../lib/image.js')
  const sharp = (await import('sharp')).default
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
  const saved = { key: config.GEMINI_API_KEY, model: config.AI_IMAGE_MODEL, fetch: globalThis.fetch, timing: { ...timing } }
  Object.assign(timing, { poll: 1, hordeMax: 500 })
  config.GEMINI_API_KEY = ''
  config.AI_IMAGE_MODEL = ''
  let cfOk = true
  let cfCall
  let hordeOk = true
  const hosts = []
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status })
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url)
    hosts.push(u.hostname)
    if (u.hostname === 'generativelanguage.googleapis.com') return json({ error: { message: 'quota' } }, 429)
    if (u.hostname === 'api.cloudflare.com') {
      cfCall = { path: u.pathname, auth: opts.headers.authorization, body: JSON.parse(opts.body) }
      return cfOk ? json({ success: true, result: { image: png.toString('base64') } }) : json({ success: false, errors: [{ code: 4006, message: 'daily free allocation used' }] }, 429)
    }
    if (!hordeOk) return json({ message: 'down' }, 503)
    if (u.pathname.endsWith('/async')) return json({ id: 'x1' }, 202)
    if (u.pathname.includes('/check/')) return json({ done: true })
    return json({ generations: [{ img: png.toString('base64') }] })
  }
  const picture = async () => { await send('.imagine a cat'); return sent.find((s) => s.content.image)?.content.image }
  const isJpeg = (b) => b?.[0] === 0xff && b[1] === 0xd8
  try {
    assert.match(await send('.imagine'), /Describe the picture/)
    assert.ok(isJpeg(await picture()), 'works with no Gemini key')
    assert.ok(hosts.every((h) => h === 'aihorde.net'), 'no Cloudflare account: AI Horde only')
    config.CLOUDFLARE_ACCOUNT_ID = 'acc'
    config.CLOUDFLARE_API_TOKEN = 'tok'
    hosts.length = 0
    assert.ok(isJpeg(await picture()))
    assert.deepEqual(hosts, ['api.cloudflare.com'])
    assert.deepEqual(cfCall, { path: '/client/v4/accounts/acc/ai/run/@cf/black-forest-labs/flux-1-schnell', auth: 'Bearer tok', body: { prompt: 'a cat', steps: 4 } })
    cfOk = false
    assert.ok(isJpeg(await picture()), 'backup service used')
    assert.ok(hosts.includes('aihorde.net'))
    hordeOk = false
    assert.equal(await picture(), undefined)
    assert.ok(sent.some((s) => /could not make that picture/.test(s.content.text || '')))
    // a Gemini model that the key cannot use falls through to the free service
    cfOk = true
    config.GEMINI_API_KEY = 'k'
    config.AI_IMAGE_MODEL = 'gemini-3-pro-image'
    assert.ok(isJpeg(await picture()))
  } finally {
    config.GEMINI_API_KEY = saved.key
    config.AI_IMAGE_MODEL = saved.model
    config.CLOUDFLARE_ACCOUNT_ID = config.CLOUDFLARE_API_TOKEN = ''
    Object.assign(timing, saved.timing)
    globalThis.fetch = saved.fetch
  }
})

// ---------- key storage ----------
const { KeyStore } = await import('../lib/sessions.js')
const { useMultiFileAuthState } = await import('baileys')
const KEYS = path.join(TMP, 'keys')

await test('old key files move into one file and keep their values', async () => {
  const old = (await useMultiFileAuthState(KEYS)).state.keys
  const group = '1203-16@g.us::99_1.0'
  await old.set({ session: { '111.0': Buffer.from('v1'), '222.0': Buffer.from('two') }, 'sender-key': { [group]: Buffer.from('gk') } })
  await old.set({ session: { '111.0': Buffer.from('v2') } }) // leaves a .bak behind
  fs.writeFileSync(path.join(KEYS, 'creds.json'), '{"registered":true}')
  const store = new KeyStore(KEYS)
  assert.ok(await store.open() > 0)
  assert.deepEqual(fs.readdirSync(KEYS).sort(), ['creds.json', 'keys.log'])
  const got = await store.get('session', ['111.0', '222.0', 'missing'])
  assert.equal(got['111.0'].toString(), 'v2')
  assert.equal(got['222.0'].toString(), 'two')
  assert.equal(Object.keys(got).length, 2)
  assert.equal((await store.get('sender-key', [group]))[group].toString(), 'gk')
  store.close()
})

await test('keys survive restarts, deletes, a torn write and compaction', async () => {
  let store = new KeyStore(KEYS)
  await store.open()
  await store.set({ session: { '222.0': null } })
  for (let i = 0; i < 400; i++) await store.set({ session: { '111.0': Buffer.alloc(20_000, i % 250) } })
  assert.ok(store.size < 3 * 1024 * 1024, `keys.log did not shrink: ${store.size}`)
  store.close()
  await assert.rejects(store.set({ session: { x: Buffer.from('late') } }), { code: 'ENOENT' })
  fs.appendFileSync(path.join(KEYS, 'keys.log'), '"session-333.0.json"\t{"type":"Buf') // crash mid-write
  store = new KeyStore(KEYS)
  await store.open()
  await store.set({ session: { '444.0': Buffer.from('after') } })
  store.close()
  store = new KeyStore(KEYS)
  await store.open()
  const got = await store.get('session', ['111.0', '222.0', '333.0', '444.0'])
  assert.deepEqual(Object.keys(got).sort(), ['111.0', '444.0'])
  assert.deepEqual(got['111.0'], Buffer.alloc(20_000, 399 % 250))
  assert.equal(got['444.0'].toString(), 'after')
  store.close()
})

// ---------- Android companion pairing (view-once) ----------
await test('DEVICE=android pairs and logs in with the Android browser tuple', async () => {
  const { browserFor } = await import('../lib/sessions.js')
  const { Browsers } = await import('baileys')
  const config = (await import('../config.js')).default
  assert.deepEqual(browserFor('android'), ['Chrome', 'Android', '15'])
  assert.deepEqual(browserFor('ANDROID'), ['Chrome', 'Android', '15'])
  assert.deepEqual(browserFor('web'), Browsers.ubuntu('Chrome'))
  assert.deepEqual(browserFor(), config.DEVICE === 'android' ? ['Chrome', 'Android', '15'] : Browsers.ubuntu('Chrome'))
})

await test('Baileys patch pairs Android as Chrome (1) and logs in as an Android device', async () => {
  const { applyPatch } = await import('../tools/patch-baileys.mjs')
  const { browserFor } = await import('../lib/sessions.js')
  const { Browsers, proto } = await import('baileys')
  applyPatch()
  assert.deepEqual(applyPatch().patched, []) // idempotent: second run changes nothing
  const fresh = (rel) => import(pathToFileURL(path.resolve('node_modules/baileys', rel)).href + '?patched=' + Date.now() + Math.random())
  const reg = await fresh('lib/Utils/companion-reg-client-utils.js')
  assert.equal(reg.getCompanionPlatformId(browserFor('android')), '1') // CHROME, not 9 (OTHER_WEB_CLIENT)
  assert.equal(reg.getCompanionPlatformId(Browsers.ubuntu('Chrome')), '1')
  assert.equal(reg.getCompanionPlatformId(['13', 'Android', '']), '9') // stock tuple unchanged
  if (reg.getPairingCodePlatform) assert.equal(reg.getPairingCodePlatform(browserFor('android')).display, 'Chrome (Android)')
  const vc = await fresh('lib/Utils/validate-connection.js')
  const opts = { version: [2, 3000, 1057620564], countryCode: 'US' }
  const jid = '233500000009:0@s.whatsapp.net'
  const android = vc.generateLoginNode(jid, { ...opts, browser: browserFor('android') })
  assert.equal(android.userAgent.device, 'Android')
  assert.equal(android.userAgent.platform, proto.ClientPayload.UserAgent.Platform.ANDROID)
  const web = vc.generateLoginNode(jid, { ...opts, browser: browserFor('web') })
  assert.equal(web.userAgent.device, 'Desktop')
  assert.equal(web.userAgent.platform, proto.ClientPayload.UserAgent.Platform.WEB)
  const pkg = JSON.parse(fs.readFileSync('node_modules/baileys/package.json', 'utf8'))
  if (pkg.version.startsWith('7.2.')) {
    assert.ok(fs.readFileSync('node_modules/baileys/lib/Socket/socket.js', 'utf8').includes('shadow-patch: Android tuples are browser-first'))
  }
})

// stickers need FFmpeg, so only run these checks when it is installed
const hasFfmpeg = (() => { try { execSync('ffmpeg -version', { stdio: 'ignore' }); return true } catch { return false } })()
if (hasFfmpeg) {
  const video = path.join(os.tmpdir(), 'shadow-test.mp4')
  execSync(`ffmpeg -loglevel error -y -f lavfi -i testsrc=size=640x360:rate=25 -t 3 -pix_fmt yuv420p "${video}"`)
  const png = await (await import('sharp')).default({ create: { width: 800, height: 400, channels: 4, background: '#663399' } }).png().toBuffer()
  await test('image → sticker with pack name', async () => {
    const w = await imageToSticker(png, { pack: 'Shadow', author: 'Tito' })
    assert.equal(w.slice(0, 4).toString(), 'RIFF'); assert.ok(w.includes(Buffer.from('"sticker-pack-name":"Shadow"')))
  })
  await test('video → animated sticker under 1MB', async () => {
    const w = await videoToSticker(fs.readFileSync(video), { pack: 'Shadow', author: 'Tito' })
    assert.ok(w.length < 1024 * 1024); assert.ok(w.includes(Buffer.from('ANIM')))
  })
  await test('sticker → image', async () => {
    const img = await stickerToImage(await imageToSticker(png, { pack: 'a', author: 'b' }))
    assert.equal(img.slice(1, 4).toString(), 'PNG')
  })
} else {
  console.log('… skipping 3 sticker checks (FFmpeg is not installed)')
}

console.log(`\nAll ${passed} tests passed. ${commandList.length} commands.`)
await new Promise((r) => setTimeout(r, 700)) // let the db save
process.exit(0)
