<script setup>
import { ref, onMounted, onActivated, onBeforeUnmount, onDeactivated, computed, nextTick, watch } from 'vue'
import { useRouter, onBeforeRouteLeave } from 'vue-router'
import { useI18n } from 'vue-i18n'
import FavoriteButton from '../components/FavoriteButton.vue'
import TagInput from '../components/TagInput.vue'
import { useFavorites } from '../composables/useFavorites'
import { useLibraryVersion } from '../composables/useLibraryVersion'

const { t } = useI18n()
const fav = useFavorites()
const { version: libraryVersion } = useLibraryVersion()
let loadedVersion = libraryVersion.value

defineOptions({ name: 'AlbumList' })

const SCROLL_KEY = 'albums-scroll-y'

function getCurrentScrollY() {
  return window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0
}

// sessionStorage can throw (storage blocked); scroll restore is best-effort.
function saveScroll() {
  try { sessionStorage.setItem(SCROLL_KEY, String(getCurrentScrollY())) } catch {}
}

function restoreScroll() {
  let y = 0
  try { y = parseInt(sessionStorage.getItem(SCROLL_KEY) || '0', 10) } catch {}
  if (!y || y <= 0) return
  // Wait for Vue patch + browser layout before scrolling. Mobile browsers
  // clamp scrollTo to current document height, so we must run after the
  // album grid is laid out at full height.
  nextTick(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.scrollTo(0, y)
      })
    })
  })
}

onBeforeRouteLeave(() => { saveScroll() })
onDeactivated(() => { saveScroll() })
onBeforeUnmount(() => { saveScroll() })
onActivated(async () => {
  // Reading progress may have changed while this page was cached (reader on
  // a series page): refresh status dots / bars / status filter.
  loadProgress()
  // Settings changed the library while this page was cached: refetch first.
  if (libraryVersion.value !== loadedVersion) await loadAlbums()
  restoreScroll()
})

const router = useRouter()
const albums = ref([])
const settings = ref({ enabledAlbums: [] })
const loading = ref(true)
const selectedAlbums = ref(new Set())
const viewMode = ref('single')

const API_BASE = import.meta.env.VITE_API_URL || ''

// ---- Filters & sorting ----
const nameQuery = ref('')
const sortMode = ref('az')          // 'az' | 'za' | 'newest' | 'oldest' | 'added' | 'count'
const isTimeSort = computed(() => sortMode.value === 'newest' || sortMode.value === 'oldest')
const sourceFilter = ref('all')
const statusFilter = ref('all')     // 'all' | 'unread' | 'reading' | 'read'
const tagFilter = ref([])
const tagAlbums = ref(null)         // Set<string> of album names, or null when no tag filter
const modelFilter = ref('')        // SD model (the closest "author" axis)
const modelAlbums = ref(null)      // Set<string> of album names, or null when no model filter
const models = ref([])
const progressMap = ref({})

const sources = computed(() => {
  const set = new Set()
  for (const a of albums.value) set.add(albumSource(a.name))
  return [...set].sort()
})

function albumSource(name) {
  const i = name.indexOf('/')
  return i === -1 ? 'Manual' : name.substring(0, i)
}
function albumBase(name) {
  const i = name.indexOf('/')
  return i === -1 ? name : name.substring(i + 1)
}
function statusOf(name) {
  const p = progressMap.value[name]
  if (!p || !p.total) return 'unread'
  if (p.completed) return 'read'
  return 'reading'
}
function percentOf(name) {
  const p = progressMap.value[name]
  return (p && p.total) ? Math.min(100, Math.round((p.page + 1) / p.total * 100)) : 0
}

