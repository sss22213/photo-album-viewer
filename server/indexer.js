import fs from 'fs'
import path from 'path'
import {
  IMAGE_INDEX_FILE, CACHE_DIR,
  ensureDir, loadSettings, resolveAlbumPath, loadManifestCache, getManifestGen,
  walkImageFiles, nameDate, writeFileAtomic,
} from './store.js'
import { readPngMeta } from './pngmeta.js'
import { parseSdParameters } from './tags.js'
import { loadFavorites, loadProgress, imageKey } from './userdata.js'

const INDEX_VERSION = 2

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------
// records: [{ id, album, file, date, ts, mtime, w, h, tags[], model, size, seed }]
let records = []
let byId = new Map()
let inverted = new Map()  // normalized tag -> Set<id>
let tagCounts = new Map() // normalized tag -> count
let albumLatest = new Map() // album -> newest image mtime (ms)
let loaded = false
let loadedVersion = 0     // schema version of the index currently in memory
let indexGen = 0          // bumped whenever `records` changes (rebuildInverted)

const progress = {
  building: false,
  processed: 0,
  total: 0,
  startedAt: null,
  finishedAt: null,
  lastError: null,
  diag: null, // { albums, albumsFound, albumsMissing, missingSample } from the last build
}

const EMPTY_SET = new Set()

// Normalize a tag/query consistently for indexing and search. Underscores and
// spaces are treated as equivalent so Danbooru-style "long_hair" matches the
// SD-prompt "long hair".
export function normTag(t) {
  return String(t || '').toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
}

function deriveDate(album, mtimeMs) {
  const named = nameDate(album)
  if (named) {
    return { date: named, ts: Date.parse(`${named}T00:00:00Z`) || mtimeMs }
  }
  const date = new Date(mtimeMs).toISOString().slice(0, 10)
  return { date, ts: Date.parse(`${date}T00:00:00Z`) || mtimeMs }
}

function makeId(album, file) {
  return Buffer.from(`${album}||${file}`).toString('base64url')
}

// First path segment of a relative file path, or null when the file sits at the
// album root. Used as the "chapter" of a record.
function chapterOf(file) {
  const i = file.indexOf('/')
  return i === -1 ? null : file.slice(0, i)
}

// Build the searchable tag set for a record: positive tags + namespaced
// model:/size: tags (Hydrus style).
function searchableTags(rec) {
  const set = new Set(rec.tags.map(normTag))
  if (rec.model) set.add(normTag(`model:${rec.model}`))
  if (rec.size) set.add(normTag(`size:${rec.size}`))
  set.delete('')
  return set
}

function rebuildInverted() {
  indexGen++
  inverted = new Map()
  tagCounts = new Map()
  byId = new Map()
  albumLatest = new Map()
  for (const rec of records) {
    byId.set(rec.id, rec)
    if (rec.mtime > (albumLatest.get(rec.album) || 0)) albumLatest.set(rec.album, rec.mtime)
    for (const tag of searchableTags(rec)) {
      let set = inverted.get(tag)
      if (!set) { set = new Set(); inverted.set(tag, set) }
      set.add(rec.id)
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1)
    }
  }
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
export function loadIndex() {
  try {
    if (fs.existsSync(IMAGE_INDEX_FILE)) {
      const raw = JSON.parse(fs.readFileSync(IMAGE_INDEX_FILE, 'utf8'))
      records = Array.isArray(raw.records) ? raw.records : (Array.isArray(raw) ? raw : [])
      progress.finishedAt = raw.finishedAt || null
      loadedVersion = Number(raw.version) || 1
    }
  } catch (e) {
    console.error('Failed to load image index:', e.message)
    records = []
  }
  rebuildInverted()
  loaded = true
  console.log(`Image index loaded: ${records.length} images, ${tagCounts.size} unique tags`)
}

