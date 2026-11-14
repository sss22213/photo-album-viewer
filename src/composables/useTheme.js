import { ref } from 'vue'

// App-wide light/dark theme. The choice is persisted and applied by toggling a
// `light` class on <html>; all colors are CSS variables (see App.vue) so the
// whole UI switches at once.
const KEY = 'pa-theme'

function detectInitial() {
  try {
    const saved = localStorage.getItem(KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {}
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) return 'light'
  } catch {}
  return 'dark'
}

function applyTheme(t) {
  try { document.documentElement.classList.toggle('light', t === 'light') } catch {}
}

const theme = ref(detectInitial())
applyTheme(theme.value) // apply as early as this module is imported

export function useTheme() {
  function setTheme(t) {
    theme.value = t
    applyTheme(t)
    try { localStorage.setItem(KEY, t) } catch {}
  }
  function toggle() { setTheme(theme.value === 'dark' ? 'light' : 'dark') }
  return { theme, setTheme, toggle }
}
