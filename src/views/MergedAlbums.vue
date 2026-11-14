<script setup>
import { ref, computed, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Reader from '../components/Reader.vue'
import { API_BASE, thumbUrl } from '../lib/api'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const items = ref([])
const loading = ref(true)
const selectedIndex = ref(-1)

// Names are joined with ',' after encodeURIComponent each (see AlbumList), so a
// comma inside a name is kept. Old links with raw names still decode as-is.
const albumNamesParam = computed(() => {
  const raw = route.name === 'merged' && typeof route.params.names === 'string' ? route.params.names : ''
  return raw ? raw.split(',').map(s => { try { return decodeURIComponent(s) } catch { return s } }) : []
})

async function loadAlbum(name) {
  try {
    const res = await fetch(`${API_BASE}/api/albums/${encodeURIComponent(name)}/photos`)
    const list = await res.json()
    return list.map(photo => ({ album: name, file: photo }))
  } catch {
    return []
  }
}

async function loadPhotos() {
  const names = albumNamesParam.value
  if (names.length === 0) { items.value = []; loading.value = false; return }
  const results = await Promise.all(names.map(loadAlbum))
  if (names !== albumNamesParam.value) return // route changed meanwhile
  items.value = results.flat().sort((a, b) => {
    if (a.album < b.album) return -1
    if (a.album > b.album) return 1
    return a.file.localeCompare(b.file, undefined, { numeric: true })
  })
  loading.value = false
}

function back() {
  const state = window.history.state
  if (state && state.back) router.back()
  else router.push('/library')
}

onMounted(loadPhotos)
watch(() => route.params.names, (v) => { if (route.name === 'merged' && v) { loading.value = true; loadPhotos() } })
</script>

<template>
  <div>
    <div class="album-header">
      <button class="back-btn" @click="back">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
          <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
        </svg>
        {{ t('merged.back') }}
      </button>
      <h2 class="album-title">{{ t('merged.title', { count: albumNamesParam.length }) }}</h2>
    </div>

    <div v-if="loading" class="loading">{{ t('merged.loading') }}</div>
    <div v-else-if="items.length === 0" class="empty-state">
      <p>{{ t('merged.empty') }}</p>
    </div>
    <div v-else class="photo-grid">
      <div
        v-for="(item, index) in items"
        :key="item.album + '/' + item.file"
        class="photo-card"
        @click="selectedIndex = index"
      >
        <img class="thumb" :src="thumbUrl(item.album, item.file)" :alt="item.file" loading="lazy" />
        <div class="album-label">{{ item.album }}</div>
      </div>
    </div>

    <Reader :items="items" :initial-index="selectedIndex" @close="selectedIndex = -1" />
  </div>
</template>

<style scoped>
.album-header { display: flex; align-items: center; gap: 16px; margin-bottom: 24px; }

.back-btn {
  display: flex; align-items: center; gap: 6px;
  background: var(--pa-panel); color: var(--pa-accent);
  border: 1px solid var(--pa-accent); padding: 8px 16px;
  border-radius: 8px; cursor: pointer; font-size: 14px; transition: background 0.2s;
}
.back-btn:hover { background: var(--pa-panel-2); }

.album-title { font-size: 26px; color: var(--pa-accent); font-weight: 700; }

.loading, .empty-state { text-align: center; padding: 60px 20px; color: var(--pa-muted); font-size: 18px; }

.photo-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 12px;
  padding-bottom: 80px;
}
@media (max-width: 600px) { .photo-grid { grid-template-columns: repeat(2, 1fr); gap: 8px; } }

.photo-card {
  position: relative; width: 100%; padding-top: 100%;
  border-radius: 8px; overflow: hidden; cursor: pointer;
  background: var(--pa-panel); transition: transform 0.15s, box-shadow 0.15s;
}
.photo-card:hover { transform: scale(1.03); box-shadow: 0 4px 16px rgba(233,69,96,0.3); }
.photo-card img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }

.album-label {
  position: absolute; bottom: 0; left: 0; right: 0;
  padding: 4px 8px; background: linear-gradient(transparent, rgba(0,0,0,0.7));
  color: #fff; font-size: 12px; font-weight: 500;
}
</style>
