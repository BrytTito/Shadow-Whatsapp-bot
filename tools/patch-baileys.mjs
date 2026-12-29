// Shadow keeps "baileys" pinned and applies a few small local patches to node_modules/baileys.
//
// Why: since WhatsApp's November 2026 change, view-once media is only delivered to linked
// devices that paired as an Android companion. Stock Baileys 7.2.0 (and 7.3.1) has three bugs
// that break Android pairing/login:
//   1. getCompanionWebClientType() reads ['Chrome', 'Android', '15'] as OTHER_WEB_CLIENT (9)
//      instead of CHROME (1), and WhatsApp rejects pairing codes with bad-request.
//   2. sendCompanionHello() / getPairingCodePlatform() sends the display name reversed
//      ("Android (Chrome)" instead of "Chrome (Android)").
//   3. getUserAgent() always reports device: 'Desktop', even for an Android browser tuple.
//
// Runs automatically from package.json "postinstall" and again at the top of index.js (for
// hosts that install with --ignore-scripts). Safe to run any number of times: every change
// carries the "shadow-patch" marker and is skipped once applied.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const PATCHES = [
  {
    file: 'lib/Utils/companion-reg-client-utils.js',
    edits: [
      {
        name: 'Android companion id (Chrome -> CHROME, not OTHER_WEB_CLIENT)',
        old: `export const getCompanionWebClientType = ([os, browserName]) => {
    if (browserName === 'Desktop') {
        return os === 'Windows' ? CompanionWebClientType.UWP : CompanionWebClientType.ELECTRON;
    }
    return BROWSER_TO_COMPANION_WEB_CLIENT[browserName] || CompanionWebClientType.OTHER_WEB_CLIENT;
};`,
        next: `export const getCompanionWebClientType = ([os, browserName]) => {
    // shadow-patch: Android tuples are browser-first (['Chrome', 'Android', '15'])
    const isAndroid = browserName.toLocaleLowerCase().includes('android');
    const name = isAndroid ? os : browserName;
    if (name === 'Desktop') {
        return os === 'Windows' ? CompanionWebClientType.UWP : CompanionWebClientType.ELECTRON;
    }
    return BROWSER_TO_COMPANION_WEB_CLIENT[name] || CompanionWebClientType.OTHER_WEB_CLIENT;
};`,
      },
      {
        name: 'Android pairing display "Chrome (Android)" (7.3.x)',
        optional: true,
        old: `    if (browserName.toLowerCase().includes('android')) {
        return { id: getCompanionPlatformId(browser), display: \`\${browserName} (\${os})\` };
    }`,
        next: `    if (browserName.toLowerCase().includes('android')) {
        // shadow-patch: Android tuples are browser-first -> display "Chrome (Android)"
        const androidBrowser = BROWSER_TO_COMPANION_WEB_CLIENT[os] ? os : browserName;
        const androidOs = androidBrowser === os ? browserName : os;
        return { id: getCompanionPlatformId(browser), display: \`\${androidBrowser} (\${androidOs})\` };
    }`,
      },
    ],
  },
  {
    file: 'lib/Utils/validate-connection.js',
    edits: [
      {
        name: 'UserAgent device "Android" for Android companions',
        old: `const getUserAgent = (config) => {
    return {
        appVersion: {
            primary: config.version[0],
            secondary: config.version[1],
            tertiary: config.version[2]
        },
        platform: config.browser[1].toLocaleLowerCase().includes('android')
            ? proto.ClientPayload.UserAgent.Platform.ANDROID
            : proto.ClientPayload.UserAgent.Platform.WEB,
        releaseChannel: proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,
        osVersion: '0.1',
        device: 'Desktop',`,
        next: `const getUserAgent = (config) => {
    // shadow-patch: Android companions must identify as Android, not Desktop
    const isAndroid = config.browser[1].toLocaleLowerCase().includes('android');
    return {
        appVersion: {
            primary: config.version[0],
            secondary: config.version[1],
            tertiary: config.version[2]
        },
        platform: isAndroid
            ? proto.ClientPayload.UserAgent.Platform.ANDROID
            : proto.ClientPayload.UserAgent.Platform.WEB,
        releaseChannel: proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,
        osVersion: '0.1',
        device: isAndroid ? 'Android' : 'Desktop',`,
      },
    ],
  },
  {
    file: 'lib/Socket/socket.js',
    edits: [
      {
        name: 'companion_platform_display "Chrome (Android)" (7.2.x)',
        optional: true,
        old: `                    {
                        tag: 'companion_platform_display',
                        attrs: {},
                        content: \`\${browser[1]} (\${browser[0]})\`
                    },`,
        next: `                    {
                        tag: 'companion_platform_display',
                        attrs: {},
                        // shadow-patch: Android tuples are browser-first -> "Chrome (Android)"
                        content: browser[1].toLocaleLowerCase().includes('android') && ['Chrome', 'Edge', 'Firefox', 'IE', 'Opera', 'Safari'].includes(browser[0])
                            ? \`\${browser[0]} (\${browser[1]})\`
                            : \`\${browser[1]} (\${browser[0]})\`
                    },`,
      },
    ],
  },
]

/** Patch node_modules/baileys under `root`. Returns { version, patched, skipped, files }. */
export function applyPatch({ root = ROOT } = {}) {
  const dir = path.join(root, 'node_modules', 'baileys')
  const pkgFile = path.join(dir, 'package.json')
  if (!fs.existsSync(pkgFile)) throw new Error('baileys is not installed yet (node_modules/baileys is missing)')
  const version = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version
  const result = { version, patched: [], skipped: [], files: [] }

  for (const patch of PATCHES) {
    const file = path.join(dir, patch.file)
    if (!fs.existsSync(file)) {
      throw new Error(`baileys ${version} is missing ${patch.file}; update tools/patch-baileys.mjs`)
    }
    const original = fs.readFileSync(file, 'utf8')
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    let content = original
    let changed = false
    for (const edit of patch.edits) {
      const oldText = edit.old.replace(/\n/g, eol)
      const nextText = edit.next.replace(/\n/g, eol)
      if (content.includes(nextText)) {
        result.skipped.push(`${patch.file}: ${edit.name} (already patched)`)
        continue
      }
      if (!content.includes(oldText)) {
        if (edit.optional) {
          result.skipped.push(`${patch.file}: ${edit.name} (not in baileys ${version})`)
          continue
        }
        throw new Error(
          `baileys ${version}: could not find ${patch.file} code for "${edit.name}". ` +
          'This Baileys version needs an updated tools/patch-baileys.mjs',
        )
      }
      content = content.replace(oldText, () => nextText)
      changed = true
      result.patched.push(`${patch.file}: ${edit.name}`)
    }
    if (changed) {
      fs.writeFileSync(file, content)
      result.files.push(patch.file)
    }
  }
  return result
}

const direct = !!process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (direct) {
  try {
    const r = applyPatch()
    if (r.patched.length) console.log(`[baileys ${r.version}] Android companion patch applied (${r.patched.length} change(s))`)
    else console.log(`[baileys ${r.version}] Android companion patch already in place`)
  } catch (e) {
    console.error(`patch-baileys: ${e.message}`)
    process.exit(1)
  }
} else {
  // imported first by index.js, before anything loads Baileys
  try {
    const r = applyPatch()
    if (r.patched.length) console.log(`[baileys ${r.version}] Android companion patch applied (${r.patched.length} change(s))`)
  } catch (e) {
    console.warn(`[baileys] Android companion patch not applied: ${e.message}`)
  }
}
