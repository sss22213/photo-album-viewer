<script setup>
import { ref, computed, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Reader from '../components/Reader.vue'
import FavoriteButton from '../components/FavoriteButton.vue'
import { API_BASE, thumbUrl } from '../lib/api'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()

const enc = encodeURIComponent
const name = computed(() => route.params.name)

const structure = ref(null)   // { type:'flat', files } | { type:'chapters', chapters }
const info = ref(null)        // album metadata aggregate (from index)
const progress = ref(null)    // saved reading progress for this album (or null)
const loading = ref(true)

// Reader state.
const readerItems = ref([])
const readerContext = ref(null)
const readerIndex = ref(-1)

const coverFile = computed(() => {
  const s = structure.value
  if (!s) return null
  if (s.type === 'flat') return s.files[0] || null
  return s.chapters && s.chapters[0] ? `${s.chapters[0].name}/${s.chapters[0].cover}` : null
})

const totalPhotos = computed(() => {
  const s = structure.value
  if (!s) return 0
  if (s.type === 'flat') return s.files.length
  return s.chapters.reduce((n, c) => n + c.count, 0)
})

const status = computed(() => {
  const p = progress.value
  if (!p || !p.total) return 'unread'
  if (p.completed) return 'read'
  return 'reading'
})
const percent = computed(() => {
  const p = progress.value
  return (p && p.total) ? Math.min(100, Math.round((p.page + 1) / p.total * 100)) : 0
})

// Only the newest progress request may update the badge (older responses can
// arrive later and carry stale progress).
let progressSeq = 0
async function fetchProgress() {
  const my = ++progressSeq
  try {
    const res = await fetch(`${API_BASE}/api/progress?album=${enc(name.value)}`)
    const p = await res.json()
    if (my !== progressSeq) return
    progress.value = (p && p.total) ? p : null
  } catch { if (my === progressSeq) progress.value = null }
}

async function load() {
  loading.value = true
  const n = name.value
  try {
    const [sRes, iRes] = await Promise.all([
      fetch(`${API_BASE}/api/albums/${enc(n)}/structure`),
      fetch(`${API_BASE}/api/albums/${enc(n)}/info`),
    ])
    structure.value = await sRes.json()
    info.value = await iRes.json()
    await fetchProgress()
  } catch {
    structure.value = { type: 'flat', files: [] }
    info.value = null
  } finally {
    loading.value = false
  }
  if (route.query.continue) resumeReading()
}

function openFlatAt(i) {
  const n = name.value
  readerItems.value = structure.value.files.map(f => ({ album: n, file: f }))
  readerContext.value = { album: n, total: structure.value.files.length }
  readerIndex.value = i
}

async function openChapter(ch, startPage = 0) {
  const n = name.value
  try {
    const res = await fetch(`${API_BASE}/api/albums/${enc(n)}/photos?chapter=${enc(ch)}`)
    const files = await res.json()
    readerItems.value = files.map(f => ({ album: n, file: f }))
    // Finishing a chapter other than the last must not mark the series read.
    const chs = structure.value && structure.value.type === 'chapters' ? structure.value.chapters : []
    const lastChapter = chs.length ? ch === chs[chs.length - 1].name : undefined
    readerContext.value = { album: n, chapter: ch, total: files.length, lastChapter }
    readerIndex.value = files.length ? Math.min(Math.max(0, startPage), files.length - 1) : -1
  } catch {}
}

function startReading() {
  if (!structure.value) return
  if (structure.value.type === 'chapters') openChapter(structure.value.chapters[0].name, 0)
  else openFlatAt(0)
}

function resumeReading() {
  const p = progress.value
  if (!p) return startReading()
  if (p.chapter) openChapter(p.chapter, p.page || 0)
  else openFlatAt(p.page || 0)
}

function onReaderClose() {
  readerIndex.value = -1
  // The badge/bar refresh happens on `progress-saved`, i.e. after the reader's
  // final progress PUT has completed (a GET here could read the old value).
}

function openTag(tag) {
  router.push({ name: 'search', query: { include: tag } })
}

function goBack() {
  const state = window.history.state
  if (state && state.back) router.back()
  else router.push('/library')
}

const isCurrentChapter = (ch) => progress.value && progress.value.chapter === ch

watch(name, load)
onMounted(load)
</script>

<template>
  <div>
    <div class="album-header-bar">
      <button class="back-btn" @click="goBack">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
          <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
        </svg>
        {{ t('photoAlbum.back') }}
      </button>
    </div>

    <div v-if="loading" class="loading">{{ t('photoAlbum.loading') }}</div>

    <template v-else>
      <!-- Work header: cover + metadata -->
      <header class="work-head">
        <div class="work-cover">
          <img v-if="coverFile" :src="thumbUrl(name, coverFile)" :alt="name" class="thumb" />
          <div v-else class="cover-ph"></div>
          <FavoriteButton type="album" :album-name="name" :size="22" class="cover-fav" />
        </div>

        <div class="work-meta">
          <h2 class="work-title">{{ name }}</h2>
          <div class="work-sub">
            <span class="badge" :class="'st-' + status">{{ t('status.' + status) }}</span>
            <span class="count">{{ t('albums.photoCount', { count: totalPhotos }) }}</span>
            <span v-if="structure && structure.type === 'chapters'" class="count">
              · {{ t('photoAlbum.chapterCount', { count: structure.chapters.length }) }}
            </span>
          </div>

          <!-- Progress -->
          <div v-if="status !== 'unread'" class="prog">
            <div class="prog-bar"><div class="prog-fill" :style="{ width: percent + '%' }"></div></div>
            <span class="prog-text">{{ percent }}%</span>
          </div>

          <div class="work-actions">
            <button class="read-btn" @click="resumeReading">
              {{ status === 'unread' ? t('photoAlbum.startReading') : t('photoAlbum.continueReading') }}
            </button>
          </div>

          <!-- Metadata from the index -->
          <div v-if="info && info.indexed" class="meta-grid">
            <div v-if="info.dateFrom" class="meta-row">
              <span class="meta-k">{{ t('photoAlbum.dateRange') }}</span>
              <span class="meta-v">{{ info.dateFrom }}<template v-if="info.dateTo && info.dateTo !== info.dateFrom"> – {{ info.dateTo }}</template></span>
            </div>
            <div v-if="info.models && info.models.length" class="meta-row">
              <span class="meta-k">{{ t('photoAlbum.models') }}</span>
              <span class="meta-v">{{ info.models.map(m => m.model).join(', ') }}</span>
            </div>
          </div>
          <div v-if="info && info.topTags && info.topTags.length" class="meta-tags">
            <button v-for="tg in info.topTags.slice(0, 24)" :key="tg.tag" class="tag-chip" @click="openTag(tg.tag)">
              {{ tg.tag }} <span class="tag-count">{{ tg.count }}</span>
            </button>
          </div>
        </div>
      </header>

      <!-- Chapters -->
      <section v-if="structure && structure.type === 'chapters'" class="chapters">
        <h3 class="section-title">{{ t('photoAlbum.chapters') }}</h3>
        <div class="chapter-grid">
          <div
            v-for="ch in structure.chapters"
            :key="ch.name"
            class="chapter-card"
            :class="{ current: isCurrentChapter(ch.name) }"
            @click="openChapter(ch.name, isCurrentChapter(ch.name) ? (progress.page || 0) : 0)"
          >
            <div class="chapter-cover">
              <img :src="thumbUrl(name, ch.name + '/' + ch.cover)" :alt="ch.name" class="thumb" loading="lazy" />
              <span v-if="isCurrentChapter(ch.name)" class="reading-dot"></span>
            </div>
            <div class="chapter-name">{{ ch.name }}</div>
            <div class="chapter-count">{{ t('albums.photoCount', { count: ch.count }) }}</div>
          </div>
        </div>
      </section>

      <!-- Flat photo grid -->
      <section v-else-if="structure">
        <div v-if="structure.files.length === 0" class="empty-state">
          <p>{{ t('photoAlbum.empty') }}</p>
        </div>
        <div v-else class="photo-grid">
          <div
            v-for="(photo, index) in structure.files"
            :key="photo"
            class="photo-card"
            @click="openFlatAt(index)"
          >
            <img class="thumb" :src="thumbUrl(name, photo)" :alt="photo" loading="lazy" />
          </div>
        </div>
      </section>
    </template>

    <Reader
      :items="readerItems"
      :initial-index="readerIndex"
      :context="readerContext"
      @close="onReaderClose"
      @progress-saved="fetchProgress"
    />
  </div>
</template>

<style scoped>
.album-header-bar { margin-bottom: 18px; }
.back-btn {
  display: inline-flex; align-items: center; gap: 6px;
  background: var(--pa-panel); color: var(--pa-accent);
  border: 1px solid var(--pa-accent); padding: 8px 16px; border-radius: 8px;
  cursor: pointer; font-size: 14px; transition: background 0.2s;
}
.back-btn:hover { background: #1a2a4e; }

.loading, .empty-state { text-align: center; padding: 60px 20px; color: var(--pa-muted); font-size: 18px; }

/* Work header */
.work-head { display: flex; gap: 24px; margin-bottom: 30px; }
.work-cover {
  position: relative; flex-shrink: 0;
  width: 220px; aspect-ratio: 3 / 4; border-radius: 12px; overflow: hidden;
  background: var(--pa-panel-2);
}
.work-cover img { width: 100%; height: 100%; object-fit: cover; }
.cover-ph { width: 100%; height: 100%; background: linear-gradient(135deg, #0f3460, #16213e); }
.cover-fav { position: absolute; top: 10px; right: 10px; }

.work-meta { flex: 1; min-width: 0; }
.work-title { font-size: 26px; color: var(--pa-accent); font-weight: 700; word-break: break-word; }
.work-sub { display: flex; align-items: center; gap: 10px; margin-top: 10px; color: var(--pa-muted); font-size: 14px; flex-wrap: wrap; }

.badge { font-size: 12px; padding: 3px 10px; border-radius: 999px; font-weight: 600; }
.st-unread { background: #2a2a45; color: #b9b9d4; }
.st-reading { background: rgba(233,69,96,0.18); color: var(--pa-accent); }
.st-read { background: rgba(46,160,87,0.2); color: #4ad07d; }

.prog { display: flex; align-items: center; gap: 10px; margin-top: 16px; max-width: 420px; }
.prog-bar { flex: 1; height: 6px; background: var(--pa-panel-2); border-radius: 3px; overflow: hidden; }
.prog-fill { height: 100%; background: var(--pa-accent); }
.prog-text { font-size: 13px; color: var(--pa-muted); font-variant-numeric: tabular-nums; }

.work-actions { margin-top: 18px; }
.read-btn {
  background: var(--pa-accent); color: #fff; border: none;
  padding: 11px 24px; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;
  transition: opacity 0.15s;
}
.read-btn:hover { opacity: 0.88; }

.meta-grid { margin-top: 22px; }
.meta-row { display: flex; gap: 12px; margin-bottom: 8px; font-size: 14px; }
.meta-k { color: var(--pa-muted); min-width: 92px; flex-shrink: 0; }
.meta-v { color: var(--pa-text); word-break: break-word; }
.meta-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 16px; }

/* Chapters */
.section-title { font-size: 18px; color: var(--pa-text); margin-bottom: 14px; }
.chapter-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 16px; padding-bottom: 60px; }
.chapter-card { cursor: pointer; background: var(--pa-panel); border-radius: 10px; overflow: hidden; transition: transform 0.15s, box-shadow 0.15s; }
.chapter-card:hover { transform: translateY(-3px); box-shadow: 0 8px 20px rgba(233,69,96,0.2); }
.chapter-card.current { outline: 2px solid var(--pa-accent); }
.chapter-cover { position: relative; width: 100%; aspect-ratio: 4 / 3; background: var(--pa-panel-2); }
.chapter-cover img { width: 100%; height: 100%; object-fit: cover; }
.reading-dot { position: absolute; top: 8px; right: 8px; width: 12px; height: 12px; border-radius: 50%; background: var(--pa-accent); box-shadow: 0 0 0 3px rgba(233,69,96,0.3); }
.chapter-name { padding: 8px 12px 2px; font-size: 14px; color: var(--pa-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.chapter-count { padding: 0 12px 12px; font-size: 12px; color: var(--pa-muted); }

/* Flat grid */
.photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; padding-bottom: 80px; }
@media (max-width: 600px) { .photo-grid { grid-template-columns: repeat(2, 1fr); gap: 8px; } .work-head { flex-direction: column; } .work-cover { width: 160px; } }
.photo-card { position: relative; width: 100%; padding-top: 100%; border-radius: 8px; overflow: hidden; cursor: pointer; background: var(--pa-panel); transition: transform 0.15s, box-shadow 0.15s; }
.photo-card:hover { transform: scale(1.03); box-shadow: 0 4px 16px rgba(233,69,96,0.3); }
.photo-card img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
