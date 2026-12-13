<script setup>
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { API_BASE, thumbUrl, imgUrl, imageMetaUrl } from '../lib/api'
import { holdBackground } from '../lib/loadGate'
import { createImageLoader, Priority } from '../lib/imageLoader'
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

// ---- Image loading ---------------------------------------------------------
// The originals come from a NAS that serves one transfer at a time, so the
// reader never lets the browser decide what to fetch: every image it shows
// goes through one loader (strict priority, one original in flight, real
// cancellation; see lib/imageLoader.js), and an <img> only ever receives a URL
// the loader has already loaded, so rendering it never starts a download.
const RAPID_TURN_MS = 350   // page turns closer together than this = flipping through
const SETTLE_MS = 120       // ...then wait this long after the last one before fetching
const SCROLL_PLAN_MS = 150  // scroll-driven re-planning at most this often
const STRIP_OVERSCAN = 8    // strip items rendered beyond the visible ones
const STRIP_PRELOAD = 3     // ...and the ones whose thumbnails are requested
const CONT_AHEAD = 1        // continuous: viewport heights preloaded in the scroll direction
const CONT_BEHIND = 0.5     // ...and behind it

const loader = createImageLoader()
const pagedLoads = loader.group()  // page(s) on screen, their placeholders, neighbours
const stripLoads = loader.group()  // thumbnail strip
const contLoads = loader.group()   // continuous mode

// url -> 'loaded' | 'error'. Only the states rendering depends on are mirrored
// (queued/loading churn would re-render the whole reader for nothing).
const loadState = reactive(new Map())
const unsubscribeLoader = loader.subscribe((url, state, kind) => {
  if (state === 'loaded' || state === 'error') loadState.set(url, state)
  else loadState.delete(url)
  // A page on screen settling is what unlocks preloading its neighbours.
  if (kind === 'original' && (state === 'loaded' || state === 'error')) schedulePlan()
})
const isLoaded = (url) => loadState.get(url) === 'loaded'
const isFailed = (url) => loadState.get(url) === 'error'
const origOf = (i) => { const it = props.items[i]; return it ? imgUrl(it.album, it.file) : null }
const thumbOf = (i) => { const it = props.items[i]; return it ? thumbUrl(it.album, it.file) : null }

// Pages on screen in paged/double mode: the anchor, plus its right-hand
// neighbour in a double-page spread.
function focusIndexes(i = currentIndex.value) {
  if (i < 0 || !props.items[i]) return []
  return mode.value === 'double' && props.items[i + 1] ? [i, i + 1] : [i]
}

let travel = 1          // +1 forward / -1 backward, from the last page turn
let lastTurnAt = 0
let settleTimer = null
let deferred = false    // flipping through: no new focus request until it settles
let turnSettled = true  // SETTLE_MS passed since the last turn: preloading allowed

// Neighbours worth preloading, most likely next first: the direction of
// travel, then one step back (a spread each way in double mode).
function preloadIndexes(i) {
  const d = travel
  const order = mode.value === 'double'
    ? [i + 2 * d, i + 2 * d + 1, i - 2 * d, i - 2 * d + 1]
    : [i + d, i + 2 * d, i - d]
  const focus = focusIndexes(i)
  const out = []
  for (const j of order) {
    if (j >= 0 && j < props.items.length && !focus.includes(j) && !out.includes(j)) out.push(j)
  }
  return out
}

// Paged/double: the page(s) on screen first, always. Their originals are the
// only FOCUS originals; neighbours are requested only once those have
// settled, and everything outside the new window is released (aborted if in
// flight) on every turn.
function planPaged() {
  const focus = focusIndexes()
  const wants = []
  // Placeholders are tiny and normally already in the browser cache from the
  // grid, and they are the instant feedback, so they are never deferred.
  focus.forEach((f, k) => wants.push({ url: thumbOf(f), kind: 'thumb', priority: Priority.FOCUS, rank: k }))
  const busyOrDone = (u) => { const s = loader.status(u); return s === 'loading' || s === 'loaded' }
  // Preloads also wait for the turn to settle: an isolated turn onto an
  // already-loaded page would otherwise start its neighbours at once, only to
  // abort them if it was the first of a burst of turns.
  let settled = !deferred && turnSettled
  focus.forEach((f, k) => {
    const u = origOf(f)
    const s = loader.status(u)
    if (s !== 'loaded' && s !== 'error') settled = false
    // While flipping, keep only what's already loaded or on the wire.
    if (!deferred || busyOrDone(u)) wants.push({ url: u, priority: Priority.FOCUS, rank: k })
  })
  preloadIndexes(currentIndex.value).forEach((p, k) => {
    const u = origOf(p)
    // The lane holds one original, so these load one at a time in this
    // order. Before the focus has settled, don't start any, but don't throw
    // away a transfer already running (or a page already loaded) inside the
    // new window either: the loader preempts it if the focus needs the lane.
    if (settled || busyOrDone(u)) wants.push({ url: u, priority: Priority.NEAR, rank: k })
  })
  pagedLoads.sync(wants)
}

