<script setup>
import { ref, computed, onMounted, onActivated, onBeforeUnmount, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Reader from '../components/Reader.vue'
import TagInput from '../components/TagInput.vue'
import { API_BASE, thumbUrl, searchQuery } from '../lib/api'

const { t } = useI18n()

const include = ref([])
const fav = ref(false)
const groupBy = ref('date')        // 'date' | 'folder'
const layout = ref('justified')    // 'justified' | 'masonry'
const buckets = ref([])
const allBuckets = ref([])
const total = ref(0)
const page = ref(0)
const hasMore = ref(true)
const loading = ref(false)
const indexed = ref(true)
const readerIndex = ref(-1)

const gridEl = ref(null)
const sentinel = ref(null)
const containerWidth = ref(0)
let ro = null
let io = null

const PAGE_SIZE = 120

const flatItems = computed(() => buckets.value.flatMap(b => b.items))

// Bumped by reset(); responses from an older generation (stale filters) are
// dropped. `inflight` is the current generation's pending page load.
let gen = 0
let inflight = null

function loadMore() {
  if (loading.value || !hasMore.value) return inflight || Promise.resolve()
  const my = gen
  const p = loadPage(my).finally(() => { if (inflight === p) inflight = null })
  inflight = p
  return p
}

async function loadPage(my) {
  loading.value = true
  try {
    const next = page.value + 1
    const qs = searchQuery({ include: include.value, fav: fav.value, sort: 'date', page: next, pageSize: PAGE_SIZE })
    const res = await fetch(`${API_BASE}/api/timeline?${qs}`)
    const data = await res.json()
    if (my !== gen) return
    total.value = data.total
    indexed.value = !(data.total === 0 && next === 1 && include.value.length === 0 && !fav.value)
    if (next === 1 && data.allBuckets) allBuckets.value = data.allBuckets
    // Merge incoming buckets, joining a split day across page boundaries.
    for (const b of data.buckets) {
      const last = buckets.value[buckets.value.length - 1]
      if (last && last.date === b.date) last.items.push(...b.items)
      else buckets.value.push({ date: b.date, items: b.items })
    }
    page.value = next
    hasMore.value = data.hasMore
  } catch {
    if (my === gen) hasMore.value = false
  } finally {
    if (my === gen) {
      loading.value = false
      await nextTick()
      if (my === gen) maybeFill()
    }
  }
}

// If the first page didn't fill the viewport, keep loading.
function maybeFill() {
  if (!hasMore.value || loading.value) return
  if (document.documentElement.scrollHeight <= window.innerHeight + 200) loadMore()
}

function reset() {
  gen++
  inflight = null
  loading.value = false
  buckets.value = []
  allBuckets.value = []
  page.value = 0
  hasMore.value = true
  total.value = 0
  loadMore()
}

watch([include, fav], () => reset(), { deep: true })

// ---- Justified layout ----
function rowsFor(items) {
  const cw = containerWidth.value
  const targetH = cw < 600 ? 130 : 200
  const gap = 4
  if (!cw) return [{ h: targetH, items: items.map(it => ({ it, w: targetH })) }]
  const rows = []
  let row = []
  let arSum = 0
  for (const it of items) {
    const ar = (it.w && it.h) ? it.w / it.h : 1
    row.push({ it, ar }); arSum += ar
    if (arSum * targetH + gap * (row.length - 1) >= cw) {
      const h = (cw - gap * (row.length - 1)) / arSum
      rows.push({ h, items: row.map(r => ({ it: r.it, w: h * r.ar })) })
      row = []; arSum = 0
    }
  }
  if (row.length) rows.push({ h: targetH, items: row.map(r => ({ it: r.it, w: targetH * r.ar })) })
  return rows
}

// Group images either by date (server buckets) or by folder/album (client-side
// over what's loaded so far).
const folderGroups = computed(() => {
  const map = new Map()
  for (const it of flatItems.value) {
    if (!map.has(it.album)) map.set(it.album, [])
    map.get(it.album).push(it)
  }
  return [...map.entries()].map(([album, items]) => ({ key: album, label: album, items }))
})

const renderGroups = computed(() => {
  const src = groupBy.value === 'folder'
    ? folderGroups.value
    : buckets.value.map(b => ({ key: b.date, label: b.date, items: b.items }))
  return src.map(g => ({
    key: g.key,
    label: g.label,
    items: g.items,
    rows: layout.value === 'justified' ? rowsFor(g.items) : null,
  }))
})

function openItem(it) {
  readerIndex.value = flatItems.value.indexOf(it)
}

// ---- Date rail (months) ----
const months = computed(() => {
  const seen = new Set()
  const out = []
  for (const b of allBuckets.value) {
    const m = b.date.slice(0, 7)
    if (!seen.has(m)) { seen.add(m); out.push(m) }
  }
  return out
})

async function jumpToMonth(month) {
  const my = gen
  let guard = 0
  while (my === gen && !buckets.value.some(b => b.date.startsWith(month)) && guard < 100) {
    // A page is already loading (e.g. the first page): wait for it instead of
    // burning the guard on no-op calls.
    if (loading.value && inflight) { await inflight; continue }
    if (!hasMore.value) break
    guard++
    await loadMore()
  }
  if (my !== gen) return
  await nextTick()
  const target = buckets.value.find(b => b.date.startsWith(month))
  if (target) {
    const el = document.getElementById('bk-' + target.date)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

onMounted(() => {
  ro = new ResizeObserver(entries => {
    for (const e of entries) containerWidth.value = e.contentRect.width
  })
  if (gridEl.value) { ro.observe(gridEl.value); containerWidth.value = gridEl.value.clientWidth }
  io = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) loadMore()
  }, { rootMargin: '600px' })
  if (sentinel.value) io.observe(sentinel.value)
  reset()
})

