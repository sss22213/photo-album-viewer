import path from 'path'
import fs from 'fs'
import crypto from 'crypto'

// Shared foundation used by both the HTTP server (server/index.js) and the
// image indexer (server/indexer.js). Keeping these here avoids a circular
// import between the two modules.

// Allowed image extensions
export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tiff'])
export const THUMB_SIZE = 400

// Cache directory for manifest, thumbnails, index, and settings.
export const CACHE_DIR = path.resolve(process.cwd(), 'cache')
export const THUMB_CACHE_DIR = path.join(CACHE_DIR, 'thumbnails')
export const MANIFEST_CACHE_FILE = path.join(CACHE_DIR, 'manifest.json')
export const IMAGE_INDEX_FILE = path.join(CACHE_DIR, 'image-index.json')
export const HOME_RANDOM_FILE = path.join(CACHE_DIR, 'home-random.json')

// Single-folder series added from Settings (not via a library) are keyed as
// "Manual/<name>", like a library called "Manual".
export const MANUAL_SOURCE = 'Manual'

// Settings file:
// {
//   sources: [{name, path}],          libraries; each subfolder is a series
//   manualAlbums: [{name, path}],     single-folder series ("Manual/<name>")
//   hiddenAlbums: ['source/album'],   series hidden from every browse/search view
//   enabledAlbums: ['source/album'],  legacy opt-in list, no longer edited by the UI
// }
// Lives inside CACHE_DIR so a single mounted volume persists all state.
// Falls back to legacy /app/settings.json if present (for users upgrading).
const LEGACY_SETTINGS_FILE = path.resolve(process.cwd(), 'settings.json')
export const SETTINGS_FILE = (fs.existsSync(LEGACY_SETTINGS_FILE) && !fs.existsSync(path.join(CACHE_DIR, 'settings.json')))
  ? LEGACY_SETTINGS_FILE
  : path.join(CACHE_DIR, 'settings.json')

export function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  return dir
}

// Replace `file` atomically: write a temp file in the same directory, then
// rename it over the target. A full disk or a crash mid-write leaves the
// previous file intact instead of a truncated one. Throws on failure (after
// removing the temp file) — callers keep their own error handling.
// Keeps the existing file's mode, and if `file` is a symlink, replaces the
// file it points to so the link survives.
let tmpSeq = 0
export function writeFileAtomic(file, data) {
  let target = file, mode
  try {
    let st = fs.lstatSync(file)
    if (st.isSymbolicLink()) st = fs.statSync(target = fs.realpathSync(file))
    mode = st.mode & 0o7777
  } catch {} // doesn't exist yet: default mode
  // Like an in-place write, fail (EACCES) on a file the owner made read-only.
  if (mode !== undefined) fs.accessSync(target, fs.constants.W_OK)
  const tmp = `${target}.${process.pid}.${Date.now()}.${tmpSeq++}.tmp`
  try {
    fs.writeFileSync(tmp, data, { mode: mode ?? 0o666 })
    if (mode !== undefined) fs.chmodSync(tmp, mode) // exact mode, not umask-reduced
    fs.renameSync(tmp, target)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

export function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
      // Migrate old format: { albums: [...] } -> { sources: [], enabledAlbums: [...] }
      if (!raw.sources && !raw.enabledAlbums) {
        return normalizeSettings({ enabledAlbums: Array.isArray(raw.albums) ? raw.albums : [] })
      }
      return normalizeSettings(raw)
    }
  } catch {}
  return normalizeSettings({})
}

function normalizeSettings(raw) {
  return {
    sources: raw.sources || [],
    manualAlbums: raw.manualAlbums || [],
    hiddenAlbums: raw.hiddenAlbums || [],
    enabledAlbums: raw.enabledAlbums || [],
  }
}

export function saveSettings(settings) {
  ensureDir(path.dirname(SETTINGS_FILE))
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(settings, null, 2))
}

