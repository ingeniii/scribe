// Guarda a app no telemóvel para abrir mesmo sem rede.
// Ao publicar uma versão nova, aumenta VERSION para os telemóveis atualizarem.
const VERSION = 'atas-v17';
const FILES = [
  './', 'index.html', 'apple-touch-icon.png', 'favicon.ico', 'css/app.css', 'manifest.webmanifest',
  'js/app.js', 'js/ai.js', 'js/api.js', 'js/notas.js', 'js/audio.js', 'js/db.js', 'js/i18n.js', 'js/pdf.js',
  'vendor/jspdf.umd.min.js', 'vendor/jspdf.plugin.autotable.min.js', 'vendor/pdf.min.js', 'vendor/pdf.worker.min.js', 'vendor/docx.min.js', 'js/docx.js',
  'assets/emblem_light.png', 'assets/emblem_dark.png', 'assets/logo_ata.png',
  'fonts/red-hat-display-latin-400-normal.woff2', 'fonts/red-hat-display-latin-500-normal.woff2',
  'fonts/red-hat-display-latin-600-normal.woff2', 'fonts/red-hat-display-latin-700-normal.woff2', 'assets/keepawake.mp4',
  'assets/icons/icon-192.png', 'assets/icons/icon-512.png', 'assets/icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // pedidos ao servidor INGENIII passam direto
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
