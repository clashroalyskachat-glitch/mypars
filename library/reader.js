/*
 * Книжная читалка библиотеки.
 *
 * PDF.js грузится лениво (только когда открыли книгу) из ./vendor/ и берёт
 * файл прямо с Google Drive кусками через HTTP Range: сначала читается
 * только хвост (оглавление) и первые страницы, а не все 70 МБ.
 *
 * Страницы рендерятся в браузере в JPEG и складываются в IndexedDB, так что
 * повторное открытие и возврат назад — мгновенные. На широком экране — книга
 * в два разворота (обложка справа, дальше 2-3, 4-5...), на телефоне — одна
 * страница; свайпы, стрелки, клик по краю, плавный переворот.
 *
 * «Вырезать страницы» делает всё на устройстве: рендерит выбранные страницы
 * и собирает из них отдельный PDF (без сервера и без загрузки всего файла).
 */

const DRIVE_URL = (id) => {
    if (window.NKSE_DRIVE_BASE) return window.NKSE_DRIVE_BASE + encodeURIComponent(id) + '&export=download';
    /* Прямой drive.usercontent.google.com из браузера отвечает 403: Chrome
     * шлёт Sec-Fetch-Site: cross-site, Google такие запросы режет. Поэтому
     * файл идёт через свой Cloudflare-воркер (toolchain_foundry/drive-proxy):
     * он ходит к Drive серверной стороной и возвращает CORS-заголовки. */
    return 'https://nkse-drive-proxy.legendaveka777.workers.dev/?v=1&id=' + encodeURIComponent(id);
};

const CHUNK = 524288;               /* размер куска Range-запроса: 512 КБ — на один
                                     * запрос меньше на каждый разворот, чем 64/256 КБ */
const HEAD_TIMEOUT = 8000;
const RANGE_TIMEOUT = 14000;

/* Постраничные картинки заранее сконвертированных книг: отдельный репозиторий
 * mypars-books на GitHub Pages и зеркало на Firebase Hosting (nkselove-books),
 * оба с CORS *. Манифесты запрашиваются параллельно с обоих — что ответит
 * первым, с того и грузим. Если для книги страниц нет, работает старый путь
 * через pdf.js + Drive. */
const BOOKS_BASES = [
    'https://nkselove-books.web.app/',
    'https://clashroalyskachat-glitch.github.io/mypars-books/'
];

/* Крошечный AVIF 8×8 для проверки поддержки формата браузером. */
const AVIF_PROBE = 'data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAHgAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAACAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAJm1kYXQSAAoIGAi/aICGg0IyEBrHh4XhzDDDAoAAAJA1l/A=';
let avifPromise = null;

function supportsAvif() {
    if (!avifPromise) {
        avifPromise = new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve(true);
            img.onerror = () => resolve(false);
            img.src = AVIF_PROBE;
        });
    }
    return avifPromise;
}
const TARGET_LONG = 1600;           /* длинная сторона картинки страницы, px */
const CUT_LONG = 1800;              /* то же для вырезаемых страниц */
const JPEG_Q = 0.86;
const CUT_JPEG_Q = 0.9;
const MAX_CUT = 60;                 /* максимум страниц за одно вырезание */
const RANGE_RETRIES = 3;

const DB_NAME = 'nkse-reader';
const DB_PAGES = 'pages';
const DB_META = 'meta';
const CACHE_VER = 'v1';
const MODE_KEY = 'nkse-reader-mode';
const PROGRESS_KEY = 'nkse-reader-progress';
const RETRY_DELAY = 400;

let pdfjsLib = null;
let ui = null;
let current = null;

/* --------------------------------------------------------------- утилиты */

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function closedError() {
    const e = new Error('closed');
    e.closed = true;
    return e;
}

function loadProgress() {
    try { return JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}') || {}; }
    catch (e) { return {}; }
}
function readProgress(driveId) {
    const all = loadProgress();
    const n = Number(all[driveId]);
    return n > 0 ? n : 1;
}
function saveProgress(session, page) {
    try {
        const all = loadProgress();
        all[session.driveId] = page;
        localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
    } catch (e) { /* приватный режим */ }
}
function readMode() {
    try { return localStorage.getItem(MODE_KEY) || 'auto'; } catch (e) { return 'auto'; }
}
function saveMode(mode) {
    try { localStorage.setItem(MODE_KEY, mode); } catch (e) {}
}

/* ------------------------------------------------------------- IndexedDB */

let dbPromise = null;
function idb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            if (!('indexedDB' in window)) return reject(new Error('no-idb'));
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(DB_PAGES)) db.createObjectStore(DB_PAGES);
                if (!db.objectStoreNames.contains(DB_META)) db.createObjectStore(DB_META);
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('idb'));
            req.onblocked = () => reject(new Error('idb-blocked'));
        }).catch((e) => { dbPromise = null; throw e; });
    }
    return dbPromise;
}
function idbCall(store, mode, makeReq) {
    return idb().then((db) => new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(store, mode);
            const req = makeReq(tx.objectStore(store));
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('idb'));
        } catch (e) { reject(e); }
    }));
}
function idbGet(store, key) {
    return idbCall(store, 'readonly', (s) => s.get(key)).catch(() => null);
}
function idbPut(store, key, value) {
    return idbCall(store, 'readwrite', (s) => s.put(value, key)).catch(() => null);
}
const metaKey = (driveId) => CACHE_VER + ':' + driveId;
const pageKey = (driveId, page) => CACHE_VER + ':' + driveId + ':' + page;

/* ------------------------------------------------------------------ PDF.js */

