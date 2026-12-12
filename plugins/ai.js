// AI with Google Gemini (free API key from https://aistudio.google.com/apikey).
// Used for chat, voice-note transcription, summaries and custom personas.
import config from '../config.js'

const history = new Map() // chat -> recent turns, so follow-up questions make sense

const DEFAULT_SYSTEM = `You are ${config.BOT_NAME}, a friendly WhatsApp assistant. Keep answers short and clear, use WhatsApp formatting (*bold*, _italic_) and no markdown headings.`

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

async function ask(chat, prompt, { image, persona } = {}) {
  const turns = history.get(chat) || []
  const parts = [{ text: prompt }]
  if (image) parts.push({ inline_data: { mime_type: 'image/jpeg', data: image.toString('base64') } })
  const answer = await generate(parts, { system: persona, turns })
  history.set(chat, [...turns, { role: 'user', parts: [{ text: prompt }] }, { role: 'model', parts: [{ text: answer }] }].slice(-10))
  return answer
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
      const answer = await ask(ctx.chat, q, { image, persona: ctx.db.group(ctx.chat).persona })
      await ctx.reply(answer)
      return ctx.react('✅')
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
    name: 'summarise', aliases: ['summarize', 'tldr'], usage: '(reply to a message)', category: 'ai', desc: 'Summarise a long message or forward',
    async run(ctx) {
      const source = ctx.quoted?.text || ctx.text
      if (!source) return ctx.reply('Reply to the long message you want summarised.')
      await ctx.react('📝')
      const text = source.length > 20000 ? source.slice(0, 20000) : source
      const out = await generate([{
        text: `Summarise this WhatsApp message in 3-6 short bullet points. Use WhatsApp formatting (*bold*) and no markdown headings.\n\n${text}`,
      }], { system: ctx.db.group(ctx.chat).persona || undefined })
      await ctx.reply(`📝 *Summary*\n${out}`)
      return ctx.react('✅')
    },
  },
]
