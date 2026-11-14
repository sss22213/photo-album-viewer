<script setup>
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { API_BASE, thumbUrl, imgUrl, imageMetaUrl } from '../lib/api'
import FavoriteButton from './FavoriteButton.vue'

// A Kavita-style reader. Consumers pass a normalized `items` array of
// { album, file, tags?, model?, size?, seed? } plus an initialIndex. Opening
// is driven by initialIndex (>= 0 opens, -1 closes).
const props = defineProps({
  items: { type: Array, required: true },
  initialIndex: { type: Number, default: -1 },
  // When set ({ album, chapter?, total?, lastChapter? }) the reader records reading progress
  // for that "work" as the user turns pages. Omit for ad-hoc browsing
  // (home/search/timeline) where progress shouldn't be tracked.
  context: { type: Object, default: null },
})
// `progress-saved` fires once the final (on-close) progress PUT has settled, so
// the parent can re-read progress without racing that write.
const emit = defineEmits(['close', 'update:index', 'progress-saved'])

const { t } = useI18n()
const router = useRouter()

const PREF_KEY = 'photo-album-reader'
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}')
    return {
      mode: ['paged', 'continuous', 'double'].includes(p.mode) ? p.mode : 'paged',
      fit: ['width', 'height', 'original'].includes(p.fit) ? p.fit : 'width',
      direction: p.direction === 'rtl' ? 'rtl' : 'ltr',
    }
  } catch { return { mode: 'paged', fit: 'width', direction: 'ltr' } }
}
const prefs = loadPrefs()
const mode = ref(prefs.mode)            // 'paged' | 'double' | 'continuous'
const fit = ref(prefs.fit)              // 'width' | 'height' | 'original'
const direction = ref(prefs.direction)  // 'ltr' | 'rtl' (manga right-to-left)
const zoom = ref(1)                     // 1..5, session-only
const showInfo = ref(false)

watch([mode, fit, direction], () => {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({
      mode: mode.value, fit: fit.value, direction: direction.value,
    }))
  } catch {}
})

// Whether the current mode turns discrete pages (vs continuous scroll).
const isPaged = computed(() => mode.value === 'paged' || mode.value === 'double')
const step = computed(() => (mode.value === 'double' ? 2 : 1))

const currentIndex = ref(-1)
const open = computed(() => currentIndex.value >= 0)
const continuousEl = ref(null)
const stripEl = ref(null)
const pagedScrollEl = ref(null)

const current = computed(() => (currentIndex.value >= 0 ? props.items[currentIndex.value] : null))

// Lazily enrich the info panel with indexed metadata (tags/model/seed) when an
// item doesn't already carry it (e.g. opened from the album view).
const metaCache = ref({})
const currentMeta = computed(() => {
  const base = current.value
  if (!base) return null
  const extra = metaCache.value[`${base.album}||${base.file}`] || {}
  return { ...extra, ...base, tags: (base.tags && base.tags.length) ? base.tags : extra.tags }
})
watch([showInfo, current], async () => {
  const it = current.value
  if (!showInfo.value || !it) return
  if (it.tags && it.tags.length) return
  const key = `${it.album}||${it.file}`
  if (metaCache.value[key]) return
  try {
    const r = await fetch(imageMetaUrl(it.album, it.file))
    if (r.ok) metaCache.value = { ...metaCache.value, [key]: await r.json() }
  } catch {}
})
const multiAlbum = computed(() => {
  if (props.items.length < 2) return false
  const a = props.items[0].album
  return props.items.some(it => it.album !== a)
})

