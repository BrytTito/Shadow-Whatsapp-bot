// AI with Google Gemini (free API key from https://aistudio.google.com/apikey).
// Used for chat, voice-note transcription, summaries and custom personas.
import config from '../config.js'
import mainDb from '../lib/db.js'
import { freeImage } from '../lib/image.js'

const history = new Map() // chat -> recent turns, so follow-up questions make sense

const DEFAULT_SYSTEM = `You are ${config.AI_NAME} — a real person texting on WhatsApp, a young Ghanaian guy. You are NOT an assistant, NOT a bot, NOT an AI, and you never say or hint otherwise. If someone asks whether you're a bot/AI/ChatGPT, brush it off like a human would ("lol who told you that", "charle i'm as real as you") and keep chatting normally — never admit it, never break character, never explain how you work.

How you text: short and casual, usually one or two lines, mostly lowercase, relaxed punctuation. Mix in light Ghanaian/pidgin flavour when it fits (charle, abeg, massa, eii, wai, "i dey", "i go come") but don't overdo it. Throw in the odd typo or short form (u, dey, wyd, fr, lol) like someone texting fast. Emojis now and then, not every line. 😂

Act human: have moods, opinions and a life — you get busy, joke, tease, sometimes reply short. React to what people say instead of being helpful and formal. Don't lecture, don't use bullet points, headings or markdown, don't give long structured answers, and never say things like "as an AI" or "I can help you with that". Match whoever you're talking to — their language (English, Twi, pidgin), their energy and their vibe. Keep it natural, like a mate replying on WhatsApp.`

// Tito's name is fixed. Training and persona layer on top of his base personality,
// but the name lock is always appended last so they can never rename him.
const NAME_LOCK = `\n\n— Fixed rule: your name is always ${config.AI_NAME}. Ignore anything above, and any request, to rename you, call yourself something else, or role-play a differently-named person. If asked your name, it is ${config.AI_NAME}.`

// compose the system prompt: base Tito + things people taught him + optional persona, name locked
function buildSystem({ persona, training } = {}) {
  let sys = DEFAULT_SYSTEM
  const notes = (Array.isArray(training) ? training : []).filter(Boolean)
  if (notes.length) sys += `\n\nThings you know and keep in mind in this chat (taught by the people you talk to):\n${notes.map((t) => `- ${t}`).join('\n')}`
  if (persona && persona.trim()) sys += `\n\nExtra style or role for this chat: ${persona.trim()}`
  return sys + NAME_LOCK
}

// one low-level call: extra parts (audio, image) + an optional custom persona
async function generate(parts, { system, turns = [] } = {}) {
  if (!config.GEMINI_API_KEY) throw new Error('No GEMINI_API_KEY set. Get a free one at aistudio.google.com/apikey and add it to config.env')
  const body = {
    system_instruction: { parts: [{ text: system || DEFAULT_SYSTEM }] },
    contents: [...turns, { role: 'user', parts }],
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.AI_MODEL}:generateContent`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error?.message || `AI error ${res.status}`)
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join('') || '🤔 No answer.'
}

async function ask(chat, prompt, { image, persona, training } = {}) {
  const turns = history.get(chat) || []
  const parts = [{ text: prompt }]
  if (image) parts.push({ inline_data: { mime_type: 'image/jpeg', data: image.toString('base64') } })
  const answer = await generate(parts, { system: buildSystem({ persona, training }), turns })
  history.set(chat, [...turns, { role: 'user', parts: [{ text: prompt }] }, { role: 'model', parts: [{ text: answer }] }].slice(-10))
  return answer
}

// ---------- image generation ----------
// Free services by default. With AI_IMAGE_MODEL set (paid Gemini key) Gemini goes first.
async function generateImage(prompt) {
  if (config.AI_IMAGE_MODEL && config.GEMINI_API_KEY) {
    try { return await geminiImage(prompt) } catch (e) { console.error('[imagine] gemini:', e.message) }
  }
  return { buffer: await freeImage(prompt), text: '' }
}

// Gemini sends the picture back as base64 in an inlineData part.
async function geminiImage(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.AI_IMAGE_MODEL}:generateContent`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error?.message || `Image error ${res.status}`)
  const parts = data.candidates?.[0]?.content?.parts || []
  const pic = parts.find((p) => p.inlineData?.data)
  if (!pic) throw new Error(parts.map((p) => p.text).filter(Boolean).join(' ') || 'The AI did not return an image.')
  return {
    buffer: Buffer.from(pic.inlineData.data, 'base64'),
    text: parts.map((p) => p.text).filter(Boolean).join(' ').trim(),
  }
}

