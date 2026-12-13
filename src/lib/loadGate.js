// Shared gate between foreground image loading (the open Reader) and
// background thumbnail loading (the grids / rails behind it).
//
// The photo sources live on a NAS that serves one transfer at a time: every
// extra request in flight slows the image the user is actually looking at. So
// while the Reader is open it takes a hold here, and background loaders
// (see directives/lazySrc.js) stop starting requests and abort the ones still
// in flight until the hold is released.
import { ref, computed } from 'vue'

const holds = ref(0)

// True while at least one foreground consumer wants the network to itself.
export const backgroundPaused = computed(() => holds.value > 0)

// Take a hold. Returns an idempotent release function.
export function holdBackground() {
  holds.value++
  let released = false
  return () => {
    if (released) return
    released = true
    holds.value--
  }
}
