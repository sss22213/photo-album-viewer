import { ref } from 'vue'

// Bumped whenever Settings changes which series exist or are shown (libraries
// added/removed, series hidden, rescans). Kept-alive views such as the Library
// page compare it on activation and refetch when it moved.
const version = ref(0)

export function useLibraryVersion() {
  return { version, bump: () => { version.value++ } }
}