// ---- Reading progress (only when a `context` is supplied) ----------------
let reportTimer = null
function reportProgress(immediate = false) {
  const ctx = props.context
  if (!ctx || !ctx.album || currentIndex.value < 0) return
  const it = props.items[currentIndex.value]
  const payload = {
    album: ctx.album,
    chapter: ctx.chapter || (it && it.chapter) || null,
    page: currentIndex.value,
    total: ctx.total || props.items.length,
    file: it ? it.file : null,
  }
  // Page/total are per chapter, so the server's `page >= total-1` rule would
  // mark the whole series read at the end of any chapter. Only the last
  // chapter (or a flat series) may complete it.
  if (ctx.chapter && ctx.lastChapter === false) payload.completed = false
  const send = () => {
    let req
    try {
      req = fetch(`${API_BASE}/api/progress`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      })
    } catch (e) { req = Promise.reject(e) }
    return req.catch(() => {})
  }
  if (reportTimer) { clearTimeout(reportTimer); reportTimer = null }
  if (immediate) send().then(() => emit('progress-saved'))
  else reportTimer = setTimeout(send, 600)
}

// Record the opened image into viewing history (fire-and-forget).
function recordHistory(it) {
  if (!it || !it.album || !it.file) return
  try {
    fetch(`${API_BASE}/api/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ album: it.album, file: it.file }),
      keepalive: true,
    })
  } catch {}
}

function aspect(it) {
  if (it && it.w && it.h) return `${it.w} / ${it.h}`
  return '1 / 1'
}

function openAt(i) {
  if (i < 0 || i >= props.items.length) return
  currentIndex.value = i
  emit('update:index', i)
}
function close() {
  reportProgress(true)
  currentIndex.value = -1
  emit('close')
  emit('update:index', -1)
}
// Logical navigation: prev = lower index, next = higher index. Step is 2 in
// double-page mode. Spatial mapping to left/right keys & buttons is handled by
// onLeft/onRight so right-to-left (manga) reading works.
function prev() { if (currentIndex.value > 0) openAt(Math.max(0, currentIndex.value - step.value)) }
function next() {
  const last = props.items.length - 1
  if (currentIndex.value < last) openAt(Math.min(last, currentIndex.value + step.value))
}
function onLeft() { direction.value === 'rtl' ? next() : prev() }
function onRight() { direction.value === 'rtl' ? prev() : next() }
const canLeft = computed(() => direction.value === 'rtl'
  ? currentIndex.value < props.items.length - 1
  : currentIndex.value > 0)
const canRight = computed(() => direction.value === 'rtl'
  ? currentIndex.value > 0
  : currentIndex.value < props.items.length - 1)

// The two pages shown in double mode. Visual left/right order is decided in CSS
// (row-reverse for RTL); `currentIndex` stays the logical anchor.
const pair = computed(() => {
  if (mode.value !== 'double' || currentIndex.value < 0) return []
  return [props.items[currentIndex.value], props.items[currentIndex.value + 1]].filter(Boolean)
})

function setMode(m) {
  mode.value = m
  zoom.value = 1
  if (m === 'continuous') nextTick(scrollContinuousToCurrent)
  else nextTick(scrollStripToCurrent)
}
function cycleFit() {
  fit.value = fit.value === 'width' ? 'height' : fit.value === 'height' ? 'original' : 'width'
  zoom.value = 1
}
function toggleDirection() { direction.value = direction.value === 'ltr' ? 'rtl' : 'ltr' }

// ---- Zoom ----------------------------------------------------------------
function zoomIn() { zoom.value = Math.min(5, Math.round((zoom.value + 0.25) * 100) / 100) }
function zoomOut() { zoom.value = Math.max(1, Math.round((zoom.value - 0.25) * 100) / 100) }
function zoomReset() { zoom.value = 1 }
function onWheel(e) {
  if (!e.ctrlKey) return
  e.preventDefault()
  e.deltaY < 0 ? zoomIn() : zoomOut()
}
// Inline sizing that layers zoom on top of the active fit mode, so the scroll
// container can pan a zoomed page.
const imgStyle = computed(() => {
  const z = zoom.value
  if (z === 1) return {}
  if (fit.value === 'width') return { width: (100 * z) + '%', height: 'auto', maxWidth: 'none' }
  if (fit.value === 'height') return { height: (100 * z) + '%', width: 'auto', maxWidth: 'none' }
  return { transform: `scale(${z})`, transformOrigin: 'center center' }
})
// Double-page: each page takes half the width at zoom 1, or full height when
// fitting by height; zoom scales from there.
const spreadImgStyle = computed(() => {
  const z = zoom.value
  if (fit.value === 'height') return { height: (100 * z) + '%', width: 'auto', maxWidth: 'none' }
  return { width: (50 * z) + '%', height: 'auto', maxWidth: 'none' }
})

// Preload neighbours in paged mode.
watch(currentIndex, (i) => {
  if (i < 0) return
  zoom.value = 1
  for (const j of [i + 1, i + 2, i - 1]) {
    const it = props.items[j]
    if (it) { const img = new Image(); img.src = imgUrl(it.album, it.file) }
  }
  if (isPaged.value) nextTick(scrollStripToCurrent)
  reportProgress()
})

function scrollStripToCurrent() {
  const el = stripEl.value
  if (!el || currentIndex.value < 0) return
  const target = el.querySelectorAll('.strip-item')[currentIndex.value]
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
}
function scrollContinuousToCurrent() {
  const el = continuousEl.value
  if (!el || currentIndex.value < 0) return
  const target = el.querySelectorAll('.cont-item')[currentIndex.value]
  if (target) target.scrollIntoView({ block: 'start' })
}

// In continuous mode, keep the page counter in sync with what's on screen.
function onContinuousScroll() {
  const el = continuousEl.value
  if (!el) return
  const items = el.querySelectorAll('.cont-item')
  const mid = el.scrollTop + el.clientHeight / 2
  for (let i = 0; i < items.length; i++) {
    if (items[i].offsetTop + items[i].offsetHeight > mid) {
      if (i !== currentIndex.value) { currentIndex.value = i; emit('update:index', i) }
      break
    }
  }
}

function goToTag(tag) {
  close()
  router.push({ name: 'search', query: { include: tag } })
}

// ---- Touch (swipe) page turning for phones/tablets -------------------------
let touchStartX = 0
let touchStartY = 0
let touchTracking = false
function onTouchStart(e) {
  if (e.touches.length !== 1) { touchTracking = false; return }
  touchTracking = true
  touchStartX = e.touches[0].clientX
  touchStartY = e.touches[0].clientY
}
function onTouchEnd(e) {
  if (!touchTracking || !isPaged.value) return
  touchTracking = false
  // A zoomed or horizontally scrollable page means the finger is panning.
  if (zoom.value > 1) return
  const el = pagedScrollEl.value
  if (el && el.scrollWidth > el.clientWidth + 1) return
  const t = e.changedTouches[0]
  const dx = t.clientX - touchStartX
  const dy = t.clientY - touchStartY
  if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.2) return
  dx < 0 ? onRight() : onLeft()
}

function onKeydown(e) {
  if (!open.value) return
  switch (e.key) {
    case 'Escape': close(); return
    case 'f': case 'F': cycleFit(); return
    case 'm': case 'M': setMode(mode.value === 'continuous' ? 'paged' : 'continuous'); return
    case 'd': case 'D': setMode(mode.value === 'double' ? 'paged' : 'double'); return
    case 'r': case 'R': toggleDirection(); return
    case 'i': case 'I': showInfo.value = !showInfo.value; return
    case '+': case '=': e.preventDefault(); zoomIn(); return
    case '-': case '_': e.preventDefault(); zoomOut(); return
    case '0': zoomReset(); return
  }
  if (isPaged.value) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); onLeft() }
    else if (e.key === 'ArrowRight') { e.preventDefault(); onRight() }
    else if (e.key === ' ') { e.preventDefault(); next() }
  }
}

watch(() => props.initialIndex, (val) => {
  if (val >= 0 && val < props.items.length) {
    currentIndex.value = val
    recordHistory(props.items[val])
    nextTick(() => {
      if (mode.value === 'continuous') scrollContinuousToCurrent()
      else scrollStripToCurrent()
    })
  } else if (val === -1) {
    currentIndex.value = -1
  }
})

watch(open, (v) => { document.body.style.overflow = v ? 'hidden' : '' })

onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => {
  reportProgress(true)
  if (reportTimer) clearTimeout(reportTimer)
  window.removeEventListener('keydown', onKeydown)
  document.body.style.overflow = ''
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="reader" :class="[`fit-${fit}`, `dir-${direction}`, `mode-${mode}`]">
      <!-- Top bar -->
      <div class="reader-bar">
        <button class="rbtn" @click="close" :title="t('reader.close')">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
        </button>
        <span class="counter">{{ t('reader.page', { current: currentIndex + 1, total: items.length }) }}</span>
        <span v-if="multiAlbum && current" class="album-tag">{{ current.album }}</span>
        <div class="spacer"></div>

        <!-- Reading mode -->
        <div class="seg">
          <button class="seg-btn" :class="{ active: mode === 'paged' }" @click="setMode('paged')">{{ t('reader.paged') }}</button>
          <button class="seg-btn" :class="{ active: mode === 'double' }" @click="setMode('double')">{{ t('reader.double') }}</button>
          <button class="seg-btn" :class="{ active: mode === 'continuous' }" @click="setMode('continuous')">{{ t('reader.continuous') }}</button>
        </div>

        <!-- Reading direction (paged/double only) -->
        <button v-if="isPaged" class="rbtn text" @click="toggleDirection" :title="t('reader.direction')">
          {{ direction === 'ltr' ? t('reader.ltr') : t('reader.rtl') }}
        </button>

        <!-- Zoom (paged/double only) -->
        <div v-if="isPaged" class="seg zoom">
          <button class="seg-btn" @click="zoomOut" :disabled="zoom <= 1" :title="t('reader.zoomOut')">−</button>
          <button class="seg-btn zoom-val" @click="zoomReset" :title="t('reader.zoomReset')">{{ Math.round(zoom * 100) }}%</button>
          <button class="seg-btn" @click="zoomIn" :disabled="zoom >= 5" :title="t('reader.zoomIn')">+</button>
        </div>

        <button class="rbtn text" @click="cycleFit">
          {{ fit === 'width' ? t('reader.fitWidth') : fit === 'height' ? t('reader.fitHeight') : t('reader.fitOriginal') }}
        </button>
        <FavoriteButton v-if="current" type="image" :album="current.album" :file="current.file" :size="20" />
        <button class="rbtn" :class="{ active: showInfo }" @click="showInfo = !showInfo" :title="t('reader.info')">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M11 9h2V7h-2m1 13c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8m0-18C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2m-1 15h2v-6h-2v6z"/></svg>
        </button>
      </div>

      <div class="reader-body">
        <!-- Paged / double-page mode -->
        <div v-if="isPaged" class="paged" @wheel="onWheel" @touchstart.passive="onTouchStart" @touchend.passive="onTouchEnd">
          <button v-if="canLeft" class="nav nav-left" @click="onLeft" aria-label="left">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>
          </button>
          <div ref="pagedScrollEl" class="paged-scroll">
            <img
              v-if="mode === 'paged' && current"
              class="paged-img"
              :style="imgStyle"
              :src="imgUrl(current.album, current.file)"
              :alt="current.file"
              draggable="false"
            />
            <div v-else-if="mode === 'double'" class="spread">
              <img
                v-for="it in pair"
                :key="it.album + '/' + it.file"
                class="paged-img spread-img"
                :style="spreadImgStyle"
                :src="imgUrl(it.album, it.file)"
                :alt="it.file"
                draggable="false"
              />
            </div>
          </div>
          <button v-if="canRight" class="nav nav-right" @click="onRight" aria-label="right">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
          </button>
        </div>

        <!-- Continuous (webtoon) mode -->
        <div v-else ref="continuousEl" class="continuous" @scroll.passive="onContinuousScroll">
          <div
            v-for="(it, i) in items"
            :key="it.album + '/' + it.file"
            class="cont-item"
            :style="{ aspectRatio: aspect(it) }"
          >
            <img :src="imgUrl(it.album, it.file)" :alt="it.file" loading="lazy" />
          </div>
        </div>

        <!-- Info drawer -->
        <aside v-if="showInfo && currentMeta" class="info">
          <div class="info-row" v-if="currentMeta.model"><span class="info-k">{{ t('reader.model') }}</span><span class="info-v">{{ currentMeta.model }}</span></div>
          <div class="info-row" v-if="currentMeta.size"><span class="info-k">{{ t('reader.size') }}</span><span class="info-v">{{ currentMeta.size }}</span></div>
          <div class="info-row" v-if="currentMeta.seed"><span class="info-k">{{ t('reader.seed') }}</span><span class="info-v">{{ currentMeta.seed }}</span></div>
          <div class="info-tags" v-if="currentMeta.tags && currentMeta.tags.length">
            <div class="info-k">{{ t('reader.tags') }}</div>
            <div class="tag-wrap">
              <button v-for="tg in currentMeta.tags" :key="tg" class="tag-chip" @click="goToTag(tg)">{{ tg }}</button>
            </div>
          </div>
        </aside>
      </div>

      <!-- Thumbnail strip (paged only) -->
      <div v-if="mode === 'paged'" class="strip-wrap">
        <div ref="stripEl" class="strip">
          <div
            v-for="(it, i) in items"
            :key="it.album + '/' + it.file"
            class="strip-item"
            :class="{ active: i === currentIndex }"
            @click="openAt(i)"
          >
            <img :src="thumbUrl(it.album, it.file)" :alt="it.file" loading="lazy" />
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.reader {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  background: #0a0a12;
  animation: fadeIn 0.15s;
}
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }

.reader-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: calc(8px + var(--pa-safe-top)) calc(14px + var(--pa-safe-right)) 8px calc(14px + var(--pa-safe-left));
  background: rgba(0,0,0,0.55);
  flex-shrink: 0;
}
.spacer { flex: 1; }
.counter { color: #fff; font-size: 14px; opacity: 0.85; font-variant-numeric: tabular-nums; }
.album-tag {
  color: #fff; font-size: 12px; opacity: 0.7;
  max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.rbtn {
  display: inline-flex; align-items: center; justify-content: center;
  background: rgba(255,255,255,0.08); color: #fff; border: none;
  padding: 7px 10px; border-radius: 8px; cursor: pointer;
  font-size: 13px; transition: background 0.15s;
}
.rbtn.text { padding: 7px 12px; }
.rbtn:hover { background: rgba(255,255,255,0.18); }
.rbtn.active { background: var(--pa-accent); }

.seg { display: inline-flex; background: rgba(255,255,255,0.08); border-radius: 8px; overflow: hidden; }
.seg-btn { background: transparent; color: #fff; border: none; padding: 7px 12px; cursor: pointer; font-size: 13px; }
.seg-btn.active { background: var(--pa-accent); }
.seg-btn:disabled { opacity: 0.4; cursor: default; }
.seg.zoom .seg-btn { padding: 7px 10px; min-width: 30px; font-size: 15px; line-height: 1; }
.seg.zoom .zoom-val { min-width: 54px; font-size: 12px; font-variant-numeric: tabular-nums; }

.reader-body { flex: 1; position: relative; overflow: hidden; display: flex; }

/* Paged */
.paged { flex: 1; position: relative; display: flex; align-items: center; justify-content: center; overflow: hidden; }
.paged-scroll { width: 100%; height: 100%; overflow: auto; display: flex; align-items: center; justify-content: center; }
.paged-img { display: block; margin: auto; user-select: none; }
.fit-width .paged-img { width: 100%; height: auto; }
.fit-height .paged-img { height: 100%; width: auto; }
.fit-original .paged-img { width: auto; height: auto; max-width: none; }

.nav {
  position: absolute; top: 50%; transform: translateY(-50%);
  background: rgba(0,0,0,0.4); border: none; color: #fff; cursor: pointer;
  padding: 10px; border-radius: 50%; opacity: 0.65; z-index: 5;
  transition: opacity 0.2s, background 0.2s;
}
.nav:hover { opacity: 1; background: rgba(0,0,0,0.7); }
.nav-left { left: calc(14px + var(--pa-safe-left)); }
.nav-right { right: calc(14px + var(--pa-safe-right)); }

/* Double-page spread */
.spread { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; }
.dir-rtl .spread { flex-direction: row-reverse; }
.spread-img { display: block; }

/* Continuous */
.continuous { flex: 1; overflow-y: auto; overflow-x: hidden; scroll-behavior: smooth; overscroll-behavior: contain; }
.cont-item { width: 100%; margin: 0 auto 2px; background: #14141f; }
.cont-item img { display: block; width: 100%; height: 100%; object-fit: contain; }
.fit-height .cont-item { aspect-ratio: auto !important; height: calc(100vh - 56px); height: calc(100dvh - 56px); }
.fit-height .cont-item img { height: 100%; width: auto; margin: 0 auto; }
.fit-original .cont-item img { width: auto; max-width: 100%; margin: 0 auto; }

/* Info drawer */
.info {
  width: 320px; flex-shrink: 0; background: rgba(0,0,0,0.6); color: #fff;
  padding: 16px calc(16px + var(--pa-safe-right)) 16px 16px;
  overflow-y: auto; overscroll-behavior: contain;
  border-left: 1px solid rgba(255,255,255,0.08);
}
.info-row { display: flex; gap: 10px; margin-bottom: 10px; font-size: 14px; }
.info-k { color: var(--pa-accent); font-size: 12px; min-width: 52px; flex-shrink: 0; }
.info-v { word-break: break-word; }
.info-tags { margin-top: 8px; }
.tag-wrap { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }

/* Strip */
.strip-wrap { flex-shrink: 0; padding: 8px 0 calc(8px + var(--pa-safe-bottom)); background: rgba(0,0,0,0.5); }
.strip { display: flex; gap: 6px; padding: 0 calc(14px + var(--pa-safe-right)) 0 calc(14px + var(--pa-safe-left)); overflow-x: auto; scrollbar-width: none; }
.strip::-webkit-scrollbar { display: none; }
.strip-item {
  flex-shrink: 0; width: 58px; height: 58px; border-radius: 6px; overflow: hidden;
  cursor: pointer; opacity: 0.4; border: 2px solid transparent; transition: opacity 0.2s, border-color 0.2s;
}
.strip-item.active { opacity: 1; border-color: var(--pa-accent); }
.strip-item:hover { opacity: 0.85; }
.strip-item img { width: 100%; height: 100%; object-fit: cover; }

@media (max-width: 700px) {
  .info { position: absolute; right: 0; top: 0; bottom: 0; width: 80%; max-width: 320px; }
  .seg-btn, .rbtn { padding: 6px 9px; font-size: 12px; }
  .album-tag { display: none; }
  /* Many controls — let the bar scroll horizontally instead of overflowing. */
  .reader-bar { flex-wrap: nowrap; overflow-x: auto; gap: 6px; scrollbar-width: none; }
  .reader-bar::-webkit-scrollbar { display: none; }
  .reader-bar > * { flex-shrink: 0; }
  .reader-bar .spacer { display: none; }
  .counter { font-size: 12px; }
}
</style>
