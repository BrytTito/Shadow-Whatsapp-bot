// Free picture generation for .imagine.
//   1. Cloudflare Workers AI  fast, needs a free account (CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN)
//   2. AI Horde               no account, run by volunteers, slower: used without Cloudflare or when it fails
// Prompts are sent to these services, so nobody should put private details in them.
import sharp from 'sharp'
import config from '../config.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const HORDE = 'https://aihorde.net/api/v2'
const MAX_WAITING = 3
export const timing = { poll: 5_000, hordeMax: 4 * 60_000 } // tests make these short

// also proves the answer really is a picture, and WhatsApp shows JPEG everywhere
const toJpeg = (buf) => sharp(buf).flatten({ background: '#fff' }).jpeg({ quality: 90 }).toBuffer()

async function cloudflare(prompt) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.CLOUDFLARE_API_TOKEN}` },
    body: JSON.stringify({ prompt, steps: 4 }),
    signal: AbortSignal.timeout(60_000),
  })
  const data = await res.json().catch(() => ({}))
  const pic = data.result?.image
  if (!res.ok || !pic) {
    const why = data.errors?.map((e) => `${e.code || ''} ${e.message || ''}`.trim()).join('; ') || ''
    throw new Error(`Cloudflare said ${res.status} ${why}`.trim())
  }
  return toJpeg(Buffer.from(pic, 'base64'))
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

// One picture at a time keeps memory low and the services happy, so requests from every number queue here.
let queue = Promise.resolve()
let waiting = 0

/** Make a picture for free. Returns a JPEG buffer. */
export function freeImage(prompt) {
  if (waiting >= MAX_WAITING) return Promise.reject(new Error('Too many pictures are waiting. Try again in a few minutes.'))
  waiting++
  const job = queue.then(async () => {
    const ready = config.CLOUDFLARE_ACCOUNT_ID && config.CLOUDFLARE_API_TOKEN
    for (const make of ready ? [cloudflare, horde] : [horde]) {
      try { return await make(prompt) } catch (e) { console.error(`[imagine] ${make.name}: ${e.message}`) }
    }
    throw new Error('The free picture services are busy. Try again in a few minutes.')
  }).finally(() => { waiting-- })
  queue = job.catch(() => {})
  return job
}
