// v-lazy-src="url": viewport-aware, cancellable loading for background
// thumbnails (grids and rails).
//
//   <img class="thumb" v-lazy-src="thumbUrl(album, file)" :alt="file">
//
// Why not <img loading="lazy">: an uncached thumbnail makes the server read the
// full original from the NAS, and the NAS serves roughly one transfer at a
// time. Native lazy loading starts far outside the viewport, can't be told to
// stop, and serves its queue FIFO, so after a fast scroll the thumbnails on
// screen wait behind ones scrolled past long ago, and an opened Reader waits
// behind the whole grid. This directive instead:
//   - sets the real URL only while the image is in or near the visible area,
//     also inside scrolling rails (Home rows) and other scroll containers;
//   - aborts a request whose image leaves that zone before it has loaded, and
//     requests it again when it comes back (a loaded image is left alone);
//   - keeps only a few requests in flight and starts the ones closest to the
//     screen first, and holds new ones back while the user flings through a list;
//   - starts nothing while `backgroundPaused` (loadGate) is set, i.e. while
//     the Reader is open, and aborts every thumbnail still in flight then.
// Only use it for background images: anything the Reader itself shows would
// pause together with the grid.
//
// Unloaded state: the element has NO src attribute and is visibility:hidden.
// Removing src is what really cancels the request (verified: the connection
// is closed, or a request still queued in the browser is never sent) and, per
// the HTML spec, an <img> without a src attribute does not fire `error`, so
// view handlers such as Home's @error never see an abort. Without a src,
// browsers render the alt text and a broken-image icon, so the element is
// hidden until a request is started; the card behind it shows as the same
// empty box as an image that is still loading. (A transparent placeholder
// data URI would avoid the hiding but fires a `load` event on every abort and
// gives the image intrinsic dimensions.)
import { effectScope, watch } from 'vue'
import { backgroundPaused } from '../lib/loadGate'

// How far outside the visible area of the page (or of a scrolling rail) an
// image may start loading. Kept small: each request can cost a full read from
// the NAS, and requests for images nobody looks at delay the ones they do.
const ROOT_MARGIN = '300px'

// Thumbnails in flight at once. The NAS gains nothing from more, and requests
// beyond this would sit in the browser's FIFO queue where they can't be
// re-ordered; here the next one is picked when a slot frees up (closest to the
// screen first). Below the browser's 6 connections per host, so the Reader's
// first image and API calls find a free connection right away. It also stops
// a cascade in layouts without reserved image heights (Timeline masonry):
// started images collapse to 0px, pulling every following one into the zone.
const MAX_IN_FLIGHT = 4

// Flinging or dragging the scrollbar through a long album would otherwise start
// (and a moment later abort) a request for every row passed, and each started
// request may already have begun a read on the NAS. So an image that enters the
// zone while the user scrolls is queued: it may start once it has stayed in the
// zone for DWELL_MS and the scrolling has slowed below FAST_SCROLL px/s (or
// stopped for SCROLL_IDLE_MS). Images already in the zone on first render, or
// when the Reader closes, may start at once.
const DWELL_MS = 50
const FAST_SCROLL = 2500
const SCROLL_IDLE_MS = 100

const HAS_IO = typeof window !== 'undefined' && 'IntersectionObserver' in window
const SCROLLS = /auto|scroll|overlay/

// Per <img> state. status: 'idle' (no src) | 'loading' | 'loaded' | 'failed'.
const states = new WeakMap()
// States of mounted elements, for pausing / resuming.
const live = new Set()
// Observed element (an <img> or a scroll container) -> its state / node.
const targets = new WeakMap()
// Scroll container element -> node { el, root, near, seen, deps:Set<state> }.
const containers = new Map()
// Observer root (null = viewport, or a scroll container) -> { io, count }.
// One shared observer per root instead of one per image.
const observers = new Map()

// Scheduling: dwelling (see DWELL_MS) -> ready (waiting for a slot) -> inFlight.
const dwelling = new Set()
const ready = new Set()
const inFlight = new Set()

