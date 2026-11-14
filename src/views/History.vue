<script setup>
import { ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import Reader from '../components/Reader.vue'
import FavoriteButton from '../components/FavoriteButton.vue'
import { API_BASE, thumbUrl } from '../lib/api'

const { t } = useI18n()
const items = ref([])
const loading = ref(true)
const readerIndex = ref(-1)

async function load() {
  loading.value = true
  try {
    const res = await fetch(`${API_BASE}/api/history`)
    items.value = await res.json()
  } catch {
    items.value = []
  } finally {
    loading.value = false
  }
}

async function clearAll() {
  if (!confirm(t('history.clearConfirm'))) return
  // Only clear the list once the server confirms; otherwise keep it.
  let ok = false
  try {
    const res = await fetch(`${API_BASE}/api/history`, { method: 'DELETE' })
    ok = res.ok
  } catch {}
  if (ok) items.value = []
  else alert(t('settings.saveFailed'))
}

function openItem(i) { readerIndex.value = i }

onMounted(load)
</script>

<template>
  <div class="history">
    <div class="h-head">
      <h2 class="h-title">{{ t('history.title') }}</h2>
      <span class="h-count" v-if="items.length">{{ t('history.count', { count: items.length }) }}</span>
      <button v-if="items.length" class="h-clear" @click="clearAll">{{ t('history.clear') }}</button>
    </div>

    <div v-if="loading" class="empty-state">{{ t('albums.loading') }}</div>
    <div v-else-if="items.length === 0" class="empty-state">
      <p>{{ t('history.empty') }}</p>
    </div>
    <div v-else class="res-grid">
      <div
        v-for="(it, i) in items"
        :key="it.album + '/' + it.file + '/' + it.ts"
        class="res-card"
        @click="openItem(i)"
      >
        <img class="thumb" :src="thumbUrl(it.album, it.file)" :alt="it.file" loading="lazy" />
        <div class="card-fav"><FavoriteButton type="image" :album="it.album" :file="it.file" :size="16" /></div>
      </div>
    </div>

    <Reader :items="items" :initial-index="readerIndex" @close="readerIndex = -1" />
  </div>
</template>

<style scoped>
.h-head { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; flex-wrap: wrap; }
.h-title { font-size: 28px; color: var(--pa-accent); }
.h-count { color: var(--pa-muted); font-size: 14px; }
.h-clear {
  margin-left: auto; background: transparent; color: var(--pa-accent);
  border: 1px solid var(--pa-accent); border-radius: 8px; padding: 7px 14px; cursor: pointer; font-size: 13px;
}
.h-clear:hover { background: var(--pa-accent); color: #fff; }

.empty-state { text-align: center; padding: 60px 20px; color: var(--pa-muted); font-size: 18px; }

.res-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 10px; }
@media (max-width: 600px) { .res-grid { grid-template-columns: repeat(3, 1fr); gap: 6px; } }

.res-card {
  position: relative; width: 100%; padding-top: 100%;
  border-radius: 8px; overflow: hidden; cursor: pointer; background: var(--pa-panel);
  transition: transform 0.15s, box-shadow 0.15s;
}
.res-card:hover { transform: scale(1.03); box-shadow: 0 4px 16px var(--pa-shadow); }
.res-card img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
.card-fav { position: absolute; top: 6px; right: 6px; z-index: 2; opacity: 0; transition: opacity 0.15s; }
.res-card:hover .card-fav { opacity: 1; }
</style>
