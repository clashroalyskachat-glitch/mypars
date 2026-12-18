# books-pages — конвертер книг в постраничные AVIF + WebP

Утилита на C++ (`pack.cpp`, libavif + libwebp + poppler) готовит книгу для
быстрой читалки библиотеки: PDF → `001.avif…` (основной, в 2–2.5 раза легче
JPEG) + `001.webp…` (запасной для старых браузеров, если качество WebP > 0)
+ `index.json`.

`autopack.mjs` — автоматика для CI (шаг «Auto-pack new library books» в
`update_and_deploy.yml`): находит в `library/books.json` книги, для которых в
`mypars-books` ещё нет `pages/<driveId>/index.json`, скачивает PDF с Drive,
собирает `bookpack`, пакует и коммитит новую папку в `mypars-books`
(SSH-ключ `BOOKS_DEPLOY_KEY`). Дальше GitHub Pages сам публикует страницы.
То есть книга, добавленная через админку/сайт, через ~15 минут (следующий
запуск workflow) читается уже мгновенно, без pdf.js.

Зачем: обычный сценарий читает PDF с Google Drive кусками через прокси — это
зависит от сети и Google. Готовые страницы же лежат статикой (репозиторий
`mypars-books` на GitHub Pages и зеркало Firebase `nkselove-books.web.app`),
открываются мгновенно и не требуют pdf.js.

## Сборка и запуск

```bash
cd toolchain_foundry/books-pages
g++ -O2 -std=c++17 -o bookpack pack.cpp $(pkg-config --cflags --libs libwebp libavif)
./bookpack book.pdf /tmp/out 1000 48 45
#                        ширина  WebP  AVIF качество
```

Нужны: `g++`, `libwebp-dev`, `libavif-dev`, `poppler-utils` (`pdftoppm`).

Скорость: книга на 303 страницы (68 МБ) пакуется ~1 минуту; средний вес
страницы — 84 КБ AVIF (1000×1337) + 120 КБ WebP; вся книга 25 МБ AVIF.

## Куда положить результат

```
mypars-books/pages/<driveId из books.js или Google-таблицы>/
    001.webp
    …
    index.json
```

Залить в репозиторий `clashroalyskachat-glitch/mypars-books` (GitHub Pages) и
при желании продублировать на Firebase Hosting (`nkselove-books`) — читалка
сама выбирает, какой из двух хостов ответил первым. Книги без папки в
`mypars-books` читаются старым способом через pdf.js + Drive.
