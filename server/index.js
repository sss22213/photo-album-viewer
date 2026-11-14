import express from 'express'
import cors from 'cors'
import path from 'path'
import fs from 'fs'
import sharp from 'sharp'
import { fileURLToPath } from 'url'
import {
  IMAGE_EXTS, THUMB_SIZE, THUMB_CACHE_DIR, MANIFEST_CACHE_FILE, MANUAL_SOURCE,
  ensureDir, loadSettings, saveSettings,
  loadManifestCache, saveManifestCache,
  loadHomeRandomState, saveHomeRandomState,
  resolveAlbumPath, albumFilePath, locateInside,
  getThumbCacheKey, getThumbnailCachePath,
  getPhotoCount, getCoverFile,
  getAlbumStructure, walkImageFiles, albumSummary, nameDate,
} from './store.js'
import {
  loadFavorites, toggleFavorite,
  loadProgress, getProgress, setProgress,
  loadHistory, addHistory, clearHistory,
} from './userdata.js'
import * as indexer from './indexer.js'

const app = express()
const PORT = process.env.PORT || 3001
const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Parse JSON request bodies
app.use(express.json())

// API: get settings
app.get('/api/settings', (req, res) => {
  res.json(loadSettings())
})

// API: update settings (legacy; the UI no longer calls it). Only replaces the
// fields present in the body; everything else (a field left out,
// hiddenAlbums, manualAlbums) is kept.
app.put('/api/settings', (req, res) => {
  const { sources, enabledAlbums } = req.body || {}
  if (sources === undefined && enabledAlbums === undefined) {
    return res.status(400).json({ error: 'sources and/or enabledAlbums required' })
  }
  if (sources !== undefined && !validSources(sources)) {
    return res.status(400).json({ error: 'sources must be an array of {name, path} with unique valid names' })
  }
  if (enabledAlbums !== undefined &&
      !(Array.isArray(enabledAlbums) && enabledAlbums.every(a => typeof a === 'string'))) {
    return res.status(400).json({ error: 'enabledAlbums must be an array of strings' })
  }
  const settings = loadSettings()
  if (sources !== undefined) settings.sources = sources
  if (enabledAlbums !== undefined) settings.enabledAlbums = enabledAlbums
  saveSettings(settings)
  res.json({ ok: true })
})

// Library / single-folder series names become a segment of "source/album"
// keys, so they can't contain "/". Returns an error body, or null if valid.
function nameError(name) {
  if (!name) return { error: 'name required', code: 'NAME_REQUIRED' }
  if (name.includes('/') || name === '.' || name === '..') {
    return { error: 'name must not contain "/"', code: 'NAME_INVALID' }
  }
  return null
}

// A PUT /api/settings `sources` list: same name rules as POST /api/sources.
function validSources(list) {
  if (!Array.isArray(list)) return false
  const names = new Set()
  for (const s of list) {
    if (!s || typeof s !== 'object' || typeof s.name !== 'string' || typeof s.path !== 'string' || !s.path) return false
    if (nameError(s.name) || s.name === MANUAL_SOURCE || names.has(s.name)) return false
    names.add(s.name)
  }
  return true
}

// Resolved absolute directory for a user-supplied path, or null.
function existingDir(p) {
  if (!p || typeof p !== 'string') return null
  const resolved = path.resolve(p)
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null
  } catch { return null }
}
const PATH_NOT_FOUND = { error: 'path does not exist or is not a directory', code: 'PATH_NOT_FOUND' }

// API: get sources
app.get('/api/sources', (req, res) => {
  const settings = loadSettings()
  const cached = loadManifestCache()
  const sources = settings.sources.map(s => {
    const sourceAlbums = cached
      ? cached.filter(a => a.name.startsWith(s.name + '/')).map(a => ({
          name: a.name.substring(s.name.length + 1),
          photoCount: a.photoCount,
          coverFile: a.coverFile,
        }))
      : []
    return { name: s.name, path: s.path, albums: sourceAlbums }
  })
  res.json(sources)
})

