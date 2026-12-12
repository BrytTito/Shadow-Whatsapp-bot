# 🖤 Shadow — WhatsApp Bot

Your own WhatsApp bot, built from scratch on the open-source [Baileys](https://github.com/WhiskeySockets/Baileys) library.
Every line is readable, and it only talks to WhatsApp (plus Google Gemini if you turn on AI). No outside session sites.

## Commands (56)

| Category | Commands |
|---|---|
| General | menu / help, ping, alive, owner |
| Owner | mode, addsudo, delsudo, sudolist, antidelete (on/chat/off) |
| Multi-user | pair, unpair, sessions |
| System | update (check GitHub), update now (install + restart), reboot |
| Group | kick, add, promote, demote, tagall, hidetag, close, open, link, revoke, setname, setdesc, ginfo, admins, leave |
| Protection | antilink (off/delete/warn/kick), warn, resetwarn, warns, welcome, goodbye, setwelcome, setgoodbye |
| Media | sticker (image/GIF/video, `crop`, `pack | author`), take, toimg, vv, antivv (p/g/off — revealed media is also saved in `saved/viewonce/`) |
| Tools | afk, filter, stop, del, poll, jid |
| AI | ai (also reads photos), aireset |
| Fun | fancy, flip, dice, 8ball, truth, dare |

Type `.menu` in WhatsApp for the full list, `.help kick` for one command.

## Run it on your PC

1. Install **Node.js 20.12 or newer** and **FFmpeg** (only needed for video stickers):
   `winget install OpenJS.NodeJS.LTS` and `winget install Gyan.FFmpeg`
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

`npm test` runs 36 offline checks with a fake WhatsApp connection (no phone needed).

## View-once (`.vv` and `antivv`)

Since a WhatsApp change in November 2026, view-once photos/videos/voice notes are **not
delivered to web-style linked devices** (what Shadow looks like by default). WhatsApp sends
only an empty placeholder, and its "resend from phone" request is ignored for this type.
This is a server-side decision — no code can recover a placeholder.

The one path that still receives the media is linking the bot as an **Android** companion:

1. Put `DEVICE=android` in `config.env`.
2. Stop Shadow.
3. Delete the `session` folder (and `sessions/<number>` for every number added with `.pair`).
4. Start Shadow again and link it with the QR code or pairing code.

Then view-once media arrives normally, is saved in `saved/viewonce/`, and `.vv` / `antivv`
work. If WhatsApp only sends a placeholder, `.vv` now says so instead of failing silently.

This is experimental: it needs a fresh link, WhatsApp can close the path at any time, and
WhatsApp **Business** primary accounts may refuse to link as Android. If it refuses, link
back with `DEVICE=web` — everything except view-once still works.

## Safety

- Use a spare number. WhatsApp can ban numbers used by unofficial bots, especially for spam.
- Never share your `session` folder or `config.env` — anyone with the session can use that WhatsApp.
- `vv` (view-once) is owner-only and sends the media to your own chat.
- View-once media is downloaded and kept in `saved/viewonce/` (with `index.json`) as soon as it
  arrives, so `vv` still works after a restart or once the original download link expires.
  Delete that folder to clear the copies.
