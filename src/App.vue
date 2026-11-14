<script setup>
import { ref, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import LanguageSwitcher from './components/LanguageSwitcher.vue'
import { useTheme } from './composables/useTheme'
import { useSafeMode } from './composables/useSafeMode'

const router = useRouter()
const route = useRoute()
const { t } = useI18n()
const { theme, toggle: toggleTheme } = useTheme()
// Load safe mode at app start so body.safe-mode is applied on every page right
// after a reload (it used to load only with the lazy Settings chunk).
useSafeMode()

const drawerOpen = ref(false)
const q = ref('')

function submitSearch() {
  const text = q.value.trim()
  router.push({ name: 'search', query: text ? { text } : {} })
  drawerOpen.value = false
}

// Close the mobile drawer whenever the route changes.
watch(() => route.fullPath, () => { drawerOpen.value = false })
</script>

<template>
  <div id="app">
    <!-- Left sidebar (Komga-style) -->
    <aside class="sidebar" :class="{ open: drawerOpen }">
      <div class="brand" @click="router.push('/')">
        <span class="brand-mark">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h7v7H4V4zm9 0h7v7h-7V4zM4 13h7v7H4v-7zm9 0h7v7h-7v-7z"/></svg>
        </span>
        <span class="brand-text">{{ t('app.title') }}</span>
      </div>

      <nav class="side-nav">
        <router-link to="/" class="side-link">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/></svg>
          <span>{{ t('nav.home') }}</span>
        </router-link>
        <router-link to="/library" class="side-link">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 6H2v14a2 2 0 0 0 2 2h14v-2H4V6zm16-4H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-1 9H9V9h10v2zm-4 4H9v-2h6v2zm4-8H9V5h10v2z"/></svg>
          <span>{{ t('nav.library') }}</span>
        </router-link>
        <router-link to="/timeline" class="side-link">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M22 16V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2zm-11-4 2.03 2.71L16 11l4 5H8l3-4zM2 6v14a2 2 0 0 0 2 2h14v-2H4V6H2z"/></svg>
          <span>{{ t('nav.timeline') }}</span>
        </router-link>
        <router-link to="/search" class="side-link">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1 1 14 9.5 4.49 4.49 0 0 1 9.5 14z"/></svg>
          <span>{{ t('nav.search') }}</span>
        </router-link>
        <router-link to="/history" class="side-link">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M13 3a9 9 0 0 0-9 9H1l3.89 3.89.07.14L9 12H6a7 7 0 1 1 2.05 4.95l-1.42 1.42A9 9 0 1 0 13 3zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z"/></svg>
          <span>{{ t('nav.history') }}</span>
        </router-link>
      </nav>

      <div class="side-bottom">
        <button class="side-link theme-toggle" @click="toggleTheme">
          <svg v-if="theme === 'dark'" viewBox="0 0 24 24" fill="currentColor"><path d="M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0-5v2m0 16v2M4.2 4.2l1.4 1.4m12.8 12.8 1.4 1.4M2 12h2m16 0h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
          <svg v-else viewBox="0 0 24 24" fill="currentColor"><path d="M12.3 4.9a7 7 0 1 0 6.8 8.7A8 8 0 0 1 12.3 4.9z"/></svg>
          <span>{{ theme === 'dark' ? t('theme.light') : t('theme.dark') }}</span>
        </button>
        <LanguageSwitcher />
        <router-link to="/settings" class="side-link">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.14 12.94a7.49 7.49 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.3 7.3 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.58.24-1.12.55-1.62.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.49 7.49 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.14.24.42.32.66.22l2.39-.96c.5.39 1.04.7 1.62.94l.36 2.54c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54c.58-.24 1.12-.55 1.62-.94l2.39.96c.24.1.52.02.66-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z"/></svg>
          <span>{{ t('app.settings') }}</span>
        </router-link>
      </div>
    </aside>

    <div class="scrim" v-if="drawerOpen" @click="drawerOpen = false"></div>

    <!-- Content column -->
    <div class="content">
      <header class="topbar">
        <button class="hamburger" @click="drawerOpen = !drawerOpen" :aria-label="t('nav.menu')">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M3 6h18v2H3V6zm0 5h18v2H3v-2zm0 5h18v2H3v-2z"/></svg>
        </button>
        <form class="top-search" @submit.prevent="submitSearch">
          <svg class="top-search-icon" viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1 1 14 9.5 4.49 4.49 0 0 1 9.5 14z"/></svg>
          <input v-model="q" :placeholder="t('search.fullTextPlaceholder')" />
        </form>
      </header>

      <main class="main">
        <router-view v-slot="{ Component }">
          <keep-alive include="AlbumList">
            <component :is="Component" />
          </keep-alive>
        </router-view>
      </main>
    </div>
  </div>
</template>

<style>
:root {
  --pa-bg: #16161b;
  --pa-panel: #20202a;
  --pa-panel-2: #2b2b35;
  --pa-accent: #ef8c3a;
  --pa-accent-soft: rgba(239, 140, 58, 0.16);
  --pa-text: #e7e7ea;
  --pa-muted: #9595a2;
  --pa-border: #30303a;
  --pa-sidebar: #1a1a20;
  --pa-topbar: #1a1a20;
  --pa-sidebar-w: 236px;
  --pa-topbar-h: 64px;
  --pa-hover: rgba(127, 127, 140, 0.14);
  --pa-shadow: rgba(0, 0, 0, 0.45);
  /* iOS/Android notch & home-indicator insets (viewport-fit=cover). */
  --pa-safe-top: env(safe-area-inset-top, 0px);
  --pa-safe-right: env(safe-area-inset-right, 0px);
  --pa-safe-bottom: env(safe-area-inset-bottom, 0px);
  --pa-safe-left: env(safe-area-inset-left, 0px);
  /* Offset for elements stuck below the topbar. */
  --pa-sticky-top: calc(var(--pa-topbar-h) + var(--pa-safe-top));
}

/* Light theme — same variable names, light values. Toggled via <html class="light">. */
:root.light {
  --pa-bg: #f3f3f6;
  --pa-panel: #ffffff;
  --pa-panel-2: #eaeaef;
  --pa-accent: #d9791b;
  --pa-accent-soft: rgba(217, 121, 27, 0.14);
  --pa-text: #20202a;
  --pa-muted: #6a6a76;
  --pa-border: #e2e2e9;
  --pa-sidebar: #ffffff;
  --pa-topbar: #ffffff;
  --pa-hover: rgba(20, 20, 30, 0.06);
  --pa-shadow: rgba(20, 20, 40, 0.14);
}

* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { max-width: 100%; overflow-x: hidden; }
/* Keep iOS Safari from inflating text in landscape. */
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }

