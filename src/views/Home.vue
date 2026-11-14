<script setup>
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Reader from '../components/Reader.vue'
import FavoriteButton from '../components/FavoriteButton.vue'
import { API_BASE, thumbUrl } from '../lib/api'

const router = useRouter()
const { t } = useI18n()

const data = ref(null)
const loading = ref(true)

// Generic reader overlay: any image row (recent / favorites) opens into it.
const readerItems = ref([])
const readerIndex = ref(-1)
function openReader(list, i) {
  readerItems.value = list
  readerIndex.value = i
}

async function load() {
  try {
    const res = await fetch(`${API_BASE}/api/home`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    data.value = await res.json()
  } catch {
    data.value = null
  } finally {
    loading.value = false
  }
}

function openSeries(name) {
  router.push({ name: 'album', params: { name } })
}
// Continue reading: open the work page, asking it to resume at the saved page.
function continueSeries(name) {
  router.push({ name: 'album', params: { name }, query: { continue: '1' } })
}
function openTag(tag) {
  router.push({ name: 'search', query: { include: tag } })
}

// ---- Random picks ------------------------------------------------------------
// The day's set comes from its own endpoint and is fetched only when the rail
// (last section of the page) scrolls near the viewport, so a plain Home visit
// requests no random thumbnails. Shuffle asks the server for a new set.
const RANDOM_MAX = 18
const randomEl = ref(null)
const random = reactive({ items: [], loaded: false, busy: false, error: false })
const brokenThumbs = reactive(new Set()) // `album||file` whose thumbnail failed
let randomIo = null

const showRandom = computed(() => {
  const d = data.value
  if (!d || !d.indexed || !d.totals || !(d.totals.images > 0)) return false
  return !(random.loaded && random.items.length === 0) // empty set: drop the section
})
// Placeholders match the expected card count so the row keeps its height.
const skeletonCount = computed(() => Math.min(RANDOM_MAX, (data.value && data.value.totals && data.value.totals.images) || RANDOM_MAX))

async function fetchRandom(shuffle) {
  random.busy = true
  random.error = false
  try {
    const res = await fetch(`${API_BASE}/api/home/random${shuffle ? '/shuffle' : ''}`, { method: shuffle ? 'POST' : 'GET' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const set = await res.json()
    random.items = Array.isArray(set && set.items) ? set.items : []
    random.loaded = true
    brokenThumbs.clear()
  } catch {
    random.error = true // GET: message + retry; shuffle: old set stays
  } finally {
    random.busy = false
  }
}
const loadRandom = () => fetchRandom(false)
const shuffleRandom = () => { if (!random.busy) fetchRandom(true) }
const thumbKey = (img) => `${img.album}||${img.file}`

function stopRandomObserver() {
  if (randomIo) { randomIo.disconnect(); randomIo = null }
}
// The section exists only once /api/home reports images; start observing then.
watch(randomEl, (el) => {
  stopRandomObserver()
  if (!el || random.loaded || random.busy) return
  randomIo = new IntersectionObserver((entries) => {
    if (!entries.some(e => e.isIntersecting)) return
    stopRandomObserver()
    loadRandom()
  }, { rootMargin: '0px 0px 300px 0px', threshold: 0 })
  randomIo.observe(el)
}, { flush: 'post' })

onMounted(load)
onBeforeUnmount(() => {
  stopRandomObserver()
  // Leaving Home: drop random thumbnails still downloading (HR-23).
  if (randomEl.value) for (const img of randomEl.value.querySelectorAll('img')) img.removeAttribute('src')
})
</script>

<template>
  <div class="home">
    <div v-if="loading" class="loading">{{ t('albums.loading') }}</div>

    <template v-else-if="data">
      <!-- Header / stats -->
      <header class="home-head">
        <h2 class="home-title">{{ t('home.title') }}</h2>
        <div class="stats" v-if="data.indexed">
          {{ t('home.stats', { images: data.totals.images, tags: data.totals.tags }) }}
        </div>
      </header>

      <!-- Not-indexed banner -->
      <div v-if="!data.indexed" class="banner">
        <div>
          <div class="banner-title">{{ t('home.notIndexed') }}</div>
          <div class="banner-hint">{{ t('home.notIndexedHint') }}</div>
        </div>
        <router-link to="/settings" class="banner-btn">{{ t('home.goToSettings') }}</router-link>
      </div>

      <!-- Empty -->
      <div v-if="data.totals.albums === 0" class="empty-state">
        <p>{{ t('home.empty') }}</p>
        <p class="hint">{{ t('home.emptyHint') }}</p>
      </div>

      <!-- Continue reading -->
      <section v-if="data.continueReading && data.continueReading.length" class="section">
        <div class="section-head"><h3>{{ t('home.continueReading') }}</h3></div>
        <div class="row">
          <div
            v-for="w in data.continueReading"
            :key="w.name"
            class="series-card"
            @click="continueSeries(w.name)"
          >
            <div class="series-cover">
              <img v-if="w.coverFile" class="thumb" :src="thumbUrl(w.name, w.coverFile)" :alt="w.name" loading="lazy" />
              <div v-else class="cover-ph"></div>
              <div class="progress-strip"><div class="progress-strip-fill" :style="{ width: w.percent + '%' }"></div></div>
            </div>
            <div class="series-name">{{ w.name }}</div>
            <div class="series-count">{{ t('home.pageOf', { current: w.page + 1, total: w.total }) }}</div>
          </div>
        </div>
      </section>

      <!-- My favorites: images -->
      <section v-if="data.favorites && data.favorites.images && data.favorites.images.length" class="section">
        <div class="section-head"><h3>{{ t('home.favoriteImages') }}</h3></div>
        <div class="row">
          <div
            v-for="(img, i) in data.favorites.images"
            :key="img.album + '/' + img.file"
            class="img-card"
            @click="openReader(data.favorites.images, i)"
          >
            <img class="thumb" :src="thumbUrl(img.album, img.file)" :alt="img.file" loading="lazy" />
            <div class="card-fav shown"><FavoriteButton type="image" :album="img.album" :file="img.file" :size="16" /></div>
          </div>
        </div>
      </section>

      <!-- My favorites: albums -->
      <section v-if="data.favorites && data.favorites.albums && data.favorites.albums.length" class="section">
        <div class="section-head"><h3>{{ t('home.favoriteAlbums') }}</h3></div>
        <div class="row">
          <div v-for="s in data.favorites.albums" :key="s.name" class="series-card" @click="openSeries(s.name)">
            <div class="series-cover">
              <img v-if="s.coverFile" class="thumb" :src="thumbUrl(s.name, s.coverFile)" :alt="s.name" loading="lazy" />
              <div v-else class="cover-ph"></div>
              <div class="card-fav shown"><FavoriteButton type="album" :album-name="s.name" :size="16" /></div>
            </div>
            <div class="series-name">{{ s.name }}</div>
            <div class="series-count">{{ t('albums.photoCount', { count: s.photoCount }) }}</div>
          </div>
        </div>
      </section>

      <!-- Recently added images -->
      <section v-if="data.recentlyAddedImages && data.recentlyAddedImages.length" class="section">
        <div class="section-head"><h3>{{ t('home.recentImages') }}</h3></div>
        <div class="row">
          <div
            v-for="(img, i) in data.recentlyAddedImages"
            :key="img.album + '/' + img.file"
            class="img-card"
            @click="openReader(data.recentlyAddedImages, i)"
          >
            <img class="thumb" :src="thumbUrl(img.album, img.file)" :alt="img.file" loading="lazy" />
            <div class="card-fav"><FavoriteButton type="image" :album="img.album" :file="img.file" :size="16" /></div>
          </div>
        </div>
      </section>

      <!-- Top tags -->
      <section v-if="data.topTags && data.topTags.length" class="section">
        <div class="section-head"><h3>{{ t('home.topTags') }}</h3></div>
        <div class="tag-row">
          <button v-for="tg in data.topTags" :key="tg.tag" class="tag-chip" @click="openTag(tg.tag)">
            {{ tg.tag }} <span class="tag-count">{{ tg.count }}</span>
          </button>
        </div>
      </section>

      <!-- Recently added series -->
      <section v-if="data.recentlyAddedAlbums && data.recentlyAddedAlbums.length" class="section">
        <div class="section-head">
          <h3>{{ t('home.recentSeries') }}</h3>
          <router-link to="/library" class="see-all">{{ t('home.seeAll') }}</router-link>
        </div>
        <div class="row">
          <div
            v-for="s in data.recentlyAddedAlbums"
            :key="s.name"
            class="series-card"
            @click="openSeries(s.name)"
          >
            <div class="series-cover">
              <img v-if="s.coverFile" class="thumb" :src="thumbUrl(s.name, s.coverFile)" :alt="s.name" loading="lazy" />
              <div v-else class="cover-ph"></div>
              <div class="card-fav"><FavoriteButton type="album" :album-name="s.name" :size="16" /></div>
            </div>
            <div class="series-name">{{ s.name }}</div>
            <div class="series-count">{{ t('albums.photoCount', { count: s.photoCount }) }}</div>
          </div>
        </div>
      </section>

      <!-- Libraries -->
      <section v-for="lib in data.libraries" :key="lib.source" class="section">
        <div class="section-head">
          <h3>{{ lib.source }} <span class="lib-count">{{ lib.count }} {{ t('home.series') }}</span></h3>
          <router-link to="/library" class="see-all">{{ t('home.seeAll') }}</router-link>
        </div>
        <div class="row">
          <div v-for="s in lib.series" :key="s.name" class="series-card" @click="openSeries(s.name)">
            <div class="series-cover">
              <img v-if="s.coverFile" class="thumb" :src="thumbUrl(s.name, s.coverFile)" :alt="s.name" loading="lazy" />
              <div v-else class="cover-ph"></div>
              <div class="card-fav"><FavoriteButton type="album" :album-name="s.name" :size="16" /></div>
            </div>
            <div class="series-name">{{ s.name }}</div>
            <div class="series-count">{{ t('albums.photoCount', { count: s.photoCount }) }}</div>
          </div>
        </div>
      </section>

      <!-- Random picks: always the last section; fetched when scrolled near -->
      <section v-if="showRandom" ref="randomEl" class="section random-section">
        <div class="section-head">
          <h3>{{ t('home.random') }}</h3>
          <button
            class="see-all reload-btn"
            :disabled="!random.loaded || random.busy"
            :aria-busy="random.busy ? 'true' : null"
            @click="shuffleRandom"
          >{{ t('home.shuffle') }}</button>
        </div>
        <div v-if="random.loaded" class="row" :class="{ busy: random.busy }">
          <div
            v-for="(img, i) in random.items"
            :key="img.album + '/' + img.file"
            class="img-card"
            @click="openReader(random.items, i)"
          >
            <div v-if="brokenThumbs.has(thumbKey(img))" class="cover-ph"></div>
            <img v-else class="thumb" :src="thumbUrl(img.album, img.file)" :alt="img.file" loading="lazy" @error="brokenThumbs.add(thumbKey(img))" />
            <div class="card-fav"><FavoriteButton type="image" :album="img.album" :file="img.file" :size="16" /></div>
          </div>
        </div>
        <div v-else-if="random.error" class="random-error">
          <span>{{ t('home.randomFailed') }}</span>
          <button class="retry-btn" @click="loadRandom">{{ t('home.retry') }}</button>
        </div>
        <!-- No <img> before the set arrives: no random thumbnail requests yet -->
        <div v-else class="row" aria-hidden="true">
          <div v-for="n in skeletonCount" :key="n" class="img-card skeleton"></div>
        </div>
        <p v-if="random.loaded && random.error" class="random-error" role="alert">{{ t('home.randomFailed') }}</p>
      </section>

      <Reader
        :items="readerItems"
        :initial-index="readerIndex"
        @close="readerIndex = -1"
      />
    </template>

    <!-- /api/home failed (or returned non-JSON): say so instead of a blank page -->
    <div v-else class="empty-state">
      <p>{{ t('home.loadFailed') }}</p>
    </div>
  </div>
</template>

<style scoped>
.loading, .empty-state { text-align: center; padding: 60px 20px; color: var(--pa-muted); font-size: 18px; }
.empty-state .hint { font-size: 14px; color: #666; margin-top: 8px; }

.home-head { display: flex; align-items: baseline; gap: 16px; margin-bottom: 8px; }
.home-title { font-size: 28px; color: var(--pa-accent); }
.stats { color: var(--pa-muted); font-size: 14px; }

.banner {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  background: var(--pa-panel); border: 1px solid var(--pa-border);
  border-left: 3px solid var(--pa-accent); border-radius: 12px;
  padding: 16px 20px; margin: 16px 0 24px;
}
.banner-title { font-weight: 600; color: var(--pa-text); margin-bottom: 4px; }
.banner-hint { color: var(--pa-muted); font-size: 14px; }
.banner-btn {
  flex-shrink: 0; background: var(--pa-accent); color: #fff; text-decoration: none;
  padding: 9px 16px; border-radius: 8px; font-size: 14px; font-weight: 500;
}

.section { margin: 26px 0; }
.section-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.section-head h3 { font-size: 18px; color: var(--pa-text); font-weight: 600; }
.lib-count { color: var(--pa-muted); font-size: 13px; font-weight: 400; }
.see-all { color: var(--pa-accent); text-decoration: none; font-size: 14px; }
.see-all:hover { text-decoration: underline; }
.reload-btn { background: none; border: none; cursor: pointer; padding: 0; }

.row {
  display: flex; gap: 14px; overflow-x: auto; padding-bottom: 8px;
  scrollbar-width: thin;
}
.row::-webkit-scrollbar { height: 8px; }
.row::-webkit-scrollbar-thumb { background: var(--pa-border); border-radius: 4px; }

.tag-row { display: flex; flex-wrap: wrap; gap: 8px; }

.img-card {
  position: relative;
  flex-shrink: 0; width: 150px; height: 150px; border-radius: 10px; overflow: hidden;
  cursor: pointer; background: var(--pa-panel); transition: transform 0.15s, box-shadow 0.15s;
}
.img-card:hover { transform: translateY(-3px); box-shadow: 0 8px 20px rgba(233,69,96,0.25); }
.img-card img { width: 100%; height: 100%; object-fit: cover; display: block; }

/* Random picks: skeleton cards (same size as .img-card), dimmed while shuffling. */
.img-card.skeleton { cursor: default; background: var(--pa-panel-2); }
.img-card.skeleton:hover { transform: none; box-shadow: none; }
.row.busy { opacity: 0.5; transition: opacity 0.15s; }
.reload-btn:disabled { color: var(--pa-muted); cursor: default; text-decoration: none; }
.random-error { display: flex; align-items: center; gap: 12px; color: var(--pa-muted); font-size: 14px; margin-top: 8px; }
.retry-btn {
  background: none; color: var(--pa-accent); border: 1px solid var(--pa-accent);
  border-radius: 8px; padding: 5px 12px; cursor: pointer; font-size: 13px;
}
.retry-btn:hover { background: var(--pa-accent); color: #fff; }

.series-card {
  flex-shrink: 0; width: 180px; cursor: pointer;
  background: var(--pa-panel); border-radius: 12px; overflow: hidden;
  transition: transform 0.15s, box-shadow 0.15s;
}
.series-card:hover { transform: translateY(-4px); box-shadow: 0 8px 24px rgba(233,69,96,0.2); }
.series-cover { position: relative; width: 100%; aspect-ratio: 4 / 3; background: var(--pa-panel-2); }
.series-cover img { width: 100%; height: 100%; object-fit: cover; }
.cover-ph { width: 100%; height: 100%; background: linear-gradient(135deg, #0f3460, #16213e); }
.series-name {
  padding: 10px 12px 2px; font-size: 14px; color: var(--pa-text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.series-count { padding: 0 12px 12px; font-size: 12px; color: var(--pa-muted); }

/* Favorite heart overlay (shown on hover, or always when favorited). */
.card-fav { position: absolute; top: 6px; right: 6px; z-index: 2; opacity: 0; transition: opacity 0.15s; }
.img-card:hover .card-fav, .series-card:hover .card-fav, .card-fav.shown { opacity: 1; }

/* Progress strip on continue-reading covers. */
.progress-strip { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(0,0,0,0.5); }
.progress-strip-fill { height: 100%; background: var(--pa-accent); }
</style>