const displayAlbums = computed(() => {
  let list = albums.value
  const q = nameQuery.value.trim().toLowerCase()
  if (q) list = list.filter(a => a.name.toLowerCase().includes(q))
  if (sourceFilter.value !== 'all') list = list.filter(a => albumSource(a.name) === sourceFilter.value)
  if (statusFilter.value !== 'all') list = list.filter(a => statusOf(a.name) === statusFilter.value)
  if (tagAlbums.value) list = list.filter(a => tagAlbums.value.has(a.name))
  if (modelAlbums.value) list = list.filter(a => modelAlbums.value.has(a.name))
  const arr = [...list]
  switch (sortMode.value) {
    case 'za': arr.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true })); break
    // `time` comes from the server (name date > newest indexed image > folder mtime).
    // Series with no known time sort last in both directions.
    case 'newest': arr.sort((a, b) => (b.time || 0) - (a.time || 0) || a.name.localeCompare(b.name, undefined, { numeric: true })); break
    case 'oldest': arr.sort((a, b) => (a.time || Infinity) - (b.time || Infinity) || a.name.localeCompare(b.name, undefined, { numeric: true })); break
    case 'added': arr.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name, undefined, { numeric: true })); break
    case 'count': arr.sort((a, b) => b.photoCount - a.photoCount || a.name.localeCompare(b.name, undefined, { numeric: true })); break
    default: arr.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  }
  return arr
})

