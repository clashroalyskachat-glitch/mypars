/*
 * Service worker: офлайн-оболочка библиотеки.
 *
 * Книги лежат в Google Drive, их кэшировать бессмысленно и нельзя -
 * здесь только сам сайт. Поэтому запросы к drive.google.com не трогаем.
 *
 * Стратегия для файлов оболочки — сначала сеть, кэш только как запасной
 * путь офлайн. Раньше было наоборот (кэш первым с фоновым обновлением), и
 * после деплоя браузер до следующего визита отдавал старые app.js/reader.js;
 * из-за этого исправления читалки не доезжали до пользователей.
 */

var VERSION = 'library-v11';

/* Версии ?v= должны совпадать с index.html и import в app.js. */
var SHELL = [
    './',
    './index.html',
    './styles.css?v=3',
    './app.js?v=3',
    './reader.js?v=3',
    './books.js?v=3',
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
                    return null;
                }));
            })
            .then(function () { return self.clients.claim(); })
    );
});

self.addEventListener('fetch', function (event) {
    var request = event.request;
    if (request.method !== 'GET') return;

    var url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    function fallback() {
        return caches.match(request).then(function (cached) {
            if (cached) return cached;
            if (request.mode === 'navigate') {
                return caches.match('./index.html').then(function (page) {
                    return page || caches.match('./');
                });
            }
            return Response.error();
        });
    }

    /* Сначала сеть: обновления прилетают сразу. Кэш — только если сети нет. */
    event.respondWith(
        fetch(request)
            .then(function (response) {
                if (response && response.ok) {
                    var copy = response.clone();
                    caches.open(VERSION).then(function (cache) {
                        cache.put(request, copy).catch(function () {});
                    });
                }
                return response;
            })
            .catch(fallback)
    );
});
