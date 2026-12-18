/*
 * Service worker: офлайн-оболочка библиотеки.
 *
 * Книги лежат в Google Drive, страницы книг - на статических зеркалах;
 * их кэшируем отдельно и надолго (books-pages-v2), это не оболочка сайта
 * и её не надо сносить при обновлении.
 *
 * Стратегии:
 *   - навигация - network-first, офлайн index.html;
 *   - оболочка с ?v= в URL и /vendor/ - cache-first: версия в ссылке
 *     меняется при деплое, ревалидация на каждом визите только тормозит;
 *   - остальные свои GET (books.json, иконки, расписание) - network-first
 *     с кэшем как запасным путём офлайн;
 *   - картинки страниц книг - cache-first, index.json - network-first.
 */

var VERSION = 'library-v24';

/* Имя НЕ начинается с 'library-': activate удаляет только старые оболочки. */
var BOOKS_CACHE = 'books-pages-v2';

/* Версии ?v= должны совпадать с index.html и import в app.js. */
var SHELL = [
    './',
    './index.html',
    './styles.css?v=15',
    './app.js?v=15',
    './reader.js?v=14',
    './books.js?v=15',
    './vendor/altcha/altcha.js',
    './vendor/altcha/ru.js',
    './icon.svg',
    './icon-180.png',
    './icon-192.png',
    './icon-512.png',
    './icon-maskable-512.png',
    './manifest.webmanifest'
];

self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(VERSION)
            .then(function (cache) {
                /* каждый файл отдельно: один 404 не должен отменять весь precache */
                return Promise.all(SHELL.map(function (path) {
                    return cache.add(path).catch(function () {});
                }));
            })
            .then(function () { return self.skipWaiting(); })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys()
            .then(function (keys) {
                return Promise.all(keys.map(function (key) {
                    // Только свои старые версии: раньше здесь удалялись кэши
                    // расписания (nkse-*) на том же origin.
                    if (key.indexOf('library-') === 0 && key !== VERSION) return caches.delete(key);
                    // Старые кэши страниц книг (например, 1000px до пересборки в 1200px).
                    if (key.indexOf('books-pages-') === 0 && key !== BOOKS_CACHE) return caches.delete(key);
                    return null;
                }));
            })
            .then(function () { return self.clients.claim(); })
    );
});

/* Можно ли положить ответ в кэш: opaque-ответы (картинки без CORS) тоже. */
function isCacheable(response) {
    return !!response && (response.ok || response.type === 'opaque');
}

function put(cacheName, request, response) {
    var copy = response.clone();
    caches.open(cacheName).then(function (cache) {
        cache.put(request, copy).catch(function () {});
    });
}

/* Сначала кэш: для ?v=-файлов он всегда актуален, пока не сменилась версия. */
function cacheFirst(request, cacheName, allowOpaque) {
    return caches.match(request).then(function (cached) {
        if (cached) {
            /* Opaque-ответ (картинка грузилась как <img> без CORS) нельзя
             * вернуть на CORS-запрос (вырезание страниц через canvas) —
             * браузер посчитает его сетевым сбоем. Идём в сеть. */
            if (request.mode === 'cors' && cached.type === 'opaque') {
                return fetch(request).then(function (response) {
                    if (isCacheable(response)) put(cacheName, request, response);
                    return response;
                });
            }
            return cached;
        }
        return fetch(request).then(function (response) {
            if (isCacheable(response)) put(cacheName, request, response);
            return response;
        });
    });
}

/* Сначала сеть: обновления прилетают сразу, кэш - только если сети нет. */
function networkFirst(request, cacheName, navigation) {
    return fetch(request)
        .then(function (response) {
            if (isCacheable(response)) put(cacheName, request, response);
            return response;
        })
        .catch(function () {
            return caches.match(request).then(function (cached) {
                if (cached) return cached;
                if (!navigation) return Response.error();
                return caches.match('./index.html').then(function (page) {
                    return page || caches.match('./');
                });
            });
        });
}

/* Домены со страницами книг (Firebase и GitHub Pages). */
function isBooksHost(url) {
    return url.href.indexOf('https://nkselove-books.web.app/') === 0 ||
        url.href.indexOf('https://clashroalyskachat-glitch.github.io/mypars-books/') === 0;
}

self.addEventListener('fetch', function (event) {
    var request = event.request;
    if (request.method !== 'GET') return;

    var url = new URL(request.url);

    /* Чужие домены раньше не трогали. Теперь - только страницы книг:
       картинки в постоянный кэш, index.json - свежий, с кэшем офлайн. */
    if (url.origin !== self.location.origin) {
        if (!isBooksHost(url)) return;

        if (url.pathname.indexOf('index.json') !== -1) {
            event.respondWith(networkFirst(request, BOOKS_CACHE, false));
        } else if (/\.(avif|webp|jpg|png)$/i.test(url.pathname)) {
            event.respondWith(cacheFirst(request, BOOKS_CACHE));
        }
        return;
    }

    /* Навигация: сеть, офлайн - index.html. */
    if (request.mode === 'navigate') {
        event.respondWith(networkFirst(request, VERSION, true));
        return;
    }

    /* Версионированная оболочка и pdf.js: ревалидация не нужна. */
    if (url.searchParams.has('v') || url.pathname.indexOf('/vendor/') !== -1) {
        event.respondWith(cacheFirst(request, VERSION));
        return;
    }

    /* books.json, иконки, manifest: сеть, офлайн - из кэша. */
    event.respondWith(networkFirst(request, VERSION, false));
});