export function loadManifestCache() {
  try {
    if (fs.existsSync(MANIFEST_CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(MANIFEST_CACHE_FILE, 'utf8'))
    }
  } catch {}
  return null
}

// Bumped on every manifest write (this is the only writer), so a cache keyed on
// it notices every change — the file mtime can't tell apart two writes in the
// same millisecond.
let manifestGen = 0
export function getManifestGen() {
  return manifestGen
}

export function saveManifestCache(manifest) {
  try {
    ensureDir(CACHE_DIR)
    writeFileAtomic(MANIFEST_CACHE_FILE, JSON.stringify(manifest, null, 2))
    manifestGen++
  } catch (e) {
    console.error('Failed to save manifest cache:', e.message)
  }
}

// Server-local calendar date "YYYY-MM-DD" (UTC in the docker image, no TZ set).
export function localDateKey(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// Home "random" rail state { date, shuffle }: a fixed set per day until the
// next Shuffle. A missing/corrupt file or another day's state means
// { today, shuffle: 0 }. Read on every call (tiny local file), so it always
// matches the file.
export function loadHomeRandomState(today = localDateKey()) {
  try {
    const raw = JSON.parse(fs.readFileSync(HOME_RANDOM_FILE, 'utf8'))
    if (raw && raw.date === today && Number.isSafeInteger(raw.shuffle) && raw.shuffle >= 0) {
      return { date: today, shuffle: raw.shuffle }
    }
  } catch {}
  return { date: today, shuffle: 0 }
}

export function saveHomeRandomState(s) {
  ensureDir(CACHE_DIR)
  writeFileAtomic(HOME_RANDOM_FILE, JSON.stringify({ date: s.date, shuffle: s.shuffle }))
}

// album is "source/albumName", "Manual/<name>", or a legacy key that IS a
// folder path. Returns the series folder, or null when the key is unknown or
// would point outside the folder it belongs to:
//   - a library series must be strictly inside its library folder (not the
//     folder itself), both as written ("../", absolute segments) and after
//     resolving symlinks;
//   - a legacy path key only resolves when listed verbatim in enabledAlbums,
//     so an arbitrary server path can't be passed in as an album.
export function resolveAlbumPath(album, settings) {
  if (typeof album !== 'string') return null
  if (!settings) settings = loadSettings()
  const slashIdx = album.indexOf('/')
  if (slashIdx === -1) return null
  const sourceName = album.substring(0, slashIdx)
  const albumName = album.substring(slashIdx + 1)
  const source = settings.sources.find(s => s.name === sourceName)
  if (source) {
    const base = path.resolve(source.path)
    const p = path.resolve(base, albumName)
    if (!isStrictlyInside(base, p) || !locateInside(base, p, true)) return null
    return p
  }
  if (sourceName === MANUAL_SOURCE) {
    const manual = (settings.manualAlbums || []).find(m => m.name === albumName)
    if (manual) return manual.path
  }
  // Legacy manually added album (the key IS the path)
  if ((settings.enabledAlbums || []).includes(album)) {
    try {
      if (fs.statSync(album).isDirectory()) return album
    } catch {}
  }
  return null
}

export function resolveAlbumFilePath(album, filename, settings) {
  if (typeof album !== 'string' || typeof filename !== 'string') return null
  if (!settings) settings = loadSettings()
  const slashIdx = album.indexOf('/')
  if (slashIdx === -1) return null
  const albumPath = resolveAlbumPath(album, settings)
  if (!albumPath) return null
  return albumFilePath(albumPath, filename)
}

// `filename` (relative to the series folder `albumPath`) may include a chapter
// subpath (e.g. "ch01/012.png"). Resolve it and confirm the result stays
// within the album directory, blocking any "../" traversal regardless of how
// the client encodes it. Returns the absolute path, or null.
export function albumFilePath(albumPath, filename) {
  if (typeof filename !== 'string') return null
  const base = path.resolve(albumPath)
  const resolved = path.resolve(base, filename)
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null
  return resolved
}

// Where `target` really is, given a `base` folder it must stay inside. Walks
// only the path components below `base`, one lstat each: if none of them is a
// symlink, `target` itself is the real location (it can't escape `base`) and
// the last lstat describes it, so no realpath() of the whole path is needed
// (each sync fs call is a network round trip on SMB). Only when a component
// is a symlink are the real paths compared.
// Returns { path, stat } (path: what to open), false when it resolves outside
// `base` (or onto `base` itself when `strict`), null when it doesn't exist.
export function locateInside(base, target, strict = false) {
  const b = path.resolve(base)
  const t = path.resolve(target)
  if (!isInside(b, t) || (strict && b === t)) return false
  try {
    let cur = b
    let stat = null
    for (const part of path.relative(b, t).split(path.sep)) {
      if (!part) continue
      cur = path.join(cur, part)
      stat = fs.lstatSync(cur)
      if (stat.isSymbolicLink()) {
        const realBase = fs.realpathSync(b)
        const real = fs.realpathSync(t)
        if (!isInside(realBase, real) || (strict && real === realBase)) return false
        return { path: real, stat: fs.statSync(real) }
      }
    }
    return { path: t, stat: stat || fs.statSync(t) }
  } catch { return null }
}

// Async twins of resolveAlbumPath / locateInside for the request hot paths
// (/api/albums/img and uncached /api/albums/thumb). Same rules, same results,
// line for line — but the lstat/realpath/stat calls don't block the event
// loop. On an SMB source each of them is a network round trip, and while the
// NAS is busy a sync call there freezes every other request, including
// cached thumbnails served from local disk. Any change to the sync versions
// above must be mirrored here.
export async function resolveAlbumPathAsync(album, settings) {
  if (typeof album !== 'string') return null
  if (!settings) settings = loadSettings()
  const slashIdx = album.indexOf('/')
  if (slashIdx === -1) return null
  const sourceName = album.substring(0, slashIdx)
  const albumName = album.substring(slashIdx + 1)
  const source = settings.sources.find(s => s.name === sourceName)
  if (source) {
    const base = path.resolve(source.path)
    const p = path.resolve(base, albumName)
    if (!isStrictlyInside(base, p) || !(await locateInsideAsync(base, p, true))) return null
    return p
  }
  if (sourceName === MANUAL_SOURCE) {
    const manual = (settings.manualAlbums || []).find(m => m.name === albumName)
    if (manual) return manual.path
  }
  // Legacy manually added album (the key IS the path)
  if ((settings.enabledAlbums || []).includes(album)) {
    try {
      if ((await fs.promises.stat(album)).isDirectory()) return album
    } catch {}
  }
  return null
}

// See locateInside: same walk, same return values ({ path, stat } | false |
// null).
export async function locateInsideAsync(base, target, strict = false) {
  const b = path.resolve(base)
  const t = path.resolve(target)
  if (!isInside(b, t) || (strict && b === t)) return false
  try {
    let cur = b
    let stat = null
    for (const part of path.relative(b, t).split(path.sep)) {
      if (!part) continue
      cur = path.join(cur, part)
      stat = await fs.promises.lstat(cur)
      if (stat.isSymbolicLink()) {
        const realBase = await fs.promises.realpath(b)
        const real = await fs.promises.realpath(t)
        if (!isInside(realBase, real) || (strict && real === realBase)) return false
        return { path: real, stat: await fs.promises.stat(real) }
      }
    }
    return { path: t, stat: stat || await fs.promises.stat(t) }
  } catch { return null }
}

// True if `child` is the same as, or nested under, `parent`. Both should be
// already-resolved absolute paths. (path.relative also handles parent "/".)
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
}