function onPageTurn(i, old) {
  const now = Date.now()
  const rapid = old >= 0 && now - lastTurnAt < RAPID_TURN_MS
  travel = old >= 0 && i < old ? -1 : 1
  lastTurnAt = now
  // Coming back to a page that failed earlier gives it a fresh attempt.
  for (const f of focusIndexes(i)) loader.retry(origOf(f))
  if (settleTimer) clearTimeout(settleTimer)
  // An isolated turn fetches its page at once. While turns keep coming
  // quickly (held arrow key, fast clicks/swipes) the placeholder still follows
  // every turn, but originals wait until the flipping pauses instead of
  // starting and aborting a NAS transfer for every page flown past.
  deferred = rapid
  turnSettled = false
  settleTimer = setTimeout(() => {
    settleTimer = null
    deferred = false
    turnSettled = true
    planAll()
  }, SETTLE_MS)
  schedulePlan()
}

// Re-plan once per tick however many things changed.
let planQueued = false
function schedulePlan() {
  if (planQueued) return
  planQueued = true
  queueMicrotask(() => { planQueued = false; planAll() })
}

function planAll() {
  if (!open.value) { stopLoads(); return }
  // On a mode switch the new view asks for its pages BEFORE the old view's
  // requests are released: the page on screen is usually wanted by both, and
  // releasing it first would abort its transfer only to start it again.
  if (isPaged.value) {
    contPlanner.stop()
    planPaged()
    contLoads.clear()
    if (mode.value !== 'paged') { stripLoads.clear(); stripPlanner.stop() }
  } else {
    stripLoads.clear()
    stripPlanner.stop()
    contPlanner.poke() // planContinuous releases the paged view's requests
  }
}

// Closed (or unmounting): nothing may keep loading. Loaded images stay in the
// loader's small LRU so reopening near the same page is instant.
function stopLoads() {
  if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
  deferred = false
  turnSettled = true
  stripPlanner.stop()
  contPlanner.stop()
  pagedLoads.clear()
  stripLoads.clear()
  contLoads.clear()
}

// Scroll-driven planning (strip, continuous): at most every SCROLL_PLAN_MS
// with a trailing run, and while content is flying past (a fling, a smooth
// scroll across the album) it waits for it to slow down, so items that are on
// screen for a few frames don't each start-and-abort a transfer.
function makeScrollPlanner(measure, run) {
  let timer = null
  let lastPos = null
  const tick = () => {
    timer = null
    const m = measure()
    if (m && lastPos !== null && Math.abs(m.pos - lastPos) > m.span * 1.5) {
      lastPos = m.pos
      timer = setTimeout(tick, SCROLL_PLAN_MS)
      return
    }
    lastPos = m ? m.pos : null
    run()
  }
  return {
    poke() {
      if (timer) return
      if (lastPos === null) { const m = measure(); lastPos = m ? m.pos : null }
      timer = setTimeout(tick, SCROLL_PLAN_MS)
    },
    now() {
      if (timer) { clearTimeout(timer); timer = null }
      const m = measure()
      lastPos = m ? m.pos : null
      run()
    },
    stop() {
      if (timer) { clearTimeout(timer); timer = null }
      lastPos = null
    },
  }
}

