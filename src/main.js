import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import i18n from './i18n'
import lazySrc from './directives/lazySrc'

const app = createApp(App)
app.use(router)
app.use(i18n)
// v-lazy-src: viewport-aware, cancellable thumbnail loading that yields to the
// open Reader (see directives/lazySrc.js).
app.directive('lazy-src', lazySrc)
app.mount('#app')