async function loadPdfJs() {
    if (pdfjsLib) return pdfjsLib;

    /* pdf.js 6 использует Promise.withResolvers — в старых браузерах его нет. */
    if (!Promise.withResolvers) {
        Promise.withResolvers = function () {
            let resolve, reject;
            const promise = new Promise((a, b) => { resolve = a; reject = b; });
            return { promise, resolve, reject };
        };
    }

    const lib = await import('./vendor/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
    pdfjsLib = lib;
    return lib;
}

/* -------------------------------------------------- Range-загрузка с Drive */

async function getContentLength(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HEAD_TIMEOUT);
    let res;
    try {
        res = await fetch(url, { method: 'HEAD', signal: ctrl.signal });
    } catch (e) {
        throw new Error(e && e.name === 'AbortError' ? 'таймаут соединения' : 'нет соединения');
    } finally {
        clearTimeout(timer);
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const len = Number(res.headers.get('content-length') || 0);
    if (!len) throw new Error('drive: нет размера файла');
    return len;
}

function fetchChunk(session, url, begin, end) {
    const key = begin + '-' + end;
    const hit = session.chunkCache.get(key);
    if (hit) return Promise.resolve(hit);
    const inflight = session.chunkInflight.get(key);
    if (inflight) return inflight;

    const job = fetchRange(session, url, begin, end)
        .then((buf) => {
            const bytes = new Uint8Array(buf);
            session.chunkCache.set(key, bytes);
            if (session.chunkCache.size > 16) {
                session.chunkCache.delete(session.chunkCache.keys().next().value);
            }
            return bytes;
        })
        .finally(() => {
            session.chunkInflight.delete(key);
        });
    session.chunkInflight.set(key, job);
    return job;
}

function pumpSeq(session, url, length) {
    const total = Math.ceil(length / CHUNK);
    const maxIdx = total - 2;          /* последний — хвост, он уже тянется отдельно */
    while (session.seqPrefetch <= session.seqTarget && session.seqPrefetch <= maxIdx) {
        const idx = session.seqPrefetch++;
        const begin = idx * CHUNK;
        const end = Math.min(begin + CHUNK, length);
        fetchChunk(session, url, begin, end).catch(() => {});
    }
}

/* Заранее тянем в параллель начало, первые два куска и хвост файла
 * (оглавление PDF лежит в конце). Дальше читалка сама держит впереди ещё
 * два куска — см. requestDataRange. Так листание не ждёт сеть. */
function warmChunks(session, url, length) {
    const ranges = [];
    const tailStart = Math.floor(Math.max(0, length - 1) / CHUNK) * CHUNK;
    ranges.push([0, Math.min(CHUNK, length)]);
    if (tailStart > 0) {
        ranges.push([tailStart, length]);
        ranges.push([Math.max(0, tailStart - CHUNK), tailStart]);
    }
    for (const [b, e] of ranges) {
        if (e <= b) continue;
        fetchChunk(session, url, b, e).catch(() => {});
    }
    session.seqPrefetch = 1;
    session.seqTarget = Math.min(2, Math.max(0, Math.ceil(length / CHUNK) - 2));
    pumpSeq(session, url, length);
}

function makeTransport(session, url, length) {
    const Base = pdfjsLib.PDFDataRangeTransport;
    class DriveTransport extends Base {
        constructor() {
            super(length, null, false);
            this.aborted = false;
            this.active = 0;
            this.queue = [];
            warmChunks(session, url, length);
        }
        abort() {
            this.aborted = true;
            this.queue.length = 0;
            if (session.abortController) {
                try { session.abortController.abort(); } catch (e) {}
            }
        }
        requestDataRange(begin, end) {
            if (this.aborted) return;
            end = Math.min(end, length);

            /* Читатель пошёл по страницам подряд — держим впереди ещё два
             * куска (≈8–12 страниц), они качаются параллельно. */
            const seqMax = Math.ceil(length / CHUNK) - 2;
            if (seqMax >= 1) {
                const c = Math.floor(begin / CHUNK);
                if (c >= session.seqTarget - 1 && c <= session.seqTarget + 1 && c <= seqMax) {
                    const nextTarget = Math.min(seqMax, Math.max(session.seqTarget, c + 2));
                    if (nextTarget > session.seqTarget) {
                        session.seqTarget = nextTarget;
                        pumpSeq(session, url, length);
                    }
                }
            }

            const cached = session.chunkCache.get(begin + '-' + end);
            if (cached) {
                Promise.resolve().then(() => {
                    if (!this.aborted) this.onDataRange(begin, cached.slice());
                });
                return;
            }
            this.queue.push([begin, end]);
            this.pump();
        }
        pump() {
            while (!this.aborted && this.active < 4 && this.queue.length) {
                const [begin, end] = this.queue.shift();
                this.active += 1;
                fetchChunk(session, url, begin, Math.min(end, length))
                    .then((bytes) => {
                        if (this.aborted) return;
                        this.onDataRange(begin, bytes.slice());
                    })
                    .catch((err) => {
                        if (this.aborted) return;
                        session.rangeError = err;
                        fail(session, err);
                    })
                    .then(() => {
                        this.active -= 1;
                        this.pump();
                    });
            }
        }
    }
    return new DriveTransport();
}

async function fetchRange(session, url, begin, end) {
    if (end <= begin) return new ArrayBuffer(0);
    const want = end - begin;
    let lastErr = null;
    for (let attempt = 0; attempt < RANGE_RETRIES; attempt++) {
        if (session.closed) throw closedError();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), RANGE_TIMEOUT);
        try {
            const res = await fetch(url, {
                headers: { Range: `bytes=${begin}-${end - 1}` },
                signal: ctrl.signal
            });
            if (res.status !== 206 && res.status !== 200) throw new Error('HTTP ' + res.status);
            let buf = await res.arrayBuffer();
            if (buf.byteLength > want) buf = buf.slice(0, want);
            if (buf.byteLength < want) throw new Error('короткий ответ Drive');
            return buf;
        } catch (e) {
            if (e && e.closed) throw e;
            lastErr = e && e.name === 'AbortError' ? new Error('таймаут соединения') : e;
            if (attempt < RANGE_RETRIES - 1) await delay(RETRY_DELAY * (attempt + 1));
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastErr || new Error('Range request failed');
}

/* ---------------------------------------------------------- рендер страниц */

function enqueueRender(session, pageNo) {
    const run = session.renderChain.then(() => {
        if (session.closed) throw closedError();
        return renderPageBlob(session, pageNo);
    });
    session.renderChain = run.catch(() => {});
    return run;
}

async function renderCanvasToBlob(session, pageNo, longest, quality) {
    const page = await session.pdf.getPage(pageNo);
    const base = page.getViewport({ scale: 1 });
    const scale = longest / Math.max(base.width, base.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, viewport }).promise;
    const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob'))), 'image/jpeg', quality);
    });
    canvas.width = 0;
    canvas.height = 0;
    return { blob, ptW: base.width, ptH: base.height };
}

async function renderPageBlob(session, pageNo) {
    const out = await renderCanvasToBlob(session, pageNo, TARGET_LONG, JPEG_Q);
    return out.blob;
}

function staticPageUrl(session, pageNo) {
    const st = session.staticObj;
    const base = st.dir + String(pageNo).padStart(st.digits, '0') + '.' + st.ext;
    return st.rev ? base + '?r=' + encodeURIComponent(st.rev) : base;
}

async function fetchJsonTimeout(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
        const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
        if (!res.ok) return null;
        return await res.json();
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function findStatic(session) {
    const bases = window.NKSE_BOOKS_BASE ? [window.NKSE_BOOKS_BASE] : BOOKS_BASES;
    const tries = bases.map(async (base) => {
        const dir = base + 'pages/' + encodeURIComponent(session.driveId) + '/';
        const m = await fetchJsonTimeout(dir + 'index.json', 4000);
        if (m && Number(m.pages) > 0 && m.ext) return { dir, manifest: m };
        throw new Error('нет манифеста');
    });
    try {
        return await Promise.any(tries);
    } catch (e) {
        return null;
    }
}

function getPageUrl(session, pageNo) {
    if (session.closed) return Promise.reject(closedError());
    if (session.staticObj) return Promise.resolve(staticPageUrl(session, pageNo));

    const mem = session.images.get(pageNo);
    if (mem) {
        session.images.delete(pageNo);
        session.images.set(pageNo, mem);
        return Promise.resolve(mem.url);
    }
    if (session.pending.has(pageNo)) return session.pending.get(pageNo);

    const job = (async () => {
        let blob = await idbGet(DB_PAGES, pageKey(session.driveId, pageNo));
        if (!blob) {
            if (session.docError) throw session.docError;
            await session.docPromise;
            if (session.closed) throw closedError();
            blob = await enqueueRender(session, pageNo);
            idbPut(DB_PAGES, pageKey(session.driveId, pageNo), blob);
        }
        if (session.closed) throw closedError();
        const url = URL.createObjectURL(blob);
        session.images.set(pageNo, { url });
        trimImages(session);
        return url;
    })();

    session.pending.set(pageNo, job);
    const clear = () => session.pending.delete(pageNo);
    job.then(clear, clear);
    return job;
}

function trimImages(session) {
    const max = 12;
    if (session.images.size <= max) return;
    const keep = new Set();
    for (const d of [-1, 0, 1]) {
        const v = session.views[session.index + d];
        if (v) {
            if (v.left) keep.add(v.left);
            if (v.right) keep.add(v.right);
        }
    }
    for (const [no, entry] of session.images) {
        if (session.images.size <= max) break;
        if (keep.has(no)) continue;
        session.images.delete(no);
        try { URL.revokeObjectURL(entry.url); } catch (e) {}
    }
}

/* --------------------------------------------------------------- развороты */

function buildViews(mode, numPages) {
    const views = [];
    if (mode === 'single') {
        for (let p = 1; p <= numPages; p++) views.push({ left: null, right: p, single: true });
        return views;
    }
    /* Книжный разворот: обложка одна справа, дальше 2-3, 4-5, ... */
    views.push({ left: null, right: 1 });
    for (let p = 2; p <= numPages; p += 2) {
        views.push({ left: p, right: p + 1 <= numPages ? p + 1 : null });
    }
    return views;
}

function firstPageOf(view) {
    return view ? (view.left || view.right) : 1;
}

function findViewIndex(views, page) {
    if (!views.length) return 0;
    let idx = views.findIndex((v) => v.left === page || v.right === page);
    if (idx !== -1) return idx;
    idx = views.findIndex((v) => firstPageOf(v) >= page);
    return idx === -1 ? views.length - 1 : idx;
}

function visibleLeafCount(view) {
    if (!view) return 1;
    return (view.left ? 1 : 0) + (view.right ? 1 : 0);
}

function autoMode() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    return w >= 760 && w / h > 1.05 ? 'spread' : 'single';
}