onBeforeUnmount(() => { if (ro) ro.disconnect(); if (io) io.disconnect() })
</script>

<template>
  <div class="timeline">
    <div class="tl-head">
      <h2 class="tl-title">{{ t('timeline.title') }}</h2>
      <span class="tl-count" v-if="total">{{ t('timeline.count', { count: total }) }}</span>
    </div>

    <div class="tl-filter">
      <div class="tl-tags"><TagInput v-model="include" :placeholder="t('timeline.filter')" /></div>
      <button class="tl-toggle" :class="{ active: fav }" @click="fav = !fav">
        ♥ {{ t('search.onlyFavorites') }}
      </button>
      <select v-model="groupBy" class="tl-select">
        <option value="date">{{ t('timeline.byDate') }}</option>
        <option value="folder">{{ t('timeline.byFolder') }}</option>
      </select>
      <select v-model="layout" class="tl-select">
        <option value="justified">{{ t('timeline.justified') }}</option>
        <option value="masonry">{{ t('timeline.masonry') }}</option>
      </select>
    </div>

    <div v-if="!indexed" class="empty-state">
      <p>{{ t('timeline.empty') }}</p>
      <p class="hint">{{ t('timeline.emptyHint') }}</p>
    </div>

    <div class="tl-body">
      <div ref="gridEl" class="tl-grid">
        <section v-for="g in renderGroups" :key="g.key" class="bucket">
          <h3 :id="'bk-' + g.key" class="bucket-date">{{ g.label }}</h3>

          <template v-if="layout === 'justified'">
            <div v-for="(row, ri) in g.rows" :key="ri" class="just-row" :style="{ height: row.h + 'px' }">
              <div
                v-for="cell in row.items"
                :key="cell.it.album + '/' + cell.it.file"
                class="cell"
                :style="{ width: cell.w + 'px' }"
                @click="openItem(cell.it)"
              >
                <img class="thumb" :src="thumbUrl(cell.it.album, cell.it.file)" :alt="cell.it.file" loading="lazy" />
              </div>
            </div>
          </template>

          <div v-else class="masonry">
            <div
              v-for="it in g.items"
              :key="it.album + '/' + it.file"
              class="masonry-item"
              @click="openItem(it)"
            >
              <img class="thumb" :src="thumbUrl(it.album, it.file)" :alt="it.file" loading="lazy" />
            </div>
          </div>
        </section>

        <div ref="sentinel" class="sentinel"></div>
        <div v-if="loading" class="tl-loading">{{ t('timeline.loading') }}</div>
        <div v-else-if="!hasMore && buckets.length" class="tl-end">{{ t('timeline.end') }}</div>
      </div>

      <!-- Date rail (date grouping only) -->
      <div v-if="groupBy === 'date' && months.length > 1" class="rail">
        <button v-for="m in months" :key="m" class="rail-item" @click="jumpToMonth(m)">{{ m }}</button>
      </div>
    </div>

    <Reader :items="flatItems" :initial-index="readerIndex" @close="readerIndex = -1" />
  </div>
