/*
 * Библиотека - логика.
 *
 * Никаких зависимостей и сборки: файл подключается напрямую.
 * Данные книг - в books.js, добавленные вручную - в localStorage.
 */
(function () {
    'use strict';

    /* ------------------------------------------------------------- константы */

    var KEYS = {
        theme: 'library.theme',
        favorites: 'library.favorites',
        local: 'library.local',
        remote: 'library.remote',
        last: 'library.last',
        sort: 'library.sort'
    };

    var PALETTE = [168, 201, 24, 348, 263, 132, 43, 214, 300, 8];

    var collator = new Intl.Collator('ru', { sensitivity: 'base' });

    /* ------------------------------------------------------------- элементы */

    var el = {
        topbar: document.getElementById('topbar'),
        themeBtn: document.getElementById('theme-btn'),
        addBtn: document.getElementById('add-btn'),
        heroCount: document.getElementById('hero-count'),

        resume: document.getElementById('resume'),
        resumeCover: document.getElementById('resume-cover'),
        resumeTitle: document.getElementById('resume-title'),
        resumeNote: document.getElementById('resume-note'),
        resumeBtn: document.getElementById('resume-btn'),

        search: document.getElementById('search'),
        searchClear: document.getElementById('search-clear'),
        chips: document.getElementById('chips'),
        sort: document.getElementById('sort'),

        grid: document.getElementById('grid'),
        empty: document.getElementById('empty'),
        reset: document.getElementById('reset-btn'),

        reader: document.getElementById('reader'),
        readerPanel: document.querySelector('.reader-panel'),
        readerKicker: document.getElementById('reader-kicker'),
        readerTitle: document.getElementById('reader-title'),
        readerOpen: document.getElementById('reader-open'),
        readerDelete: document.getElementById('reader-delete'),
        readerClose: document.getElementById('reader-close'),
        readerLoading: document.getElementById('reader-loading'),

        dialog: document.getElementById('add-dialog'),
        form: document.getElementById('add-form'),
        addCancel: document.getElementById('add-cancel'),
        addLink: document.getElementById('add-link'),
        addLinkError: document.getElementById('add-link-error'),
        addTitle: document.getElementById('add-title'),
        addAuthor: document.getElementById('add-author'),
        addSubject: document.getElementById('add-subject'),
        addCourse: document.getElementById('add-course'),
        addExport: document.getElementById('add-export'),
        addSubmit: document.getElementById('add-submit'),
        addAuthNote: document.getElementById('add-auth-note'),
        addNoteLocal: document.getElementById('add-note-local'),
        addNoteShared: document.getElementById('add-note-shared'),

        toast: document.getElementById('toast'),
        year: document.getElementById('year')
    };

    var remoteCache = readJSON(KEYS.remote, null);
    var remoteBooks = remoteCache && Array.isArray(remoteCache.books) ? remoteCache.books : [];

    var state = {
        books: [],
        remote: remoteBooks,
        remoteModerated: !!(remoteCache && remoteCache.moderated),
        favorites: readJSON(KEYS.favorites, []),
        query: '',
        subject: 'all',
        favoritesOnly: false,
        sort: 'new',
        last: readJSON(KEYS.last, null),
        activeId: null
    };

    /* localStorage мог остаться от старой версии или быть испорчен -
       приводим данные к ожидаемому виду, чтобы интерфейс не падал. */
    if (!Array.isArray(state.favorites)) state.favorites = [];
    if (!state.last || typeof state.last !== 'object' || !state.last.id) state.last = null;

    var closeTimer = null;
    var renderFrame = null;
    var renderFallback = null;
    var toastTimer = null;
    var fitTimer = null;
    var lastFocused = null;
    var chipsKey = null;
    var gridRendered = false;
    var hashTimer = null;

    /* ------------------------------------------------------------- утилиты */

    function readJSON(key, fallback) {
        try {
            var raw = localStorage.getItem(key);
            if (!raw) return fallback;
            return JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function writeJSON(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            return false;
        }
    }

    function store(key, value) {
        try {
            localStorage.setItem(key, String(value));
        } catch (e) { /* приватный режим - просто не запоминаем */ }
    }

    function plural(n, one, few, many) {
        var tail = n % 100;
        var last = n % 10;
        if (tail > 10 && tail < 20) return many;
        if (last === 1) return one;
        if (last >= 2 && last <= 4) return few;
        return many;
    }

    function hueFor(text) {
        var hash = 0;
        var value = String(text || '');
        for (var i = 0; i < value.length; i++) {
            hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
        }
        return PALETTE[hash % PALETTE.length];
    }

    function driveIdFrom(input) {
        var text = String(input || '').trim();
        if (!text) return '';
        if (/^[a-zA-Z0-9_-]{20,}$/.test(text)) return text;
        var patterns = [
            /\/file\/d\/([a-zA-Z0-9_-]+)/,
            /[?&]id=([a-zA-Z0-9_-]+)/,
            /\/document\/d\/([a-zA-Z0-9_-]+)/
        ];
        for (var i = 0; i < patterns.length; i++) {
            var match = text.match(patterns[i]);
            if (match) return match[1];
        }
        return '';
    }

    function previewUrl(id) {
        return 'https://drive.google.com/file/d/' + id + '/preview';
    }

    function viewUrl(id) {
        return 'https://drive.google.com/file/d/' + id + '/view';
    }

    /* ------------------------------------------------------------- общая библиотека */

    function apiUrl() {
        return String(window.LIBRARY_API || '').trim();
    }

    function isShared() {
        return !!apiUrl();
    }

    /* Сессия доски пожеланий хранится в localStorage этого же origin. */
    function authToken() {
        try {
            var raw = localStorage.getItem('nkse-session');
            if (!raw) return '';
            if (raw.charAt(0) === '{') {
                var data = JSON.parse(raw);
                return String((data && data.t) || '');
            }
            return raw;
        } catch (e) {
            return '';
        }
    }

    function bookTextOk(value, max) {
        var text = String(value || '').trim();
        if (!text) return true;
        if (max && text.length > max) return false;
        if (!/^[A-Za-zА-Яа-яЁёІіЇїЄєҐґ0-9 .,:;!?'"()\-–—\/&+№«»]+$/.test(text)) return false;
        if (/(бля|хуй|хуе|пизд|ебан|еба|сука|мудак|мудил|мразь|тварь|нацист|фашист|казино|casino|крипт|crypto|промокод|ставк[аи]|заработ|порн|porn|viagra|скачать|бесплатн|взлом|хакер|ддос|ddos|sql|инъекц|exploit|http|www\.|t\.me)/i.test(text)) return false;
        return true;
    }

    function apiGetUrl(action) {
        var api = apiUrl();
        return api + (api.indexOf('?') === -1 ? '?' : '&') + 'action=' + encodeURIComponent(action);
    }

    function fetchWithTimeout(url, options, ms) {
        if (typeof AbortController === 'undefined') return fetch(url, options);

        var controller = new AbortController();
        var timer = setTimeout(function () {
            controller.abort();
        }, ms || 15000);

        return fetch(url, Object.assign({}, options || {}, { signal: controller.signal }))
            .then(function (response) {
                clearTimeout(timer);
                return response;
            }, function (error) {
                clearTimeout(timer);
                throw error;
            });
    }

    /* JSONP работает даже там, где Google не отдаёт CORS-заголовки. */
    function jsonp(url, ms) {
        return new Promise(function (resolve, reject) {
            var name = 'libCb' + Math.random().toString(36).slice(2);
            var script = document.createElement('script');
            var timer = setTimeout(function () {
                cleanup();
                reject(new Error('timeout'));
            }, ms || 15000);

            function cleanup() {
                clearTimeout(timer);
                try {
                    delete window[name];
                } catch (e) {
                    window[name] = undefined;
                }
                if (script.parentNode) script.parentNode.removeChild(script);
            }

            window[name] = function (data) {
                cleanup();
                resolve(data);
            };

            script.onerror = function () {
                cleanup();
                reject(new Error('jsonp'));
            };

            script.src = url + (url.indexOf('?') === -1 ? '?' : '&') +
                'callback=' + encodeURIComponent(name) + '&_=' + Date.now();
            document.head.appendChild(script);
        });
    }

    function getRemoteBooks(timeout) {
        if (!isShared()) return Promise.resolve(null);

        var url = apiGetUrl('list');
        var ms = timeout || 15000;

        return jsonp(url, ms).catch(function () {
            return fetchWithTimeout(url, { method: 'GET', redirect: 'follow' }, ms)
                .then(function (response) {
                    if (!response.ok) throw new Error('HTTP ' + response.status);
                    return response.json();
                });
        });
    }

    function writeRemoteCache() {
        writeJSON(KEYS.remote, {
            books: state.remote,
            moderated: state.remoteModerated
        });
    }

    function refreshRemote() {
        if (!isShared()) return Promise.resolve();

        return getRemoteBooks(8000).then(function (data) {
            if (!data || data.ok !== true || !Array.isArray(data.books)) return;

            var listChanged = JSON.stringify(data.books) !== JSON.stringify(state.remote);
            var moderatedChanged = (data.moderated === true) !== state.remoteModerated;
            if (!listChanged && !moderatedChanged) return;

            state.remote = data.books;
            state.remoteModerated = data.moderated === true;
            writeRemoteCache();

            if (listChanged) {
                loadBooks();
                render();
            } else {
                syncAddUi();
            }
        }).catch(function () {
            /* Нет сети - остаются книги из последнего удачного ответа. */
        });
    }

    /*
     * Статический снимок общего списка (books.json обновляет CI).
     * Нужен только на первом визите, когда localStorage-кэша ещё нет:
     * Apps Script отвечает секундами, а этот файл - за десятки миллисекунд.
     */
    function loadBooksSnapshot() {
        return fetchWithTimeout('books.json', { method: 'GET' }, 3000)
            .then(function (response) {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.json();
            })
            .then(function (data) {
                if (!data || data.ok !== true || !Array.isArray(data.books)) return false;
                state.remote = data.books;
                state.remoteModerated = data.moderated === true;
                writeRemoteCache();
                loadBooks();
                render();
                syncAddUi();
                if (!state.activeId) openFromHash();
                return true;
            })
            .catch(function () {
                /* Нет снимка - как раньше: живой список подтянется в фоне. */
                return false;
            });
    }

    function postRemote(book) {
        var api = apiUrl();
        var body = JSON.stringify({
            title: book.title,
            author: book.author,
            subject: book.subject,
            course: book.course,
            driveId: book.driveId,
            token: authToken(),
            website: ''
        });

        var options = {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: body,
            redirect: 'follow'
        };

        return fetchWithTimeout(api, options, 20000).then(function (response) {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
        }).then(function (data) {
            if (!data || data.ok !== true) {
                var error = new Error(data && data.error ? data.error : 'server');
                error.reason = data && data.error ? data.error : 'server';
                error.fatal = true;
                throw error;
            }
            return data;
        }).catch(function (error) {
            if (error && error.fatal) throw error;

            /*
             * Браузер не дал прочитать ответ (CORS) - отправляем ещё раз
             * «слепым» запросом. Дубля не будет: сервер проверяет driveId
             * и возвращает уже существующую книгу.
             */
            return fetch(api, Object.assign({ mode: 'no-cors' }, options)).then(function () {
                return { ok: true, unknown: true };
            });
        });
    }

    function formatDay(timestamp) {
        var date = new Date(timestamp);
        if (isNaN(date.getTime())) return '';
        return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
    }

    function toast(message) {
        el.toast.textContent = message;
        el.toast.classList.add('is-visible');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            el.toast.classList.remove('is-visible');
        }, 2800);
    }

    function setHash(value) {
        if (!window.history || !history.replaceState) return;
        try {
            history.replaceState(null, '', value);
        } catch (e) { /* file:// или запрет на изменение истории */ }
    }

    /* ------------------------------------------------------------- данные */

    function normalize(book, index) {
        var driveId = driveIdFrom(book.driveId || book.link || '');
        if (!driveId) return null;

        var title = String(book.title || '').trim() || 'Без названия';
        var subject = String(book.subject || '').trim() || 'Без предмета';
        var author = String(book.author || '').trim();
        var course = String(book.course || '').trim();
        var subtitle = String(book.subtitle || '').trim();
        var added = book.added || '';

        return {
            id: String(book.id || 'book-' + driveId),
            title: title,
            subtitle: subtitle,
            author: author,
            subject: subject,
            course: course,
            driveId: driveId,
            added: added,
            addedTime: Date.parse(added) || 0,
            local: !!book.local,
            remote: !!book.remote,
            order: index
        };
    }

    function loadBooks() {
        var source = Array.isArray(window.BOOKS) ? window.BOOKS : [];
        var remote = Array.isArray(state.remote) ? state.remote : [];
        var locals = readJSON(KEYS.local, []);
        if (!Array.isArray(locals)) locals = [];

        var seen = Object.create(null);
        var list = [];
        var combined = source.map(function (book) {
            return Object.assign({ local: false, remote: false }, book);
        }).concat(remote.map(function (book) {
            return Object.assign({ local: false, remote: true }, book);
        })).concat(locals.map(function (book) {
            return Object.assign({ local: true, remote: false }, book);
        }));

        combined.forEach(function (book, index) {
            var normalized = normalize(book, index);
            if (!normalized || seen[normalized.driveId]) return;
            seen[normalized.driveId] = true;
            list.push(normalized);
        });

        state.books = list;
    }

    function findBook(id) {
        for (var i = 0; i < state.books.length; i++) {
            if (state.books[i].id === id) return state.books[i];
        }
        return null;
    }

    function isFavorite(id) {
        return state.favorites.indexOf(id) !== -1;
    }

    function toggleFavorite(id) {
        var index = state.favorites.indexOf(id);
        if (index === -1) {
            state.favorites.push(id);
        } else {
            state.favorites.splice(index, 1);
        }
        writeJSON(KEYS.favorites, state.favorites);
        scheduleRender();
    }

    /* ------------------------------------------------------------- сортировка */

    function compare(a, b) {
        if (state.sort === 'title') {
            return collator.compare(a.title, b.title) || collator.compare(a.author, b.author);
        }
        if (state.sort === 'author') {
            return collator.compare(a.author, b.author) || collator.compare(a.title, b.title);
        }
        return (b.addedTime - a.addedTime) ||
            collator.compare(a.title, b.title) ||
            (a.order - b.order);
    }

    function visibleBooks() {
        var query = state.query.trim().toLowerCase();
        var list = state.books.filter(function (book) {
            if (state.favoritesOnly && !isFavorite(book.id)) return false;
            if (state.subject !== 'all' && book.subject !== state.subject) return false;
            if (!query) return true;
            var haystack = [book.title, book.subtitle, book.author, book.subject, book.course]
                .join(' ')
                .toLowerCase();
            return haystack.indexOf(query) !== -1;
        });
        return list.sort(compare);
    }

    /* ------------------------------------------------------------- отрисовка */

    function scheduleRender() {
        if (renderFrame) return;
        renderFrame = requestAnimationFrame(function () {
            renderFrame = null;
            clearTimeout(renderFallback);
            renderFallback = null;
            render();
        });

        /* В фоновой или перекрытой вкладке requestAnimationFrame может
           не сработать вовсе. Без страховки интерфейс замирает навсегда. */
        renderFallback = setTimeout(function () {
            if (!renderFrame) return;
            cancelAnimationFrame(renderFrame);
            renderFrame = null;
            renderFallback = null;
            render();
        }, 200);
    }

    function render() {
        renderChips();
        renderGrid();
        renderHeroCount();
        renderResume();
        renderSearchClear();
    }

    function renderHeroCount() {
        var total = state.books.length;
        if (!total) {
            el.heroCount.textContent = 'Пока пусто - добавь первую книгу';
            return;
        }
        var subjects = Object.create(null);
        var subjectsCount = 0;
        state.books.forEach(function (book) {
            if (!subjects[book.subject]) {
                subjects[book.subject] = true;
                subjectsCount++;
            }
        });
        el.heroCount.textContent = total + ' ' + plural(total, 'книга', 'книги', 'книг') +
            ' · ' + subjectsCount + ' ' + plural(subjectsCount, 'предмет', 'предмета', 'предметов');
    }

    function renderSearchClear() {
        el.searchClear.hidden = !state.query;
    }

    function makeChip(label, value, options) {
        options = options || {};
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'chip' + (options.fav ? ' chip-fav' : '');
        button.dataset.value = value;
        button.setAttribute('aria-pressed', 'false');

        if (options.fav) {
            button.appendChild(heartIcon());
        }

        var text = document.createElement('span');
        text.textContent = label;
        button.appendChild(text);

        button.addEventListener('click', options.onClick);
        return button;
    }

    function renderChips() {
        var subjects = Object.create(null);
        var list = [];
        state.books.forEach(function (book) {
            if (!subjects[book.subject]) {
                subjects[book.subject] = true;
                list.push(book.subject);
            }
        });
        list.sort(collator.compare);

        if (state.subject !== 'all' && !subjects[state.subject]) {
            state.subject = 'all';
        }

        var key = list.join('\u0001');
        if (key !== chipsKey) {
            chipsKey = key;
            el.chips.textContent = '';

            el.chips.appendChild(makeChip('Все', 'all', {
                onClick: function () {
                    state.subject = 'all';
                    render();
                }
            }));

            list.forEach(function (subject) {
                el.chips.appendChild(makeChip(subject, subject, {
                    onClick: function () {
                        state.subject = state.subject === subject ? 'all' : subject;
                        render();
                    }
                }));
            });

            el.chips.appendChild(makeChip('Избранное', 'fav', {
                fav: true,
                onClick: function () {
                    state.favoritesOnly = !state.favoritesOnly;
                    render();
                }
            }));
        }

        Array.prototype.forEach.call(el.chips.children, function (chip) {
            var value = chip.dataset.value;
            var pressed = value === 'fav' ? state.favoritesOnly : state.subject === value;
            chip.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        });
    }

    function heartIcon() {
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.9');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M12 20.3 4.6 13a4.8 4.8 0 0 1 6.8-6.8l.6.6.6-.6A4.8 4.8 0 0 1 19.4 13z');
        svg.appendChild(path);
        return svg;
    }

    var measureCtx = null;

    function textWidth(text, style) {
        if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
        measureCtx.font = style.fontStyle + ' ' + style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
        return measureCtx.measureText(text).width;
    }

    /*
     * Названия вроде "Обществознание" не влезают в узкую обложку и
     * переносятся по буквам. Уменьшаем кегль ровно настолько, чтобы
     * самое длинное слово поместилось целиком.
     */
    function fitCoverTitles() {
        var titles = el.grid.querySelectorAll('.cover-title');
        Array.prototype.forEach.call(titles, function (node) {
            node.style.fontSize = '';
            var style = getComputedStyle(node);
            var available = node.clientWidth;
            if (!available) return;

            var widest = 0;
            (node.textContent || '').split(/\s+/).forEach(function (word) {
                widest = Math.max(widest, textWidth(word, style));
            });
            if (!widest || widest <= available) return;

            var size = parseFloat(style.fontSize);
            node.style.fontSize = Math.max(11, Math.floor(size * (available - 2) / widest)) + 'px';
        });
    }

    function renderGrid() {
        var books = visibleBooks();
        var fragment = document.createDocumentFragment();
        var instant = gridRendered;

        books.forEach(function (book, index) {
            fragment.appendChild(bookCard(book, index, instant));
        });

        el.grid.textContent = '';
        el.grid.appendChild(fragment);

        fitCoverTitles();

        el.empty.hidden = books.length > 0 || state.books.length === 0;
        el.grid.hidden = books.length === 0;

        if (instant) {
            return;
        }

        gridRendered = true;

        var cards = el.grid.querySelectorAll('.book');
        var reveal = function () {
            for (var i = 0; i < cards.length; i++) {
                cards[i].classList.add('is-in');
            }
        };
        requestAnimationFrame(function () {
            requestAnimationFrame(reveal);
        });
        setTimeout(reveal, 600);
    }

    function bookCard(book, index, instant) {
        var card = document.createElement('article');
        card.className = 'book';
        card.style.setProperty('--i', String(Math.min(index, 10)));
        card.dataset.id = book.id;
        if (instant) card.classList.add('is-in');

        var cover = document.createElement('button');
        cover.type = 'button';
        cover.className = 'book-cover';
        cover.style.setProperty('--h', String(hueFor(book.subject)));
        cover.setAttribute('aria-label', 'Открыть «' + book.title + '»');

        var shine = document.createElement('span');
        shine.className = 'cover-shine';
        shine.setAttribute('aria-hidden', 'true');
        cover.appendChild(shine);

        var top = document.createElement('span');
        top.className = 'cover-top';
        var subject = document.createElement('span');
        subject.className = 'cover-subject';
        subject.textContent = book.subject;
        top.appendChild(subject);
        cover.appendChild(top);

        var title = document.createElement('span');
        title.className = 'cover-title';
        title.textContent = book.title;
        cover.appendChild(title);

        var bottom = document.createElement('span');
        bottom.className = 'cover-bottom';
        var author = document.createElement('span');
        author.className = 'cover-author';
        author.textContent = book.author || ' ';
        bottom.appendChild(author);
        cover.appendChild(bottom);

        cover.addEventListener('click', function () {
            openReader(book.id, cover);
        });

        var meta = document.createElement('div');
        meta.className = 'book-meta';

        var line = document.createElement('div');
        line.className = 'book-line';

        var heading = document.createElement('h3');
        heading.className = 'book-title';
        var titleButton = document.createElement('button');
        titleButton.type = 'button';
        titleButton.textContent = book.title;
        titleButton.addEventListener('click', function () {
            openReader(book.id, titleButton);
        });
        heading.appendChild(titleButton);

        var fav = document.createElement('button');
        fav.type = 'button';
        fav.className = 'fav';
        fav.setAttribute('aria-pressed', isFavorite(book.id) ? 'true' : 'false');
        fav.setAttribute('aria-label', (isFavorite(book.id) ? 'Убрать из избранного: ' : 'В избранное: ') + book.title);
        fav.title = 'В избранное';
        fav.appendChild(heartIcon());
        fav.addEventListener('click', function () {
            toggleFavorite(book.id);
        });

        line.appendChild(heading);
        line.appendChild(fav);
        meta.appendChild(line);

        var sub = document.createElement('p');
        sub.className = 'book-sub';
        var details = [book.author, book.course].filter(Boolean).join(' · ');
        sub.textContent = details || book.subtitle || '';
        meta.appendChild(sub);

        var tags = document.createElement('div');
        tags.className = 'book-tags';

        var subjectTag = document.createElement('span');
        subjectTag.className = 'book-tag';
        subjectTag.textContent = book.subject;
        tags.appendChild(subjectTag);

        if (book.subtitle && book.subtitle !== book.course) {
            var subtitleTag = document.createElement('span');
            subtitleTag.className = 'book-tag';
            subtitleTag.textContent = book.subtitle;
            tags.appendChild(subtitleTag);
        }

        if (book.local) {
            var localTag = document.createElement('span');
            localTag.className = 'book-tag is-local';
            localTag.textContent = 'Добавлено';
            tags.appendChild(localTag);
        }

        meta.appendChild(tags);
        card.appendChild(cover);
        card.appendChild(meta);
        return card;
    }

    function renderResume() {
        var last = state.last;
        var book = last && last.id ? findBook(last.id) : null;
        if (!book) {
            el.resume.hidden = true;
            return;
        }
        el.resume.hidden = false;
        el.resumeCover.style.setProperty('--h', String(hueFor(book.subject)));
        el.resumeTitle.textContent = book.title;
        var when = last.at ? formatDay(last.at) : '';
        el.resumeNote.textContent = when ? 'Открыта ' + when : book.subject;
        el.resumeBtn.onclick = function () {
            openReader(book.id, el.resumeBtn);
        };
    }

    /* ------------------------------------------------------------- читалка */

    /* Книжная читалка (pdf.js) лежит отдельным модулем и грузится только
       при первом открытии книги - сама страница библиотеки без неё легче. */
    var readerModule = null;
    function loadReaderModule() {
        if (!readerModule) {
            readerModule = import('./reader.js?v=14').catch(function (err) {
                readerModule = null;
                throw err;
            });
        }
        return readerModule;
    }

    function openReader(id, trigger) {
        var book = findBook(id);
        if (!book) return;

        /* Если читалка ещё закрывается - отменяем таймер, иначе он
           спрячет панель уже после повторного открытия. */
        clearTimeout(closeTimer);
        closeTimer = null;

        state.activeId = book.id;
        lastFocused = trigger || document.activeElement;

        el.readerKicker.textContent = [book.subject, book.course].filter(Boolean).join(' · ');
        el.readerTitle.textContent = book.title;
        el.readerOpen.href = viewUrl(book.driveId);
        el.readerDelete.hidden = !book.local;

        el.readerLoading.classList.remove('is-hidden');

        el.reader.hidden = false;
        document.body.classList.add('no-scroll');

        requestAnimationFrame(function () {
            el.reader.classList.add('is-open');
        });

        setHash('#book=' + encodeURIComponent(book.id));

        state.last = { id: book.id, at: Date.now() };
        writeJSON(KEYS.last, state.last);

        var opened = book.id;
        loadReaderModule().then(function (mod) {
            if (state.activeId !== opened) return;
            return mod.open(book);
        }).catch(function () {
            if (state.activeId !== opened) return;
            var text = document.getElementById('reader-loading-text');
            var note = document.getElementById('reader-loading-note');
            if (text) text.textContent = 'Не удалось открыть читалку';
            if (note) note.textContent = 'Обнови страницу или открой книгу «В Drive».';
        });

        setTimeout(function () {
            if (!el.reader.hidden) el.readerClose.focus();
        }, 60);
    }

    function closeReader() {
        if (el.reader.hidden) return;

        el.reader.classList.remove('is-open');
        document.body.classList.remove('no-scroll');
        state.activeId = null;

        setHash(window.location.pathname + window.location.search);

        if (readerModule) {
            readerModule.then(function (mod) { mod.close(); }).catch(function () {});
        }

        closeTimer = setTimeout(function () {
            el.reader.hidden = true;
            el.readerLoading.classList.remove('is-hidden');
            closeTimer = null;
        }, 520);

        if (lastFocused && document.contains(lastFocused)) {
            lastFocused.focus();
        } else {
            el.readerClose.blur();
        }

        scheduleRender();
    }

    el.readerClose.addEventListener('click', closeReader);

    el.reader.querySelector('[data-close]').addEventListener('click', closeReader);

    el.readerDelete.addEventListener('click', function () {
        var book = findBook(state.activeId);
        if (!book || !book.local) return;
        if (!window.confirm('Удалить «' + book.title + '» из библиотеки?')) return;

        var locals = readJSON(KEYS.local, []);
        if (!Array.isArray(locals)) locals = [];
        locals = locals.filter(function (item) {
            return driveIdFrom(item.driveId || item.link || '') !== book.driveId;
        });
        writeJSON(KEYS.local, locals);

        closeReader();
        loadBooks();
        scheduleRender();
        toast('Книга удалена');
    });

    /* ------------------------------------------------------------- поиск */

    el.search.addEventListener('input', function () {
        state.query = el.search.value;
        scheduleRender();
    });

    el.searchClear.addEventListener('click', function () {
        el.search.value = '';
        state.query = '';
        el.search.focus();
        scheduleRender();
    });

    el.sort.addEventListener('change', function () {
        state.sort = el.sort.value;
        store(KEYS.sort, state.sort);
        scheduleRender();
    });

    el.reset.addEventListener('click', function () {
        state.query = '';
        state.subject = 'all';
        state.favoritesOnly = false;
        el.search.value = '';
        render();
        el.search.focus();
    });

    /* ------------------------------------------------------------- тема */

    /* Общий ключ темы на меню, библиотеку и доску пожеланий. */
    var THEME_KEY = 'nkse-theme';

    function currentTheme() {
        return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    }

    function readTheme() {
        try {
            var value = localStorage.getItem(THEME_KEY);
            if (value !== 'dark' && value !== 'light') value = localStorage.getItem(KEYS.theme);
            return value === 'light' ? 'light' : 'dark';
        } catch (e) {
            return currentTheme();
        }
    }

    function applyTheme(theme, remember) {
        document.documentElement.setAttribute('data-theme', theme);
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', theme === 'dark' ? '#08080a' : '#e9e5dd');
        if (remember) {
            store(THEME_KEY, theme);
            store(KEYS.theme, theme);   /* старый ключ - для закэшированных версий */
        }
    }

    el.themeBtn.addEventListener('click', function () {
        var next = currentTheme() === 'dark' ? 'light' : 'dark';
        applyTheme(next, true);
    });

    /* Другая открытая вкладка переключается сразу, без перезагрузки. */
    window.addEventListener('storage', function (event) {
        if (event.key === THEME_KEY || event.key === KEYS.theme) {
            var next = readTheme();
            if (next !== currentTheme()) applyTheme(next, false);
        }
    });

    /* ------------------------------------------------------------- добавление */

    function syncAddUi() {
        var shared = isShared();
        el.addNoteLocal.hidden = shared;
        el.addNoteShared.hidden = !shared;
        el.addSubmit.textContent = shared ? 'Опубликовать' : 'Добавить';

        el.addAuthNote.hidden = !(shared && !authToken());
        if (shared) {
            el.addNoteShared.textContent = state.remoteModerated
                ? 'Ссылка должна быть открыта по принципу «Все, у кого есть ссылка». Книга появится после проверки.'
                : 'Ссылка должна быть открыта по принципу «Все, у кого есть ссылка». Книга сразу появится у всех, кто откроет библиотеку.';
        }
    }

    function setSubmitting(busy) {
        el.addSubmit.disabled = busy;
        el.addSubmit.textContent = busy
            ? 'Публикуем…'
            : (isShared() ? 'Опубликовать' : 'Добавить');
    }

    function openDialog() {
        if (typeof el.dialog.showModal === 'function') {
            el.dialog.showModal();
        } else {
            el.dialog.setAttribute('open', '');
        }
        el.addLinkError.hidden = true;
        el.addLink.classList.remove('is-invalid');
        el.addTitle.classList.remove('is-invalid');
        el.addAuthor.classList.remove('is-invalid');
        el.addSubject.classList.remove('is-invalid');
        el.addCourse.classList.remove('is-invalid');
        /* Служебная кнопка для ручной правки сайта - на общей библиотеке её не показываем. */
        el.addExport.hidden = isShared() || !hasLocalBooks();
        el.addAuthNote.hidden = !(isShared() && !authToken());
        setSubmitting(false);
        syncAddUi();
        setTimeout(function () {
            el.addLink.focus();
        }, 50);
    }

    function closeDialog() {
        if (typeof el.dialog.close === 'function') {
            el.dialog.close();
        } else {
            el.dialog.removeAttribute('open');
        }
    }

    function hasLocalBooks() {
        return state.books.some(function (book) {
            return book.local;
        });
    }

    el.addBtn.addEventListener('click', openDialog);
    el.addCancel.addEventListener('click', closeDialog);

    el.dialog.addEventListener('click', function (event) {
        if (event.target === el.dialog) closeDialog();
    });

    el.addLink.addEventListener('input', function () {
        el.addLinkError.hidden = true;
        el.addLink.classList.remove('is-invalid');
    });

    [el.addTitle, el.addAuthor, el.addSubject, el.addCourse].forEach(function (input) {
        input.addEventListener('input', function () {
            input.classList.remove('is-invalid');
        });
    });

    function finishRemote(data) {
        setSubmitting(false);

        if (!data || data.ignored) {
            closeDialog();
            el.form.reset();
            toast('Не удалось добавить книгу — попробуй ещё раз');
            return;
        }

        if (data.duplicate) {
            closeDialog();
            el.form.reset();
            toast('Эта книга уже есть в библиотеке');
            refreshRemote();
            return;
        }

        if (data.pending) {
            closeDialog();
            el.form.reset();
            toast('Книга отправлена — появится после проверки');
            return;
        }

        if (data.book) {
            var exists = state.remote.some(function (item) {
                return item.driveId === data.book.driveId;
            });
            if (!exists) state.remote.push(data.book);
            state.remoteModerated = data.moderated === true;
            writeRemoteCache();
            loadBooks();
            render();
        }

        closeDialog();
        el.form.reset();

        if (data.unknown) {
            toast(state.remoteModerated
                ? 'Книга отправлена — появится после проверки'
                : 'Книга отправлена — проверь через пару секунд');
            setTimeout(refreshRemote, 2500);
            return;
        }

        toast('Книга опубликована для всех');
    }

    function submitRemote(book) {
        setSubmitting(true);
        postRemote(book).then(finishRemote).catch(function (error) {
            setSubmitting(false);
            if (error && error.reason === 'too_many') {
                toast('Сегодня лимит добавлений исчерпан — попробуй завтра');
                return;
            }
            if (error && error.reason === 'no_session') {
                el.addAuthNote.hidden = false;
                toast('Войди, чтобы добавить книгу');
                return;
            }
            if (error && error.reason === 'bad_book_text') {
                toast('Недопустимые символы или слова — проверь поля книги');
                return;
            }
            toast('Не удалось отправить. Проверь интернет и попробуй ещё раз');
        });
    }

    function submitLocal(book) {
        book.id = 'local-' + Date.now().toString(36);
        book.local = true;

        var locals = readJSON(KEYS.local, []);
        if (!Array.isArray(locals)) locals = [];
        locals.push(book);
        if (!writeJSON(KEYS.local, locals)) {
            toast('Браузер не дал сохранить книгу');
            return;
        }

        loadBooks();
        render();
        closeDialog();
        el.form.reset();
        el.addExport.hidden = isShared();
        toast('Книга добавлена');
    }

    el.form.addEventListener('submit', function (event) {
        event.preventDefault();

        var driveId = driveIdFrom(el.addLink.value);
        if (!driveId) {
            el.addLinkError.hidden = false;
            el.addLink.classList.add('is-invalid');
            el.addLink.focus();
            return;
        }

        if (state.books.some(function (item) { return item.driveId === driveId; })) {
            toast('Эта книга уже есть в библиотеке');
            el.addLink.focus();
            return;
        }

        var title = el.addTitle.value.trim();
        if (!title) {
            el.addTitle.classList.add('is-invalid');
            el.addTitle.focus();
            return;
        }

        var titleValue = el.addTitle.value;
        var authorValue = el.addAuthor.value;
        var subjectValue = el.addSubject.value;
        var courseValue = el.addCourse.value;
        var badField = null;
        if (!bookTextOk(titleValue, 160)) badField = el.addTitle;
        else if (!bookTextOk(authorValue, 160)) badField = el.addAuthor;
        else if (!bookTextOk(subjectValue, 80)) badField = el.addSubject;
        else if (!bookTextOk(courseValue, 60)) badField = el.addCourse;

        if (badField) {
            badField.classList.add('is-invalid');
            badField.focus();
            toast('Недопустимые символы или слова — проверь поля книги');
            return;
        }

        var book = {
            title: title,
            author: authorValue.trim(),
            subject: subjectValue.trim() || 'Без предмета',
            course: courseValue.trim(),
            driveId: driveId,
            added: new Date().toISOString().slice(0, 10)
        };

        if (isShared()) {
            if (!authToken()) {
                el.addAuthNote.hidden = false;
                toast('Войди, чтобы добавить книгу');
                var authLink = el.addAuthNote.querySelector('a');
                if (el.addAuthNote.scrollIntoView) {
                    el.addAuthNote.scrollIntoView({ block: 'center', behavior: 'smooth' });
                }
                if (authLink) authLink.focus();
                return;
            }
            submitRemote(book);
        } else {
            submitLocal(book);
        }
    });

    el.addExport.addEventListener('click', function () {
        var locals = state.books.filter(function (book) {
            return book.local;
        });
        if (!locals.length) {
            toast('Пока нечего экспортировать');
            return;
        }

        var lines = locals.map(function (book) {
            return '    {\n' +
                '        title: ' + JSON.stringify(book.title) + ',\n' +
                '        author: ' + JSON.stringify(book.author) + ',\n' +
                '        subject: ' + JSON.stringify(book.subject) + ',\n' +
                '        course: ' + JSON.stringify(book.course) + ',\n' +
                '        driveId: ' + JSON.stringify(book.driveId) + ',\n' +
                '        added: ' + JSON.stringify(book.added) + '\n' +
                '    }';
        });

        var code = '/* Вставить в books.js внутрь массива BOOKS */\n' + lines.join(',\n');
        copyText(code).then(function (ok) {
            toast(ok ? 'Код скопирован' : 'Не удалось скопировать');
        });
    });

    function copyText(text) {
        if (navigator.clipboard && window.isSecureContext) {
            return navigator.clipboard.writeText(text).then(function () {
                return true;
            }).catch(function () {
                return legacyCopy(text);
            });
        }
        return Promise.resolve(legacyCopy(text));
    }

    function legacyCopy(text) {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        document.body.appendChild(area);
        area.select();
        var ok = false;
        try {
            ok = document.execCommand('copy');
        } catch (e) {
            ok = false;
        }
        document.body.removeChild(area);
        return ok;
    }

    /* ------------------------------------------------------------- клавиши */

    function isTyping(target) {
        if (!target) return false;
        var tag = target.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    }

    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') {
            if (el.dialog.open) return;
            if (!el.reader.hidden) {
                event.preventDefault();
                if (readerModule) {
                    readerModule.then(function (mod) {
                        if (mod.isFullscreen && mod.isFullscreen()) {
                            mod.exitFullscreen();
                            return;
                        }
                        closeReader();
                    }).catch(function () { closeReader(); });
                    return;
                }
                if (document.fullscreenElement || document.webkitFullscreenElement) return;
                closeReader();
            }
            return;
        }

        if (event.key === '/' && !isTyping(event.target) && el.dialog.open === false) {
            event.preventDefault();
            el.search.focus();
            el.search.select();
            return;
        }

        if (event.key === 'Tab' && !el.reader.hidden) {
            var focusables = Array.prototype.filter.call(
                el.readerPanel.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'),
                function (node) {
                    return node.offsetParent !== null || node.tagName === 'IFRAME';
                }
            );
            if (!focusables.length) return;

            var first = focusables[0];
            var last = focusables[focusables.length - 1];

            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        }
    });

    /* ------------------------------------------------------------- прокрутка */

    var scrollTick = false;
    window.addEventListener('scroll', function () {
        if (scrollTick) return;
        scrollTick = true;
        requestAnimationFrame(function () {
            scrollTick = false;
            if (!el.topbar) return;
            el.topbar.classList.toggle('is-scrolled', window.scrollY > 8);
        });
    }, { passive: true });

    window.addEventListener('resize', function () {
        clearTimeout(fitTimer);
        fitTimer = setTimeout(fitCoverTitles, 160);
    });

    /* ------------------------------------------------------------- старт */

    function restoreSort() {
        var saved = null;
        try {
            saved = localStorage.getItem(KEYS.sort);
        } catch (e) { /* ignore */ }
        var allowed = ['new', 'title', 'author'];
        state.sort = allowed.indexOf(saved) !== -1 ? saved : 'new';
        el.sort.value = state.sort;
    }

    function openFromHash() {
        var match = window.location.hash.match(/^#book=(.+)$/);
        if (!match) return;
        var id = decodeURIComponent(match[1]);
        if (!findBook(id)) return;
        clearTimeout(hashTimer);
        hashTimer = setTimeout(function () {
            if (state.activeId) return;
            openReader(id, el.search);
        }, 220);
    }

    function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return;
        if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
        window.addEventListener('load', function () {
            navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(function () { /* офлайн-кэш не критичен */ });
        });
    }

    /*
     * Живой список Apps Script отвечает 1-3 секунды и больше. Вызываем его
     * только после загрузки страницы и в простое - первый кадр уже на экране,
     * список к этому моменту показан из кэша или снимка books.json.
     */
    function scheduleRemoteRefresh() {
        if (!isShared()) return;

        function run() {
            refreshRemote().then(function () {
                syncAddUi();
                if (!state.activeId) openFromHash();
            });
        }

        function idle() {
            if (typeof window.requestIdleCallback === 'function') {
                window.requestIdleCallback(run, { timeout: 2000 });
            } else {
                setTimeout(run, 0);
            }
        }

        if (document.readyState === 'complete') {
            setTimeout(idle, 0);
        } else {
            window.addEventListener('load', idle, { once: true });
        }
    }

    function init() {
        el.year.textContent = String(new Date().getFullYear());
        restoreSort();
        loadBooks();
        render();
        syncAddUi();
        openFromHash();
        registerServiceWorker();

        /* Первый кадр уже нарисован. Без кэша сразу тянем статический снимок
           (десятки миллисекунд), живой Apps Script - позже, в простое. */
        var snapshot = state.remote.length ? Promise.resolve(false) : loadBooksSnapshot();
        snapshot.then(scheduleRemoteRefresh);
    }

    init();
})();