function chooseMode(session) {
    if (session.forceMode) return session.forceMode;
    const pref = readMode();
    if (pref === 'spread' || pref === 'single') return pref;
    return autoMode();
}

/* -------------------------------------------------------------------- UI */

function ensureUi() {
    if (ui) return ui;
    const $ = (id) => document.getElementById(id);

    ui = {
        reader: $('reader'),
        loading: $('reader-loading'),
        loadingText: $('reader-loading-text'),
        loadingNote: $('reader-loading-note'),
        retry: $('reader-retry'),
        fsBtn: $('reader-fullscreen'),
        fsBarBtn: $('rd-fs-bar'),
        copyBtn: $('rd-copy-text'),
        rd: $('rd'),
        stage: $('rd-stage'),
        book: $('rd-book'),
        leafLeft: $('rd-leaf-left'),
        leafRight: $('rd-leaf-right'),
        imgLeft: $('rd-img-left'),
        imgRight: $('rd-img-right'),
        flip: $('rd-flip'),
        flipLeaf: $('rd-flip-leaf'),
        flipFrontImg: $('rd-flip-front-img'),
        flipBackImg: $('rd-flip-back-img'),
        prev: $('rd-prev'),
        next: $('rd-next'),
        count: $('rd-count'),
        pageInput: $('rd-page'),
        spreadBtn: $('rd-spread'),
        cutBtn: $('rd-cut-btn'),
        cut: $('rd-cut'),
        cutInput: $('rd-cut-input'),
        cutGo: $('rd-cut-go'),
        cutCancel: $('rd-cut-cancel'),
        cutHint: $('rd-cut-hint'),
        cutProgress: $('rd-cut-progress'),
        cutBar: $('rd-cut-bar'),
        cutStatus: $('rd-cut-status'),
        cutSeq: 0
    };

    ui.prev.addEventListener('click', (e) => { e.stopPropagation(); turn(-1); });
    ui.next.addEventListener('click', (e) => { e.stopPropagation(); turn(1); });
    ui.spreadBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleSpread(); });
    if (ui.fsBtn) ui.fsBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleFullscreen(); });
    if (ui.fsBarBtn) ui.fsBarBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleFullscreen(); });
    if (ui.copyBtn) ui.copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyCurrentText(); });
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);

    /* Поле «страница» внизу: набрал номер → Enter/ушёл с поля — переход. */
    if (ui.pageInput) {
        ui.pageInput.addEventListener('focus', () => {
            try { ui.pageInput.select(); } catch (e) {}
        });
        ui.pageInput.addEventListener('input', () => {
            const clean = ui.pageInput.value.replace(/[^\d]/g, '').slice(0, 4);
            if (clean !== ui.pageInput.value) ui.pageInput.value = clean;
        });
        ui.pageInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                jumpToPageInput();
                try { ui.pageInput.blur(); } catch (err) {}
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (current) updateCounter(current);
                try { ui.pageInput.blur(); } catch (err) {}
            }
        });
        ui.pageInput.addEventListener('blur', () => { jumpToPageInput(); });
    }

    ui.leafLeft.addEventListener('click', (e) => { if (ui.leafLeft.classList.contains('is-error')) { e.stopPropagation(); retryView(); } });
    ui.leafRight.addEventListener('click', (e) => { if (ui.leafRight.classList.contains('is-error')) { e.stopPropagation(); retryView(); } });

    ui.retry.addEventListener('click', () => {
        const book = current && current.book;
        close();
        if (book) open(book);
    });

    ui.cutBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!current) return;
        ui.cut.hidden = !ui.cut.hidden;
        if (!ui.cut.hidden) {
            ui.cutHint.textContent = 'Номера страниц: 5-16 или списком 5,7,9-12. Всё делается на устройстве.';
            ui.cutProgress.hidden = true;
            ui.cutGo.disabled = false;
            setTimeout(() => { try { ui.cutInput.focus(); ui.cutInput.select(); } catch (err) {} }, 30);
        }
    });
    ui.cutCancel.addEventListener('click', (e) => {
        e.stopPropagation();
        if (ui.cutSeq) ui.cutSeq++;      /* отменяет идущее вырезание */
        ui.cut.hidden = true;
    });
    ui.cut.addEventListener('click', (e) => e.stopPropagation());
    ui.cut.addEventListener('submit', (e) => {
        e.preventDefault();
        if (current) runCut(current);
    });

    /* Клик по странице/краю листает. По обложке (одинокий лист) и по любой
       одиночной странице клик вперёд, только узкая левая полоса — назад. */
    let suppressClickUntil = 0;
    ui.stage.addEventListener('click', (e) => {
        if (!current || current.closed) return;
        if (Date.now() < suppressClickUntil) return;
        if (e.target.closest && e.target.closest('button, a, input, .rd-cut')) return;
        const session = current;
        const view = session.views[session.index];
        if (!view) return;
        const rect = ui.book.getBoundingClientRect();
        const x = e.clientX;
        const y = e.clientY;
        const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        let dir = 0;
        if (inside) {
            const rel = (x - rect.left) / Math.max(1, rect.width);
            const leaves = visibleLeafCount(view);
            if (leaves === 1) dir = rel < 0.28 ? -1 : 1;
            else dir = rel < 0.5 ? -1 : 1;
        } else {
            const sr = ui.stage.getBoundingClientRect();
            const sx = (x - sr.left) / Math.max(1, sr.width);
            dir = sx < 0.5 ? -1 : 1;
        }
        const last = session.views.length - 1;
        if (dir > 0) {
            if (session.index < last) turn(1);
        } else {
            if (session.index > 0) turn(-1);
            else turn(1);   /* с обложки/первой страницы клик всё равно вперёд */
        }
    });

    /* Свайпы на телефоне. */
    let touchX = 0, touchY = 0, touchT = 0, tracking = false;
    ui.stage.addEventListener('touchstart', (e) => {
        if (!current || e.touches.length !== 1) return;
        tracking = true;
        touchX = e.touches[0].clientX;
        touchY = e.touches[0].clientY;
        touchT = Date.now();
    }, { passive: true });
    ui.stage.addEventListener('touchend', (e) => {
        if (!tracking || !current) return;
        tracking = false;
        const t = e.changedTouches[0];
        if (!t) return;
        const dx = t.clientX - touchX;
        const dy = t.clientY - touchY;
        if (Date.now() - touchT > 700) return;
        if (Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(dy) * 1.3) {
            /* после свайпа браузер шлёт click — не листаем второй раз */
            suppressClickUntil = Date.now() + 400;
            turn(dx < 0 ? 1 : -1);
        }
    }, { passive: true });

    document.addEventListener('keydown', (e) => {
        if (!current || current.closed) return;
        const target = e.target;
        const tag = target && target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;

        if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') {
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            e.preventDefault();
            toggleFullscreen();
            return;
        }
        if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
            e.preventDefault();
            turn(1);
        } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
            e.preventDefault();
            turn(-1);
        } else if (e.key === 'Home') {
            e.preventDefault();
            jumpToView(0);
        } else if (e.key === 'End') {
            e.preventDefault();
            jumpToView(current.views.length - 1);
        }
    });

    if ('ResizeObserver' in window) {
        const ro = new ResizeObserver(() => onResize());
        ro.observe(ui.stage);
    }
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', () => setTimeout(onResize, 120));

    return ui;
}

/* ------------------------------------------------------- полноэкранный режим */

function fsElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function isFsActive() {
    if (!ui || !ui.reader) return false;
    return fsElement() === ui.reader || ui.reader.classList.contains('is-pseudo-fs');
}

function updateFsButton() {
    if (!ui) return;
    const active = isFsActive();
    [ui.fsBtn, ui.fsBarBtn].forEach((btn) => {
        if (!btn) return;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.title = active ? 'Выйти из полноэкранного режима (Esc / F)' : 'Во весь экран (F)';
        btn.setAttribute('aria-label', active ? 'Выйти из полноэкранного режима' : 'Во весь экран');
        const label = btn.querySelector('.reader-fs-label');
        if (label) label.textContent = active ? 'Свернуть' : 'Во весь экран';
    });
}

