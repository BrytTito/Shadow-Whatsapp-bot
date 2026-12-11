// Fun: fancy text, coin flip, dice, 8ball, truth/dare.
import config from '../config.js'

const F = { category: 'fun' }
const pick = (a) => a[Math.floor(Math.random() * a.length)]

const STYLES = {
  bold: ['𝗔', '𝗮', '𝟬'], italic: ['𝘈', '𝘢', null], script: ['𝓐', '𝓪', null],
  bolditalic: ['𝘼', '𝙖', null], mono: ['𝙰', '𝚊', '𝟶'], fraktur: ['𝕬', '𝖆', null],
}
function style(text, [A, a, zero]) {
  const base = (ch) => ch.codePointAt(0)
  return [...text].map((c) => {
    if (c >= 'A' && c <= 'Z') return String.fromCodePoint(base(A) + c.charCodeAt(0) - 65)
    if (c >= 'a' && c <= 'z') return String.fromCodePoint(base(a) + c.charCodeAt(0) - 97)
    if (zero && c >= '0' && c <= '9') return String.fromCodePoint(base(zero) + c.charCodeAt(0) - 48)
    return c
  }).join('')
}
const small = (t) => t.toLowerCase().replace(/[a-z]/g, (c) => 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ'[c.charCodeAt(0) - 97])

const TRUTHS = [
  "What's the most embarrassing thing in your phone gallery?",
  'Who in this chat would you call at 3am in an emergency?',
  "What's a lie you told this week?",
  "What's your most useless talent?",
  'Who was your first crush?',
]
const DARES = [
  'Send the 5th photo in your gallery (if it is safe!).',
  'Change your WhatsApp name to "Shadow\'s Fan" for an hour.',
  'Send a voice note singing any song for 10 seconds.',
  'Text your best friend "I know what you did" and screenshot the reply.',
  'Talk in only emojis for the next 5 messages.',
]

export const commands = [
  {
    name: 'fancy', usage: 'text', desc: 'Write text in fancy fonts', ...F,
    run(ctx) {
      if (!ctx.text) return ctx.reply(`Use: ${config.PREFIX}fancy Shadow`)
      const out = Object.entries(STYLES).map(([n, s]) => `*${n}:* ${style(ctx.text, s)}`)
      out.push(`*small:* ${small(ctx.text)}`)
      return ctx.reply(out.join('\n'))
    },
  },
  { name: 'flip', desc: 'Flip a coin', ...F, run: (ctx) => ctx.reply(`🪙 ${pick(['Heads', 'Tails'])}!`) },
  { name: 'dice', desc: 'Roll a dice', ...F, run: (ctx) => ctx.reply(`🎲 You rolled a ${1 + Math.floor(Math.random() * 6)}`) },
  {
    name: '8ball', usage: 'question', desc: 'Ask the magic 8-ball', ...F,
    run: (ctx) => ctx.reply(ctx.text ? `🎱 ${pick(['Yes!', 'No.', 'Definitely.', 'Ask again later.', 'Very doubtful.', 'Without a doubt.', 'My sources say no.', 'Maybe…'])}` : 'Ask a question too.'),
  },
  { name: 'truth', desc: 'Get a truth question', ...F, run: (ctx) => ctx.reply('🤔 *Truth:* ' + pick(TRUTHS)) },
  { name: 'dare', desc: 'Get a dare', ...F, run: (ctx) => ctx.reply('😈 *Dare:* ' + pick(DARES)) },
]
