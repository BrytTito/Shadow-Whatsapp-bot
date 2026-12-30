// Text-to-speech for voice replies. Uses Microsoft Edge's free read-aloud service
// (the same public endpoint Edge/Read Aloud uses, no API key) and FFmpeg to turn the
// result into a WhatsApp voice note (OGG/Opus, mono, 48 kHz).
//
// The Sec-MS-GEC-V2 token below is adapted from the MIT-licensed msedge-tts project:
// https://github.com/rany2/edge-tts/pull/492 (see also node-edge-tts, MIT).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import WebSocket from 'ws'
import config from '../config.js'

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM_VERSION = '143.0.3650.75'
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_VERSION}`
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.'
const WINDOWS_EPOCH_OFFSET = 11644473600n

export class VoiceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'VoiceError'
    this.code = code
  }
}

const swapHalves = (value) => ((value << 16) | (value >>> 16)) >>> 0
const SWAP_FIRST = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 }
const SWAP_SECOND = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 }
const MIX_FIRST = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83]
const MIX_SECOND = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69]

function swapTerm(word, key, multipliers) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), multipliers.swappedWord)
  const product = Math.imul(swapHalves(sum), multipliers.swappedSum) >>> 0
  return (Math.imul(swapHalves(product), multipliers.swappedProduct) + product) >>> 0
}

function swapAndMultiply(value, multipliers) {
  let out = value
  for (const multiplier of multipliers) out = Math.imul(swapHalves(out), multiplier) >>> 0
  return out
}

function cs64(message, digest) {
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
  const firstKey = (view.getUint32(0, true) | 1) >>> 0
  const secondKey = (view.getUint32(4, true) | 1) >>> 0
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8)
  padded.set(message)
  const words = new DataView(padded.buffer)
  let swapSum = 0
  let lastSwap = 0
  let mix = 0
  let mixSum = 0
  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true)
    const secondWord = words.getUint32(offset + 4, true)
    swapSum = (swapSum + swapTerm(firstWord, firstKey, SWAP_FIRST) + swapTerm(secondWord, secondKey, SWAP_SECOND)) >>> 0
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND)
    mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST)
    mixSum = (mixSum + mix) >>> 0
    mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND)
    mixSum = (mixSum + mix) >>> 0
  }
  const checksum = Buffer.alloc(8)
  checksum.writeUInt32LE((lastSwap ^ mix) >>> 0, 0)
  checksum.writeUInt32LE((swapSum ^ mixSum) >>> 0, 4)
  return checksum
}

// Sec-MS-GEC v2 = "<CS64 checksum>-<SHA-256>" of Edge's copyright line followed by
// the 5-minute-rounded Windows file time and the public client token.
export function secMsGecToken(nowMs = Date.now()) {
  const seconds = BigInt(Math.floor(nowMs / 1000)) + WINDOWS_EPOCH_OFFSET
  const rounded = seconds - (seconds % 300n)
  const data = Buffer.from(`${rounded * 10000000n}${TRUSTED_CLIENT_TOKEN}`, 'ascii')
  const message = Buffer.concat([Buffer.from(EDGE_COPYRIGHT, 'utf8'), data])
  const digest = crypto.createHash('sha256').update(message).digest()
  const checksum = cs64(message, digest).toString('hex').toUpperCase()
  return `${checksum}-${digest.toString('hex').toUpperCase()}`
}

const escapeXml = (s) => String(s).replace(/[<>&"']/g, (c) => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
}[c]))

const validVoice = (v) => (/^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+Neural$/.test(v) ? v : 'en-NG-AbeoNeural')
const validRate = (r) => (r === 'default' || /^[+-]\d{1,3}%$/.test(r) ? r : '+8%')

// Speak `text` with Edge TTS and write the MP3 to `outputPath`.
export function synthesizeEdgeMp3(text, outputPath, {
  voice = config.TITO_VOICE,
  rate = config.TITO_VOICE_RATE,
  timeoutMs = 30_000,
} = {}) {
  const safeVoice = validVoice(String(voice || ''))
  const safeRate = validRate(String(rate || ''))
  const lang = safeVoice.split('-').slice(0, 2).join('-')
  const url = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1'
    + `?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}`
    + `&Sec-MS-GEC=${encodeURIComponent(secMsGecToken())}`
    + `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
  const major = CHROMIUM_VERSION.split('.')[0]

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      host: 'speech.platform.bing.com',
      origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      handshakeTimeout: 10_000,
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`,
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    })
    const chunks = []
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeAllListeners()
      ws.on('error', () => {})
      try { ws.terminate() } catch {}
      if (err) return reject(err instanceof VoiceError ? err : new VoiceError('TTS_FAILED', err.message || 'Edge TTS failed'))
      const audio = Buffer.concat(chunks)
      if (!audio.length) return reject(new VoiceError('TTS_FAILED', 'Edge TTS returned no audio'))
      try {
        fs.writeFileSync(outputPath, audio)
        resolve(audio.length)
      } catch (e) {
        reject(new VoiceError('TTS_FAILED', `Could not save TTS audio: ${e.code || e.message}`))
      }
    }
    const timer = setTimeout(() => finish(new VoiceError('TTS_FAILED', 'Edge TTS timed out')), timeoutMs)

    ws.on('open', () => {
      try {
        ws.send('Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' + JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
              },
            },
          },
        }))
        const requestId = crypto.randomBytes(16).toString('hex')
        const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">`
          + `<voice name="${safeVoice}"><prosody rate="${safeRate}" pitch="default" volume="default">`
          + `${escapeXml(text)}</prosody></voice></speak>`
        ws.send(`X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`)
      } catch (e) {
        finish(new VoiceError('TTS_FAILED', e.message || 'Could not start TTS request'))
      }
    })
    ws.on('message', (data, isBinary) => {
      let buf
      if (Buffer.isBuffer(data)) buf = data
      else if (Array.isArray(data)) buf = Buffer.concat(data)
      else buf = Buffer.from(data)
      if (isBinary) {
        if (buf.length < 2) return finish(new VoiceError('TTS_FAILED', 'Invalid Edge TTS audio frame'))
        const offset = buf.readUInt16BE(0) + 2
        if (offset > buf.length) return finish(new VoiceError('TTS_FAILED', 'Invalid Edge TTS audio frame length'))
        if (offset < buf.length) chunks.push(buf.subarray(offset))
      } else if (buf.toString('utf8').includes('Path:turn.end')) {
        finish()
      }
    })
    ws.on('error', (e) => finish(new VoiceError('TTS_FAILED', e.message || 'Edge TTS connection failed')))
    ws.on('close', (code) => finish(new VoiceError('TTS_FAILED', `Edge TTS closed before the answer finished (${code})`)))
  })
}