function refreshFsLayout() {
    /* после смены режима (шапка скрылась) пересчитать размер книги */
    requestAnimationFrame(() => {
        if (current && !current.closed) layoutBook(current);
    });
}

function onFsChange() {
    if (!ui) return;
    if (fsElement() === ui.reader) ui.reader.classList.remove('is-pseudo-fs');
    updateFsButton();
    refreshFsLayout();
}

function enterPseudoFs() {
    if (!ui || !ui.reader) return;
    /* iOS Safari не умеет fullscreen для элементов — разворачиваем панель на
       весь экран (100dvh, без шапки), как настоящий полноэкранный режим. */
    ui.reader.classList.add('is-pseudo-fs');
    updateFsButton();
    refreshFsLayout();
}

function toggleFullscreen() {
    if (!ui || !ui.reader) return;
    const el = ui.reader;
    if (fsElement() === el) {
        const ex = document.exitFullscreen || document.webkitExitFullscreen;
        if (ex) {
            try {
                const p = ex.call(document);
                if (p && p.catch) p.catch(() => {});
            } catch (e) {}
        }
        return;
    }
    if (el.classList.contains('is-pseudo-fs')) {
        el.classList.remove('is-pseudo-fs');
        updateFsButton();
        refreshFsLayout();
        return;
    }
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) { enterPseudoFs(); return; }
    let settled = false;
    try {
        const p = req.call(el);
        if (p && typeof p.then === 'function') {
            p.then(() => { settled = true; onFsChange(); }).catch(() => {
                if (!settled) enterPseudoFs();
            });
        } else {
            setTimeout(() => {
                if (fsElement() !== el && !el.classList.contains('is-pseudo-fs')) enterPseudoFs();
            }, 250);
        }
    } catch (e) {
        enterPseudoFs();
    }
}

export function isFullscreen() {
    return isFsActive();
}

export function exitFullscreen() {
    if (!ui || !ui.reader) return;
    const el = ui.reader;
    if (el.classList.contains('is-pseudo-fs')) {
        el.classList.remove('is-pseudo-fs');
        updateFsButton();
        refreshFsLayout();
    }
    if (fsElement() === el) {
        const ex = document.exitFullscreen || document.webkitExitFullscreen;
        if (ex) {
            try {
                const p = ex.call(document);
                if (p && p.catch) p.catch(() => {});
            } catch (e) {}
        }
    }
}

function updateCounter(session) {
    const view = session.views[session.index];
    if (!view) return;
    const total = session.numPages || 0;
    const pages = [view.left, view.right].filter(Boolean);
    if (ui.pageInput) {
        const value = String(pages[0] || 1);
        if (document.activeElement !== ui.pageInput || ui.pageInput.value !== value) {
            ui.pageInput.value = value;
            ui.pageInput.maxLength = String(total || 1).length + 1;
            ui.pageInput.disabled = !total;
        }
    }
    ui.count.textContent = '/ ' + total;
    ui.prev.disabled = session.index <= 0;
    ui.next.disabled = session.index >= session.views.length - 1;
    const spread = session.mode === 'spread';
    ui.spreadBtn.textContent = spread ? 'Одна страница' : 'Разворот';
    ui.spreadBtn.setAttribute('aria-pressed', spread ? 'true' : 'false');
}

function jumpToPageInput() {
    const session = current;
    if (!session || session.closed || !session.numPages || !ui.pageInput) return;
    let n = parseInt(String(ui.pageInput.value).replace(/[^\d]/g, ''), 10);
    if (!isFinite(n)) { updateCounter(session); return; }
    n = Math.max(1, Math.min(session.numPages, n));
    const idx = findViewIndex(session.views, n);
    if (idx === session.index) { updateCounter(session); return; }
    const dir = idx > session.index ? 1 : -1;
    finishFlipNow(session);
    showView(session, idx, dir);
}

function showLoading(session, text, note) {
    if (!ui) return;
    ui.rd.hidden = true;
    ui.loading.classList.remove('is-hidden');
    ui.loadingText.textContent = text || 'Открываем книгу…';
    ui.loadingNote.textContent = note || 'Страницы подгружаются по мере чтения.';
    ui.retry.hidden = true;
}

function revealReader(session) {
    if (session.closed) return;
    session.shownOnce = true;
    ui.loading.classList.add('is-hidden');
    const wasHidden = ui.rd.hidden;
    ui.rd.hidden = false;
    if (wasHidden) layoutBook(session);
}

function layoutBook(session) {
    if (!ui || !session.views.length) return;
    const stage = ui.stage.getBoundingClientRect();
    if (!stage.width || !stage.height) return;
    const n = Math.max(1, visibleLeafCount(session.views[session.index]));
    const ar = session.aspect || 0.75;
    const narrow = stage.width < 640;
    const padX = narrow ? 10 : 46;
    const padTop = narrow ? 8 : 16;
    const padBottom = narrow ? 60 : 74;     /* место под нижнюю панель */
    const availW = Math.max(40, stage.width - padX * 2);
    const availH = Math.max(40, stage.height - padTop - padBottom);
    const totalAr = ar * n;
    let h = availH;
    let w = h * totalAr;
    if (w > availW) {
        w = availW;
        h = w / totalAr;
    }
    ui.book.style.width = Math.round(w) + 'px';
    ui.book.style.height = Math.round(h) + 'px';
    /* сдвигаем книгу выше, чтобы нижняя панель не ложилась на страницу */
    ui.book.style.marginBottom = Math.max(0, padBottom - padTop) + 'px';
    ui.book.style.setProperty('--leaves', String(n));
    ui.book.classList.toggle('is-single', n === 1);
}

/* ------------------------------------------------------------------ показ */

/* Заранее загружает и декодирует картинку, хранит ссылку в session.preloaded
 * (LRU до 24 картинок), чтобы смена src на странице была мгновенной и без
 * подвисаний на декодировании AVIF. */
function preloadImage(session, url) {
    const hit = session.preloaded.get(url);
    if (hit) {
        session.preloaded.delete(url);
        session.preloaded.set(url, hit);
        return hit.promise;
    }
    const img = new Image();
    img.decoding = 'async';
    const promise = new Promise((resolve, reject) => {
        let done = false;
        const ok = () => { if (!done) { done = true; resolve(img); } };
        const bad = () => { if (!done) { done = true; reject(new Error('страница не загрузилась')); } };
        img.onload = ok;
        img.onerror = bad;
        img.src = url;
        if (img.decode) {
            img.decode().then(ok, () => { if (img.complete && img.naturalWidth) ok(); });
        }
        setTimeout(() => { if (!done && img.complete && img.naturalWidth) ok(); }, 4000);
    });
    /* не оставляем необработанный reject, если картинку никто не ждёт */
    promise.catch(() => {});
    session.preloaded.set(url, { img, promise });
    if (session.preloaded.size > 24) {
        session.preloaded.delete(session.preloaded.keys().next().value);
    }
    return promise;
}