function albumInitial(name) {
  const c = (albumBase(name)[0] || '#').toUpperCase()
  return /[A-Z]/.test(c) ? c : '#'
}
const letters = computed(() => [...new Set(displayAlbums.value.map(a => albumInitial(a.name)))].sort())
function jumpToLetter(letter) {
  const idx = displayAlbums.value.findIndex(a => albumInitial(a.name) === letter)
  if (idx < 0) return
  const el = document.querySelector(`[data-album-idx="${idx}"]`)
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

async function applyTagFilter() {
  if (!tagFilter.value.length) { tagAlbums.value = null; return }
  try {
    const qs = tagFilter.value.map(encodeURIComponent).join(',')
    const res = await fetch(`${API_BASE}/api/albums-by-tag?include=${qs}`)
    const data = await res.json()
    tagAlbums.value = new Set(data.albums || [])
  } catch { tagAlbums.value = new Set() }
}
watch(tagFilter, applyTagFilter, { deep: true })

async function applyModelFilter() {
  if (!modelFilter.value) { modelAlbums.value = null; return }
  try {
    const res = await fetch(`${API_BASE}/api/albums-by-model?model=${encodeURIComponent(modelFilter.value)}`)
    const data = await res.json()
    modelAlbums.value = new Set(data.albums || [])
  } catch { modelAlbums.value = new Set() }
}
watch(modelFilter, applyModelFilter)

async function loadModels() {
  try {
    const res = await fetch(`${API_BASE}/api/models`)
    models.value = await res.json()
  } catch {}
}

// Called on mount and on every activation; only the newest response applies.
let progressSeq = 0
async function loadProgress() {
  const my = ++progressSeq
  try {
    const res = await fetch(`${API_BASE}/api/progress`)
    const map = await res.json()
    if (my === progressSeq) progressMap.value = map
  } catch {}
}

const hasFilter = computed(() =>
  nameQuery.value || sourceFilter.value !== 'all' || statusFilter.value !== 'all' ||
  tagFilter.value.length > 0 || modelFilter.value)
function clearFilters() {
  nameQuery.value = ''
  sourceFilter.value = 'all'
  statusFilter.value = 'all'
  tagFilter.value = []
  modelFilter.value = ''
}

const isAlbumSelected = (albumName) => {
  return selectedAlbums.value.has(albumName)
}

async function loadAlbums() {
  loadedVersion = libraryVersion.value
  try {
    const [albumsRes, settingsRes] = await Promise.all([
      fetch(`${API_BASE}/api/albums-manifest`),
      fetch(`${API_BASE}/api/settings`),
    ])
    albums.value = (await albumsRes.json()).filter(a => !a.hidden)
    settings.value = await settingsRes.json()
  } catch {
    albums.value = []
    settings.value = { enabledAlbums: [] }
  } finally {
    loading.value = false
  }
}

function openAlbum(name) {
  if (viewMode.value === 'single') {
    router.push({ name: 'album', params: { name } })
  } else {
    toggleSelection(name)
  }
}

function toggleSelection(name) {
  if (selectedAlbums.value.has(name)) {
    selectedAlbums.value.delete(name)
  } else {
    selectedAlbums.value.add(name)
  }
}

function toggleSelectAll() {
  const list = displayAlbums.value
  if (list.length && list.every(a => selectedAlbums.value.has(a.name))) {
    list.forEach(a => selectedAlbums.value.delete(a.name))
  } else {
    list.forEach(a => selectedAlbums.value.add(a.name))
  }
}

function viewSelectedAlbums() {
  if (selectedAlbums.value.size === 0) {
    alert(t('albums.selectAtLeastOne'))
    return
  }
  // Encode each name first so a comma inside a series name survives the split.
  const names = Array.from(selectedAlbums.value).map(encodeURIComponent).join(',')
  router.push({ name: 'merged', params: { names } })
}

function formatCount(n) {
  return t('albums.photoCount', { count: n })
}

// Day shown on the card while sorting by time: the date in the series name if
// it has one, otherwise `time` in the viewer's local timezone.
function seriesDate(album) {
  if (album.nameDate) return album.nameDate
  if (!album.time) return ''
  const d = new Date(album.time)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function isAllSelected() {
  const list = displayAlbums.value
  return list.length > 0 && list.every(a => selectedAlbums.value.has(a.name))
}

function countSelected() {
  return selectedAlbums.value.size
}

onMounted(async () => {
  await loadAlbums()
  loadProgress()
  loadModels()
  // After albums render, restore scroll if returning from a child page.
  restoreScroll()
})
</script>

<template>
  <div>
    <div class="page-header">
      <h2 class="page-title">{{ t('albums.title') }}</h2>
      <div class="view-controls">
        <button
          class="view-btn"
          :class="{ active: viewMode === 'single' }"
          @click="viewMode = 'single'"
        >
          {{ t('albums.single') }}
        </button>
        <button
          class="view-btn"
          :class="{ active: viewMode === 'multi' }"
          @click="viewMode = 'multi'"
        >
          {{ t('albums.multi') }}
        </button>
      </div>
    </div>

    <!-- Filter / sort toolbar -->
    <div v-if="!loading && albums.length > 0" class="lib-toolbar">
      <input v-model="nameQuery" class="lib-input" :placeholder="t('albums.searchName')" />
      <select v-model="sortMode" class="lib-select">
        <option value="az">{{ t('albums.sortAZ') }}</option>
        <option value="za">{{ t('albums.sortZA') }}</option>
        <option value="newest">{{ t('albums.sortNewest') }}</option>
        <option value="oldest">{{ t('albums.sortOldest') }}</option>
        <option value="added">{{ t('albums.sortAdded') }}</option>
        <option value="count">{{ t('albums.sortCount') }}</option>
      </select>
      <select v-model="sourceFilter" class="lib-select">
        <option value="all">{{ t('albums.allSources') }}</option>
        <option v-for="s in sources" :key="s" :value="s">{{ s }}</option>
      </select>
      <select v-model="statusFilter" class="lib-select">
        <option value="all">{{ t('albums.allStatus') }}</option>
        <option value="unread">{{ t('status.unread') }}</option>
        <option value="reading">{{ t('status.reading') }}</option>
        <option value="read">{{ t('status.read') }}</option>
      </select>
      <select v-if="models.length" v-model="modelFilter" class="lib-select">
        <option value="">{{ t('albums.allModels') }}</option>
        <option v-for="m in models" :key="m.model" :value="m.model">{{ m.model }} ({{ m.count }})</option>
      </select>
      <div class="lib-tags"><TagInput v-model="tagFilter" :placeholder="t('albums.filterTag')" /></div>
      <button v-if="hasFilter" class="lib-clear" @click="clearFilters">{{ t('search.clear') }}</button>
      <span class="lib-count">{{ t('albums.shown', { count: displayAlbums.length }) }}</span>
    </div>

    <div v-if="viewMode === 'multi' && albums.length > 0" class="multi-bar">
      <button class="select-all-btn" @click="toggleSelectAll">
        {{ isAllSelected() ? t('albums.deselectAll') : t('albums.selectAll') }} ({{ countSelected() }})
      </button>
      <button
        class="view-selected-btn"
        @click="viewSelectedAlbums"
        :disabled="selectedAlbums.size === 0"
      >
        {{ t('albums.viewSelected') }} ({{ selectedAlbums.size }})
      </button>
    </div>

    <div v-if="loading" class="loading">{{ t('albums.loading') }}</div>
    <div v-else-if="albums.length === 0" class="empty-state">
      <p>{{ t('albums.empty') }}</p>
      <p class="hint">{{ t('albums.emptyHint') }}</p>
    </div>
    <div v-else-if="displayAlbums.length === 0" class="empty-state">
      <p>{{ t('albums.noMatch') }}</p>
    </div>
    <div v-else class="lib-body">
      <div class="album-grid">
        <div
          v-for="(album, idx) in displayAlbums"
          :key="album.name"
          :data-album-idx="idx"
          class="album-card"
          :class="{ selected: viewMode === 'multi' && isAlbumSelected(album.name) }"
          @click="openAlbum(album.name)"
        >
          <div class="album-cover">
            <img
              v-if="album.coverFile"
              class="thumb"
              :src="`${API_BASE}/api/albums/thumb?album=${encodeURIComponent(album.name)}&filename=${encodeURIComponent(album.coverFile)}`"
              :alt="album.name"
              loading="lazy"
            />
            <div v-else class="album-placeholder">
              <span class="folder-icon">
                <svg width="48" height="48" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
                </svg>
              </span>
            </div>
            <span v-if="album.hasChapters" class="chapter-badge">{{ t('albums.chapters') }}</span>
            <span v-if="statusOf(album.name) !== 'unread'" class="status-dot" :class="'st-' + statusOf(album.name)"></span>
            <div class="card-fav" :class="{ shown: fav.isAlbumFav(album.name) }">
              <FavoriteButton type="album" :album-name="album.name" :size="18" />
            </div>
            <div v-if="statusOf(album.name) === 'reading'" class="card-progress">
              <div class="card-progress-fill" :style="{ width: percentOf(album.name) + '%' }"></div>
            </div>
          </div>
          <div class="album-info">
            <div class="album-name-row">
              <h3 class="album-name">{{ album.name }}</h3>
              <input
                v-if="viewMode === 'multi'"
                type="checkbox"
                :checked="isAlbumSelected(album.name)"
                @click.stop="toggleSelection(album.name)"
                class="album-checkbox"
              />
            </div>
            <p class="album-count">
              {{ formatCount(album.photoCount) }}<template v-if="isTimeSort && seriesDate(album)"> · {{ seriesDate(album) }}</template>
            </p>
          </div>
        </div>
      </div>

      <!-- A-Z jump rail -->
      <div v-if="letters.length > 1" class="az-rail">
        <button v-for="l in letters" :key="l" class="az-item" @click="jumpToLetter(l)">{{ l }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 24px;
}

.page-title {
  font-size: 28px;
  color: var(--pa-accent);
}

.view-controls {
  display: flex;
  gap: 8px;
}

.view-btn {
  padding: 8px 16px;
  background: var(--pa-panel);
  color: var(--pa-text);
  border: 1px solid var(--pa-border);
  border-radius: 8px;
  cursor: pointer;
  font-size: 14px;
  transition: background 0.2s, border-color 0.2s;
}

.view-btn.active {
  background: var(--pa-accent);
  border-color: var(--pa-accent);
  color: white;
}

.view-btn:hover:not(.active) {
  background: var(--pa-panel-2);
  border-color: var(--pa-accent);
}

.sources-btn {
  background: var(--pa-panel-2);
  border-color: var(--pa-panel-2);
}

.multi-bar {
  display: flex;
  gap: 12px;
  margin-bottom: 16px;
}

.select-all-btn {
  padding: 8px 16px;
  background: var(--pa-panel);
  color: var(--pa-accent);
  border: 1px solid var(--pa-accent);
  border-radius: 8px;
  cursor: pointer;
  font-size: 14px;
  transition: background 0.2s;
}

.select-all-btn:hover {
  background: var(--pa-panel-2);
}

.view-selected-btn {
  padding: 8px 16px;
  background: var(--pa-accent);
  color: white;
  border: none;
  border-radius: 8px;
  cursor: pointer;
  font-size: 14px;
  font-weight: 500;
  transition: opacity 0.2s;
}

.view-selected-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.view-selected-btn:hover:not(:disabled) {
  opacity: 0.85;
}

.album-card.selected {
  border: 2px solid var(--pa-accent);
}

.source-label {
  grid-column: 1 / -1;
  font-size: 18px;
  font-weight: 600;
  color: var(--pa-accent);
  margin-bottom: 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--pa-border);
}

.manual-label {
  font-size: 16px;
  color: var(--pa-muted);
}

.album-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.album-checkbox {
  width: 18px;
  height: 18px;
  accent-color: var(--pa-accent);
  flex-shrink: 0;
}

.loading, .empty-state {
  text-align: center;
  padding: 60px 20px;
  color: var(--pa-muted);
  font-size: 18px;
}

.empty-state .hint {
  font-size: 14px;
  color: var(--pa-muted);
  margin-top: 8px;
}

/* Filter / sort toolbar */
.lib-toolbar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 20px;
}
.lib-input, .lib-select {
  background: var(--pa-panel); color: var(--pa-text);
  border: 1px solid var(--pa-border); border-radius: 8px; padding: 8px 12px; font-size: 14px;
}
.lib-input { min-width: 180px; }
.lib-select { cursor: pointer; }
.lib-tags { flex: 1; min-width: 220px; }
.lib-clear {
  background: transparent; color: var(--pa-accent); border: 1px solid var(--pa-accent);
  border-radius: 8px; padding: 7px 12px; cursor: pointer; font-size: 13px;
}
.lib-clear:hover { background: var(--pa-accent); color: #fff; }
.lib-count { color: var(--pa-muted); font-size: 13px; margin-left: auto; }

/* Body = grid + A-Z rail */
.lib-body { display: flex; gap: 10px; align-items: flex-start; }

.status-dot {
  position: absolute; top: 8px; left: 8px; z-index: 2;
  width: 11px; height: 11px; border-radius: 50%; box-shadow: 0 0 0 2px rgba(0,0,0,0.35);
}
.status-dot.st-reading { background: var(--pa-accent); }
.status-dot.st-read { background: #4ad07d; }

/* Komga-style reading-progress bar across the bottom of the cover */
.card-progress {
  position: absolute; left: 0; right: 0; bottom: 0; z-index: 2;
  height: 4px; background: rgba(0, 0, 0, 0.55);
}
.card-progress-fill { height: 100%; background: var(--pa-accent); }

.az-rail {
  position: sticky; top: var(--pa-sticky-top); flex-shrink: 0;
  display: flex; flex-direction: column; gap: 1px;
  max-height: calc(100vh - 90px); max-height: calc(100dvh - 90px);
  overflow-y: auto; padding-left: 2px;
  scrollbar-width: none;
}
.az-rail::-webkit-scrollbar { display: none; }
.az-item {
  background: none; border: none; color: var(--pa-muted); cursor: pointer;
  font-size: 11px; padding: 1px 6px; border-radius: 4px; font-variant-numeric: tabular-nums;
}
.az-item:hover { color: var(--pa-accent); background: var(--pa-panel); }
@media (max-width: 700px) { .az-rail { display: none; } }

.album-grid {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 20px;
}

@media (max-width: 1400px) {
  .album-grid {
    grid-template-columns: repeat(3, 1fr);
  }
}

@media (max-width: 1000px) {
  .album-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 600px) {
  .album-grid {
    grid-template-columns: repeat(2, 1fr);
    gap: 12px;
  }
  .page-title { font-size: 22px; }
}

.album-card {
  background: var(--pa-panel);
  border-radius: 12px;
  overflow: hidden;
  cursor: pointer;
  transition: transform 0.2s, box-shadow 0.2s;
  box-shadow: 0 2px 8px rgba(0,0,0,0.2);
}

.album-card:hover {
  transform: translateY(-4px);
  box-shadow: 0 8px 24px rgba(0,0,0,0.45);
}

.album-cover {
  width: 100%;
  aspect-ratio: 4/3;
  background: var(--pa-panel-2);
  overflow: hidden;
  position: relative;
}

.card-fav {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  opacity: 0;
  transition: opacity 0.15s;
}
.album-card:hover .card-fav,
.card-fav.shown { opacity: 1; }

.chapter-badge {
  position: absolute;
  bottom: 8px;
  left: 8px;
  z-index: 2;
  background: rgba(15, 52, 96, 0.9);
  color: #fff;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  letter-spacing: 0.5px;
}

.album-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: opacity 0.2s;
}

.album-placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.album-info {
  padding: 14px 16px;
}

.album-name {
  font-size: 16px;
  color: var(--pa-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.album-count {
  font-size: 13px;
  color: var(--pa-muted);
  margin-top: 4px;
}

@media (max-width: 600px) {
  .album-info { padding: 10px 12px; }
  .album-name { font-size: 14px; }
}
</style>
