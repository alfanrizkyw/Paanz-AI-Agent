'use strict';

/* ==========================================================================
   Paanz Hub — Vercel Serverless Function
   1) Laptop mendaftarkan URL tunnel-nya tiap ~25 detik.
   2) HP bisa menyimpan antrean perintah di sini saat laptop mati/tidur;
      laptop mengambilnya lagi begitu hidup.
   3) HP bisa meminta Wake-on-LAN (paket sihir) untuk membangunkan laptop.

   Env:
     PAANZ_HUB_SECRET      wajib — secret yang dipakai laptop mendaftar
     BLOB_READ_WRITE_TOKEN opsional — tanpa ini: memori proses (hilang saat dingin)

   POST /api/hub {device,secret,url,macs}            -> daftar laptop
   POST /api/hub {action:'queue',device,token,text}  -> simpan perintah (dari HP)
   POST /api/hub {action:'take',device,token}        -> laptop mengambil antrean
   POST /api/hub {action:'wake',device,token}        -> kirim paket Wake-on-LAN
   GET  /api/hub?device=X                            -> {ok,url,ts,store}
   ========================================================================== */

const MEMORY_TTL = 12 * 3600 * 1000;
const QUEUE_TTL = 24 * 3600 * 1000;
const memory = new Map();
const queues = new Map();

let blob = null;
let blobReady = false;

function loadBlob() {
  if (blobReady) return blob;
  blobReady = true;
  if (!process.env.BLOB_READ_WRITE_TOKEN) return null;
  try {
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
  if (!s || s.length > 64 || !/^[A-Z0-9_.:/-]+$/.test(s)) return null;
  return s;
}

function safeUrl(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s]{6,400}$/i.test(s) ? s : null;
}

function safeMac(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(s) ? s : '';
}

function safeIp(raw) {
  const s = String(raw == null ? '' : raw).trim();
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) ? s : '';
}

function keyFor(device) {
  return 'paanz-hub/' + device.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') + '.json';
}

function queueKeyFor(device) {
  return 'paanz-hub/queue-' + device.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') + '.json';
}

function equal(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function send(res, status, body, store) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (store) res.setHeader('x-hub-store', store);
  res.status(status).send(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = typeof req.body === 'string' ? req.body : await new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 20000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', () => resolve(data));
  });
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

/* ---- penyimpanan: blob kalau ada, memori kalau tidak ---- */

async function storeRead(key) {
  const b = loadBlob();
  if (!b) return null;
  try {
    const res = await b.get(key, { type: 'json' });
    if (!res) return null;
    return await res.json();
  } catch (err) {
    if (err && (err.status === 404 || /not found/i.test(err.message || ''))) return null;
    console.warn('[hub] baca gagal:', err && err.message);
    return null;
  }
}

async function storeWrite(key, value) {
  const b = loadBlob();
  if (!b) return false;
  try {
    await b.put(key, JSON.stringify(value), {
      access: 'public', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json'
    });
    return true;
  } catch (err) {
    console.warn('[hub] tulis gagal:', err && err.message);
    return false;
  }
}

async function storeDelete(key) {
  const b = loadBlob();
  if (!b) return;
  try { await b.del(key); } catch (_) { /* sudah hilang */ }
}

async function getRecord(device) {
  let hit = useBlob() ? await storeRead(keyFor(device)) : null;
  if (!hit) hit = memory.get(device) || null;
  if (hit && hit.at && Date.now() - Number(hit.at) > MEMORY_TTL) return null;
  return hit;
}

/* ---- antrean perintah ---- */

async function readQueue(device) {
  let q = useBlob() ? await storeRead(queueKeyFor(device)) : null;
  if (!q) q = queues.get(device) || null;
  if (!q || !Array.isArray(q.items)) return [];
  return q.items.filter((i) => i && Number(i.at) > Date.now() - QUEUE_TTL);
}

async function writeQueue(device, items) {
  queues.set(device, { items, at: Date.now() });
  if (useBlob()) await storeWrite(queueKeyFor(device), { items, at: Date.now() });
}

/* ---- Wake-on-LAN ---- */

function magicPacket(mac) {
  const bytes = mac.split(':').map((h) => parseInt(h, 16));
  const buf = Buffer.alloc(6 + 16 * 6);
  buf.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) Buffer.from(bytes).copy(buf, 6 + i * 6);
  return buf;
}

async function wake(mac, hosts, port) {
  const dgram = require('dgram');
  const sock = dgram.createSocket('udp4');
  sock.on('error', () => { try { sock.close(); } catch (_) {} });
  const packet = magicPacket(mac);
  const tries = [];
  for (const host of hosts) {
    if (!host) continue;
    await new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; tries.push({ host, ok }); resolve(); } };
      const timer = setTimeout(() => finish(false), 1200);
      try {
        sock.send(packet, 0, packet.length, port, host, (err) => {
          clearTimeout(timer);
          finish(!err);
        });
      } catch (err) {
        clearTimeout(timer);
        finish(false);
      }
    });
  }
  try { sock.close(); } catch (_) {}
  return tries;
}

function broadcastOf(ip) {
  const p = String(ip || '').split('.');
  if (p.length !== 4) return '';
  return `${p[0]}.${p[1]}.${p[2]}.255`;
}

/* ---- handler ---- */

