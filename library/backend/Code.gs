/*
 * НКСЭ — общий «сервер» на Google Apps Script.
 *
 * Один скрипт обслуживает две вещи, у них общая таблица и один адрес /exec:
 *   • библиотеку  — лист «Книги»     (action=list,   POST без board)
 *   • доску пожеланий — лист «Пожелания» (action=wishes, POST board=wishes)
 *   • авторизацию — ник и пароль, листы «Пользователи» и «Сессии»
 *                   (POST board=auth)
 *   • админку     — удаление и модерация (POST board=admin, пароль в
 *                   свойствах скрипта, см. раздел «АДМИНКА» внизу файла)
 *
 * Это бесплатный «сервер»: сайт на GitHub Pages не умеет сохранять данные,
 * поэтому записи складываются в Google Таблицу, а этот скрипт отдаёт их сайту.
 *
 * Как включить (один раз, ~5 минут):
 *   1. Открой https://script.google.com → «Новый проект».
 *   2. Удали код-заглушку и вставь весь этот файл.
 *   3. Нажми «Сохранить», затем запусти функцию setup (Run → setup).
 *      Google попросит разрешение — разреши доступ к таблицам.
 *   4. В журнале выполнения (Execution log) появится ссылка на таблицу.
 *      Все заявки будут в листе «Книги».
 *   5. Разверни: «Развернуть» → «Новое развёртывание» → тип «Веб-приложение»,
 *      «Запуск от имени» — ты, «Доступ» — «Все».
 *      Скопируй URL, который заканчивается на /exec.
 *   6. Вставь этот URL в books.js:
 *          window.LIBRARY_API = 'https://script.google.com/macros/s/.../exec';
 *      Закоммить и запушь. Готово: книги с сайта теперь видны всем.
 *
 * Модерация:
 *   AUTO_APPROVE = true  — книга появляется сразу (по умолчанию).
 *   AUTO_APPROVE = false — новая книга попадает в таблицу с approved = FALSE,
 *   а на сайте появится только после того, как ты поставишь TRUE.
 *   Если включишь модерацию, поменяй значение и разверни новую версию
 *   («Развернуть» → «Управление развёртываниями» → изменить → новая версия).
 *
 * Защита от вандалов (работает всегда, даже при AUTO_APPROVE = true):
 *   BURST_PER_HOUR — сколько книг за час публикуется сразу. Если кто-то
 *   присылает больше, лишние попадают в таблицу с approved = FALSE,
 *   то есть на сайт не выводятся, пока ты их не одобришь.
 *   MAX_PER_DAY — сколько книг в сутки принимается вообще; дальше сервер
 *   отвечает отказом, чтобы не завалили таблицу.
 *   Ссылка проверяется через Drive: если файла не существует (или скрипт
 *   его не видит), книга тоже уходит на проверку, а не публикуется.
 *
 * Строки, добавленные в таблицу вручную, видны, если в approved пусто или TRUE.
 *
 * Доска пожеланий (лист «Пожелания», создаётся сама при первой записи):
 *   WISH_AUTO_APPROVE = true — пожелание видно сразу;
 *   false — попадает в таблицу с approved = FALSE и ждёт твоего TRUE.
 *   WISH_BURST_PER_HOUR — сколько пожеланий за час публикуется сразу;
 *   дальше они уходят в карантин (approved = FALSE), но не теряются.
 *   WISH_MAX_PER_DAY — сколько всего принимается за сутки.
 *   Пожелание со ссылкой, почтой или длинной цепочкой одинаковых символов
 *   сразу уходит в карантин: так реклама не попадает на доску.
 */

var SHEET_NAME = 'Книги';
var AUTO_APPROVE = true;

var BURST_PER_HOUR = 6;
var MAX_PER_DAY = 40;

var MEDIA_FOLDER_NAME = 'PPS Медиа';
var STICKER_FOLDER_NAME = 'PPS Стикеры';
var SUPABASE_URL = 'https://ddlbctrydkaazyitipup.supabase.co';
var SUPABASE_KEY = 'sb_publishable_ib6_aOSMcEZIQwlwuJjXog_2lgTXWDk';

/* Порядок колонок. Не меняй названия, если уже есть данные. */
var HEADERS = [
    'id',
    'title',
    'subtitle',
    'author',
    'subject',
    'course',
    'driveId',
    'added',
    'approved',
    'created'
];

/* --- доска пожеланий ------------------------------------------------------ */

var WISH_SHEET_NAME = 'Пожелания';
var WISH_AUTO_APPROVE = true;

var WISH_BURST_PER_HOUR = 4;
var WISH_MAX_PER_DAY = 30;

var WISH_MAX_LEN = 600;
var WISH_MAX_NAME = 32;
var WISH_MAX_ITEMS = 400;      /* сколько последних отдаём сайту */
var WISH_REPLY_MAX = 800;      /* ответ администратора на пожелание */
var WISH_MAX_VOTERS = 300;     /* сколько голосов помним в одной строке */

/* IP-журнал и антиспам доски пожеланий.
 * IP/UA приходят только от Cloudflare-воркера nkse-wishes-proxy:
 * напрямую из браузера их не подделать (без proxy_tag запрос отклоняется). */
var WISH_PROXY_TAG = '40092c2d20ac2449d74d1084525d802e';
var WISH_IP_MAX = 3;                            /* сообщений с одного IP за окно */
var WISH_IP_WINDOW_MS = 24 * 60 * 60 * 1000;    /* окно — сутки */
var WISH_IP_BLOCK_MS = 5 * 24 * 60 * 60 * 1000; /* блокировка — 5 дней */
var WISH_LOG_SHEET = 'Журнал пожеланий';
var WISH_BLOCK_SHEET = 'Блокировки IP';
var WISH_LOG_HEADERS = ['time', 'ip', 'country', 'city', 'asn', 'user_agent', 'name', 'kind', 'text', 'wish_id', 'status'];
var WISH_BLOCK_HEADERS = ['ip', 'blocked_until', 'created', 'reason'];

var WISH_HEADERS = [
    'id',
    'text',
    'name',
    'kind',
    'likes',
    'voters',
    'added',
    'approved',
    'created',
    'reply'
];

/* kind -> подпись. Незнакомый kind превращается в idea. */
var WISH_KINDS = ['idea', 'note', 'thanks', 'question'];


/* ------------------------------------------------------------------ установка */

/**
 * Создаёт таблицу и листы «Книги» и «Пожелания». Запусти один раз вручную.
 */
function authorize() {
    DriveApp.getRootFolder();
    UrlFetchApp.fetch('https://www.google.com', { muteHttpExceptions: true });
    return 'ok';
}

function setTelegramToken(token) {
    PropertiesService.getScriptProperties().setProperty('TELEGRAM_BOT_TOKEN', String(token || ''));
    return 'ok';
}

function setup() {
    var props = PropertiesService.getScriptProperties();
    var id = props.getProperty('SHEET_ID');
    var ss = null;

    if (id) {
        try {
            ss = SpreadsheetApp.openById(id);
        } catch (e) {
            ss = null;
        }
    }

    if (!ss) {
        ss = SpreadsheetApp.create('Библиотека НКСЭ — книги');
        props.setProperty('SHEET_ID', ss.getId());
    }

    var sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) {
        sheet = ss.insertSheet(SHEET_NAME);
    }

    if (sheet.getLastRow() === 0) {
        sheet.appendRow(HEADERS);
        sheet.getRange(1, 1, 1, HEADERS.length)
            .setFontWeight('bold')
            .setBackground('#1a1208')
            .setFontColor('#e3bd8c');
        sheet.setFrozenRows(1);
        sheet.setColumnWidth(1, 180);
        sheet.setColumnWidth(2, 240);
        sheet.setColumnWidth(3, 110);
        sheet.setColumnWidth(4, 210);
        sheet.setColumnWidth(5, 150);
        sheet.setColumnWidth(6, 90);
        sheet.setColumnWidth(7, 300);
        sheet.setColumnWidth(8, 100);
        sheet.setColumnWidth(9, 90);
        sheet.setColumnWidth(10, 160);
    }

    /* Лист доски пожеланий заводим заодно: он нужен и сайту, и тебе. */
    wishPrepare_(ss);

    /* Листы авторизации: «Пользователи» и «Сессии». */
    authPrepare_(ss, AUTH_USERS_SHEET, AUTH_USERS_HEADERS, [180, 150, 150, 260, 340, 90, 70, 150, 150]);
    authPrepare_(ss, AUTH_SESS_SHEET, AUTH_SESS_HEADERS, [300, 180, 150, 90, 150, 150]);

    /* Админ-пароль: генерируем один раз, если его ещё нет. */
    if (!props.getProperty(ADMIN_PROP)) {
        var generated = Utilities.getUuid().replace(/-/g, '').slice(0, 20);
        props.setProperty(ADMIN_PROP, generated);
        Logger.log('Админ-пароль (сохрани его): ' + generated);
    }

    Logger.log('Таблица готова: ' + ss.getUrl());
    Logger.log('Книги: лист «' + SHEET_NAME + '», пожелания: лист «' + WISH_SHEET_NAME + '»');
    return ss.getUrl();
}


/* ------------------------------------------------------------------ API */

