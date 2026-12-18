# books-pages — конвертер книг в постраничные WebP

Утилита на C++ (`pack.cpp`, libwebp + poppler) готовит книгу для быстрой
читалки библиотеки: PDF → `001.webp … NNN.webp` + `index.json`.

Зачем: обычный сценарий читает PDF с Google Drive кусками через прокси — это
зависит от сети и Google. Готовые страницы же лежат статикой (репозиторий
`mypars-books` на GitHub Pages и зеркало Firebase `nkselove-books.web.app`),
открываются мгновенно и не требуют pdf.js.

## Сборка и запуск

```bash
cd toolchain_foundry/books-pages
g++ -O2 -std=c++17 -o bookpack pack.cpp -lwebp
./bookpack book.pdf /tmp/out 72        # 72 — качество WebP
```

Нужны: `g++`, `libwebp-dev`, `poppler-utils` (`pdftoppm`).

Скорость: книга на 303 страницы (68 МБ) пакуется ~35 секунд; средний вес
страницы 190 КБ при 144 dpi (1191×1592).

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