body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  background: var(--pa-bg);
  color: var(--pa-text);
  -webkit-tap-highlight-color: transparent;
}

/* Avoid the double-tap-to-zoom delay on interactive elements. */
button, a, select, input, label { touch-action: manipulation; }

/* iOS Safari force-zooms the page when focusing form fields below 16px. */
@media (pointer: coarse) {
  input, select, textarea { font-size: 16px !important; }
}

#app { min-height: 100vh; min-height: 100dvh; }

/* ---- Sidebar ---- */
.sidebar {
  position: fixed;
  top: 0; left: 0; bottom: 0;
  width: calc(var(--pa-sidebar-w) + var(--pa-safe-left));
  padding-top: var(--pa-safe-top);
  padding-left: var(--pa-safe-left);
  background: var(--pa-sidebar);
  border-right: 1px solid var(--pa-border);
  display: flex;
  flex-direction: column;
  z-index: 200;
}
.brand {
  display: flex; align-items: center; gap: 10px;
  padding: 16px 18px; cursor: pointer;
  color: var(--pa-accent); font-weight: 700; font-size: 18px; letter-spacing: 0.5px;
}
.brand-mark { display: inline-flex; }
.brand-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.side-nav { display: flex; flex-direction: column; gap: 2px; padding: 8px; margin-top: 4px; }
.side-bottom { margin-top: auto; padding: 8px 8px calc(8px + var(--pa-safe-bottom)); display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--pa-border); }

