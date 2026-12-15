// Mega without rclone: talks to Mega directly through the megajs library (about 1.5 MB,
// installed by npm with the rest of Shadow). Used when MEGA_EMAIL and MEGA_PASSWORD are
// set, so hosting panels with little disk space (Bot-Hosting) need no extra program.
//
// Paths look like rclone's: "mega:Shadow/viewonce/main/2026-…jpg". Everything after
// "mega:" is a folder path from the root of the Mega account.
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.js'

let storagePromise = null

async function storage() {
  if (!storagePromise) {
    storagePromise = (async () => {
      const { Storage } = await import('megajs')
      const s = new Storage({ email: config.MEGA_EMAIL, password: config.MEGA_PASSWORD, autologin: true, keepalive: false })
      await s.ready
      return s
    })()
    // a failed login must be retried next time, not cached forever
    storagePromise.catch(() => { storagePromise = null })
  }
  return storagePromise
}

/** Forget the session (after an error the next call logs in again). */
export function resetMega() {
  storagePromise = null
}

const partsOf = (remote) => String(remote || '').replace(/^[^:]*:/, '').split('/').map((p) => p.trim()).filter(Boolean)

const childNamed = (folder, name, dir) =>
  (folder.children || []).find((c) => c.name === name && !!c.directory === dir)

/** Walk to a folder; create missing ones when `create` is set. Null when it does not exist. */
async function folderAt(parts, create) {
  const s = await storage()
  let node = s.root
  for (const name of parts) {
    let next = childNamed(node, name, true)
    if (!next) {
      if (!create) return null
      next = await node.mkdir(name)
    }
    node = next
  }
  return node
}

/** Upload a local file into a remote folder; resolves to the remote file path. */
export async function megaUpload(localFile, remoteDir) {
  const parts = partsOf(remoteDir)
  const folder = await folderAt(parts, true)
  const name = path.basename(localFile)
  const data = fs.readFileSync(localFile)
  const old = childNamed(folder, name, false)
  if (old && old.size === data.length) return `mega:${[...parts, name].join('/')}`
  await folder.upload({ name, size: data.length }, data).complete
  return `mega:${[...parts, name].join('/')}`
}

/** Download a remote file into memory, or null when it is missing. */
export async function megaDownload(remoteFile) {
  const parts = partsOf(remoteFile)
  const name = parts.pop()
  const folder = await folderAt(parts, false)
  const file = folder && childNamed(folder, name, false)
  if (!file) return null
  return file.downloadBuffer({})
}

/** Files under a remote folder: [{ Path, Size, ModTime }]; Path is relative to it. */
export async function megaList(remoteDir, recursive = false) {
  const folder = await folderAt(partsOf(remoteDir), false)
  if (!folder) return []
  const out = []
  const walk = (node, prefix) => {
    for (const c of node.children || []) {
      const rel = prefix ? `${prefix}/${c.name}` : c.name
      if (c.directory) { if (recursive) walk(c, rel) }
      else out.push({ Path: rel, Size: c.size || 0, ModTime: new Date((c.timestamp || 0) * 1000).toISOString() })
    }
  }
  walk(folder, '')
  return out
}

/** Log in and list the top folders, for `.cloud test`. */
export async function megaTest(remoteDir) {
  resetMega()
  const folder = await folderAt(partsOf(remoteDir), true)
  return (folder.children || []).filter((c) => c.directory).map((c) => c.name)
}

/** Permanently delete a remote folder and everything in it; resolves to the file count. */
export async function megaDeleteFolder(remoteDir) {
  const folder = await folderAt(partsOf(remoteDir), false)
  if (!folder) return 0
  let files = 0
  const count = (n) => { for (const c of n.children || []) { if (c.directory) count(c); else files++ } }
  count(folder)
  await folder.delete(true)
  return files
}

const countFiles = (node) => (node?.children || []).reduce((n, c) => n + (c.directory ? countFiles(c) : 1), 0)

/** How many files the whole Mega account holds (Cloud Drive + Rubbish Bin). */
export async function megaCountAll() {
  const s = await storage()
  return countFiles(s.root) + countFiles(s.trash)
}

/**
 * `.storage clear`: permanently delete EVERYTHING in the Mega account — every file and
 * folder in the Cloud Drive (not only Shadow's) and the Rubbish Bin. Returns the file count.
 */
export async function megaWipeAccount() {
  resetMega() // fresh login so the file list is current
  const s = await storage()
  const removed = countFiles(s.root) + countFiles(s.trash)
  for (const top of [s.root, s.trash]) {
    for (const c of [...(top?.children || [])]) await c.delete(true)
  }
  return removed
}
