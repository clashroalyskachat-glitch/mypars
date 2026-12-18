/*
 * Доска пожеланий - адрес «сервера».
 *
 * Это отдельный проект Apps Script с отдельной таблицей (лист «Пожелания»).
 * Библиотека осталась на своём старом адресе в books.js — два проекта
 * не мешают друг другу.
 *
 * Запросы идут через Cloudflare-воркер nkse-wishes-proxy: он добавляет
 * реальный IP/User-Agent (их Google Apps Script не видит) и пересылает
 * в Apps Script. Пустая строка выключает отправку: доска станет только для чтения.
 */

window.WISHES_API = 'https://nkse-wishes-proxy.legendaveka777.workers.dev/';
