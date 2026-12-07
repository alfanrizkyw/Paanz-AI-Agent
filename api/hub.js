'use strict';

/* ==========================================================================
   Paanz Hub — Vercel Serverless Function
   Laptop POST URL tunnel-nya ke sini tiap ~25 detik.
   Halaman web cukup tahu "kode perangkat" tetap untuk mencari laptop.

   Env:
     PAANZ_HUB_SECRET     wajib — secret yang dikirim laptop (POST body.secret)
     BLOB_READ_WRITE_TOKEN opsional — kalau kosong: simpan di memori proses,
                          balas header `x-hub-store: memory` (UI tetap jalan,
                          tapi alamat hilang saat function dingin / instance lain).

   GET  /api/hub?device=PAANZ-UTAMA  -> {ok:true, url, ts, store} | 404 not_found
   POST /api/hub  {device,secret,url}-> {ok:true, store} | 401 | 400
   ========================================================================== */

const MEMORY_TTL = 12 * 3600 * 1000; // 12 jam
const memory = new Map();

let blob = null;
let blobReady = false;

function loadBlob() {
  if (blobReady) return blob;
  blobReady = true;
  if (!process.env.BLOB_READ_WRITE_TOKEN) return null;
  try {
    // di-guard: tanpa token, fungsi ini tidak boleh menyentuh @vercel/blob
    blob = require('@vercel/blob');
  } catch (err) {
    console.warn('[hub] @vercel/blob tidak tersedia, pakai memori:', err && err.message);
    blob = null;
  }
  return blob;
}

function useBlob() {
  return !!(process.env.BLOB_READ_WRITE_TOKEN && loadBlob());
}

function safeDevice(raw) {
  const s = String(raw == null ? '' : raw).trim().toUpperCase();
  if (!s || s.length > 64) return null;
  if (!/^[A-Z0-9_.:/-]+$/.test(s)) return null;
  return s;
}

function safeUrl(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]{6,400}$/i.test(s)) return null;
  return s;
}

function keyFor(device) {
  return 'paanz-hub/' + device.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') + '.json';
}

function timingSafeEqual(a, b) {
  const sa = String(a), sb = String(b);
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function send(res, status, body, store) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (store) res.setHeader('x-hub-store', store);
  res.status(status).send(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const raw = typeof req.body === 'string' ? req.body : await new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 4000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(data));
  });
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

async function blobRead(device) {
  const b = loadBlob();
  if (!b) return null;
  try {
    const res = await b.get(keyFor(device), { type: 'json' });
    if (!res) return null;
    return await res.json();
  } catch (err) {
    if (err && (err.status === 404 || /not found/i.test(err.message || ''))) return null;
    console.warn('[hub] blob read gagal:', err && err.message);
    return null;
  }
}

async function blobWrite(device, value) {
  const b = loadBlob();
  if (!b) return false;
  try {
    await b.put(keyFor(device), JSON.stringify(value), {
      access: 'public',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json'
    });
    return true;
  } catch (err) {
    console.warn('[hub] blob write gagal:', err && err.message);
    return false;
  }
}

function memRead(device) {
  const hit = memory.get(device);
  if (!hit) return null;
  if (Date.now() - hit.at > MEMORY_TTL) { memory.delete(device); return null; }
  return hit;
}

module.exports = async function handler(req, res) {
  const store = useBlob() ? 'blob' : 'memory';

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return send(res, 204, {}, store);
  }

  const device = safeDevice((req.query && req.query.device) || '');

  /* ---- laptop mendaftar: POST {device, secret, url} ---- */
  if (req.method === 'POST') {
    const body = await readBody(req);
    const dev = safeDevice(body.device);
    const url = safeUrl(body.url);
    const secret = String(body.secret == null ? '' : body.secret);
    const expected = String(process.env.PAANZ_HUB_SECRET || '');

    if (!dev || !url) return send(res, 400, { ok: false, error: 'bad_request', store }, store);
    if (!expected) {
      return send(res, 500, { ok: false, error: 'hub_secret_not_configured', store }, store);
    }
    if (!timingSafeEqual(secret, expected)) {
      return send(res, 401, { ok: false, error: 'bad_secret', store }, store);
    }

    const value = { device: dev, url, at: Date.now() };
    memory.set(dev, value);
    let savedTo = 'memory';
    if (useBlob()) {
      const ok = await blobWrite(dev, { ...value, ts: new Date(value.at).toISOString() });
      if (ok) savedTo = 'blob';
    }
    return send(res, 200, { ok: true, device: dev, store: savedTo }, savedTo);
  }

  /* ---- halaman mencari laptop: GET ?device= ---- */
  if (req.method === 'GET') {
    if (!device) return send(res, 400, { ok: false, error: 'device_required', store }, store);

    let hit = null;
    if (useBlob()) {
      hit = await blobRead(device);
      if (hit) hit = { device, url: safeUrl(hit.url), at: Number(hit.at) || Date.parse(hit.ts) || Date.now() };
    }
    if (!hit) hit = memRead(device);

    if (!hit || !hit.url) {
      return send(res, 404, { ok: false, error: 'not_found', device, store }, store);
    }
    return send(res, 200, { ok: true, url: hit.url, ts: new Date(hit.at).toISOString(), store }, store);
  }

  res.setHeader('Allow', 'GET, POST, OPTIONS');
  return send(res, 405, { ok: false, error: 'method_not_allowed', store }, store);
};