function doGet(e) {
    try {
        var action = e && e.parameter ? String(e.parameter.action || 'list') : 'list';

        if (action === 'wishes') {
            return respond_({
                ok: true,
                moderated: !WISH_AUTO_APPROVE,
                auth_required: WISH_REQUIRE_AUTH,
                wishes: wishRead_()
            }, e);
        }

        /* Статистика посещений: открывается в браузере как
           .../exec?action=stats */
        if (action === 'stats') {
            return respond_({ ok: true, stats: statsRead_() }, e);
        }

        if (action !== 'list') {
            return respond_({ ok: false, error: 'unknown_action' }, e);
        }

        return respond_({
            ok: true,
            moderated: !AUTO_APPROVE,
            books: readBooks_()
        }, e);
    } catch (error) {
        return respond_({ ok: false, error: String(error && error.message || error) }, e);
    }
}

function doPost(e) {
    var lock = LockService.getScriptLock();

    try {
        lock.waitLock(15000);

        var data = parseBody_(e);

        /* Вход и регистрация. */
        if (String(data.board || '') === 'auth') {
            return respond_(authDispatch_(data), e);
        }

        /* Админка: удаление и модерация. Пароль проверяется на сервере. */
        if (String(data.board || '') === 'admin') {
            return respond_(adminDispatch_(data), e);
        }

        /* Запросы доски пожеланий помечены полем board. */
        if (String(data.board || '') === 'wishes') {
            return respond_(wishDispatch_(data), e);
        }

        /* Файлы и стикеры: загрузка в Google Диск и импорт паков Telegram. */
        if (String(data.board || '') === 'media') {
            return respond_(mediaDispatch_(data), e);
        }

        /* Удаление сообщений у всех участников чата. */
        if (String(data.board || '') === 'messages') {
            return respond_(messageDispatch_(data), e);
        }

        /* Push-уведомления: регистрация устройства и отправка. */
        if (String(data.board || '') === 'push') {
            return respond_(pushDispatch_(data), e);
        }

        /* Статистика посещений: один POST на вкладку. */
        if (String(data.board || '') === 'stats') {
            return respond_(statsHit_(data), e);
        }

        /* Скрытое поле-ловушка: люди его не видят, боты заполняют. */
        if (data.website) {
            return respond_({ ok: true, ignored: true, moderated: !AUTO_APPROVE }, e);
        }

        var driveId = extractDriveId_(data.driveId || data.link || '');
        if (!driveId) {
            return respond_({ ok: false, error: 'bad_link' }, e);
        }

        var title = limit_(data.title, 160);
        if (!title) {
            return respond_({ ok: false, error: 'bad_title' }, e);
        }

        /* Заявка на книгу принимается только после ALTCHA-капчи:
         * воркер nkse-wishes-proxy добавляет HMAC-подпись (captcha_ts +
         * captcha_proof), проверяем её секретом из Script Properties. */
        if (!booksCaptchaOk_(data)) {
            return respond_({ ok: false, error: 'captcha_required' }, e);
        }

        var sheet = openSheet_();
        var existing = findBook_(sheet, driveId);
        if (existing) {
            return respond_({
                ok: true,
                duplicate: true,
                moderated: !AUTO_APPROVE,
                book: existing
            }, e);
        }

        var recent = countRecent_(sheet);
        if (recent.day >= MAX_PER_DAY) {
            return respond_({ ok: false, error: 'too_many' }, e);
        }

        /*
         * Публикуем сразу, только если это не похоже на флуд и ссылка ведёт
         * на существующий файл Диска. Остальное сохраняем «на проверку»,
         * чтобы мусор не попал на сайт.
         */
        var instant = AUTO_APPROVE
            && recent.hour < BURST_PER_HOUR
            && fileExists_(driveId);

        var today = Utilities.formatDate(new Date(), timezone_(), 'yyyy-MM-dd');
        var book = {
            id: 'drive-' + driveId,
            title: title,
            subtitle: limit_(data.subtitle, 120),
            author: limit_(data.author, 160),
            subject: limit_(data.subject, 80) || 'Без предмета',
            course: limit_(data.course, 60),
            driveId: driveId,
            added: today
        };

        sheet.appendRow([
            book.id,
            safe_(book.title),
            safe_(book.subtitle),
            safe_(book.author),
            safe_(book.subject),
            safe_(book.course),
            driveId,
            today,
            instant,
            new Date()
        ]);

        if (!instant) {
            return respond_({ ok: true, pending: true, moderated: true }, e);
        }

        return respond_({ ok: true, moderated: false, book: book }, e);
    } catch (error) {
        return respond_({ ok: false, error: String(error && error.message || error) }, e);
    } finally {
        try {
            lock.releaseLock();
        } catch (e) { /* блокировки уже нет */ }
    }
}


/* ------------------------------------------------------------------ чтение таблицы */

function openSheet_() {
    var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
    if (!id) {
        throw new Error('Сначала запусти setup()');
    }

    var ss = SpreadsheetApp.openById(id);
    var sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) {
        throw new Error('В таблице нет листа ' + SHEET_NAME);
    }
    return sheet;
}

function readBooks_() {
    var sheet = openSheet_();
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return [];

    var index = headerIndex_(values[0]);
    var books = [];

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        var driveId = clean_(line[index.driveId]);
        if (!driveId) continue;
        if (!isApproved_(line[index.approved])) continue;
        books.push(bookFromRow_(line, index));
    }

    books.sort(function (a, b) {
        return String(b.added).localeCompare(String(a.added));
    });

    return books;
}

/* Сколько книг добавили за последний час и за сегодня (по колонке created). */
function countRecent_(sheet) {
    var values = sheet.getDataRange().getValues();
    var result = { hour: 0, day: 0 };
    if (values.length < 2) return result;

    var index = headerIndex_(values[0]);
    var now = new Date();
    var hourAgo = now.getTime() - 60 * 60 * 1000;
    var today = Utilities.formatDate(now, timezone_(), 'yyyy-MM-dd');

    for (var row = 1; row < values.length; row++) {
        var created = values[row][index.created];
        if (Object.prototype.toString.call(created) !== '[object Date]') continue;
        if (isNaN(created.getTime())) continue;

        if (created.getTime() >= hourAgo) result.hour += 1;
        if (Utilities.formatDate(created, timezone_(), 'yyyy-MM-dd') === today) result.day += 1;
    }

    return result;
}

/*
 * Существует ли файл с таким id и видит ли его скрипт.
 * Случайный набор букв так не пройдёт — книга уйдёт на проверку.
 */
function fileExists_(driveId) {
    try {
        DriveApp.getFileById(driveId);
        return true;
    } catch (error) {
        return false;
    }
}

function findBook_(sheet, driveId) {
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return null;

    var index = headerIndex_(values[0]);

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        if (clean_(line[index.driveId]) === driveId) {
            return bookFromRow_(line, index);
        }
    }

    return null;
}

function bookFromRow_(row, index) {
    var driveId = clean_(row[index.driveId]);
    return {
        id: clean_(row[index.id]) || ('drive-' + driveId),
        title: clean_(row[index.title]) || 'Без названия',
        subtitle: clean_(row[index.subtitle]),
        author: clean_(row[index.author]),
        subject: clean_(row[index.subject]) || 'Без предмета',
        course: clean_(row[index.course]),
        driveId: driveId,
        added: dateText_(row[index.added])
    };
}

function headerIndex_(headerRow) {
    var index = {};
    for (var i = 0; i < headerRow.length; i++) {
        var name = String(headerRow[i]).trim();
        if (name) index[name] = i;
    }
    return index;
}

function isApproved_(value) {
    if (value === false) return false;
    var text = String(value == null ? '' : value).trim().toLowerCase();
    if (text === 'false' || text === 'no' || text === 'нет' || text === '0') return false;
    return true;
}


/* ------------------------------------------------------------------ мелочи */

function parseBody_(e) {
    if (!e) return {};

    if (e.postData && e.postData.contents) {
        try {
            return JSON.parse(e.postData.contents);
        } catch (error) { /* ниже попробуем параметры формы */ }
    }

    return e.parameter || {};
}

function extractDriveId_(input) {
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

function limit_(value, max) {
    return String(value == null ? '' : value)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

function clean_(value) {
    var text = String(value == null ? '' : value).trim();
    if (text.charAt(0) === "'") text = text.slice(1);
    return text;
}

/* Значения, начинающиеся с = + - @, Google Таблицы может принять за формулу. */
function safe_(value) {
    var text = limit_(value, 200);
    return /^[=+\-@]/.test(text) ? "'" + text : text;
}

function dateText_(value) {
    if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
        return Utilities.formatDate(value, timezone_(), 'yyyy-MM-dd');
    }

    var text = clean_(value);
    var match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return match ? match[1] + '-' + match[2] + '-' + match[3] : text;
}

function timezone_() {
    return Session.getScriptTimeZone() || 'Europe/Moscow';
}

function respond_(payload, e) {
    var json = JSON.stringify(payload);
    var callback = e && e.parameter ? String(e.parameter.callback || '') : '';

    if (callback && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(callback)) {
        return ContentService
            .createTextOutput(callback + '(' + json + ');')
            .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }

    return ContentService
        .createTextOutput(json)
        .setMimeType(ContentService.MimeType.JSON);
}


/* ------------------------------------------------------------------ капча книг */

var BOOKS_CAPTCHA_PROP = 'BOOKS_CAPTCHA_SECRET';
var BOOKS_CAPTCHA_MAX_AGE_MS = 10 * 60 * 1000;

function booksCaptchaHex_(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
        var v = bytes[i] & 0xff;
        out += (v < 16 ? '0' : '') + v.toString(16);
    }
    return out;
}

