
import { transform } from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');


const THEME_FILES = ['theme.js'];
const APP_FILES = ['app.js', 'motion.js', 'exports.bridge.js'];
const SETTINGS_FILES = ['settings.js'];
const CSS_LAYERS = [
    'css_architecture/00_fonts.css',
    'css_architecture/00_structural.css',
    'css_architecture/01_semantic_theme.css',
    'css_architecture/02_motion.css',
    'css_architecture/03_page.css',
];


const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');
const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
const kb = (n) => (n / 1024).toFixed(1) + ' KB';

async function emit(rel, contents) {
    const file = path.join(DIST, rel);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, contents);
    return { rel, size: Buffer.byteLength(contents) };
}

async function copy(rel) {
    const from = path.join(ROOT, rel);
    if (!fs.existsSync(from)) return null;
    await fsp.mkdir(path.dirname(path.join(DIST, rel)), { recursive: true });
    await fsp.cp(from, path.join(DIST, rel), { recursive: true });
    return rel;
}


async function main() {
    await fsp.rm(DIST, { recursive: true, force: true });
    await fsp.mkdir(DIST, { recursive: true });

    const report = [];

    const themeSrc = THEME_FILES.map(read).join('\n;\n');
    const themeBundle = await transform(themeSrc, { loader: 'js', minify: true, target: 'es2019' });
    const themeHash = hash(themeBundle.code);
    const themeName = `theme.${themeHash}.js`;
    report.push(await emit(themeName, themeBundle.code));

    const appSrc = APP_FILES.map(read).join('\n;\n');
    const appBundle = await transform(appSrc, { loader: 'js', minify: true, target: 'es2019' });
    const appHash = hash(appBundle.code);
    const appName = `app.${appHash}.js`;
    report.push(await emit(appName, appBundle.code));

    const settingsSrc = SETTINGS_FILES.map(read).join('\n;\n');
    const settings = await transform(settingsSrc, { loader: 'js', minify: true, target: 'es2019' });
    const settingsHash = hash(settings.code);
    const settingsName = `settings.${settingsHash}.js`;
    report.push(await emit(settingsName, settings.code));

const vendor = await transform(read('vendor/snapdom.js'), {
    loader: 'js',
    minify: true,
    target: 'es2019',
});
const snapdomHash = hash(vendor.code);
const snapdomName = `snapdom.${snapdomHash}.js`;
report.push(await emit(snapdomName, vendor.code));

    const cssSrc = CSS_LAYERS.map(read).join('\n');
    const css = await transform(cssSrc, { loader: 'css', minify: true, target: 'es2019' });
    const cssHash = hash(css.code);
    const styleName = `style.${cssHash}.css`;
    report.push(await emit(styleName, css.code));

    /* --- HTML shell: swap 3 css + 4 js for 1 + 1 --- */
    let html = await fsp.readFile(path.join(SRC, 'index.html'), 'utf8');
    html = html
        // three stylesheets, two of them far from the first -> replace each tag
        .replace(
            /[ \t]*<link rel="stylesheet" href="app\.css">/,
            `    <link rel="stylesheet" href="${styleName}">`
        )
        .replace(/[ \t]*<link rel="stylesheet" href="theme\.css">[ \t]*\r?\n/, '')
        .replace(/[ \t]*<link rel="stylesheet" href="motion\.css">[ \t]*\r?\n/, '')
        // boot runs in <head> before paint; the rest is one deferred kernel
        .replace(
            /[ \t]*<script src="theme\.js"><\/script>/,
            `    <script src="${themeName}"></script>`
        )
        .replace(/[ \t]*<script src="app\.js"><\/script>[ \t]*\r?\n/, '')
        .replace(/[ \t]*<script src="settings\.js"><\/script>[ \t]*\r?\n/, '')
        .replace(
            /[ \t]*<script src="motion\.js"><\/script>/,
            `<script src="${appName}" data-settings="${settingsName}" data-snapdom="${snapdomName}"></script>`
        );

    if (/href="(?:app|theme|motion)\.css"/.test(html) || /src="(?:app|theme|settings|motion)\.js"/.test(html)) {
        throw new Error('HTML shell rewrite failed: old asset tags still present');
    }
    report.push(await emit('index.html', html));

    /* --- static shell assets --- */
    for (const rel of [
        'schedule.json',
        'manifest.json',
        'icon.svg',
        '.nojekyll',
        'assets',
        'library',
        'wishes',
        'messenger',
    ]) {
        await copy(rel);
    }

    /* messenger: в прод не едут dev-скрипты и SQL-схема Supabase */
    for (const rel of [
        'messenger/dev-server.mjs',
        'messenger/dev-smoke.mjs',
        'messenger/README.md',
        'messenger/UX_RESEARCH.md',
        'messenger/ARCHITECTURE.md',
        'messenger/SPEED.md',
        'messenger/WORLD_STACK.md',
        'messenger/MAX_SPEED.md',
        'messenger/ONBOARDING_RESEARCH.md',
        'messenger/UX_500.md',
    ]) {
        await fsp.rm(path.join(DIST, rel), { force: true });
    }
    await fsp.rm(path.join(DIST, 'messenger', 'supabase'), { recursive: true, force: true });
    await fsp.rm(path.join(DIST, 'messenger', 'edge'), { recursive: true, force: true });
    // Дубли без ссылок (index.html подключает app.v35.js / styles.v35.css) и
    // backend Apps Script, которому нечего делать на статическом хостинге.
    for (const rel of ['messenger/app.js', 'messenger/styles.css']) {
        await fsp.rm(path.join(DIST, rel), { force: true });
    }
    await fsp.rm(path.join(DIST, 'library', 'backend'), { recursive: true, force: true });

    const dataPath = path.join(DIST, 'schedule.json');
    if (fs.existsSync(dataPath)) {
        const schedule = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
        const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
        const groups = {};
        Object.keys(schedule).forEach((group) => {
            const week = schedule[group] || {};
            groups[group] = days.map((day) =>
                (week[day] || []).map((lesson) => {
                    const row = [
                        lesson.number,
                        lesson.time,
                        lesson.subject,
                        lesson.teacher,
                        lesson.room,
                    ];
                    if (lesson.subgroups && lesson.subgroups.length > 1) {
                        row.push(lesson.subgroups.map((s) => [s.teacher, s.room]));
                    } else {
                        row.push(null);
                    }
                    if (lesson.substituted) row.push(1);
                    return row;
                })
            );
        });
        fs.writeFileSync(dataPath, JSON.stringify({ v: 2, d: days, g: groups }), 'utf8');
    }

    /* --- service worker: manifest is baked in at build time --- */
    const precache = [
        './',
        'index.html',
        styleName,
        themeName,
        appName,
        settingsName,
        'manifest.json',
        'icon.svg',
    ];
    const version = hash(
        precache.join('|') +
        appHash +
        settingsHash +
        cssHash +
        ['app.js', 'config.js', 'styles.css', 'index.html', 'jsqr.min.js']
            .map((file) => hash(fs.readFileSync(path.join(ROOT, 'messenger', file))))
            .join('')
    );
    const swTemplate = await fsp.readFile(path.join(SRC, 'sw.template.js'), 'utf8');
    const sw = swTemplate
        .replace('__VERSION__', `nkse-${version}`)
        .replace('__PRECACHE__', JSON.stringify(precache, null, 4));
    report.push(await emit('sw.js', sw));

    const dag = {
        build: version,
        bundles: {
            theme: themeName,
            app: appName,
            settings: settingsName,
            style: styleName,
            serviceWorker: 'sw.js',
        },
        files: {},
    };
    for (const item of report) {
        const buf = await fsp.readFile(path.join(DIST, item.rel));
        dag.files[item.rel] = hash(buf);
    }
    await emit('manifest.dag.json', JSON.stringify(dag, null, 2));

    /* --- report --- */
    const totalBundle = themeBundle.code.length + appBundle.code.length + css.code.length;
    console.log('build ' + version);
    for (const item of report) {
        console.log('  ' + item.rel.padEnd(24) + kb(item.size));
    }
    console.log('  bundles total           ' + kb(totalBundle));
    console.log('  html                    ' + kb(html.length));
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