// API: add a source
app.post('/api/sources', (req, res) => {
  const body = req.body || {}
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const bad = nameError(name)
  if (bad) return res.status(400).json(bad)
  if (name === MANUAL_SOURCE) return res.status(400).json({ error: 'name is reserved', code: 'NAME_RESERVED' })
  const resolved = existingDir(body.albumPath)
  if (!resolved) return res.status(400).json(PATH_NOT_FOUND)
  const settings = loadSettings()
  if (settings.sources.some(s => s.name === name)) {
    return res.status(409).json({ error: 'source name already exists', code: 'NAME_TAKEN' })
  }
  settings.sources.push({ name, path: resolved })
  saveSettings(settings)
  // Rescan now (synchronous) so the new library's series are listed right away.
  const manifest = scanAndCache()
  res.json({ ok: true, albums: manifest.filter(a => a.name.startsWith(`${name}/`)).length })
})

// API: browse directories for autocomplete suggestions.
// Query params:
//   path: a (possibly partial) absolute path the user has typed.
// Behaviour:
//   - If `path` is empty or '/', list root-level directories.
//   - If `path` is an existing directory (with or without trailing '/'),
//     list its immediate subdirectories.
//   - Otherwise, list the parent dir's subdirectories whose names start with
//     the typed basename (case-insensitive).
// Returns: { entries: [{ name, path }], parent: string }
app.get('/api/browse', (req, res) => {
  const input = typeof req.query.path === 'string' ? req.query.path : ''
  let parentDir, prefix
  try {
    if (!input) {
      parentDir = '/'
      prefix = ''
    } else if (input.endsWith('/')) {
      parentDir = path.resolve(input) || '/'
      prefix = ''
    } else {
      const candidate = path.resolve(input)
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        parentDir = candidate
        prefix = ''
      } else {
        parentDir = path.dirname(candidate)
        prefix = path.basename(candidate).toLowerCase()
      }
    }
    if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) {
      return res.json({ entries: [], parent: parentDir })
    }
    const items = fs.readdirSync(parentDir, { withFileTypes: true })
    const entries = items
      .filter(d => {
        if (!d.isDirectory()) return false
        if (d.name.startsWith('.')) return false
        return prefix ? d.name.toLowerCase().startsWith(prefix) : true
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 50)
      .map(d => ({ name: d.name, path: path.join(parentDir, d.name) }))
    res.json({ entries, parent: parentDir })
  } catch {
    res.json({ entries: [], parent: '' })
  }
})

// API: remove a source (removes all albums from it)
app.delete('/api/sources/:name', (req, res) => {
  const settings = loadSettings()
  const source = settings.sources.find(s => s.name === req.params.name)
  if (!source) return res.status(404).json({ error: 'source not found' })
  const albumPrefix = `${req.params.name}/`
  settings.sources = settings.sources.filter(s => s.name !== req.params.name)
  settings.enabledAlbums = settings.enabledAlbums.filter(a => !a.startsWith(albumPrefix))
  settings.hiddenAlbums = settings.hiddenAlbums.filter(a => !a.startsWith(albumPrefix))
  saveSettings(settings)
  // Drop its series from the manifest now instead of on the next rescan.
  const manifest = loadManifestCache()
  if (manifest) saveManifestCache(manifest.filter(a => !a.name.startsWith(albumPrefix)))
  indexer.removeAlbums(a => a.startsWith(albumPrefix))
  res.json({ ok: true })
})

// One manifest entry: cover, photo count and folder mtime; optionally warms the
// cover thumbnail cache.
function summarizeAlbum(fullName, albumPath, cacheThumbs) {
  const { coverFile, photoCount, hasChapters } = albumSummary(albumPath)
  if (cacheThumbs && coverFile) cacheThumbnail(fullName, coverFile, albumPath)
  let mtime = 0
  try { mtime = Math.floor(fs.statSync(albumPath).mtimeMs) } catch {}
  return { name: fullName, photoCount, coverFile, hasChapters, mtime }
}

function getAlbumsInSource(source, cacheThumbs) {
  try {
    const items = fs.readdirSync(source.path, { withFileTypes: true })
    return items
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(d => summarizeAlbum(`${source.name}/${d.name}`, path.join(source.path, d.name), cacheThumbs))
  } catch { return [] }
}

// Every series the app knows about: each library's subfolders plus the
// single-folder series, sorted by name.
function collectAlbums(cacheThumbs) {
  const settings = loadSettings()
  const all = []
  for (const source of settings.sources) all.push(...getAlbumsInSource(source, cacheThumbs))
  for (const m of settings.manualAlbums) {
    all.push(summarizeAlbum(`${MANUAL_SOURCE}/${m.name}`, m.path, cacheThumbs))
  }
  return all.sort((a, b) => a.name.localeCompare(b.name))
}