// What each on-screen page shows: its original once the loader has it, else
// its thumbnail as a placeholder, else nothing yet. Keyed per page, so the
// previous page's picture never lingers under the new page number.
const pageViews = computed(() => focusIndexes().map((i) => {
  const it = props.items[i]
  const orig = imgUrl(it.album, it.file)
  const base = { i, it, key: it.album + '/' + it.file }
  if (isLoaded(orig)) return { ...base, src: orig, state: 'loaded', ph: false, phStyle: null }
  const th = thumbUrl(it.album, it.file)
  const hasThumb = isLoaded(th)
  return {
    ...base,
    src: hasThumb ? th : undefined,
    state: isFailed(orig) ? 'error' : hasThumb ? 'placeholder' : 'pending',
    ph: true,
    phStyle: placeholderStyle(it),
  }
}))

// Thumbnails are 400x400 centre crops, not the page's shape. With known page
// dimensions the placeholder takes the page's own box under the current fit
// (nothing jumps when the original arrives) and shows the crop contained in
// it, which is exactly where that crop sits on the real page. Unknown shape:
// the small square as is, never stretched.
function placeholderStyle(it) {
  const spread = mode.value === 'double'
  if (!(it.w > 0 && it.h > 0)) {
    return { width: 'auto', height: 'auto', maxWidth: spread ? '50%' : '100%', maxHeight: '100%' }
  }
  const s = { aspectRatio: `${it.w} / ${it.h}` }
  if (fit.value === 'original' && !spread) { s.width = `${it.w}px`; s.height = 'auto' }
  return s
}

