// Priority-aware, cancellable image loader (used by the full-screen Reader).
//
// Why this exists: the originals live on a NAS that effectively serves ONE
// transfer at a time, so concurrent requests don't add throughput, they split
// it. Handing image URLs straight to the browser (`new Image().src = …` for
// neighbours, native lazy loading, many <img> at once) queues dozens of
// transfers FIFO and the page the user is actually looking at arrives last.
// This loader decides what is fetched, in which order, and aborts what is no
// longer wanted:
//
//   * Two lanes. Originals: `maxOriginals` (default 1) in flight, strict
//     priority. A waiting FOCUS original preempts (aborts and requeues) a
//     lower-priority original in flight, and nothing lower starts while one
//     waits. Thumbnails: their own small budget (`maxThumbs`), always
//     started after the originals in the same pump. While a FOCUS original is
//     queued or loading only FOCUS thumbnails (the placeholder of the page on
//     screen) run; others are held to `maxThumbsDuringFocus` (default 0,
//     i.e. after the focus), and those already in flight are aborted and
//     requeued. A FOCUS thumbnail preempts strip thumbnails the same way
//     originals preempt preloads.
//   * Priority = class (FOCUS > NEAR > THUMB) then `rank` (lower first, e.g.
//     distance from the current page), then request order.
//   * De-duplicated by URL and reference counted: every consumer holds a
//     ticket; the entry's priority is the best of its live tickets and it is
//     cancelled only when the last ticket is released.
//   * Real cancellation. Each load is an off-DOM Image; aborting clears its
//     `src`, which drops the browser's last client of the resource and makes
//     it cancel the network request (so the server stops reading the NAS).
//     We do NOT use fetch()+blob URLs: the visible <img> must carry the real
//     /api/albums/img?… URL (right-click "save image", tests that identify
//     the displayed page by URL).
//   * Loaded images are kept alive in a small per-kind LRU. While an Image
//     object holding a URL is alive, the browser's in-document image cache
//     ("list of available images" / Blink's memory cache) serves an <img> with
//     the same URL synchronously, with no request and no revalidation,
//     whatever the response's Cache-Control says and however full the HTTP
//     cache is. That is what makes "swap in the original when ready" free and
//     reliable; the HTTP cache only helps beyond the LRU. Entries still held
//     by a ticket are never evicted.
//   * Errors and cancellations never poison the cache: an entry that failed
//     stays 'error' only while someone holds it (so a planner that re-syncs
//     doesn't retry in a loop), `retry(url)` re-queues it, and once released
//     the next request starts from scratch.
//
// No DOM access at import time; the Image factory is injectable so the logic
// is unit-testable in plain Node.

export const Priority = Object.freeze({ FOCUS: 3, NEAR: 2, THUMB: 1 })

const QUEUED = 'queued'
const LOADING = 'loading'
const DECODING = 'decoding' // network done, decode pending; reported as 'loading'
const LOADED = 'loaded'
const ERROR = 'error'
const IDLE = 'idle'

function byPriority(a, b) {
  return (b.prio - a.prio) || (a.rank - b.rank) || (a.seq - b.seq)
}

// Abort an off-DOM image's transfer. Removing the attribute (rather than
// assigning '') never makes the browser fetch anything and fires no error.
function clearSrc(img) {
  try {
    if (typeof img.removeAttribute === 'function') img.removeAttribute('src')
    else img.src = ''
  } catch {}
}

