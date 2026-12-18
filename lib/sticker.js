// Make WhatsApp stickers from images/videos, and read stickers back as images.
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import webpmux from 'node-webpmux'

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args])
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('error', () => reject(new Error('ffmpeg is not installed on this computer/host')))
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || 'ffmpeg failed'))))
  })
}

async function tmp(ext) {
  return path.join(os.tmpdir(), `shadow_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`)
}

// WhatsApp reads the pack name and author from EXIF data inside the webp
export async function addExif(webp, pack, author) {
  const img = new webpmux.Image()
  await img.load(webp)
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': 'shadow-' + Date.now(),
    'sticker-pack-name': pack,
    'sticker-pack-publisher': author,
    emojis: ['🖤'],
  }), 'utf8')
  const head = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
  const exif = Buffer.concat([head, json])
  exif.writeUIntLE(json.length, 14, 4)
  img.exif = exif
  return img.save(null)
}

export async function imageToSticker(buf, { pack, author, crop = false }) {
  const webp = await sharp(buf, { animated: false })
    .resize(512, 512, { fit: crop ? 'cover' : 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 80 })
    .toBuffer()
  return addExif(webp, pack, author)
}

export async function videoToSticker(buf, { pack, author, crop = false }) {
  const input = await tmp('mp4')
  const output = await tmp('webp')
  await fs.writeFile(input, buf)
  const fit = crop
    ? 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512'
    : 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=0x00000000'
  try {
    // keep it short and small: WhatsApp rejects animated stickers that are too big
    for (const [q, fps, secs] of [[60, 15, 8], [40, 12, 6], [25, 10, 5]]) {
      await ffmpeg(['-i', input, '-t', String(secs), '-vf', `fps=${fps},${fit}`, '-vcodec', 'libwebp', '-loop', '0', '-an', '-q:v', String(q), '-preset', 'default', output])
      const out = await fs.readFile(output)
      if (out.length < 900 * 1024) return addExif(out, pack, author)
    }
    throw new Error('That video is too long or detailed for a sticker. Try a shorter clip.')
  } finally {
    fs.unlink(input).catch(() => {}); fs.unlink(output).catch(() => {})
  }
}

export async function stickerToImage(buf) {
  return sharp(buf, { animated: false }).png().toBuffer()
}

/**
 * Turn a sticker back into a short MP4 video. Animated stickers keep their frames; a
 * still sticker becomes a 2-second clip. Needs FFmpeg (like video stickers).
 */
export async function stickerToVideo(buf) {
  const meta = await sharp(buf, { animated: true }).metadata()
  const animated = (meta.pages || 1) > 1
  const input = await tmp(animated ? 'webp' : 'png')
  const output = await tmp('mp4')
  try {
    // a still sticker has only one frame: loop it so WhatsApp gets a real video
    if (animated) await fs.writeFile(input, buf)
    else await fs.writeFile(input, await sharp(buf, { animated: false }).png().toBuffer())
    await ffmpeg([
      ...(animated ? ['-i', input] : ['-loop', '1', '-t', '2', '-i', input]),
      // H.264 needs even dimensions; 15 fps keeps the file small
      '-vf', 'fps=15,scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', output,
    ])
    return await fs.readFile(output)
  } finally {
    fs.unlink(input).catch(() => {}); fs.unlink(output).catch(() => {})
  }
}