/* Проверяет подпись заявки на книгу от Cloudflare-воркера. */
function booksCaptchaOk_(data) {
    var secret = String(PropertiesService.getScriptProperties().getProperty(BOOKS_CAPTCHA_PROP) || '');
    if (!secret) return false;

    var ts = String(data && data.captcha_ts != null ? data.captcha_ts : '');
    if (!/^\d{12,14}$/.test(ts)) return false;
    if (Math.abs(new Date().getTime() - Number(ts)) > BOOKS_CAPTCHA_MAX_AGE_MS) return false;

    var proof = String(data && data.captcha_proof != null ? data.captcha_proof : '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(proof)) return false;

    var raw = String((data && (data.driveId || data.link)) || '');
    var expected = booksCaptchaHex_(Utilities.computeHmacSha256Signature(raw + '|' + ts, secret));
    if (expected.length !== proof.length) return false;

    var diff = 0;
    for (var i = 0; i < expected.length; i++) {
        diff |= expected.charCodeAt(i) ^ proof.charCodeAt(i);
    }
    return diff === 0;
}

/* ==================================================================
 * ДОСКА ПОЖЕЛАНИЙ
 *
 * Отдельный лист «Пожелания» в той же таблице и тот же адрес /exec.
 * Сайт читает GET ?action=wishes. Пишет POST с полем board: 'wishes':
 *     { board:'wishes', action:'add',  text, name, kind, website }
 *     { board:'wishes', action:'like', id, voter }
 * ================================================================== */

function wishDispatch_(data) {
    /* Ловушка: скрытое поле, которое заполняют только боты. */
    if (data.website) {
        return { ok: true, ignored: true, moderated: !WISH_AUTO_APPROVE };
    }

    var action = String(data.action || 'add');
    if (action === 'like') return wishLike_(data);
    if (action !== 'add') return { ok: false, error: 'unknown_action' };

    return wishAdd_(data);
}


function wishAdd_(data) {
    /* Без метаданных от нашего воркера пожелания не принимаем. */
    var meta = wishClientMeta_(data);
    if (meta.tag !== WISH_PROXY_TAG || !meta.ip) {
        return { ok: false, error: 'proxy_required' };
    }

    /*
     * Писать можно только под своим ником: сервер подставляет имя из
     * сессии, присланное с клиента игнорирует — иначе легко писать
     * от чужого имени.
     */
    var session = null;

    if (WISH_REQUIRE_AUTH) {
        session = authSession_(data.token);
        if (!session) return { ok: false, error: 'no_session' };
    }

    var text = limit_(data.text, WISH_MAX_LEN);
    var kind = String(data.kind || 'idea');
    if (WISH_KINDS.indexOf(kind) === -1) kind = 'idea';
    var name = session ? session.nick : limit_(data.name, WISH_MAX_NAME);

    if (text.length < 3) {
        wishLog_(meta, name, kind, text, '', 'bad_text');
        return { ok: false, error: 'bad_text' };
    }

    var blockedUntil = wishIpBlocked_(meta.ip);
    if (blockedUntil) {
        wishLog_(meta, name, kind, text, '', 'blocked');
        return {
            ok: false,
            error: 'ip_blocked',
            blocked_until: Utilities.formatDate(new Date(blockedUntil), timezone_(), 'yyyy-MM-dd')
        };
    }

    if (wishIpRecentCount_(meta.ip) >= WISH_IP_MAX) {
        var until = wishBlockIp_(meta.ip, 'autospam: > ' + WISH_IP_MAX + ' messages / 24h');
        wishLog_(meta, name, kind, text, '', 'blocked_trigger');
        return {
            ok: false,
            error: 'ip_blocked',
            blocked_until: Utilities.formatDate(new Date(until), timezone_(), 'yyyy-MM-dd')
        };
    }

    var sheet = wishSheet_();
    var values = sheet.getDataRange().getValues();
    var index = headerIndex_(values[0] || []);

    /* Одинаковые пожелания не плодим: второй раз просто отвечаем «уже есть». */
    var normalized = wishNormalize_(text);
    for (var row = 1; row < values.length; row++) {
        if (wishNormalize_(values[row][index.text]) === normalized) {
            wishLog_(meta, name, kind, text, clean_(values[row][index.id]), 'duplicate');
            return { ok: true, duplicate: true, moderated: !WISH_AUTO_APPROVE };
        }
    }

    var recent = countRecent_(sheet);
    if (recent.day >= WISH_MAX_PER_DAY) {
        wishLog_(meta, name, kind, text, '', 'too_many');
        return { ok: false, error: 'too_many' };
    }

    /*
     * Сразу публикуем только спокойный поток без ссылок. Всё подозрительное
     * остаётся в таблице с approved = FALSE — на доску оно не попадёт,
     * пока ты не поставишь TRUE.
     *
     * В счёт «сколько уже опубликовано за час» идут только видимые записи:
     * иначе один спамер своим мусором вытеснял бы в карантин чужие
     * нормальные пожелания.
     */
    var pinned = wishCountPublished_(sheet);
    var instant = WISH_AUTO_APPROVE
        && pinned.hour < WISH_BURST_PER_HOUR
        && !wishRisky_(text);

    var id = wishId_();
    var today = Utilities.formatDate(new Date(), timezone_(), 'yyyy-MM-dd');

    sheet.appendRow([
        id,
        wishSafe_(text, WISH_MAX_LEN),
        wishSafe_(name, WISH_MAX_NAME),
        kind,
        0,
        '',
        today,
        instant,
        new Date()
    ]);
    wishLog_(meta, name, kind, text, id, instant ? 'ok' : 'pending');

    if (!instant) return { ok: true, pending: true, moderated: true };

    return {
        ok: true,
        moderated: false,
        wish: {
            id: id,
            text: text,
            name: name,
            kind: kind,
            likes: 0,
            added: today
        }
    };
}


function wishLike_(data) {
    var id = limit_(data.id, 40);
    var voter = String(data.voter || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    if (!id || voter.length < 6) return { ok: false, error: 'bad_vote' };

    var sheet = wishSheet_();
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return { ok: false, error: 'not_found' };

    var index = headerIndex_(values[0]);

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        if (clean_(line[index.id]) !== id) continue;
        if (!isApproved_(line[index.approved])) return { ok: false, error: 'not_found' };

        var likes = Math.max(0, Number(line[index.likes]) || 0);
        var stored = clean_(line[index.voters]);
        var voters = stored ? stored.split(',') : [];

        /* Один голос на устройство: повторный запрос только возвращает счёт. */
        if (voters.indexOf(voter) !== -1) return { ok: true, already: true, likes: likes };

        voters.push(voter);
        if (voters.length > WISH_MAX_VOTERS) voters = voters.slice(-WISH_MAX_VOTERS);

        likes += 1;
        sheet.getRange(row + 1, index.likes + 1).setValue(likes);
        sheet.getRange(row + 1, index.voters + 1).setValue(voters.join(','));

        return { ok: true, likes: likes };
    }

    return { ok: false, error: 'not_found' };
}


function wishRead_() {
    var sheet = wishSheet_();
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return [];

    var index = headerIndex_(values[0]);
    var items = [];

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        if (!isApproved_(line[index.approved])) continue;

        var text = clean_(line[index.text]);
        if (!text) continue;

        var kind = clean_(line[index.kind]);
        if (WISH_KINDS.indexOf(kind) === -1) kind = 'idea';

        items.push({
            id: clean_(line[index.id]) || ('w' + row),
            text: text.slice(0, WISH_MAX_LEN),
            name: clean_(line[index.name]).slice(0, WISH_MAX_NAME),
            kind: kind,
            likes: Math.max(0, Number(line[index.likes]) || 0),
            reply: index.reply != null ? clean_(line[index.reply]).slice(0, WISH_REPLY_MAX) : '',
            added: dateText_(line[index.added]),
            _created: line[index.created],
            _row: row
        });
    }

    /*
     * Свежие сверху. Время в таблице может совпасть до секунды, поэтому
     * при равенстве смотрим на номер строки — она всегда растёт.
     */
    items.sort(function (a, b) {
        var at = Object.prototype.toString.call(a._created) === '[object Date]' ? a._created.getTime() : 0;
        var bt = Object.prototype.toString.call(b._created) === '[object Date]' ? b._created.getTime() : 0;
        if (bt !== at) return bt - at;
        return b._row - a._row;
    });

    items = items.slice(0, WISH_MAX_ITEMS);

    for (var i = 0; i < items.length; i++) {
        delete items[i]._created;
        delete items[i]._row;
    }
    return items;
}


/* ------------------------------------------------------------------ лист пожеланий */

function wishSheet_() {
    var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
    if (!id) throw new Error('Сначала запусти setup()');

    var ss = SpreadsheetApp.openById(id);
    var sheet = ss.getSheetByName(WISH_SHEET_NAME);

    if (!sheet || sheet.getLastRow() === 0) sheet = wishPrepare_(ss);
    wishEnsureReply_(sheet);
    return sheet;
}

/* Колонка «reply» появилась позже остальных: дописываем её в старые листы
 * один раз, не трогая данные. */