export function createImageLoader(opts = {}) {
  const createImage = opts.createImage || (() => new Image())
  const limit = {
    original: opts.maxOriginals ?? 1,
    thumb: opts.maxThumbs ?? 3,
    // Non-FOCUS thumbnails allowed in flight while a FOCUS original is pending.
    thumbDuringFocus: opts.maxThumbsDuringFocus ?? 0,
  }
  const cap = { original: opts.cacheOriginals ?? 8, thumb: opts.cacheThumbs ?? 48 }
  const useDecode = opts.decode !== false
  const decodeTimeout = opts.decodeTimeout ?? 1500

  const entries = new Map() // url -> entry
  const lru = { original: new Map(), thumb: new Map() } // loaded entries, oldest first
  const active = { original: 0, thumb: 0 } // transfers occupying a lane slot
  const listeners = new Set()
  let seq = 0
  let batchDepth = 0
  let pumping = false
  let pumpAgain = false
  let destroyed = false

  const publicState = (e) => (e.state === DECODING ? LOADING : e.state)

  function notify(e) {
    const s = publicState(e)
    for (const fn of listeners) {
      try { fn(e.url, s, e.kind) } catch {}
    }
  }

  // The entry's effective priority is the best of its live tickets.
  function recompute(e) {
    let prio = 0
    let rank = Infinity
    for (const t of e.tickets) {
      if (t.priority > prio) { prio = t.priority; rank = t.rank }
      else if (t.priority === prio && t.rank < rank) rank = t.rank
    }
    e.prio = prio
    e.rank = rank === Infinity ? 0 : rank
  }

  function freeSlot(e) {
    if (!e.inSlot) return
    e.inSlot = false
    active[e.kind]--
  }

  // Stop an in-flight transfer (or ignore a pending decode) for good.
  function abort(e) {
    e.attempt++ // stale events from the old Image are ignored
    const img = e.img
    e.img = null
    if (img) {
      img.onload = null
      img.onerror = null
      if (e.state === LOADING) clearSrc(img)
    }
    freeSlot(e)
  }

  function drop(e) {
    entries.delete(e.url)
    lru[e.kind].delete(e.url)
    e.img = null
    e.state = IDLE
    notify(e)
  }

  function remember(e) {
    const m = lru[e.kind]
    m.delete(e.url)
    m.set(e.url, e)
  }

  function evict(kind) {
    const m = lru[kind]
    if (m.size <= cap[kind]) return
    for (const e of m.values()) {
      if (m.size <= cap[kind]) break
      if (e.tickets.size) continue // still wanted (e.g. on screen): keep
      m.delete(e.url)
      entries.delete(e.url)
      e.img = null
      e.state = IDLE
      notify(e)
    }
  }

  function start(e) {
    const img = createImage()
    const token = ++e.attempt
    e.img = img
    e.state = LOADING
    e.inSlot = true
    active[e.kind]++
    try { img.decoding = 'async' } catch {}
    // Only a hint, and only read when the fetch starts; harmless where unsupported.
    if ('fetchPriority' in img) {
      try { img.fetchPriority = e.prio === Priority.FOCUS ? 'high' : 'low' } catch {}
    }
    img.onload = () => { if (e.attempt === token) onLoad(e, img, token) }
    img.onerror = () => { if (e.attempt === token) onError(e) }
    notify(e)
    img.src = e.url
  }

  function onLoad(e, img, token) {
    img.onload = null
    img.onerror = null
    // The transfer is over: let the next one start while this decodes.
    freeSlot(e)
    e.state = DECODING
    let settled = false
    let timer = null
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (e.attempt !== token || destroyed) return // cancelled meanwhile
      e.state = LOADED
      remember(e)
      notify(e)
      evict(e.kind)
    }
    // Decode off the main thread before reporting 'loaded', so swapping the
    // original into the visible <img> doesn't stall a frame. A rejected or
    // never-settling decode (some browsers, huge images) still leaves a
    // usable, loaded image.
    if (useDecode && typeof img.decode === 'function') {
      timer = setTimeout(finish, decodeTimeout)
      try { img.decode().then(finish, finish) } catch { finish() }
    } else {
      finish()
    }
    pump()
  }

  function onError(e) {
    const img = e.img
    e.img = null
    e.attempt++
    if (img) { img.onload = null; img.onerror = null }
    freeSlot(e)
    e.state = ERROR
    if (e.tickets.size) notify(e)
    else drop(e)
    pump()
  }

  // Start what fits in one lane. A FOCUS request waiting for a full lane takes
  // the slot of the least important lower-priority transfer (aborted and
  // requeued for later): a preload must not keep the NAS busy while the page
  // on screen waits, nor a strip thumbnail hold up the focus placeholder.
  function fillLane(queue, loading, max) {
    while (queue.length) {
      if (loading.length < max) {
        const e = queue.shift()
        loading.push(e)
        start(e)
        continue
      }
      if (queue[0].prio !== Priority.FOCUS) break
      let victim = null
      for (const e of loading) {
        if (e.prio < Priority.FOCUS && (!victim || byPriority(victim, e) < 0)) victim = e
      }
      if (!victim) break
      abort(victim)
      victim.state = QUEUED // picked up again by a later pump, when the lane frees up
      notify(victim)
      loading.splice(loading.indexOf(victim), 1)
    }
  }

  function pumpOnce() {
    const queued = { original: [], thumb: [] }
    const loading = { original: [], thumb: [] }
    let focusOriginalPending = false
    for (const e of entries.values()) {
      if (e.state === QUEUED) queued[e.kind].push(e)
      else if (e.state === LOADING) loading[e.kind].push(e)
      if (e.kind === 'original' && e.prio === Priority.FOCUS && (e.state === QUEUED || e.state === LOADING)) {
        focusOriginalPending = true
      }
    }
    queued.original.sort(byPriority)
    queued.thumb.sort(byPriority)
    // Originals first, so a thumbnail never starts ahead of a waiting original.
    fillLane(queued.original, loading.original, limit.original)
    // The placeholder of the page on screen is the instant feedback and may
    // always use the thumbnail budget. Other thumbnails (the strip) wait while
    // a FOCUS original is pending: on a slow link even one-at-a-time
    // thumbnails eat the bandwidth the page on screen needs.
    // The ones already on the wire give way too (aborted and requeued, least
    // important first): an uncached strip thumbnail is a full read of an
    // original on the NAS, right next to the read of the page on screen.
    if (focusOriginalPending) {
      const others = loading.thumb.filter((e) => e.prio !== Priority.FOCUS).sort(byPriority)
      while (others.length > limit.thumbDuringFocus) {
        const victim = others.pop()
        abort(victim)
        victim.state = QUEUED
        notify(victim)
        loading.thumb.splice(loading.thumb.indexOf(victim), 1)
      }
    }
    const focusThumbs = queued.thumb.filter((e) => e.prio === Priority.FOCUS)
    const otherThumbs = queued.thumb.filter((e) => e.prio !== Priority.FOCUS)
    fillLane(focusThumbs, loading.thumb, limit.thumb)
    fillLane(otherThumbs, loading.thumb, focusOriginalPending ? limit.thumbDuringFocus : limit.thumb)
  }

  function pump() {
    if (destroyed || batchDepth) return
    if (pumping) { pumpAgain = true; return }
    pumping = true
    try {
      do { pumpAgain = false; pumpOnce() } while (pumpAgain)
    } finally {
      pumping = false
    }
  }

  // Run several request/update/release calls as one decision: nothing starts
  // (or gets preempted) halfway through, e.g. between releasing the old focus
  // and requesting the new one.
  function batch(fn) {
    batchDepth++
    try { return fn() } finally {
      if (--batchDepth === 0) pump()
    }
  }

  function release(t) {
    if (!t.live) return
    t.live = false
    const e = t.entry
    e.tickets.delete(t)
    if (e.tickets.size) {
      recompute(e)
    } else if (e.state === LOADED) {
      evict(e.kind) // now evictable; stays cached until pushed out
    } else {
      // Nobody wants it any more: forget it. In flight -> abort the transfer.
      if (e.state === LOADING || e.state === DECODING) abort(e)
      drop(e)
    }
    pump()
  }

  function update(t, { priority, rank } = {}) {
    if (!t.live) return
    const p = priority ?? t.priority
    const r = rank ?? t.rank
    if (p === t.priority && r === t.rank) return
    t.priority = p
    t.rank = r
    recompute(t.entry)
    pump()
  }

  function request(url, { kind = 'original', priority = Priority.NEAR, rank = 0 } = {}) {
    const t = { entry: null, priority, rank, live: !destroyed }
    const handle = {
      get state() { return t.live ? publicState(t.entry) : IDLE },
      update: (o) => update(t, o),
      cancel: () => release(t),
    }
    if (destroyed) return handle
    let e = entries.get(url)
    if (!e) {
      e = {
        url, kind: kind === 'thumb' ? 'thumb' : 'original', state: QUEUED,
        img: null, tickets: new Set(), seq: ++seq, attempt: 0, prio: 0, rank: 0, inSlot: false,
      }
      entries.set(url, e)
      t.entry = e
      e.tickets.add(t)
      recompute(e)
      notify(e)
    } else {
      t.entry = e
      e.tickets.add(t)
      recompute(e)
      if (e.state === LOADED) remember(e) // recently used
    }
    pump()
    return handle
  }

  // A declarative set of wants owned by one consumer (e.g. "the paged view").
  // sync(list) makes the group hold exactly those URLs: new ones are requested,
  // kept ones are re-prioritised (promoted/demoted without re-downloading),
  // the rest released.
  function group() {
    const held = new Map() // url -> handle
    return {
      sync(wants) {
        batch(() => {
          const next = new Map()
          for (const w of wants) {
            if (!w || !w.url) continue
            const prev = next.get(w.url)
            const p = w.priority ?? Priority.NEAR
            const r = w.rank ?? 0
            if (!prev || p > prev.priority || (p === prev.priority && r < prev.rank)) {
              next.set(w.url, { kind: w.kind, priority: p, rank: r })
            }
          }
          for (const [url, h] of held) {
            if (!next.has(url)) { h.cancel(); held.delete(url) }
          }
          for (const [url, w] of next) {
            const h = held.get(url)
            if (h) h.update(w)
            else held.set(url, request(url, w))
          }
        })
      },
      clear() {
        if (!held.size) return
        batch(() => {
          for (const h of held.values()) h.cancel()
          held.clear()
        })
      },
      has: (url) => held.has(url),
      get size() { return held.size },
    }
  }

  return {
    request,
    group,
    batch,
    status(url) {
      const e = entries.get(url)
      return e ? publicState(e) : IDLE
    },
    isLoaded(url) {
      const e = entries.get(url)
      return !!e && e.state === LOADED
    },
    // Re-queue a failed entry (explicit user retry, or coming back to a page).
    retry(url) {
      const e = entries.get(url)
      if (!e || e.state !== ERROR) return false
      e.state = QUEUED
      notify(e)
      pump()
      return true
    },
    // listener(url, state, kind) on every state change. Returns unsubscribe.
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    stats() {
      let queued = 0
      for (const e of entries.values()) if (e.state === QUEUED) queued++
      return {
        loading: { original: active.original, thumb: active.thumb },
        queued,
        cached: { original: lru.original.size, thumb: lru.thumb.size },
        entries: entries.size,
      }
    },
    // Abort everything and drop all caches (component unmount).
    destroy() {
      if (destroyed) return
      for (const e of entries.values()) {
        if (e.state === LOADING || e.state === DECODING) abort(e)
        for (const t of e.tickets) t.live = false
        e.tickets.clear()
        e.img = null
      }
      entries.clear()
      lru.original.clear()
      lru.thumb.clear()
      listeners.clear()
      destroyed = true
    },
  }
}
