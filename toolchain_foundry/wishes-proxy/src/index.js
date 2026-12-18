/*
 * nkse-wishes-proxy — шлюз к Google Apps Script для доски пожеланий
 * и добавления книг.
 *
 * 1. Доска пожеланий: Apps Script не видит IP клиента — воркер берёт
 *    CF-Connecting-IP, User-Agent, гео-данные Cloudflare и кладёт их в JSON
 *    запросов board:"wishes".
 * 2. Добавление книг: open-source капча ALTCHA (proof-of-work, PBKDF2/SHA-256,
 *    cost 50000). Воркер выдаёт подписанную challenge, проверяет решение
 *    и только после этого пересылает заявку в Apps Script, добавляя
 *    HMAC-подпись (captcha_ts + captcha_proof) — Apps Script проверяет её
 *    своим секретом из Script Properties (в публичном репозитории его нет).
 *
 * Секреты задаются через `wrangler secret put`:
 *   BOOKS_CAPTCHA_SECRET — ключ для ALTCHA и HMAC-подписи заявок.
 * PROXY_TAG для пожеланий лежит в Code.gs (не является криптосекретом:
 * без него сервер не принимает пожелания от старых клиентов).
 */

import { createChallenge, verifySolution } from 'altcha-lib';
import { deriveKey } from 'altcha-lib/algorithms/web/pbkdf2';

const TARGET = 'https://script.google.com/macros/s/AKfycbyLgfwIeyM6irptQU_4I3giVfX2AO0wPCnkGtMRa_GrKBHGdUu9n23u0YEnOA7WtG1z/exec';
const PROXY_TAG = '40092c2d20ac2449d74d1084525d802e';

const CAPTCHA_COST = 50000;
const CAPTCHA_TTL_MS = 10 * 60 * 1000;
const BOOK_CAPTCHA_MAX_AGE_MS = 10 * 60 * 1000;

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

function decodeAltchaPayload(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 12000) return null;
    try {
        const value = JSON.parse(atob(raw));
        return value && typeof value === 'object' && value.challenge && value.solution ? value : null;
    } catch (e) {
        return null;
    }
}

async function verifyAltcha(env, rawPayload) {
    const secret = env && env.BOOKS_CAPTCHA_SECRET;
    if (!secret) return false;
    const payload = decodeAltchaPayload(rawPayload);
    if (!payload) return false;
    try {
        const result = await verifySolution({
            challenge: payload.challenge,
            solution: payload.solution,
            deriveKey,
            hmacSignatureSecret: secret
        });
        return !!(result && result.verified === true);
    } catch (e) {
        return false;
    }
}

async function hmacHex(secret, message) {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
    return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS });
        }

        const incoming = new URL(request.url);

        /* Выдача ALTCHA-задания для формы «Добавить книгу». */
        if (incoming.pathname === '/altcha/challenge') {
            if (request.method !== 'GET' && request.method !== 'HEAD') {
                return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
            }
            const secret = env && env.BOOKS_CAPTCHA_SECRET;
            if (!secret) return jsonResponse({ ok: false, error: 'captcha_not_configured' }, 500);
            try {
                const challenge = await createChallenge({
                    algorithm: 'PBKDF2/SHA-256',
                    cost: CAPTCHA_COST,
                    deriveKey,
                    hmacSignatureSecret: secret,
                    expiresAt: new Date(Date.now() + CAPTCHA_TTL_MS)
                });
                return jsonResponse(challenge);
            } catch (e) {
                return jsonResponse({ ok: false, error: 'challenge_failed' }, 500);
            }
        }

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
            const isBookAdd = !board && !!(payload.driveId || payload.link);

            if (isBookAdd) {
                const secret = env && env.BOOKS_CAPTCHA_SECRET;
                const captchaOk = await verifyAltcha(env, payload.altcha);
                if (!captchaOk) {
                    return jsonResponse({ ok: false, error: 'captcha_required' }, 403);
                }
                const rawDrive = String(payload.driveId || payload.link || '');
                const ts = String(Date.now());
                payload.captcha_ts = ts;
                payload.captcha_proof = secret ? await hmacHex(secret, rawDrive + '|' + ts) : '';
                payload.proxy_tag = PROXY_TAG;
                delete payload.altcha;
                body = JSON.stringify(payload);
            } else if (board === 'wishes') {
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