// ---- Scroll containers -------------------------------------------------------
// rootMargin only extends the observer's root, not the scroll containers between
// root and target, and those clip the target: with the viewport as the only
// root, an image just off the visible edge of a Home rail would never be "near".
// So each image is observed against its nearest scroll container, that
// container against the next one out, and so on up to the viewport; an image
// is in the zone when every link of that chain is.

// Nearest scroll container at or above `p` (null = the page). Cached for the
// current task only: a v-for mounts many siblings with the same ancestors.
let scrollerCache = null
function scrollerAtOrAbove(p) {
  if (!scrollerCache) {
    scrollerCache = new Map()
    queueMicrotask(() => { scrollerCache = null })
  }
  const walked = []
  let found = null
  // body/html are not chain links: `overflow-x: hidden` on them (App.vue)
  // makes them scroll containers on paper, but the page scrolls the viewport.
  for (; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    if (scrollerCache.has(p)) { found = scrollerCache.get(p); break }
    walked.push(p)
    const cs = getComputedStyle(p)
    if (SCROLLS.test(cs.overflowX) || SCROLLS.test(cs.overflowY)) { found = p; break }
  }
  for (const w of walked) scrollerCache.set(w, found)
  return found
}

function scrollChain(el) {
  const chain = []
  for (let c = scrollerAtOrAbove(el.parentElement); c; c = scrollerAtOrAbove(c.parentElement)) chain.push(c)
  return chain
}

// ---- Observers -----------------------------------------------------------------
function observe(el, root) {
  let o = observers.get(root)
  if (!o) {
    o = { io: new IntersectionObserver(onIntersect, { root, rootMargin: ROOT_MARGIN }), count: 0 }
    observers.set(root, o)
  }
  o.io.observe(el)
  o.count++
}

function unobserve(el, root) {
  const o = observers.get(root)
  if (!o) return
  o.io.unobserve(el)
  if (--o.count === 0) {
    o.io.disconnect()
    observers.delete(root)
  }
}

// Start tracking where `s.el` is. Its `near` flags are unknown (false) until
// the observers' first callback.
function attach(s) {
  s.observed = true
  if (!HAS_IO) { s.near = s.seen = true; return } // no observer: always "near"
  const chain = scrollChain(s.el)
  s.chain = chain.map((c, i) => {
    let node = containers.get(c)
    if (!node) {
      node = { el: c, root: chain[i + 1] || null, near: false, seen: false, deps: new Set() }
      containers.set(c, node)
      targets.set(c, node)
      observe(c, node.root)
    }
    node.deps.add(s)
    return node
  })
  s.root = chain[0] || null
  s.near = s.seen = false
  targets.set(s.el, s)
  observe(s.el, s.root)
}

function detach(s) {
  dwelling.delete(s)
  ready.delete(s)
  if (!s.observed) return
  s.observed = false
  if (!HAS_IO) return
  unobserve(s.el, s.root)
  targets.delete(s.el)
  for (const node of s.chain) {
    node.deps.delete(s)
    if (!node.deps.size) {
      unobserve(node.el, node.root)
      targets.delete(node.el)
      containers.delete(node.el)
    }
  }
  s.chain = []
}

const inZone = (s) => s.near && s.chain.every(n => n.near)
const wants = (s) => s.status === 'idle' && !!s.url && !backgroundPaused.value && inZone(s)

function onIntersect(entries) {
  // state -> whether it may skip the dwell (see DWELL_MS)
  const touched = new Map()
  for (const e of entries) {
    const rec = targets.get(e.target)
    if (!rec) continue
    const first = !rec.seen
    rec.seen = true
    if (!first && rec.near === e.isIntersecting) continue
    rec.near = e.isIntersecting
    for (const s of rec.deps || [rec]) touched.set(s, first || touched.get(s) || false)
  }
  const fast = scrollingFast()
  for (const [s, immediate] of touched) {
    if (wants(s)) {
      if (immediate && !fast) ready.add(s)
      else dwell(s)
    } else if (!inZone(s)) {
      dwelling.delete(s)
      ready.delete(s)
      if (s.status === 'loading') abort(s)
    }
  }
  pump()
}

