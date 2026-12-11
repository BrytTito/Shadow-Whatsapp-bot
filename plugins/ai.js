// AI chat with Google Gemini (free API key from https://aistudio.google.com/apikey).
import config from '../config.js'

const history = new Map() // chat -> recent turns, so follow-up questions make sense

async function ask(chat, prompt, image) {
  if (!config.GEMINI_API_KEY) throw new Error('No GEMINI_API_KEY set. Get a free one at aistudio.google.com/apikey and add it to config.env')
  const turns = history.get(chat) || []
  const parts = [{ text: prompt }]
  if (image) parts.push({ inline_data: { mime_type: 'image/jpeg', data: image.toString('base64') } })
  const body = {
    system_instruction: { parts: [{ text: `You are ${config.BOT_NAME}, a friendly WhatsApp assistant. Keep answers short and clear, use WhatsApp formatting (*bold*, _italic_) and no markdown headings.` }] },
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
  const answer = data.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join('') || '🤔 No answer.'
  history.set(chat, [...turns, { role: 'user', parts: [{ text: prompt }] }, { role: 'model', parts: [{ text: answer }] }].slice(-10))
  return answer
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
      const answer = await ask(ctx.chat, q, image)
      await ctx.reply(answer)
      return ctx.react('✅')
    },
  },
  {
    name: 'aireset', category: 'ai', desc: 'Make the AI forget this conversation',
    run(ctx) { history.delete(ctx.chat); return ctx.reply('🧹 AI memory cleared for this chat.') },
  },
]
