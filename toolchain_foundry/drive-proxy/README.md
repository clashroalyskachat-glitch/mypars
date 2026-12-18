# nkse-drive-proxy

Крошечный Cloudflare Worker: Range-прокси к Google Drive для книжной читалки
`library/reader.js`.

## Зачем

Браузер на каждом кросс-доменном запросе шлёт `Sec-Fetch-Site: cross-site`, и
`drive.usercontent.google.com` отвечает на это **403** (проверено: без
заголовка — 206, с ним — 403). Поэтому читалка не может тянуть PDF напрямую
с Drive.

Воркер ходит к Drive со стороны Cloudflare (там браузерных `Sec-Fetch-*` нет),
а сайту возвращает ответ с CORS-заголовками. Своего хранилища нет — только
пересылка `GET`/`HEAD` с `Range` и проброс `Content-Length`, `Content-Range`,
`Accept-Ranges`, `Content-Type`.

Если воркер развёрнут на своём домене (не `*.workers.dev`), работает ещё и
краевой кэш Cloudflare на куски файла (на `workers.dev` Cache API недоступен,
код это молча пропускает).

## Деплой

```bash
npx wrangler deploy --config toolchain_foundry/drive-proxy/wrangler.toml
```

Адрес: `https://nkse-drive-proxy.legendaveka777.workers.dev/?id=<driveId>`
(его использует `DRIVE_URL` в `library/reader.js`).

Проверка:

```bash
curl -I 'https://nkse-drive-proxy.legendaveka777.workers.dev/?id=11q7K4LaaoQYJaXY_RpibVSQxkOPVpGC2'
curl -H 'Range: bytes=0-1023' -D - -o /dev/null 'https://nkse-drive-proxy.legendaveka777.workers.dev/?id=11q7K4LaaoQYJaXY_RpibVSQxkOPVpGC2'
```

Ожидается `200`/`206`, `access-control-allow-origin: *`, `content-range`.