function saveIndex() {
  try {
    ensureDir(CACHE_DIR)
    writeFileAtomic(IMAGE_INDEX_FILE, JSON.stringify({
      version: INDEX_VERSION,
      finishedAt: progress.finishedAt,
      records,
    }))
    loadedVersion = INDEX_VERSION
  } catch (e) {
    console.error('Failed to save image index:', e.message)
  }
}

function ensureLoaded() {
  if (!loaded) loadIndex()
}

// Drop every record whose album matches `predicate` (a removed library or
// deleted series) and persist, so search/timeline/home stop showing it right
// away. A build already running when this is called still writes back the
// album list it started with; the next build drops those records again.
export function removeAlbums(predicate) {
  ensureLoaded()
  const before = records.length
  records = records.filter(r => !predicate(r.album))
  if (records.length === before) return 0
  rebuildInverted()
  saveIndex()
  return before - records.length
}

// Series that still exist: manifest names + legacy enabled entries. null when
// there is no manifest yet (then nothing is filtered out).
function knownAlbums(manifest = loadManifestCache(), settings = loadSettings()) {
  if (!manifest) return null
  const set = new Set(manifest.map(a => a.name))
  for (const n of settings.enabledAlbums) set.add(n)
  return set
}

// Series hidden in Settings. Their images stay in the index (so showing them
// again is instant) but are left out of every browse/search result.
function hiddenAlbums() {
  return new Set(loadSettings().hiddenAlbums)
}

const tick = () => new Promise(resolve => setImmediate(resolve))

// ---------------------------------------------------------------------------
// Build / update the index. Scans ENABLED albums only. Incremental: reuses
// existing records whose mtime is unchanged (unless { full: true }).
// Never runs automatically — only via POST /api/index/build.
// ---------------------------------------------------------------------------
export async function buildIndex({ full = false } = {}) {
  if (progress.building) return { ok: false, error: 'already building' }
  ensureLoaded()

  progress.building = true
  progress.processed = 0
  progress.total = 0
  progress.startedAt = Date.now()
  progress.finishedAt = null
  progress.lastError = null

  try {
    const settings = loadSettings()
    const prevByKey = new Map()
    for (const rec of records) prevByKey.set(`${rec.album}||${rec.file}`, rec)

    // Index every series the app knows about: the scan manifest (= exactly what
    // the Library/Series page shows) plus any manually-added enabled entries.
    // This keeps "what you can see" and "what gets indexed" in sync, instead of
    // depending on a separate enabled list. Walks subfolders so chapter-based
    // series are fully indexed; `file` is the path relative to the series root.
    const manifest = loadManifestCache() || []
    const names = new Set(manifest.map(a => a.name))
    for (const n of settings.enabledAlbums) names.add(n)

    let albumsFound = 0, albumsMissing = 0
    const missingSample = []
    const work = [] // { album, albumPath, file }
    for (const albumName of names) {
      const albumPath = resolveAlbumPath(albumName, settings)
      if (!albumPath || !fs.existsSync(albumPath)) {
        albumsMissing++
        if (missingSample.length < 8) missingSample.push(albumName)
        continue
      }
      albumsFound++
      for (const relFile of walkImageFiles(albumPath)) {
        work.push({ album: albumName, albumPath, file: relFile })
      }
    }
    progress.total = work.length
    progress.diag = { albums: names.size, albumsFound, albumsMissing, missingSample }
    if (albumsMissing) {
      console.warn(`Index: ${albumsMissing}/${names.size} series have unreadable paths. ` +
        `Sample: ${missingSample.join(', ')}`)
    }

    const next = []
    let i = 0
    for (const { album, albumPath, file } of work) {
      const fullPath = path.join(albumPath, file)
      let mtime = 0
      try { mtime = Math.floor(fs.statSync(fullPath).mtimeMs) } catch {}

      const key = `${album}||${file}`
      const prev = prevByKey.get(key)
      if (!full && prev && prev.mtime === mtime) {
        // Reuse, but refresh derived date fields in case album was renamed.
        const { date, ts } = deriveDate(album, mtime)
        next.push({ ...prev, album, date, ts, chapter: chapterOf(file) })
      } else {
        const ext = path.extname(file).toLowerCase()
        let w = null, h = null, parsed = { tags: [], model: null, size: null, seed: null }
        if (ext === '.png') {
          const meta = readPngMeta(fullPath)
          w = meta.width; h = meta.height
          if (meta.parameters) parsed = parseSdParameters(meta.parameters)
        }
        const { date, ts } = deriveDate(album, mtime)
        next.push({
          id: makeId(album, file),
          album, file, date, ts, mtime,
          chapter: chapterOf(file),
          w, h,
          tags: parsed.tags || [],
          model: parsed.model || null,
          size: parsed.size || null,
          seed: parsed.seed || null,
        })
      }

      progress.processed = ++i
      if (i % 50 === 0) await tick() // keep the event loop responsive
    }

    records = next
    progress.finishedAt = Date.now()
    rebuildInverted()
    saveIndex()
    return { ok: true, count: records.length }
  } catch (e) {
    progress.lastError = e.message
    console.error('Index build failed:', e)
    return { ok: false, error: e.message }
  } finally {
    progress.building = false
  }
}