// ---- Loading -----------------------------------------------------------------
function hide(el) { el.style.visibility = 'hidden' }

// Remove the src: aborts the request (no `error` event) and hides the element.
function clear(el) {
  el.removeAttribute('src')
  hide(el)
}

function start(s) {
  ready.delete(s)
  dwelling.delete(s)
  inFlight.add(s)
  s.status = 'loading'
  s.el.style.visibility = ''
  s.el.setAttribute('src', s.url)
}

// Fill the free slots from `ready`: on screen first, top to bottom, then the
// ones in the margin. Coalesced per task: mounting, re-ordering or unmounting
// a long list calls this once per element.
let pumpQueued = false
function pump() {
  if (pumpQueued) return
  pumpQueued = true
  queueMicrotask(runPump)
}

function runPump() {
  pumpQueued = false
  if (backgroundPaused.value) return
  let free = MAX_IN_FLIGHT - inFlight.size
  if (free <= 0 || !ready.size) return
  // A slot freed mid-fling (its image was scrolled away): don't refill it with
  // an image that is about to be scrolled away too; look again shortly.
  if (scrollingFast()) {
    if (!dwellTimer) dwellTimer = setTimeout(flushDwelling, DWELL_MS)
    return
  }
  const list = []
  for (const s of ready) {
    if (wants(s)) list.push(s)
    else ready.delete(s)
  }
  if (list.length > free) {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const key = new Map(list.map(s => {
      const r = s.el.getBoundingClientRect()
      const off = Math.max(0, -r.bottom, r.top - vh) + Math.max(0, -r.right, r.left - vw)
      return [s, [off, r.top, r.left]]
    }))
    list.sort((a, b) => {
      const ka = key.get(a)
      const kb = key.get(b)
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2]
    })
  }
  for (const s of list) {
    if (free-- <= 0) break
    start(s)
  }
}

function abort(s) {
  // Already finished, with its load/error event still queued: leave it, that
  // event settles the state (a finished image must not be dropped, and a
  // genuine failure must still reach the element's error listeners).
  if (s.el.complete) return
  inFlight.delete(s)
  s.status = 'idle'
  clear(s.el)
}

// ---- Scroll speed (see FAST_SCROLL) ----------------------------------------------
// One passive capture listener sees the page and every scroll container.
let scrollSpeed = 0 // px/s, smoothed
let lastScrollAt = -Infinity
const lastScrollPos = new WeakMap() // scrolled element -> { x, y, t }

function onScroll(e) {
  const el = e.target === document ? document.scrollingElement : e.target
  if (!el || el.nodeType !== 1) return
  const t = performance.now()
  const x = el.scrollLeft
  const y = el.scrollTop
  const prev = lastScrollPos.get(el)
  lastScrollPos.set(el, { x, y, t })
  const idle = t - lastScrollAt > SCROLL_IDLE_MS
  if (prev && t > prev.t) {
    const v = Math.hypot(x - prev.x, y - prev.y) / (t - prev.t) * 1000
    // A single jump (Home/End, a scrollIntoView) after a pause is not a fling.
    scrollSpeed = idle ? Math.min(v, FAST_SCROLL) : (scrollSpeed + v) / 2
  } else if (idle) {
    scrollSpeed = 0
  }
  lastScrollAt = t
}

const scrollingFast = () => performance.now() - lastScrollAt < SCROLL_IDLE_MS && scrollSpeed > FAST_SCROLL

let dwellTimer = 0

function dwell(s) {
  if (dwelling.has(s) || ready.has(s)) return
  s.queuedAt = performance.now()
  dwelling.add(s)
  if (!dwellTimer) dwellTimer = setTimeout(flushDwelling, DWELL_MS)
}