// API: list albums (from sources + manually added)
app.get('/api/albums', (req, res) => {
  const settings = loadSettings()
  const cached = loadManifestCache()
  const allAlbums = []

  // From cached manifest, filter to enabled albums
  if (cached) {
    cached.forEach(a => {
      if (settings.enabledAlbums.includes(a.name)) {
        allAlbums.push(a)
      }
    })
  }

  // Manually added albums (not from any source)
  const sourcePrefixes = new Set(settings.sources.map(s => `${s.name}/`))
  settings.enabledAlbums.forEach(a => {
    const slashIdx = a.indexOf('/')
    if (slashIdx !== -1 && !sourcePrefixes.has(a.substring(0, slashIdx + 1))) {
      allAlbums.push({
        name: a,
        photoCount: 0,
        coverFile: null,
      })
    }
  })

  res.json(allAlbums.sort((a, b) => a.name.localeCompare(b.name)))
})

// Client view of the manifest. Adds each series' `hidden` flag and sort time
// (`time`, ms). The time uses the same precedence the indexer uses for image
// dates: a date in the series name wins; otherwise the newest image mtime from
// the index (catches pages added inside chapter folders); otherwise the folder
// mtime from the last scan. `nameDate` is that name date (or null) so the
// client can show it verbatim instead of reformatting `time`.
function manifestForClient(albums) {
  const latest = indexer.getAlbumLatestMtimes()
  const hidden = new Set(loadSettings().hiddenAlbums)
  return albums.map(a => {
    let named = nameDate(a.name)
    const namedTs = named ? Date.parse(`${named}T00:00:00Z`) : NaN
    if (!Number.isFinite(namedTs)) named = null
    const time = named ? namedTs : (latest.get(a.name) || a.mtime || 0)
    return { ...a, time, nameDate: named, hidden: hidden.has(a.name) }
  })
}

// API: get all albums (including hidden, for settings) - serves from cache,
// falling back to a live scan (without thumbnail warming) if none exists yet.
app.get('/api/albums-manifest', (req, res) => {
  res.json(manifestForClient(loadManifestCache() || collectAlbums(false)))
})

// API: hide / show series. Body: { names: ['source/album', ...], hidden: bool }.
// Hidden series stay indexed but are left out of every browse/search view.
app.put('/api/albums-hidden', (req, res) => {
  const { names, hidden } = req.body || {}
  if (!Array.isArray(names) || typeof hidden !== 'boolean') {
    return res.status(400).json({ error: 'names (array) and hidden (boolean) required' })
  }
  const settings = loadSettings()
  const set = new Set(settings.hiddenAlbums)
  for (const n of names) {
    if (typeof n !== 'string') continue
    if (hidden) set.add(n)
    else set.delete(n)
  }
  settings.hiddenAlbums = [...set]
  saveSettings(settings)
  res.json({ ok: true, hiddenCount: settings.hiddenAlbums.length })
})