function wishEnsureReply_(sheet) {
    var last = sheet.getLastColumn();
    var head = last ? sheet.getRange(1, 1, 1, last).getValues()[0] : [];
    if (headerIndex_(head).reply != null) return;

    var col = last + 1;
    sheet.getRange(1, col)
        .setValue('reply')
        .setFontWeight('bold')
        .setBackground('#1a1208')
        .setFontColor('#e3bd8c');
    sheet.setColumnWidth(col, 320);
}

/* Готовит лист «Пожелания»: заголовки, ширины, закреплённая шапка. */
function wishPrepare_(ss) {
    var sheet = ss.getSheetByName(WISH_SHEET_NAME);
    if (!sheet) sheet = ss.insertSheet(WISH_SHEET_NAME);
    if (sheet.getLastRow() > 0) return sheet;

    sheet.appendRow(WISH_HEADERS);
    sheet.getRange(1, 1, 1, WISH_HEADERS.length)
        .setFontWeight('bold')
        .setBackground('#1a1208')
        .setFontColor('#e3bd8c');
    sheet.setFrozenRows(1);

    var widths = [120, 520, 150, 110, 80, 320, 100, 90, 160];
    for (var i = 0; i < widths.length; i++) {
        sheet.setColumnWidth(i + 1, widths[i]);
    }

    return sheet;
}


/* ------------------------------------------------------------------ IP-журнал */

function wishClientMeta_(data) {
    return {
        ip: String(data && data.client_ip != null ? data.client_ip : '').replace(/[^0-9a-fA-F:.]/g, '').slice(0, 64),
        ua: limit_(data && data.client_ua != null ? data.client_ua : '', 400),
        country: limit_(data && data.client_country != null ? data.client_country : '', 8),
        city: limit_(data && data.client_city != null ? data.client_city : '', 80),
        asn: limit_(data && data.client_asn != null ? data.client_asn : '', 32),
        tag: String(data && data.proxy_tag != null ? data.proxy_tag : '')
    };
}

function wishAuxSheet_(name, headers) {
    var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
    if (!id) throw new Error('Сначала запусти setup()');

    var ss = SpreadsheetApp.openById(id);
    var sheet = ss.getSheetByName(name);

    if (!sheet || sheet.getLastRow() === 0) {
        if (!sheet) sheet = ss.insertSheet(name);
        sheet.appendRow(headers);
        sheet.getRange(1, 1, 1, headers.length)
            .setFontWeight('bold')
            .setBackground('#1a1208')
            .setFontColor('#e3bd8c');
        sheet.setFrozenRows(1);
    }

    return sheet;
}

/* Append-only журнал: пишем каждую попытку отправки пожелания (включая
 * отклонённые) — по нему можно передать IP/UA/текст/время правоохранителям. */
function wishLog_(meta, name, kind, text, wishId, status) {
    try {
        var sheet = wishAuxSheet_(WISH_LOG_SHEET, WISH_LOG_HEADERS);
        sheet.appendRow([
            new Date(),
            wishSafe_(meta.ip, 64),
            wishSafe_(meta.country, 8),
            wishSafe_(meta.city, 80),
            wishSafe_(meta.asn, 32),
            wishSafe_(meta.ua, 400),
            wishSafe_(name, WISH_MAX_NAME),
            kind,
            wishSafe_(text, WISH_MAX_LEN),
            wishSafe_(wishId || '', 40),
            status
        ]);
    } catch (e) { /* журнал не должен ломать отправку */ }
}

function wishIpBlocked_(ip) {
    if (!ip) return 0;
    var sheet = wishAuxSheet_(WISH_BLOCK_SHEET, WISH_BLOCK_HEADERS);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return 0;

    var now = new Date().getTime();
    var until = 0;
    for (var row = 1; row < values.length; row++) {
        if (String(values[row][0]).trim() !== ip) continue;
        var value = values[row][1];
        var ms = Object.prototype.toString.call(value) === '[object Date]' ? value.getTime() : Number(value);
        if (ms && ms > until) until = ms;
    }

    return until > now ? until : 0;
}

function wishBlockIp_(ip, reason) {
    var sheet = wishAuxSheet_(WISH_BLOCK_SHEET, WISH_BLOCK_HEADERS);
    var values = sheet.getDataRange().getValues();
    var until = new Date(new Date().getTime() + WISH_IP_BLOCK_MS);
    var now = new Date();

    for (var row = 1; row < values.length; row++) {
        if (String(values[row][0]).trim() === ip) {
            sheet.getRange(row + 1, 2, 1, 3).setValues([[until, now, wishSafe_(reason, 120)]]);
            return until.getTime();
        }
    }

    sheet.appendRow([wishSafe_(ip, 64), until, now, wishSafe_(reason, 120)]);
    return until.getTime();
}

function wishIpRecentCount_(ip) {
    if (!ip) return 0;
    var sheet = wishAuxSheet_(WISH_LOG_SHEET, WISH_LOG_HEADERS);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return 0;

    var cutoff = new Date().getTime() - WISH_IP_WINDOW_MS;
    var count = 0;
    for (var row = 1; row < values.length; row++) {
        if (String(values[row][1]).trim() !== ip) continue;
        var status = String(values[row][10] || '');
        if (status !== 'ok' && status !== 'pending') continue;
        var value = values[row][0];
        var ms = Object.prototype.toString.call(value) === '[object Date]' ? value.getTime() : Number(value);
        if (ms && ms >= cutoff) count += 1;
    }
    return count;
}

/* ------------------------------------------------------------------ защита */

/*
 * Сколько пожеланий реально видно на доске за последний час.
 * Отдельно от countRecent_: тот считает все строки, включая карантин.
 */
function wishCountPublished_(sheet) {
    var values = sheet.getDataRange().getValues();
    var result = { hour: 0 };
    if (values.length < 2) return result;

    var index = headerIndex_(values[0]);
    var hourAgo = new Date().getTime() - 60 * 60 * 1000;

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        if (!isApproved_(line[index.approved])) continue;

        var created = line[index.created];
        if (Object.prototype.toString.call(created) !== '[object Date]') continue;
        if (isNaN(created.getTime())) continue;

        if (created.getTime() >= hourAgo) result.hour += 1;
    }

    return result;
}

/*
 * Что сразу отправляем в карантин:
 *   • ссылки и почту — обычный канал рекламы;
 *   • длинные цепочки одинаковых символов — «аааааааааа» и спам-заборы;
 *   • текст, где больше половины символов — заглавные или знаки.
 */
function wishRisky_(text) {
    if (/(https?:\/\/|www\.)/i.test(text)) return true;
    if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text)) return true;
    if (/(.)\1{9,}/.test(text)) return true;

    var letters = text.replace(/[^A-Za-zА-Яа-яЁё]/g, '');
    if (letters.length >= 40) {
        var caps = letters.replace(/[^A-ZА-ЯЁ]/g, '').length;
        if (caps / letters.length > 0.6) return true;
    }

    return false;
}

/* Сравнение «то же самое пожелание»: регистр, лишние пробелы и знаки не важны. */
function wishNormalize_(value) {
    return String(value == null ? '' : value)
        .toLowerCase()
        .replace(/[ё]/g, 'е')
        .replace(/[^a-zа-я0-9]+/g, ' ')
        .trim()
        .slice(0, 400);
}