export function getStatus() {
  ensureLoaded()
  return {
    building: progress.building,
    processed: progress.processed,
    total: progress.total,
    startedAt: progress.startedAt,
    finishedAt: progress.finishedAt,
    lastError: progress.lastError,
    indexed: records.length > 0,
    imageCount: records.length,
    tagCount: tagCounts.size,
    version: loadedVersion,
    // An older-schema index still works but won't reflect chapter subfolders
    // until rebuilt; the UI can surface a gentle "rebuild recommended" hint.
    stale: records.length > 0 && loadedVersion < INDEX_VERSION,
    diag: progress.diag,
  }
}

export function isIndexed() {
  ensureLoaded()
  return records.length > 0
}

// ---------------------------------------------------------------------------
// Tag autocomplete (Danbooru style: prefix/substring match, ordered by count)
// ---------------------------------------------------------------------------
export function searchTags(q, limit = 20) {
  ensureLoaded()
  const query = normTag(q)
  const all = []
  for (const [tag, count] of tagCounts) all.push({ tag, count })
  let filtered = all
  if (query) {
    const starts = []
    const contains = []
    for (const t of all) {
      const idx = t.tag.indexOf(query)
      if (idx === 0) starts.push(t)
      else if (idx > 0) contains.push(t)
    }
    starts.sort((a, b) => b.count - a.count)
    contains.sort((a, b) => b.count - a.count)
    filtered = starts.concat(contains)
  } else {
    filtered = all.sort((a, b) => b.count - a.count)
  }
  return filtered.slice(0, limit)
}

export function getTopTags(limit = 30, { excludeNamespaced = true } = {}) {
  ensureLoaded()
  const out = []
  for (const [tag, count] of tagCounts) {
    if (excludeNamespaced && tag.includes(':')) continue
    out.push({ tag, count })
  }
  out.sort((a, b) => b.count - a.count)
  return out.slice(0, limit)
}

// ---------------------------------------------------------------------------
// Search: AND (include) + OR (any) + NOT (exclude), sorted & paginated.
// ---------------------------------------------------------------------------
function postings(tag) {
  return inverted.get(normTag(tag)) || EMPTY_SET
}

function hashId(id) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function sortRecords(list, sort) {
  const byName = (a, b) =>
    a.album.localeCompare(b.album) ||
    a.file.localeCompare(b.file, undefined, { numeric: true })
  if (sort === 'added') {
    list.sort((a, b) => b.mtime - a.mtime || byName(a, b))
  } else if (sort === 'oldest') {
    list.sort((a, b) => a.ts - b.ts || byName(a, b))
  } else if (sort === 'random') {
    list.sort((a, b) => hashId(a.id) - hashId(b.id))
  } else { // 'date' (newest first)
    list.sort((a, b) => b.ts - a.ts || byName(a, b))
  }
  return list
}

