import { ref, watch } from 'vue'

// Safe mode = blur thumbnails until hover/focus. Off by default. Persisted in
// localStorage and shared as a single reactive source across all components.
const KEY = 'photo-album-safe-mode'
// Storage access can throw (blocked site data); default to off then.
function readStored() {
  try { return localStorage.getItem(KEY) === '1' } catch { return false }
}
const safeMode = ref(readStored())

function apply(v) {
  document.body.classList.toggle('safe-mode', !!v)
}
apply(safeMode.value)

watch(safeMode, (v) => {
  try { localStorage.setItem(KEY, v ? '1' : '0') } catch {}
  apply(v)
})

export function useSafeMode() {
  return { safeMode }
}