// API: rescan all sources (regenerates the manifest and warms cover
// thumbnails). ?clearThumbs=1 wipes the thumbnail cache first — only needed
// when cached thumbnails are wrong, since every one must then be re-read from
// the (slow, SMB-mounted) source.
app.post('/api/scan', (req, res) => {
  try {
    if (req.query.clearThumbs === '1') {
      ensureDir(THUMB_CACHE_DIR)
      for (const f of fs.readdirSync(THUMB_CACHE_DIR)) {
        try { fs.unlinkSync(path.join(THUMB_CACHE_DIR, f)) } catch {}
      }
    }
    const manifest = scanAndCache()
    res.json({ ok: true, albums: manifest.length })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// API: when the series list (manifest) was last written.
app.get('/api/scan/status', (req, res) => {
  let scannedAt = null
  try { scannedAt = Math.floor(fs.statSync(MANIFEST_CACHE_FILE).mtimeMs) } catch {}
  res.json({ scannedAt })
})

// API: add a single folder as a series ("Manual/<name>") without making its
// parent folder a library.
app.post('/api/albums', (req, res) => {
  const body = req.body || {}
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const bad = nameError(name)
  if (bad) return res.status(400).json(bad)
  const resolved = existingDir(body.path)
  if (!resolved) return res.status(400).json(PATH_NOT_FOUND)
  const settings = loadSettings()
  if (settings.manualAlbums.some(m => m.name === name)) {
    return res.status(409).json({ error: 'series name already exists', code: 'NAME_TAKEN' })
  }
  settings.manualAlbums.push({ name, path: resolved })
  saveSettings(settings)
  const entry = summarizeAlbum(`${MANUAL_SOURCE}/${name}`, resolved, true)
  const manifest = (loadManifestCache() || []).filter(a => a.name !== entry.name)
  manifest.push(entry)
  saveManifestCache(manifest.sort((a, b) => a.name.localeCompare(b.name)))
  res.json({ ok: true, album: entry })
})

// API: remove a series.
//   Library series   -> DELETES THE FOLDER FROM DISK (Settings confirms first).
//   "Manual/<name>"  -> only forgets the single-folder entry; files untouched.
app.delete('/api/albums/:source/:name', (req, res) => {
  const settings = loadSettings()
  const albumKey = `${req.params.source}/${req.params.name}`
  const source = settings.sources.find(s => s.name === req.params.source)
  if (source) {
    // Only ever a direct child of the library folder (blocks "..").
    const albumPath = path.resolve(source.path, req.params.name)
    if (path.dirname(albumPath) !== path.resolve(source.path)) {
      return res.status(400).json({ error: 'invalid series name', code: 'NAME_INVALID' })
    }
    try {
      fs.rmSync(albumPath, { recursive: true, force: true })
    } catch (e) {
      // e.g. EROFS when the library is mounted read-only (as in docker-compose).
      return res.status(500).json({ error: e.message, code: e.code || 'DELETE_FAILED' })
    }
  } else if (req.params.source === MANUAL_SOURCE) {
    settings.manualAlbums = settings.manualAlbums.filter(m => m.name !== req.params.name)
  }
  settings.enabledAlbums = settings.enabledAlbums.filter(a => a !== albumKey)
  settings.hiddenAlbums = settings.hiddenAlbums.filter(a => a !== albumKey)
  saveSettings(settings)
  const manifest = loadManifestCache()
  if (manifest) saveManifestCache(manifest.filter(a => a.name !== albumKey))
  indexer.removeAlbums(a => a === albumKey)
  res.json({ ok: true })
})

// Cap concurrent on-the-fly sharp jobs. Each job occupies a libuv worker for
// its whole run, including the read of the original from the (SMB-mounted)
// source; without a cap, a slow or waking NAS lets a burst of thumbnail
// requests occupy every worker and stalls ALL file serving (static assets,
// cached thumbs) — the frontend appears frozen.
const MAX_THUMB_JOBS = 6
let activeThumbJobs = 0
const thumbJobQueue = []
function runThumbJob(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeThumbJobs++
      // Promise.resolve().then(fn): a synchronous throw in fn becomes a
      // rejection instead of escaping (and leaking the slot / crashing).
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        activeThumbJobs--
        const next = thumbJobQueue.shift()
        if (next) next()
      })
    }
    if (activeThumbJobs < MAX_THUMB_JOBS) run()
    else thumbJobQueue.push(run)
  })
}

function isImageName(p) {
  return IMAGE_EXTS.has(path.extname(p).toLowerCase())
}

// The file to read for ?album=&filename= (/img and uncached /thumb). The
// series is resolved once; the file must stay inside it both as written and
// after resolving symlinks, have an image extension both as requested and as
// resolved, and be a regular file (opening e.g. a FIFO would block a worker
// forever). Returns { file } or { status: 403 | 404 }.
function locateImage(album, filename) {
  const albumBase = resolveAlbumPath(album, loadSettings())
  const filePath = albumBase && albumFilePath(albumBase, filename)
  if (!filePath || !isImageName(filePath)) return { status: 404 }
  const loc = locateInside(albumBase, filePath)
  if (loc === false) return { status: 403 } // symlink pointing outside the series
  if (!loc || !loc.stat.isFile() || !isImageName(loc.path)) return { status: 404 }
  return { file: loc.path }
}

