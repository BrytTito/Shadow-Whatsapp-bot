// Shadow settings. Values come from config.env (or the host's environment variables).
import fs from 'node:fs'

if (fs.existsSync('config.env')) process.loadEnvFile('config.env')

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean)
const int = (value, fallback, min, max) => {
  const n = Number(value)
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}
const botName = process.env.BOT_NAME || 'Shadow'
const aiName = process.env.AI_NAME || 'Tito'
const rawTriggers = process.env.AI_GROUP_TRIGGERS
const groupTriggers = rawTriggers === undefined
  ? ['/ask', botName, aiName]
  : rawTriggers.trim().toLowerCase() === 'off'
    ? []
    : list(rawTriggers)

export default {
  BOT_NAME: botName,
  PREFIX: process.env.PREFIX || '.',
  // your number(s) in international format, no + (e.g. 233501234567). Comma-separate several.
  OWNER_NUMBER: list(process.env.OWNER_NUMBER).map((n) => n.replace(/\D/g, '')),
  OWNER_NAME: process.env.OWNER_NAME || 'Shadow Owner',
  // public = everyone can use commands, private = only the owner
  MODE: (process.env.MODE || 'public').toLowerCase(),
  // when 'on', only numbers linked to Shadow and owners can use commands (everyone else ignored)
  CONNECTED_ONLY: (process.env.CONNECTED_ONLY || 'off').toLowerCase(),
  // set this to link with a pairing code instead of scanning a QR (the bot's own number)
  PAIR_NUMBER: (process.env.PAIR_NUMBER || '').replace(/\D/g, ''),
  STICKER_PACK: process.env.STICKER_PACK || 'Shadow',
  STICKER_AUTHOR: process.env.STICKER_AUTHOR || 'Shadow Bot',
  WARN_LIMIT: Number(process.env.WARN_LIMIT || 3),
  // free key from https://aistudio.google.com/apikey
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  AI_MODEL: process.env.AI_MODEL || 'gemini-3.5-flash-lite',
  // what the AI assistant calls itself (separate from the bot's own BOT_NAME)
  AI_NAME: aiName,
  // who other people are told to ask before they can switch AI auto-reply on
  AI_GATEKEEPER: process.env.AI_GATEKEEPER || 'Goddess Amanda',
  // how long auto-reply waits before answering, so it feels human and not instant (seconds)
  AUTOREPLY_DELAY: Number(process.env.AUTOREPLY_DELAY) || 15,
  // group chats need a trigger before the assistant answers. Comma-separated names or
  // commands (default: /ask, BOT_NAME, AI_NAME). Mentions and replies to the bot also count.
  // Set to "off" to allow only mentions/replies (and the .ask command).
  AI_GROUP_TRIGGERS: groupTriggers,
  // number of recent user+assistant exchanges kept per chat (0 = no memory), max 50
  AI_HISTORY_LIMIT: int(process.env.AI_HISTORY_LIMIT, 8, 0, 50),
  // longest incoming text sent to Gemini, in characters
  AI_MAX_INPUT: int(process.env.AI_MAX_INPUT, 1500, 100, 8000),
  // per-chat pacing: wait this long between replies and allow at most AI_RATE_LIMIT
  // assistant requests per AI_RATE_WINDOW_SECONDS (0 cooldown = no pause)
  AI_COOLDOWN_SECONDS: int(process.env.AI_COOLDOWN_SECONDS, 5, 0, 300),
  AI_RATE_LIMIT: int(process.env.AI_RATE_LIMIT, 10, 1, 100),
  AI_RATE_WINDOW_SECONDS: int(process.env.AI_RATE_WINDOW_SECONDS, 60, 5, 3600),
  // stop waiting for a Gemini request after this many seconds
  AI_TIMEOUT_SECONDS: int(process.env.AI_TIMEOUT_SECONDS, 45, 5, 180),
  // biggest voice note/audio file sent to Gemini for transcription, in MB (max 15)
  AI_AUDIO_MAX_MB: int(process.env.AI_AUDIO_MAX_MB, 15, 1, 15),
  // free Edge TTS voice for spoken replies. Set TITO_VOICE=off to disable voice replies.
  TITO_VOICE: process.env.TITO_VOICE || 'en-NG-AbeoNeural',
  TITO_VOICE_RATE: process.env.TITO_VOICE_RATE || '+8%',
  // longest answer spoken in a voice note (longer answers fall back to text)
  TITO_VOICE_MAX_CHARS: int(process.env.TITO_VOICE_MAX_CHARS, 600, 100, 2000),
  // FFmpeg binary used to convert TTS audio into WhatsApp OGG/Opus voice notes
  FFMPEG_PATH: process.env.FFMPEG_PATH || 'ffmpeg',
  // .imagine uses free picture services by default. Google has no free image models, so only
  // set this (e.g. gemini-3.1-flash-image) if your Gemini key has billing turned on.
  AI_IMAGE_MODEL: process.env.AI_IMAGE_MODEL || '',
  // biggest file .download will fetch, in MB
  DOWNLOAD_MAX_MB: Math.min(100, Math.max(1, Number(process.env.DOWNLOAD_MAX_MB) || 40)),
  // free Cloudflare account for .imagine (dash.cloudflare.com > Workers AI > Use REST API)
  CLOUDFLARE_ACCOUNT_ID: (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim(),
  CLOUDFLARE_API_TOKEN: (process.env.CLOUDFLARE_API_TOKEN || '').trim(),
  TIMEZONE: process.env.TZ || 'Africa/Accra',
  // web port so free hosts see the bot as "running" (and for uptime pings)
  PORT: Number(process.env.PORT || 0),
  // picture sent with the menu (when this file is missing, media/default-menu.jpg is used)
  MENU_IMAGE: process.env.MENU_IMAGE || 'media/menu.jpg',
  SESSION_DIR: process.env.SESSION_DIR || 'session',
  DATA_FILE: process.env.DATA_FILE || 'data/database.json',
  // 'web' (default) or 'android'. WhatsApp withholds view-once media from web-style
  // linked devices; an Android-style companion still receives it (experimental).
  // Set this BEFORE linking; changing it needs a fresh link: delete session/ (and
  // sessions/<number> for paired numbers) and link again.
  DEVICE: (process.env.DEVICE || 'web').toLowerCase(),
  // disk cache: saved view-once media is deleted automatically once it is older than
  // CACHE_MAX_AGE_DAYS or the folder grows past CACHE_MAX_MB. When the drive is at least
  // CACHE_CLEAN_AT_PERCENT full (or free space drops below CACHE_MIN_FREE_MB) Shadow
  // deletes its saved media, dead session folders and old log lines until there is room.
  // CACHE_MAX_MB=0 turns off the size limit (age still applies).
  CACHE_MAX_MB: Number(process.env.CACHE_MAX_MB || 200),
  CACHE_MAX_AGE_DAYS: Number(process.env.CACHE_MAX_AGE_DAYS || 30),
  CACHE_CLEAN_AT_PERCENT: Number(process.env.CACHE_CLEAN_AT_PERCENT || 99),
  CACHE_MIN_FREE_MB: Number(process.env.CACHE_MIN_FREE_MB || 300),
  // kept log file size; older lines are trimmed when Shadow starts
  LOG_MAX_MB: Number(process.env.LOG_MAX_MB || 5),
  // cloud archive (rclone). Example: CLOUD_REMOTE=gdrive:Shadow
  // Empty = off: everything stays on this computer.
  // Mega login for hosts where rclone was never set up by hand (Bot-Hosting and other
  // Linux panels). With both filled in, Shadow logs rclone in to Mega by itself and
  // CLOUD_REMOTE defaults to mega:Shadow. Turn two-factor OFF on the Mega account.
  MEGA_EMAIL: (process.env.MEGA_EMAIL || '').trim(),
  MEGA_PASSWORD: process.env.MEGA_PASSWORD || '',
  CLOUD_REMOTE: (process.env.CLOUD_REMOTE || (process.env.MEGA_EMAIL && process.env.MEGA_PASSWORD ? 'mega:Shadow' : '')).trim(),
  // download rclone automatically on Linux/macOS when cloud is on but rclone is missing
  RCLONE_AUTO_INSTALL: (process.env.RCLONE_AUTO_INSTALL || 'on').toLowerCase() !== 'off',
  // keep local copies this many days after a verified cloud upload (0 = move immediately)
  CLOUD_KEEP_DAYS: Math.max(0, Number(process.env.CLOUD_KEEP_DAYS ?? 7) || 0),
}
