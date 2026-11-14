<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import PathAutocomplete from '../components/PathAutocomplete.vue'
import { useSafeMode } from '../composables/useSafeMode'
import { useTheme } from '../composables/useTheme'
import { useLibraryVersion } from '../composables/useLibraryVersion'
import { SUPPORTED_LOCALES, setLocale } from '../i18n'
import { API_BASE, thumbUrl } from '../lib/api'

const { t, te, locale } = useI18n()
const route = useRoute()
const router = useRouter()
const { safeMode } = useSafeMode()
const { theme, setTheme } = useTheme()
const { bump: bumpLibrary } = useLibraryVersion()

// Single-folder series live under this pseudo-library (see server/store.js).
const MANUAL = 'Manual'
const JSON_HEADERS = { 'Content-Type': 'application/json' }

// ---- Tabs (kept in ?tab= so reload / back keep the place) ------------------
const TABS = ['libraries', 'series', 'scan', 'display']
const tab = computed({
  get: () => (TABS.includes(route.query.tab) ? route.query.tab : 'libraries'),
  set: (v) => router.replace({ query: { ...route.query, tab: v } }),
})

// ---- Inline notice (replaces alert()); may carry one action, e.g. Undo -----
const notice = ref(null) // { kind: 'ok' | 'error', text, action?: { label, run } }
let noticeTimer = null
function notify(text, kind = 'ok', action = null) {
  notice.value = { kind, text, action }
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.value = null }, action ? 8000 : 4000)
}
function runNoticeAction() {
  const action = notice.value && notice.value.action
  notice.value = null
  if (action) action.run()
}

// Server error body -> readable message. `code` values come from server/index.js
// (NAME_TAKEN, PATH_NOT_FOUND, ...) or fs errors (EROFS, EACCES, ...).
async function errorText(res, fallbackKey) {
  try {
    const body = await res.json()
    if (body.code && te(`settings.errors.${body.code}`)) return t(`settings.errors.${body.code}`)
    return body.error || t(fallbackKey)
  } catch {
    return t(fallbackKey)
  }
}

function sourceOf(name) {
  const i = name.indexOf('/')
  return i === -1 ? MANUAL : name.substring(0, i)
}
function baseOf(name) {
  const i = name.indexOf('/')
  return i === -1 ? name : name.substring(i + 1)
}
function sourceLabel(src) {
  return src === MANUAL ? t('albums.manual') : src
}
function folderName(p) {
  const parts = String(p || '').split('/').filter(Boolean)
  return parts[parts.length - 1] || ''
}
function formatWhen(ts) {
  if (!ts) return t('settings.scan.never')
  try { return new Date(ts).toLocaleString(locale.value) } catch { return '' }
}
function formatNumber(n) {
  try { return Number(n || 0).toLocaleString(locale.value) } catch { return String(n) }
}

// ---- Data ------------------------------------------------------------------
const loading = ref(true)
const settings = ref({ sources: [], manualAlbums: [] })
const series = ref([]) // manifest entries, each with a `hidden` flag
const scanStatus = ref({ scannedAt: null })

async function getJson(url, fallback) {
  try {
    const res = await fetch(`${API_BASE}${url}`)
    return res.ok ? await res.json() : fallback
  } catch {
    return fallback
  }
}

async function reload() {
  const [s, manifest, scan] = await Promise.all([
    getJson('/api/settings', { sources: [], manualAlbums: [] }),
    getJson('/api/albums-manifest', []),
    getJson('/api/scan/status', { scannedAt: null }),
  ])
  settings.value = { sources: s.sources || [], manualAlbums: s.manualAlbums || [] }
  series.value = manifest
  scanStatus.value = scan
  loading.value = false
}

// ---- Libraries ---------------------------------------------------------------
const libraryRows = computed(() => settings.value.sources.map(src => {
  const list = series.value.filter(a => sourceOf(a.name) === src.name)
  return { ...src, count: list.length, hidden: list.filter(a => a.hidden).length }
}))

// Add-folder form shared by "library" and "single-folder series": path first,
// name defaults to the folder's own name.
function addForm() {
  const f = reactive({
    path: '',
    name: '',
    busy: false,
    error: '',
    suggestion: computed(() => folderName(f.path)),
    finalName: computed(() => f.name.trim() || f.suggestion),
    nameInvalid: computed(() => f.finalName.includes('/')),
    canSubmit: computed(() => !f.busy && !!f.path.trim() && !!f.finalName && !f.nameInvalid),
    reset() { f.path = ''; f.name = '' },
  })
  return f
}
const libForm = addForm()
const manualForm = addForm()

