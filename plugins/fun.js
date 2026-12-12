// Fun: fancy text, coin flip, dice, 8ball, truth/dare, trivia and party prompts.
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

const JOKES = [
  'Why did the scarecrow win an award? Because he was outstanding in his field. 🌾',
  'Why don\'t scientists trust atoms? Because they make up everything. ⚛️',
  'What do you call a fake noodle? An impasta. 🍝',
  'Why did the bicycle fall over? It was two-tired. 🚲',
  'What do you call a bear with no teeth? A gummy bear. 🐻',
  'Why did the math book look sad? It had too many problems. 📘',
  'What do you call cheese that isn\'t yours? Nacho cheese. 🧀',
  'Why can\'t your nose be 12 inches long? Because then it would be a foot. 👃',
  'What did the ocean say to the beach? Nothing, it just waved. 🌊',
  'Why did the smartphone go to therapy? It lost touch with reality. 📱',
  'What do you call a sleeping dinosaur? A dino-snore. 🦕',
  'Why was the computer cold? It left its Windows open. 🖥️',
  'What do you call a fish without eyes? A fsh. 🐟',
  'Why did the teacher wear sunglasses? The class was too bright. 😎',
  'What is a ghost\'s favorite fruit? Boo-berries. 👻',
  'Why did the student eat his homework? The teacher said it was a piece of cake. 🍰',
  'What do you call a penguin in the desert? Lost. 🐧',
  'Why did the golfer bring two pairs of pants? In case he got a hole in one. ⛳',
  'What is orange and sounds like a parrot? A carrot. 🥕',
  'Why did the cat sit on the computer? To keep an eye on the mouse. 🐱',
  'What do you call a factory that makes okay products? A satisfactory. 🏭',
  'Why did the coffee file a police report? It got mugged. ☕',
  'What did one wall say to the other? I\'ll meet you at the corner. 🧱',
  'Why are fish so smart? Because they live in schools. 🐠',
]

const WYR = [
  ['have unlimited data forever', 'never wait in a queue again'],
  ['be able to fly', 'be able to turn invisible'],
  ['always be 10 minutes early', 'always be 10 minutes late'],
  ['eat only jollof for a year', 'never eat rice again'],
  ['know how you die', 'know when you die'],
  ['have a personal chef', 'have a personal driver'],
  ['live without music', 'live without movies'],
  ['be the smartest person in the room', 'be the funniest person in the room'],
]
const NHIE = [
  'pretended to be sick to skip school or work.',
  'sent a message to the wrong person and panicked.',
  'sung loudly in the shower.',
  'fallen asleep during a call.',
  'eaten food that fell on the floor.',
  'stalked an ex on social media.',
  'cried during a movie.',
  'forgotten someone\'s name while talking to them.',
]