// Returns the full matching, sorted record array (no pagination).
// Tag operators (include/any/exclude) are resolved via the inverted index;
// the remaining predicates (text/model/date/favorites) are applied as a linear
// post-filter on the surviving records.
function matchAll({
  include = [], exclude = [], any = [], sort = 'date',
  text = '', model = '', dateFrom = '', dateTo = '', fav = false,
} = {}) {
  ensureLoaded()

  let resultIds
  if (include.length) {
    const sets = include.map(postings)
    // Intersect, smallest first.
    sets.sort((a, b) => a.size - b.size)
    resultIds = new Set(sets[0])
    for (let i = 1; i < sets.length && resultIds.size; i++) {
      const s = sets[i]
      for (const id of resultIds) if (!s.has(id)) resultIds.delete(id)
    }
  } else {
    resultIds = new Set(byId.keys())
  }

  if (any.length) {
    const union = new Set()
    for (const t of any) for (const id of postings(t)) union.add(id)
    for (const id of resultIds) if (!union.has(id)) resultIds.delete(id)
  }

  for (const t of exclude) {
    const s = postings(t)
    if (s.size) for (const id of s) resultIds.delete(id)
  }

  let out = []
  for (const id of resultIds) {
    const rec = byId.get(id)
    if (rec) out.push(rec)
  }

  // --- linear post-filters --------------------------------------------------
  const hidden = hiddenAlbums()
  if (hidden.size) out = out.filter(r => !hidden.has(r.album))
  if (fav) {
    const favImages = new Set(loadFavorites().images)
    out = out.filter(r => favImages.has(imageKey(r.album, r.file)))
  }
  if (model) {
    const m = model.toLowerCase()
    out = out.filter(r => (r.model || '').toLowerCase() === m)
  }
  if (dateFrom) out = out.filter(r => r.date && r.date >= dateFrom)
  if (dateTo) out = out.filter(r => r.date && r.date <= dateTo)
  if (text) {
    const lc = text.toLowerCase()
    const nt = normTag(text)
    // Compare normalized forms ("blue_sky" ~ "blue sky"). Tags repeat across
    // images, so each distinct tag is normalized once per query.
    const tagHit = new Map()
    const tagMatches = t => {
      let hit = tagHit.get(t)
      if (hit === undefined) { hit = normTag(t).includes(nt); tagHit.set(t, hit) }
      return hit
    }
    out = out.filter(r =>
      r.file.toLowerCase().includes(lc) ||
      r.album.toLowerCase().includes(lc) ||
      (r.model && r.model.toLowerCase().includes(lc)) ||
      (r.seed && String(r.seed).toLowerCase().includes(lc)) ||
      r.tags.some(tagMatches)
    )
  }

  return sortRecords(out, sort)
}

function publicRecord(rec) {
  return {
    id: rec.id, album: rec.album, file: rec.file,
    chapter: rec.chapter || null,
    date: rec.date, w: rec.w, h: rec.h,
    model: rec.model, size: rec.size, seed: rec.seed,
    tags: rec.tags,
  }
}

export function search({
  include = [], exclude = [], any = [], sort = 'date', page = 1, pageSize = 60,
  text = '', model = '', dateFrom = '', dateTo = '', fav = false,
}) {
  const all = matchAll({ include, exclude, any, sort, text, model, dateFrom, dateTo, fav })
  const total = all.length
  const start = Math.max(0, (page - 1) * pageSize)
  const items = all.slice(start, start + pageSize).map(publicRecord)
  return { total, page, pageSize, hasMore: start + pageSize < total, items }
}