async function addSource() {
  if (!libForm.canSubmit) return
  const name = libForm.finalName
  libForm.error = ''
  libForm.busy = true
  try {
    const res = await fetch(`${API_BASE}/api/sources`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name, albumPath: libForm.path.trim() }),
    })
    if (!res.ok) {
      libForm.error = await errorText(res, 'settings.libraries.addFailed')
      return
    }
    const { albums } = await res.json()
    libForm.reset()
    await reload()
    bumpLibrary()
    notify(t('settings.libraries.added', { name, count: albums || 0 }), 'ok', {
      label: t('settings.libraries.indexNow'),
      run: () => { tab.value = 'scan'; indexOnly(false) },
    })
  } catch {
    libForm.error = t('settings.libraries.addFailed')
  } finally {
    libForm.busy = false
  }
}

async function removeSource(src) {
  if (!confirm(t('settings.libraries.removeConfirm', { name: src.name }))) return
  try {
    const res = await fetch(`${API_BASE}/api/sources/${encodeURIComponent(src.name)}`, { method: 'DELETE' })
    if (!res.ok) throw new Error()
    await reload()
    bumpLibrary()
    notify(t('settings.libraries.removed', { name: src.name }))
  } catch {
    notify(t('settings.libraries.removeFailed'), 'error')
  }
}

function manageSeriesOf(sourceName) {
  seriesSource.value = sourceName
  seriesState.value = 'all'
  seriesQuery.value = ''
  tab.value = 'series'
}

async function addManual() {
  if (!manualForm.canSubmit) return
  const name = manualForm.finalName
  manualForm.error = ''
  manualForm.busy = true
  try {
    const res = await fetch(`${API_BASE}/api/albums`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name, path: manualForm.path.trim() }),
    })
    if (!res.ok) {
      manualForm.error = await errorText(res, 'settings.manual.addFailed')
      return
    }
    manualForm.reset()
    await reload()
    bumpLibrary()
    notify(t('settings.manual.added', { name }))
  } catch {
    manualForm.error = t('settings.manual.addFailed')
  } finally {
    manualForm.busy = false
  }
}

async function removeManual(m) {
  if (!confirm(t('settings.manual.removeConfirm', { name: m.name }))) return
  try {
    const res = await fetch(`${API_BASE}/api/albums/${MANUAL}/${encodeURIComponent(m.name)}`, { method: 'DELETE' })
    if (!res.ok) throw new Error()
    await reload()
    bumpLibrary()
    notify(t('settings.manual.removed', { name: m.name }))
  } catch {
    notify(t('settings.manual.removeFailed'), 'error')
  }
}

// ---- Series visibility -------------------------------------------------------
const seriesQuery = ref('')
const seriesSource = ref('all')
const seriesState = ref('all') // 'all' | 'shown' | 'hidden'

const seriesSources = computed(() => [...new Set(series.value.map(a => sourceOf(a.name)))].sort())

// Name + library filter; the shown/hidden segment counts are taken from this.
const seriesBase = computed(() => {
  const q = seriesQuery.value.trim().toLowerCase()
  return series.value.filter(a =>
    (seriesSource.value === 'all' || sourceOf(a.name) === seriesSource.value) &&
    (!q || a.name.toLowerCase().includes(q)))
})
const stateCounts = computed(() => {
  const hidden = seriesBase.value.filter(a => a.hidden).length
  return { all: seriesBase.value.length, shown: seriesBase.value.length - hidden, hidden }
})
const filteredSeries = computed(() => {
  const list = seriesState.value === 'shown' ? seriesBase.value.filter(a => !a.hidden)
    : seriesState.value === 'hidden' ? seriesBase.value.filter(a => a.hidden)
    : seriesBase.value
  return [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
})
const totalHidden = computed(() => series.value.filter(a => a.hidden).length)

async function setHidden(list, hidden, { undoable = true } = {}) {
  const names = list.filter(a => !!a.hidden !== hidden).map(a => a.name)
  if (!names.length) return
  const set = new Set(names)
  const apply = (value) => {
    series.value = series.value.map(a => (set.has(a.name) ? { ...a, hidden: value } : a))
  }
  apply(hidden) // optimistic; rolled back below if the save fails
  try {
    const res = await fetch(`${API_BASE}/api/albums-hidden`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ names, hidden }),
    })
    if (!res.ok) throw new Error()
    bumpLibrary()
    if (names.length > 1 && undoable) {
      notify(t(hidden ? 'settings.series.hiddenMany' : 'settings.series.shownMany', { count: names.length }), 'ok', {
        label: t('settings.undo'),
        run: () => setHidden(series.value.filter(a => set.has(a.name)), !hidden, { undoable: false }),
      })
    }
  } catch {
    apply(!hidden)
    notify(t('settings.saveFailed'), 'error')
  }
}

async function deleteSeries(a) {
  if (!confirm(t('settings.series.deleteConfirm', { name: a.name, count: a.photoCount }))) return
  const src = sourceOf(a.name)
  const base = baseOf(a.name)
  try {
    const res = await fetch(`${API_BASE}/api/albums/${encodeURIComponent(src)}/${encodeURIComponent(base)}`, { method: 'DELETE' })
    if (!res.ok) {
      notify(await errorText(res, 'settings.series.deleteFailed'), 'error')
      return
    }
    series.value = series.value.filter(x => x.name !== a.name)
    bumpLibrary()
    notify(t('settings.series.deleted', { name: a.name }))
  } catch {
    notify(t('settings.series.deleteFailed'), 'error')
  }
}