// ---------- trivia ----------
const LETTERS = ['A', 'B', 'C', 'D']
const QUESTIONS = [
  { q: 'What is the capital of Ghana?', options: ['Kumasi', 'Accra', 'Tamale', 'Takoradi'], answer: 1 },
  { q: 'How many continents are there?', options: ['5', '6', '7', '8'], answer: 2 },
  { q: 'Which planet is known as the Red Planet?', options: ['Venus', 'Mars', 'Jupiter', 'Mercury'], answer: 1 },
  { q: 'What is the largest ocean on Earth?', options: ['Atlantic', 'Indian', 'Arctic', 'Pacific'], answer: 3 },
  { q: 'How many sides does a hexagon have?', options: ['5', '6', '7', '8'], answer: 1 },
  { q: 'Who wrote "Things Fall Apart"?', options: ['Wole Soyinka', 'Chinua Achebe', 'Ngũgĩ wa Thiong\'o', 'Ama Ata Aidoo'], answer: 1 },
  { q: 'What gas do plants take in from the air?', options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Hydrogen'], answer: 2 },
  { q: 'What is 9 × 7?', options: ['56', '63', '72', '81'], answer: 1 },
  { q: 'Which country hosted the 2022 FIFA World Cup?', options: ['Russia', 'Brazil', 'Qatar', 'South Africa'], answer: 2 },
  { q: 'What is the chemical symbol for gold?', options: ['Ag', 'Au', 'Gd', 'Go'], answer: 1 },
  { q: 'How many players are on a football team on the pitch?', options: ['9', '10', '11', '12'], answer: 2 },
  { q: 'What is the longest river in Africa?', options: ['Congo', 'Niger', 'Zambezi', 'Nile'], answer: 3 },
  { q: 'Which language has the most native speakers?', options: ['English', 'Hindi', 'Mandarin Chinese', 'Spanish'], answer: 2 },
  { q: 'What does "HTTP" stand for?', options: ['HyperText Transfer Protocol', 'High Transfer Text Program', 'Hyperlink Text Transport', 'Home Tool Transfer Protocol'], answer: 0 },
  { q: 'How many minutes are in a full day?', options: ['1,200', '1,440', '1,680', '2,400'], answer: 1 },
]

export const pending = new Map() // chat -> current trivia question state

export async function watch(ctx) {
  const current = pending.get(ctx.chat)
  if (!current || ctx.fromMe || ctx.isCmd) return false
  const body = String(ctx.body || '').trim().toUpperCase()
  if (body.length > 1) return false
  const index = LETTERS.indexOf(body)
  if (index < 0) return false

  if (index !== current.answer) {
    await ctx.reply('❌ Not quite — try again (A, B, C or D).')
    return true
  }

  clearTimeout(current.timer)
  pending.delete(ctx.chat)
  const key = ctx.sender
  const scores = ctx.db.group(ctx.chat).trivia
  const row = scores[key] || { name: ctx.pushName, score: 0 }
  row.score += 1
  row.name = ctx.pushName || row.name
  scores[key] = row
  ctx.db.save()
  const correct = current.options[current.answer]
  await ctx.reply({
    text: `✅ Correct — *${correct}*! ${'@' + ctx.sender.split('@')[0]} now has *${row.score}* point${row.score === 1 ? '' : 's'}. 🎉`,
    mentions: [ctx.sender],
  })
  return true
}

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
  { name: 'joke', aliases: ['jokes'], desc: 'Tell a random joke', ...F, run: (ctx) => ctx.reply(`😂 ${pick(JOKES)}`) },
  { name: 'truth', desc: 'Get a truth question', ...F, run: (ctx) => ctx.reply('🤔 *Truth:* ' + pick(TRUTHS)) },
  { name: 'dare', desc: 'Get a dare', ...F, run: (ctx) => ctx.reply('😈 *Dare:* ' + pick(DARES)) },
  {
    name: 'wouldyourather', aliases: ['wyr'], desc: 'A would-you-rather question', ...F,
    run(ctx) {
      const [a, b] = pick(WYR)
      return ctx.reply(`🤔 *Would you rather…*\n🅰️ ${a}\n🅱️ ${b}\n\nVote with A or B!`)
    },
  },
  {
    name: 'neverhaveiever', aliases: ['nhie'], desc: 'A never-have-I-ever prompt', ...F,
    run(ctx) {
      return ctx.reply(`🙋 *Never have I ever…*\n${pick(NHIE)}\n\nIf you have, drop a 🤚.`)
    },
  },
  {
    name: 'trivia', usage: '', desc: 'Answer a trivia question (A-D, 60 seconds)', ...F,
    async run(ctx) {
      const old = pending.get(ctx.chat)
      if (old) clearTimeout(old.timer)
      const q = pick(QUESTIONS)
      const id = Date.now() + Math.random()
      const entry = { id, answer: q.answer, options: q.options, timer: null }
      entry.timer = setTimeout(() => {
        const current = pending.get(ctx.chat)
        if (!current || current.id !== id) return
        pending.delete(ctx.chat)
        ctx.sock.sendMessage(ctx.chat, {
          text: `⌛ Time's up! The answer was *${LETTERS[q.answer]}) ${q.options[q.answer]}*.`,
        }).catch(() => {})
      }, 60_000)
      entry.timer.unref?.()
      pending.set(ctx.chat, entry)
      return ctx.reply(`🧠 *Trivia*\n${q.q}\n\n${q.options.map((o, i) => `${LETTERS[i]}) ${o}`).join('\n')}\n\nAnswer A, B, C or D within 60 seconds.`)
    },
  },
  {
    name: 'top', aliases: ['triviatop', 'leaderboard'], desc: 'Trivia leaderboard for this chat', ...F,
    run(ctx) {
      const scores = ctx.db.group(ctx.chat).trivia
      const rows = Object.entries(scores).sort((a, b) => b[1].score - a[1].score).slice(0, 10)
      if (!rows.length) return ctx.reply(`No scores yet. Play ${config.PREFIX}trivia!`)
      const medals = ['🥇', '🥈', '🥉']
      return ctx.reply(`🏆 *Trivia top*\n${rows.map(([, r], i) => `${medals[i] || `${i + 1}.`} ${r.name || 'Player'} — ${r.score}`).join('\n')}`)
    },
  },
]
