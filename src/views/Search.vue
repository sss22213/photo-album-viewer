<script setup>
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Reader from '../components/Reader.vue'
import TagInput from '../components/TagInput.vue'
import { API_BASE, thumbUrl, searchQuery } from '../lib/api'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()

function normalize(v) {
  if (Array.isArray(v)) return v.filter(Boolean)
  if (typeof v === 'string' && v) return v.split(',').map(s => s.trim()).filter(Boolean)
  return []
}
const csv = (a) => a.join(',')
const qstr = (v) => (typeof v === 'string' ? v : '')

const include = ref(normalize(route.query.include))
const exclude = ref(normalize(route.query.exclude))
const any = ref(normalize(route.query.any))
const text = ref(qstr(route.query.text))
const model = ref(qstr(route.query.model))
const dateFrom = ref(qstr(route.query.dateFrom))
const dateTo = ref(qstr(route.query.dateTo))
const fav = ref(route.query.fav === '1')
const sort = ref(typeof route.query.sort === 'string' ? route.query.sort : 'date')

const showAdvanced = ref(!!(any.value.length || model.value || dateFrom.value || dateTo.value || fav.value))
const models = ref([])

const results = ref([])
const total = ref(0)
const page = ref(0)
const hasMore = ref(true)
const loading = ref(false)
const indexed = ref(true)
const popular = ref([])
const readerIndex = ref(-1)

const sentinel = ref(null)
let io = null
const PAGE_SIZE = 60

const hasQuery = computed(() =>
  include.value.length || exclude.value.length || any.value.length ||
  text.value || model.value || dateFrom.value || dateTo.value || fav.value)

function buildParams(nextPage) {
  return {
    include: include.value, exclude: exclude.value, any: any.value,
    text: text.value, model: model.value,
    dateFrom: dateFrom.value, dateTo: dateTo.value, fav: fav.value,
    sort: sort.value, page: nextPage, pageSize: PAGE_SIZE,
  }
}

async function fetchPopular() {
  try {
    const res = await fetch(`${API_BASE}/api/tags?limit=40`)
    popular.value = await res.json()
  } catch { popular.value = [] }
}

// "Not indexed" comes from the index itself, not from the tag list: an index of
// JPG/WebP or metadata-less PNGs has images but no tags. On error keep `true`.
async function fetchIndexStatus() {
  try {
    const res = await fetch(`${API_BASE}/api/index/status`)
    if (!res.ok) return
    const s = await res.json()
    if (s && typeof s.indexed === 'boolean') indexed.value = s.indexed
  } catch {}
}

async function fetchModels() {
  try {
    const res = await fetch(`${API_BASE}/api/models`)
    models.value = await res.json()
  } catch { models.value = [] }
}

// Bumped by reload(); a response from an older generation (stale filters) is
// dropped so it can't mix into the new result list.
let gen = 0

async function loadMore() {
  if (loading.value || !hasMore.value) return
  const my = gen
  loading.value = true
  try {
    const next = page.value + 1
    const res = await fetch(`${API_BASE}/api/search?${searchQuery(buildParams(next))}`)
    const data = await res.json()
    if (my !== gen) return
    total.value = data.total
    results.value.push(...data.items)
    page.value = next
    hasMore.value = data.hasMore
  } catch {
    if (my === gen) hasMore.value = false
  } finally {
    if (my === gen) {
      loading.value = false
      await nextTick()
      if (my === gen && hasMore.value && document.documentElement.scrollHeight <= window.innerHeight + 200) loadMore()
    }
  }
}

function reload() {
  gen++
  loading.value = false
  results.value = []
  page.value = 0
  hasMore.value = true
  total.value = 0
  loadMore()
}

function updateUrl() {
  const q = {}
  if (include.value.length) q.include = csv(include.value)
  if (exclude.value.length) q.exclude = csv(exclude.value)
  if (any.value.length) q.any = csv(any.value)
  if (text.value) q.text = text.value
  if (model.value) q.model = model.value
  if (dateFrom.value) q.dateFrom = dateFrom.value
  if (dateTo.value) q.dateTo = dateTo.value
  if (fav.value) q.fav = '1'
  if (sort.value !== 'date') q.sort = sort.value
  router.replace({ query: q })
}

// Immediate reload for structured filters.
watch([include, exclude, any, model, dateFrom, dateTo, fav, sort], () => { updateUrl(); reload() }, { deep: true })

// Debounced reload for free-text typing. When the text came from the URL
// (top-bar search while already on /search, back/forward) reload right away.
let textTimer = null
watch(text, (v) => {
  if (textTimer) { clearTimeout(textTimer); textTimer = null }
  if (v === qstr(route.query.text)) { reload(); return }
  textTimer = setTimeout(() => { updateUrl(); reload() }, 350)
})

