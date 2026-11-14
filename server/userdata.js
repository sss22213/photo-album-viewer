import path from 'path'
import fs from 'fs'
import { CACHE_DIR, ensureDir, writeFileAtomic } from './store.js'

// ---------------------------------------------------------------------------
// User data: favorites + reading progress.
//
// Both live as plain JSON inside CACHE_DIR (same convention as settings.json
// and manifest.json) so a single mounted volume persists all state. This is a
// single-user self-hosted app, so last-write-wins file storage is fine.
// ---------------------------------------------------------------------------

const FAVORITES_FILE = path.join(CACHE_DIR, 'favorites.json')
const PROGRESS_FILE = path.join(CACHE_DIR, 'progress.json')
const HISTORY_FILE = path.join(CACHE_DIR, 'history.json')
const HISTORY_CAP = 300

// ---- Favorites -------------------------------------------------------------
// Shape: { albums: ["source/name", ...], images: ["source/name||file", ...] }
// Image keys are the human-readable `${album}||${file}` so the frontend can
// build them directly without base64. `file` may contain a chapter subpath.

export function loadFavorites() {
  try {
    if (fs.existsSync(FAVORITES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf8'))
      return {
        albums: Array.isArray(raw.albums) ? raw.albums : [],
        images: Array.isArray(raw.images) ? raw.images : [],
      }
    }
  } catch {}
  return { albums: [], images: [] }
}

export function saveFavorites(fav) {
  try {
    ensureDir(CACHE_DIR)
    writeFileAtomic(FAVORITES_FILE, JSON.stringify({
      albums: fav.albums || [],
      images: fav.images || [],
    }, null, 2))
  } catch (e) {
    console.error('Failed to save favorites:', e.message)
  }
}

export function imageKey(album, file) {
  return `${album}||${file}`
}

// Toggle (or explicitly set) a favorite. Returns the resulting boolean state.
export function toggleFavorite(type, key, value) {
  const fav = loadFavorites()
  const arr = type === 'album' ? fav.albums : fav.images
  const idx = arr.indexOf(key)
  const has = idx !== -1
  const want = typeof value === 'boolean' ? value : !has
  if (want && !has) arr.push(key)
  else if (!want && has) arr.splice(idx, 1)
  saveFavorites(fav)
  return want
}

export function isFavorite(type, key) {
  const fav = loadFavorites()
  return (type === 'album' ? fav.albums : fav.images).includes(key)
}

// ---- Reading progress ------------------------------------------------------
// Shape: { "source/name": { page, total, file, chapter|null, updatedAt, completed } }
// Keyed per album ("work"). `page` is a 0-based index into the work's page list
// (or the chapter's page list when `chapter` is set).

export function loadProgress() {
  try {
    if (fs.existsSync(PROGRESS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'))
      return (raw && typeof raw === 'object') ? raw : {}
    }
  } catch {}
  return {}
}

export function saveProgress(p) {
  try {
    ensureDir(CACHE_DIR)
    writeFileAtomic(PROGRESS_FILE, JSON.stringify(p, null, 2))
  } catch (e) {
    console.error('Failed to save progress:', e.message)
  }
}

export function setProgress(album, data = {}) {
  const p = loadProgress()
  const prev = p[album] || {}
  const page = data.page != null ? data.page : (prev.page || 0)
  const total = data.total != null ? data.total : (prev.total || 0)
  const completed = typeof data.completed === 'boolean'
    ? data.completed
    : (total ? page >= total - 1 : (prev.completed || false))
  const entry = {
    page,
    total,
    file: data.file != null ? data.file : (prev.file || null),
    chapter: data.chapter !== undefined ? data.chapter : (prev.chapter || null),
    updatedAt: Date.now(),
    completed,
  }
  p[album] = entry
  saveProgress(p)
  return entry
}

export function getProgress(album) {
  return loadProgress()[album] || null
}

// ---- Viewing history -------------------------------------------------------
// Shape: [{ album, file, ts }, ...] newest-first, deduped by image, capped.

export function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'))
      return Array.isArray(raw) ? raw : []
    }
  } catch {}
  return []
}

function saveHistory(list) {
  try {
    ensureDir(CACHE_DIR)
    writeFileAtomic(HISTORY_FILE, JSON.stringify(list))
  } catch (e) {
    console.error('Failed to save history:', e.message)
  }
}

export function addHistory(album, file) {
  if (!album || !file) return loadHistory()
  const key = imageKey(album, file)
  let list = loadHistory().filter(e => imageKey(e.album, e.file) !== key)
  list.unshift({ album, file, ts: Date.now() })
  if (list.length > HISTORY_CAP) list = list.slice(0, HISTORY_CAP)
  saveHistory(list)
  return list
}

export function clearHistory() {
  saveHistory([])
  return []
}