function setLeaf(session, side, pageNo, seq, jobs) {
    const leaf = side === 'left' ? ui.leafLeft : ui.leafRight;
    const img = side === 'left' ? ui.imgLeft : ui.imgRight;

    if (pageNo == null) {
        leaf.hidden = true;
        leaf.classList.remove('is-loading', 'is-error');
        jobs.push(Promise.resolve());
        return;
    }

    leaf.hidden = false;
    const hadError = leaf.classList.contains('is-error');
    leaf.classList.remove('is-error');
    /* Старая страница остаётся на экране, пока новая не декодирована:
       скелетон только если показывать пока нечего. */
    if (!img.getAttribute('src') || hadError) leaf.classList.add('is-loading');

    const job = getPageUrl(session, pageNo)
        .then((url) => {
            if (session.closed || seq !== session.seq) return null;
            return preloadImage(session, url).then(() => {
                if (session.closed || seq !== session.seq) return false;
                leaf.classList.remove('is-loading', 'is-error');
                if (img.dataset.page !== String(pageNo) || img.src !== url) {
                    img.src = url;
                    img.alt = 'Страница ' + pageNo;
                    img.dataset.page = String(pageNo);
                }
                return true;
            });
        })
        .catch((err) => {
            if (session.closed || seq !== session.seq) return;
            if (err && err.closed) return;
            leaf.classList.remove('is-loading');
            leaf.classList.add('is-error');
            if (!session.shownOnce) fail(session, err);
            /* AVIF не открылся (старый браузер/битый файл) — переключаемся
             * на запасной WebP и перерисовываем разворот. */
            if (session.staticObj && session.staticObj.fallback &&
                session.staticObj.ext !== session.staticObj.fallback && !session.fallbackRetry) {
                session.fallbackRetry = true;
                session.staticObj.ext = session.staticObj.fallback;
                session.preloaded.clear();
                showView(session, session.index, 0);
            }
        });

    jobs.push(job);
}

/* ------------------------------------------------- копирование текста страниц */

function textPageUrl(session, pageNo) {
    const st = session.staticObj;
    const base = st.dir + 'txt/' + String(pageNo).padStart(st.digits, '0') + '.txt';
    return st.rev ? base + '?r=' + encodeURIComponent(st.rev) : base;
}

function loadPageText(session, pageNo) {
    if (!session.textPromises) {
        session.textPromises = new Map();
        session.textReady = new Map();
    }
    if (session.textPromises.has(pageNo)) return session.textPromises.get(pageNo);
    let p;
    if (session.staticObj) {
        p = fetch(textPageUrl(session, pageNo), { priority: 'low' })
            .then((r) => (r.ok ? r.text() : ''))
            .catch(() => '');
    } else if (session.pdf) {
        p = Promise.resolve()
            .then(() => session.docPromise)
            .then(() => session.pdf.getPage(pageNo))
            .then((page) => page.getTextContent())
            .then((tc) => {
                let out = '';
                for (const it of tc.items) {
                    if (!it.str) continue;
                    out += it.str + (it.hasEOL ? '\n' : ' ');
                }
                return out;
            })
            .catch(() => '');
    } else {
        p = Promise.resolve('');
    }
    const promise = p.then((raw) => {
        const text = String(raw || '').trim();
        session.textReady.set(pageNo, text);
        return text;
    });
    session.textPromises.set(pageNo, promise);
    return promise;
}

function legacyCopy(text) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (e) {
        return false;
    }
}

function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
            return navigator.clipboard.writeText(text).then(() => true, () => legacyCopy(text));
        } catch (e) { /* fallthrough */ }
    }
    return Promise.resolve(legacyCopy(text));
}

let readerToastTimer = null;
function readerToast(text) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('is-visible');
    clearTimeout(readerToastTimer);
    readerToastTimer = setTimeout(() => el.classList.remove('is-visible'), 2200);
}

function copyCurrentText() {
    const session = current;
    if (!session || session.closed || !session.views.length) return;
    const view = session.views[session.index];
    if (!view) return;
    const pages = [view.left, view.right].filter(Boolean);
    if (!session.textReady) { session.textPromises = new Map(); session.textReady = new Map(); }

    const label = pages.length > 1 ? 'Текст страниц ' + pages[0] + '–' + pages[pages.length - 1] + ' скопирован' : 'Текст страницы ' + pages[0] + ' скопирован';

    /* Если текст уже подгружен — копируем синхронно в жесте клика (важно для
       Safari/iOS: clipboard.writeText требует пользовательского жеста). */
    const ready = pages.every((p) => session.textReady.has(p));
    const finish = (text) => {
        if (!text) {
            readerToast('На этой странице нет текстового слоя (скан)');
            return;
        }
        copyToClipboard(text).then((ok) => {
            readerToast(ok ? label : 'Не удалось скопировать текст');
        });
    };
    if (ready) {
        finish(pages.map((p) => session.textReady.get(p)).filter(Boolean).join('\n\n').trim());
        return;
    }
    if (ui.copyBtn) ui.copyBtn.classList.add('is-busy');
    Promise.all(pages.map((p) => loadPageText(session, p))).then((list) => {
        if (ui.copyBtn) ui.copyBtn.classList.remove('is-busy');
        finish(list.filter(Boolean).join('\n\n').trim());
    }).catch(() => {
        if (ui.copyBtn) ui.copyBtn.classList.remove('is-busy');
        readerToast('Не удалось загрузить текст');
    });
}

/* Плавный переворот для одиночной страницы/краевых разворотов на Web
   Animations API: opacity и translate3d, мягкая кривая сайта. */
function pulseTurn(session, dir) {
    if (!ui || !dir) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const book = ui.book;
    if (typeof book.animate !== 'function') return;
    try {
        if (book.getAnimations) {
            for (const a of book.getAnimations()) {
                try { a.cancel(); } catch (e) {}
            }
        }
        const single = session.mode !== 'spread';
        const from = dir > 0
            ? (single ? 'translate3d(7%, 0, 0)' : 'translate3d(2.4%, 0, 0)')
            : (single ? 'translate3d(-7%, 0, 0)' : 'translate3d(-2.4%, 0, 0)');
        book.animate(
            [
                { opacity: 0.35, transform: from },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' }
            ],
            { duration: single ? 360 : 300, easing: 'cubic-bezier(.33, .05, .2, 1)' }
        );
    } catch (e) { /* очень старый браузер — просто без анимации */ }
}

/* Может ли текущий переход быть настоящим книжным переворотом (два полных
   разворота со страницами слева и справа). */
function canFlip(session, prevView, nextView, dir) {
    if (!session.staticObj || !dir) return false;
    if (!ui || !ui.flip || !ui.flipLeaf || typeof ui.flipLeaf.animate !== 'function') return false;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    if (!prevView || !nextView) return false;
    return !!(prevView.left && prevView.right && nextView.left && nextView.right);
}

function setLeafImage(img, url, pageNo) {
    if (img.src !== url) img.src = url;
    img.dataset.page = String(pageNo);
    img.alt = 'Страница ' + pageNo;
}

function finishFlipNow(session) {
    const fl = session && session.flip;
    if (!fl) return;
    session.flip = null;
    try { if (fl.anim) fl.anim.cancel(); } catch (e) {}
    try { fl.finalize(); } catch (e) {}
    if (ui && ui.flipLeaf && ui.flipLeaf.getAnimations) {
        for (const a of ui.flipLeaf.getAnimations()) { try { a.cancel(); } catch (e) {} }
    }
    if (ui && ui.flip) ui.flip.hidden = true;
}

/*
 * Настоящий переворот листа (spread). Под листом лежит уже новый разворот:
 * «внешняя» его страница показана сразу, а внутренняя нарисована на обороте
 * переворачиваемого листа. После анимации лист убирается, и под ним уже
 * ровно то, что должно остаться.
 */
