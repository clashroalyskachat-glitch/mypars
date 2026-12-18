#!/usr/bin/env node
/*
 * Автоупаковка новых книг библиотеки в постраничные AVIF.
 *
 * Запускается в CI (update_and_deploy.yml) после обновления library/books.json.
 * Для каждой книги из общего списка, у которой ещё нет pages/<driveId>/index.json
 * на GitHub Pages (репозиторий mypars-books), скрипт:
 *   1) ставит poppler/libavif/libwebp и компилирует C++ bookpack;
 *   2) скачивает PDF с Google Drive;
 *   3) рендерит/сжимает страницы в AVIF (bookpack, 1000 px, q45);
 *   4) коммитит новую папку в mypars-books (SSH-деплой-ключ BOOKS_DEPLOY_KEY).
 * GitHub Pages сам публикует изменения, и читалка сразу подхватывает новые
 * страницы без pdf.js/Drive.
 *
 * Если упаковывать нечего — выходит за 1–2 секунды, ничего не устанавливая.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PAGES_BASE = 'https://clashroalyskachat-glitch.github.io/mypars-books/pages/';
const REPO = 'git@github.com:clashroalyskachat-glitch/mypars-books.git';
const MAX_PER_RUN = 2;
const PACK_CPP = path.join(ROOT, 'toolchain_foundry', 'books-pages', 'pack.cpp');

const log = (...a) => console.log('[autopack]', ...a);
const run = (cmd, args, opts = {}) =>
    execFileSync(cmd, args, { stdio: 'inherit', ...opts });

function have(bin) {
    return spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0;
}

async function hasPages(id) {
    try {
        const res = await fetch(PAGES_BASE + encodeURIComponent(id) + '/index.json', {
            signal: AbortSignal.timeout(8000),
        });
        return res.ok;
    } catch (e) {
        return false;
    }
}

let books = [];
try {
    const data = JSON.parse(readFileSync(path.join(ROOT, 'library', 'books.json'), 'utf8'));
    books = Array.isArray(data.books) ? data.books : [];
} catch (e) {
    log('нет library/books.json:', e.message);
    process.exit(0);
}

const missing = [];
const seen = new Set();
for (const b of books) {
    const id = String(b.driveId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (await hasPages(id)) continue;
    missing.push({ id, title: b.title || id });
}

if (!missing.length) {
    log('все книги уже с постраничными страницами');
    process.exit(0);
}

const todo = missing.slice(0, MAX_PER_RUN);
log('нужно упаковать:', todo.map((b) => b.title).join(', '));

const key = process.env.BOOKS_DEPLOY_KEY;
if (!key) {
    log('BOOKS_DEPLOY_KEY не задан — пропускаю');
    process.exit(0);
}

const work = path.join(os.tmpdir(), 'autopack');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

const keyPath = path.join(work, 'deploy_key');
writeFileSync(keyPath, key.trim() + '\n', { mode: 0o600 });
const gitEnv = {
    ...process.env,
    GIT_SSH_COMMAND:
        `ssh -i ${keyPath} -o StrictHostKeyChecking=no ` +
        `-o UserKnownHostsFile=/dev/null -o IdentityAgent=none`,
};

/* --- инструменты: poppler + libavif + libwebp + g++ --- */
const pcOk =
    spawnSync('pkg-config', ['--exists', 'libwebp'], { stdio: 'ignore' }).status === 0 &&
    spawnSync('pkg-config', ['--exists', 'libavif'], { stdio: 'ignore' }).status === 0;

if (!have('pdftoppm') || !have('g++') || !have('pkg-config') || !pcOk) {
    log('ставлю poppler/libavif/libwebp/g++');
    run('sudo', ['apt-get', 'update', '-qq']);
    run('sudo', [
        'apt-get', 'install', '-y', '-qq', '--no-install-recommends',
        'poppler-utils', 'libwebp-dev', 'libavif-dev', 'g++', 'pkg-config',
    ]);
}

const bin = path.join(work, 'bookpack');
const pc = spawnSync('pkg-config', ['--cflags', '--libs', 'libwebp', 'libavif'], {
    encoding: 'utf8',
}).stdout.trim().split(/\s+/).filter(Boolean);
log('собираю bookpack...');
run('g++', ['-O2', '-std=c++17', '-o', bin, PACK_CPP, ...pc]);

/* --- клонируем репозиторий со страницами (обычный shallow-клон) --- */
const repoDir = path.join(work, 'books');
log('клонирую mypars-books...');
run('git', ['clone', '--depth', '1', '--single-branch', REPO, repoDir], { env: gitEnv });

/* Pages мог ещё не перестроиться после прошлого пуша — проверяем сам репозиторий. */
const fresh = todo.filter((item) => {
    if (existsSync(path.join(repoDir, 'pages', item.id, 'index.json'))) {
        log('уже есть в репозитории, пропускаю:', item.title);
        return false;
    }
    return true;
});
if (!fresh.length) {
    log('все нужные книги уже в репозитории');
    rmSync(work, { recursive: true, force: true });
    process.exit(0);
}

const packed = [];
for (const item of fresh) {
    const id = item.id;
    const pdf = path.join(work, id + '.pdf');
    log(`скачиваю PDF: ${item.title}`);
    try {
        run('curl', [
            '-4', '-L', '-s', '--retry', '3', '--max-time', '900',
            '-o', pdf,
            `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download`,
        ]);
        const head = readFileSync(pdf).subarray(0, 5).toString('latin1');
        if (head !== '%PDF-') throw new Error('это не PDF (нет доступа к файлу?)');

        const outDir = path.join(repoDir, 'pages', id);
        rmSync(outDir, { recursive: true, force: true });
        mkdirSync(outDir, { recursive: true });
        log(`пакую ${item.title}...`);
        run(bin, [pdf, outDir, '1000', '0', '45'], { env: { ...process.env, TMPDIR: work } });
        if (!existsSync(path.join(outDir, 'index.json'))) throw new Error('bookpack не создал index.json');
        packed.push(id);
    } catch (e) {
        log(`ошибка с «${item.title}»: ${e.message}`);
    } finally {
        rmSync(pdf, { force: true });
    }
}

if (!packed.length) {
    log('ничего не упаковано');
    rmSync(work, { recursive: true, force: true });
    process.exit(0);
}

log('коммичу и пушу:', packed.join(', '));
run('git', ['add', ...packed.map((id) => 'pages/' + id)], { cwd: repoDir });
run('git', ['-c', 'user.name=mypars-ci', '-c', 'user.email=actions@github.com',
    'commit', '-m', 'Auto-pack: ' + packed.join(', ')], { cwd: repoDir });
run('git', ['push', 'origin', 'HEAD:main'], { cwd: repoDir, env: gitEnv });
log('готово. GitHub Pages обновит страницы в течение минуты.');

rmSync(work, { recursive: true, force: true });
