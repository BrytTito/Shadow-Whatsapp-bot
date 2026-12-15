// Free picture generation for .imagine. No key and no account needed.
//   1. Pollinations  fast, one picture at a time and about one a minute, small logo in the corner
//   2. AI Horde      run by volunteers, slower, used when Pollinations is busy
// Prompts are sent to these services, so nobody should put private details in them.
import sharp from 'sharp'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const HORDE = 'https://aihorde.net/api/v2'
const MAX_WAITING = 3
export const timing = { gap: 45_000, poll: 5_000, hordeMax: 4 * 60_000 } // tests make these short

// also proves the answer really is a picture, and WhatsApp shows JPEG everywhere
const toJpeg = (buf) => sharp(buf).flatten({ background: '#fff' }).jpeg({ quality: 90 }).toBuffer()

let nextFree = 0
async function pollinations(prompt) {
  await sleep(Math.max(0, nextFree - Date.now()))
  try {
    const seed = Math.floor(Math.random() * 1e9)
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&seed=${seed}&safe=true`
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!res.ok) throw new Error(`Pollinations said ${res.status}`)
    return await toJpeg(Buffer.from(await res.arrayBuffer()))
  } finally {
    nextFree = Date.now() + timing.gap
  }
}

async function horde(prompt) {
  const headers = { 'content-type': 'application/json', apikey: '0000000000', 'client-agent': 'shadow-bot:1.0:github.com/BrytTito' }
  const call = async (path, opts = {}) => {
    const res = await fetch(HORDE + path, { headers, signal: AbortSignal.timeout(30_000), ...opts })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`AI Horde said ${res.status} ${data.message || ''}`.trim())
    return data
  }
  const { id } = await call('/generate/async', {
    method: 'POST',
    body: JSON.stringify({ prompt, params: { width: 512, height: 512, steps: 20, n: 1 }, nsfw: false, censor_nsfw: true, r2: true }),
  })
  for (const end = Date.now() + timing.hordeMax; Date.now() < end;) {
    await sleep(timing.poll)
    const s = await call(`/generate/check/${id}`)
    if (s.faulted || s.is_possible === false) throw new Error('AI Horde could not make it')
    if (!s.done) continue
    const pic = (await call(`/generate/status/${id}`)).generations?.[0]
    if (!pic?.img || pic.censored) throw new Error('AI Horde blocked that prompt')
    const buf = /^https:/.test(pic.img)
      ? Buffer.from(await (await fetch(pic.img, { signal: AbortSignal.timeout(30_000) })).arrayBuffer())
      : Buffer.from(pic.img, 'base64')
    return toJpeg(buf)
  }
  await call(`/generate/status/${id}`, { method: 'DELETE' }).catch(() => {})
  throw new Error('AI Horde took too long')
}

// The free services allow one picture at a time, so requests from every number queue here.
let queue = Promise.resolve()
let waiting = 0

/** Make a picture for free. Returns a JPEG buffer. */
export function freeImage(prompt) {
  if (waiting >= MAX_WAITING) return Promise.reject(new Error('Too many pictures are waiting. Try again in a few minutes.'))
  waiting++
  const job = queue.then(async () => {
    for (const make of [pollinations, horde]) {
      try { return await make(prompt) } catch (e) { console.error(`[imagine] ${make.name}: ${e.message}`) }
    }
    throw new Error('The free picture services are busy. Try again in a few minutes.')
  }).finally(() => { waiting-- })
  queue = job.catch(() => {})
  return job
}
