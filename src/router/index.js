import { createRouter, createWebHistory } from 'vue-router'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'home', component: () => import('../views/Home.vue') },
    { path: '/library', name: 'albums', component: () => import('../views/AlbumList.vue') },
    { path: '/timeline', name: 'timeline', component: () => import('../views/Timeline.vue') },
    { path: '/search', name: 'search', component: () => import('../views/Search.vue') },
    { path: '/history', name: 'history', component: () => import('../views/History.vue') },
    { path: '/album/:name', name: 'album', component: () => import('../views/PhotoAlbum.vue') },
    { path: '/settings', name: 'settings', component: () => import('../views/Settings.vue') },
    { path: '/merged/:names', name: 'merged', component: () => import('../views/MergedAlbums.vue') },
    // Unknown URLs go home instead of rendering an empty content area.
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) return savedPosition
    // AlbumList is kept-alive and restores its own scroll via onActivated.
    if (to.name === 'albums') return false
    return { top: 0 }
  },
})

// After a redeploy the hashed route chunks of an already-open tab are gone, so
// the next lazy route fails to import (MIME/404 error) and nothing happens.
// Reload once to the target URL to pick up the new build. A sessionStorage flag
// (cleared after the next successful navigation) prevents a reload loop; if
// storage is unavailable we cannot guard, so we do not reload at all.
const CHUNK_RELOAD_KEY = 'photo-album-chunk-reload'
const CHUNK_ERROR_RE = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (CSS )?chunk .* failed/i

router.onError((err, to) => {
  if (CHUNK_ERROR_RE.test(String((err && err.message) || err))) {
    let reload = false
    try {
      if (!sessionStorage.getItem(CHUNK_RELOAD_KEY)) { // not already reloaded once
        sessionStorage.setItem(CHUNK_RELOAD_KEY, '1')
        reload = true
      }
    } catch {}
    if (reload) { window.location.assign((to && to.fullPath) || window.location.href); return }
  }
  // Registering onError replaces vue-router's default logging; keep it.
  console.error(err)
})

router.afterEach((to, from, failure) => {
  if (failure) return
  try { if (sessionStorage.getItem(CHUNK_RELOAD_KEY)) sessionStorage.removeItem(CHUNK_RELOAD_KEY) } catch {}
})

export default router