// Nested under `parent` and not `parent` itself.
function isStrictlyInside(parent, child) {
  return isInside(parent, child) && path.resolve(parent) !== path.resolve(child)
}

// "YYYY-MM-DD" embedded in an album name (e.g. a dated output folder), or null.
export function nameDate(name) {
  const m = String(name || '').match(/(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

// Thumbnail cache file name: base64url("album||file") + ".jpg". Names that
// would exceed the 255-byte filename limit (long CJK series names) use a
// SHA-1 of the same string instead ("h=" can't occur in base64url, so the two
// forms never collide). Every name that fit before keeps its old key, so the
// existing cache stays valid.
const MAX_THUMB_NAME = 255
export function getThumbCacheKey(albumName, filename) {
  const raw = `${albumName}||${filename}`
  const b64 = Buffer.from(raw).toString('base64url')
  if (b64.length + '.jpg'.length <= MAX_THUMB_NAME) return b64 + '.jpg'
  return 'h=' + crypto.createHash('sha1').update(raw).digest('hex') + '.jpg'
}

export function getThumbnailCachePath(albumName, filename) {
  try {
    return path.join(THUMB_CACHE_DIR, getThumbCacheKey(albumName, filename))
  } catch { return null }
}

// List image filenames (not directories) directly inside `dir`, sorted
// naturally. Returns [] on any error.
export function listImageFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(f => f.isFile() && IMAGE_EXTS.has(path.extname(f.name).toLowerCase()))
      .map(f => f.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch { return [] }
}

// Recursively collect image files under `dir`, returned RELATIVE to it
// (e.g. "001.png" or "sub/001.png"), in natural reading order. Hidden entries
// are skipped. Depth is capped to avoid pathological symlink loops.
export function walkImageFiles(dir, rel = '', depth = 0) {
  if (depth > 8) return []
  let entries
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  } catch { return [] }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  const out = []
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const relPath = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      out.push(...walkImageFiles(dir, relPath, depth + 1))
    } else if (e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase())) {
      out.push(relPath)
    }
  }
  return out
}