// API: get thumbnail of an image (use ?album= query param to avoid slash conflicts)
app.get('/api/albums/thumb', async (req, res) => {
  const album = req.query.album
  const filename = req.query.filename
  if (!album || !filename || typeof album !== 'string' || typeof filename !== 'string') {
    return res.status(400).send('album and filename required')
  }

  // Try cache first
  const cachedPath = getThumbnailCachePath(album, filename)
  if (cachedPath && fs.existsSync(cachedPath)) {
    try {
      res.set('Content-Type', 'image/jpeg')
      res.set('Cache-Control', 'public, max-age=86400')
      res.sendFile(cachedPath)
      return
    } catch {}
  }

  // Fallback: generate on the fly, then persist so the next visit serves the
  // cached file instead of re-reading the original from the source share.
  // Same rules as /img (see locateImage).
  const { file: imagePath } = locateImage(album, filename)
  if (!imagePath) return res.status(404).send('Not found')
  try {
    const thumbBuf = await runThumbJob(() =>
      sharp(imagePath)
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover', position: 'center' })
        .jpeg({ quality: 80 })
        .toBuffer()
    )
    res.set('Content-Type', 'image/jpeg')
    res.set('Cache-Control', 'public, max-age=86400')
    res.send(thumbBuf)
    if (cachedPath) {
      try {
        ensureDir(THUMB_CACHE_DIR)
        fs.promises.writeFile(cachedPath, thumbBuf).catch(() => {})
      } catch {}
    }
  } catch {
    res.status(404).send('Not found')
  }
})

// API: get original image (use ?album= query param to avoid slash conflicts)
app.get('/api/albums/img', async (req, res) => {
  const album = req.query.album
  const filename = req.query.filename
  if (!album || !filename || typeof album !== 'string' || typeof filename !== 'string') {
    return res.status(400).send('album and filename required')
  }
  // Blocks "../" traversal and symlinks leading outside the series (403);
  // only regular image files are served (see locateImage).
  const { file: imagePath, status } = locateImage(album, filename)
  if (!imagePath) return status === 403 ? res.status(403).send('Forbidden') : res.status(404).send('Not found')
  try {
    await res.sendFile(imagePath)
  } catch {
    res.status(404).send('Not found')
  }
})

// API: list photos in an album. Filenames are relative to the album root, so a
// chapter album returns "ch01/001.png" style paths.
//   ?chapter=NAME  -> only that chapter's pages
//   (no chapter)   -> flat album: bare filenames; chapter album: all chapters flattened
app.get('/api/albums/:album/photos', (req, res) => {
  const settings = loadSettings()
  const albumPath = resolveAlbumPath(req.params.album, settings)
  if (!albumPath) return res.json([])

  const chapter = typeof req.query.chapter === 'string' ? req.query.chapter.trim() : ''
  if (chapter) {
    const dir = path.resolve(albumPath, chapter)
    // Inside the series both as written and after resolving symlinks (a
    // chapter folder linking elsewhere).
    if (!locateInside(albumPath, dir)) return res.json([])
    return res.json(walkImageFiles(dir).map(f => `${chapter}/${f}`))
  }

  const s = getAlbumStructure(albumPath)
  if (s.type === 'flat') return res.json(s.files)
  const all = []
  for (const c of s.chapters) {
    for (const f of walkImageFiles(path.join(albumPath, c.name))) all.push(`${c.name}/${f}`)
  }
  res.json(all)
})

// API: album folder structure (flat vs chapters) for the work page.
app.get('/api/albums/:album/structure', (req, res) => {
  const settings = loadSettings()
  const albumPath = resolveAlbumPath(req.params.album, settings)
  if (!albumPath) return res.json({ type: 'flat', files: [] })
  res.json(getAlbumStructure(albumPath))
})

// API: aggregated album metadata (top tags / models / date range) from the index.
app.get('/api/albums/:album/info', (req, res) => {
  res.json(indexer.albumInfo(req.params.album))
})

function scanAndCache() {
  const manifest = collectAlbums(true)
  saveManifestCache(manifest)
  console.log(`Rescan complete: ${manifest.length} albums cached`)
  return manifest
}

function cacheThumbnail(albumName, filename, albumDir) {
  try {
    ensureDir(THUMB_CACHE_DIR)
    const cachePath = path.join(THUMB_CACHE_DIR, getThumbCacheKey(albumName, filename))
    if (fs.existsSync(cachePath)) return // already cached
    const filePath = path.join(albumDir, filename)
    // Queued behind the same MAX_THUMB_JOBS cap as on-the-fly thumbnails so a
    // large scan can't flood the libuv pool. Still fire-and-forget; re-checks
    // the cache when its turn comes (the page may have generated it meanwhile).
    runThumbJob(() => fs.existsSync(cachePath)
      ? Promise.resolve()
      : sharp(filePath)
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover', position: 'center' })
        .jpeg({ quality: 80 })
        .toFile(cachePath)
    ).catch(() => {}) // ignore errors silently
  } catch {}
}