// ---- Scan & index ------------------------------------------------------------
const indexStatus = ref({ building: false, indexed: false, imageCount: 0, tagCount: 0, processed: 0, total: 0, finishedAt: null })
const job = ref(null) // null | 'all' | 'scan' | 'index' | 'full' | 'clear'
const step = ref('')  // 'scan' | 'index' while job === 'all'
const busy = computed(() => !!job.value || indexStatus.value.building)
const indexPercent = computed(() => {
  const { processed, total } = indexStatus.value
  return total ? Math.round(processed / total * 100) : 0
})
const scanNeedsAttention = computed(() => {
  const s = indexStatus.value
  return !s.building && (!s.indexed || s.stale || !!(s.diag && s.diag.albumsMissing))
})

async function loadIndexStatus() {
  indexStatus.value = await getJson('/api/index/status', indexStatus.value)
}

// Poll until the server-side index build finishes. Resolves early on unmount.
// `alive` stops a tick whose status request was still in flight at unmount
// from scheduling another poll.
// Only one polling loop at a time: a second caller (e.g. "Update now" pressed
// before onMounted's first status arrived) shares the running loop's promise.
let alive = true
let pollTimer = null
let pollResolve = null
let pollPromise = null
// Always returns a promise (callers chain .then on it).
function waitForIndex() {
  if (!alive) return Promise.resolve()
  if (pollPromise) return pollPromise
  let tick
  const p = new Promise(resolve => {
    const done = () => { if (pollPromise === p) pollPromise = null; pollResolve = null; resolve() }
    pollResolve = done
    tick = async () => {
      if (!alive) { done(); return }
      await loadIndexStatus()
      if (!alive) { done(); return }
      if (!indexStatus.value.building) { done(); return }
      pollTimer = setTimeout(tick, 800)
    }
  })
  pollPromise = p
  tick() // started after pollPromise is set, so done() can always clear it
  return p // local: done() may already have cleared pollPromise synchronously
}

async function rescan({ clearThumbs = false } = {}) {
  try {
    const res = await fetch(`${API_BASE}/api/scan${clearThumbs ? '?clearThumbs=1' : ''}`, { method: 'POST' })
    if (!res.ok) throw new Error()
    await reload()
    bumpLibrary()
    return true
  } catch {
    notify(t('settings.scan.scanFailed'), 'error')
    return false
  }
}

async function buildIndex(full) {
  try {
    const res = await fetch(`${API_BASE}/api/index/build${full ? '?full=1' : ''}`, { method: 'POST' })
    // 409 = a build is already running; just wait for it.
    if (!res.ok && res.status !== 409) throw new Error()
    indexStatus.value = { ...indexStatus.value, building: true, processed: 0, total: 0 }
    await waitForIndex()
    if (indexStatus.value.lastError) {
      notify(t('settings.scan.indexFailed', { error: indexStatus.value.lastError }), 'error')
      return false
    }
    await reload() // series times come from the index
    bumpLibrary()
    return true
  } catch {
    notify(t('settings.scan.indexFailed', { error: '' }), 'error')
    await loadIndexStatus()
    return false
  }
}

async function updateAll() {
  if (busy.value) return
  job.value = 'all'
  try {
    step.value = 'scan'
    if (!await rescan()) return
    step.value = 'index'
    if (await buildIndex(false)) notify(t('settings.scan.allDone'))
  } finally {
    job.value = null
    step.value = ''
  }
}

async function scanOnly() {
  if (busy.value) return
  job.value = 'scan'
  try {
    if (await rescan()) notify(t('settings.scan.scanDone', { count: series.value.length }))
  } finally {
    job.value = null
  }
}

async function indexOnly(full) {
  if (busy.value) return
  if (full && !confirm(t('settings.scan.fullRebuildConfirm'))) return
  job.value = full ? 'full' : 'index'
  try {
    if (await buildIndex(full)) notify(t('settings.scan.indexDone'))
  } finally {
    job.value = null
  }
}

async function clearThumbs() {
  if (busy.value) return
  if (!confirm(t('settings.scan.clearThumbsConfirm'))) return
  job.value = 'clear'
  try {
    if (await rescan({ clearThumbs: true })) notify(t('settings.scan.clearThumbsDone'))
  } finally {
    job.value = null
  }
}

// ---- Display -----------------------------------------------------------------
function pickLocale(e) {
  setLocale(e.target.value)
}

onMounted(async () => {
  await Promise.all([reload(), loadIndexStatus()])
  // A build started earlier (or from another tab) is still running: follow it.
  if (indexStatus.value.building) waitForIndex().then(() => { reload(); bumpLibrary() })
})