// ---------------------------------------------------------------------------
// Timeline: date-bucketed view (Immich style). Page 1 also returns the full
// per-day histogram (allBuckets) used to draw the scrubber.
// ---------------------------------------------------------------------------
export function timeline({
  include = [], exclude = [], any = [], page = 1, pageSize = 120, sort = 'date',
  text = '', model = '', dateFrom = '', dateTo = '', fav = false,
}) {
  const all = matchAll({ include, exclude, any, sort, text, model, dateFrom, dateTo, fav })
  const total = all.length
  const start = Math.max(0, (page - 1) * pageSize)
  const slice = all.slice(start, start + pageSize)

  const buckets = []
  let cur = null
  for (const rec of slice) {
    if (!cur || cur.date !== rec.date) {
      cur = { date: rec.date, items: [] }
      buckets.push(cur)
    }
    cur.items.push(publicRecord(rec))
  }

  const res = { total, page, pageSize, hasMore: start + pageSize < total, buckets }

  if (page === 1) {
    const counts = new Map()
    for (const rec of all) counts.set(rec.date, (counts.get(rec.date) || 0) + 1)
    res.allBuckets = [...counts.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => (sort === 'oldest' ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date)))
  }
  return res
}

export function getRecentImages(limit = 24) {
  ensureLoaded()
  const hidden = hiddenAlbums()
  const list = sortRecords(records.filter(r => !hidden.has(r.album)), 'added').slice(0, limit)
  return list.map(publicRecord)
}

export function getTotals() {
  ensureLoaded()
  return { images: records.length, tags: tagCounts.size }
}

// Look up a single image's indexed metadata (tags/model/size/seed).
export function getMeta(album, file) {
  ensureLoaded()
  const id = makeId(album, file)
  const rec = byId.get(id)
  return rec ? publicRecord(rec) : null
}

// ---------------------------------------------------------------------------
// Album-level aggregates (Komga-style work page) & filters.
// ---------------------------------------------------------------------------

// Aggregate metadata for one album: top tags, models used, date range,
// per-chapter counts. Returns counts of 0 when the album isn't indexed yet.
export function albumInfo(album) {
  ensureLoaded()
  const tagCount = new Map()
  const models = new Map()
  const chapters = new Map()
  let minDate = null, maxDate = null, count = 0
  for (const r of records) {
    if (r.album !== album) continue
    count++
    for (const t of r.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1)
    if (r.model) models.set(r.model, (models.get(r.model) || 0) + 1)
    if (r.date) {
      if (!minDate || r.date < minDate) minDate = r.date
      if (!maxDate || r.date > maxDate) maxDate = r.date
    }
    if (r.chapter) chapters.set(r.chapter, (chapters.get(r.chapter) || 0) + 1)
  }
  const topTags = [...tagCount.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 40)
    .map(([tag, c]) => ({ tag, count: c }))
  const modelList = [...models.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([model, c]) => ({ model, count: c }))
  return {
    album, indexed: count > 0, count,
    topTags, models: modelList,
    dateFrom: minDate, dateTo: maxDate,
    chapters: [...chapters.entries()].map(([name, c]) => ({ name, count: c })),
  }
}

// Album names that contain at least one image matching ALL `include` tags.
// Returns null when no tag filter is supplied (meaning "no album filtering").
export function albumsForTags(include = []) {
  ensureLoaded()
  if (!include.length) return null
  const set = new Set()
  for (const r of matchAll({ include })) set.add(r.album)
  return [...set]
}

// album -> newest image mtime (ms), for sorting series by time. Empty until the
// index has been built.
export function getAlbumLatestMtimes() {
  ensureLoaded()
  return albumLatest
}

// All SD models seen in the index, with usage counts, most-used first.
export function getModels() {
  ensureLoaded()
  const m = new Map()
  for (const r of records) if (r.model) m.set(r.model, (m.get(r.model) || 0) + 1)
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([model, count]) => ({ model, count }))
}

// Album names that contain at least one image made with `model`. The model is
// the closest "artist/author" axis this (Stable Diffusion) data has.
export function albumsForModel(model) {
  ensureLoaded()
  if (!model) return null
  const m = model.toLowerCase()
  const set = new Set()
  for (const r of records) if ((r.model || '').toLowerCase() === m) set.add(r.album)
  return [...set]
}

