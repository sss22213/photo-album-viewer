import { reactive } from 'vue'
import { API_BASE } from '../lib/api'

// Shared, app-wide favorites state. Loaded once on first use; every component
// that calls useFavorites() reads and mutates the same reactive Sets, so a
// heart toggled in the reader instantly updates the library grid, home, etc.
const state = reactive({
  albums: new Set(),   // "source/name"
  images: new Set(),   // "source/name||file"
  loaded: false,
  loading: false,
})

export function imageKey(album, file) {
  return `${album}||${file}`
}

async function ensureLoaded() {
  if (state.loaded || state.loading) return
  state.loading = true
  try {
    const res = await fetch(`${API_BASE}/api/favorites`)
    const data = await res.json()
    state.albums = new Set(data.albums || [])
    state.images = new Set(data.images || [])
    state.loaded = true
  } catch {
    // leave empty; user can retry by reloading
  } finally {
    state.loading = false
  }
}

async function toggle(type, key) {
  const set = type === 'album' ? state.albums : state.images
  const want = !set.has(key)
  // Optimistic update.
  if (want) set.add(key)
  else set.delete(key)
  try {
    const res = await fetch(`${API_BASE}/api/favorites`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, key, value: want }),
    })
    if (!res.ok) throw new Error('request failed')
    const data = await res.json()
    if (data.favorite) set.add(key)
    else set.delete(key)
  } catch {
    // Revert on failure.
    if (want) set.delete(key)
    else set.add(key)
  }
}

export function useFavorites() {
  ensureLoaded()
  return {
    state,
    isAlbumFav: (name) => state.albums.has(name),
    isImageFav: (album, file) => state.images.has(imageKey(album, file)),
    toggleAlbum: (name) => toggle('album', name),
    toggleImage: (album, file) => toggle('image', imageKey(album, file)),
    imageKey,
  }
}