async function flipSpread(session, prevView, nextView, seq, dir) {
    const fwd = dir > 0;
    const frontPage = fwd ? prevView.right : prevView.left;
    const backPage = fwd ? nextView.left : nextView.right;
    const underPage = fwd ? nextView.right : nextView.left;

    let urls;
    try {
        urls = await Promise.all([
            getPageUrl(session, frontPage),
            getPageUrl(session, backPage),
            getPageUrl(session, underPage)
        ]);
        if (session.closed || seq !== session.seq) return;
        await Promise.all(urls.map((u) => preloadImage(session, u)));
    } catch (err) {
        if (session.closed || seq !== session.seq) return;
        /* не смогли подготовить переворот — показываем разворот обычным путём */
        showView(session, session.index, 0);
        return;
    }
    if (session.closed || seq !== session.seq) return;
    const [frontUrl, backUrl, underUrl] = urls;

    if (fwd) setLeafImage(ui.imgRight, underUrl, underPage);
    else setLeafImage(ui.imgLeft, underUrl, underPage);

    const showFace = (front) => {
        ui.flipFrontImg.parentNode.hidden = !front;
        ui.flipBackImg.parentNode.hidden = front;
    };
    ui.flipFrontImg.src = frontUrl;
    ui.flipBackImg.src = backUrl;
    ui.flip.hidden = false;

    let done = false;
    const finalize = () => {
        if (done) return;
        done = true;
        if (fwd) setLeafImage(ui.imgLeft, backUrl, backPage);
        else setLeafImage(ui.imgRight, backUrl, backPage);
        ui.flip.hidden = true;
    };
    const record = { finalize, anim: null };
    session.flip = record;

    /* Две фазы 2D-складки вокруг корешка: страница «закрывается» к центру
     * (scaleX 1→0), затем её оборот «раскрывается» уже на другой половине
     * (scaleX 0→1) с мягким замедлением. Только transform/opacity — быстро
     * даже на слабых телефонах. */
    let anim = null;
    try {
        showFace(true);
        ui.flip.style.left = fwd ? '50%' : '0';
        ui.flipLeaf.style.transformOrigin = fwd ? 'left center' : 'right center';
        anim = ui.flipLeaf.animate(
            [
                { transform: 'scaleX(1)', opacity: 1 },
                { transform: 'scaleX(0)', opacity: 0.9 }
            ],
            { duration: 190, easing: 'cubic-bezier(.42, 0, .58, 1)', fill: 'forwards' }
        );
        record.anim = anim;
        await anim.finished;
    } catch (e) { /* отменили */ }

    if (session.flip !== record) {
        finalize();
        return;
    }
    try {
        showFace(false);
        ui.flip.style.left = fwd ? '0' : '50%';
        ui.flipLeaf.style.transformOrigin = fwd ? 'right center' : 'left center';
        const anim2 = ui.flipLeaf.animate(
            [
                { transform: 'scaleX(0)', opacity: 0.9 },
                { transform: 'scaleX(1)', opacity: 1 }
            ],
            { duration: 250, easing: 'cubic-bezier(.22, .61, .36, 1)', fill: 'forwards' }
        );
        record.anim = anim2;
        await anim2.finished;
    } catch (e) { /* отменили */ }

    if (session.flip === record) {
        session.flip = null;
        finalize();
        try { if (record.anim) record.anim.cancel(); } catch (e) {}
    } else {
        finalize();
    }
}

function showView(session, idx, dir) {
    if (!session.views.length) return Promise.resolve();
    const prevIndex = session.index;
    const prevView = session.views[prevIndex];
    const seq = ++session.seq;
    idx = Math.max(0, Math.min(session.views.length - 1, idx));
    const view = session.views[idx];
    if (!view) return Promise.resolve();

    if (session.flip) finishFlipNow(session);
    session.index = idx;

    saveProgress(session, firstPageOf(view));
    updateCounter(session);
    layoutBook(session);
    for (const p of [view.left, view.right]) if (p) loadPageText(session, p).catch(() => {});

    if (prevIndex !== idx && canFlip(session, prevView, view, dir)) {
        return flipSpread(session, prevView, view, seq, dir).then(() => {
            if (session.closed || seq !== session.seq) return;
            if (!session.shownOnce) revealReader(session);
            schedulePrefetch(session);
        });
    }

    const jobs = [];
    setLeaf(session, 'left', view.left, seq, jobs);
    setLeaf(session, 'right', view.right, seq, jobs);

    return Promise.all(jobs).then(() => {
        if (session.closed || seq !== session.seq) return;
        if (!session.shownOnce) revealReader(session);
        if (dir) pulseTurn(session, dir);
        schedulePrefetch(session);
    });
}

function turn(delta) {
    const session = current;
    if (!session || session.closed || !session.views.length) return;
    const next = session.index + delta;
    if (next < 0 || next >= session.views.length) return;
    showView(session, next, delta);
}

function jumpToView(idx) {
    const session = current;
    if (!session || session.closed) return;
    const dir = idx > session.index ? 1 : idx < session.index ? -1 : 0;
    showView(session, idx, dir);
}

function retryView() {
    const session = current;
    if (!session || session.closed) return;
    showView(session, session.index, 0);
}

function toggleSpread() {
    const session = current;
    if (!session || session.closed || !session.numPages) return;
    const page = firstPageOf(session.views[session.index]) || 1;
    session.mode = session.mode === 'spread' ? 'single' : 'spread';
    session.forceMode = session.mode;   /* до конца сессии держим выбор пользователя */
    saveMode(session.mode);
    session.views = buildViews(session.mode, session.numPages);
    showView(session, findViewIndex(session.views, page), 0);
}

function onResize() {
    const session = current;
    if (!session || session.closed) return;
    layoutBook(session);

    if (session.forceMode || readMode() !== 'auto') return;
    if (!session.numPages) return;
    const want = autoMode();
    if (want !== session.mode) {
        const page = firstPageOf(session.views[session.index]) || 1;
        session.mode = want;
        session.views = buildViews(want, session.numPages);
        showView(session, findViewIndex(session.views, page), 0);
    }
}

/* --------------------------------------------------------------- prefetch */

function schedulePrefetch(session) {
    clearTimeout(session.prefetchTimer);
    clearTimeout(session.prefetch2Timer);
    /* Заранее готовим только следующий разворот и только когда поток
     * свободен: на слабом телефоне рендер нескольких страниц подряд
     * подвешивал листание (каждый кадр — canvas 1600px + JPEG). */
    session.prefetchTimer = setTimeout(() => {
        const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 0));
        idle(() => prefetchAround(session), { timeout: 500 });
    }, 180);
}

function skipPrefetch() {
    const conn = navigator.connection;
    if (!conn) return false;
    if (conn.saveData) return true;
    return /(^|-)2g$/.test(conn.effectiveType || '');
}

async function prefetchAround(session) {
    if (session.closed || skipPrefetch()) return;
    const next = session.views[session.index + 1];
    if (!next) return;

    if (session.staticObj) {
        /* Готовые AVIF/WebP: декодируем в Image и держим ссылку в кэше,
         * чтобы при перелистывании картинка уже была готова к показу. */
        const loadView = (v) => {
            if (!v) return;
            for (const p of [v.left, v.right]) {
                if (p) {
                    preloadImage(session, staticPageUrl(session, p)).catch(() => {});
                    loadPageText(session, p).catch(() => {});
                }
            }
        };
        loadView(next);
        clearTimeout(session.prefetch2Timer);
        const next2 = session.views[session.index + 2];
        if (next2) {
            session.prefetch2Timer = setTimeout(() => {
                if (!session.closed) loadView(next2);
            }, 800);
        }
        return;
    }

    if (!session.pdf) return;
    const targets = [];
    for (const p of [next.left, next.right]) {
        if (p && !session.images.has(p) && !session.pending.has(p)) targets.push(p);
    }
    for (let i = 0; i < targets.length; i += 1) {
        if (session.closed) return;
        const p = targets[i];
        if (session.images.has(p) || session.pending.has(p)) continue;
        getPageUrl(session, p).catch(() => {});
        await delay(60);
    }
}

/* --------------------------------------------------------- вырезание страниц */

function parseRanges(text, numPages) {
    const parts = String(text || '').trim().split(/[,\s;]+/).filter(Boolean);
    if (!parts.length) throw new Error('Укажи номера страниц, например 5-16');
    const set = new Set();
    for (const part of parts) {
        const m = part.match(/^(\d+)(?:[-–—.]+(\d+))?$/);
        if (!m) throw new Error('Не понял «' + part + '». Формат: 5-16 или 5,7,9');
        let a = Number(m[1]);
        let b = m[2] ? Number(m[2]) : a;
        if (a > b) [a, b] = [b, a];
        if (a < 1 || b > numPages) throw new Error('В книге ' + numPages + ' стр., а указано ' + a + '–' + b);
        for (let p = a; p <= b; p += 1) set.add(p);
    }
    if (!set.size) throw new Error('Пустой список страниц');
    if (set.size > MAX_CUT) throw new Error('Слишком много страниц за раз: максимум ' + MAX_CUT);
    return [...set].sort((x, y) => x - y);
}