function wishId_() {
    return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/* Как safe_, но с собственным лимитом: текст пожелания длиннее 200 символов. */
function wishSafe_(value, max) {
    var text = limit_(value, max);
    return /^[=+\-@]/.test(text) ? "'" + text : text;
}


/* ==================================================================
 * АВТОРИЗАЦИЯ — ник и пароль
 *
 * Свой вход вместо Google: сайт работает как есть, без сторонних
 * провайдеров и без чужих консолей.
 *
 * Что хранится: только хеш SHA-256 от «соль:пароль». Сам пароль в
 * таблицу не попадает нигде. Сессия — случайный токен в листе
 * «Сессии», живёт 30 дней, на сервере проверяется каждый запрос.
 *
 * Роли: пока одна — обычный пользователь (колонка role). Админом
 * можно сделать вручную, поставив admin в листе «Пользователи».
 *
 * Листы создаются сами при первой регистрации, ничего запускать
 * отдельно не нужно. Всё живёт в той же таблице и на том же /exec.
 *
 * Что закрыто входом (флаг WISH_REQUIRE_AUTH):
 *   • отправка пожеланий;
 *   • ответы в ветках (следующая ступень).
 * Читать можно без входа, лайки остались прежними — по устройству.
 * ================================================================== */

var AUTH_USERS_SHEET = 'Пользователи';
var AUTH_SESS_SHEET = 'Сессии';

var AUTH_TTL_MS = 30 * 24 * 60 * 60 * 1000;   /* жизнь сессии */
var AUTH_MAX_TRY = 8;                          /* неверных паролей до блокировки ника */
var AUTH_LOCK_MS = 10 * 60 * 1000;             /* и сама блокировка */
var AUTH_REG_MAX = 12;                         /* регистраций за окно */
var AUTH_REG_MS = 10 * 60 * 1000;

var WISH_REQUIRE_AUTH = true;

var AUTH_USERS_HEADERS = ['id', 'nick', 'nickkey', 'salt', 'hash', 'role', 'fails', 'lockuntil', 'created'];
var AUTH_SESS_HEADERS = ['token', 'uid', 'nick', 'role', 'created', 'expires'];

var NICK_RE = /^[A-Za-zА-Яа-яЁё0-9_-]{3,20}$/;
var TOKEN_RE = /^[a-f0-9]{32,80}$/;


function authDispatch_(data) {
    var op = String(data.op || '');

    if (op === 'me') {
        var session = authSession_(data.token);
        if (!session) return { ok: false, error: 'no_session' };
        return { ok: true, user: { nick: session.nick, role: session.role } };
    }

    /*
     * Мост в Supabase: существующая сессия НКСЭ -> JWT для Supabase.
     * Секрет HS256 лежит только в Script Properties:
     *   SUPABASE_JWT_SECRET
     */
    if (op === 'supabase') {
        var sbSession = authSession_(data.token);
        if (!sbSession) return { ok: false, error: 'no_session' };
        return {
            ok: true,
            token: supabaseJwt_({ uid: sbSession.uid, nick: sbSession.nick }),
            user: { nick: sbSession.nick, role: sbSession.role }
        };
    }

    if (op === 'logout') {
        authLogout_(data.token);
        return { ok: true };
    }

    if (op !== 'register' && op !== 'login') {
        return { ok: false, error: 'unknown_op' };
    }

    /* Ловушка: поле видят только боты. */
    if (data.website) return { ok: true, ignored: true };

    var nick = String(data.nick == null ? '' : data.nick).trim();
    var pass = String(data.pass == null ? '' : data.pass);

    if (!NICK_RE.test(nick)) return { ok: false, error: 'bad_nick' };
    if (pass.length < 6 || pass.length > 100) return { ok: false, error: 'bad_pass' };

    return op === 'register' ? authRegister_(nick, pass) : authLogin_(nick, pass);
}


/* ------------------------------------------------------------------ листы */

function authOpen_(name) {
    var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
    if (!id) throw new Error('Сначала запусти setup()');

    var ss = SpreadsheetApp.openById(id);
    var sheet = ss.getSheetByName(name);

    if (!sheet || sheet.getLastRow() === 0) {
        sheet = authPrepare_(ss, name, name === AUTH_USERS_SHEET ? AUTH_USERS_HEADERS : AUTH_SESS_HEADERS,
            name === AUTH_USERS_SHEET ? [180, 150, 150, 260, 340, 90, 70, 150, 150] : [300, 180, 150, 90, 150, 150]);
    }

    return sheet;
}

function authPrepare_(ss, name, headers, widths) {
    var sheet = ss.getSheetByName(name);
    if (!sheet) sheet = ss.insertSheet(name);
    if (sheet.getLastRow() > 0) return sheet;

    sheet.appendRow(headers);
    sheet.getRange(1, 1, 1, headers.length)
        .setFontWeight('bold')
        .setBackground('#1a1208')
        .setFontColor('#e3bd8c');
    sheet.setFrozenRows(1);

    for (var i = 0; i < widths.length; i++) {
        sheet.setColumnWidth(i + 1, widths[i]);
    }

    return sheet;
}


/* ------------------------------------------------------------------ хеши */

function authHex_(bytes) {
    var out = '';

    for (var i = 0; i < bytes.length; i++) {
        var byte = bytes[i];
        if (byte < 0) byte += 256;
        out += (byte < 16 ? '0' : '') + byte.toString(16);
    }

    return out;
}

function authHash_(salt, pass) {
    return authHex_(Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        salt + ':' + pass,
        Utilities.Charset.UTF_8
    ));
}

function authRandom_(length) {
    return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
}


/* ------------------------------------------------------------------ пользователи */

function authFindUser_(sheet, nickkey) {
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return null;

    var index = headerIndex_(values[0]);

    for (var row = 1; row < values.length; row++) {
        if (clean_(values[row][index.nickkey]).toLowerCase() !== nickkey) continue;

        return {
            row: row + 1,
            index: index,
            id: clean_(values[row][index.id]),
            nick: clean_(values[row][index.nick]),
            salt: clean_(values[row][index.salt]),
            hash: clean_(values[row][index.hash]),
            role: clean_(values[row][index.role]) || 'user',
            fails: Number(values[row][index.fails]) || 0,
            lockuntil: values[row][index.lockuntil]
        };
    }

    return null;
}


function authRegister_(nick, pass) {
    /* Не даём завалить таблицу пустыми аккаунтами. */
    var gate = authRateAdd_('AUTH_REG', AUTH_REG_MAX, AUTH_REG_MS);
    if (!gate.ok) return { ok: false, error: 'too_many', minutes: gate.minutes };

    var sheet = authOpen_(AUTH_USERS_SHEET);
    var key = nick.toLowerCase();

    if (authFindUser_(sheet, key)) return { ok: false, error: 'nick_taken' };

    var salt = authRandom_(32);
    var id = 'u-' + authRandom_(16).slice(0, 16);

    sheet.appendRow([
        id,
        safe_(nick),
        key,
        salt,
        authHash_(salt, pass),
        'user',
        0,
        '',
        new Date()
    ]);

    return authIssue_(id, nick, 'user');
}


function authLogin_(nick, pass) {
    var sheet = authOpen_(AUTH_USERS_SHEET);
    var user = authFindUser_(sheet, nick.toLowerCase());

    /*
     * Не существующий ник отвечает так же, как неверный пароль:
     * иначе по ответу можно перебирать, кто вообще зарегистрирован.
     */
    if (!user) return { ok: false, error: 'wrong_pass' };

    var now = new Date().getTime();
    var lockedUntil = user.lockuntil instanceof Date ? user.lockuntil.getTime() : 0;

    if (lockedUntil > now) {
        return { ok: false, error: 'locked', minutes: Math.ceil((lockedUntil - now) / 60000) };
    }

    if (authHash_(user.salt, pass) !== user.hash) {
        var fails = user.fails + 1;
        var lock = '';

        if (fails >= AUTH_MAX_TRY) {
            fails = 0;
            lock = new Date(now + AUTH_LOCK_MS);
        }

        sheet.getRange(user.row, user.index.fails + 1).setValue(fails);
        sheet.getRange(user.row, user.index.lockuntil + 1).setValue(lock);

        if (lock) {
            return { ok: false, error: 'locked', minutes: Math.ceil(AUTH_LOCK_MS / 60000) };
        }

        return { ok: false, error: 'wrong_pass', tries_left: AUTH_MAX_TRY - fails };
    }

    /* Успех — сбрасываем счётчик. */
    sheet.getRange(user.row, user.index.fails + 1).setValue(0);
    if (user.fails || lockedUntil) {
        sheet.getRange(user.row, user.index.lockuntil + 1).setValue('');
    }

    return authIssue_(user.id, user.nick, user.role);
}


/* ------------------------------------------------------------------ медиа */

function mediaDispatch_(data) {
    var session = authSession_(data.token);
    if (!session) return { ok: false, error: 'no_session' };

    var op = String(data.op || '');
    if (op === 'upload') return mediaUpload_(data);
    if (op === 'stickerpack') return stickerPack_(data);
    return { ok: false, error: 'unknown_action' };
}

function mediaFolder_(name) {
    var props = PropertiesService.getScriptProperties();
    var key = 'FOLDER_' + name;
    var id = props.getProperty(key);

    if (id) {
        try {
            return DriveApp.getFolderById(id);
        } catch (e) {
            /* Папку удалили — создадим заново. */
        }
    }

    var found = DriveApp.getFoldersByName(name);
    var folder = found.hasNext() ? found.next() : DriveApp.createFolder(name);
    props.setProperty(key, folder.getId());
    return folder;
}

function publicFileUrl_(file) {
    return 'https://drive.google.com/uc?export=view&id=' + file.getId();
}

function publicThumbUrl_(file, size) {
    return 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w' + (size || 1600);
}

function mediaUpload_(data) {
    var raw = String(data.data || '');
    var mime = String(data.mime || 'application/octet-stream');
    var name = limit_(data.name, 120) || ('file-' + Date.now());
    var base64 = raw.replace(/^data:[^;]+;base64,/, '');

    if (!base64) return { ok: false, error: 'empty' };
    if (base64.length > 8 * 1024 * 1024) return { ok: false, error: 'too_big' };

    var blob = Utilities.newBlob(Utilities.base64Decode(base64), mime, name);
    var folder = mediaFolder_(MEDIA_FOLDER_NAME);
    var file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    return {
        ok: true,
        id: file.getId(),
        url: publicFileUrl_(file),
        thumb: publicThumbUrl_(file, 1600),
        view: 'https://drive.google.com/file/d/' + file.getId() + '/view',
        name: file.getName(),
        mime: mime
    };
}

function telegramJson_(url) {
    try {
        var response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
        return JSON.parse(response.getContentText());
    } catch (e) {
        return null;
    }
}

function telegramBlob_(url) {
    try {
        var response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
        if (response.getResponseCode() !== 200) return null;
        return response.getBlob();
    } catch (e) {
        return null;
    }
}

