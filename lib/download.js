// .download: fetch the video or photos behind a social media link.
//
//   videos  yt-dlp (free, open source). Uses a copy on this computer, or downloads the official
//           release into tools/bin the first time, checks its SHA-256, and refreshes it weekly.
//   photos  read from the post's public page (yt-dlp only handles video and audio).
//
// One download at a time: small hosts have little memory. Every job gets its own folder under
// saved/downloads, and the caller deletes it when the files are sent and uploaded.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import sharp from 'sharp'
import config from '../config.js'

const ROOT = path.resolve(process.env.SAVED_DIR || 'saved', 'downloads')
const BIN = path.resolve('tools', 'bin')
const WEEK = 7 * 24 * 60 * 60_000
const MAX_FILES = 10
const MAX_WAITING = 3
const PHOTO_MAX = 15 * 1024 * 1024
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/'

// Only known social sites. An open list would let anyone in a group make the server fetch any
// address, including ones inside the host's own network.
const SITES = {
  YouTube: ['youtube.com', 'youtu.be'], TikTok: ['tiktok.com'], Instagram: ['instagram.com', 'instagr.am'],
  Facebook: ['facebook.com', 'fb.watch', 'fb.com'], Snapchat: ['snapchat.com'], X: ['x.com', 'twitter.com', 't.co'],
  Threads: ['threads.net', 'threads.com'], Pinterest: ['pinterest.com', 'pinterest.co.uk', 'pin.it'],
  Reddit: ['reddit.com', 'redd.it'], LinkedIn: ['linkedin.com', 'lnkd.in'], Vimeo: ['vimeo.com'],
  Dailymotion: ['dailymotion.com', 'dai.ly'], Tumblr: ['tumblr.com'], Bluesky: ['bsky.app'], Twitch: ['twitch.tv'],
  SoundCloud: ['soundcloud.com'], Likee: ['likee.video'], Bilibili: ['bilibili.com', 'b23.tv'], VK: ['vk.com'],
  Imgur: ['imgur.com'], Streamable: ['streamable.com'], Triller: ['triller.co'],
}
export const siteNames = Object.keys(SITES)

/** The site a link belongs to, or null when it is not one Shadow downloads from. */
export function siteOf(link) {
  let u
  try { u = new URL(link) } catch { return null }
  if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return null
  const host = u.hostname.toLowerCase()
  return siteNames.find((s) => SITES[s].some((d) => host === d || host.endsWith('.' + d))) || null
}

/** Every web link in some text, typed with or without https://. */
export function linksIn(text) {
  const found = String(text || '').match(/(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"']+/gi) || []
  return found.map((l) => l.replace(/[)\].,!?*_~]+$/, '')).map((l) => (/^https?:/i.test(l) ? l : 'https://' + l))
}

// an error whose message is fit to show in the chat
export class DownloadError extends Error {}

const maxBytes = () => config.DOWNLOAD_MAX_MB * 1024 * 1024

// ---------- finding or installing yt-dlp ----------

const works = (bin, args) => { try { return spawnSync(bin, args, { stdio: 'ignore', timeout: 20_000 }).status === 0 } catch { return false } }
let python // undefined = not checked yet
let ffmpeg
function hasPython() {
  python ??= process.platform !== 'win32' && works('python3', ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))'])
  return python
}

function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const f = dir && path.join(dir, name)
    if (f && fs.existsSync(f)) return f
  }
  return null
}

// which official file fits this computer: the small Python one when there is Python
function releaseName() {
  if (hasPython()) return 'yt-dlp'
  return { 'linux-x64': 'yt-dlp_linux', 'linux-arm64': 'yt-dlp_linux_aarch64', 'win32-x64': 'yt-dlp.exe', 'darwin-x64': 'yt-dlp_macos', 'darwin-arm64': 'yt-dlp_macos' }[`${process.platform}-${process.arch}`]
}