/* Собирает PDF из JPEG-страниц: один объект-картинка на страницу. */
function buildPdfFromJpegs(pages) {
    const enc = new TextEncoder();
    const chunks = [];
    let length = 0;
    const pushStr = (s) => {
        const u = enc.encode(s);
        chunks.push(u);
        length += u.length;
    };
    const pushBytes = (u) => {
        chunks.push(u);
        length += u.length;
    };
    const offsets = [];
    const n = pages.length;
    const count = 3 + n * 3;  /* 1 каталог, 2 страницы, дальше по 3 на страницу */

    const obj = (num, body) => {
        offsets[num] = length;
        pushStr(num + ' 0 obj\n' + body + '\nendobj\n');
    };

    pushStr('%PDF-1.4\n%NKSE\n');

    const kids = pages.map((_, i) => (3 + i * 3) + ' 0 R').join(' ');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [' + kids + '] /Count ' + n + ' >>');

    pages.forEach((p, i) => {
        const pageNum = 3 + i * 3;
        const contNum = pageNum + 1;
        const imgNum = pageNum + 2;
        const w = p.ptW.toFixed(2);
        const h = p.ptH.toFixed(2);
        obj(pageNum,
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h + '] ' +
            '/Resources << /XObject << /Im0 ' + imgNum + ' 0 R >> >> /Contents ' + contNum + ' 0 R >>');

        const content = 'q ' + w + ' 0 0 ' + h + ' 0 0 cm /Im0 Do Q\n';
        obj(contNum, '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream');

        offsets[imgNum] = length;
        pushStr(imgNum + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + p.pxW + ' /Height ' + p.pxH +
            ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + p.jpeg.length + ' >>\nstream\n');
        pushBytes(p.jpeg);
        pushStr('\nendstream\nendobj\n');
    });

    const xrefPos = length;
    let xref = 'xref\n0 ' + count + '\n0000000000 65535 f \n';
    for (let i = 1; i < count; i += 1) {
        xref += String(offsets[i] || 0).padStart(10, '0') + ' 00000 n \n';
    }
    xref += 'trailer\n<< /Size ' + count + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
    pushStr(xref);

    const out = new Uint8Array(length);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return new Blob([out], { type: 'application/pdf' });
}

function sanitizeFileName(name) {
    return String(name || 'kniga').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'kniga';
}

async function runCut(session) {
    if (!session || session.closed || (!session.pdf && !session.staticObj)) {
        ui.cutHint.textContent = 'Книга ещё не готова — подожди пару секунд.';
        return;
    }
    let pages;
    try {
        pages = parseRanges(ui.cutInput.value, session.numPages);
    } catch (e) {
        ui.cutHint.textContent = e.message;
        return;
    }

    const seq = ++ui.cutSeq;
    const total = pages.length;
    ui.cutGo.disabled = true;
    ui.cutHint.textContent = '';
    ui.cutProgress.hidden = false;
    ui.cutBar.style.width = '0%';
    ui.cutStatus.textContent = 'Готовим страницы…';

    try {
        const rendered = [];
        for (let i = 0; i < pages.length; i += 1) {
            if (seq !== ui.cutSeq || session.closed) return;
            ui.cutStatus.textContent = 'Страница ' + pages[i] + ' (' + (i + 1) + ' из ' + total + ')';
            const out = session.staticObj
                ? await staticPageToJpeg(session, pages[i])
                : await renderCanvasToBlob(session, pages[i], CUT_LONG, CUT_JPEG_Q);
            const jpeg = new Uint8Array(await out.blob.arrayBuffer());
            rendered.push({
                jpeg,
                pxW: 0,
                pxH: 0,
                ptW: out.ptW,
                ptH: out.ptH
            });
            /* размеры JPEG достаём из SOF-маркера */
            const dims = jpegSize(jpeg);
            rendered[rendered.length - 1].pxW = dims.width;
            rendered[rendered.length - 1].pxH = dims.height;
            ui.cutBar.style.width = Math.round((i + 1) / total * 100) + '%';
            await delay(0);
        }
        if (seq !== ui.cutSeq || session.closed) return;

        ui.cutStatus.textContent = 'Собираем PDF…';
        const pdfBlob = buildPdfFromJpegs(rendered);
        const first = pages[0];
        const last = pages[pages.length - 1];
        const range = total === 1 ? String(first) : first + '-' + last;
        const fileName = sanitizeFileName(session.book.title) + '_' + range + '.pdf';

        const url = URL.createObjectURL(pdfBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);

        ui.cutStatus.textContent = 'Готово: ' + fileName + ' (' + Math.max(1, Math.round(pdfBlob.size / 1024)) + ' КБ)';
        ui.cutGo.disabled = false;
    } catch (err) {
        if (seq !== ui.cutSeq) return;
        ui.cutStatus.textContent = 'Не удалось: ' + (err && err.message ? err.message : err);
        ui.cutGo.disabled = false;
    }
}

/* Размеры JPEG из маркера SOF0/SOF2 (для /Width /Height в PDF). */
function jpegSize(u8) {
    let i = 2;
    while (i + 9 < u8.length) {
        if (u8[i] !== 0xFF) { i += 1; continue; }
        const marker = u8[i + 1];
        if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
        const len = (u8[i + 2] << 8) | u8[i + 3];
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
            const height = (u8[i + 5] << 8) | u8[i + 6];
            const width = (u8[i + 7] << 8) | u8[i + 8];
            return { width, height };
        }
        i += 2 + len;
    }
    throw new Error('битый JPEG');
}

/* ------------------------------------------------------------ запуск/сброс */

function loadImageEl(url, cors) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        if (cors) img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('страница не загрузилась'));
        img.src = url;
    });
}

/* Страница готовой книги (WebP) → JPEG через canvas: для сборки вырезанного PDF.
 * CORS с GitHub Pages (*) позволяет читать canvas без «порчи». */
async function staticPageToJpeg(session, pageNo) {
    const url = staticPageUrl(session, pageNo);
    let img;
    try {
        img = await loadImageEl(url, true);
    } catch (e) {
        /* Если в старом кэше Service Worker лежит opaque-ответ (картинка
         * грузилась обычным <img> без CORS), CORS-запрос к тому же URL
         * упрётся в него. Пробуем уникальный URL — гарантированно мимо кэша. */
        const sep = url.indexOf('?') === -1 ? '?' : '&';
        img = await loadImageEl(url + sep + 'cb=' + Date.now(), true);
    }
    const nw = img.naturalWidth || 1191;
    const nh = img.naturalHeight || 1592;
    const k = Math.min(1, CUT_LONG / Math.max(nw, nh));
    const w = Math.max(1, Math.round(nw * k));
    const h = Math.max(1, Math.round(nh * k));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob'))), 'image/jpeg', CUT_JPEG_Q);
    });
    canvas.width = 0;
    canvas.height = 0;
    const dpi = session.staticObj.dpi || 144;
    return { blob, ptW: nw * 72 / dpi, ptH: nh * 72 / dpi };
}

function createSession(book) {
    const driveId = String(book.driveId || '').trim();
    return {
        book,
        driveId,
        url: DRIVE_URL(driveId),
        closed: false,
        started: false,
        failed: false,
        shownOnce: false,
        docError: null,
        rangeError: null,
        pdf: null,
        docPromise: null,
        task: null,
        transport: null,
        numPages: 0,
        aspect: 0.75,
        views: [],
        mode: 'single',
        forceMode: null,
        index: 0,
        seq: 0,
        images: new Map(),
        pending: new Map(),
        chunkCache: new Map(),
        chunkInflight: new Map(),
        seqPrefetch: 1,
        seqTarget: 0,
        renderChain: Promise.resolve(),
        prefetchTimer: null,
        prefetch2Timer: null,
        fallbackRetry: false,
        preloaded: new Map(),
        flip: null,
        abortController: null
    };
}

