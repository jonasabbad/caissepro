import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import '@fontsource-variable/inter';
import '@fontsource/ibm-plex-sans-arabic/400.css';
import '@fontsource/ibm-plex-sans-arabic/500.css';
import '@fontsource/ibm-plex-sans-arabic/600.css';
import '@fontsource/ibm-plex-sans-arabic/700.css';
import './styles/main.css';
import App from './App.vue';
import { router } from './router';
import { i18n, initialLocale, ltr } from './i18n';
import { queryClient } from './queryClient';
import { captureInstallPrompt } from './pwa/install';

// Keep the browser's install prompt (it can fire before any screen is shown): CaissePro, or CaissePro Scanner.
captureInstallPrompt();
// The app's service worker (public/sw.js): needed to install CaissePro as an app; it caches nothing of the app.
if ('serviceWorker' in navigator && window.isSecureContext && !location.pathname.startsWith('/scanner')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined));
}

// CaissePro Mobile's own page (scanner.html, the installed phone app) only ever shows the phone app.
if (document.documentElement.dataset.app === 'scanner' && !location.pathname.startsWith('/scanner')) history.replaceState(null, '', '/scanner');

const app = createApp(App);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient });
app.use(router);
app.use(i18n);
// Keeps signed numbers, codes and amounts in left-to-right order inside Arabic text.
app.config.globalProperties.$ltr = ltr;
// The saved language is loaded first, so the interface does not flash in French.
initialLocale()
  .catch(() => undefined)
  .finally(() => app.mount('#app'));