async function install(name, target) {
  const get = async (f) => {
    const res = await fetch(RELEASE + f, { signal: AbortSignal.timeout(3 * 60_000) })
    if (!res.ok) throw new Error(`GitHub said ${res.status} for ${f}`)
    return Buffer.from(await res.arrayBuffer())
  }
  const sums = (await get('SHA2-256SUMS')).toString()
  const want = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1] === name)?.[0]
  const data = await get(name)
  if (!want || crypto.createHash('sha256').update(data).digest('hex') !== want) throw new Error('the yt-dlp download does not match its checksum')
  fs.mkdirSync(BIN, { recursive: true })
  fs.writeFileSync(target + '.new', data, { mode: 0o755 })
  fs.renameSync(target + '.new', target)
  console.log(`[download] installed ${name}`)
}

/** How to start yt-dlp: [program, ...first arguments]. */
async function ytdlp() {
  const own = process.env.YTDLP_PATH || onPath(process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
  if (own) return [own]
  const name = releaseName()
  if (!name) throw new DownloadError('Video downloads do not work on this kind of server.')
  const target = path.join(BIN, name)
  const age = fs.existsSync(target) ? Date.now() - fs.statSync(target).mtimeMs : Infinity
  if (age > WEEK) {
    try { await install(name, target) } catch (e) {
      console.error('[download] could not install yt-dlp:', e.message)
      if (age === Infinity) throw new DownloadError('I could not set up the video downloader. Try again in a few minutes.')
    }
  }
  return name === 'yt-dlp' ? ['python3', target] : [target]
}

// ---------- videos ----------

const sizeOfDir = (dir) => { try { return fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0) } catch { return 0 } }

export function ytArgs(link, dir, withFfmpeg) {
  const mb = config.DOWNLOAD_MAX_MB
  // H.264 + AAC in MP4 plays on every phone; 720p keeps files small
  const format = withFfmpeg
    ? `bv*[filesize_approx<?${Math.floor(mb * 0.85)}M]+ba/b[filesize_approx<?${mb}M]/bv*[filesize_approx<?${mb}M]/ba`
    : `b[filesize_approx<?${mb}M]/ba`
  return [
    '--ignore-config', '--no-progress', '--no-cache-dir', '--no-playlist', '--playlist-items', `1-${MAX_FILES}`,
    '--match-filters', '!is_live', '--max-filesize', `${mb}M`, '--socket-timeout', '20', '--retries', '2',
    '--js-runtimes', `node:${process.execPath}`, '-f', format, '-S', 'res:720,vcodec:h264,acodec:aac,ext:mp4:m4a',
    ...(withFfmpeg ? ['--merge-output-format', 'mp4'] : []),
    '-o', path.join(dir, '%(autonumber)02d.%(ext)s'), '--', link,
  ]
}

