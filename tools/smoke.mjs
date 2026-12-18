
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

const errors = [];
const check = (ok, message) => {
    if (!ok) errors.push(message);
};

const read = (rel) => fs.readFileSync(path.join(DIST, rel));
const exists = (rel) => fs.existsSync(path.join(DIST, rel));

const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');

const cssMatches = [...html.matchAll(/<link[^>]+href="(style\.[0-9a-f]{8}\.css)"/g)].map((m) => m[1]);
const themeMatches = [...html.matchAll(/<script[^>]+src="(theme\.[0-9a-f]{8}\.js)"/g)].map((m) => m[1]);
const appMatches = [...html.matchAll(/<script[^>]+src="(app\.[0-9a-f]{8}\.js)"/g)].map((m) => m[1]);

check(cssMatches.length === 1, `expected 1 hashed stylesheet, found ${cssMatches.length}`);
check(themeMatches.length === 1, `expected 1 theme bundle, found ${themeMatches.length}`);
check(appMatches.length === 1, `expected 1 app bundle, found ${appMatches.length}`);
check(!/src="(?:app|theme|settings|motion)\.js"/.test(html), 'shell still references unbundled scripts');
check(!/href="(?:app|theme|motion)\.css"/.test(html), 'shell still references unbundled stylesheets');

for (const rel of [...cssMatches, ...themeMatches, ...appMatches]) {
    check(exists(rel), `missing bundle referenced by shell: ${rel}`);
}

check(exists('schedule.json'), 'dist/schedule.json missing');
if (exists('schedule.json')) {
    try {
        const data = JSON.parse(read('schedule.json').toString('utf8'));
        // dist-файл едет в компактной схеме v2: группы лежат в data.g.
        const groups = data.v === 2 && data.g ? Object.keys(data.g) : Object.keys(data);
        check(groups.length > 10, `schedule.json has only ${groups.length} groups`);
    } catch (err) {
        errors.push('schedule.json is not valid JSON: ' + err.message);
    }
}

const dagPath = path.join(DIST, 'manifest.dag.json');
check(fs.existsSync(dagPath), 'manifest.dag.json missing');
if (fs.existsSync(dagPath)) {
    const dag = JSON.parse(fs.readFileSync(dagPath, 'utf8'));
    for (const [rel, expected] of Object.entries(dag.files || {})) {
        if (!exists(rel)) {
            errors.push(`manifest lists missing file: ${rel}`);
            continue;
        }
        const actual = crypto.createHash('sha256').update(read(rel)).digest('hex').slice(0, 8);
        check(actual === expected, `hash mismatch for ${rel}: ${actual} != ${expected}`);
    }
}

const sw = fs.readFileSync(path.join(DIST, 'sw.js'), 'utf8');
const precacheMatch = sw.match(/const PRECACHE = (\[[\s\S]*?\]);/);
check(!!precacheMatch, 'sw.js has no PRECACHE list');
if (precacheMatch) {
    const list = JSON.parse(precacheMatch[1]);
    check(list.length > 0, 'PRECACHE is empty');
    for (const rel of list) {
        if (rel === './') continue;
        check(exists(rel), `PRECACHE lists missing file: ${rel}`);
    }
    check(list.includes('index.html'), 'PRECACHE does not include index.html');
}

if (errors.length) {
    console.error('smoke test failed:');
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
}

console.log('smoke test passed: shell wired, ' + (cssMatches[0] + ' + ' + themeMatches[0] + ' + ' + appMatches[0]));
