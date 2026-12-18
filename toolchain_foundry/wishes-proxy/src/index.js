/*
 * nkse-wishes-proxy — шлюз к Google Apps Script для доски пожеланий.
 *
 * Apps Script не видит IP клиента — воркер берёт CF-Connecting-IP,
 * User-Agent, гео-данные Cloudflare и кладёт их в JSON запросов
 * board:"wishes".
 *
 * PROXY_TAG для пожеланий лежит в Code.gs (не является криптосекретом:
 * без него сервер не принимает пожелания от старых клиентов).
 */

const TARGET = 'https://script.google.com/macros/s/AKfycbyLgfwIeyM6irptQU_4I3giVfX2AO0wPCnkGtMRa_GrKBHGdUu9n23u0YEnOA7WtG1z/exec';
const PROXY_TAG = '40092c2d20ac2449d74d1084525d802e';

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
};

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            ...CORS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        }
    });
}

function withCors(response) {
    const headers = new Headers(CORS);
    const ct = response.headers.get('content-type');
    if (ct) headers.set('Content-Type', ct);
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}

export default {
    async fetch(request) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS });
        }

        const incoming = new URL(request.url);
        const target = new URL(TARGET);
        target.search = incoming.search;

        const headers = new Headers();
        headers.set('User-Agent', 'nkse-wishes-proxy');

        if (request.method === 'GET' || request.method === 'HEAD') {
            const response = await fetch(target.toString(), {
                method: request.method,
                redirect: 'follow',
                headers
            });
            return withCors(response);
        }

        if (request.method !== 'POST') {
            return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
        }

        let body = await request.text();
        let payload = null;
        try { payload = JSON.parse(body); } catch (e) { /* не JSON — пересылаем как есть */ }

        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            const board = String(payload.board || '');
            if (board === 'wishes') {
                const cf = request.cf || {};
                payload.client_ip = request.headers.get('CF-Connecting-IP') || '';
                payload.client_ua = (request.headers.get('User-Agent') || '').slice(0, 400);
                payload.client_country = cf.country || '';
                payload.client_city = cf.city || '';
                payload.client_asn = cf.asn != null ? String(cf.asn) : '';
                payload.proxy_tag = PROXY_TAG;
                body = JSON.stringify(payload);
            }
        }

        const response = await fetch(target.toString(), {
            method: 'POST',
            redirect: 'follow',
            headers: {
                'Content-Type': 'text/plain;charset=utf-8',
                'User-Agent': 'nkse-wishes-proxy'
            },
            body
        });

        return withCors(response);
    }
};