function run(cmd, args, dir) {
  return new Promise((resolve, reject) => {
    // none of Shadow's keys or passwords are passed on
    const env = { HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8', NODE_OPTIONS: '--max-old-space-size=128' }
    for (const k of ['PATH', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SystemRoot', 'LD_LIBRARY_PATH']) if (process.env[k]) env[k] = process.env[k]
    const p = spawn(cmd, args, { cwd: dir, env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    let why = null
    // stop yt-dlp together with any ffmpeg or node it started
    const stop = (reason) => { why = reason; try { process.platform === 'win32' ? p.kill() : process.kill(-p.pid, 'SIGKILL') } catch {} }
    const timer = setTimeout(() => stop(new DownloadError('That took too long, so I stopped it.')), 4 * 60_000)
    const guard = setInterval(() => { if (sizeOfDir(dir) > maxBytes() * 2.5) stop(tooBig()) }, 1000)
    const done = () => { clearTimeout(timer); clearInterval(guard) }
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000) })
    p.on('error', (e) => { done(); reject(e) })
    p.on('close', (code) => { done(); why ? reject(why) : resolve({ code, err }) })
  })
}

const tooBig = () => new DownloadError(`That file is too big. The limit is ${config.DOWNLOAD_MAX_MB} MB.`)

function explain(err) {
  if (/not a bot|sign in to confirm you/i.test(err)) return 'YouTube is blocking this server right now ("confirm you are not a bot"). Nothing is wrong with your link.'
  if (/private|login|log in|logged.in|cookies|followers/i.test(err)) return 'That post is private or needs a login, so I cannot open it.'
  if (/age.?restrict|confirm your age/i.test(err)) return 'That post is age-restricted, so I cannot open it.'
  if (/larger than max-filesize|requested format is not available/i.test(err)) return tooBig().message
  if (/unavailable|not found|404|removed|deleted|does not exist/i.test(err)) return 'That post was removed or the link is wrong.'
  if (/429|too many requests|rate.?limit|403|blocked/i.test(err)) return 'That site is blocking this server for now. Try again later.'
  return 'I could not get anything from that link.'
}

const KIND = { mp4: 'video', mov: 'video', m4v: 'video', webm: 'video', mkv: 'video', gif: 'video', jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', mp3: 'audio', m4a: 'audio', ogg: 'audio', opus: 'audio', aac: 'audio' }
const MIME = { mp4: 'video/mp4', m4a: 'audio/mp4', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac', jpg: 'image/jpeg' }

function collect(dir) {
  return fs.readdirSync(dir).sort().map((name) => {
    const file = path.join(dir, name)
    const ext = path.extname(name).slice(1).toLowerCase()
    const st = fs.statSync(file)
    // WhatsApp plays MP4 only; other video types go as a file
    const kind = KIND[ext] === 'video' && ext !== 'mp4' ? 'document' : KIND[ext]
    return st.isFile() && kind && st.size ? { file, ext, kind, size: st.size, mimetype: MIME[ext] || 'application/octet-stream' } : null
  }).filter(Boolean).slice(0, MAX_FILES)
}

async function videos(link, dir) {
  const [cmd, ...first] = await ytdlp()
  ffmpeg ??= works('ffmpeg', ['-version'])
  const { code, err } = await run(cmd, [...first, ...ytArgs(link, dir, ffmpeg)], dir)
  const files = collect(dir)
  if (files.some((f) => f.size > maxBytes())) throw tooBig()
  if (!files.length) {
    if (code !== 0 || err) console.error(`[download] yt-dlp (${code}): ${err.trim().split('\n').slice(-2).join(' | ')}`)
    return { files, err: err || 'larger than max-filesize' }
  }
  return { files, err }
}

// ---------- photos ----------

// Follow redirects by hand, so every address on the way passes `allowed`.
async function open(link, allowed, limit) {
  let url = link
  for (let hop = 0; hop < 6; hop++) {
    if (!allowed(url)) throw new Error('address not allowed')
    const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': UA, 'accept-language': 'en' }, signal: AbortSignal.timeout(20_000) })
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location')
    if (next) { await res.body?.cancel(); url = new URL(next, url).href; continue }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const parts = []
    let size = 0
    for await (const chunk of res.body || []) {
      size += chunk.length
      if (size > limit) throw new Error('too large')
      parts.push(chunk)
    }
    return { url, data: Buffer.concat(parts) }
  }
  throw new Error('too many redirects')
}

const publicHttps = (link) => {
  const u = new URL(link)
  const host = u.hostname.replace(/^\[|\]$/g, '')
  return u.protocol === 'https:' && !u.port && !net.isIP(host) && host.includes('.') && !/\.(local|internal|localhost)$/i.test(host)
}

const unescape = (s) => s.replace(/&amp;/g, '&').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&quot;/g, '"')

function metaOf(html, name) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if (new RegExp(`(?:property|name)=["']${name}["']`, 'i').test(tag)) {
      const v = tag.match(/content=(?:"([^"]*)"|'([^']*)')/i)
      if (v) return unescape(v[1] ?? v[2])
    }
  }
  return ''
}

/** Picture addresses in a post's page. Empty when the post is a video, so no thumbnail is passed off as it. */
export function photosIn(html, site) {
  if (site === 'TikTok') { // slideshows keep their pictures in the page's data
    const raw = html.match(/<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/)?.[1]
    try {
      const item = JSON.parse(raw).__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct
      return (item.imagePost?.images || []).map((i) => i.imageURL?.urlList?.[0]).filter(Boolean)
    } catch { return [] }
  }
  if (site === 'Instagram') { // the public embed page
    if (/EmbeddedMediaVideo|"is_video":true/.test(html)) return []
    const tag = (html.match(/<img\b[^>]*>/gi) || []).find((t) => /EmbeddedMediaImage/.test(t))
    const src = tag?.match(/\bsrc="([^"]+)"/)?.[1]
    if (src) return [unescape(src)]
  }
  if (/^video/i.test(metaOf(html, 'og:type')) || metaOf(html, 'og:video') || metaOf(html, 'og:video:url')) return []
  const img = metaOf(html, 'og:image')
  return img ? [img] : []
}