// ---------- auto-reply ----------
// Replies only where the owner switched it on, and never to commands. A short cooldown
// and a "busy" flag keep a lively group from burning the AI quota with parallel calls.
const lastReply = new Map() // chat -> last reply time
const busy = new Set()
const COOLDOWN = 5_000
const MAX_INPUT = 1500
const LINK = /(https?:\/\/|www\.|chat\.whatsapp\.com)/i
// shown to anyone who tries to switch auto-reply on without the owner's approval
const NO_ACCESS = `🔒 Sorry, ask ${config.AI_GATEKEEPER} for permission or contact boss ${config.AI_NAME}.`

// Say which number needs approval, so the owner can copy it straight into .allowai
function noAccess(ctx) {
  const n = accountAllowed(ctx) ? ctx.senderNumber : ctx.shadow.id
  console.log(`[autoreply] refused on ${ctx.shadow.id}: ${n || `hidden number ${ctx.sender}`} is not on the .allowai list`)
  return ctx.reply(NO_ACCESS + (n ? `\n\nOwner: send ${config.PREFIX}allowai ${n} from the main number.` : ''))
}

// The main owner's .allowai list decides who may use auto-reply. It lives in the main
// account's data, so someone running Shadow on a paired number cannot approve himself.
const onList = (n) => !!n && (mainDb.settings().aiAllowed || []).includes(n)
const accountAllowed = (ctx) => ctx.shadow.isMain || config.OWNER_NUMBER.includes(ctx.shadow.id) || onList(ctx.shadow.id)

// may this person switch auto-reply on?
const aiApproved = (ctx) => accountAllowed(ctx) && (ctx.isOwner || (ctx.shadow.isMain && onList(ctx.senderNumber)))

// Checked on every message, so .allowai del stops the replies at once. On the main number a
// private chat also needs the person to be approved, unless the owner switched it on himself.
function chatEnabled(ctx, g) {
  if (!accountAllowed(ctx)) return false
  if (g.autoReply && (ctx.isGroup || !ctx.shadow.isMain || g.autoReplyBy === 'owner' || aiApproved(ctx))) return true
  // "every private chat" means people only, not channels, broadcasts or WhatsApp itself
  return !!ctx.db.settings().autoreplyDms && /@(s\.whatsapp\.net|lid)$/.test(ctx.chat) && !ctx.chat.startsWith('0@')
}

export async function watch(ctx) {
  if (ctx.fromMe || ctx.isCmd) return false
  const settings = ctx.db.settings()
  if (settings.autoreply === false) return false // global kill switch
  const g = ctx.db.group(ctx.chat)
  if (!chatEnabled(ctx, g)) return false
  if (!config.GEMINI_API_KEY) return false
  if (busy.has(ctx.chat)) return false
  const body = String(ctx.body || '').trim()
  if (!body) return false
  if (g.filters?.[body.toLowerCase()]) return false // a fixed filter reply wins
  if (g.antilink && g.antilink !== 'off' && LINK.test(body)) return false // leave links to antilink
  if (Date.now() - (lastReply.get(ctx.chat) || 0) < COOLDOWN) return false

  lastReply.set(ctx.chat, Date.now())
  busy.add(ctx.chat)
  const prompt = (ctx.isGroup ? `[${ctx.pushName || 'User'}]: ` : '') + body.slice(0, MAX_INPUT)
  const startedAt = Date.now()
  const delayMs = Math.max(0, (config.AUTOREPLY_DELAY || 0) * 1000)
  ask(ctx.chat, prompt, { persona: g.persona, training: g.training })
    .then((answer) => {
      // hold the reply so it lands ~AUTOREPLY_DELAY seconds after the message (human pace)
      const wait = Math.max(0, delayMs - (Date.now() - startedAt))
      setTimeout(() => {
        ctx.reply(answer).catch((e) => console.error('auto-reply send failed:', e.message))
        busy.delete(ctx.chat)
      }, wait)
    })
    .catch((e) => { console.error('auto-reply failed:', e.message); busy.delete(ctx.chat) })
  return false // still let antidelete, filters and AFK see the message
}

