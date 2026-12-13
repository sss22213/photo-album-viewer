// Source-I/O gate: every read of an original from a photo source passes
// through here.
//
// WHY: the photo sources are SMB/CIFS mounts of a NAS that effectively serves
// one transfer at a time. Concurrent reads don't add throughput, they only
// split it, so the original the user is looking at in the Reader must not
// compete with a burst of thumbnail reads or stale preloads. The gate:
//   - bounds the number of concurrent source reads (SOURCE_IO_SLOTS);
//   - orders waiting reads strictly by class, FIFO within a class:
//       ORIGINAL (/api/albums/img) > THUMB (/api/albums/thumb cache miss)
//       > WARM (cover warming during a scan);
//   - lets the background classes (THUMB, WARM) hold at most
//     SOURCE_IO_BG_SLOTS slots, so an arriving ORIGINAL finds a free slot
//     instead of queuing behind thumbnails;
//   - drops a queued job whose AbortSignal fires (the client went away)
//     without it ever touching the NAS, and passes the signal to a running
//     job so its read can stop early.
// Callers should hold a slot only for the read itself: read into a Buffer,
// let the slot go, then do CPU work or send the response.

export const PRIORITY = Object.freeze({ ORIGINAL: 0, THUMB: 1, WARM: 2 })
const CLASS_COUNT = 3

// Defaults: two slots, one of which background work may use. With a NAS that
// serves one transfer at a time a second concurrent read mostly splits the
// bandwidth, but it means an ORIGINAL never waits for a whole thumbnail read
// to finish before it starts.
export const DEFAULT_SLOTS = 2
export const DEFAULT_BG_SLOTS = 1
// More than this can't help a single NAS link and would just tie up libuv
// workers on blocked network reads.
export const MAX_SLOTS = 16

function clampInt(n, min, max) {
  return Math.min(max, Math.max(min, n))
}

// One integer env setting. Unset/empty -> default; anything that isn't a
// plain non-negative integer -> default (with a warning); out of range ->
// clamped (with a warning). Never throws: a typo in docker-compose must not
// stop the server from starting.
function envInt(env, name, def, min, max, warn) {
  const raw = env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return def
  const s = String(raw).trim()
  if (!/^\d+$/.test(s)) {
    warn(`${name}=${JSON.stringify(raw)} is not a whole number; using ${def}`)
    return def
  }
  const n = Number(s)
  if (n < min || n > max) {
    const c = clampInt(n, min, max)
    warn(`${name}=${n} is outside ${min}..${max}; using ${c}`)
    return c
  }
  return n
}

// { slots, bgSlots } from the environment:
//   SOURCE_IO_SLOTS     total concurrent source reads, 1..16 (default 2)
//   SOURCE_IO_BG_SLOTS  of those, how many THUMB/WARM may hold, 1..slots
//                       (default 1). At least 1, or thumbnails would never be
//                       generated; equal to slots means an ORIGINAL can find
//                       every slot taken by thumbnails (e.g. SOURCE_IO_SLOTS=1).
export function configFromEnv(env = process.env, warn = msg => console.warn(`[sourceio] ${msg}`)) {
  const slots = envInt(env, 'SOURCE_IO_SLOTS', DEFAULT_SLOTS, 1, MAX_SLOTS, warn)
  const bgSlots = envInt(env, 'SOURCE_IO_BG_SLOTS', Math.min(DEFAULT_BG_SLOTS, slots), 1, slots, warn)
  return { slots, bgSlots }
}

function abortReason(signal) {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

// A priority semaphore.
//   slots, bgSlots     as in configFromEnv (re-validated here).
//   admitBackground()  optional extra condition for starting a THUMB/WARM job
//                      (backpressure from the next stage, e.g. "the resize
//                      queue has room for another buffer"). Call wake() when
//                      it may have become true.
// run(priority, fn, { signal }) queues fn and resolves/rejects with its
// result. fn(signal) is called once a slot is free; the slot is released when
// fn's promise settles (or it throws), exactly once. If `signal` aborts while
// the job is still queued, the job is removed and run() rejects with the
// abort reason; fn is never called.
export function createGate({ slots = DEFAULT_SLOTS, bgSlots = DEFAULT_BG_SLOTS, admitBackground = null } = {}) {
  slots = Number.isInteger(slots) ? clampInt(slots, 1, MAX_SLOTS) : DEFAULT_SLOTS
  bgSlots = Number.isInteger(bgSlots) ? clampInt(bgSlots, 1, slots) : Math.min(DEFAULT_BG_SLOTS, slots)
  const queues = Array.from({ length: CLASS_COUNT }, () => [])
  let active = 0
  let activeBg = 0

  function canStart(cls) {
    if (active >= slots) return false
    if (cls === PRIORITY.ORIGINAL) return true
    if (activeBg >= bgSlots) return false
    try {
      return !admitBackground || !!admitBackground()
    } catch { return true } // a broken hook must not wedge the queue
  }

  // Start whatever may start, highest class first. Stops at the first class
  // whose head can't start: nothing of lower priority overtakes it.
  function pump() {
    for (let cls = 0; cls < CLASS_COUNT; cls++) {
      const q = queues[cls]
      while (q.length && canStart(cls)) start(q.shift())
      if (q.length) return
    }
  }

  function start(job) {
    const bg = job.cls !== PRIORITY.ORIGINAL
    // A running job reacts to the abort itself (fn has the signal); the gate
    // only cares about aborts while queued.
    if (job.signal) job.signal.removeEventListener('abort', job.onAbort)
    active++
    if (bg) activeBg++
    let released = false
    const release = () => {
      if (released) return
      released = true
      active--
      if (bg) activeBg--
      pump()
    }
    // Promise.resolve().then(fn): a synchronous throw in fn becomes a
    // rejection instead of escaping (and leaking the slot).
    Promise.resolve()
      .then(() => job.fn(job.signal))
      .then(job.resolve, job.reject)
      .finally(release)
  }

  function run(priority, fn, { signal } = {}) {
    if (!Number.isInteger(priority) || priority < 0 || priority >= CLASS_COUNT) {
      return Promise.reject(new TypeError(`invalid source-I/O priority: ${priority}`))
    }
    if (typeof fn !== 'function') return Promise.reject(new TypeError('fn must be a function'))
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortReason(signal))
      const job = { cls: priority, fn, signal, resolve, reject, onAbort: null }
      if (signal) {
        job.onAbort = () => {
          const q = queues[job.cls]
          const i = q.indexOf(job)
          if (i === -1) return // already started (or settled)
          q.splice(i, 1)
          reject(abortReason(signal))
          pump()
        }
        signal.addEventListener('abort', job.onAbort, { once: true })
      }
      queues[priority].push(job)
      pump()
    })
  }

  return {
    run,
    // Re-check admitBackground() (call after the condition may have changed).
    wake: pump,
    stats: () => ({
      slots, bgSlots, active, activeBg,
      queued: { original: queues[0].length, thumb: queues[1].length, warm: queues[2].length },
    }),
  }
}
