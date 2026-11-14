<script setup>
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFavorites } from '../composables/useFavorites'

// A reusable heart toggle for either an album or a single image.
//   <FavoriteButton type="album" :album-name="a.name" />
//   <FavoriteButton type="image" :album="it.album" :file="it.file" />
const props = defineProps({
  type: { type: String, required: true }, // 'album' | 'image'
  albumName: { type: String, default: '' },
  album: { type: String, default: '' },
  file: { type: String, default: '' },
  size: { type: Number, default: 20 },
})

const { t } = useI18n()
const fav = useFavorites()

const active = computed(() =>
  props.type === 'album'
    ? fav.isAlbumFav(props.albumName)
    : fav.isImageFav(props.album, props.file)
)

function onClick(e) {
  e.stopPropagation()
  e.preventDefault()
  if (props.type === 'album') fav.toggleAlbum(props.albumName)
  else fav.toggleImage(props.album, props.file)
}
</script>

<template>
  <button
    class="fav-btn"
    :class="{ active }"
    @click="onClick"
    :title="active ? t('fav.remove') : t('fav.add')"
    :aria-pressed="active"
  >
    <svg :width="size" :height="size" viewBox="0 0 24 24"
         :fill="active ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2"
         stroke-linecap="round" stroke-linejoin="round">
      <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
    </svg>
  </button>
</template>

<style scoped>
.fav-btn {
  display: inline-flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.4); color: #fff; border: none;
  border-radius: 50%; padding: 6px; cursor: pointer;
  transition: color 0.15s, background 0.15s, transform 0.15s;
}
.fav-btn:hover { background: rgba(0, 0, 0, 0.6); transform: scale(1.1); }
.fav-btn.active { color: var(--pa-accent); }
</style>