function flushDwelling() {
  dwellTimer = 0
  const now = performance.now()
  let next = now + DWELL_MS // still flinging: look again shortly
  if (!scrollingFast()) {
    next = Infinity
    for (const s of dwelling) {
      if (!wants(s)) { dwelling.delete(s); continue }
      const due = s.queuedAt + DWELL_MS
      if (due <= now + 1) { dwelling.delete(s); ready.add(s) } else next = Math.min(next, due)
    }
  }
  pump()
  if (dwelling.size) dwellTimer = setTimeout(flushDwelling, Math.max(0, next - now))
}

function settle(e, status) {
  const s = states.get(e.currentTarget)
  // Only the request this directive started counts (not a stale event).
  if (!s || s.status !== 'loading' || e.currentTarget.getAttribute('src') !== s.url) return
  // Done either way: no need to watch it any more, and a genuine failure is
  // not retried (until the URL changes or the element is re-created).
  inFlight.delete(s)
  s.status = status
  detach(s)
  pump()
}
const onLoad = (e) => settle(e, 'loaded')
const onError = (e) => settle(e, 'failed')

function setUrl(s, value) {
  const url = typeof value === 'string' && value ? value : null
  if (url === s.url) return
  s.url = url
  s.status = 'idle'
  inFlight.delete(s)
  dwelling.delete(s)
  ready.delete(s)
  // Element re-used for another image (Vue patches list items in place). Drop
  // the old image/request first: Chrome does not cancel a request when src is
  // merely replaced while an earlier image is still displayed (verified), only
  // when the attribute is removed.
  clear(s.el)
  if (url) {
    if (!s.observed) attach(s)
    // Position already known (or no IntersectionObserver): don't wait for a
    // callback. A freshly observed element is not "near" yet.
    if (wants(s)) ready.add(s)
  } else {
    detach(s)
  }
  pump()
}

// ---- Foreground gate -----------------------------------------------------------
function onGateChange(paused) {
  if (paused) {
    // `ready` / `dwelling` are re-checked against wants() before use.
    for (const s of inFlight) abort(s)
  } else {
    for (const s of live) if (wants(s)) ready.add(s)
    pump()
  }
}

// Module-wide listeners exist only while at least one element is mounted.
let gateScope = null

function activate() {
  if (gateScope) return
  gateScope = effectScope(true) // not owned by whichever component mounted first
  // Sync flush: the aborts happen inside holdBackground(), before the Reader
  // requests its image.
  gateScope.run(() => watch(backgroundPaused, onGateChange, { flush: 'sync' }))
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
}

function deactivateIfIdle() {
  if (live.size || !gateScope) return
  gateScope.stop()
  gateScope = null
  document.removeEventListener('scroll', onScroll, { capture: true })
  if (dwellTimer) { clearTimeout(dwellTimer); dwellTimer = 0 }
}

// ---- Directive -------------------------------------------------------------------
export const lazySrc = {
  beforeMount(el) {
    states.set(el, {
      el, url: null, status: 'idle',
      observed: false, near: false, seen: false, chain: [], root: null, queuedAt: 0,
    })
    el.addEventListener('load', onLoad)
    el.addEventListener('error', onError)
    hide(el) // before the first paint: never show alt text / a broken icon
  },
  mounted(el, binding) {
    const s = states.get(el)
    live.add(s)
    activate()
    setUrl(s, binding.value)
  },
  updated(el, binding) {
    const s = states.get(el)
    if (s) setUrl(s, binding.value) // no-op unless the URL changed
  },
  beforeUnmount(el) {
    const s = states.get(el)
    if (!s) return
    detach(s)
    // A removed <img> keeps downloading; drop a request that hasn't finished.
    if (s.status === 'loading' && !el.complete) el.removeAttribute('src')
    el.removeEventListener('load', onLoad)
    el.removeEventListener('error', onError)
    states.delete(el)
    live.delete(s)
    if (inFlight.delete(s)) pump()
    deactivateIfIdle()
  },
}

export default lazySrc
