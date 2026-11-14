<script setup>
import { ref, watch, onUnmounted } from 'vue'

const props = defineProps({
  modelValue: { type: String, default: '' },
  placeholder: { type: String, default: 'Directory path' },
  apiBase: { type: String, default: '' },
})
const emit = defineEmits(['update:modelValue'])

const entries = ref([])
const showList = ref(false)
const activeIndex = ref(-1)
const wrapperEl = ref(null)
let fetchTimer = null
let abortCtrl = null

async function fetchSuggestions(value) {
  if (abortCtrl) abortCtrl.abort()
  abortCtrl = new AbortController()
  try {
    const res = await fetch(
      `${props.apiBase}/api/browse?path=${encodeURIComponent(value)}`,
      { signal: abortCtrl.signal }
    )
    if (!res.ok) {
      entries.value = []
      return
    }
    const data = await res.json()
    entries.value = Array.isArray(data.entries) ? data.entries : []
    activeIndex.value = entries.value.length > 0 ? 0 : -1
  } catch (err) {
    if (err.name !== 'AbortError') entries.value = []
  }
}

function onInput(e) {
  const v = e.target.value
  emit('update:modelValue', v)
  showList.value = true
  if (fetchTimer) clearTimeout(fetchTimer)
  fetchTimer = setTimeout(() => fetchSuggestions(v), 150)
}

function onFocus() {
  showList.value = true
  fetchSuggestions(props.modelValue)
}

// The list is laid out in-flow (it pushes the name field / submit button down
// instead of covering them). A press elsewhere, e.g. on that button, blurs the
// input; collapse the list only after the press is released so the button does
// not move out from under the pointer mid-click.
let pointerHeld = false
const onPointerDown = () => { pointerHeld = true }
const onPointerUp = () => { pointerHeld = false }
window.addEventListener('pointerdown', onPointerDown, true)
window.addEventListener('pointerup', onPointerUp, true)
window.addEventListener('pointercancel', onPointerUp, true)

function closeSoon() {
  window.removeEventListener('pointerup', closeSoon, true)
  window.removeEventListener('pointercancel', closeSoon, true)
  // Delay so a click on a suggestion can register before the list closes.
  setTimeout(() => { showList.value = false }, 150)
}

function onBlur() {
  if (pointerHeld) {
    window.addEventListener('pointerup', closeSoon, true)
    window.addEventListener('pointercancel', closeSoon, true)
  } else closeSoon()
}

function pick(entry) {
  emit('update:modelValue', entry.path)
  showList.value = false
  // Re-fetch to immediately offer the chosen dir's children.
  fetchSuggestions(entry.path + '/')
}

function onKeydown(e) {
  // Esc always closes, also while suggestions are still loading (no entries yet).
  if (e.key === 'Escape') { showList.value = false; return }
  if (!showList.value || entries.value.length === 0) return
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % entries.value.length
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    activeIndex.value = activeIndex.value <= 0
      ? entries.value.length - 1
      : activeIndex.value - 1
  } else if (e.key === 'Enter' && activeIndex.value >= 0) {
    e.preventDefault()
    pick(entries.value[activeIndex.value])
  }
}

watch(() => props.modelValue, (v) => {
  if (showList.value) {
    if (fetchTimer) clearTimeout(fetchTimer)
    fetchTimer = setTimeout(() => fetchSuggestions(v), 150)
  }
})

onUnmounted(() => {
  if (fetchTimer) clearTimeout(fetchTimer)
  if (abortCtrl) abortCtrl.abort()
  window.removeEventListener('pointerdown', onPointerDown, true)
  window.removeEventListener('pointerup', onPointerUp, true)
  window.removeEventListener('pointercancel', onPointerUp, true)
  window.removeEventListener('pointerup', closeSoon, true)
  window.removeEventListener('pointercancel', closeSoon, true)
})
</script>

<template>
  <div class="path-autocomplete" ref="wrapperEl">
    <input
      :value="modelValue"
      :placeholder="placeholder"
      class="form-input"
      autocomplete="off"
      spellcheck="false"
      @input="onInput"
      @focus="onFocus"
      @blur="onBlur"
      @keydown="onKeydown"
    />
    <ul v-if="showList && entries.length > 0" class="suggestion-list">
      <li
        v-for="(entry, idx) in entries"
        :key="entry.path"
        class="suggestion-item"
        :class="{ active: idx === activeIndex }"
        @mousedown.prevent="pick(entry)"
        @mouseenter="activeIndex = idx"
      >
        <svg class="folder-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
        </svg>
        <span class="suggestion-name">{{ entry.name }}</span>
        <span class="suggestion-path">{{ entry.path }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.path-autocomplete {
  position: relative;
  flex: 1;
  min-width: 150px;
}

.form-input {
  width: 100%;
  padding: 10px 14px;
  border: 1px solid var(--pa-border);
  border-radius: 8px;
  background: var(--pa-panel-2);
  color: var(--pa-text);
  font-size: 15px;
  box-sizing: border-box;
}

.form-input:focus {
  outline: none;
  border-color: var(--pa-accent);
}

/* In-flow (not absolute) so the open list never covers the fields/buttons
   below it, which a click could otherwise hit as a folder pick. */
.suggestion-list {
  position: relative;
  list-style: none;
  margin: 4px 0 0;
  padding: 4px;
  background: var(--pa-panel-2);
  border: 1px solid var(--pa-border);
  border-radius: 8px;
  max-height: 240px;
  overflow-y: auto;
  z-index: 50;
  box-shadow: 0 4px 16px rgba(0,0,0,0.4);
}

.suggestion-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  cursor: pointer;
  color: var(--pa-text);
  font-size: 14px;
}

.suggestion-item.active,
.suggestion-item:hover {
  background: var(--pa-panel-2);
}

.folder-icon {
  flex-shrink: 0;
  color: var(--pa-accent);
}

.suggestion-name {
  font-weight: 500;
  white-space: nowrap;
}

.suggestion-path {
  flex: 1;
  font-size: 12px;
  color: var(--pa-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: right;
}
</style>