// Home "random" rail: a fixed set per (date, shuffle). Each eligible record
// scores hashId(`${date}|${shuffle}|${id}`) and the `limit` lowest scores win
// (ties by id), found in one pass that keeps only the current top `limit`, so
// all records are never sorted. Hiding or removing a series just drops its
// images (the next ones fill up), and rebuilding the index for unchanged files
// gives the same set. Eligible: not hidden, and in a known series (manifest
// names + enabledAlbums; no manifest = no filter), as for the other home rails.
// The last result is memoized under a key covering everything it depends on.
let randomMemo = { key: null, result: null }
export function getDailyRandom({ date, shuffle, limit = 18, settings = loadSettings(), manifest } = {}) {
  ensureLoaded()
  if (!records.length) return { indexed: false, total: 0, items: [] }
  const key = JSON.stringify([date, shuffle, limit, indexGen, getManifestGen(),
    settings.hiddenAlbums, settings.enabledAlbums])
  if (randomMemo.key === key) return randomMemo.result

  const hidden = new Set(settings.hiddenAlbums)
  const known = knownAlbums(manifest === undefined ? loadManifestCache() : manifest, settings)
  const ranksBefore = (score, id, e) => score < e.score || (score === e.score && id < e.rec.id)
  const top = [] // ascending by (score, id); at most `limit` entries
  let total = 0
  for (const rec of records) {
    if (hidden.has(rec.album) || (known && !known.has(rec.album))) continue
    total++
    const score = hashId(`${date}|${shuffle}|${rec.id}`)
    if (top.length === limit) {
      if (!limit || !ranksBefore(score, rec.id, top[limit - 1])) continue
      top.pop()
    }
    let i = top.length
    while (i > 0 && ranksBefore(score, rec.id, top[i - 1])) i--
    top.splice(i, 0, { score, rec })
  }
  const result = { indexed: true, total, items: top.map(e => publicRecord(e.rec)) }
  randomMemo = { key, result }
  return result
}

// Komga-style "keep reading": in-progress works ordered by most recently read.
// The thumbnail is the last page the reader was on, so the rail shows where you
// left off.
export function getContinueReading(limit = 12, manifest = loadManifestCache()) {
  ensureLoaded()
  const prog = loadProgress()
  const byName = new Map((manifest || []).map(a => [a.name, a]))
  const settings = loadSettings()
  const hidden = new Set(settings.hiddenAlbums)
  const known = knownAlbums(manifest, settings) // skip removed/deleted series
  const out = []
  for (const [album, p] of Object.entries(prog)) {
    if (!p || p.completed || hidden.has(album)) continue
    if (known && !known.has(album)) continue
    if (!p.total || p.page <= 0) continue
    const a = byName.get(album)
    out.push({
      name: album,
      coverFile: p.file || (a ? a.coverFile : null),
      page: p.page,
      total: p.total,
      chapter: p.chapter || null,
      updatedAt: p.updatedAt || 0,
      percent: p.total ? Math.min(100, Math.round((p.page + 1) / p.total * 100)) : 0,
    })
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out.slice(0, limit)
}

// Favorited images as public records (most recently favorited first). Images
// that aren't in the index yet are still returned with a minimal shape so they
// remain viewable.
export function getFavoriteImages(limit = 24, manifest = loadManifestCache()) {
  ensureLoaded()
  const keys = loadFavorites().images
  const settings = loadSettings()
  const hidden = new Set(settings.hiddenAlbums)
  const known = knownAlbums(manifest, settings) // skip removed/deleted series
  const out = []
  for (let i = keys.length - 1; i >= 0 && out.length < limit; i--) {
    const key = keys[i]
    const sep = key.indexOf('||')
    if (sep < 0) continue
    const album = key.slice(0, sep)
    if (hidden.has(album)) continue
    if (known && !known.has(album)) continue
    const file = key.slice(sep + 2)
    const rec = byId.get(makeId(album, file))
    out.push(rec ? publicRecord(rec) : { id: makeId(album, file), album, file, chapter: chapterOf(file), tags: [] })
  }
  return out
}
