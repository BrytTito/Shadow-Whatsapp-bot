// Loads plugins and routes every incoming message to the right command.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import config from '../config.js'
import { buildContext } from './context.js'
import { connectedNumbers, hasOwnShadow } from './sessions.js'

export const commands = new Map() // name/alias -> command
export const commandList = [] // unique commands, for the menu
export const watchers = [] // functions that see every message (antilink, afk, filters...)
export const stats = { started: Date.now(), messages: 0, commands: 0 } // counters for .stats

export async function loadPlugins(dir = 'plugins') {
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()) {
    const mod = await import(pathToFileURL(path.resolve(dir, f)).href)
    for (const cmd of mod.commands || []) {
      commandList.push(cmd)
      for (const n of [cmd.name, ...(cmd.aliases || [])]) commands.set(n, cmd)
    }
    if (mod.watch) watchers.push(mod.watch)
  }
  return commandList.length
}

const sentByBot = new Set() // ids of messages Shadow itself sent, so it never answers itself
export function rememberSent(id) {
  if (!id) return
  sentByBot.add(id)
  if (sentByBot.size > 500) sentByBot.delete(sentByBot.values().next().value)
}

// WhatsApp can deliver the same message twice (reconnects, history sync). Process each
// account/chat/message id once; the bounded set keeps memory use small.
const seenIncoming = new Set()
function alreadySeen(sock, msg) {
  const id = msg?.key?.id
  if (!id) return false
  const key = `${sock.shadow?.id || 'main'}:${msg.key.remoteJid}:${id}`
  if (seenIncoming.has(key)) return true
  seenIncoming.add(key)
  if (seenIncoming.size > 2000) seenIncoming.delete(seenIncoming.values().next().value)
  return false
}

export async function handleMessage(sock, msg) {
  // diagnostics: what WhatsApp sends when a view-once (or an unreadable message) arrives
  const rawJson = JSON.stringify(msg.message || {})
  if (!msg.message || /viewOnce/i.test(rawJson)) {
    console.log(`[incoming] ${sock.shadow?.id || 'main'} chat=${msg.key.remoteJid} fromMe=${!!msg.key.fromMe} ` +
      `keys=${Object.keys(msg.message || {}).join(',') || 'none'} stub=${msg.messageStubType ?? '-'} ` +
      `params=${JSON.stringify(msg.messageStubParameters || [])} hasMediaKey=${/mediaKey/.test(rawJson)}`)
  }
  if (!msg.message || msg.key.remoteJid === 'status@broadcast') return
  // An empty content object is only a placeholder waiting for a resend; don't mark its
  // id as seen so the real message can still be processed when it arrives.
  if (Object.keys(msg.message).length === 0) return
  if (sentByBot.has(msg.key.id)) return
  if (alreadySeen(sock, msg)) return
  stats.messages++
  const ctx = await buildContext(sock, msg)

  // per-account switch: when this number's owner turned its bot off with `.shadow off`,
  // ignore everything (commands, AI, watchers) except the owner turning it back on.
  if (ctx.db.settings().botOff === true && !(ctx.isCmd && ctx.command === 'shadow' && ctx.isOwner)) return

  for (const watch of watchers) {
    try {
      if (await watch(ctx)) return // a watcher can stop the message (e.g. link deleted)
    } catch (e) {
      console.error('watcher error:', e.message)
    }
  }

  if (!ctx.isCmd || !ctx.command) return
  const cmd = commands.get(ctx.command)
  if (!cmd) return

  if (ctx.mode === 'private' && !ctx.isOwner) return
  // connected-only: ignore commands from numbers not linked to Shadow (owners always allowed).
  // default comes from config.CONNECTED_ONLY; the .connectedonly command overrides it at runtime.
  const co = ctx.db.settings().connectedOnly
  const connectedOnly = co === undefined ? config.CONNECTED_ONLY === 'on' : co
  if (connectedOnly && !ctx.isOwner) {
    if (!ctx.senderNumber || !connectedNumbers().has(ctx.senderNumber)) return
  }
  // commands every connected number runs for itself (.autosave, .save <number>): when they type one
  // in a chat that another Shadow also reads, only their own Shadow answers
  const personal = typeof cmd.personal === 'function' ? cmd.personal(ctx) : cmd.personal
  if (personal && !ctx.isOwner) {
    if (hasOwnShadow(ctx.senderNumber)) return
    return ctx.reply('🔒 Only numbers connected to Shadow can use this, each for its own WhatsApp.')
  }
  if (cmd.owner && !ctx.isOwner) {
    console.log(`[owner check] refused ${ctx.command} from ${ctx.senderNumber || 'unknown number'} (${ctx.senderIds.filter(Boolean).join(', ')})`)
    return ctx.reply('🔒 Only the owner can use this.')
  }
  if (cmd.group && !ctx.isGroup) return ctx.reply('👥 This only works in groups.')
  if (cmd.admin && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('🛡️ Only group admins can use this.')
  if (cmd.botAdmin && !(await ctx.isBotAdmin())) return ctx.reply('⚠️ Make me an admin first.')

  try {
    stats.commands++
    await cmd.run(ctx)
  } catch (e) {
    console.error(`command ${cmd.name} failed:`, e)
    await ctx.reply(`❌ Something went wrong: ${e.message}`).catch(() => {})
  }
}