function stickerPack_(data) {
    var props = PropertiesService.getScriptProperties();
    var token = props.getProperty('TELEGRAM_BOT_TOKEN');
    if (!token) return { ok: false, error: 'no_bot_token' };

    var name = String(data.name || '').trim();
    if (!name) return { ok: false, error: 'bad_name' };

    var api = 'https://api.telegram.org/bot' + token + '/';
    var set = telegramJson_(api + 'getStickerSet?name=' + encodeURIComponent(name));
    if (!set || !set.ok || !set.result) return { ok: false, error: 'pack_not_found' };

    var parent = mediaFolder_(STICKER_FOLDER_NAME);
    var safeName = name.replace(/[^\w.-]+/g, '_').slice(0, 60);
    var found = parent.getFoldersByName(safeName);
    var folder = found.hasNext() ? found.next() : parent.createFolder(safeName);

    var urls = [];
    var stickers = set.result.stickers || [];
    var debug = null;
    var limit = Math.max(1, Math.min(Number(data.limit) || 24, 50));
    var max = Math.min(stickers.length, limit);

    for (var i = 0; i < max; i++) {
        var sticker = stickers[i];
        /* Анимированные .tgs и видео .webm браузер не покажет как картинку. */
        if (sticker.is_animated || sticker.is_video) continue;

        var fileName = String(sticker.file_id || ('sticker-' + i)) + '.webp';
        var cached = folder.getFilesByName(fileName);
        if (cached.hasNext()) {
            urls.push(publicThumbUrl_(cached.next(), 400));
            continue;
        }

        var info = telegramJson_(api + 'getFile?file_id=' + encodeURIComponent(sticker.file_id));
        if (!debug) debug = { step: 'getFile', info: info };
        if (!info || !info.ok || !info.result || !info.result.file_path) continue;

        var fileUrl = 'https://api.telegram.org/file/bot' + token + '/' + info.result.file_path;
        var response = UrlFetchApp.fetch(fileUrl, { muteHttpExceptions: true });
        if (i === 0) {
            debug = {
                step: 'download',
                code: response.getResponseCode(),
                type: response.getBlob().getContentType(),
                bytes: response.getBlob().getBytes().length
            };
        }
        if (response.getResponseCode() !== 200) continue;

        var blob = response.getBlob();
        var file = folder.createFile(blob.setName(fileName));
        file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
        urls.push(publicThumbUrl_(file, 400));
    }

    if (!urls.length) {
        return {
            ok: false,
            error: 'no_static_stickers',
            title: set.result.title || name,
            total: stickers.length,
            debug: debug
        };
    }
    return {
        ok: true,
        title: set.result.title || name,
        stickers: urls,
        total: stickers.length,
        partial: stickers.length > max
    };
}

function supabaseServiceJwt_() {
    var secret = PropertiesService.getScriptProperties().getProperty('SUPABASE_JWT_SECRET');
    if (!secret) throw new Error('SUPABASE_JWT_SECRET is not set');

    var now = Math.floor(Date.now() / 1000);
    var header = supabaseB64_(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    var payload = supabaseB64_(JSON.stringify({
        role: 'service_role',
        iss: 'supabase',
        ref: 'ddlbctrydkaazyitipup',
        iat: now - 60,
        exp: now + 300
    }));

    var unsigned = header + '.' + payload;
    var signature = Utilities.computeHmacSha256Signature(unsigned, secret);
    return unsigned + '.' + supabaseB64_(signature);
}

function supabaseRest_(path, method, body, jwt) {
    var token = jwt || supabaseServiceJwt_();
    var options = {
        method: method || 'get',
        headers: {
            apikey: SUPABASE_KEY,
            Authorization: 'Bearer ' + token
        },
        muteHttpExceptions: true
    };

    if (body) {
        options.contentType = 'application/json';
        options.payload = JSON.stringify(body);
    }

    var response = UrlFetchApp.fetch(SUPABASE_URL + path, options);
    return { code: response.getResponseCode(), text: response.getContentText() };
}

function messageDispatch_(data) {
    var session = authSession_(data.token);
    if (!session) return { ok: false, error: 'no_session' };
    if (String(data.op || '') === 'delete') return messageDelete_(data, session);
    return { ok: false, error: 'unknown_action' };
}

function messageDelete_(data, session) {
    var id = String(data.id || '').trim();
    var clientId = String(data.clientId || '').trim();
    var path = '';

    if (id) {
        path = '/rest/v1/messages?id=eq.' + encodeURIComponent(id) + '&select=id,chat_id&limit=1';
    } else if (clientId) {
        path = '/rest/v1/messages?client_id=eq.' + encodeURIComponent(clientId) + '&select=id,chat_id&limit=1';
    } else {
        return { ok: false, error: 'bad_id' };
    }

    var userJwt = supabaseJwt_({ uid: session.uid, nick: session.nick });
    var found = supabaseRest_(path, 'get', null, userJwt);
    if (found.code >= 300) {
        return { ok: false, error: 'db', status: found.code, detail: String(found.text).slice(0, 300) };
    }

    var rows = [];
    try { rows = JSON.parse(found.text || '[]'); } catch (e) { rows = []; }
    if (!rows.length) return { ok: true, deleted: false };
    var message = rows[0];

    var members = supabaseRest_(
        '/rest/v1/chat_members?chat_id=eq.' + encodeURIComponent(message.chat_id) +
        '&user_id=eq.' + encodeURIComponent(session.uid) + '&select=user_id&limit=1',
        'get',
        null,
        userJwt
    );
    if (members.code >= 300) {
        return { ok: false, error: 'db', status: members.code, detail: String(members.text).slice(0, 300) };
    }

    var list = [];
    try { list = JSON.parse(members.text || '[]'); } catch (e) { list = []; }
    if (!list.length) return { ok: false, error: 'not_member' };

    var del = supabaseRest_('/rest/v1/messages?id=eq.' + encodeURIComponent(message.id), 'delete');
    if (del.code >= 300) return { ok: false, error: 'delete_failed' };
    return { ok: true, deleted: true };
}


/* ------------------------------------------------------------------ push */

function pushDispatch_(data) {
    var session = authSession_(data.token);
    if (!session) return { ok: false, error: 'no_session' };

    var op = String(data.op || '');
    if (op === 'register') return pushRegister_(data, session);
    if (op === 'send') return pushSend_(data, session);
    return { ok: false, error: 'unknown_action' };
}

function pushSheet_() {
    var props = PropertiesService.getScriptProperties();
    var id = props.getProperty('SHEET_ID');
    if (!id) return null;

    var ss = SpreadsheetApp.openById(id);
    var sheet = ss.getSheetByName('PushTokens');
    if (!sheet) {
        sheet = ss.insertSheet('PushTokens');
        sheet.appendRow(['nick', 'token', 'updated']);
        sheet.setFrozenRows(1);
    }
    return sheet;
}

function pushRegister_(data, session) {
    var fcm = String(data.fcm || '').trim();
    if (!fcm) return { ok: false, error: 'bad_token' };

    var sheet = pushSheet_();
    if (!sheet) return { ok: false, error: 'no_sheet' };

    var values = sheet.getDataRange().getValues();
    var nick = String(session.nick).toLowerCase();

    for (var i = 1; i < values.length; i++) {
        if (String(values[i][0]).toLowerCase() === nick && String(values[i][1] || '') === fcm) {
            sheet.getRange(i + 1, 3).setValue(new Date());
            return { ok: true };
        }
    }

    sheet.appendRow([session.nick, fcm, new Date()]);
    return { ok: true };
}

function pushSend_(data, session) {
    var to = String(data.to || '').trim().toLowerCase();
    if (!to) return { ok: false, error: 'bad_to' };

    var sheet = pushSheet_();
    if (!sheet) return { ok: false, error: 'no_sheet' };

    var values = sheet.getDataRange().getValues();
    var tokens = [];

    for (var i = 1; i < values.length; i++) {
        if (String(values[i][0]).toLowerCase() === to) {
            var value = String(values[i][1] || '').trim();
            if (value && tokens.indexOf(value) === -1) tokens.push(value);
        }
    }

    if (!tokens.length) return { ok: false, error: 'no_token' };

    var props = PropertiesService.getScriptProperties();
    var service = props.getProperty('FCM_SERVICE_ACCOUNT');
    var serverKey = props.getProperty('FCM_SERVER_KEY');
    if (!service && !serverKey) return { ok: false, error: 'no_push_key' };

    var sent = 0;
    var last = null;
    for (var t = 0; t < tokens.length; t++) {
        last = service
            ? pushFcmV1_(service, tokens[t], data)
            : pushFcmLegacy_(serverKey, tokens[t], data);
        if (last && last.ok) sent++;
    }

    return {
        ok: sent > 0,
        sent: sent,
        total: tokens.length,
        code: last && last.code,
        text: last && last.text
    };
}

function pushFcmLegacy_(key, token, data) {
    var response = UrlFetchApp.fetch('https://fcm.googleapis.com/fcm/send', {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'key=' + key },
        payload: JSON.stringify({
            to: token,
            priority: 'high',
            data: {
                title: String(data.title || 'pps'),
                body: String(data.body || ''),
                nick: String(data.nick || ''),
                type: String(data.type || 'message'),
                tag: String(data.tag || '')
            }
        }),
        muteHttpExceptions: true
    });
    return {
        ok: response.getResponseCode() < 300,
        code: response.getResponseCode(),
        text: response.getContentText().slice(0, 300)
    };
}

function pushGoogleToken_(sa) {
    var now = Math.floor(Date.now() / 1000);
    var header = supabaseB64_(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    var claim = supabaseB64_(JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
    }));

    var unsigned = header + '.' + claim;
    var signature = Utilities.computeRsaSha256Signature(unsigned, sa.private_key);
    var jwt = unsigned + '.' + supabaseB64_(signature);

    var response = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
        method: 'post',
        payload: {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwt
        },
        muteHttpExceptions: true
    });

    try {
        var json = JSON.parse(response.getContentText());
        if (json.access_token) return json.access_token;
        return 'ERR:' + response.getContentText().slice(0, 300);
    } catch (e) {
        return 'ERR:' + response.getContentText().slice(0, 300);
    }
}