// Detect whether an album is "flat" (images directly inside) or organised into
// "chapters" (top-level subfolders holding images at any depth, so nested
// layouts like album/B/C/001.png are fully counted). An album with both
// top-level images and populated subfolders is flattened into one list so no
// folder gets skipped.
//
// Returns either:
//   { type: 'flat', files: ["001.png", ...] }
//   { type: 'chapters', chapters: [{ name, count, cover }, ...] }
export function getAlbumStructure(albumPath) {
  let entries
  try {
    entries = fs.readdirSync(albumPath, { withFileTypes: true })
  } catch {
    return { type: 'flat', files: [] }
  }
  const topImages = entries
    .filter(f => f.isFile() && IMAGE_EXTS.has(path.extname(f.name).toLowerCase()))
    .map(f => f.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  const subdirs = entries
    .filter(f => f.isDirectory() && !f.name.startsWith('.'))
    .map(f => f.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const chapters = []
  for (const name of subdirs) {
    const files = walkImageFiles(path.join(albumPath, name))
    if (files.length) chapters.push({ name, count: files.length, cover: files[0] })
  }

  if (!chapters.length) return { type: 'flat', files: topImages }
  if (topImages.length) return { type: 'flat', files: walkImageFiles(albumPath) }
  return { type: 'chapters', chapters }
}

// One-pass summary used during the album scan: cover + photo count, descending
// into the first chapter when the album is organised into subfolders.
export function albumSummary(albumPath) {
  const s = getAlbumStructure(albumPath)
  if (s.type === 'chapters') {
    const first = s.chapters[0]
    return {
      coverFile: first ? `${first.name}/${first.cover}` : null,
      photoCount: s.chapters.reduce((n, c) => n + c.count, 0),
      hasChapters: true,
    }
  }
  return { coverFile: s.files[0] || null, photoCount: s.files.length, hasChapters: false }
}

export function getPhotoCount(dir) {
  return albumSummary(dir).photoCount
}

export function getCoverFile(dir) {
  return albumSummary(dir).coverFile
}