// ---------------------------------------------------------------------------
// Image/tag index endpoints (Danbooru/Hydrus search, Immich timeline, Komga home)
// ---------------------------------------------------------------------------
function parseList(v) {
  return typeof v === 'string' && v.length
    ? v.split(',').map(s => s.trim()).filter(Boolean)
    : []
}

function parseBool(v) {
  return v === '1' || v === 'true'
}

// Shared filter params for /api/search and /api/timeline.
function parseFilters(q) {
  return {
    include: parseList(q.include),
    exclude: parseList(q.exclude),
    any: parseList(q.any),
    text: typeof q.text === 'string' ? q.text : '',
    model: typeof q.model === 'string' ? q.model : '',
    dateFrom: typeof q.dateFrom === 'string' ? q.dateFrom : '',
    dateTo: typeof q.dateTo === 'string' ? q.dateTo : '',
    fav: parseBool(q.fav),
    sort: q.sort || 'date',
  }
}

// Build / update the index (background). Triggered ONLY from the Settings UI.
app.post('/api/index/build', (req, res) => {
  const full = req.query.full === '1' || req.query.full === 'true'
  if (indexer.getStatus().building) {
    return res.status(409).json({ error: 'already building' })
  }
  indexer.buildIndex({ full }) // fire-and-forget; progress via /api/index/status
  res.json({ ok: true, started: true, full })
})

app.get('/api/index/status', (req, res) => {
  res.json(indexer.getStatus())
})

// Tag autocomplete with counts (Danbooru style).
app.get('/api/tags', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : ''
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20))
  res.json(indexer.searchTags(q, limit))
})

// Tag search: include (AND) / exclude (NOT) / any (OR) + text/model/date/fav,
// sorted + paginated.
app.get('/api/search', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1)
  const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize) || 60))
  res.json(indexer.search({ ...parseFilters(req.query), page, pageSize }))
})

// Immich-style timeline: date-bucketed, optionally filtered.
app.get('/api/timeline', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1)
  const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize) || 120))
  res.json(indexer.timeline({ ...parseFilters(req.query), page, pageSize }))
})

// Models list (for the Library / Search "model" filter).
app.get('/api/models', (req, res) => {
  res.json(indexer.getModels())
})

// Album names containing all given tags (for the Library tag filter).
app.get('/api/albums-by-tag', (req, res) => {
  const albums = indexer.albumsForTags(parseList(req.query.include))
  res.json({ albums: albums || [] })
})

// Album names containing at least one image from the given model (Library
// "author/model" filter).
app.get('/api/albums-by-model', (req, res) => {
  const albums = indexer.albumsForModel(typeof req.query.model === 'string' ? req.query.model : '')
  res.json({ albums: albums || [] })
})

// ---- Favorites (images + albums) ------------------------------------------
app.get('/api/favorites', (req, res) => {
  res.json(loadFavorites())
})

app.put('/api/favorites', (req, res) => {
  const { type, key, value } = req.body || {}
  if ((type !== 'album' && type !== 'image') || !key || typeof key !== 'string') {
    return res.status(400).json({ error: 'type (album|image) and key required' })
  }
  const favorite = toggleFavorite(type, key, typeof value === 'boolean' ? value : undefined)
  res.json({ ok: true, favorite })
})

// ---- Reading progress ------------------------------------------------------
app.get('/api/progress', (req, res) => {
  if (req.query.album) return res.json(getProgress(String(req.query.album)) || {})
  res.json(loadProgress())
})

app.put('/api/progress', (req, res) => {
  const { album, chapter, page, total, file, completed } = req.body || {}
  if (!album || typeof album !== 'string') return res.status(400).json({ error: 'album required' })
  const progress = setProgress(album, { chapter, page, total, file, completed })
  res.json({ ok: true, progress })
})

// ---- Viewing history -------------------------------------------------------
app.get('/api/history', (req, res) => {
  res.json(loadHistory())
})

app.post('/api/history', (req, res) => {
  const { album, file } = req.body || {}
  if (!album || !file) return res.status(400).json({ error: 'album and file required' })
  addHistory(String(album), String(file))
  res.json({ ok: true })
})

app.delete('/api/history', (req, res) => {
  clearHistory()
  res.json({ ok: true })
})