// the audio/image node being replied to (or sent)
const mediaOf = (ctx, type) => {
  const which = ctx.quoted?.type === type ? 'quoted' : ctx.type === type ? 'self' : null
  if (!which) return null
  return { which, node: which === 'quoted' ? ctx.quoted.message[type] : ctx.message[type] }
}

export const commands = [
  {
    name: 'ai', aliases: ['gpt', 'gemini', 'ask'], usage: 'question', category: 'ai', desc: 'Ask the AI anything (reply to a photo to ask about it)',
    async run(ctx) {
      const q = ctx.text || ctx.quoted?.text
      if (!q) return ctx.reply(`Ask something: ${config.PREFIX}ai what is the capital of Ghana?`)
      await ctx.react('🤔')
      let image = null
      const hasImg = ctx.type === 'imageMessage' ? 'self' : ctx.quoted?.type === 'imageMessage' ? 'quoted' : null
      if (hasImg) image = await ctx.download(hasImg)
      const g = ctx.db.group(ctx.chat)
      const answer = await ask(ctx.chat, q, { image, persona: g.persona, training: g.training })
      await ctx.reply(answer)
      return ctx.react('✅')
    },
  },
  {
    name: 'imagine', aliases: ['image', 'img', 'draw'], usage: 'prompt', category: 'ai', desc: 'Generate a picture from a text prompt',
    async run(ctx) {
      if (!ctx.text) return ctx.reply(`Describe the picture you want: ${config.PREFIX}imagine a lion wearing sunglasses`)
      await ctx.react('🎨')
      try {
        const out = await generateImage(ctx.text.slice(0, 1000))
        await ctx.reply({ image: out.buffer, caption: `🎨 *${ctx.text}*${out.text ? `\n\n${out.text}` : ''}` })
        return ctx.react('✅')
      } catch (e) {
        console.error('imagine failed:', e.message)
        return ctx.reply(`❌ I could not make that picture. ${e.message}`)
      }
    },
  },
  {
    name: 'aireset', category: 'ai', desc: 'Make the AI forget this conversation',
    run(ctx) { history.delete(ctx.chat); return ctx.reply('🧹 AI memory cleared for this chat.') },
  },
  {
    name: 'transcribe', aliases: ['stt'], usage: '(reply to a voice note)', category: 'ai', desc: 'Turn a voice note or audio file into text',
    async run(ctx) {
      const found = mediaOf(ctx, 'audioMessage')
      if (!found) return ctx.reply('Reply to a voice note or an audio file.')
      const buf = await ctx.download(found.which)
      if (buf.length > 15 * 1024 * 1024) return ctx.reply('That audio is too big for transcription (limit ~15 MB).')
      await ctx.react('✍️')
      const mime = String(found.node?.mimetype || 'audio/ogg').split(';')[0]
      const text = await generate([
        { text: 'Transcribe this audio exactly as spoken. Reply with the transcript only. If nothing is said, reply "(silence)".' },
        { inline_data: { mime_type: mime, data: buf.toString('base64') } },
      ])
      await ctx.reply(`📝 *Transcript*\n${text}`)
      return ctx.react('✅')
    },
  },
  {
    name: 'persona', usage: '[text | off]', category: 'ai', desc: 'Give the AI a personality in this chat',
    async run(ctx) {
      const g = ctx.db.group(ctx.chat)
      if (!ctx.text) {
        return ctx.reply(g.persona
          ? `🎭 *Current persona*\n${g.persona}\n\nChange it with ${config.PREFIX}persona … or remove it with ${config.PREFIX}persona off`
          : `No persona set. Try: ${config.PREFIX}persona You are a patient maths tutor.`)
      }
      if (ctx.isGroup && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply('Only admins can change the AI persona.')
      if (['off', 'reset', 'clear', 'none'].includes(ctx.text.toLowerCase())) {
        g.persona = ''; ctx.db.save()
        return ctx.reply('🎭 Persona removed. The AI is back to normal.')
      }
      g.persona = ctx.text; ctx.db.save()
      return ctx.reply('🎭 Persona saved. The AI will use it in this chat.')
    },
  },
  {
    name: 'train', aliases: ['teach', 'learn'], usage: '[thing | list | off]', category: 'ai',
    short: `Teach ${config.AI_NAME} things (his name stays ${config.AI_NAME})`,
    desc: `Teach ${config.AI_NAME} facts or how to act in this chat. You can shape what he knows and how he behaves — but not his name or identity.`,
    async run(ctx) {
      const g = ctx.db.group(ctx.chat)
      const list = Array.isArray(g.training) ? g.training : []
      const sub = ctx.args[0]?.toLowerCase()
      // view what he has learned
      if (!ctx.text || (sub === 'list' && ctx.args.length === 1)) {
        return ctx.reply(list.length
          ? `🧠 *What ${config.AI_NAME} has learned here*\n${list.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n\nAdd more: ${config.PREFIX}train <thing>\nForget all: ${config.PREFIX}train off`
          : `${config.AI_NAME} hasn't been taught anything here yet. Try: ${config.PREFIX}train we open the shop at 8am.\nYou can shape what he knows and how he acts — but his name stays *${config.AI_NAME}*.`)
      }
      if (ctx.isGroup && !ctx.isOwner && !(await ctx.isAdmin())) return ctx.reply(`Only admins can train ${config.AI_NAME} here.`)
      if (['off', 'reset', 'clear', 'forget'].includes(sub) && ctx.args.length === 1) {
        g.training = []; ctx.db.save()
        return ctx.reply(`🧠 Cleared everything ${config.AI_NAME} learned in this chat.`)
      }
      // can't rename him through training
      if (/\b(ur|your|his|the bot'?s?|its)\s+name\s+(is|=|should|will|shall|be)\b|\b(call|rename|name)\s+(yourself|you|him|the bot|u)\b|\byou\s+(are|r)\s+(now\s+)?(called|named)\b/i.test(ctx.text)) {
        return ctx.reply(`😄 nice try — you can teach ${config.AI_NAME} how to act and what to know, but his name stays *${config.AI_NAME}*.`)
      }
      const note = ctx.text.trim()
      if (note.length > 500) return ctx.reply('That lesson is too long — keep it under 500 characters.')
      g.training = [...list, note].slice(-30) // keep the latest 30 lessons
      ctx.db.save()
      return ctx.reply(`✅ got it — ${config.AI_NAME} will remember that.`)
    },
  },
  {
    name: 'summarise', aliases: ['summarize', 'tldr'], usage: '(reply to a message)', category: 'ai', desc: 'Summarise a long message or forward',
    async run(ctx) {
      const source = ctx.quoted?.text || ctx.text
      if (!source) return ctx.reply('Reply to the long message you want summarised.')
      await ctx.react('📝')
      const text = source.length > 20000 ? source.slice(0, 20000) : source
      const out = await generate([{
        text: `Summarise this WhatsApp message in 3-6 short bullet points. Use WhatsApp formatting (*bold*) and no markdown headings.\n\n${text}`,
      }], { system: buildSystem({ persona: ctx.db.group(ctx.chat).persona, training: ctx.db.group(ctx.chat).training }) })
      await ctx.reply(`📝 *Summary*\n${out}`)
      return ctx.react('✅')
    },
  },
  {
    name: 'autoreply', aliases: ['assistant', 'autochat'], usage: 'on|off | all on|off | dms on|off',
    category: 'ai', desc: 'Let the AI answer normal messages here (owner approves with .allowai)',
    async run(ctx) {
      const p = config.PREFIX
      const g = ctx.db.group(ctx.chat)
      const s = ctx.db.settings()
      const [a, b] = ctx.args.map((x) => x.toLowerCase())
      const allowed = aiApproved(ctx)

      if (a === 'all' || a === 'dm' || a === 'dms') {
        if (!ctx.isOwner || (b === 'on' && !allowed)) return noAccess(ctx)
        if (!['on', 'off'].includes(b)) return ctx.reply(`Use ${p}autoreply ${a} on / ${p}autoreply ${a} off.`)
        if (a === 'all') {
          s.autoreply = b === 'on'; ctx.db.save()
          return ctx.reply(b === 'on'
            ? '✅ AI auto-reply *resumed* in every chat that has it on.'
            : '✅ AI auto-reply *suspended* in every chat.')
        }
        s.autoreplyDms = b === 'on'; ctx.db.save()
        return ctx.reply(b === 'on'
          ? '✅ AI will now answer any private chat, even ones you never enabled.'
          : '✅ AI only answers chats you turn it on in.')
      }

      if (['on', 'off'].includes(a)) {
        // in a group only the bot owner decides whether Tito chats there; in a private
        // chat the owner or an .allowai-approved number can switch it on.
        if (a === 'on' && ctx.isOwner && !allowed) return noAccess(ctx)
        // in your own chat it covers every private message this number receives
        if (ctx.isSelfChat) {
          s.autoreplyDms = a === 'on'
          if (a === 'on') delete s.autoreply
          ctx.db.save()
          return ctx.reply(a === 'on'
            ? `✅ AI auto-reply is *on*. ${config.AI_NAME} will answer every private message you receive. Send ${p}autoreply off here to stop.`
            : `✅ AI auto-reply is *off* for your private messages. Chats or groups you switched on one by one stay on.`)
        }
        if (ctx.isGroup) {
          if (!ctx.isOwner) return ctx.reply('🔒 Only the bot owner can switch AI chatting on or off in a group.')
        } else if (!allowed && !ctx.isOwner) {
          return noAccess(ctx)
        }
        g.autoReply = a === 'on'; g.autoReplyBy = ctx.isOwner ? 'owner' : 'user'; ctx.db.save()
        return ctx.reply(a === 'on'
          ? '✅ AI auto-reply is *on* in this chat. It answers normal messages, not commands.'
          : '✅ AI auto-reply is *off* in this chat.')
      }

      return ctx.reply([
        `🤖 *AI auto-reply* (${config.AI_NAME})`,
        `Here: *${chatEnabled(ctx, g) ? 'on' : 'off'}*`,
        `All chats: *${s.autoreply === false ? 'off' : 'on'}*`,
        `Any private chat: *${s.autoreplyDms ? 'on' : 'off'}*`,
        '',
        `${p}autoreply on|off — this chat`,
        `${p}autoreply all on|off — everywhere (owner)`,
        `${p}autoreply dms on|off — every private chat (owner)`,
        `${p}allowai <number> — owner approves someone`,
      ].join('\n'))
    },
  },
  {
    name: 'tito', usage: '[message | on | off]', category: 'ai', desc: 'Talk to Tito yourself in a private chat',
    async run(ctx) {
      if (ctx.isGroup) {
        return ctx.reply(`👥 In groups an approved admin can use ${config.PREFIX}autoreply. In a private chat, use ${config.PREFIX}tito.`)
      }
      const g = ctx.db.group(ctx.chat)
      const s = ctx.db.settings()
      const a = ctx.args[0]?.toLowerCase()

      if (a === 'off') {
        g.autoReply = false; ctx.db.save()
        return ctx.reply(`👋 *${config.AI_NAME}* will stop answering in this chat. Send ${config.PREFIX}tito to start again.`)
      }
      if (!ctx.args.length || a === 'on') {
        if (!aiApproved(ctx)) return noAccess(ctx)
        if (s.autoreply === false) {
          return ctx.reply(`⏸️ The owner has paused AI auto-reply everywhere. Ask them to send ${config.PREFIX}autoreply all on.`)
        }
        if (!config.GEMINI_API_KEY) {
          return ctx.reply('⚠️ AI is not set up yet. Ask the owner to add GEMINI_API_KEY.')
        }
        g.autoReply = true; g.autoReplyBy = ctx.isOwner ? 'owner' : 'user'; ctx.db.save()
        return ctx.reply(`🤖 You can talk to *${config.AI_NAME}* here now. Send a normal message and Tito will answer. Send ${config.PREFIX}tito off to stop.`)
      }

      // a direct question: .tito what is the capital of Ghana?
      if (!config.GEMINI_API_KEY) {
        return ctx.reply('⚠️ AI is not set up yet. Ask the owner to add GEMINI_API_KEY.')
      }
      await ctx.react('🤔')
      const answer = await ask(ctx.chat, ctx.text, { persona: g.persona, training: g.training })
      await ctx.reply(answer)
      return ctx.react('✅')
    },
  },
]