// Convert an audio file to a WhatsApp-compatible OGG/Opus voice note.
export function convertToOgg(input, output, {
  ffmpegPath = config.FFMPEG_PATH || 'ffmpeg',
  timeoutMs = 30_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
      '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k',
      '-vbr', 'on', '-application', 'voip', '-frame_duration', '20', '-f', 'ogg', output,
    ]
    let child
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    } catch (e) {
      return reject(new VoiceError('FFMPEG_MISSING', `Could not start FFmpeg: ${e.code || e.message}`))
    }
    let stderr = ''
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err); else resolve()
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(new VoiceError('FFMPEG_FAILED', 'FFmpeg conversion timed out'))
    }, timeoutMs)
    child.stderr?.on('data', (d) => { if (stderr.length < 2000) stderr += d.toString() })
    child.on('error', (e) => {
      if (e.code === 'ENOENT') finish(new VoiceError('FFMPEG_MISSING', 'FFmpeg is not installed or not on PATH'))
      else finish(new VoiceError('FFMPEG_FAILED', `FFmpeg could not start: ${e.code || e.message}`))
    })
    child.on('close', (code) => {
      if (code === 0) finish()
      else finish(new VoiceError('FFMPEG_FAILED', `FFmpeg exited with code ${code}: ${stderr.trim().slice(0, 300)}`))
    })
  })
}

// Swappable in tests so the suite never needs the network or FFmpeg.
export const voiceEngines = {
  synthesize: synthesizeEdgeMp3,
  toVoiceNote: convertToOgg,
}

export const voiceEnabled = () => {
  const v = String(config.TITO_VOICE || '').trim()
  return !!v && v.toLowerCase() !== 'off'
}

// Strip formatting that sounds bad when spoken, and keep voice notes a sensible length.
export function cleanForSpeech(text, maxChars = config.TITO_VOICE_MAX_CHARS) {
  let s = String(text || '')
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
  s = s.replace(/https?:\/\/\S+|www\.\S+/gi, 'a link')
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  s = s.replace(/^\s*[-*•]\s+/gm, '')
  s = s.replace(/[*_~]{1,3}/g, '')
  s = s.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
  s = s.replace(/\s+/g, ' ').trim()
  const limit = Math.max(50, Number(maxChars) || 600)
  if (s.length > limit) {
    const cut = s.slice(0, limit - 3)
    const breakAt = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('.'), cut.lastIndexOf(','))
    s = (breakAt > limit * 0.5 ? cut.slice(0, breakAt) : cut).trimEnd() + '...'
  }
  return s
}

// Speak an answer and return an OGG/Opus buffer ready for Baileys { audio, ptt: true }.
// Temporary files are always removed, whether synthesis/conversion succeeds or fails.
export async function createVoiceNote(text, { maxChars = config.TITO_VOICE_MAX_CHARS, ...engineOpts } = {}) {
  if (!voiceEnabled()) throw new VoiceError('TTS_DISABLED', 'Voice replies are disabled (TITO_VOICE=off)')
  const spoken = cleanForSpeech(text, maxChars)
  if (!spoken) throw new VoiceError('TTS_EMPTY', 'There was nothing to speak')
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'shadow-voice-'))
  const mp3 = path.join(dir, 'speech.mp3')
  const ogg = path.join(dir, 'reply.ogg')
  try {
    await voiceEngines.synthesize(spoken, mp3, { ...engineOpts, voice: engineOpts.voice || config.TITO_VOICE, rate: engineOpts.rate || config.TITO_VOICE_RATE })
    await voiceEngines.toVoiceNote(mp3, ogg, engineOpts)
    const buffer = await fs.promises.readFile(ogg)
    if (!buffer.length) throw new VoiceError('TTS_EMPTY', 'The converted voice note was empty')
    return { buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, spokenChars: spoken.length }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