// The URL is the source of truth for every filter: sync all of them (missing
// ones fall back to defaults). Only assign on a real change to avoid loops.
watch(() => route.query, (q) => {
  if (route.name !== 'search') return
  const syncList = (r, v) => { const n = normalize(v); if (csv(n) !== csv(r.value)) r.value = n }
  const syncStr = (r, v) => { const s = qstr(v); if (s !== r.value) r.value = s }
  syncList(include, q.include)
  syncList(exclude, q.exclude)
  syncList(any, q.any)
  syncStr(text, q.text)
  syncStr(model, q.model)
  syncStr(dateFrom, q.dateFrom)
  syncStr(dateTo, q.dateTo)
  const f = q.fav === '1'
  if (f !== fav.value) fav.value = f
  const s = typeof q.sort === 'string' && q.sort ? q.sort : 'date'
  if (s !== sort.value) sort.value = s
})

function addInclude(tag) {
  if (!include.value.includes(tag)) include.value = [...include.value, tag]
}
function clearAll() {
  include.value = []
  exclude.value = []
  any.value = []
  text.value = ''
  model.value = ''
  dateFrom.value = ''
  dateTo.value = ''
  fav.value = false
}
function openItem(i) { readerIndex.value = i }

onMounted(() => {
  fetchIndexStatus()
  fetchPopular()
  fetchModels()
  reload()
  io = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) loadMore()
  }, { rootMargin: '600px' })
  if (sentinel.value) io.observe(sentinel.value)
})
onBeforeUnmount(() => { if (io) io.disconnect(); if (textTimer) clearTimeout(textTimer) })
</script>

<template>
  <div class="search">
    <div class="s-head">
      <h2 class="s-title">{{ t('search.title') }}</h2>
      <span class="s-count" v-if="indexed">{{ t('search.results', { count: total }) }}</span>
    </div>

    <div class="s-layout">
      <!-- Sidebar -->
      <aside class="s-side">
        <label class="s-label">{{ t('search.fullText') }}</label>
        <input v-model="text" class="s-text" :placeholder="t('search.fullTextPlaceholder')" />

        <label class="s-label">{{ t('search.include') }}</label>
        <TagInput v-model="include" variant="include" :placeholder="t('search.placeholder')" />
        <label class="s-label">{{ t('search.exclude') }}</label>
        <TagInput v-model="exclude" variant="exclude" :placeholder="t('search.placeholder')" />

        <button class="s-adv-toggle" @click="showAdvanced = !showAdvanced">
          {{ showAdvanced ? '▾' : '▸' }} {{ t('search.advanced') }}
        </button>

        <div v-if="showAdvanced" class="s-advanced">
          <label class="s-label">{{ t('search.any') }}</label>
          <TagInput v-model="any" :placeholder="t('search.placeholder')" />

          <label class="s-label">{{ t('search.model') }}</label>
          <select v-model="model" class="s-select wide">
            <option value="">{{ t('search.anyModel') }}</option>
            <option v-for="m in models" :key="m.model" :value="m.model">{{ m.model }} ({{ m.count }})</option>
          </select>

          <label class="s-label">{{ t('search.dateRange') }}</label>
          <div class="s-dates">
            <input v-model="dateFrom" type="date" class="s-select" />
            <span class="s-dash">–</span>
            <input v-model="dateTo" type="date" class="s-select" />
          </div>

          <label class="s-check">
            <input type="checkbox" v-model="fav" />
            {{ t('search.onlyFavorites') }}
          </label>
        </div>

        <div class="s-controls">
          <label class="s-label inline">{{ t('search.sort') }}</label>
          <select v-model="sort" class="s-select">
            <option value="date">{{ t('search.sortDate') }}</option>
            <option value="oldest">{{ t('search.sortOldest') }}</option>
            <option value="added">{{ t('search.sortAdded') }}</option>
            <option value="random">{{ t('search.sortRandom') }}</option>
          </select>
          <button v-if="hasQuery" class="s-clear" @click="clearAll">{{ t('search.clear') }}</button>
        </div>

        <div v-if="popular.length" class="s-popular">
          <div class="s-label">{{ t('search.topTags') }}</div>
          <div class="pop-tags">
            <button v-for="tg in popular" :key="tg.tag" class="tag-chip" @click="addInclude(tg.tag)">
              {{ tg.tag }} <span class="tag-count">{{ tg.count }}</span>
            </button>
          </div>
        </div>
      </aside>

      <!-- Results -->
      <div class="s-main">
        <div v-if="!indexed" class="empty-state">
          <p>{{ t('search.notIndexed') }}</p>
        </div>
        <div v-else-if="!loading && results.length === 0 && !hasMore" class="empty-state">
          <p>{{ t('search.noResults') }}</p>
        </div>
        <div v-else class="res-grid">
          <div
            v-for="(it, i) in results"
            :key="it.album + '/' + it.file"
            class="res-card"
            @click="openItem(i)"
          >
            <img class="thumb" v-lazy-src="thumbUrl(it.album, it.file)" :alt="it.file" />
          </div>
        </div>
        <div ref="sentinel" class="sentinel"></div>
        <div v-if="loading" class="s-loading">{{ t('search.loading') }}</div>
      </div>
    </div>

    <Reader :items="results" :initial-index="readerIndex" @close="readerIndex = -1" />
  </div>