// Single-image indexed metadata (for the reader info panel).
app.get('/api/image/meta', (req, res) => {
  const { album, file } = req.query
  if (!album || !file) return res.status(400).json({ error: 'album and file required' })
  res.json(indexer.getMeta(album, file) || {})
})

// Komga-style home payload.
app.get('/api/home', (req, res) => {
  const settings = loadSettings()
  const manifestFile = loadManifestCache() // read once; shared with the rails below
  const manifest = manifestFile || []
  // Every scanned series except the ones hidden in Settings (same set the
  // Library page shows).
  const hiddenSet = new Set(settings.hiddenAlbums)
  const visible = manifest.filter(a => !hiddenSet.has(a.name))

  const recentlyAddedAlbums = [...visible]
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0) ||
      b.name.localeCompare(a.name, undefined, { numeric: true }))
    .slice(0, 18)

  const fav = loadFavorites()
  const favAlbumSet = new Set(fav.albums)
  const favoriteAlbums = visible.filter(a => favAlbumSet.has(a.name)).slice(0, 18)

  const libMap = {}
  for (const a of visible) {
    const slash = a.name.indexOf('/')
    const src = slash === -1 ? 'Manual' : a.name.substring(0, slash)
    ;(libMap[src] ||= []).push(a)
  }
  const libraries = Object.keys(libMap).sort().map(src => ({
    source: src,
    count: libMap[src].length,
    series: libMap[src]
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))
      .slice(0, 12),
  }))

  res.json({
    totals: { albums: visible.length, sources: settings.sources.length, ...indexer.getTotals() },
    indexed: indexer.isIndexed(),
    continueReading: indexer.getContinueReading(12, manifestFile),
    recentlyAddedAlbums,
    recentlyAddedImages: indexer.isIndexed() ? indexer.getRecentImages(24) : [],
    // Kept for compatibility: today's set, same as GET /api/home/random.
    randomImages: indexer.isIndexed()
      ? indexer.getDailyRandom({ ...loadHomeRandomState(), settings, manifest: manifestFile }).items
      : [],
    topTags: indexer.getTopTags(30),
    favorites: { albums: favoriteAlbums, images: indexer.getFavoriteImages(24, manifestFile) },
    libraries,
  })
})

// Home "random" rail: one fixed set per day; Shuffle moves to a new set that
// persists (cache/home-random.json) until the next Shuffle or the next day.
function randomSet(state) {
  return { date: state.date, shuffle: state.shuffle, ...indexer.getDailyRandom(state) }
}

// GET never writes the state file.
app.get('/api/home/random', (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json(randomSet(loadHomeRandomState()))
})

// Read-modify-write is synchronous (no await), so two shuffles can't interleave.
app.post('/api/home/random/shuffle', (req, res) => {
  const cur = loadHomeRandomState() // another day's state is already { today, 0 }
  const next = { date: cur.date, shuffle: cur.shuffle + 1 }
  saveHomeRandomState(next)
  res.set('Cache-Control', 'no-store')
  res.json(randomSet(next))
})

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`)
  // Initial album-manifest scan if no cache exists (covers/counts only).
  if (!loadManifestCache()) {
    console.log('No cache found — running initial scan...')
    scanAndCache()
  }
  // Load the image/tag index into memory if it exists. NEVER auto-build it —
  // a full scan is only triggered by POST /api/index/build (Settings button).
  indexer.loadIndex()
})

// A request that reached the SPA fallback but is for a static file: anything
// under /assets/ (hashed build output, e.g. an old chunk after a rebuild) or a
// path whose last segment looks like a file name ("favicon.ico"). It gets a
// 404 instead of index.html, so the browser fails cleanly rather than running
// HTML as JS. /album/:name and /merged/:names are excluded: their segment is
// a URL-encoded series key, and series names may contain dots.
function isMissingStaticFile(p) {
  if (p.startsWith('/assets/')) return true
  if (/^\/(album|merged)\/[^/]*$/.test(p)) return false
  return /\.[A-Za-z0-9]{1,8}$/.test(p.slice(p.lastIndexOf('/') + 1))
}

// Production: serve built frontend (must be after API routes)
const FRONTEND_DIST = path.resolve(process.env.FRONTEND_DIR || path.join(process.cwd(), 'dist'))
if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST))
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || isMissingStaticFile(req.path)) return next() // -> 404
    res.sendFile(path.join(FRONTEND_DIST, 'index.html'))
  })
}