async function photos(link, site, dir) {
  const onSite = (u) => !!siteOf(u)
  let page = link
  if (site === 'Instagram') {
    const m = new URL(link).pathname.match(/\/(p|reel|tv)\/([\w-]+)/)
    if (!m) return []
    page = `https://www.instagram.com/${m[1]}/${m[2]}/embed/captioned/`
  }
  const { data, url } = await open(page, onSite, 5 * 1024 * 1024)
  const list = photosIn(data.toString(), siteOf(url))
  let n = 0
  for (const src of list.slice(0, MAX_FILES)) {
    try {
      const pic = await open(new URL(src, url).href, publicHttps, PHOTO_MAX)
      // also proves it really is a picture, and WhatsApp shows JPEG everywhere
      await sharp(pic.data).rotate().flatten({ background: '#fff' }).jpeg({ quality: 92 }).toFile(path.join(dir, `${String(++n).padStart(2, '0')}.jpg`))
    } catch (e) { console.error(`[download] one photo failed: ${e.message}`) }
  }
  return collect(dir).filter((f) => f.kind === 'image')
}

// ---------- the queue ----------

fs.rmSync(ROOT, { recursive: true, force: true }) // leftovers from a crash
let queue = Promise.resolve()
let waiting = 0

async function fetchLink(link, dir, getVideos) {
  const site = siteOf(link)
  const isPhoto = /\/photo\//.test(new URL(link).pathname) && site === 'TikTok'
  let err = ''
  if (!isPhoto) {
    const r = await getVideos(link, dir)
    // a TikTok slideshow gives yt-dlp only its music: look for the pictures too
    if (r.files.length && !(site === 'TikTok' && r.files.every((f) => f.kind === 'audio'))) return r.files
    err = r.err
  }
  const sound = collect(dir)
  const pics = await photos(link, site, dir).catch((e) => { console.error(`[download] page: ${e.message}`); return [] })
  if (pics.length || sound.length) return [...pics, ...sound]
  throw new DownloadError(explain(err))
}

/**
 * Download one link, then hand the files to `use(files, site)`. The files are deleted from this
 * server when `use` finishes, whether it worked or not.
 */
export function withDownload(link, use, getVideos = videos) {
  if (waiting >= MAX_WAITING) return Promise.reject(new DownloadError('Too many downloads are waiting. Try again in a minute.'))
  waiting++
  const job = queue.then(async () => {
    fs.mkdirSync(ROOT, { recursive: true })
    const dir = fs.mkdtempSync(path.join(ROOT, 'job-'))
    try { return await use(await fetchLink(link, dir, getVideos), siteOf(link)) } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }).finally(() => { waiting-- })
  queue = job.catch(() => {})
  return job
}
