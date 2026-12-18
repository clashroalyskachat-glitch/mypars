
const VERSION = '__VERSION__';
const CACHE = `${VERSION}-shell`;
const DATA_CACHE = `${VERSION}-data`;
const IMMUTABLE = /\.[0-9a-f]{8}\.(?:js|css)$/;

const PRECACHE = __PRECACHE__;

// Пути оболочки для быстрого поиска. Подприложения сюда не входят.
const PRECACHE_PATHS = new Set(
    PRECACHE.map((p) => new URL(p, self.location).pathname)
);

const DATA_ASSETS = ['schedule.json'];

// No third-party origins left: fonts are self-hosted, so nothing external must
// be warmed up on install.
const VENDOR_ASSETS = [];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches
            .open(CACHE)
            // Каждый файл отдельно: один 404 не должен отменять весь precache.
            .then((cache) =>
                Promise.all(PRECACHE.map((path) => cache.add(path).catch(() => {})))
            )
            .then(() =>
                caches.open(CACHE).then((cache) =>
                    Promise.all(VENDOR_ASSETS.map((u) => cache.add(u).catch(() => {})))
                )
            )
            .then(() =>
                caches.open(DATA_CACHE).then((cache) =>
                    Promise.all(DATA_ASSETS.map((u) => cache.add(u).catch(() => {})))
                )
            )
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches
            .keys()
            // отвечали тем же — кэши двух приложений уничтожали друг друга.
            .then((keys) =>
                Promise.all(
                    keys
                        .filter((k) => k.startsWith('nkse-') && !k.startsWith(VERSION))
                        .map((k) => caches.delete(k))
                )
            )
            .then(() => self.clients.claim())
    );
});

async function networkFirst(event, req, cacheName, fallbackUrl) {
    try {
        const res = await fetch(req);
        if (res && (res.ok || res.type === 'opaque')) {
            const copy = res.clone();
            event.waitUntil(caches.open(cacheName).then((cache) => cache.put(req, copy)));
        }
        return res;
    } catch (err) {
        const cache = await caches.open(cacheName);
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        if (fallbackUrl) {
            const shell = await caches.open(CACHE);
            const page = await shell.match(fallbackUrl);
            if (page) return page;
        }
        return Response.error();
    }
}

async function cacheFirst(event, req, cacheName, revalidate) {
    const cache = await caches.open(cacheName);
    const hit = await cache.match(req);
    if (hit) {
        // У файлов с контент-хешем в имени payload уже гарантированно тот же,
        // повторный фетч был лишним запросом на каждый визит.
        if (revalidate) {
            event.waitUntil(
                fetch(req)
                    .then((res) => res && res.ok && cache.put(req, res.clone()))
                    .catch(() => {})
            );
        }
        return hit;
    }
    const res = await fetch(req);
    if (res && res.ok) event.waitUntil(cache.put(req, res.clone()));
    return res;
}

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);

    if (url.origin === self.location.origin && url.pathname.endsWith('schedule.json')) {
        event.respondWith(
            fetch(req)
                .then((res) => {
                    if (res && res.ok) {
                        const copy = res.clone();
                        event.waitUntil(caches.open(DATA_CACHE).then((c) => c.put(req, copy)));
                    }
                    return res;
                })
                .catch(() =>
                    caches.match(req, { ignoreSearch: true }).then((hit) => {
                        if (!hit) return hit;
                        // Заголовки ответа из CacheStorage immutable: set() на них
                        // бросает TypeError и ломал офлайн-фолбэк. Отдаём копию.
                        const headers = new Headers(hit.headers);
                        headers.set('X-NKSE-Cache', 'offline');
                        return new Response(hit.body, {
                            status: hit.status,
                            statusText: hit.statusText,
                            headers,
                        });
                    })
                )
        );
        return;
    }

    if (url.origin === self.location.origin && url.pathname.includes('/messenger/')) {
        event.respondWith(networkFirst(event, req, CACHE));
        return;
    }

    if (req.mode === 'navigate') {
        event.respondWith(networkFirst(event, req, CACHE, 'index.html'));
        return;
    }

    if (url.origin === self.location.origin && IMMUTABLE.test(url.pathname)) {
        event.respondWith(cacheFirst(event, req, CACHE, false));
        return;
    }

    // и старые API-адреса, пока service worker не обновится.
    const isShell =
        url.origin === self.location.origin &&
        PRECACHE_PATHS.has(url.pathname);

    if (!isShell) return;
    event.respondWith(cacheFirst(event, req, CACHE, true));
});

self.addEventListener('message', (event) => {
    if (event.data === 'SKIP_WAITING') self.skipWaiting();
    if (event.data === 'CLEAR_CACHES') {
        event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))));
    }
});