function pushFcmV1_(serviceJson, token, data) {
    var sa;
    try { sa = JSON.parse(serviceJson); } catch (e) { return { ok: false, error: 'bad_service' }; }

    var access = pushGoogleToken_(sa);
    if (!access) return { ok: false, error: 'no_access' };
    if (access.indexOf('ERR:') === 0) {
        return { ok: false, error: 'token', text: access.slice(4) };
    }

    var response = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/nkselove/messages:send', {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + access },
        payload: JSON.stringify({
            message: {
                token: token,
                data: {
                    title: String(data.title || 'pps'),
                    body: String(data.body || ''),
                    nick: String(data.nick || ''),
                    type: String(data.type || 'message'),
                    tag: String(data.tag || '')
                },
                android: { priority: 'high' },
                webpush: {
                    headers: { Urgency: 'high' }
                }
            }
        }),
        muteHttpExceptions: true
    });

    return { ok: response.getResponseCode() < 300, code: response.getResponseCode() };
}


/* ------------------------------------------------------------------ сессии */

/*
 * Supabase JWT (HS256). Секрет хранится в Script Properties и никогда
 * не попадает в клиент или репозиторий.
 */
function supabaseJwt_(user) {
    var secret = PropertiesService.getScriptProperties().getProperty('SUPABASE_JWT_SECRET');
    if (!secret) throw new Error('SUPABASE_JWT_SECRET is not set');

    var now = Math.floor(Date.now() / 1000);
    var header = supabaseB64_(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    var payload = supabaseB64_(JSON.stringify({
        sub: String(user.uid),
        role: 'authenticated',
        aud: 'authenticated',
        nick: String(user.nick),
        iat: now - 60,
        exp: now + 12 * 60 * 60
    }));

    var unsigned = header + '.' + payload;
    var signature = Utilities.computeHmacSha256Signature(unsigned, secret);
    return unsigned + '.' + supabaseB64_(signature);
}

function supabaseB64_(value) {
    var encoded = typeof value === 'string'
        ? Utilities.base64EncodeWebSafe(value, Utilities.Charset.UTF_8)
        : Utilities.base64EncodeWebSafe(value);
    return String(encoded).replace(/=+$/, '');
}

function authIssue_(uid, nick, role) {    var token = authRandom_(64);
    var now = new Date();

    var sheet = authOpen_(AUTH_SESS_SHEET);
    authCleanSessions_(sheet);
    sheet.appendRow([token, uid, safe_(nick), role, now, new Date(now.getTime() + AUTH_TTL_MS)]);

    return { ok: true, token: token, user: { nick: nick, role: role } };
}

function authSession_(token) {
    var value = String(token == null ? '' : token);
    if (!TOKEN_RE.test(value)) return null;

    var sheet = authOpen_(AUTH_SESS_SHEET);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return null;

    var index = headerIndex_(values[0]);
    var now = new Date().getTime();

    for (var row = 1; row < values.length; row++) {
        if (clean_(values[row][index.token]) !== value) continue;

        var expires = values[row][index.expires];
        if (Object.prototype.toString.call(expires) !== '[object Date]') return null;
        if (expires.getTime() < now) return null;

        return {
            uid: clean_(values[row][index.uid]),
            nick: clean_(values[row][index.nick]),
            role: clean_(values[row][index.role]) || 'user'
        };
    }

    return null;
}

function authLogout_(token) {
    var value = String(token == null ? '' : token);
    if (!TOKEN_RE.test(value)) return;

    var sheet = authOpen_(AUTH_SESS_SHEET);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return;

    var index = headerIndex_(values[0]);

    for (var row = values.length; row > 1; row--) {
        if (clean_(values[row - 1][index.token]) === value) {
            sheet.deleteRow(row);
            return;
        }
    }
}

/* Убираем истёкшие сессии, чтобы лист не рос бесконечно. */
function authCleanSessions_(sheet) {
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return;

    var index = headerIndex_(values[0]);
    var now = new Date().getTime();

    for (var row = values.length; row > 1; row--) {
        var expires = values[row - 1][index.expires];

        if (Object.prototype.toString.call(expires) !== '[object Date]' || expires.getTime() < now) {
            sheet.deleteRow(row);
        }
    }
}


/* ------------------------------------------------------------------ лимиты */

/* Общий счётчик: регистраций в окне. Не даёт завалить таблицу аккаунтами. */
function authRateAdd_(prop, max, windowMs) {
    var props = PropertiesService.getScriptProperties();
    var state = { n: 0, until: 0 };

    try {
        var raw = props.getProperty(prop);
        if (raw) state = JSON.parse(raw);
    } catch (error) { state = { n: 0, until: 0 }; }

    var now = new Date().getTime();
    state.n = Math.max(0, Number(state.n) || 0);

    /* Если в свойствах застряла дата из будущего (старый баг, ручная
       правка или переезд часов), не держим регистрацию заблокированной
       неделями — срезаем до нормального окна. */
    if (!isFinite(state.until) || state.until > now + windowMs) {
        state.until = now + windowMs;
    }

    if (state.until > now) {
        return { ok: false, minutes: Math.ceil((state.until - now) / 60000) };
    }

    if (state.until && state.until <= now) state = { n: 0, until: 0 };
    state.n += 1;

    if (state.n >= max) {
        props.setProperty(prop, JSON.stringify({ n: 0, until: now + windowMs }));
        return { ok: false, minutes: Math.ceil(windowMs / 60000) };
    }

    props.setProperty(prop, JSON.stringify(state));
    return { ok: true };
}


/* ==================================================================
 * АДМИНКА
 *
 * Страница /mypars/wishes/admin.html умеет удалять пожелания и книги
 * и прятать/показывать их. Пароль хранится ТОЛЬКО в свойствах скрипта
 * (Script Properties) — ни в репозитории, ни на странице его нет.
 *
 * Как включить (один раз):
 *   1. Запусти setAdminKey('свой-пароль')  —  или setup(), он сам
 *      сгенерирует случайный и напишет его в журнал выполнения.
 *   2. Разверни новую версию: Развернуть → Управление развёртываниями →
 *      карандаш → Версия: новая.
 *   3. Открой /mypars/wishes/admin.html и введи пароль.
 *
 * Оговорка: у Apps Script нет доступа к IP клиента, поэтому счётчик
 * неверных попыток общий. После ADMIN_MAX_TRY ошибок админка закрывается
 * для всех на ADMIN_LOCK_MS — перебор просто не успеет.
 * ================================================================== */

var ADMIN_PROP = 'ADMIN_KEY';
var ADMIN_FAIL_PROP = 'ADMIN_FAIL';
var ADMIN_MAX_TRY = 8;
var ADMIN_LOCK_MS = 10 * 60 * 1000;

/**
 * Задаёт админский пароль. Запусти один раз, подставив свой пароль:
 *   setAdminKey('мой-надёжный-пароль')
 */
function setAdminKey(key) {
    var value = String(key == null ? '' : key).trim();
    if (value.length < 6) {
        throw new Error('Пароль должен быть не короче 6 символов');
    }

    var props = PropertiesService.getScriptProperties();
    props.setProperty(ADMIN_PROP, value);
    props.deleteProperty(ADMIN_FAIL_PROP);

    Logger.log('Админ-пароль сохранён в свойствах скрипта (в репозитории его нет).');
    return 'ok';
}

function adminStoredKey_() {
    return String(PropertiesService.getScriptProperties().getProperty(ADMIN_PROP) || '').trim();
}

function adminFailState_() {
    try {
        var raw = PropertiesService.getScriptProperties().getProperty(ADMIN_FAIL_PROP);
        var data = raw ? JSON.parse(raw) : null;
        if (!data || typeof data !== 'object') return { n: 0, until: 0 };
        return { n: Number(data.n) || 0, until: Number(data.until) || 0 };
    } catch (error) {
        return { n: 0, until: 0 };
    }
}

function adminSaveFail_(state) {
    PropertiesService.getScriptProperties().setProperty(ADMIN_FAIL_PROP, JSON.stringify(state));
}

function adminCheck_(key) {
    var stored = adminStoredKey_();

    /* Пароль не задан - админка закрыта всегда, а не «на всякий случай». */
    if (!stored) return { ok: false, error: 'no_key' };

    var fail = adminFailState_();
    var now = new Date().getTime();

    if (fail.until > now) {
        return { ok: false, error: 'locked', minutes: Math.ceil((fail.until - now) / 60000) };
    }

    var given = String(key == null ? '' : key);
    if (given === stored) {
        adminSaveFail_({ n: 0, until: 0 });
        return { ok: true };
    }

    fail.n += 1;

    if (fail.n >= ADMIN_MAX_TRY) {
        adminSaveFail_({ n: 0, until: now + ADMIN_LOCK_MS });
        return { ok: false, error: 'locked', minutes: Math.ceil(ADMIN_LOCK_MS / 60000) };
    }

    adminSaveFail_({ n: fail.n, until: 0 });
    return { ok: false, error: 'bad_key', tries_left: ADMIN_MAX_TRY - fail.n };
}


function adminDispatch_(data) {
    var auth = adminCheck_(data.key);

    if (!auth.ok) {
        var answer = { ok: false, error: auth.error };
        if (auth.minutes) answer.minutes = auth.minutes;
        if (auth.tries_left != null) answer.tries_left = auth.tries_left;
        return answer;
    }

    var op = String(data.op || 'list');
    var target = String(data.target || 'wishes');

    /* Разовая настройка секрета капчи книг (вызывается владельцем с ключом
     * админки; значение хранится только в Script Properties). */
    if (op === 'set_books_secret') {
        var sec = String(data.secret || '').trim();
        if (!/^[0-9a-fA-F]{32,128}$/.test(sec)) return { ok: false, error: 'bad_secret' };
        PropertiesService.getScriptProperties().setProperty(BOOKS_CAPTCHA_PROP, sec);
        return { ok: true };
    }

    if (op === 'list') {
        return { ok: true, items: target === 'books' ? adminListBooks_() : adminListWishes_() };
    }

    /* Правка полей (книги и пожелания). Отдельно от set/delete: там id и
     * один флаг, здесь произвольный набор полей из белого списка. */
    if (op === 'update') {
        return adminUpdate_(target, limit_(data.id, 60), data.fields);
    }

    /* Сначала операция, потом id: иначе опечатка в op выглядит как «пустой id». */
    if (op !== 'delete' && op !== 'set') {
        return { ok: false, error: 'unknown_op' };
    }

    var id = limit_(data.id, 60);
    if (!id) return { ok: false, error: 'bad_id' };

    if (op === 'delete') return adminDelete_(target, id);

    return adminSet_(target, id, data.value);
}


function adminSheet_(target) {
    return target === 'books' ? openSheet_() : wishSheet_();
}

function adminListWishes_() {
    var sheet = adminSheet_('wishes');
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return [];

    /* IP/UA из append-only журнала (последняя запись по id пожелания). */
    var ipMap = {};
    try {
        var logSheet = wishAuxSheet_(WISH_LOG_SHEET, WISH_LOG_HEADERS);
        var logValues = logSheet.getDataRange().getValues();
        for (var lr = 1; lr < logValues.length; lr++) {
            var lid = clean_(logValues[lr][9]);
            if (!lid) continue;
            ipMap[lid] = {
                ip: clean_(logValues[lr][1]),
                country: clean_(logValues[lr][2]),
                city: clean_(logValues[lr][3]),
                asn: clean_(logValues[lr][4]),
                ua: clean_(logValues[lr][5])
            };
        }
    } catch (e) { /* журнала ещё нет — старые пожелания без IP */ }

    var index = headerIndex_(values[0]);
    var items = [];

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        var text = clean_(line[index.text]);
        if (!text && !clean_(line[index.id])) continue;
        var wishId = clean_(line[index.id]);
        var meta = ipMap[wishId] || {};

        items.push({
            row: row + 1,
            id: wishId,
            text: text.slice(0, WISH_MAX_LEN),
            name: clean_(line[index.name]),
            kind: clean_(line[index.kind]),
            likes: Math.max(0, Number(line[index.likes]) || 0),
            reply: index.reply != null ? clean_(line[index.reply]).slice(0, WISH_REPLY_MAX) : '',
            approved: isApproved_(line[index.approved]),
            added: dateText_(line[index.added]),
            ip: meta.ip || '',
            country: meta.country || '',
            city: meta.city || '',
            asn: meta.asn || '',
            ua: meta.ua || ''
        });
    }

    items.sort(function (a, b) { return b.row - a.row; });
    return items;
}