module.exports = async function handler(req, res) {
  const store = useBlob() ? 'blob' : 'memory';

  if (req.method === 'OPTIONS') return send(res, 204, {}, store);

  const queryDevice = safeDevice((req.query && req.query.device) || '');

  if (req.method === 'GET') {
    const device = queryDevice;
    if (!device) return send(res, 400, { ok: false, error: 'device_required', store }, store);
    const hit = await getRecord(device);
    if (!hit || !hit.url) return send(res, 404, { ok: false, error: 'not_found', device, store }, store);
    const queued = await readQueue(device);
    return send(res, 200, {
      ok: true, url: safeUrl(hit.url), ts: new Date(Number(hit.at) || Date.now()).toISOString(),
      pending: queued.length, store
    }, store);
  }

  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed', store }, store);

  const body = await readBody(req);
  const action = String(body.action || 'register');
  const device = safeDevice(body.device);
  if (!device) return send(res, 400, { ok: false, error: 'device_required', store }, store);

  /* ---- pendaftaran laptop (pakai secret hub) ---- */
  if (action === 'register') {
    const url = safeUrl(body.url);
    const expected = String(process.env.PAANZ_HUB_SECRET || '');
    if (!url) return send(res, 400, { ok: false, error: 'bad_request', store }, store);
    if (!expected) return send(res, 500, { ok: false, error: 'hub_secret_not_configured', store }, store);
    if (!equal(String(body.secret == null ? '' : body.secret), expected)) {
      return send(res, 401, { ok: false, error: 'bad_secret', store }, store);
    }
    const old = await getRecord(device);
    const macs = (Array.isArray(body.macs) ? body.macs : [])
      .map((m) => ({ mac: safeMac(m && m.mac), ip: safeIp(m && m.ip) }))
      .filter((m) => m.mac && m.ip);
    const reported = String(body.token == null ? '' : body.token).slice(0, 80);
    const { createHash } = require('crypto');
    const value = {
      device, url, at: Date.now(),
      macs: macs.length ? macs : (old && Array.isArray(old.macs) ? old.macs : []),
      wakeHash: old && old.wakeHash ? old.wakeHash : '',
      tokenHash: reported.length >= 16 ? createHash('sha256').update(reported).digest('hex') : (old && old.tokenHash ? old.tokenHash : '')
    };
    memory.set(device, value);
    let savedTo = 'memory';
    if (useBlob()) savedTo = (await storeWrite(keyFor(device), { ...value, ts: new Date(value.at).toISOString() })) ? 'blob' : 'memory';
    return send(res, 200, { ok: true, device, macs: value.macs.length, store: savedTo }, savedTo);
  }

  /* ---- aksi dari HP: perlu token pairing yang sama yang sudah dipakai HP ---- */
  const token = String(body.token == null ? '' : body.token).slice(0, 80);
  if (token.length < 16) return send(res, 401, { ok: false, error: 'token_dibutuhkan', store }, store);
  const hit = await getRecord(device);
  if (!hit) return send(res, 404, { ok: false, error: 'perangkat_dikunci', detail: 'Laptop belum pernah mendaftar ke hub.', store }, store);
  const { createHash } = require('crypto');
  const hash = createHash('sha256').update(token).digest('hex');
  const stored = String(hit.tokenHash || '');
  if (stored && !equal(stored, hash)) return send(res, 401, { ok: false, error: 'token_salah', store }, store);

  if (action === 'queue') {
    const text = String(body.text == null ? '' : body.text).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!text) return send(res, 400, { ok: false, error: 'perintah_kosong', store }, store);
    const items = await readQueue(device);
    items.push({ text, at: Date.now(), id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
    await writeQueue(device, items.slice(-40));
    return send(res, 200, { ok: true, pending: items.length, store }, store);
  }

  if (action === 'peek') {
    const items = await readQueue(device);
    return send(res, 200, { ok: true, items: items.map((i) => ({ text: i.text, at: i.at })), store }, store);
  }

  if (action === 'take') {
    const items = await readQueue(device);
    if (items.length) await writeQueue(device, []);
    return send(res, 200, { ok: true, items, store }, store);
  }

  if (action === 'wake') {
    const mac = safeMac(body.mac) || (hit.macs && hit.macs[0] && hit.macs[0].mac) || '';
    const lanIp = (hit.macs && hit.macs[0] && hit.macs[0].ip) || '';
    const publicIp = safeIp(
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
      || (req.headers['x-real-ip'] || '')
    );
    const port = Math.min(65535, Math.max(1, Number(body.port) || 9));
    const hosts = [...new Set([publicIp, broadcastOf(lanIp), lanIp, '255.255.255.255'].filter(Boolean))];
    if (!mac) {
      // Tanpa MAC paket tidak sempurna, tapi siaran tetap dicoba: barangkali laptop hanya tidur.
      const tries = await wake('ff:ff:ff:ff:ff:ff', hosts, port);
      return send(res, 200, {
        ok: false, error: 'mac_belum_diketahui', port, sent: tries,
        note: 'Buka Paanz di laptop sekali saat menyala supaya alamat MAC-nya tercatat di hub.', store
      }, store);
    }
    const tries = await wake(mac, hosts, port);
    return send(res, 200, {
      ok: tries.some((t) => t.ok), mac, port, sent: tries,
      note: 'Paket dikirim dari server Vercel. Supaya tembus ke laptop, router perlu meneruskan UDP port 9 ke '
        + (lanIp || 'IP lokal laptop') + ' (port forward), atau pakai HP yang satu Wi-Fi.',
      store
    }, store);
  }

  return send(res, 400, { ok: false, error: 'action_tidak_dikenal', store }, store);
};
