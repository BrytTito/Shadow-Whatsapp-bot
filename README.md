# 🖤 Shadow — WhatsApp Bot

Your own WhatsApp bot, built from scratch on the open-source [Baileys](https://github.com/WhiskeySockets/Baileys) library.
Every line is readable, and it only talks to WhatsApp (plus Google Gemini if you turn on AI, and Microsoft Edge's free text-to-speech when spoken replies are on). No outside session sites.

## Commands (65)

| Category | Commands |
|---|---|
| General | menu / help, ping |
| Owner | mode, addsudo, delsudo, sudolist, allowai, antidelete (on/chat/off), stats, backup, restore, broadcast, message, autowatch, autolike, autosave, cloud (now / test) |
| Multi-user | pair, unpair, sessions |
| System | update (check GitHub), update now (install + restart), reboot |
| Group | kick, add, promote, demote, hidetag, close, open, ginfo, ban, unban, banlist, rules, setrules, report, leave |
| Protection | antilink (off/delete/warn/kick), antiflood, antitag, warn, resetwarn, warnlimit, warns, welcome, setwelcome |
| Media | sticker (image/GIF/video, `crop`, `pack | author`), toimg, vv, autovv / antivv (p/g/off, `skip` / `unskip` / `skipped` to leave single chats out: nothing from a skipped chat is saved or uploaded — revealed media is also saved in `saved/viewonce/`), fetch (each connected number pulls its own saved view-once from the server + cloud, privately), storage / vault (main number: view-once, or `deleted` for deleted messages, sent to you privately) |
| AI | ai (also reads photos; `/ask`), transcribe, train, summarise, autoreply, tito, reset, voice, say, imagine |

Type `.menu` in WhatsApp for the full list, `.help kick` for one command. `/help`, `/reset`, `/voice on|off` and `/ask` work with a slash even when `PREFIX` is not `/`.

## Run it on your PC

1. Install **Node.js 20.12 or newer** and **FFmpeg** (needed for video stickers and spoken
   voice replies): `winget install OpenJS.NodeJS.LTS` and `winget install Gyan.FFmpeg`
2. In this folder: `npm install`
3. Copy `config.env.example` to `config.env` and fill it in (at least `OWNER_NUMBER`).
4. `npm start`
5. Link the bot's WhatsApp (use a **spare number**):
   - **QR:** scan the code shown in the terminal — WhatsApp › Linked devices › Link a device.
   - **Pairing code:** put the bot's number in `PAIR_NUMBER`, start again, and enter the code under
     Linked devices › Link a device › *Link with phone number instead*.

The login is saved in the `session` folder. Delete that folder to link a different number.
Settings (welcome messages, warnings, filters…) are saved in `data/database.json`.

## Multi-user: run Shadow on more numbers

From the main owner's WhatsApp, send `.pair 233XXXXXXXXX`. Shadow replies with a pairing code; the
other person enters it on their phone (Linked devices › Link a device › Link with phone number instead).
Their number then runs Shadow too — with its own settings, in private mode, and that person as its owner.

- `.sessions` lists every number and its status
- `.unpair 233XXXXXXXXX` disconnects and logs out a number

Paired logins live in `sessions/<number>` and are restarted automatically. Each number uses roughly
50–100 MB of RAM. Only pair people who agree: Shadow can read and send messages on their account.

### If pairing fails

- Use the full international number, no `+` and no leading `0` (`0241…` becomes `233241…`).
- The number must have WhatsApp and must not already be linked to Shadow.
- WhatsApp answers `bad-request` when codes are requested too quickly. Shadow now allows one
  attempt per number at a time and waits 45 seconds after a refusal. If `.pair` says to wait,
  do — retrying immediately is what gets the number temporarily rate-limited.
- Turn off any VPN on the phone and on the computer, then try again after a minute.

## Automatic disk cleanup

Shadow keeps copies of view-once media (`saved/viewonce/`) and a log (`logs/shadow.log`). It also
keeps the WhatsApp login under `session/` and `sessions/<number>/`: `creds.json` plus `keys.log`,
which holds all of that number's encryption keys. (Older versions wrote one tiny file per key, which
could use up every file slot on a host and cause `ENOSPC` with plenty of space free. Those files are
moved into `keys.log` at the next start, without linking again.) Never delete `keys.log` by hand.

Shadow handles this automatically — no command needed:

| When | What it does |
| --- | --- |
| At start | uploads anything the cloud archive is still missing (when `CLOUD_REMOTE` is set), trims the log, deletes media older than `CACHE_MAX_AGE_DAYS` or above `CACHE_MAX_MB`, removes temp files and session folders of numbers that are no longer linked |
| Every 6 hours | runs that same full pass |
| Every minute | checks the disk; at **99% full** (or free space below `CACHE_MIN_FREE_MB`) it tries one last upload, then deletes **all** local saved view-once/deleted media, trims the log and clears dead session folders until there is room |
| On `ENOSPC` | frees space immediately, retries the failed credential write once, and keeps the bot connected instead of crashing |

The defaults are in `config.env.example`: `CACHE_MAX_MB=200`, `CACHE_MAX_AGE_DAYS=30`,
`CACHE_CLEAN_AT_PERCENT=99`, `CACHE_MIN_FREE_MB=300`, `LOG_MAX_MB=5`. Files that are less than an
hour old are never treated as leftovers, so a media download or a pairing in progress is not touched.

## Cloud archive (optional)

With a cloud remote set, Shadow uploads every saved view-once photo/video and every deleted
message as soon as it is kept, and `.storage` pulls the media back even after the local copy is
gone. At 99% full the archive is uploaded once more before anything is deleted, so media is no
longer lost to a full disk.

It uses [rclone](https://rclone.org), which does the actual upload/download; Shadow only calls it.
The bot code is provider-agnostic — Google Drive, Mega, OneDrive, Backblaze B2 and anything else
rclone supports work the same way.

```ini
# example: Mega (20 GB free), after "rclone config" created a remote called "mega"
CLOUD_REMOTE=mega:Shadow
# keep local copies this many days after a verified upload (0 = move immediately)
CLOUD_KEEP_DAYS=7
```

Setup, once:

1. Install rclone (`winget install Rclone.Rclone`, or the portable `rclone.exe`).
2. Create the remote: `rclone config` → new remote → pick the provider → sign in.
   - **Google Drive** signs in through the browser. Since 2026 Google no longer accepts rclone's
     shared login, so you must create your own free OAuth client ("Desktop app") in the Google
     Cloud console and give its `client_id`/`client_secret` to the remote.
   - **Mega** just asks for your email and password (plus a 2FA code if the account has one).
3. Put `CLOUD_REMOTE=<remote>:Shadow` in `config.env` and restart.

On Windows, `tools\setup-mega.cmd` does the Mega login for you: it hides the password,
stores it scrambled in `%APPDATA%\rclone\rclone.conf`, and checks the connection before it
finishes. The rclone program, that login file and `config.env` are never part of this
repository — only the small setup script is.

**Hosting panel (Bot-Hosting etc.)?** No rclone setup needed: add `MEGA_EMAIL` and
`MEGA_PASSWORD` to the panel's environment variables (two-factor OFF on the Mega account) and
restart. Shadow then talks to Mega directly through the small megajs library (no rclone,
which does not fit on small hosts); `CLOUD_REMOTE` defaults to `mega:Shadow`.

Upload first, send second: auto view-once, `.vv` and antidelete wait until the media is in the
cloud before sending it (up to 2 minutes; if the cloud is down it is still sent and the caption
says so). `.storage` lists the cloud archive too, so it also sends files uploaded from another
computer. It is for view-once media only: `.storage all` sends all of it, `.storage deleted` sends deleted messages instead. `.storage clear` permanently wipes the WHOLE Mega account (every file and folder, not only
Shadow's, Rubbish Bin included) and the saved media on the server (deleted text messages are kept); it asks you to send `.storage clear confirm`
within a minute first.

Commands: `.cloud` shows the state, `.cloud now` uploads everything immediately and `.cloud test`
checks the login. Every connected number can pull its own saved view-once media back with
`.fetch` (or `.fetch 20` / `.fetch all`): it only ever sees the account of the number running it,
including cloud files uploaded from another computer, and sends them privately to the requester.
A paired number never sees the main number's media or another pair's. Files land in
`<remote>:Shadow/viewonce/<account>/` and
`<remote>:Shadow/deleted/<account>/`, with the message details kept in the local `index.json`.

Uploads are only marked done after rclone exits successfully. Cleanup removes the local copy after
`CLOUD_KEEP_DAYS` days (or during the 99%/`ENOSPC` emergency, after a 60-second upload attempt).
If the login breaks, uploads pause and retry with a growing delay instead of hammering Google/Mega;
`.cloud test` clears the pause.

Watch the free space on the cloud: a 15 GB Drive or 20 GB Mega fills quickly with videos. When it
is full the uploads fail, and Shadow keeps retrying — it never deletes a file that has no cloud copy.

## Updating

Send `.update` to see if GitHub has newer code, and `.update now` to download it and restart.
Your `config.env`, logins (`session`, `sessions`), `data` and `logs` are never touched.
Start Shadow with `start-shadow.bat` so `.reboot` and `.update now` can restart it.

## Adding your own command

Make a file in `plugins/`, for example `plugins/hello.js`:

```js
export const commands = [
  { name: 'hello', category: 'fun', desc: 'Say hello', run: (ctx) => ctx.reply(`Hello ${ctx.pushName}!`) },
]
```

Restart and `.hello` works. Options: `group: true`, `admin: true`, `botAdmin: true`, `owner: true`.

## Tests

`npm test` runs the offline checks with a fake WhatsApp connection (no phone needed). Gemini,
Edge TTS and FFmpeg are mocked in the AI/voice tests, so the suite needs no network or API key.
Three extra sticker checks run automatically when FFmpeg is installed.

## View-once (`.vv` and `antivv`)

Since a WhatsApp change in November 2026, view-once photos/videos/voice notes are **not
delivered to web-style linked devices** (what Shadow looks like by default). WhatsApp sends
only an empty placeholder, and its "resend from phone" request is ignored for this type.
This is a server-side decision — no code can recover a placeholder.

The path that still receives the media is linking the bot as an **Android** companion. Choose
that **before** linking: WhatsApp records what kind of device a companion is when it is paired,
so a link made as web stays web even if the style is changed later.

1. Put `DEVICE=android` in `config.env`.
2. Stop Shadow.
3. Delete the `session` folder (and `sessions/<number>` for every number added with `.pair`).
   Any link made before this fix (or with `DEVICE=web`) is web-class and has to be replaced.
4. Start Shadow again and link it with the QR code or pairing code.

Shadow now pairs **and** logs in with an Android identity. That needs a small local patch to
Baileys (`tools/patch-baileys.mjs`, applied automatically by `npm install` and again when
Shadow starts). In WhatsApp > Linked devices the bot should show as **Chrome (Android)**. If
the old browser/computer entry is still there, unlink it on the phone, delete the session
folder and link again.

Then view-once media arrives normally, is saved in `saved/viewonce/`, and `.vv` / `antivv`
work. If WhatsApp only sends a placeholder, `.vv` says so and `logs/shadow.log` records it.

This is experimental: it needs a fresh link, WhatsApp can close the path at any time, and
WhatsApp **Business** primary accounts may refuse to link as Android. If it refuses, link
back with `DEVICE=web` - everything except view-once still works.

## Group moderation

- `.ban` keeps someone out: they are removed now, and again automatically if they rejoin.
  `.banlist` shows who is banned and `.unban` lets them back in.
- `.antiflood 8 10` warns anyone sending more than 8 messages in 10 seconds.
- `.antitag warn 8` stops mass mentions (default limit 10). Both accept
  `off | delete | warn | kick`.
- `.warnlimit 3` sets how many warnings this group allows before a removal (the default is
  `WARN_LIMIT` in `config.env`).
- `.setrules` saves the rules; every new member gets them in a private message. `.rules` shows them.
- `.report` (reply to a message) forwards it privately to the group admins and the owner.

## Backups and broadcasts

- `.backup` sends a zip of the `data/` folder. Reply to that zip with `.restore` to load it back.
  Shadow restarts itself, so run it with `start-shadow.bat` for the restart to happen.
- `.broadcast message` (or reply to a photo/video) sends to every group Shadow is in. Only the main
  owner can do this, and it pauses between groups. `.broadcast all | message` does the same.
- `.broadcast Group Name | message` posts once in that group and quietly notifies every member. It
  works for admins of that group and the main owner. Private mode and connected-only still apply.
- `.autosave on` works for every connected number, not only the main one. It sends you a private copy of every new status that number can see. Each linked
  number has its own switch. Copies go to the chat only, nothing is stored on the server.
- `.message text` (or reply to a photo/video) sends a private message to every linked number. Main owner only.

## AI auto-reply (Tito)

Tito answers normal messages (never commands) in chats where auto-reply is on, and keeps a
short memory of each chat. In a **private chat**, people the owner approved with
`.allowai` can start it themselves with `.tito`, or the owner can turn it on with
`.autoreply on`. In **groups**, only the owner can switch it on, and Tito only answers when
triggered — see below.

- `.tito` — private chat only: start talking to Tito here. `.tito off` stops it, and
  `.tito <question>` asks one question without switching auto-reply on.
- `.allowai 233XXXXXXXXX` — owner approves someone to use auto-reply in their private chat (tagging or replying also works).
- Someone running Shadow on **their own paired number** also needs `.allowai`. Once approved, they send
  `.autoreply on` in their own chat (message yourself) and Tito answers every private message they get.
  Only the main owner can use `.allowai`; a paired number cannot approve itself.
- `.allowai del 233XXXXXXXXX` — remove their access; replies stop at once. `.allowai` lists everyone approved.
- `.autoreply on` / `.autoreply off` — reply with Tito in **this chat** (group or private).
  The owner can always do this. An approved person can do it in their own private chat.
- `.autoreply dms on` — owner only: answer **every** private chat, even ones never enabled.
- `.autoreply all off` — owner only: global kill switch; `.autoreply all on` resumes.
- `.autoreply` — show the current state.
- `/reset` (or `.reset`) — clear Tito's recent conversation memory for this chat.
- `/voice on` / `/voice off` (or `.voice`) — answer incoming voice notes with a spoken voice
  note in this chat (default on). `/voice` alone shows the current setting.
- `.say text` — owner only: test spoken replies with a short voice note.
- `/ask question` (or `.ai` / `.ask`) — ask one question directly; reply to a photo to ask about it.

**Groups — triggers.** Once auto-reply is on in a group, Tito stays quiet unless the message:

- @mentions the bot or replies to one of its messages, or
- contains one of `AI_GROUP_TRIGGERS` (default: `/ask`, `BOT_NAME`, `AI_NAME`). A name at the
  start of the message is stripped before the question is sent, and a message starting with
  `/ask ...` is answered directly.

Normal private chats need no trigger. The assistant only answers text messages and voice notes;
stickers, images and other media without text are ignored.

**Voice notes.** An incoming voice note or audio file is downloaded, checked (size limit
`AI_AUDIO_MAX_MB`, max 15 MB; audio types only) and transcribed with Gemini. The transcript goes
to the assistant like a normal message. When voice replies are on for the chat, the answer is
spoken through Microsoft Edge's free text-to-speech service (no extra key) and sent as a
WhatsApp OGG/Opus voice note; `/voice off` turns that off per chat and `TITO_VOICE=off` disables
it everywhere. If transcription fails or the note is silent, Tito replies with a short
explanation. If text-to-speech or FFmpeg fails, or the answer is longer than
`TITO_VOICE_MAX_CHARS`, the answer is sent as text instead (never cut off). Text messages
always get text replies. `.transcribe` (reply to a voice note) gives the transcript on its own.

Anyone who tries to switch auto-reply on without approval is told:
`🔒 Sorry, ask Goddess Amanda for permission or contact boss Tito.`
The names come from `AI_GATEKEEPER` and `AI_NAME` in `config.env`.

**Limits and safety.** One reply per chat every `AI_COOLDOWN_SECONDS` (default 5 s), at most
`AI_RATE_LIMIT` requests per `AI_RATE_WINDOW_SECONDS` (default 10 per minute), no parallel calls
in the same chat, duplicate deliveries ignored, and its own messages never answered. Links are
left to `antilink`, and fixed filters win. Answers are split into up to 8 messages of at most
3,500 characters. Gemini errors (bad key, rate limit, empty or blocked reply, timeout) produce a
short friendly message instead of a crash, and failed turns are not saved to memory. Incoming
text is capped at `AI_MAX_INPUT` characters. It needs `GEMINI_API_KEY`; without a key normal
chat stays quiet, while voice notes and `.transcribe` / `.ai` say that `GEMINI_API_KEY` is
missing. Private message bodies, transcripts and keys are never logged. Voice synthesis needs
FFmpeg on PATH (or `FFMPEG_PATH`).

## Downloads

Reply to a message that has a link with `.download` (or type `.download <link>`) to get its video or
photos: YouTube, TikTok, Instagram, Facebook, Snapchat, X, Threads, Pinterest, Reddit and more.

- Videos use [yt-dlp](https://github.com/yt-dlp/yt-dlp). Shadow installs the official release in `tools/bin`
  the first time and updates it weekly. Photos are read from the post's public page.
- Files go to the cloud folder `downloads/` first (when the cloud is on), then to the chat, and are then
  deleted from the server. They are not part of `.storage`.
- Private posts and posts that need a login do not work. YouTube and Instagram often block hosting servers.
- `DOWNLOAD_MAX_MB` sets the size limit (40 by default). Only download what you are allowed to use.

## Image generation

`.imagine a lion wearing sunglasses` makes a picture and sends it back, for free.

1. Make a free account at dash.cloudflare.com, open **Workers AI**, choose **Use REST API**, then create
   a Workers AI API token and copy it with the Account ID.
2. Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in `config.env` (or the host's variables) and restart.

The free plan has a daily allowance. When it runs out, or with no Cloudflare account, Shadow uses AI Horde
(slower). The prompt is sent to those services, so do not put private details in it. If your Gemini key
has billing on, set `AI_IMAGE_MODEL` (e.g. `gemini-3.1-flash-image`) to use Gemini first.

## Safety

- Use a spare number. WhatsApp can ban numbers used by unofficial bots, especially for spam.
- `.broadcast` to every group is owner-only but it is still mass messaging — use it rarely.
- Never share your `session` folder or `config.env` — anyone with the session can use that WhatsApp.
- `vv` (view-once) is owner-only and sends the media to your own chat.
- View-once media is downloaded and kept in `saved/viewonce/` (with `index.json`) as soon as it
  arrives, so `vv` still works after a restart or once the original download link expires.
  It is deleted automatically by the rules above; delete that folder to clear the copies now.
- Messages someone deletes for everyone are kept in `saved/deleted/` (text in `index.json`,
  media as files) and can be sent back with `.storage deleted`. Both go
  always to your own chat, never into the group it was run in. Deleted-message copies also follow
  the cleanup/cloud rules.