const focusOrigs = computed(() => (isPaged.value ? focusIndexes().map(origOf) : []))
const focusLoading = computed(() => focusOrigs.value.some((u) => !isLoaded(u) && !isFailed(u)))
const focusFailed = computed(() => focusOrigs.value.some(isFailed))
function retryFocus() {
  for (const u of focusOrigs.value) loader.retry(u)
  schedulePlan()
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

function setMode(m) {
  mode.value = m
  zoom.value = 1
  if (m === 'paged') centerStripView()
  nextTick(positionView)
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

watch(currentIndex, (i, old) => {
  if (i < 0) return
  zoom.value = 1
  if (isPaged.value) {
    onPageTurn(i, old)
    // On open, positionView() places the strip without animating.
    if (old >= 0) nextTick(scrollStripToCurrent)
  }
  reportProgress()
})

// ---- Thumbnail strip (windowed) -------------------------------------------
// Only the items around the visible part of the strip are rendered (spacers
// keep the full scroll width) and only the visible ones' thumbnails are
// requested, at the lowest priority: an album of hundreds of pages no longer
// means hundreds of <img>, nor hundreds of thumbnail requests (each uncached
// one makes the server read a whole original from the NAS).
const stripView = ref({ start: 0, end: -1 }) // rendered index range, inclusive
const stripMetrics = ref({ pitch: 64, gap: 6 }) // measured; CSS: 58px items + 6px gap
let stripRaf = 0

const stripIndexes = computed(() => {
  const out = []
  const end = Math.min(stripView.value.end, props.items.length - 1)
  for (let i = stripView.value.start; i <= end; i++) out.push(i)
  return out
})
// Spacer widths account for the flex gap next to them.
const stripLead = computed(() => {
  const { start } = stripView.value
  return start > 0 ? start * stripMetrics.value.pitch - stripMetrics.value.gap : 0
})
const stripTail = computed(() => {
  const last = props.items.length - 1
  const rest = last - Math.min(stripView.value.end, last)
  return rest > 0 ? rest * stripMetrics.value.pitch - stripMetrics.value.gap : 0
})

function setStripView(start, end) {
  const n = props.items.length
  const s = Math.max(0, Math.min(start, n - 1))
  const e = Math.min(n - 1, Math.max(end, s - 1))
  const v = stripView.value
  if (v.start !== s || v.end !== e) stripView.value = { start: s, end: e }
}
// Before the strip (re)appears: render something around the current page.
function centerStripView() {
  const c = Math.max(0, currentIndex.value)
  setStripView(c - 2 * STRIP_OVERSCAN, c + 2 * STRIP_OVERSCAN)
}
function stripPadLeft(el) {
  return parseFloat(getComputedStyle(el).paddingLeft) || 0
}
// Index range actually visible in the strip.
function stripVisible(el) {
  const pad = stripPadLeft(el)
  const p = stripMetrics.value.pitch
  return {
    first: Math.floor((el.scrollLeft - pad) / p),
    last: Math.floor((el.scrollLeft + el.clientWidth - pad) / p),
  }
}
function updateStripView() {
  const el = stripEl.value
  if (!el) return
  const { first, last } = stripVisible(el)
  setStripView(first - STRIP_OVERSCAN, last + STRIP_OVERSCAN)
}
function measureStrip() {
  const el = stripEl.value
  if (!el) return
  const a = el.querySelectorAll('.strip-item')
  if (a.length < 2) return
  const pitch = a[1].offsetLeft - a[0].offsetLeft
  if (pitch > 0 && pitch !== stripMetrics.value.pitch) {
    stripMetrics.value = { pitch, gap: Math.max(0, pitch - a[0].offsetWidth) }
  }
}
function onStripScroll() {
  if (!stripRaf) stripRaf = requestAnimationFrame(() => { stripRaf = 0; updateStripView() })
  stripPlanner.poke()
}
function planStrip() {
  const el = stripEl.value
  const n = props.items.length
  if (!open.value || mode.value !== 'paged' || !el || !n) { stripLoads.clear(); return }
  const { first, last } = stripVisible(el)
  const cur = currentIndex.value
  const wants = []
  for (let i = Math.max(0, first - STRIP_PRELOAD); i <= Math.min(n - 1, last + STRIP_PRELOAD); i++) {
    wants.push({ url: thumbOf(i), kind: 'thumb', priority: Priority.THUMB, rank: Math.abs(i - cur) })
  }
  stripLoads.sync(wants)
}
const stripPlanner = makeScrollPlanner(() => {
  const el = stripEl.value
  return el ? { pos: el.scrollLeft, span: el.clientWidth } : null
}, planStrip)

// Centre the current page in the strip. Arithmetic rather than
// scrollIntoView: in the windowed strip the target may not be rendered yet.
function scrollStripToCurrent(instant) {
  const el = stripEl.value
  if (!el || currentIndex.value < 0) return
  const { pitch, gap } = stripMetrics.value
  const left = stripPadLeft(el) + currentIndex.value * pitch + (pitch - gap) / 2 - el.clientWidth / 2
  el.scrollTo({ left: Math.max(0, left), behavior: instant === true ? 'auto' : 'smooth' })
  if (instant === true) updateStripView()
}
// When the strip is (re)created: measure it, jump to the current page without
// animating across the album, and request the visible thumbnails.
async function primeStrip() {
  if (!stripEl.value) return
  measureStrip()
  await nextTick()
  scrollStripToCurrent(true)
  stripPlanner.now()
}

// ---- Continuous mode --------------------------------------------------------
let contLastTop = 0
let contTravel = 1
// Originals in/near the viewport through the same loader: visible items
// first (nearest the middle of the screen first), then up to a viewport
// ahead in the scroll direction and half a viewport behind; whatever scrolled
// out of that window is released (aborted if still loading).
function planContinuous() {
  const el = continuousEl.value
  if (!open.value || mode.value !== 'continuous' || !el) { contLoads.clear(); return }
  const kids = el.children
  const n = Math.min(kids.length, props.items.length)
  const vh = el.clientHeight
  const top = el.scrollTop
  const bottom = top + vh
  const lo = top - vh * (contTravel < 0 ? CONT_AHEAD : CONT_BEHIND)
  const hi = bottom + vh * (contTravel < 0 ? CONT_BEHIND : CONT_AHEAD)
  const base = el.offsetTop // items' offsetTop shares the scroller's offsetParent
  // Items are stacked in order: binary-search the first one reaching `lo`.
  let a = 0
  let b = n
  while (a < b) {
    const m = (a + b) >> 1
    if (kids[m].offsetTop - base + kids[m].offsetHeight > lo) b = m
    else a = m + 1
  }
  const mid = (top + bottom) / 2
  const wants = []
  for (let i = a; i < n; i++) {
    const tp = kids[i].offsetTop - base
    if (tp >= hi) break
    const bt = tp + kids[i].offsetHeight
    const visible = bt > top && tp < bottom
    let rank
    if (visible) {
      rank = Math.abs((tp + bt) / 2 - mid)
    } else {
      const below = tp >= bottom
      rank = (below ? tp - bottom : top - bt) + (below === (contTravel >= 0) ? 0 : vh)
    }
    wants.push({ url: origOf(i), priority: visible ? Priority.FOCUS : Priority.NEAR, rank })
  }
  contLoads.sync(wants)
  pagedLoads.clear() // left over from paged mode until this view held its own (see planAll)
}
const contPlanner = makeScrollPlanner(() => {
  const el = continuousEl.value
  return el ? { pos: el.scrollTop, span: el.clientHeight } : null
}, planContinuous)

// Called when the continuous view is (re)created. Jumps without the CSS
// smooth scrolling: animating from the top through every page before the
// current one only delays (and churns) loading.
function scrollContinuousToCurrent() {
  const el = continuousEl.value
  if (!el || currentIndex.value < 0) return
  const target = el.querySelectorAll('.cont-item')[currentIndex.value]
  if (!target) return
  el.style.scrollBehavior = 'auto'
  target.scrollIntoView({ block: 'start' })
  el.style.scrollBehavior = ''
  contLastTop = el.scrollTop
}

// In continuous mode, keep the page counter in sync with what's on screen.
function onContinuousScroll() {
  const el = continuousEl.value
  if (!el) return
  const st = el.scrollTop
  if (st !== contLastTop) { contTravel = st > contLastTop ? 1 : -1; contLastTop = st }
  contPlanner.poke()
  const items = el.querySelectorAll('.cont-item')
  const mid = el.scrollTop + el.clientHeight / 2
  for (let i = 0; i < items.length; i++) {
    if (items[i].offsetTop + items[i].offsetHeight > mid) {
      if (i !== currentIndex.value) { currentIndex.value = i; emit('update:index', i) }
      break
    }
  }
}

// After opening or switching mode: put the current page in view and start
// the scroll-driven loading for that view.
function positionView() {
  if (!open.value) return
  if (mode.value === 'continuous') { scrollContinuousToCurrent(); contPlanner.now() }
  else if (mode.value === 'paged') primeStrip()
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

function onResize() {
  if (!open.value) return
  if (mode.value === 'paged') { updateStripView(); stripPlanner.poke() }
  else if (mode.value === 'continuous') contPlanner.poke()
}

watch(() => props.initialIndex, (val) => {
  if (val >= 0 && val < props.items.length) {
    currentIndex.value = val
    recordHistory(props.items[val])
    if (mode.value === 'paged') centerStripView()
    nextTick(positionView)
  } else if (val === -1) {
    currentIndex.value = -1
  }
})

watch(mode, () => { if (open.value) schedulePlan() })

// Changing the fit or opening the info drawer resizes the continuous view's
// pages without any scroll event: other pages may be in view now, and nothing
// loads unless it is planned.
watch([fit, showInfo], () => {
  if (open.value && mode.value === 'continuous') contPlanner.poke()
})

// Search/Timeline paginate (items grow); items may also be replaced.
watch([() => props.items, () => props.items.length], () => {
  if (!open.value) return
  if (mode.value === 'paged') { nextTick(updateStripView); stripPlanner.poke() }
  else if (mode.value === 'continuous') contPlanner.poke()
  schedulePlan()
})

// While open, the reader owns the network: background grid thumbnails pause
// (see lib/loadGate.js). Closing releases that and cancels everything in flight.
let releaseHold = null
watch(open, (v) => {
  document.body.style.overflow = v ? 'hidden' : ''
  if (v) {
    if (!releaseHold) releaseHold = holdBackground()
    schedulePlan()
  } else {
    if (releaseHold) { releaseHold(); releaseHold = null }
    stopLoads()
  }
})

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', onResize)
})
onUnmounted(() => {
  reportProgress(true)
  if (reportTimer) clearTimeout(reportTimer)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', onResize)
  document.body.style.overflow = ''
  if (releaseHold) { releaseHold(); releaseHold = null }
  if (stripRaf) { cancelAnimationFrame(stripRaf); stripRaf = 0 }
  stopLoads()
  unsubscribeLoader()
  loader.destroy()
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
            <!-- A page <img> only ever gets a URL the loader already holds: the
                 original once loaded (data-state="loaded"), before that the
                 page's thumbnail as a blurred placeholder (class is-ph). -->
            <template v-if="mode === 'paged'">
              <img
                v-for="pv in pageViews"
                :key="pv.key"
                class="paged-img"
                :class="{ 'is-ph': pv.ph }"
                :style="pv.ph ? [imgStyle, pv.phStyle] : imgStyle"
                :src="pv.src"
                :alt="pv.src ? pv.it.file : ''"
                :data-page="pv.i"
                :data-state="pv.state"
                draggable="false"
              />
            </template>
            <div v-else-if="mode === 'double'" class="spread">
              <img
                v-for="pv in pageViews"
                :key="pv.key"
                class="paged-img spread-img"
                :class="{ 'is-ph': pv.ph }"
                :style="pv.ph ? [spreadImgStyle, pv.phStyle] : spreadImgStyle"
                :src="pv.src"
                :alt="pv.src ? pv.it.file : ''"
                :data-page="pv.i"
                :data-state="pv.state"
                draggable="false"
              />
            </div>
          </div>
          <div v-if="focusLoading" class="load-bar" role="progressbar" :aria-label="t('reader.loading')"></div>
          <div v-if="focusFailed" class="load-error" role="alert">
            <span>{{ t('reader.loadFailed') }}</span>
            <button class="rbtn" @click="retryFocus">{{ t('reader.retry') }}</button>
          </div>
          <button v-if="canRight" class="nav nav-right" @click="onRight" aria-label="right">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
          </button>
        </div>

        <!-- Continuous (webtoon) mode -->
        <div v-else ref="continuousEl" class="continuous" @scroll.passive="onContinuousScroll">
          <div
            v-for="it in items"
            :key="it.album + '/' + it.file"
            class="cont-item"
            :style="{ aspectRatio: aspect(it) }"
          >
            <img v-if="isLoaded(imgUrl(it.album, it.file))" :src="imgUrl(it.album, it.file)" :alt="it.file" />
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

      <!-- Thumbnail strip (paged only), windowed -->
      <div v-if="mode === 'paged'" class="strip-wrap">
        <div ref="stripEl" class="strip" @scroll.passive="onStripScroll">
          <div v-if="stripLead > 0" class="strip-spacer" :style="{ width: stripLead + 'px' }"></div>
          <div
            v-for="i in stripIndexes"
            :key="items[i].album + '/' + items[i].file"
            class="strip-item"
            :class="{ active: i === currentIndex }"
            :data-index="i"
            @click="openAt(i)"
          >
            <img v-if="isLoaded(thumbOf(i))" :src="thumbOf(i)" :alt="items[i].file" />
          </div>
          <div v-if="stripTail > 0" class="strip-spacer" :style="{ width: stripTail + 'px' }"></div>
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
.paged-img { display: block; margin: auto; user-select: none; transition: filter 0.25s ease-out; }
.fit-width .paged-img { width: 100%; height: auto; }
.fit-height .paged-img { height: 100%; width: auto; }
.fit-original .paged-img { width: auto; height: auto; max-width: none; }
/* Placeholder: the page's (cached) thumbnail, blurred, in the page's box.
   When the original is ready the same element switches src and sharpens. */
.paged-img.is-ph { object-fit: contain; filter: blur(12px); background: #14141f; }

/* Loading feedback for the page(s) on screen. Appears only if loading takes a
   moment, so cached pages don't flash it. */
.load-bar {
  position: absolute; top: 0; left: 0; right: 0; height: 2px; overflow: hidden;
  z-index: 6; pointer-events: none;
  animation: fadeIn 0.2s ease 0.15s both;
}
.load-bar::after {
  content: ''; position: absolute; top: 0; bottom: 0; left: -30%; width: 30%;
  background: var(--pa-accent);
  animation: loadSlide 1.1s ease-in-out infinite;
}
@keyframes loadSlide { from { left: -30%; } to { left: 100%; } }
.load-error {
  position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 6;
  display: flex; align-items: center; gap: 12px;
  background: rgba(0,0,0,0.75); color: #fff; font-size: 14px;
  padding: 10px 14px; border-radius: 10px; max-width: calc(100% - 32px);
}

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
.cont-item img { display: block; width: 100%; height: 100%; object-fit: contain; animation: fadeIn 0.15s; }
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
  /* Visible slot while its thumbnail waits (it loads after the page on screen). */
  background: rgba(255,255,255,0.08);
}
.strip-item.active { opacity: 1; border-color: var(--pa-accent); }
.strip-item:hover { opacity: 0.85; }
.strip-item img { width: 100%; height: 100%; object-fit: cover; }
.strip-spacer { flex-shrink: 0; height: 1px; }

@media (prefers-reduced-motion: reduce) {
  .paged-img { transition: none; }
  .load-bar::after { animation-duration: 3s; }
}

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