onBeforeUnmount(() => {
  alive = false
  clearTimeout(pollTimer)
  clearTimeout(noticeTimer)
  if (pollResolve) pollResolve()
})
</script>

<template>
  <div class="settings">
    <h2 class="page-title">{{ t('settings.title') }}</h2>

    <nav class="tabs" role="tablist">
      <button
        v-for="name in TABS"
        :key="name"
        class="tab"
        :class="{ active: tab === name }"
        role="tab"
        :aria-selected="tab === name"
        @click="tab = name"
      >
        {{ t(`settings.tabs.${name}`) }}
        <span v-if="name === 'series' && totalHidden" class="tab-count">{{ t('settings.series.hiddenBadge', { count: totalHidden }) }}</span>
        <span v-if="name === 'scan' && busy" class="tab-spinner" aria-hidden="true"></span>
        <span v-else-if="name === 'scan' && scanNeedsAttention" class="tab-dot" :title="t('settings.scan.attention')"></span>
      </button>
    </nav>

    <div v-if="loading" class="loading">{{ t('settings.loading') }}</div>

    <!-- ================= Libraries ================= -->
    <section v-else-if="tab === 'libraries'" class="panel" role="tabpanel">
      <div class="card">
        <h3 class="card-title">{{ t('settings.libraries.title') }}</h3>
        <p class="card-desc">{{ t('settings.libraries.desc') }}</p>

        <p v-if="!libraryRows.length" class="empty">{{ t('settings.libraries.empty') }}</p>
        <ul v-else class="lib-list">
          <li v-for="src in libraryRows" :key="src.name" class="lib-item">
            <svg class="lib-icon" width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
            </svg>
            <div class="lib-main">
              <div class="lib-name">{{ src.name }}</div>
              <div class="lib-path">{{ src.path }}</div>
              <div class="lib-meta">
                {{ t('settings.libraries.seriesCount', { count: src.count }) }}
                <template v-if="src.hidden"> · {{ t('settings.libraries.hiddenCount', { count: src.hidden }) }}</template>
              </div>
            </div>
            <div class="row-actions">
              <button class="btn" @click="manageSeriesOf(src.name)">{{ t('settings.libraries.manage') }}</button>
              <button class="btn btn-quiet" @click="removeSource(src)">{{ t('settings.libraries.remove') }}</button>
            </div>
          </li>
        </ul>
      </div>

      <form class="card" @submit.prevent="addSource">
        <h3 class="card-title">{{ t('settings.libraries.addTitle') }}</h3>
        <div class="field">
          <span class="field-label">{{ t('settings.path') }}</span>
          <PathAutocomplete v-model="libForm.path" placeholder="/photos" :api-base="API_BASE" />
          <span class="field-hint">{{ t('settings.pathHint') }}</span>
        </div>
        <label class="field">
          <span class="field-label">{{ t('settings.name') }}</span>
          <input v-model="libForm.name" class="input" :placeholder="libForm.suggestion" />
          <span v-if="libForm.nameInvalid" class="field-error">{{ t('settings.errors.NAME_INVALID') }}</span>
          <span v-else class="field-hint">{{ libForm.suggestion ? t('settings.nameHint', { name: libForm.suggestion }) : t('settings.nameHintEmpty') }}</span>
        </label>
        <p v-if="libForm.error" class="form-error" role="alert">{{ libForm.error }}</p>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary" :disabled="!libForm.canSubmit">
            {{ libForm.busy ? t('settings.libraries.adding') : t('settings.libraries.add') }}
          </button>
        </div>
      </form>

      <details class="card card-collapsible" :open="settings.manualAlbums.length > 0">
        <summary class="card-title">{{ t('settings.manual.title') }}</summary>
        <p class="card-desc">{{ t('settings.manual.desc') }}</p>
        <ul v-if="settings.manualAlbums.length" class="lib-list">
          <li v-for="m in settings.manualAlbums" :key="m.name" class="lib-item">
            <div class="lib-main">
              <div class="lib-name">{{ m.name }}</div>
              <div class="lib-path">{{ m.path }}</div>
            </div>
            <div class="row-actions">
              <button class="btn btn-quiet" @click="removeManual(m)">{{ t('settings.libraries.remove') }}</button>
            </div>
          </li>
        </ul>
        <form class="sub-form" @submit.prevent="addManual">
          <div class="field">
            <span class="field-label">{{ t('settings.path') }}</span>
            <PathAutocomplete v-model="manualForm.path" placeholder="/photos/…" :api-base="API_BASE" />
          </div>
          <label class="field">
            <span class="field-label">{{ t('settings.name') }}</span>
            <input v-model="manualForm.name" class="input" :placeholder="manualForm.suggestion" />
            <span v-if="manualForm.nameInvalid" class="field-error">{{ t('settings.errors.NAME_INVALID') }}</span>
            <span v-else class="field-hint">{{ manualForm.suggestion ? t('settings.nameHint', { name: manualForm.suggestion }) : t('settings.nameHintEmpty') }}</span>
          </label>
          <p v-if="manualForm.error" class="form-error" role="alert">{{ manualForm.error }}</p>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary" :disabled="!manualForm.canSubmit">
              {{ manualForm.busy ? t('settings.manual.adding') : t('settings.manual.add') }}
            </button>
          </div>
        </form>
      </details>
    </section>

    <!-- ================= Series ================= -->
    <section v-else-if="tab === 'series'" class="panel" role="tabpanel">
      <div class="card">
        <h3 class="card-title">{{ t('settings.series.title') }}</h3>
        <p class="card-desc">{{ t('settings.series.desc') }}</p>

        <p v-if="!series.length" class="empty">{{ t('settings.series.empty') }}</p>
        <template v-else>
          <div class="series-toolbar">
            <input v-model="seriesQuery" type="search" class="input series-search" :placeholder="t('settings.series.search')" />
            <select v-model="seriesSource" class="input">
              <option value="all">{{ t('settings.series.allLibraries') }}</option>
              <option v-for="s in seriesSources" :key="s" :value="s">{{ sourceLabel(s) }}</option>
            </select>
            <div class="segmented" role="group">
              <button
                v-for="s in ['all', 'shown', 'hidden']"
                :key="s"
                :class="{ active: seriesState === s }"
                :aria-pressed="seriesState === s"
                @click="seriesState = s"
              >{{ t(`settings.series.${s}`) }} <span class="seg-count">{{ stateCounts[s] }}</span></button>
            </div>
          </div>

          <div class="bulk-bar">
            <span class="bulk-count">{{ t('settings.series.matched', { count: filteredSeries.length }) }}</span>
            <button class="btn" :disabled="!filteredSeries.some(a => a.hidden)" @click="setHidden(filteredSeries, false)">{{ t('settings.series.showAll') }}</button>
            <button class="btn" :disabled="!filteredSeries.some(a => !a.hidden)" @click="setHidden(filteredSeries, true)">{{ t('settings.series.hideAll') }}</button>
          </div>

          <p v-if="!filteredSeries.length" class="empty">{{ t('settings.series.noMatch') }}</p>
          <ul v-else class="series-list">
            <li v-for="a in filteredSeries" :key="a.name" class="series-row" :class="{ off: a.hidden }">
              <label class="switch">
                <input
                  type="checkbox"
                  role="switch"
                  :checked="!a.hidden"
                  :aria-label="t('settings.series.toggle', { name: a.name })"
                  @change="setHidden([a], !$event.target.checked)"
                />
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
              <div class="series-cover">
                <img v-if="a.coverFile" class="thumb" :src="thumbUrl(a.name, a.coverFile)" loading="lazy" alt="" />
              </div>
              <div class="series-main">
                <div class="series-name" :title="a.name">{{ baseOf(a.name) }}</div>
                <div class="series-meta">
                  <span class="chip">{{ sourceLabel(sourceOf(a.name)) }}</span>
                  {{ t('albums.photoCount', { count: a.photoCount }) }}
                  <span v-if="a.hidden" class="hidden-label">· {{ t('settings.series.hiddenLabel') }}</span>
                </div>
              </div>
              <button
                v-if="sourceOf(a.name) !== MANUAL"
                class="icon-btn danger"
                :title="t('settings.series.delete')"
                :aria-label="t('settings.series.delete')"
                @click="deleteSeries(a)"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>
                </svg>
              </button>
            </li>
          </ul>
        </template>
      </div>
    </section>

    <!-- ================= Scan & index ================= -->
    <section v-else-if="tab === 'scan'" class="panel" role="tabpanel">
      <div class="card">
        <h3 class="card-title">{{ t('settings.scan.title') }}</h3>
        <p class="card-desc">{{ t('settings.scan.desc') }}</p>

        <div class="stats">
          <div class="stat"><span class="stat-num">{{ formatNumber(series.length) }}</span><span class="stat-label">{{ t('settings.scan.series') }}</span></div>
          <div class="stat"><span class="stat-num">{{ formatNumber(indexStatus.imageCount) }}</span><span class="stat-label">{{ t('settings.scan.images') }}</span></div>
          <div class="stat"><span class="stat-num">{{ formatNumber(indexStatus.tagCount) }}</span><span class="stat-label">{{ t('settings.scan.tags') }}</span></div>
        </div>
        <p class="when">
          {{ t('settings.scan.lastScan', { when: formatWhen(scanStatus.scannedAt) }) }}<br />
          {{ t('settings.scan.lastIndex', { when: formatWhen(indexStatus.finishedAt) }) }}
        </p>

        <div v-if="busy" class="progress-box" aria-live="polite">
          <div v-if="job === 'all'" class="steps">
            <span :class="['step', step === 'scan' ? 'current' : 'done']">1. {{ t('settings.scan.stepScan') }}</span>
            <span :class="['step', step === 'index' ? 'current' : '']">2. {{ t('settings.scan.stepIndex') }}</span>
          </div>
          <template v-if="indexStatus.building">
            <div class="progress-bar"><div class="progress-fill" :style="{ width: indexPercent + '%' }"></div></div>
            <span class="progress-text">
              {{ t('settings.scan.indexProgress', { processed: formatNumber(indexStatus.processed), total: formatNumber(indexStatus.total) }) }}
              · {{ indexPercent }}%
            </span>
          </template>
          <span v-else class="progress-text">{{ t('settings.scan.working') }}</span>
        </div>

        <div class="primary-action">
          <button class="btn btn-primary btn-big" :disabled="busy" @click="updateAll">
            {{ busy ? t('settings.scan.working') : t('settings.scan.updateNow') }}
          </button>
          <p class="field-hint">{{ t('settings.scan.updateHint') }}</p>
        </div>

        <div v-if="!indexStatus.building" class="warnings">
          <p v-if="!indexStatus.indexed" class="warn">{{ t('settings.scan.notIndexed') }}</p>
          <p v-if="indexStatus.stale" class="warn">{{ t('settings.scan.stale') }}</p>
          <p v-if="indexStatus.diag && indexStatus.diag.albumsMissing" class="warn">
            {{ t('settings.scan.missing', { count: indexStatus.diag.albumsMissing, sample: indexStatus.diag.missingSample.join(', ') }) }}
          </p>
        </div>
      </div>

      <details class="card card-collapsible">
        <summary class="card-title">{{ t('settings.scan.advanced') }}</summary>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('settings.scan.scanOnly') }}</div>
            <div class="field-hint">{{ t('settings.scan.scanOnlyDesc') }}</div>
          </div>
          <button class="btn" :disabled="busy" @click="scanOnly">{{ t('settings.scan.run') }}</button>
        </div>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('settings.scan.indexOnly') }}</div>
            <div class="field-hint">{{ t('settings.scan.indexOnlyDesc') }}</div>
          </div>
          <button class="btn" :disabled="busy" @click="indexOnly(false)">{{ t('settings.scan.run') }}</button>
        </div>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('settings.scan.fullRebuild') }}</div>
            <div class="field-hint">{{ t('settings.scan.fullRebuildDesc') }}</div>
          </div>
          <button class="btn" :disabled="busy" @click="indexOnly(true)">{{ t('settings.scan.run') }}</button>
        </div>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('settings.scan.clearThumbs') }}</div>
            <div class="field-hint">{{ t('settings.scan.clearThumbsDesc') }}</div>
          </div>
          <button class="btn btn-quiet" :disabled="busy" @click="clearThumbs">{{ t('settings.scan.run') }}</button>
        </div>
      </details>
    </section>

    <!-- ================= Display ================= -->
    <section v-else-if="tab === 'display'" class="panel" role="tabpanel">
      <div class="card">
        <h3 class="card-title">{{ t('settings.display.title') }}</h3>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('settings.display.safeMode') }}</div>
            <div class="field-hint">{{ t('settings.display.safeModeDesc') }}</div>
          </div>
          <label class="switch">
            <input v-model="safeMode" type="checkbox" role="switch" :aria-label="t('settings.display.safeMode')" />
            <span class="switch-track"><span class="switch-thumb"></span></span>
          </label>
        </div>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('settings.display.theme') }}</div>
          </div>
          <div class="segmented" role="group">
            <button :class="{ active: theme === 'dark' }" :aria-pressed="theme === 'dark'" @click="setTheme('dark')">{{ t('theme.dark') }}</button>
            <button :class="{ active: theme === 'light' }" :aria-pressed="theme === 'light'" @click="setTheme('light')">{{ t('theme.light') }}</button>
          </div>
        </div>
        <div class="adv-row">
          <div class="adv-text">
            <div class="adv-title">{{ t('language.label') }}</div>
          </div>
          <select class="input" :value="locale" @change="pickLocale">
            <option v-for="code in SUPPORTED_LOCALES" :key="code" :value="code">{{ t(`language.${code}`) }}</option>
          </select>
        </div>
      </div>
    </section>

    <transition name="notice">
      <div v-if="notice" class="notice" :class="notice.kind" role="status" aria-live="polite">
        <span>{{ notice.text }}</span>
        <button v-if="notice.action" class="notice-action" @click="runNoticeAction">{{ notice.action.label }}</button>
        <button class="notice-close" :aria-label="t('settings.close')" @click="notice = null">×</button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.settings { max-width: 960px; }

