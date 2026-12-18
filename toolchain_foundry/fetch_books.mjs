#!/usr/bin/env node
/*
 * Снимок списка книг из Google Apps Script в library/books.json.
 *
 * Зачем: библиотека при первом визите (без localStorage-кэша) сразу
 * подтягивает этот файл, а не ждёт 1-3 секунды ответа Apps Script.
 * Живой список всё равно обновляется в фоне после загрузки страницы.
 *
 * Запуск: node toolchain_foundry/fetch_books.mjs
 * В CI шаг идёт с continue-on-error: если Google не ответил, остаётся
 * закоммиченный снимок.
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const API = 'https://script.google.com/macros/s/AKfycbyLgfwIeyM6irptQU_4I3giVfX2AO0wPCnkGtMRa_GrKBHGdUu9n23u0YEnOA7WtG1z/exec?action=list';
const TIMEOUT_MS = 10000;
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'library', 'books.json');

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

let data;
try {
    const response = await fetch(API, { redirect: 'follow', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = await response.json();
} finally {
    clearTimeout(timer);
}

if (!data || data.ok !== true || !Array.isArray(data.books)) {
    throw new Error('Apps Script вернул неожиданный ответ (нет ok/books)');
}

/* Компактно: файл отдаётся пользователям, отступы тут ни к чему. */
await writeFile(OUT, JSON.stringify(data) + '\n');
console.log(`library/books.json: ${data.books.length} книг`);
