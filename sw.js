// ================================================================
// SERVICE WORKER – lets the app open with no internet
//
//  - same-origin files (html/js/css): network first, cache as fallback
//    (so edits show up immediately when online, and the app still opens offline)
//  - CDN files (Font Awesome, fonts, pdf.js): cache first
//  - everything else (Google / Dropbox / Microsoft APIs, thumbnails) is never touched
// Downloaded volumes live in IndexedDB, not here.
// ================================================================

const CACHE = 'novel-reader-shell-v1';

const LOCAL = [
    './', 'index.html', 'detail.html', 'history.html', 'style.css',
    'app.js', 'reader.js', 'config.js',
    'utils/string.js', 'utils/date.js', 'utils/dom.js', 'utils/cache.js', 'utils/async.js',
    'utils/csv-reader.js', 'utils/volume-parser.js',
    'storage/storage-manager.js',
    'storage/providers/gdrive.js', 'storage/providers/dropbox.js', 'storage/providers/onedrive.js'
];

const CDN = [
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css',
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.16.105/pdf.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.16.105/pdf.worker.min.js',
    'https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400;14..32,500;14..32,600;14..32,700&display=swap'
];

const CDN_HOSTS = new Set(['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com']);

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE);
        // One missing file must not break the whole install
        await Promise.allSettled([
            ...LOCAL.map(u => cache.add(u)),
            ...CDN.map(u => cache.add(new Request(u, { mode: 'no-cors' })))
        ]);
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter(n => n.startsWith('novel-reader-') && n !== CACHE).map(n => caches.delete(n)));
        await self.clients.claim();
    })());
});

async function networkFirst(request) {
    const cache = await caches.open(CACHE);
    try {
        const response = await fetch(request);
        const url = new URL(request.url);
        // never store OAuth redirects (?code=...)
        if (response.ok && !url.searchParams.has('code')) cache.put(request, response.clone());
        return response;
    } catch (err) {
        const cached = await cache.match(request, { ignoreSearch: true });   // detail.html?id=… → detail.html
        if (cached) return cached;
        if (request.mode === 'navigate') {
            const home = await cache.match('index.html');
            if (home) return home;
        }
        throw err;
    }
}

async function cacheFirst(request) {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok || response.type === 'opaque') cache.put(request, response.clone());
    return response;
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);

    if (url.origin === self.location.origin) event.respondWith(networkFirst(request));
    else if (CDN_HOSTS.has(url.hostname)) event.respondWith(cacheFirst(request));
});
