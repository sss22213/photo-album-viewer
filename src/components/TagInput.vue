<script setup>
import { ref, onUnmounted } from 'vue'
import { API_BASE } from '../lib/api'

// Autocomplete chip input bound to a tag array (v-model). Suggestions come from
// /api/tags with counts (Danbooru style).
const props = defineProps({
  modelValue: { type: Array, default: () => [] },
  placeholder: { type: String, default: '' },
  variant: { type: String, default: 'include' }, // 'include' | 'exclude'
})
const emit = defineEmits(['update:modelValue', 'commit'])

const text = ref('')
const suggestions = ref([])
const showList = ref(false)
const activeIndex = ref(-1)
let timer = null
let abortCtrl = null

async function fetchSuggestions(q) {
  if (abortCtrl) abortCtrl.abort()
  abortCtrl = new AbortController()
  try {
    const res = await fetch(`${API_BASE}/api/tags?q=${encodeURIComponent(q)}&limit=12`, { signal: abortCtrl.signal })
    if (!res.ok) { suggestions.value = []; return }
    const data = await res.json()
    suggestions.value = (Array.isArray(data) ? data : []).filter(s => !props.modelValue.includes(s.tag))
    activeIndex.value = suggestions.value.length ? 0 : -1
  } catch (e) {
    if (e.name !== 'AbortError') suggestions.value = []
  }
}

function onInput(e) {
  text.value = e.target.value
  showList.value = true
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => fetchSuggestions(text.value), 130)
}

function addTag(tag) {
  const t = (tag || '').trim().toLowerCase()
  if (!t) return
  if (!props.modelValue.includes(t)) {
    emit('update:modelValue', [...props.modelValue, t])
    emit('commit')
  }
  text.value = ''
  suggestions.value = []
  showList.value = false
}

function removeTag(tag) {
  emit('update:modelValue', props.modelValue.filter(x => x !== tag))
  emit('commit')
}

function onKeydown(e) {
  if (e.key === 'ArrowDown' && suggestions.value.length) {
    e.preventDefault(); activeIndex.value = (activeIndex.value + 1) % suggestions.value.length
  } else if (e.key === 'ArrowUp' && suggestions.value.length) {
    e.preventDefault(); activeIndex.value = activeIndex.value <= 0 ? suggestions.value.length - 1 : activeIndex.value - 1
  } else if (e.key === 'Enter') {
    e.preventDefault()
    if (activeIndex.value >= 0 && suggestions.value[activeIndex.value]) addTag(suggestions.value[activeIndex.value].tag)
    else if (text.value.trim()) addTag(text.value)
  } else if (e.key === 'Backspace' && !text.value && props.modelValue.length) {
    removeTag(props.modelValue[props.modelValue.length - 1])
  } else if (e.key === 'Escape') {
    showList.value = false
  }
}

function onBlur() { setTimeout(() => { showList.value = false }, 150) }
function onFocus() { if (text.value) { showList.value = true; fetchSuggestions(text.value) } }

onUnmounted(() => { if (timer) clearTimeout(timer); if (abortCtrl) abortCtrl.abort() })
</script>

<template>
  <div class="tag-input" :class="variant">
    <div class="chips">
      <span v-for="tag in modelValue" :key="tag" class="chip" :class="variant">
        {{ tag }}
        <button class="chip-x" @click="removeTag(tag)" aria-label="remove">×</button>
      </span>
      <input
        class="field"
        :value="text"
        :placeholder="placeholder"
        autocomplete="off"
        spellcheck="false"
        @input="onInput"
        @keydown="onKeydown"
        @focus="onFocus"
        @blur="onBlur"
      />
    </div>
    <ul v-if="showList && suggestions.length" class="suggest">
      <li
        v-for="(s, idx) in suggestions"
        :key="s.tag"
        class="suggest-item"
        :class="{ active: idx === activeIndex }"
        @mousedown.prevent="addTag(s.tag)"
        @mouseenter="activeIndex = idx"
      >
        <span class="s-tag">{{ s.tag }}</span>
        <span class="s-count">{{ s.count }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.tag-input { position: relative; }
.chips {
  display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
  background: var(--pa-panel-2); border: 1px solid var(--pa-border);
  border-radius: 10px; padding: 8px 10px; min-height: 44px;
}
.tag-input.include .chips:focus-within { border-color: var(--pa-accent); }
.tag-input.exclude .chips:focus-within { border-color: #e0894b; }

.chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 3px 8px; border-radius: 999px; font-size: 13px;
  background: #143a6b; color: #fff; border: 1px solid transparent;
}
.chip.exclude { background: #5a3417; }
.chip-x {
  background: none; border: none; color: #fff; cursor: pointer;
  font-size: 15px; line-height: 1; opacity: 0.7; padding: 0;
}
.chip-x:hover { opacity: 1; }

.field {
  flex: 1; min-width: 120px; background: transparent; border: none;
  color: var(--pa-text); font-size: 14px; outline: none; padding: 4px;
}

.suggest {
  position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 60;
  list-style: none; margin: 0; padding: 4px;
  background: var(--pa-panel-2); border: 1px solid var(--pa-border); border-radius: 10px;
  max-height: 280px; overflow-y: auto; box-shadow: 0 8px 24px rgba(0,0,0,0.5);
}
.suggest-item {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 10px; border-radius: 6px; cursor: pointer; font-size: 14px; color: var(--pa-text);
}
.suggest-item.active, .suggest-item:hover { background: var(--pa-panel-2); }
.s-count { color: var(--pa-muted); font-size: 12px; }
</style>
