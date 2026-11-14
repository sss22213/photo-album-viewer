import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'url'

// Resolve the esm-bundler build of vue-i18n to an ABSOLUTE path so runtime
// message compilation (e.g. "{count}" interpolation) works in production
// builds. Vite 8 / rolldown requires alias targets to be absolute paths.
const vueI18nEsmBundler = fileURLToPath(
  new URL('./node_modules/vue-i18n/dist/vue-i18n.esm-bundler.js', import.meta.url)
)

// https://vite.dev/config/
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      'vue-i18n': vueI18nEsmBundler,
    },
  },
})