</template>

<style scoped>
.tl-head { display: flex; align-items: baseline; gap: 14px; margin-bottom: 14px; }
.tl-title { font-size: 28px; color: var(--pa-accent); }
.tl-count { color: var(--pa-muted); font-size: 14px; }
.tl-filter { margin-bottom: 18px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.tl-tags { flex: 1; min-width: 240px; max-width: 640px; }
.tl-toggle {
  background: var(--pa-panel); color: var(--pa-text); border: 1px solid var(--pa-border);
  border-radius: 8px; padding: 8px 14px; cursor: pointer; font-size: 14px;
}
.tl-toggle.active { background: var(--pa-accent); border-color: var(--pa-accent); color: #fff; }
.tl-select {
  background: var(--pa-panel); color: var(--pa-text); border: 1px solid var(--pa-border);
  border-radius: 8px; padding: 8px 10px; font-size: 14px; cursor: pointer;
}

/* Column masonry layout */
.masonry { column-count: 5; column-gap: 6px; }
@media (max-width: 1200px) { .masonry { column-count: 4; } }
@media (max-width: 900px) { .masonry { column-count: 3; } }
@media (max-width: 600px) { .masonry { column-count: 2; } }
.masonry-item { break-inside: avoid; margin-bottom: 6px; cursor: pointer; border-radius: 6px; overflow: hidden; }
.masonry-item img { display: block; width: 100%; height: auto; transition: filter 0.15s; }
.masonry-item:hover img { filter: brightness(1.08); }

.empty-state { text-align: center; padding: 60px 20px; color: var(--pa-muted); font-size: 18px; }
.empty-state .hint { font-size: 14px; color: #666; margin-top: 8px; }

.tl-body { display: flex; gap: 8px; align-items: flex-start; }
.tl-grid { flex: 1; min-width: 0; }

.bucket { margin-bottom: 20px; }
.bucket-date {
  position: sticky; top: var(--pa-sticky-top); z-index: 10;
  font-size: 15px; color: var(--pa-text); font-weight: 600;
  padding: 6px 0; margin-bottom: 6px;
  background: linear-gradient(var(--pa-bg) 70%, transparent);
}

.just-row { display: flex; gap: 4px; margin-bottom: 4px; }
.cell {
  height: 100%; border-radius: 4px; overflow: hidden; cursor: pointer;
  background: var(--pa-panel); flex-shrink: 0; transition: filter 0.15s;
}
.cell:hover { filter: brightness(1.08); }
.cell img { width: 100%; height: 100%; object-fit: cover; display: block; }

.sentinel { height: 1px; }
.tl-loading, .tl-end { text-align: center; padding: 24px; color: var(--pa-muted); font-size: 14px; }

.rail {
  position: sticky; top: var(--pa-sticky-top); flex-shrink: 0;
  display: flex; flex-direction: column; gap: 2px;
  max-height: calc(100vh - 90px); max-height: calc(100dvh - 90px);
  overflow-y: auto; padding-left: 4px;
  scrollbar-width: none;
}
.rail::-webkit-scrollbar { display: none; }
.rail-item {
  background: none; border: none; color: var(--pa-muted); cursor: pointer;
  font-size: 11px; padding: 2px 6px; border-radius: 4px; text-align: right; white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.rail-item:hover { color: var(--pa-accent); background: var(--pa-panel); }

@media (max-width: 700px) { .rail { display: none; } }
</style>