.side-link {
  display: flex; align-items: center; gap: 14px;
  padding: 10px 14px; border-radius: 8px;
  color: var(--pa-text); text-decoration: none; font-size: 15px;
  transition: background 0.15s, color 0.15s;
}
.side-link svg { width: 22px; height: 22px; flex-shrink: 0; opacity: 0.85; }
.side-link:hover { background: var(--pa-hover); }
.theme-toggle {
  background: none; border: none; width: 100%; text-align: left;
  font: inherit; cursor: pointer;
}
.side-link.router-link-exact-active,
.side-link.router-link-active {
  background: var(--pa-accent-soft);
  color: var(--pa-accent);
}
/* keep parent links from being "active" everywhere */
.side-link[href="/"].router-link-active:not(.router-link-exact-active) {
  background: transparent; color: var(--pa-text);
}

.scrim { display: none; }

/* ---- Content column ---- */
.content { margin-left: calc(var(--pa-sidebar-w) + var(--pa-safe-left)); min-height: 100vh; min-height: 100dvh; }

.topbar {
  position: sticky; top: 0; z-index: 100;
  height: calc(var(--pa-topbar-h) + var(--pa-safe-top));
  display: flex; align-items: center; gap: 12px;
  padding: var(--pa-safe-top) calc(20px + var(--pa-safe-right)) 0 20px;
  background: var(--pa-topbar);
  border-bottom: 1px solid var(--pa-border);
}
.hamburger { display: none; background: none; border: none; color: var(--pa-text); cursor: pointer; padding: 10px; margin-left: -6px; border-radius: 8px; }
.hamburger:hover { background: var(--pa-hover); }

.top-search { position: relative; flex: 1; max-width: 520px; }
.top-search-icon {
  position: absolute; left: 12px; top: 50%; transform: translateY(-50%);
  width: 18px; height: 18px; color: var(--pa-muted); pointer-events: none;
}
.top-search input {
  width: 100%; background: var(--pa-panel); color: var(--pa-text);
  border: 1px solid var(--pa-border); border-radius: 999px;
  padding: 9px 14px 9px 38px; font-size: 14px; outline: none;
  transition: border-color 0.15s, background 0.15s;
}
.top-search input:focus { border-color: var(--pa-accent); background: var(--pa-panel-2); }

.main {
  max-width: 1600px; margin: 0 auto;
  padding: 24px calc(28px + var(--pa-safe-right)) calc(60px + var(--pa-safe-bottom)) calc(28px + var(--pa-safe-left));
}

@media (max-width: 900px) {
  .sidebar { transform: translateX(-100%); transition: transform 0.22s ease; }
  .sidebar.open { transform: translateX(0); box-shadow: 0 0 40px rgba(0,0,0,0.5); }
  .content { margin-left: 0; }
  .hamburger { display: inline-flex; }
  .topbar { padding-left: calc(14px + var(--pa-safe-left)); padding-right: calc(14px + var(--pa-safe-right)); }
  .scrim { display: block; position: fixed; inset: 0; background: rgba(0,0,0,0.5); z-index: 150; }
  .main { padding: 16px calc(14px + var(--pa-safe-right)) calc(60px + var(--pa-safe-bottom)) calc(14px + var(--pa-safe-left)); }
}

/* Touch devices have no hover: keep hover-revealed controls always visible. */
@media (hover: none) {
  .card-fav { opacity: 1 !important; }
}

/* Safe mode: blur thumbnails until hovered/focused. Toggled in Settings. */
.safe-mode img.thumb {
  filter: blur(18px);
  transition: filter 0.18s ease;
}
.safe-mode img.thumb:hover,
.safe-mode .reveal-safe img.thumb {
  filter: blur(0);
}

/* Shared tag-chip styling reused by Search / Home / Reader. */
.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 13px;
  background: var(--pa-panel-2);
  color: var(--pa-text);
  border: 1px solid var(--pa-border);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
  text-decoration: none;
}
.tag-chip:hover { border-color: var(--pa-accent); background: var(--pa-panel-2); }
.tag-chip .tag-count { color: var(--pa-muted); font-size: 12px; }
</style>
