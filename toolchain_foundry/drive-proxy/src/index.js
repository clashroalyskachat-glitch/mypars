/*
 * nkse-drive-proxy — небольшой Range-прокси к Google Drive для книжной
 * читалки библиотеки (library/reader.js).
 *
 * Зачем: браузер на каждом кросс-доменном запросе шлёт
 * `Sec-Fetch-Site: cross-site`, и drive.usercontent.google.com отвечает на
 * такой запрос 403 (проверено: без заголовка 206, с ним 403). Воркер ходит
 * к Drive со стороны Cloudflare — там Sec-Fetch не ставится, — а сайту
 * возвращает ответ с CORS-заголовками. Никакого своего хранилища нет:
 * только пересылка GET/HEAD с Range и проброс нужных заголовков.
 *
 * Маршрут: GET/HEAD /?id=<driveFileId>   (Range: bytes=0-262143 — как обычно)
 */

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-Range, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag',
    'Access-Control-Max-Age': '86400',
};

const PASSTHROUGH = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'content-disposition',
    'etag',
    'last-modified',
];

function fail(status, message) {
    return new Response(JSON.stringify({ ok: false, error: message }), {
        status,
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
    });
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return fail(405, 'method');
        }

        const url = new URL(request.url);
        const id = (url.searchParams.get('id') || '').trim();
        if (!/^[A-Za-z0-9_-]{10,128}$/.test(id)) {
            return fail(400, 'bad id');
        }

        const range = request.headers.get('Range');
        const safeRange = range && /^bytes=\d*-\d*$/.test(range) ? range : '';

        /* Краевой кэш Cloudflare на куски файла: популярные страницы
         * учебника не тянутся из Drive заново для каждого ученика. */
        const cacheable = request.method === 'GET' && safeRange;
        const cacheKey = new Request(
            'https://nkse-drive-proxy.internal/' + id + '?r=' + encodeURIComponent(safeRange),
            { method: 'GET' }
        );
        const cache = caches.default;
        if (cacheable) {
            try {
                const hit = await cache.match(cacheKey);
                if (hit) {
                    const h = new Headers(hit.headers);
                    for (const [k, v] of Object.entries(CORS)) h.set(k, v);
                    h.set('X-NKSE-Cache', 'HIT');
                    return new Response(hit.body, { status: hit.status, headers: h });
                }
            } catch (e) { /* кэш не обязателен */ }
        }

        const target =
            'https://drive.usercontent.google.com/download?id=' +
            encodeURIComponent(id) +
            '&export=download';

        const headers = new Headers();
        headers.set('User-Agent', 'Mozilla/5.0 (compatible; NKSE-drive-proxy/1.0)');
        if (safeRange) headers.set('Range', safeRange);

        let upstream;
        try {
            upstream = await fetch(target, {
                method: request.method,
                headers,
                redirect: 'follow',
            });
        } catch (e) {
            return fail(502, 'upstream');
        }

        const out = new Headers(CORS);
        for (const name of PASSTHROUGH) {
            const value = upstream.headers.get(name);
            if (value) out.set(name, value);
        }
        const ok = upstream.status === 200 || upstream.status === 206;
        if (ok) {
            out.set('Cache-Control', cacheable ? 'public, max-age=86400, immutable' : 'public, max-age=3600');
        }

        if (request.method === 'HEAD' || !upstream.body) {
            return new Response(null, { status: upstream.status, headers: out });
        }

        const response = new Response(upstream.body, { status: upstream.status, headers: out });
        if (cacheable && ok) {
            try {
                ctx.waitUntil(cache.put(cacheKey, response.clone()));
            } catch (e) { /* игнорируем */ }
        }
        return response;
    },
};