async function initDoc(session) {
    const lib = await loadPdfJs();
    if (session.closed) throw closedError();
    const length = await getContentLength(session.url);
    if (session.closed) throw closedError();
    session.transport = makeTransport(session, session.url, length);
    const task = lib.getDocument({
        range: session.transport,
        disableAutoFetch: true,
        rangeChunkSize: CHUNK
    });
    session.task = task;
    const pdf = await task.promise;
    if (session.closed) {
        try { await task.destroy(); } catch (e) {}
        throw closedError();
    }
    session.pdf = pdf;
    const page1 = await pdf.getPage(1);
    const vp = page1.getViewport({ scale: 1 });
    const aspect = vp.width / vp.height;

    const prevPages = session.numPages;
    const prevAspect = session.aspect;
    session.numPages = pdf.numPages;
    session.aspect = aspect;
    idbPut(DB_META, metaKey(session.driveId), { numPages: pdf.numPages, aspect });
    if (session.closed) throw closedError();

    return {
        changed: !session.views.length || prevPages !== pdf.numPages || Math.abs(prevAspect - aspect) > 0.015
    };
}

async function start(session) {
    if (session.started || session.closed) return;
    session.started = true;
    session.failed = false;
    session.docError = null;

    showLoading(session, 'Открываем книгу…');

    /* Быстрый путь: страницы книги заранее сконвертированы в WebP и лежат
     * на отдельном статическом хостинге (репо mypars-books). pdf.js, Drive
     * и прокси тут вообще не нужны. */
    const found = await findStatic(session);
    if (session.closed) return;
    if (found) {
        const manifest = found.manifest;
        const cleanExt = (v, d) => String(v || d).replace(/[^a-z0-9]/gi, '') || d;
        let ext = cleanExt(manifest.ext, 'webp');
        const fallback = manifest.fallback ? cleanExt(manifest.fallback, '') : '';
        let usable = true;
        if (ext === 'avif') {
            const ok = await supportsAvif();
            if (!ok) {
                /* Старый браузер без AVIF: если есть WebP — берём его,
                   иначе идём обычным путём через pdf.js. */
                if (fallback) ext = fallback;
                else usable = false;
            }
        }
        if (usable) {
            session.staticObj = {
                dir: found.dir,
                pages: Number(manifest.pages),
                ext,
                fallback,
                rev: manifest.rev != null ? String(manifest.rev) : '',
                w: Number(manifest.w) || 1000,
                h: Number(manifest.h) || 1337,
                dpi: Number(manifest.dpi) || 144,
                digits: Number(manifest.digits) || 3
            };
            session.numPages = session.staticObj.pages;
            session.aspect = session.staticObj.w / session.staticObj.h;
            session.mode = chooseMode(session);
            session.views = buildViews(session.mode, session.numPages);
            const saved = readProgress(session.driveId);
            await showView(session, findViewIndex(session.views, saved), 0);
            return;
        }
    }

    const metaPromise = idbGet(DB_META, metaKey(session.driveId));
    session.metaPromise = metaPromise;

    /* Важно: docPromise — только загрузка документа и его метаданных.
       Показ страниц ждёт docPromise, поэтому он не должен ждать showView. */
    const docPromise = initDoc(session);
    session.docPromise = docPromise;

    docPromise.then((info) => {
        if (session.closed) return;
        if (!info.changed) {
            schedulePrefetch(session);
            return;
        }
        const page = session.views.length ? firstPageOf(session.views[session.index]) : readProgress(session.driveId);
        const prevView = session.views[session.index] || null;
        session.mode = chooseMode(session);
        session.views = buildViews(session.mode, session.numPages);
        const idx = findViewIndex(session.views, page);
        const nextView = session.views[idx];
        const same = prevView && nextView &&
            prevView.left === nextView.left && prevView.right === nextView.right;

        if (!same || !session.shownOnce) {
            return showView(session, idx, 0);
        }
        session.index = idx;
        updateCounter(session);
        layoutBook(session);
        schedulePrefetch(session);
        return null;
    }).catch(async (err) => {
        if (session.closed || (err && err.closed)) return;
        session.docError = err;
        if (session.shownOnce) return;

        /* Если текущий разворот уже лежит в кэше — показываем его, даже
           когда сети нет: книга из IndexedDB читается и офлайн. */
        const meta = await session.metaPromise.catch(() => null);
        if (session.closed) return;
        const viewsNow = session.views.length
            ? session.views
            : (meta && meta.numPages ? buildViews(chooseMode(session), meta.numPages) : []);
        if (viewsNow.length) {
            const idx = findViewIndex(viewsNow, readProgress(session.driveId));
            const view = viewsNow[idx];
            const pages = [view.left, view.right].filter(Boolean);
            try {
                const blobs = await Promise.all(pages.map((p) => idbGet(DB_PAGES, pageKey(session.driveId, p))));
                if (pages.length && blobs.every(Boolean)) return;
            } catch (e) { /* нет IndexedDB — покажем ошибку */ }
        }
        fail(session, err);
    });

    const meta = await metaPromise;
    if (session.closed) return;

    if (meta && meta.numPages && meta.aspect) {
        /* Быстрый путь: страницы уже в кэше — показываем, не дожидаясь сети. */
        session.numPages = meta.numPages;
        session.aspect = meta.aspect;
        session.mode = chooseMode(session);
        session.views = buildViews(session.mode, session.numPages);
        const saved = readProgress(session.driveId);
        showView(session, findViewIndex(session.views, saved), 0);
    }
}

function fail(session, err) {
    if (session.closed || session.failed) return;
    session.failed = true;
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const text = offline ? 'Нет сети' : 'Не удалось открыть книгу';
    const reason = err && err.message ? ' (' + String(err.message).slice(0, 70) + ')' : '';
    showLoading(
        session,
        text,
        'Проверь соединение и попробуй ещё раз или открой «В Drive».' + reason
    );
    if (ui) ui.retry.hidden = false;
    if (session.transport) { try { session.transport.abort(); } catch (e) {} }
    if (session.task) { try { session.task.destroy(); } catch (e) {} }
}

/* ------------------------------------------------------------- публичный API */

export async function open(book) {
    ensureUi();
    if (current) close();
    if (ui.reader.classList.contains('is-pseudo-fs')) ui.reader.classList.remove('is-pseudo-fs');
    updateFsButton();
    const session = createSession(book);
    current = session;
    session.mode = chooseMode(session);
    await start(session);
}

export function close() {
    const session = current;
    current = null;
    if (ui && ui.reader) {
        if (fsElement() === ui.reader) {
            const ex = document.exitFullscreen || document.webkitExitFullscreen;
            if (ex) {
                try {
                    const p = ex.call(document);
                    if (p && p.catch) p.catch(() => {});
                } catch (e) {}
            }
        }
        ui.reader.classList.remove('is-pseudo-fs');
        updateFsButton();
    }
    if (session) {
        session.closed = true;
        try { finishFlipNow(session); } catch (e) {}
        clearTimeout(session.prefetchTimer);
        clearTimeout(session.prefetch2Timer);
        if (ui && ui.cutSeq) ui.cutSeq += 1;
        if (session.transport) { try { session.transport.abort(); } catch (e) {} }
        if (session.task) { try { session.task.destroy(); } catch (e) {} }
        for (const [, entry] of session.images) {
            try { URL.revokeObjectURL(entry.url); } catch (e) {}
        }
        session.images.clear();
        if (session.preloaded) session.preloaded.clear();
        if (session.textPromises) session.textPromises.clear();
        if (session.textReady) session.textReady.clear();
    }
    if (ui) {
        ui.rd.hidden = true;
        ui.cut.hidden = true;
        ui.loading.classList.remove('is-hidden');
        ui.retry.hidden = true;
        ui.imgLeft.removeAttribute('src');
        ui.imgRight.removeAttribute('src');
        delete ui.imgLeft.dataset.page;
        delete ui.imgRight.dataset.page;
        if (ui.book.getAnimations) {
            for (const a of ui.book.getAnimations()) { try { a.cancel(); } catch (e) {} }
        }
        if (ui.flip) ui.flip.hidden = true;
        if (ui.flipLeaf && ui.flipLeaf.getAnimations) {
            for (const a of ui.flipLeaf.getAnimations()) { try { a.cancel(); } catch (e) {} }
        }
        if (ui.pageInput) ui.pageInput.disabled = false;
    }
}

/* Для автотестов: собрать PDF из готовых страниц. */
export { buildPdfFromJpegs, parseRanges, buildViews, findViewIndex };