.page-title {
  font-size: 28px;
  color: var(--pa-accent);
  font-weight: 700;
  margin-bottom: 16px;
}

/* Tabs */
.tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--pa-border);
  margin-bottom: 20px;
  overflow-x: auto;
  scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }
.tab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  color: var(--pa-muted);
  font-size: 15px;
  cursor: pointer;
  white-space: nowrap;
}
.tab:hover { color: var(--pa-text); }
.tab.active { color: var(--pa-accent); border-bottom-color: var(--pa-accent); font-weight: 600; }
.tab-count {
  font-size: 12px; font-weight: 500;
  background: var(--pa-panel-2); color: var(--pa-muted);
  padding: 1px 8px; border-radius: 999px;
}
.tab-dot { width: 8px; height: 8px; border-radius: 50%; background: #e8a33d; }
.tab-spinner {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid var(--pa-accent-soft); border-top-color: var(--pa-accent);
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.loading, .empty { color: var(--pa-muted); font-size: 14px; padding: 12px 0; }
.loading { text-align: center; padding: 60px 0; }

/* Cards */
.panel { display: flex; flex-direction: column; gap: 16px; }
.card {
  background: var(--pa-panel);
  border: 1px solid var(--pa-border);
  border-radius: 12px;
  padding: 20px;
}
.card-title { font-size: 18px; color: var(--pa-text); font-weight: 600; margin-bottom: 6px; }
.card-desc { font-size: 14px; color: var(--pa-muted); margin-bottom: 16px; line-height: 1.6; }
.card-collapsible > summary { cursor: pointer; list-style: none; display: flex; align-items: center; gap: 8px; margin-bottom: 0; }
.card-collapsible > summary::-webkit-details-marker { display: none; }
.card-collapsible > summary::before {
  content: '▸'; color: var(--pa-muted); font-size: 14px; transition: transform 0.15s;
}
.card-collapsible[open] > summary::before { transform: rotate(90deg); }
.card-collapsible[open] > summary { margin-bottom: 12px; }

/* Buttons */
.btn {
  padding: 8px 16px;
  background: var(--pa-panel-2);
  color: var(--pa-text);
  border: 1px solid var(--pa-border);
  border-radius: 8px;
  cursor: pointer;
  font-size: 14px;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.btn:hover:not(:disabled) { border-color: var(--pa-accent); color: var(--pa-accent); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary { background: var(--pa-accent); border-color: var(--pa-accent); color: #fff; font-weight: 600; }
.btn-primary:hover:not(:disabled) { color: #fff; opacity: 0.88; }
.btn-quiet { background: transparent; color: var(--pa-muted); }
.btn-big { padding: 12px 28px; font-size: 16px; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 34px; height: 34px; flex-shrink: 0;
  background: transparent; border: 1px solid transparent; border-radius: 8px;
  color: var(--pa-muted); cursor: pointer;
}
.icon-btn.danger:hover { color: #e5534b; border-color: #e5534b; background: rgba(229, 83, 75, 0.1); }

/* Libraries */
.lib-list { list-style: none; display: flex; flex-direction: column; gap: 8px; margin-bottom: 4px; }
.lib-item {
  display: flex; align-items: center; gap: 14px;
  padding: 12px 14px; background: var(--pa-panel-2); border-radius: 10px;
}
.lib-icon { color: var(--pa-accent); flex-shrink: 0; }
.lib-main { flex: 1; min-width: 0; }
.lib-name { font-size: 15px; font-weight: 600; }
.lib-path { font-size: 12px; color: var(--pa-muted); word-break: break-all; margin-top: 2px; }
.lib-meta { font-size: 13px; color: var(--pa-muted); margin-top: 4px; }
.row-actions { display: flex; gap: 8px; flex-shrink: 0; }

/* Forms */
.field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.field-label { font-size: 14px; font-weight: 500; }
.field-hint { font-size: 12px; color: var(--pa-muted); line-height: 1.5; }
.field-error, .form-error { font-size: 13px; color: #e5534b; }
.form-error { margin-bottom: 10px; }
.form-actions { display: flex; justify-content: flex-end; }
.sub-form { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--pa-border); }
.input {
  padding: 9px 12px;
  border: 1px solid var(--pa-border);
  border-radius: 8px;
  background: var(--pa-panel-2);
  color: var(--pa-text);
  font-size: 14px;
}
.input:focus { outline: none; border-color: var(--pa-accent); }
/* PathAutocomplete renders its own .form-input */
.field :deep(.form-input) { width: 100%; box-sizing: border-box; }

/* Series */
.series-toolbar {
  position: sticky; top: var(--pa-sticky-top); z-index: 5;
  display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
  background: var(--pa-panel); padding: 8px 0;
}
.series-search { flex: 1; min-width: 180px; }
.segmented { display: inline-flex; border: 1px solid var(--pa-border); border-radius: 8px; overflow: hidden; }
.segmented button {
  padding: 8px 12px; background: var(--pa-panel-2); color: var(--pa-muted);
  border: none; border-right: 1px solid var(--pa-border); cursor: pointer; font-size: 13px; white-space: nowrap;
}
.segmented button:last-child { border-right: none; }
.segmented button.active { background: var(--pa-accent-soft); color: var(--pa-accent); font-weight: 600; }
.seg-count { font-variant-numeric: tabular-nums; opacity: 0.8; margin-left: 2px; }
.bulk-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 8px 0 12px; }
.bulk-count { color: var(--pa-muted); font-size: 13px; margin-right: auto; }

.series-list { list-style: none; display: flex; flex-direction: column; }
.series-row {
  display: flex; align-items: center; gap: 12px;
  padding: 8px 6px; border-bottom: 1px solid var(--pa-border);
}
.series-row:last-child { border-bottom: none; }
.series-row:hover { background: var(--pa-hover); }
.series-row.off .series-cover, .series-row.off .series-name { opacity: 0.45; }
.series-cover {
  width: 44px; height: 44px; flex-shrink: 0; border-radius: 6px; overflow: hidden; background: var(--pa-panel-2);
}
.series-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.series-main { flex: 1; min-width: 0; }
.series-name { font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.series-meta { font-size: 12px; color: var(--pa-muted); margin-top: 3px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.chip { background: var(--pa-panel-2); padding: 1px 8px; border-radius: 999px; }
.hidden-label { color: #e8a33d; }

/* Switch (a styled checkbox, so keyboard + screen readers work as usual) */
.switch { position: relative; display: inline-flex; flex-shrink: 0; cursor: pointer; }
.switch input { position: absolute; opacity: 0; width: 100%; height: 100%; margin: 0; cursor: pointer; }
.switch-track {
  width: 40px; height: 22px; border-radius: 999px; background: var(--pa-border);
  position: relative; transition: background 0.15s;
}
.switch-thumb {
  position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; border-radius: 50%;
  background: #fff; transition: transform 0.15s; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
}
.switch input:checked + .switch-track { background: var(--pa-accent); }
.switch input:checked + .switch-track .switch-thumb { transform: translateX(18px); }
.switch input:focus-visible + .switch-track { outline: 2px solid var(--pa-accent); outline-offset: 2px; }

/* Scan */
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 12px; }
.stat { background: var(--pa-panel-2); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; }
.stat-num { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
.stat-label { font-size: 12px; color: var(--pa-muted); }
.when { font-size: 13px; color: var(--pa-muted); line-height: 1.7; margin-bottom: 16px; }
.progress-box { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
.steps { display: flex; gap: 16px; font-size: 13px; color: var(--pa-muted); }
.step.current { color: var(--pa-accent); font-weight: 600; }
.step.done { color: #4caf7d; }
.progress-bar { height: 8px; background: var(--pa-panel-2); border-radius: 4px; overflow: hidden; }
.progress-fill { height: 100%; background: var(--pa-accent); transition: width 0.3s ease; }
.progress-text { font-size: 13px; color: var(--pa-muted); font-variant-numeric: tabular-nums; }
.primary-action { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.warnings { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; }
.warnings:empty { display: none; }
.warn {
  font-size: 13px; line-height: 1.6; color: #e8a33d;
  background: rgba(232, 163, 61, 0.1); border-radius: 8px; padding: 10px 12px;
}

.adv-row {
  display: flex; align-items: center; gap: 16px;
  padding: 14px 0; border-top: 1px solid var(--pa-border);
}
.card-title + .adv-row { border-top: none; }
.adv-text { flex: 1; min-width: 0; }
.adv-title { font-size: 15px; font-weight: 500; margin-bottom: 2px; }

/* Notice */
.notice {
  position: fixed; left: 50%; transform: translateX(-50%);
  bottom: calc(24px + var(--pa-safe-bottom)); z-index: 300;
  display: flex; align-items: center; gap: 12px;
  max-width: calc(100vw - 32px);
  padding: 12px 14px 12px 18px; border-radius: 10px;
  background: var(--pa-text); color: var(--pa-bg);
  box-shadow: 0 8px 28px var(--pa-shadow); font-size: 14px;
}
.notice.error { background: #e5534b; color: #fff; }
.notice-action {
  background: none; border: none; color: var(--pa-accent); font-weight: 700; cursor: pointer; font-size: 14px; white-space: nowrap;
}
.notice.error .notice-action { color: #fff; text-decoration: underline; }
.notice-close { background: none; border: none; color: inherit; opacity: 0.7; cursor: pointer; font-size: 18px; line-height: 1; }
.notice-enter-active, .notice-leave-active { transition: opacity 0.2s, transform 0.2s; }
.notice-enter-from, .notice-leave-to { opacity: 0; transform: translate(-50%, 10px); }

@media (max-width: 600px) {
  .page-title { font-size: 22px; }
  .card { padding: 16px; }
  .lib-item { flex-wrap: wrap; }
  .row-actions { width: 100%; justify-content: flex-end; }
  .stats { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .stat-num { font-size: 18px; }
  .adv-row { flex-wrap: wrap; }
  .series-toolbar { top: var(--pa-sticky-top); }
}
</style>