function adminListBooks_() {
    var sheet = adminSheet_('books');
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return [];

    var index = headerIndex_(values[0]);
    var items = [];

    for (var row = 1; row < values.length; row++) {
        var line = values[row];
        var title = clean_(line[index.title]);
        var driveId = clean_(line[index.driveId]);
        if (!title && !driveId) continue;

        items.push({
            row: row + 1,
            id: clean_(line[index.id]) || ('drive-' + driveId),
            title: title.slice(0, 160),
            subtitle: clean_(line[index.subtitle]).slice(0, 160),
            author: clean_(line[index.author]).slice(0, 160),
            subject: clean_(line[index.subject]).slice(0, 80),
            course: clean_(line[index.course]).slice(0, 40),
            driveId: driveId,
            approved: isApproved_(line[index.approved]),
            added: dateText_(line[index.added])
        });
    }

    items.sort(function (a, b) { return b.row - a.row; });
    return items;
}

/* Находит строку по id и возвращает её позицию (нумерация с 1). */
function adminFindRow_(sheet, id) {
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return null;

    var index = headerIndex_(values[0]);

    for (var row = 1; row < values.length; row++) {
        if (clean_(values[row][index.id]) === id) {
            return { row: row + 1, index: index };
        }
    }

    return null;
}

function adminDelete_(target, id) {
    var sheet = adminSheet_(target);
    var found = adminFindRow_(sheet, id);
    if (!found) return { ok: false, error: 'not_found' };

    sheet.deleteRow(found.row);
    return { ok: true, deleted: id };
}

function adminSet_(target, id, value) {
    var sheet = adminSheet_(target);
    var found = adminFindRow_(sheet, id);
    if (!found) return { ok: false, error: 'not_found' };

    var approved = value === true || value === 'true' || value === 1;
    sheet.getRange(found.row, found.index.approved + 1).setValue(approved);

    return { ok: true, id: id, approved: approved };
}

/* Поля, которые админка может менять. Всё остальное (id, лайки, даты)
 * не трогаем: это служебные колонки. */
var ADMIN_BOOK_FIELDS = {
    title: 160,
    subtitle: 160,
    author: 160,
    subject: 80,
    course: 40
};

var ADMIN_WISH_FIELDS = {
    text: WISH_MAX_LEN,
    name: WISH_MAX_NAME,
    kind: 16,
    reply: WISH_REPLY_MAX
};

function adminUpdate_(target, id, fields) {
    if (!id) return { ok: false, error: 'bad_id' };
    if (!fields || typeof fields !== 'object') return { ok: false, error: 'bad_fields' };

    var sheet = adminSheet_(target);
    var found = adminFindRow_(sheet, id);
    if (!found) return { ok: false, error: 'not_found' };

    var spec = target === 'books' ? ADMIN_BOOK_FIELDS : ADMIN_WISH_FIELDS;
    var updated = {};

    Object.keys(spec).forEach(function (name) {
        if (!Object.prototype.hasOwnProperty.call(fields, name)) return;

        var col = found.index[name];
        if (col == null) return;   /* в листе нет такой колонки */

        var value = wishSafe_(fields[name], spec[name]);

        /* kind — закрытый список: иначе на сайте появится незнакомая метка. */
        if (name === 'kind' && WISH_KINDS.indexOf(value) === -1) return;

        /* Пустой текст пожелания не сохраняем: строка станет невидимой. */
        if (name === 'text' && !value) return;

        sheet.getRange(found.row, col + 1).setValue(value);
        updated[name] = value;
    });

    if (!Object.keys(updated).length) return { ok: false, error: 'nothing_to_update' };

    return { ok: true, id: id, updated: updated };
}

/* ==================================================================
 *  СТАТИСТИКА ПОСЕЩЕНИЙ
 *
 *  Одна строка на визит: время, дата, домен, анонимный id устройства,
 *  путь. Ники, IP и прочее не пишем — только счётчики.
 *
 *  Посмотреть цифры:
 *    .../exec?action=stats
 *  или глазами: лист ANALYTICS в той же таблице.
 * ================================================================== */

var STATS_SHEET = 'ANALYTICS';
var STATS_HEADERS = ['ts', 'date', 'host', 'vid', 'page'];

function statsSheet_() {
    var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
    if (!id) throw new Error('Сначала вызови setup()');

    var ss = SpreadsheetApp.openById(id);
    return authPrepare_(ss, STATS_SHEET, STATS_HEADERS, [150, 110, 150, 150, 220]);
}

function statsHit_(data) {
    var now = new Date();
    var sheet = statsSheet_();

    /* Апостроф заставляет Таблицы хранить дату текстом: иначе ячейка
     * превращается в Date, и статистика группируется по дню недели. */
    sheet.appendRow([
        now,
        "'" + Utilities.formatDate(now, timezone_(), 'yyyy-MM-dd'),
        limit_(data.host, 40),
        limit_(data.vid, 40),
        limit_(data.page, 120)
    ]);

    return { ok: true };
}

function statsRead_() {
    var sheet = statsSheet_();
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return { total: 0, uniques: 0, days: [] };

    var index = headerIndex_(values[0]);
    var byDay = {};
    var seen = {};

    for (var row = 1; row < values.length; row++) {
        var rawDay = values[row][index.date];
        var day = Object.prototype.toString.call(rawDay) === '[object Date]'
            ? Utilities.formatDate(rawDay, timezone_(), 'yyyy-MM-dd')
            : String(rawDay || '').slice(0, 10);
        if (!day) continue;

        byDay[day] = byDay[day] || { date: day, hits: 0, uniques: 0 };
        byDay[day].hits++;

        var key = day + '|' + String(values[row][index.vid] || '');
        if (!seen[key]) {
            seen[key] = true;
            byDay[day].uniques++;
        }
    }

    var days = Object.keys(byDay).sort().slice(-30);
    var total = 0;
    var list = days.map(function (day) {
        total += byDay[day].hits;
        return byDay[day];
    });

    return { total: total, days: list };
}