</template>

<style scoped>
.s-head { display: flex; align-items: baseline; gap: 14px; margin-bottom: 16px; }
.s-title { font-size: 28px; color: var(--pa-accent); }
.s-count { color: var(--pa-muted); font-size: 14px; }

.s-layout { display: flex; gap: 22px; align-items: flex-start; }
.s-side {
  width: 280px; flex-shrink: 0; position: sticky; top: var(--pa-sticky-top);
  max-height: calc(100vh - 88px); max-height: calc(100dvh - 88px);
  overflow-y: auto; padding-right: 4px;
}
.s-label { display: block; font-size: 13px; color: var(--pa-muted); margin: 14px 0 6px; }
.s-label:first-child { margin-top: 0; }
.s-label.inline { margin: 0; }

.s-text {
  width: 100%; background: var(--pa-panel-2); color: var(--pa-text);
  border: 1px solid var(--pa-border); border-radius: 8px; padding: 9px 12px; font-size: 14px;
}

.s-adv-toggle {
  margin-top: 16px; background: transparent; color: var(--pa-text);
  border: none; cursor: pointer; font-size: 14px; padding: 4px 0; text-align: left; width: 100%;
}
.s-adv-toggle:hover { color: var(--pa-accent); }
.s-advanced {
  border-left: 2px solid var(--pa-border); padding-left: 12px; margin-top: 4px;
}
.s-dates { display: flex; align-items: center; gap: 6px; }
.s-dash { color: var(--pa-muted); }
.s-check { display: flex; align-items: center; gap: 8px; margin-top: 14px; font-size: 14px; color: var(--pa-text); cursor: pointer; }
.s-check input { width: 16px; height: 16px; accent-color: var(--pa-accent); }

.s-controls { display: flex; align-items: center; gap: 10px; margin-top: 16px; }
.s-select {
  background: var(--pa-panel-2); color: var(--pa-text); border: 1px solid var(--pa-border);
  border-radius: 8px; padding: 7px 10px; font-size: 14px; cursor: pointer;
}
.s-select.wide { width: 100%; }
.s-clear {
  margin-left: auto; background: transparent; color: var(--pa-accent);
  border: 1px solid var(--pa-accent); border-radius: 8px; padding: 6px 12px; cursor: pointer; font-size: 13px;
}
.s-clear:hover { background: var(--pa-accent); color: #fff; }

.s-popular { margin-top: 22px; }
.pop-tags { display: flex; flex-wrap: wrap; gap: 6px; }

.s-main { flex: 1; min-width: 0; }
.empty-state { text-align: center; padding: 60px 20px; color: var(--pa-muted); font-size: 18px; }

.res-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 10px;
}
@media (max-width: 600px) { .res-grid { grid-template-columns: repeat(3, 1fr); gap: 6px; } }

.res-card {
  position: relative; width: 100%; padding-top: 100%;
  border-radius: 8px; overflow: hidden; cursor: pointer; background: var(--pa-panel);
  transition: transform 0.15s, box-shadow 0.15s;
}
.res-card:hover { transform: scale(1.03); box-shadow: 0 4px 16px rgba(233,69,96,0.3); }
.res-card img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }

.sentinel { height: 1px; }
.s-loading { text-align: center; padding: 24px; color: var(--pa-muted); font-size: 14px; }

@media (max-width: 760px) {
  /* Stacked: stretch the children to the full width. With the row layout's
     align-items: flex-start, .s-main would shrink to its content's intrinsic
     width, and result cards have none (padding-top squares with absolutely
     positioned images), so the results grid collapsed to nothing. */
  .s-layout { flex-direction: column; align-items: stretch; }
  .s-side { width: 100%; position: static; max-height: none; }
}
</style>
