/*
 * Predeploy для `firebase deploy --only hosting`.
 *
 * Раньше здесь стоял `npm run build:firebase`, то есть полный билд. В CI это
 * означало вторую сборку подряд: шаг «Build dist» уже собрал dist/, а Firebase
 * запускал его заново. Теперь собираем только если dist/ действительно нет
 * (ручной деплой с чистого клона), иначе — только раскладываем layout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist', 'index.html');
const LAYOUT = path.join(HERE, 'firebase_layout.mjs');

if (!fs.existsSync(DIST)) {
    console.log('firebase predeploy: dist/ нет — собираю');
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
} else {
    console.log('firebase predeploy: dist/ уже собран — пропускаю сборку');
}

execFileSync(process.execPath, [LAYOUT], { cwd: ROOT, stdio: 'inherit' });
