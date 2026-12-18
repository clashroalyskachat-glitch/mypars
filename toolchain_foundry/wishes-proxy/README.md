# nkse-wishes-proxy

Cloudflare Worker перед Apps Script для доски пожеланий.

## Зачем

Google Apps Script не сообщает IP клиента. Воркер берёт `CF-Connecting-IP`,
`User-Agent` и гео-данные Cloudflare, добавляет их в JSON-тело запросов
`board: "wishes"` (`client_ip`, `client_ua`, `client_country`, `client_city`,
`client_asn`, `proxy_tag`) и пересылает в Apps Script. По `client_ip` сервер
ведёт журнал и антиспам: больше 3 сообщений за 24 часа с одного IP → блок на
5 дней.

## Деплой

```bash
npx wrangler deploy --config toolchain_foundry/wishes-proxy/wrangler.toml
```

Адрес: `https://nkse-wishes-proxy.legendaveka777.workers.dev`

Секрет `PROXY_TAG` в `src/index.js` совпадает с `WISH_PROXY_TAG` в
`library/backend/Code.gs` — при смене обновить оба и передеплоить Apps Script.
