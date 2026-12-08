/* ==========================================================================
   Paanz AI Agent — web controller (vanilla JS, tanpa dependency)
   ========================================================================== */

'use strict';

/* ---------- helper DOM ---------- */

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return (ms / 1000).toFixed(1).replace('.', ',') + ' dtk';
}

function fmtAgo(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'baru saja';
  if (s < 3600) return Math.round(s / 60) + ' menit lalu';
  if (s < 86400) return Math.round(s / 3600) + ' jam lalu';
  return Math.round(s / 86400) + ' hari lalu';
}

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch (_) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* mode pribadi */ }
  },
  del(key) { try { localStorage.removeItem(key); } catch (_) {} }
};

/* ---------- konstanta ---------- */

const K = {
  conn: 'paanz.web.conn.v1',
  theme: 'paanz.web.theme.v1',
  apps: 'paanz.web.apps.v1',
  queue: 'paanz.web.queue.v1',
  chat: 'paanz.web.chat.v1',
  view: 'paanz.web.view.v1',
  mic: 'paanz.web.mic.v1',
  click: 'paanz.web.click.v1',
  unlockWant: 'paanz.web.unlockwant.v1',
  wakeM: 'paanz.web.wakem.v1'
};

const TIMEOUT_MS = 8000;
const RETRY = 1;
const PING_EVERY = 15000;
const APPS_TTL = 6 * 3600 * 1000;
const QUEUE_MAX = 40;
const HUB = '/api/hub';



/* tombol kecil untuk jendela aktif — dikirim sebagai injeksi tombol, jadi instan */
const SOURCE_LABEL = {
  local: 'dikenali',
  ai: 'lewat AI',
  fuzzy: 'mirip',
  ask: 'pilih dulu',
  queue: 'antre',
  silent: 'tanpa jawaban'
};

/* ---------- state ---------- */

let conn = store.get(K.conn, null);      // {url, token, device}
let apps = [];                           // [{name, kind}]
let appsAt = 0;
let pingTimer = null;
let lastGoodAt = 0;
let offlineNoted = false;
let offlineQueue = store.get(K.queue, []);   // [{text, at, hub}]
let queueBusy = false;
const voice = { active: false, wantStop: false, mr: null, sr: null, srErr: null, stream: null, ctx: null, analyser: null, raf: 0, chunks: [], t0: 0 };

/* ---------- notice ---------- */

let noticeTimer = 0;

function notice(text, tone, sticky) {
  const box = $('notice');
  if (!text) { box.hidden = true; return; }
  $('noticeText').textContent = text;
  box.dataset.tone = tone || 'info';
  box.hidden = false;
  clearTimeout(noticeTimer);
  if (!sticky) noticeTimer = setTimeout(() => { box.hidden = true; }, 9000);
}

/* ---------- status & ping ---------- */

function setStatus(state, text) {
  const s = $('status');
  s.dataset.state = state;
  $('statusText').textContent = text;
}

function idleStatus() {
  if (!conn || !conn.url) {
    setStatus('off', 'belum tersambung');
    $('deviceLabel').textContent = 'dari HP';
  } else {
    setStatus('checking', 'mencari laptop…');
    $('deviceLabel').textContent = conn.device || 'laptop';
  }
}

async function ping({ quiet = false } = {}) {
  if (!conn || !conn.url) { idleStatus(); return false; }
  const t0 = performance.now();
  try {
    const res = await fetchWithTimeout(conn.url + '/api/ping', {
      method: 'GET',
      headers: { 'ngrok-skip-browser-warning': '1' },
      cache: 'no-store'
    }, TIMEOUT_MS);
    const ms = Math.round(performance.now() - t0);
    const data = await safeJson(res);
    if (!res.ok) throw httpError(res.status, data);
    const wasDown = offlineNoted;
    lastGoodAt = Date.now();
    offlineNoted = false;
    if (ms > 1200) {
      setStatus('slow', 'tersambung ' + fmtMs(ms));
    } else {
      setStatus('ok', 'tersambung ' + ms + 'ms');
    }
    $('deviceLabel').textContent = (data && (data.hostname || data.app)) || conn.device || 'laptop';
    if (!quiet && data && data.ready === false) {
      notice('Paanz di laptop belum siap, coba sebentar lagi.', 'info');
    }
    conn = { ...conn, lastMs: ms, version: data && data.version, hostname: data && data.hostname };
    if (wasDown) fetchState();
    if (wasDown && offlineQueue.length) setTimeout(queueFlush, 400);
    /* Buka kunci yang diminta ketika laptopnya masih tidur/mati tidak hilang: dijalankan begitu
       laptopnya muncul. Jeda sebentar supaya sambungan dan layar kunci sempat siap menerima tikikan. */
    if (wasDown && store.get(K.unlockWant)) {
      store.del(K.unlockWant);
      notice('Laptop hidup lagi — membuka kunci sesuai permintaan tadi.', 'info', true);
      setTimeout(() => doUnlock(), 1200);
    }
    return true;
  } catch (err) {
    const e = normalizeError(err);
    if (e.kind === 'auth') {
      setStatus('off', 'token salah');
      if (!quiet) notice('Token tidak dikenali laptop. Tempel ulang kode pairing di Pengaturan.', 'bad', true);
    } else {
      setStatus('off', 'laptop tidak terlihat');
      if (!offlineNoted) {
        offlineNoted = true;
        if (!quiet) notice('Laptop tidak terlihat. Pastikan laptop menyala dan Paanz terbuka.', 'bad');
      }
      if (offlineQueue.length) renderQueue();
      tryHubUrl();
    }
    return false;
  }
}

function startPingLoop() {
  clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    if (document.hidden) return;
    ping({ quiet: true });
    if (++pingTicks % 4 === 0) fetchState();   // cek token + kesiapan suara tiap ~60 detik
  }, PING_EVERY);
}

/* ---------- HTTP inti ---------- */

class PaanzError extends Error {
  constructor(kind, message, status, data) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.data = data;
  }
}

function httpError(status, data) {
  const serverMsg = data && (data.error || data.message);
  if (status === 401) {
    return new PaanzError('auth', 'Token tidak dikenali laptop.', 401, data);
  }
  return new PaanzError('http', serverMsg ? ('Laptop menolak: ' + serverMsg) : ('Laptop membalas ' + status + '.'), status, data);
}

function normalizeError(err) {
  if (err instanceof PaanzError) return err;
  if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return new PaanzError('timeout', 'Laptop tidak menjawab dalam 8 detik.');
  }
  return new PaanzError('net', 'Tidak bisa menghubungi laptop. Mungkin tunnel-nya berganti alamat — tekan "Cari laptop" di Pengaturan.');
}

function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

async function safeJson(res) {
  try {
    return await res.json();
  } catch (_) {
    return null;   // balasan HTML (mis. halaman peringatan tunnel) dianggap tidak valid
  }
}

/**
 * Semua request ke laptop: timeout 8s, retry 1x untuk kegagalan jaringan/timeout.
 * Error 401/4xx tidak diulang (hasilnya pasti sama).
 */
async function laptop(path, { method = 'GET', body, timeout = TIMEOUT_MS, retry = RETRY } = {}) {
  if (!conn || !conn.url) throw new PaanzError('offline', 'Belum tersambung ke laptop.');
  let last;
  for (let attempt = 0; attempt <= retry; attempt++) {
    const t0 = performance.now();
    try {
      const res = await fetchWithTimeout(conn.url + path, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-paanz-token': conn.token || '',
          'ngrok-skip-browser-warning': '1'
        },
        body: body ? JSON.stringify(body) : undefined,
        mode: 'cors',
        cache: 'no-store'
      }, timeout);
      const data = await safeJson(res);
      if (!res.ok) throw httpError(res.status, data);
      if (data && data.ok === false) {
        throw new PaanzError('laptop', data.error || data.text || 'Laptop menolak perintah ini.', res.status, data);
      }
      return { data: data || {}, ms: Math.round(performance.now() - t0) };
    } catch (err) {
      last = normalizeError(err);
      if (last.kind === 'auth' || last.kind === 'http' || last.kind === 'laptop' || last.kind === 'offline') throw last;
    }
  }
  throw last;
}

/* ---------- jawaban ----------
   Hanya beberapa balasan terakhir yang tampak, tepat di bawah kolom perintah.
   Tidak ada daftar riwayat terpisah yang mengulang hal sama. */
const ANSWER_MAX = 3;

function addPending(text, kind) {
  const box = $('answer');
  box.hidden = false;
  const row = el('div', 'entry');
  row.dataset.kind = kind || 'cmd';
  const head = el('div', 'entry-head');
  const wait = el('span', 'log-pending');
  wait.append(document.createTextNode('mengirim'), el('span', 'dot3', '.'), el('span', 'dot3', '.'), el('span', 'dot3', '.'));
  head.append(wait);
  row.append(head, el('div', 'entry-q', text));
  box.prepend(row);
  while (box.children.length > ANSWER_MAX) box.lastElementChild.remove();
  return row;
}

// Laptop menjadwalkan mati 15 detik: tombol batal hanya muncul selama hitungan itu.
let abortTimer = 0;
function showAbort(on) {
  const b = $('btnAbort');
  if (!b) return;
  clearTimeout(abortTimer);
  b.hidden = !on;
  if (on) abortTimer = setTimeout(() => { b.hidden = true; }, 18000);
}

function renderEntry(row, { q, said, source, action, target, ms, matches, kind, meta, confirm }) {
  row.innerHTML = '';
  row.dataset.kind = kind || 'cmd';

  const head = el('div', 'entry-head');
  if (source) {
    const b = el('span', 'badge', SOURCE_LABEL[source] || source);
    b.dataset.src = source;
    head.append(b);
  }
  if (ms != null) head.append(el('span', 'entry-meta', fmtMs(ms)));
  row.append(head);

  if (q) row.append(el('div', 'entry-q', q));
  if (said) row.append(el('div', 'entry-a', said));
  if (action && action !== 'none') {
    row.append(el('div', 'entry-meta', 'aksi: ' + action + (target ? ' → ' + target : '')));
  }
  if (meta) row.append(el('div', 'entry-meta', meta));

  /* Hitungan mati berjalan di laptop, jadi tombol batalkannya harus muncul begitu perintah daya
     diterima — termasuk saat yang menekan adalah tombol Matikan (tanpa konfirmasi kedua). */
  if (action === 'power' && (target === 'shutdown' || target === 'restart')) showAbort(true);

  if (confirm) {
    const wrap = el('div', 'chips confirm-row');
    const yes = el('button', 'chip yes', 'Ya, jalankan');
    yes.type = 'button';
    yes.title = confirm;
    const no = el('button', 'chip', 'Batal');
    no.type = 'button';
    yes.addEventListener('click', () => {
      wrap.querySelectorAll('.chip').forEach((x) => { x.disabled = true; });
      if (action === 'power') showAbort(true);
      run(q, null, true);
    });
    no.addEventListener('click', () => {
      wrap.querySelectorAll('.chip').forEach((x) => { x.disabled = true; });
      if (action === 'power') showAbort(false);
      renderEntry(row, { q, said: 'Dibatalkan.', source: 'local', kind: 'cmd' });
    });
    wrap.append(yes, no);
    row.append(wrap);
  }

  if (matches && matches.length) {
    const wrap = el('div', 'chips matches');
    matches.slice(0, 3).forEach((m) => {
      const name = typeof m === 'string' ? m : m.name;
      if (!name) return;
      const c = el('button', 'chip pick', name);
      c.type = 'button';
      c.title = 'Jalankan ' + name;
      c.addEventListener('click', () => {
        wrap.querySelectorAll('.chip').forEach((x) => { x.disabled = true; });
        run(q || name, name);
      });
      wrap.append(c);
    });
    row.append(wrap);
  }
  return row;
}

/* ---------- pusat alamat (Vercel): antrean & bangunkan laptop ---------- */

async function hubPost(body, ms = 8000) {
  const res = await fetchWithTimeout(HUB, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store'
  }, ms);
  const data = await safeJson(res);
  if (!res.ok || !data) throw new PaanzError('http', 'Pusat alamat membalas ' + res.status + '.', res.status, data);
  return data;
}

async function hubGet(device, ms = 8000) {
  const res = await fetchWithTimeout(HUB + '?device=' + encodeURIComponent(device), { cache: 'no-store' }, ms);
  return await safeJson(res);
}

/* Pairing cukup sekali seumur hidup: yang tersimpan adalah kode perangkat, dan kode itu
   tidak berubah walau alamat laptop ganti (ngrok restart, WiFi pindah, laptop tidur).
   Jadi kalau alamat lama mati, HP mencari alamat baru sendiri ke pusat alamat. */
let hubRefreshAt = 0;

async function tryHubUrl() {
  if (!conn || !conn.device || !conn.token) return false;
  if (Date.now() - hubRefreshAt < 20000) return false;
  hubRefreshAt = Date.now();
  try {
    const data = await hubGet(conn.device, 6000);
    const url = data && data.url ? String(data.url).replace(/\/+$/, '') : '';
    if (!url || url === conn.url) return false;
    saveConn({ ...conn, url });
    notice('Alamat laptop pindah ke ' + url + '. HP menyambung ulang sendiri.', 'good');
    const up = await ping({ quiet: true });
    if (up && offlineQueue.length) queueFlush();
    return up;
  } catch (_) {
    return false;
  }
}

/* Tautan pairing (#pair=alamat|token|kode) membuat HP terisi sendiri sekali buka. */
function readHashPair() {
  const raw = String(location.hash || '');
  const m = raw.match(/(?:^#|&)pair=([^&]+)/i);
  if (!m) return null;
  let code = m[1];
  try { code = decodeURIComponent(code); } catch (_) {}
  const parsed = parsePair(code);
  if (parsed) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch (_) {}
  }
  return parsed;
}

/* ---------- jalankan perintah ---------- */

let busyCount = 0;

/* Beberapa perintah boleh jalan bersamaan: "buka YouTube" lalu sedetik kemudian
   "buka WhatsApp" harus langsung terkirim, tidak menunggu yang pertama selesai. */
async function run(text, pick, confirmed) {
  const t = (text || '').trim();
  if (!t) return;

  if (!requireConn()) return;

  busyCount++;
  const btn = $('btnRun');
  btn.classList.add('is-busy');
  if (!btn.querySelector('.spin')) btn.prepend(el('span', 'spin'));

  const row = addPending(t);
  $('fieldHint').textContent = pick ? 'memilih ' + pick + '…' : 'mengirim ke laptop…';
  if (!pick) { $('input').value = ''; hideSuggest(); }

  try {
    await sendCmd(t, pick, row, confirmed);
    $('fieldHint').textContent = '';
    lastGoodAt = Date.now();
  } catch (err) {
    if (err.offline) {
      queueAdd(t);
      renderEntry(row, {
        q: t,
        said: 'Laptop tidak menjawab — perintah disimpan di antrean (' + offlineQueue.length + ') dan jalan begitu laptop hidup.',
        source: 'queue', kind: 'queue'
      });
      $('input').value = '';
      $('fieldHint').textContent = '';
      setStatus('off', 'laptop tidak terlihat');
      wakeHint();
    } else if (err.kind === 'auth') {
      renderEntry(row, { q: t, said: err.message, source: 'error', kind: 'error' });
      setStatus('off', 'token salah');
      notice('Token tidak dikenali laptop. Tempel ulang kode pairing.', 'bad', true);
    } else {
      renderEntry(row, { q: t, said: err.message, source: 'error', kind: 'error' });
      $('fieldHint').textContent = '';
    }
  } finally {
    busyCount = Math.max(0, busyCount - 1);
    if (!busyCount) {
      btn.classList.remove('is-busy');
      const sp = btn.querySelector('.spin');
      if (sp) sp.remove();
    }
  }
}

/** Kirim satu perintah ke laptop; kegagalan jaringan ditandai err.offline supaya bisa diantrikan. */
async function sendCmd(t, pick, row, confirmed) {
  try {
    const body = { text: t };
    if (pick) body.pick = pick;
    if (confirmed) body.confirmed = true;
    const out = await laptop('/api/cmd', { method: 'POST', body });
    const data = out.data;
    renderEntry(row, {
      q: t,
      said: data.said || (data.ok === false ? data.error : '') || 'Perintah diterima.',
      source: data.source || (data.ok ? 'local' : 'error'),
      action: data.action,
      target: data.target,
      ms: out.ms,
      confirm: data.confirm,
      matches: data.action === 'ask' ? data.matches : null,
      kind: data.action === 'ask' ? 'ask' : 'cmd'
    });
    if ((data.action === 'brightness' || data.action === 'volume') && typeof data.level === 'number') {
      if (data.action === 'volume' && data.muted) $('volVal').textContent = 'bisu';
      else (data.action === 'volume' ? syncVol : syncBright)(data.level, true);
    }
    return out;
  } catch (err) {
    const e = normalizeError(err);
    if (e.kind === 'net' || e.kind === 'timeout' || e.kind === 'offline') e.offline = true;
    if (e.offline && row) renderEntry(row, { q: t, said: 'Laptop tidak menjawab.', source: 'error', kind: 'error' });
    throw e;
  }
}

/* ---------- antrean perintah saat laptop mati ---------- */

function queueAdd(text) {
  offlineQueue = offlineQueue.filter((i) => i && i.text !== text);
  offlineQueue.push({ text, at: Date.now(), hub: false });
  if (offlineQueue.length > QUEUE_MAX) offlineQueue = offlineQueue.slice(-QUEUE_MAX);
  store.set(K.queue, offlineQueue);
  renderQueue();
  // simpan juga di hub: laptop mengambil sendiri begitu hidup, walau tab HP ditutup
  if (conn && conn.device && conn.token) {
    hubPost({ action: 'queue', device: conn.device, token: conn.token, text }).then((d) => {
      const it = offlineQueue.find((i) => i.text === text);
      if (it && d && d.ok) { it.hub = true; store.set(K.queue, offlineQueue); renderQueue(); }
    }).catch(() => { /* tetap aman: dikirim dari HP saat laptop sudah hidup */ });
  }
}

function queueClear() {
  offlineQueue = [];
  store.del(K.queue);
  renderQueue();
}

function renderQueue() {
  const box = $('qbar');
  if (!box) return;
  const n = offlineQueue.length;
  box.hidden = !n;
  if (!n) return;
  const list = offlineQueue.slice(-3).map((i) => i.text).join(' · ');
  const rest = n > 3 ? ' +' + (n - 3) + ' lagi' : '';
  $('qtext').textContent = n + ' perintah menunggu laptop hidup: ' + list + rest;
  $('qhub').textContent = offlineQueue.every((i) => i.hub)
    ? 'Tersimpan di server — laptop mengambilnya sendiri saat menyala, walau HP ditutup.'
    : 'Tersimpan di HP ini — biarkan tab tetap terbuka sampai laptop hidup.';
}

/** Kirim antrean yang hanya tersimpan di HP (yang di server sudah diambil laptop sendiri). */
async function queueFlush() {
  if (queueBusy || busyCount) return;
  const mine = offlineQueue.filter((i) => i && !i.hub);
  if (!mine.length || !conn || !conn.url) return;
  queueBusy = true;
  try {
    for (const it of mine) {
      const row = addPending(it.text);
      try {
        await sendCmd(it.text, null, row);
        offlineQueue = offlineQueue.filter((x) => x !== it);
        store.set(K.queue, offlineQueue);
        renderQueue();
      } catch (_) {
        break;
      }
    }
  } finally {
    queueBusy = false;
  }
}

function wakeHint() {
  const b = $('btnWake');
  if (b) b.classList.add('is-hint');
}

/* ---------- Wake-on-LAN lewat server ---------- */

async function doWake() {
  if (!conn || !conn.device || !conn.token) {
    notice('Kode perangkat belum ada. Tempel kode pairing sekali di Pengaturan.', 'bad', true);
    openSheet();
    return;
  }
  const btn = $('btnWake');
  const label = btn.textContent;
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.textContent = 'Mengirim paket…';
  try {
    const d = await hubPost({ action: 'wake', device: conn.device, token: conn.token }, 12000);
    if (d.ok) {
      notice('Paket bangun dikirim ke ' + d.mac + '. Laptop harus dicolok listrik; hidup penuh bisa 30–60 detik. Tekan "Cari laptop" sebentar lagi.', 'good', true);
      const t = setTimeout(() => doFind(), 12000);
      setTimeout(() => clearTimeout(t), 40000);
    } else if (d.error === 'mac_belum_diketahui') {
      notice('MAC laptop belum terdaftar di server. Buka Paanz di laptop sekali saat menyala, supaya nanti bisa dibangunkan.', 'bad', true);
    } else {
      notice('Paket berangkat tapi server tidak yakin tembus: ' + (d.note || 'router perlu meneruskan UDP port 9 ke laptop'), 'bad', true);
    }
    const b = $('btnWake');
    if (b) b.classList.remove('is-hint');
  } catch (err) {
    notice((err && err.message) || 'Server antrean tidak bisa dihubungi.', 'bad');
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-busy');
    btn.textContent = label;
  }
}

/* ---------- bangun otomatis ----------
   Windows bisa menyalakan mesinnya sendiri dari jam (wake timer): tidak perlu kartu tambahan,
   tidak perlu diatur di BIOS, tidak perlu paket Wake-on-LAN tembus router. Yang perlu hanya
   durasinya dipilih sebelum laptop tidur atau mati, dan kabel daya terpasang. */

const wake = { m: Number(store.get(K.wakeM)) || 0, at: '', keep: false, busy: false };

const clockOf = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? ''
    : String(d.getHours()).padStart(2, '0') + '.' + String(d.getMinutes()).padStart(2, '0');
};

const durText = (m) => (m >= 60 ? (m / 60) + ' jam' : m + ' menit');

function paintWakeChips() {
  const box = $('wakeChips');
  if (!box) return;
  box.querySelectorAll('.chip').forEach((c) => {
    c.classList.toggle('pick', Number(c.dataset.m) === wake.m);
  });
}

function wakeLabel() {
  const note = $('wakeNote');
  const keep = $('btnKeep');
  if (keep) {
    keep.textContent = 'Jaga tetap hidup: ' + (wake.keep ? 'nyala' : 'mati');
    keep.classList.toggle('is-on', Boolean(wake.keep));
  }
  if (!note) return;
  if (!conn || !conn.url) { note.textContent = 'Belum tersambung ke laptop.'; return; }
  if (wake.at) {
    note.textContent = 'Aktif — laptop menyala sendiri pukul ' + clockOf(wake.at) + '.';
  } else if (wake.m) {
    note.textContent = 'Terpilih ' + durText(wake.m) + '. Pasang sekarang supaya Tidur/Matikan bisa bangun sendiri.';
  } else {
    note.textContent = 'Mati — laptop tidak bangun sendiri.';
  }
}

function syncWake(s) {
  if (!s) return;
  wake.at = s.wakeAt || '';
  wake.keep = Boolean(s.keep);
  paintWakeChips();
  wakeLabel();
}

async function powerCall(body, failText) {
  const { data } = await laptop('/api/power', { method: 'POST', body, timeout: 12000, retry: 0 });
  if (typeof data.keep === 'boolean') wake.keep = data.keep;
  wake.at = data.at || '';
  paintWakeChips();
  wakeLabel();
  return data;
}

async function setWakeMinutes(m, quiet) {
  wake.m = Math.max(0, Math.min(1440, Math.round(Number(m) || 0)));
  store.set(K.wakeM, String(wake.m));
  paintWakeChips();
  wakeLabel();
  if (!conn || !conn.url) {
    if (!quiet) notice('Pilihan tersimpan di HP; jamnya dipasang begitu laptop tersambung.', 'info', true);
    return;
  }
  if (wake.busy) return;
  wake.busy = true;
  try {
    const d = await powerCall({ action: wake.m ? 'alarm' : 'cancel-alarm', m: wake.m });
    if (!quiet) notice(d.said || 'Siap.', 'good', true);
  } catch (err) {
    const e = normalizeError(err);
    wake.at = '';
    wakeLabel();
    if (e.status === 404) notice('Paanz di laptop belum tahu jam bangun — perbarui aplikasinya.', 'bad', true);
    else if (!quiet) notice(failText || (e.data && (e.data.said || e.data.error)) || e.message || 'Jam bangun gagal dipasang.', 'bad', true);
  } finally {
    wake.busy = false;
  }
}

async function toggleKeep() {
  if (!conn || !conn.url) { notice('Belum tersambung ke laptop.', 'bad'); return; }
  const want = !wake.keep;
  try {
    const d = await powerCall({ action: 'keep', on: want });
    notice(d.said || (d.keep ? 'Laptop ditahan tetap terjaga.' : 'Tahan terjaga dimatikan.'), 'good', true);
  } catch (err) {
    const e = normalizeError(err);
    if (e.status === 404) notice('Paanz di laptop belum punya tahan terjaga — perbarui aplikasinya.', 'bad', true);
    else notice((e.data && (e.data.said || e.data.error)) || e.message || 'Gagal.', 'bad', true);
  }
}

/* Tidur/Matikan lewat jalur mesin (bukan perintah teks): jam bangun dipasang dulu, baru mesinnya
   turun, jadi laptop yang tadinya "hilang" bisa kembali sendiri tanpa tombol daya. */
async function doPower(action) {
  if (!conn || !conn.url) { notice('Belum tersambung ke laptop.', 'bad'); return; }
  const btn = $(action === 'off' ? 'btnShut' : 'btnSleep');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.classList.add('is-busy'); btn.textContent = 'Menyiapkan…'; }
  try {
    if (wake.m) await powerCall({ action: 'alarm', m: wake.m }).catch(() => null);
    if (action === 'sleep') {
      const d = await powerCall({ action: 'sleep', m: 0 });
      notice(d.said || 'Laptop tidur.', 'good', true);
    } else {
      /* Hitungan 15 detik + tombol batal tetap dipakai untuk mematikan: tidak bisa dibatalkan
         lagi begitu mesinnya benar-benar mati. */
      run('matikan laptop', null, true);
      notice(wake.at ? 'Laptop mati, menyala sendiri pukul ' + clockOf(wake.at) + '.' : 'Hitungan mematikan dimulai.', 'info', true);
    }
  } catch (err) {
    const e = normalizeError(err);
    if (e.status === 404) run(action === 'off' ? 'matikan laptop' : 'tidurkan laptop', null, action === 'off');
    else notice((e.data && (e.data.said || e.data.error)) || e.message || 'Laptop menolak perintah ini.', 'bad', true);
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('is-busy'); btn.textContent = label; }
  }
}

function wireWake() {
  const box = $('wakeChips');
  if (box) box.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => setWakeMinutes(Number(c.dataset.m))));
  const keep = $('btnKeep');
  if (keep) keep.addEventListener('click', toggleKeep);
  paintWakeChips();
  wakeLabel();
}

/* Layar kunci hanya boleh diketik oleh program yang berjalan di dalam Windows (asisten Winlogon).
   HP-nya yang membuka kotak izin Windows di laptop, jadi tidak ada skrip yang perlu dicari
   atau perintah yang perlu diketik manual: satu kali tekan "Ya", selamanya selesai. */
/* HP tidak perlu menebak apakah "Ya" sudah ditekan: status asisten ikut terbaca di /api/state,
   jadi cukup dilihat berkala sampai asisten dilaporkan hidup. */
function watchAssistant() {
  const until = Date.now() + 120000;
  const t = setInterval(async () => {
    const s = await fetchState().catch(() => null);
    if (s && s.assistant) {
      clearInterval(t);
      notice('Asisten terpasang — layar kunci bisa dibuka dari HP sekarang.', 'good', true);
      doUnlock();
      return;
    }
    if (Date.now() > until) {
      clearInterval(t);
      notice('Belum kelihatan terpasang. Tekan "Ya" di laptop, lalu tekan Buka kunci lagi.', 'bad', true);
    }
  }, 4000);
}

let assistantBusy = false;

async function askAssistant() {
  if (assistantBusy) return;
  assistantBusy = true;
  notice('Kotak izin Windows sudah dibuka di laptop — tekan "Ya". Sekali saja, selamanya.', 'info', true);
  try {
    const { data } = await laptop('/api/power', {
      method: 'POST', body: { action: 'assistant' }, timeout: 12000, retry: 0,
    });
    notice(data.said || 'Kotak izin Windows sudah muncul di laptop.', data.ok ? 'info' : 'bad', true);
    if (data.ok) watchAssistant();
  } catch (err) {
    const e = normalizeError(err);
    if (e.status === 404) notice('Paanz di laptop belum bisa memasang asisten — perbarui aplikasinya.', 'bad', true);
    else notice((e.data && (e.data.said || e.data.error)) || e.message || 'Pemasangan gagal.', 'bad', true);
  } finally {
    assistantBusy = false;
  }
}

/* ---------- layar kunci ----------
   Sandi diketik oleh laptop sendiri (disimpan terenkripsi di sana), jadi tidak ada
   satu karakter pun yang tersimpan di HP. Bila laptop mati, bangun dulu lewat WoL. */

let unlockBusy = false;

function syncLock(s) {
  const b = $('btnUnlock');
  if (b) b.classList.toggle('is-hint', Boolean(s && s.locked));
  const del = $('btnPassDel');
  if (del) del.hidden = !(s && s.hasPass);
}

async function doUnlock() {
  if (unlockBusy) return;
  if (!conn || !conn.url) {
    notice('Belum tersambung ke laptop. Tempel kode pairing sekali di Pengaturan.', 'bad', true);
    openSheet();
    return;
  }
  const btn = $('btnUnlock');
  const label = btn.textContent;
  unlockBusy = true;
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.textContent = 'Mengetik sandi…';
  try {
    const { data } = await laptop('/api/unlock', { method: 'POST', body: {}, timeout: 25000, retry: 0 });
    store.del(K.unlockWant);
    notice(data.said || 'Laptop terbuka.', 'good', true);
    btn.classList.remove('is-hint');
    await fetchState();
  } catch (err) {
    const e = normalizeError(err);
    const said = (e.data && (e.data.said || e.data.error)) || e.message || 'Laptop menolak perintah ini.';
    const pergi = e.kind === 'offline' || e.kind === 'net' || e.kind === 'timeout';
    /* Kalau laptopnya yang menolak (asisten belum terpasang, sandi belum disimpan), permintaan
       tadi tidak boleh mengulang sendiri tiap kali laptop terlihat hidup. */
    if (!pergi) store.del(K.unlockWant);
    if (pergi) {
      store.set(K.unlockWant, '1');
      wakeHint();
      notice('Laptopnya sedang tidur atau mati. Permintaan buka kunci disimpan: jalan sendiri begitu laptop hidup. Tekan Bangunkan untuk menyahidupkan sekarang.', 'bad', true);
    } else if (/belum disimpan/.test(said)) {
      notice('Simpan sandinya sekali di Pengaturan, lalu tekan Buka kunci.', 'bad', true);
      openSheet();
      const i = $('passInput');
      if (i) setTimeout(() => i.focus(), 350);
    } else if (/asisten/.test(said)) {
      askAssistant();
    } else {
      notice(said, 'bad', true);
    }
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-busy');
    btn.textContent = label;
    unlockBusy = false;
  }
}

async function savePass(remove) {
  const input = $('passInput');
  const err = $('passErr');
  const btn = $('btnPassSave');
  err.hidden = true;
  if (!remove && !input.value) { err.textContent = 'Isi sandinya dulu.'; err.hidden = false; return; }
  btn.disabled = true;
  btn.textContent = remove ? 'Menghapus…' : 'Menyimpan…';
  try {
    const { data } = await laptop('/api/pass', { method: 'POST', body: { p: remove ? '' : input.value }, timeout: 20000, retry: 0 });
    input.value = '';
    $('passNote').textContent = data.said || 'Tersimpan.';
    $('btnPassDel').hidden = !data.hasPass;
    notice(data.hasPass ? 'Sandi layar kunci tersimpan di laptop.' : 'Sandi dihapus dari laptop.', 'good', true);
    await fetchState();
    closeSheet();
  } catch (e2) {
    const e = normalizeError(e2);
    err.textContent = (e.data && e.data.error) || e.message || 'Gagal menyimpan.';
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Simpan';
  }
}

/* ---------- ngobrol (tab Tanya AI) ---------- */

let chatLog = store.get(K.chat, []);

function chatBubble(c) {
  const b = el('div', 'bub ' + (c.role === 'me' ? 'me' : c.role === 'ai' ? 'ai' : 'sys'));
  b.appendChild(document.createTextNode(c.text));
  const t = document.createElement('time');
  t.textContent = fmtAgo(c.at);
  b.appendChild(t);
  return b;
}

function renderChat() {
  const box = $('chat');
  if (!box) return;
  box.textContent = '';
  chatLog.forEach((c) => box.appendChild(chatBubble(c)));
  box.hidden = !chatLog.length;
  const empty = $('chatEmpty');
  if (empty) empty.hidden = chatLog.length > 0;
  box.scrollTop = box.scrollHeight;
}

function chatPush(role, text) {
  chatLog = chatLog.concat([{ role, text, at: Date.now() }]).slice(-40);
  store.set(K.chat, chatLog);
  renderChat();
}

async function ask(text) {
  const box = $('chatInput');
  const t = String(text == null ? (box ? box.value : '') : text).trim();
  if (!t || !requireConn()) return;
  if (box) box.value = '';
  chatPush('me', t);

  const chat = $('chat');
  const thinking = el('div', 'bub sys');
  thinking.textContent = 'Paanz memikirkan…';
  if (chat) { chat.appendChild(thinking); chat.scrollTop = chat.scrollHeight; }

  const t0 = Date.now();
  try {
    const { data, ms } = await laptop('/api/chat', { method: 'POST', body: { text: t } });
    const said = String(data.text || '(jawaban kosong)');
    const took = typeof ms === 'number' ? ms : Date.now() - t0;
    chatPush(data.source === 'ai' ? 'ai' : 'sys', said + '  ·  ' + fmtMs(took));
  } catch (err) {
    chatPush('sys', (err && err.message) || 'Laptop tidak menjawab.');
    if (err && err.kind === 'auth') notice('Token tidak dikenali laptop. Tempel ulang kode pairing.', 'bad', true);
  } finally {
    if (thinking.parentNode) thinking.remove();
  }
}

function requireConn() {
  if (conn && conn.url) return true;
  notice('Sambungkan dulu ke laptop: tempel kode pairing dari Paanz.', 'bad', true);
  openSheet();
  return false;
}

/* ---------- saran aplikasi ---------- */

async function loadApps(force) {
  const cached = store.get(K.apps, null);
  if (cached && Array.isArray(cached.apps) && cached.apps.length) {
    apps = cached.apps;
    appsAt = cached.ts || 0;
  }
  const fresh = apps.length && (Date.now() - appsAt) < APPS_TTL;
  if (!force && (!fresh || !conn || !conn.url)) return apps;

  try {
    const { data } = await laptop('/api/apps', { retry: 0 });
    if (Array.isArray(data.apps) && data.apps.length) {
      apps = data.apps.map((a) => ({ name: String(a.name || ''), kind: String(a.kind || '') })).filter((a) => a.name);
      appsAt = Date.now();
      store.set(K.apps, { ts: appsAt, apps });
    }
  } catch (err) {
    const e = normalizeError(err);
    if (e.kind === 'auth') {
      setStatus('off', 'token salah');
      notice('Token tidak dikenali laptop. Salin ulang kode pairing dari Paanz.', 'bad', true);
    }
    /* selain itu: pakai cache, saran tetap jalan tanpa mengganggu perintah */
  }
  return apps;
}

function scoreMatch(query, name) {
  const n = name.toLowerCase();
  const s = query.toLowerCase().trim();
  if (!s) return 0;
  if (n === s) return 1000 - n.length;
  if (n.startsWith(s)) return 780 - Math.min(80, n.length);
  const idx = n.indexOf(s);
  if (idx >= 0) return 620 - idx * 3 - Math.min(60, n.length);
  let k = 0;
  for (const ch of n) { if (ch === s[k]) k++; if (k === s.length) break; }
  if (k === s.length) return 300 - Math.min(90, n.length);
  const toks = s.split(/[\s-]+/).filter((t) => t.length > 1);
  if (toks.length) {
    const hit = toks.filter((t) => n.includes(t)).length;
    if (hit) return hit * 110 - Math.min(50, n.length);
  }
  return 0;
}

function suggestFor(query) {
  if (!query || query.trim().length < 2) return [];
  const scored = [];
  for (const a of apps) {
    const sc = scoreMatch(query, a.name);
    if (sc > 0) scored.push({ ...a, sc });
  }
  scored.sort((x, y) => y.sc - x.sc || x.name.length - y.name.length);
  return scored.slice(0, 5);
}

function hideSuggest() {
  const box = $('suggest');
  box.hidden = true;
  box.innerHTML = '';
}

function renderSuggest() {
  const box = $('suggest');
  const list = suggestFor($('input').value);
  if (!list.length) { hideSuggest(); return; }
  box.innerHTML = '';
  box.hidden = false;
  box.append(el('span', 'sugg-label', 'mungkin maksud'));
  list.forEach((a) => {
    const b = el('button', 'sugg');
    b.type = 'button';
    b.append(el('span', null, a.name));
    if (a.kind) b.append(el('span', 'sugg-kind', a.kind));
    b.addEventListener('click', () => {
      $('input').value = a.name;
      hideSuggest();
      run(a.name, a.name);
    });
    box.append(b);
  });
}

let suggestTimer = 0;
function onType() {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(renderSuggest, 90);
}

/* ---------- suara ---------- */

function pickMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/ogg;codecs=opus'
  ];
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function voiceSupported() {
  return !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

function setVoiceMode(mode) {
  const b = $('voiceBtn');
  b.classList.toggle('is-rec', mode === 'rec');
}

function srClass() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

/* ---------- izin mikrofon: ditanya sekali, tidak pernah lagi ----------
   Browser menyimpan jawaban izin per alamat situs, jadi tugas HP cuma: tahu jawabannya
   (lewat Permissions API), menyimpannya, dan berhenti bertanya ulang kalau pernah ditolak. */

let micState = store.get(K.mic, '');   // '' belum tahu | 'ok' diizinkan | 'no' ditolak
let micAsked = false;

function applyMicState(state) {
  const next = state === 'granted' ? 'ok' : state === 'denied' ? 'no' : '';
  if (!next && micState) return;   // status sementara: jangan menghapus jawaban yang sudah ada
  micState = next;
  if (next) store.set(K.mic, next);
}

async function micProbe(force) {
  if (micState === 'ok' && !force) return micState;
  const perms = navigator.permissions;
  if (!perms || !perms.query) return micState;
  try {
    const st = await perms.query({ name: 'microphone' });
    applyMicState(st.state);
    st.onchange = () => applyMicState(st.state);
  } catch (_) { /* browser lama tidak mengenal nama "microphone" */ }
  return micState;
}

/* Dipanggil dari gerakan jari (menekan "Sambungkan" atau menahan tombol hijau) supaya
   browser boleh menampilkan pertanyaan tepat satu kali, lalu diam selamanya. */
async function micAskOnce() {
  if (micAsked) return micState;
  micAsked = true;
  await micProbe();
  if (micState || !voiceSupported()) return micState;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    applyMicState('granted');
    $('fieldHint').textContent = 'mikrofon aktif — tahan tombol hijau untuk bicara';
  } catch (_) {
    applyMicState('denied');
  }
  return micState;
}

function micBlockedHint(where) {
  $('fieldHint').textContent = 'mikrofon diblokir browser — ketik perintahnya saja';
  if (where === 'pair') {
    notice('Mikrofon tidak diizinkan, jadi pakai tombolnya tidak akan mendengar. Ketik tetap jalan penuh; kalau mau bicara, izinkan mikrofon di setelan browser lalu buka ulang situs ini.', 'info');
  }
}

async function startVoice() {
  if (voice.active) return;
  if (!requireConn()) return;
  if (micState === 'no') {
    micProbe(true);
    if (micState === 'no') { micBlockedHint(); return; }
  }
  voice.wantStop = false;
  voice.srErr = null;
  const SR = srClass();
  if (SR) { srStart(SR); return; }
  await mrStart();
}

/* Pengenalan suara bawaan browser: tanpa kuota AI, balasan lebih cepat. */
function srStart(SR) {
  let r;
  try { r = new SR(); } catch (_) { mrStart(); return; }

  voice.active = true;
  voice.sr = r;
  setVoiceMode('rec');
  $('voiceBtn').classList.add('is-held');
  $('fieldHint').textContent = 'mendengar…';
  voice.t0 = Date.now();
  startWave();

  let finalText = '';
  let heard = '';

  r.lang = 'id-ID';
  r.interimResults = true;
  r.continuous = false;
  r.maxAlternatives = 1;
  r.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      const s = String((res[0] && res[0].transcript) || '').trim();
      if (!s) continue;
      if (res.isFinal) finalText = (finalText ? finalText + ' ' : '') + s;
      else heard = s;
    }
    $('fieldHint').textContent = 'dengar: ' + (finalText || heard || '…');
  };
  r.onerror = (e) => { voice.srErr = String((e && e.error) || 'error'); };
  r.onend = () => {
    const err = voice.srErr;
    voice.srErr = null;
    voice.sr = null;
    voice.active = false;
    stopVoiceVisual();
    cleanupStream();
    const held = Date.now() - voice.t0;
    const text = (finalText || heard || '').trim();
    if (text) {
      const input = $('input');
      input.value = text;
      input.selectionStart = input.value.length;
      $('fieldHint').textContent = 'langsung jalan · salah dengar? ketik ulang lalu tekan Jalankan';
      onType();
      run(text);
      ping({ quiet: true });
      return;
    }
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      applyMicState('denied');
      micBlockedHint();
      return;
    }
    if (text || !err) applyMicState('granted');
    if (err === 'no-speech' || held < 450) $('fieldHint').textContent = 'kedengarannya terlalu singkat — tahan lagi sambil bicara';
    else $('fieldHint').textContent = 'tidak ada kata terbaca — coba lagi atau ketik';
  };

  try {
    r.start();
  } catch (_) {
    voice.active = false;
    voice.sr = null;
    stopVoiceVisual();
    notice('Pengenalan suara browser lagi sibuk — pakai rekaman biasa.', 'info');
    mrStart();
  }
}

/* Cadangan: rekam lalu minta laptop mengubah suara jadi teks. */
async function mrStart() {
  if (voice.active) return;
  if (!requireConn()) return;

  if (!voiceSupported()) {
    notice('Browser ini tidak bisa merekam. Ketik perintahnya saja, hasilnya sama.', 'info');
    $('input').focus();
    return;
  }

  voice.wantStop = false;
  voice.active = true;
  setVoiceMode('rec');
  $('voiceBtn').classList.add('is-held');
  $('fieldHint').textContent = 'mendengar…';

  try {
    voice.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    applyMicState('granted');
  } catch (err) {
    stopVoiceVisual();
    voice.active = false;
    applyMicState('denied');
    micBlockedHint();
    notice('Mikrofon tidak diizinkan. Tidak masalah — ketik saja perintahnya di bawah.', 'info');
    $('input').focus();
    return;
  }

  if (voice.wantStop) { voice.wantStop = false; stopVoice(); return; }

  const mime = pickMime();
  try {
    voice.mr = mime ? new MediaRecorder(voice.stream, { mimeType: mime }) : new MediaRecorder(voice.stream);
  } catch (err) {
    stopVoiceVisual();
    voice.active = false;
    cleanupStream();
    notice('Rekaman tidak didukung browser ini. Pakai kolom ketik ya.', 'info');
    return;
  }
  voice.mime = mime || voice.mr.mimeType || 'audio/webm';
  voice.chunks = [];
  voice.mr.ondataavailable = (e) => { if (e.data && e.data.size) voice.chunks.push(e.data); };
  voice.mr.onstop = finishVoice;

  try { voice.mr.start(250); } catch (_) { /* beberapa browser menolak timeslice */ voice.mr.start(); }
  voice.t0 = Date.now();
  startWave();
}

function startWave() {
  const canvas = $('wave');
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let bars = null;

  if (AudioCtx) {
    try {
      voice.ctx = new AudioCtx();
      const src = voice.ctx.createMediaStreamSource(voice.stream);
      voice.analyser = voice.ctx.createAnalyser();
      voice.analyser.fftSize = 128;
      voice.analyser.smoothingTimeConstant = 0.72;
      src.connect(voice.analyser);
      bars = new Uint8Array(voice.analyser.frequencyBinCount);
    } catch (_) { voice.analyser = null; }
  }

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(160, Math.round((canvas.clientWidth || 300) * dpr));
  const h = Math.round(34 * dpr);
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext && canvas.getContext('2d');

  const draw = () => {
    if (!voice.active) return;
    voice.raf = requestAnimationFrame(draw);

    const secs = (Date.now() - voice.t0) / 1000;
    $('voiceTimer').textContent = secs.toFixed(1).replace('.', ',') + ' dtk';
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    ctx.fillStyle = css.getPropertyValue('--go-ink').trim() || '#06120e';

    const n = 28;
    const gap = 3 * dpr;
    const bw = (w - gap * (n - 1)) / n;
    if (voice.analyser) {
      voice.analyser.getByteFrequencyData(bars);
      for (let i = 0; i < n; i++) {
        const v = bars[Math.floor((i / n) * (bars.length * 0.7))] / 255;
        const bh = Math.max(2 * dpr, Math.pow(v, 0.85) * h * 0.92);
        const x = i * (bw + gap);
        const y = (h - bh) / 2;
        if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x, y, bw, bh, bw / 2); ctx.fill(); }
        else ctx.fillRect(x, y, bw, bh);
      }
    } else {
      for (let i = 0; i < n; i++) {
        const bh = (2 + Math.abs(Math.sin(secs * 4 + i)) * 6) * dpr;
        ctx.fillRect(i * (bw + gap), (h - bh) / 2, bw, bh);
      }
    }
  };
  draw();
}

function stopVoiceVisual() {
  setVoiceMode('off');
  $('voiceBtn').classList.remove('is-held');
  cancelAnimationFrame(voice.raf);
  voice.raf = 0;
}

function stopVoice() {
  if (!voice.active) return;
  if (voice.sr) { try { voice.sr.stop(); } catch (_) { /* sudah selesai */ } return; }
  if (!voice.mr || voice.mr.state === 'inactive') {
    voice.active = false;
    stopVoiceVisual();
    cleanupStream();
    $('fieldHint').textContent = 'lepas untuk berhenti, tahan untuk merekam lagi';
    return;
  }
  voice.duration = Date.now() - voice.t0;
  try { voice.mr.stop(); } catch (_) { /* sudah berhenti */ }
}

function cleanupStream() {
  if (voice.stream) {
    voice.stream.getTracks().forEach((t) => t.stop());
    voice.stream = null;
  }
  if (voice.ctx) {
    try { voice.ctx.close(); } catch (_) {}
    voice.ctx = null;
  }
  voice.analyser = null;
  voice.mr = null;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(new Error('baca rekaman gagal'));
    fr.readAsDataURL(blob);
  });
}

/* ---------- rekaman browser → WAV 16 kHz mono (satu-satunya format yang pasti dibaca Gemini) ---------- */

const SEND_RATE = 16000;

function wavFromPcm(mono, sampleRate) {
  const n = mono.length;
  const ab = new ArrayBuffer(44 + n * 2);
  const v = new DataView(ab);
  const put = (off, str) => { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); };
  put(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); put(8, 'WAVE');
  put(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    o += 2;
  }
  return new Blob([ab], { type: 'audio/wav' });
}

async function toWav(blob) {
  const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  if (String.fromCharCode(head[0], head[1], head[2], head[3]) === 'RIFF') return blob;
  const AC = window.AudioContext || window.webkitAudioContext;
  const OC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC || !OC || !blob.arrayBuffer) return null;
  let ac = null;
  try {
    ac = new AC();
    const decoded = await ac.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.max(1, Math.round(decoded.length * SEND_RATE / decoded.sampleRate));
    const off = new OC(1, frames, SEND_RATE);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    return wavFromPcm(rendered.getChannelData(0), SEND_RATE);
  } catch (err) {
    return null;
  } finally {
    if (ac) { try { await ac.close(); } catch (_) {} }
  }
}

async function finishVoice() {
  stopVoiceVisual();
  const held = voice.duration || (Date.now() - voice.t0);
  voice.active = false;
  const chunks = voice.chunks;
  const mime = voice.mime;
  cleanupStream();

  if (held < 500 || !chunks.length) {
    $('fieldHint').textContent = 'kedengarannya terlalu singkat — tahan lagi sambil bicara';
    return;
  }

  $('fieldHint').textContent = 'mengubah suara jadi teks…';
  setStatus('checking', 'memproses suara…');

  try {
    const raw = new Blob(chunks, { type: mime });
    const wav = await toWav(raw);
    const rec = wav || raw;
    const audio = await blobToBase64(rec);
    const { data } = await laptop('/api/stt', {
      method: 'POST',
      body: { audio, mime: wav ? 'audio/wav' : mime },
      timeout: 26000,
      retry: 0
    });
    const text = (data.text || '').trim();
    if (!text) {
      $('fieldHint').textContent = 'tidak ada kata yang terbaca — tahan lagi dan bicara lebih dekat ke mikrofon';
      ping({ quiet: true });
      return;
    }
    const input = $('input');
    input.value = text;
    input.selectionStart = input.value.length;
    $('fieldHint').textContent = 'langsung jalan · salah dengar? ketik ulang lalu tekan Jalankan';
    onType();
    run(text);
    ping({ quiet: true });
  } catch (err) {
    $('fieldHint').textContent = '';
    if (err.kind === 'auth') notice('Token tidak dikenali laptop. Tempel ulang kode pairing.', 'bad', true);
    else if (err.kind === 'timeout') notice('Laptop lama menjawab suara. Coba lagi, atau ketik saja.', 'bad');
    else notice(err.message || 'Suara gagal dikirim. Ketik saja perintahnya.', 'bad');
    ping({ quiet: true });
  }
}

/* ---------- state laptop (/api/state: cek token + kesiapan suara) ---------- */

let laptopState = null;
let pingTicks = 0;

async function fetchState() {
  if (!conn || !conn.url) return null;
  try {
    const { data } = await laptop('/api/state', { retry: 0 });
    laptopState = data;
    syncLock(data);
    syncBright(data && data.brightness);
    syncVol(data && data.volume);
    syncWake(data);
    if (data && data.live === false && live.want) {
      liveStop();
      liveFlag('off', 'mati');
      $('liveEmpty').textContent = 'Layar live dimatikan di Paanz. Nyalakan lewat tab HP di laptop, lalu tekan Nyalakan lagi di sini.';
    }
    lastGoodAt = Date.now();
    renderConnInfo();
    if (apps.length === 0) loadApps();
    return data;
  } catch (err) {
    const e = normalizeError(err);
    if (e.kind === 'auth') {
      setStatus('off', 'token salah');
      notice('Kode pairing tidak dikenali laptop. Salin ulang kodenya dari Paanz, lalu tempel lagi.', 'bad', true);
    }
    return null;
  }
}

/* ---------- layar live + sentuhan ----------
   Laptop mengirim bingkai JPEG terus-menerus (multipart), HP mengirim balik
   satu kejadian per ketukan. Tidak ada await di jalur jari: perintah masuk antrean
   dan dikirim berurutan, jadi geseran tetap terasa seperti touchpad. */

const LIVE_HINT = 'Tuas: seret bebas ke arah mana pun = gerak kursor, ketuk = klik sesuai tombol · di layar: ketuk = klik di titik itu · dua jari = gulir · tahan = klik kanan';

const live = {
  want: false, on: false, fail: 0, hold: 0, drag: false, pinch: false,
  lastMove: 0, lastTap: 0, lastAt: null, tapAt: null, scrollBase: 0,
  ab: null, blob: '', busy: false, at: [], idle: 0, full: false,
  fps: 9, w: 1024, q: 48, tuneAt: 0, stall: 0, watch: 0, got: 0,
};
const pts = new Map();

/* ---------- gema kursor ----------
   Bingkai JPEG baru terlihat di HP sekitar setengah detik sesudah laptop mengambilnya, jadi
   kursor yang hanya ikut bingkai pasti terasa telat. Tanda kursor di HP digerakkan seketika oleh
   gerakan yang baru dikirim, lalu tiap bingkai mengoreksinya dengan posisi asli dari laptop. */
const echo = { x: -1, y: -1, sw: 0, sh: 0, at: 0, box: null };

function echoEl() {
  if (echo.box && echo.box.isConnected) return echo.box;
  const host = $('liveBox');
  if (!host) return null;
  const d = document.createElement('div');
  d.className = 'curEcho';
  d.hidden = true;
  host.appendChild(d);
  echo.box = d;
  return d;
}

/* Posisi dalam piksel layar asli → piksel di layar HP. Rect gambar dibaca ulang tiap kali tanda ini
   digambar (sekitar 8 kali per detik), jadi tetap benar saat berpindah ke layar penuh. */
function echoPaint() {
  const d = echoEl();
  if (!d) return;
  if (!(echo.sw > 0 && echo.sh > 0) || echo.x < 0 || echo.y < 0 || !live.on) { d.hidden = true; return; }
  const r = $('liveImg').getBoundingClientRect();
  if (!r.width || !r.height) { d.hidden = true; return; }
  const fx = Math.min(1, Math.max(0, echo.x / echo.sw));
  const fy = Math.min(1, Math.max(0, echo.y / echo.sh));
  d.style.left = Math.round(r.left + fx * r.width) + 'px';
  d.style.top = Math.round(r.top + fy * r.height) + 'px';
  d.hidden = false;
}

function echoAnchor(cur, screen) {
  if (screen && screen[0] > 0 && screen[1] > 0) { echo.sw = screen[0]; echo.sh = screen[1]; }
  if (cur) { echo.x = cur[0]; echo.y = cur[1]; echo.at = Date.now(); }
  echoPaint();
}

function echoMove(dx, dy) {
  if (!(echo.sw > 0)) return;
  if (echo.x < 0) { echo.x = echo.sw / 2; echo.y = echo.sh / 2; }
  echo.x = Math.min(echo.sw - 1, Math.max(0, echo.x + dx));
  echo.y = Math.min(echo.sh - 1, Math.max(0, echo.y + dy));
  echo.at = Date.now();
  echoPaint();
}

function echoTo(fx, fy) {
  if (!(echo.sw > 0)) return;
  echo.x = Math.min(echo.sw - 1, Math.max(0, fx * echo.sw));
  echo.y = Math.min(echo.sh - 1, Math.max(0, fy * echo.sh));
  echo.at = Date.now();
  echoPaint();
}

function echoHide() {
  if (echo.box) echo.box.hidden = true;
}

/* ---------- jalur kendali ----------
   Satu permintaan boleh terbang, sisanya ditumpuk jadi satu. Antrean yang memanjang adalah
   jeda yang terasa: di jarak jauh RTT bisa 300 ms, dan tuas mengirim gerak tiap tarikan frame.
   Gerak relatif dijumlahkan, gerak absolut ambil yang terbaru, ketukan/tikan tetap berurutan. */
const inq = [];
let inflight = false;
const NUDGE_MAX = 400;   // batas yang diterima laptop per langkah

function sendInput(ev) {
  if (!conn || !conn.url) return;
  /* Gema lebih dulu, antrean kemudian: tanda kursor tidak boleh menunggu jaringan. */
  if (ev.t === 'nudge') echoMove(ev.dx, ev.dy);
  else if (ev.t === 'move' || ev.t === 'click') { if (typeof ev.x === 'number' && typeof ev.y === 'number') echoTo(ev.x, ev.y); }
  const last = inq[inq.length - 1];
  if (last && last.t === ev.t && ev.t === 'nudge') { last.dx += ev.dx; last.dy += ev.dy; }
  else if (last && last.t === ev.t && ev.t === 'move') inq[inq.length - 1] = ev;
  else inq.push(ev);
  // Beban berlebih: buang gerak tertua. Ketukan, tikan, dan tombol tidak pernah dibuang.
  if (inq.length > 6) {
    const i = inq.findIndex((x) => x.t === 'nudge' || x.t === 'move');
    if (i >= 0) inq.splice(i, 1);
  }
  pumpInput();
}

function pumpInput() {
  if (inflight || !inq.length || !conn || !conn.url) return;
  const ev = inq.shift();
  if (ev.t === 'nudge') {
    const dx = Math.max(-NUDGE_MAX, Math.min(NUDGE_MAX, ev.dx));
    const dy = Math.max(-NUDGE_MAX, Math.min(NUDGE_MAX, ev.dy));
    const rx = ev.dx - dx;
    const ry = ev.dy - dy;
    if (rx || ry) inq.unshift({ t: 'nudge', dx: rx, dy: ry });
    if (!dx && !dy) { pumpInput(); return; }
    ev.dx = dx; ev.dy = dy;
  }
  inflight = true;
  laptop('/api/input', { method: 'POST', body: ev, timeout: 2500, retry: 0 })
    .catch(() => null)
    .finally(() => { inflight = false; pumpInput(); });
}

function liveUrl() {
  return conn.url + '/api/live?t=' + encodeURIComponent(conn.token || '')
    + '&fps=' + live.fps + '&w=' + live.w + '&q=' + live.q;
}

function liveFlag(state, text) {
  const f = $('liveFlag');
  if (f) { f.dataset.state = state; f.textContent = text; }
  const s = $('liveStat');
  if (s && (state === 'off' || state === 'bad')) s.textContent = state === 'bad' ? 'terputus' : 'mati';
}

/* ngrok menyuntik halaman peringatan ke permintaan yang tampak seperti browser,
   termasuk <img>, jadi aliran diambil dengan fetch (header pengabai bisa dikirim)
   dan tiap bingkai dilepas sebagai blob URL. */
const CRLFCRLF = new Uint8Array([13, 10, 13, 10]);
const dec = new TextDecoder('latin1');

function findSeq(buf, seq, from) {
  for (let i = from; i <= buf.length - seq.length; i += 1) {
    let k = 0;
    while (k < seq.length && buf[i + k] === seq[k]) k += 1;
    if (k === seq.length) return i;
  }
  return -1;
}

function showFrame(bytes) {
  const img = $('liveImg');
  if (live.busy) return;                       // buang bingkai daripada menumpuk di antrean HP
  live.busy = true;
  const u = URL.createObjectURL(new Blob([bytes.slice()], { type: 'image/jpeg' }));
  const done = () => {
    live.busy = false;
    if (live.blob) URL.revokeObjectURL(live.blob);
    live.blob = u;
    markFrame();
  };
  img.addEventListener('load', done, { once: true });
  img.addEventListener('error', () => { live.busy = false; URL.revokeObjectURL(u); }, { once: true });
  img.src = u;
}

function markFrame() {
  if (!live.on) return;
  live.fail = 0;
  const now = Date.now();
  live.got = now;
  /* Laptop berhenti melaporkan kursor (helper lama atau kursor di luar layar): hapus tandanya
     daripada tertinggal di tempat yang salah. */
  if (echo.at && now - echo.at > 8000) { echo.at = 0; echo.x = -1; }
  echoPaint();
  live.at.push(now);
  if (live.at.length > 8) live.at.shift();
  liveFlag('on', 'live');
  if (live.at.length > 1) {
    const span = live.at[live.at.length - 1] - live.at[0];
    const gap = Math.round(span / (live.at.length - 1));
    const fps = ((live.at.length - 1) * 1000) / Math.max(1, span);
    $('liveStat').textContent = fps.toFixed(1).replace('.', ',') + ' bingkai/dtk · ' + gap + ' ms';
    if (live.at.length > 3) tuneLive(gap);
  }
}

/* Jarak jauh membuat uplink lebih lambat daripada laptop menghasilkan bingkai, jadi mutu diturunkan
   supaya pipa tidak pernah penuh — dan dinaikkan lagi begitu ada ruang. Angka baru dikirim ke laptop
   untuk dipakai pada bingkai berikutnya; aliran TIDAK disambung ulang, karena sambung ulang itulah
   yang dulu tampak sebagai layar yang putus sendiri. */
function applyLive() {
  if (!live.want) return;
  live.tuneAt = Date.now();
  laptop('/api/live/opt', {
    method: 'POST', body: { fps: live.fps, w: live.w, q: live.q }, timeout: 2500, retry: 0,
  }).catch((e) => {
    // Laptop lama belum punya jalur ini: masih bisa, lewat sambung ulang.
    if (e && e.status === 404) restartLive();
  });
}

function tuneLive(gap) {
  /* Hanya bingkai yang benar-benar berhenti yang berhak menyambung ulang. Melambat dilawan dengan
     gambar yang lebih kecil, bukan dengan memutus aliran. */
  live.stall = gap > 2600 ? live.stall + 1 : 0;
  if (live.stall >= 2) { live.stall = 0; restartLive(true); return; }
  if (Date.now() - live.tuneAt < 5000) return;
  const before = live.fps + '/' + live.w + '/' + live.q;
  if (gap > 900 && live.w > 780) live.w = 780;
  else if (gap > 620 && live.q > 34) live.q -= 6;
  else if (gap > 430 && live.fps > 6) live.fps = 6;
  else if (gap < 250 && live.q < 54) live.q += 4;
  else if (gap < 210 && live.w < 1180) live.w = 1180;
  else if (gap < 180 && live.fps < 12) live.fps = 12;
  if (live.fps + '/' + live.w + '/' + live.q !== before) applyLive();
}

function restartLive(quiet) {
  if (!live.want) return;
  if (live.ab) { try { live.ab.abort(); } catch (_) { /* sudah putus */ } live.ab = null; }
  live.at = [];
  live.busy = false;
  live.fail = 0;
  live.tuneAt = Date.now();   // jangan langsung menilai ulang aliran yang baru saja disambung
  /* quiet = sambung ulang diam-diam: bingkai terakhir tetap tertampil dan tulisan "live" tidak
     berubah, jadi pengguna tidak pernah melihat layar putus sebelum ia memutuskannya sendiri. */
  if (!quiet) liveFlag('wait', 'menyesuaikan');
  livePump();
}

/* Penjaga aliran: laptop berhenti mengirim bingkai (tidur, helper mati, jaringan macet) tidak boleh
   terlihat sebagai layar yang berhenti. Bila tujuh detik tanpa satu bingkai pun, HP menyambung
   ulang sendiri sambil menahan gambar terakhir. */
function liveWatch(on) {
  clearInterval(live.watch);
  live.watch = 0;
  if (!on) return;
  live.watch = setInterval(() => {
    if (!live.want) { clearInterval(live.watch); live.watch = 0; return; }
    if (!live.got) return;
    if (Date.now() - live.got > 7000) { live.got = Date.now(); restartLive(true); }
  }, 2500);
}

let liveGen = 0;

async function livePump() {
  if (!live.want) return;
  const gen = ++liveGen;   // aliran lama harus diam setelah diganti, jangan ikut sambung ulang
  const ab = new AbortController();
  live.ab = ab;
  let buf = new Uint8Array(0);
  try {
    const r = await fetch(liveUrl(), {
      headers: { 'ngrok-skip-browser-warning': '1' },
      cache: 'no-store',
      signal: ab.signal,
    });
    const ct = r.headers.get('content-type') || '';
    if (!r.body) { $('liveImg').src = liveUrl(); return; }   // browser tanpa aliran: balik ke <img>
    if (!r.ok || !/multipart/i.test(ct)) throw new Error('laptop mengirim ' + (ct.split(';')[0] || ' Respons') + ' bukan layar');
    const rd = r.body.getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      if (gen !== liveGen) return;
      if (value && value.length) {
        const next = new Uint8Array(buf.length + value.length);
        next.set(buf, 0);
        next.set(value, buf.length);
        buf = next;
      }
      for (;;) {
        const h = findSeq(buf, CRLFCRLF, 0);
        if (h < 0) break;
        const hdr = dec.decode(buf.subarray(0, h));
        const m = /content-length:\s*(\d+)/i.exec(hdr);
        if (!m) { buf = buf.subarray(h + 2); continue; }
        const cm = /x-cur:\s*(-?\d+)\s*,\s*(-?\d+)/i.exec(hdr);
        const sm = /x-screen:\s*(\d+)\s*,\s*(\d+)/i.exec(hdr);
        if (cm || sm) {
          echoAnchor(cm ? [Number(cm[1]), Number(cm[2])] : null, sm ? [Number(sm[1]), Number(sm[2])] : null);
        }
        const start = h + 4;
        const end = start + Number(m[1]);
        if (buf.length < end + 2) break;
        showFrame(buf.subarray(start, end));
        buf = buf.subarray(end + 2);
      }
    }
    throw new Error('aliran selesai');
  } catch (err) {
    /* Aliran yang sudah diganti (mis. kualitasnya baru disesuaikan) jangan ikut menyambung ulang:
       dua pembaca sekaligus membuat layar justru patah-patah. */
    if (!live.want || gen !== liveGen) return;
    if (String((err && err.message) || '') === 'laptop mengirim text/html bukan layar') {
      liveFlag('bad', 'dicegat ngrok');
      liveMsg('dicegat ngrok', 'Ngrok menahan layarnya. Paanz sudah mengirim header pengabai; kalau masih gagal, pakai pairing alamat LAN (192.168.x.x:8777) atau akun ngrok tanpa halaman peringatan.');
      return;
    }
    liveRetry();
  }
}

/* Bingkai pertama dari potret tunggal: layar sudah terlihat sebelum aliran sempat tersambung. */
async function livePeek() {
  try {
    const r = await fetch(conn.url + '/api/shot?t=' + encodeURIComponent(conn.token || ''), {
      headers: { 'ngrok-skip-browser-warning': '1' },
      cache: 'no-store',
    });
    if (!r.ok) return;
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (live.want && !live.at.length) showFrame(bytes);
  } catch (_) { /* aliran tetap yang utama */ }
}

function liveStart() {
  if (!conn || !conn.url) { notice('Belum tersambung ke laptop.', 'info'); openSheet(); return; }  live.want = true;
  if (live.on) return;
  live.on = true;
  live.fail = 0;
  live.at = [];
  $('liveHint').textContent = LIVE_HINT;
  $('liveEmpty').hidden = true;
  $('liveBox').hidden = false;
  $('ctlDock').hidden = false;
  $('btnLive').textContent = 'Matikan';
  $('btnLiveFull').hidden = false;
  liveFlag('wait', 'menyambung');
  $('liveStat').textContent = 'menyambung…';
  livePeek();
  livePump();
  // Bawa kartu layar ke pandangan: di HP kartu ini bisa berada di bawah lipatan.
  $('liveBox').scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function liveStop() {
  live.want = false;
  echoHide();
  if (!live.on) return;
  live.on = false;
  pts.clear();
  clearTimeout(live.hold);
  clearTimeout(live.idle);
  if (live.ab) { try { live.ab.abort(); } catch (_) { /* sudah putus */ } live.ab = null; }
  if (live.blob) { URL.revokeObjectURL(live.blob); live.blob = ''; }
  live.busy = false;
  live.at = [];
  $('liveImg').removeAttribute('src');
  $('liveBox').classList.remove('is-full', 'idle');
  document.body.classList.remove('is-full');
  $('liveBox').hidden = true;
  $('ctlDock').hidden = true;
  $('btnLive').textContent = 'Nyalakan';
  $('btnLiveFull').hidden = true;
  $('btnLiveExit').hidden = true;
  live.full = false;
  $('liveHint').hidden = false;
  liveDock(false);
  liveFlag('off', 'mati');
  const ex = document.exitFullscreen || document.webkitExitFullscreen;
  if (ex && (document.fullscreenElement || document.webkitFullscreenElement)) {
    try { Promise.resolve(ex.call(document)).catch(() => { /* sudah keluar */ }); } catch (_) { /* browser menolak */ }
  }
}

function liveRetry() {
  if (!live.want) return;
  live.fail += 1;
  /* Tidak ada lagi "layar berhenti": selama tombol layar belum dimatikan, HP terus mencoba,
     cuma jeda antar upaya yang membesar sampai 6 detik. Gambar terakhir tetap tertampil. */
  const wait = Math.min(6000, 700 * live.fail);
  liveFlag(live.fail > 3 ? 'wait' : 'wait', live.fail > 3 ? 'mencoba lagi' : 'sambung ulang');
  if (live.fail === 6) liveMsg('laptop sulit dijangkau', 'Laptop sulit dijangkau — mungkin sedang tidur. Layar tetap dicoba terus; tekan Bangunkan untuk menyahidupkan.');
  setTimeout(() => { if (live.want) livePump(); }, wait);
}

/* Keterangan pendek di bingkai (tetap terlihat saat layar penuh) + penjelasan panjang di bawah kartu. */
function liveMsg(short, long) {
  $('liveStat').textContent = short;
  $('liveHint').textContent = long;
}

/** Posisi jari → 0..1 pada gambar (gambar punya rect sendiri, jadi tidak ada ruang hitam terbalik). */
function livePoint(e) {
  const img = $('liveImg');
  const r = img.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
  };
}

function liveDist() {
  const a = [...pts.values()];
  if (a.length < 2) return 0;
  return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
}

function liveCenterY() {
  const a = [...pts.values()];
  return a.reduce((s, p) => s + p.y, 0) / a.length;
}

/* Kontrol satu-satunya: dipindah ke dalam bingkai saat layar penuh, kembali ke kartu saat keluar. */
function liveDock(inBox) {
  const dock = $('ctlDock');
  const slot = $('ctlSlot');
  if (!dock) return;
  const host = inBox ? $('liveBox') : slot;
  if (host && dock.parentNode !== host) host.append(dock);
}

function wireLive() {
  const img = $('liveImg');
  const box = $('liveBox');

  $('btnLive').addEventListener('click', () => (live.want ? liveStop() : liveStart()));
  const isLiveFull = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement)
    || box.classList.contains('is-full');
  const wake = () => {
    box.classList.remove('idle');
    clearTimeout(live.idle);
    if (live.full) live.idle = setTimeout(() => box.classList.add('idle'), 3200);
  };
  const setLiveFull = (on) => {
    live.full = on;
    $('btnLiveExit').hidden = !on;
    $('liveHint').hidden = on;
    document.body.classList.toggle('is-full', on);
    box.classList.toggle('idle', false);
    liveDock(on);
    clearTimeout(live.idle);
    if (on) {
      wake();
      const lock = screen.orientation && screen.orientation.lock;
      if (lock) Promise.resolve(lock.call(screen.orientation, 'landscape')).catch(() => { /* HP melarang */ });
    } else if (screen.orientation && screen.orientation.unlock) {
      try { screen.orientation.unlock(); } catch (_) { /* tidak mendukung */ }
    }
  };
  const goFull = () => {
    const req = box.requestFullscreen || box.webkitRequestFullscreen;
    if (!req) { box.classList.add('is-full'); setLiveFull(true); return; }  // iOS Safari: penutup CSS
    try {
      Promise.resolve(req.call(box)).catch(() => {
        box.classList.add('is-full');
        setLiveFull(true);
      });
    } catch (_) {
      box.classList.add('is-full');
      setLiveFull(true);
    }
  };
  const outFull = () => {
    box.classList.remove('is-full');
    const ex = document.exitFullscreen || document.webkitExitFullscreen;
    if (ex && (document.fullscreenElement || document.webkitFullscreenElement)) {
      try { Promise.resolve(ex.call(document)).catch(() => { }); } catch (_) { /* sudah keluar */ }
    }
    setLiveFull(false);
  };
  $('btnLiveFull').addEventListener('click', () => (isLiveFull() ? outFull() : goFull()));
  $('btnLiveExit').addEventListener('click', outFull);
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => setLiveFull(isLiveFull())));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isLiveFull()) outFull(); });

  img.addEventListener('error', () => { if (live.blob === '' && live.on) liveRetry(); });
  box.addEventListener('pointerdown', wake, { passive: true });
  box.addEventListener('touchstart', wake, { passive: true });

  img.addEventListener('pointerdown', (e) => {
    if (!live.on) return;
    e.preventDefault();
    const p = livePoint(e);
    if (!p) return;
    pts.set(e.pointerId, p);
    try { img.setPointerCapture(e.pointerId); } catch (_) { /* sebagian browser menolak */ }
    if (pts.size >= 2) {
      live.pinch = true;
      live.scrollBase = liveCenterY();
      clearTimeout(live.hold);
      if (live.drag) { live.drag = false; sendInput({ t: 'up' }); }
      return;
    }
    live.drag = false;
    live.tapAt = p;
    clearTimeout(live.hold);
    // tahan sebentar tanpa gerak = klik kanan
    live.hold = setTimeout(() => {
      if (live.on && !live.drag && pts.size === 1) sendInput({ t: 'click', btn: 'right', x: p.x, y: p.y });
    }, 560);
  });

  img.addEventListener('pointermove', (e) => {
    if (!live.on || !pts.has(e.pointerId)) return;
    const p = livePoint(e);
    if (!p) return;
    pts.set(e.pointerId, p);
    if (live.pinch) {
      const y = liveCenterY();
      const dy = live.scrollBase - y;
      if (Math.abs(dy) > 0.06) {
        live.scrollBase = y;
        sendInput({ t: 'wheel', dy });
      }
      return;
    }
    const far = Math.hypot(p.x - live.tapAt.x, p.y - live.tapAt.y) > 0.02;
    if (!live.drag && far) {
      live.drag = true;
      clearTimeout(live.hold);
      sendInput({ t: 'down', x: live.tapAt.x, y: live.tapAt.y });
    }
    if (live.drag && Date.now() - live.lastMove > 45) {
      live.lastMove = Date.now();
      sendInput({ t: 'move', x: p.x, y: p.y });
    }
  });

  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId);
    pts.delete(e.pointerId);
    clearTimeout(live.hold);
    if (live.pinch) {
      if (pts.size < 2) live.pinch = false;
      return;
    }
    if (live.drag) {
      live.drag = false;
      sendInput({ t: 'up', x: p.x, y: p.y });
      return;
    }
    if (!live.on) return;
    const dbl = live.lastTap && Date.now() - live.lastTap < 380
      && live.lastAt && Math.hypot(p.x - live.lastAt.x, p.y - live.lastAt.y) < 0.03;
    live.lastTap = Date.now();
    live.lastAt = p;
    sendInput({ t: 'click', x: p.x, y: p.y, times: dbl ? 2 : 1 });
  };

  img.addEventListener('pointerup', end);
  img.addEventListener('pointercancel', end);
  img.addEventListener('lostpointercapture', end);
  // scroll roda tikus (dipakai saat membuka layar live dari laptop/desktop)
  img.addEventListener('wheel', (e) => {
    if (!live.on) return;
    e.preventDefault();
    sendInput({ t: 'wheel', dy: e.deltaY / 300 });
  }, { passive: false });

  const typeGo = () => {
    const v = ($('liveType').value || '').trim();
    if (!v) { notice('Isi dulu teks yang mau diketik ke laptop.', 'info'); return; }
    sendInput({ t: 'text', text: v });
    $('liveType').value = '';
  };
  $('btnLiveType').addEventListener('click', typeGo);
  $('liveType').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendInput({ t: 'key', combo: 'enter' }); typeGo(); }
  });
  $('btnLiveEnter').addEventListener('click', () => sendInput({ t: 'key', combo: 'enter' }));

  /* Menu klik: satu ketukan = satu aksi, dan tombol terakhir yang dipilih juga dipakai saat tuas
     diketuk tanpa digeser. Tidak ada lapisan dialog yang harus ditutup. */
  const CLICK = { left: { btn: 'left', times: 1 }, right: { btn: 'right', times: 1 }, double: { btn: 'left', times: 2 } };
  const CLICK_NAME = { left: 'Klik kiri', right: 'Klik kanan', double: 'Klik ganda' };
  const CLICK_BTN = { left: $('btnClickL'), right: $('btnClickR'), double: $('btnClickD') };
  let clickMode = CLICK[store.get(K.click, 'left')] ? store.get(K.click, 'left') : 'left';

  function paintClick() {
    const box = $('stick');
    Object.keys(CLICK_BTN).forEach((k) => {
      const b = CLICK_BTN[k];
      if (!b) return;
      b.classList.toggle('is-active', k === clickMode);
      b.setAttribute('aria-pressed', k === clickMode ? 'true' : 'false');
    });
    if (!box) return;
    box.title = 'Seret bebas ke arah mana pun = gerak kursor · ketuk = ' + CLICK_NAME[clickMode];
    box.setAttribute('aria-label', 'Tuas penggerak mouse, ketuk untuk ' + CLICK_NAME[clickMode]);
  }

  Object.keys(CLICK_BTN).forEach((k) => {
    const b = CLICK_BTN[k];
    if (!b) return;
    b.addEventListener('click', () => {
      clickMode = k;
      store.set(K.click, k);
      paintClick();
      sendInput({ t: 'click', btn: CLICK[k].btn, times: CLICK[k].times });
    });
  });
  paintClick();

  /* ---- tuas analog: bebas gerak ke arah mana pun, asal gerak = titik jari menekan ----
     Kecepatan dihitung dari waktu yang berlalu, bukan dari tick tetap: browser menunda timer
     saat sibuk, dan kursor yang melompat-lompat itulah yang terasa sebagai jeda. Sisa gerak
     pecahan ditabung supaya gerak pelan tidak hilang dibulatkan. */
  const stick = $('stick');
  const knob = $('stickKnob');
  const TOP = 1150;    // px/detik saat tuas ditarik penuh
  const st = { on: false, id: 0, cx: 0, cy: 0, bx: 0, by: 0, vx: 0, vy: 0, moved: 0, rx: 0, ry: 0,
    last: 0, raf: 0, reach: 40, kmax: 30, dead: 3 };
  const setKnob = (x, y) => { knob.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)'; };

  const stickAim = (e) => {
    let vx = e.clientX - (st.cx + st.bx);
    let vy = e.clientY - (st.cy + st.by);
    const len = Math.hypot(vx, vy);
    st.moved = Math.max(st.moved, len);
    if (len > st.reach) { vx *= st.reach / len; vy *= st.reach / len; }
    // Knob digambar dari tengah tuas, jadi ia tidak keluar lingkaran walau jari menekan di tepi.
    let kx = st.bx + vx;
    let ky = st.by + vy;
    const kl = Math.hypot(kx, ky);
    if (kl > st.kmax) { kx *= st.kmax / kl; ky *= st.kmax / kl; }
    setKnob(kx, ky);
    if (len < st.dead) { st.vx = 0; st.vy = 0; return; }
    // Sedikit tarikan = pelan dan presisi, tarikan penuh = cepat; arah tetap bebas 360 derajat.
    const mag = (Math.pow(Math.min(1, len / st.reach), 1.35) * TOP) / Math.max(1e-6, Math.hypot(vx, vy));
    st.vx = vx * mag;
    st.vy = vy * mag;
  };

  function stickStep() {
    if (!st.on) return;
    st.raf = requestAnimationFrame(stickStep);
    const now = Date.now();
    const dt = Math.min(120, now - st.last);
    st.last = now;
    if (!st.vx && !st.vy) return;
    const mx = (st.vx * dt) / 1000 + st.rx;
    const my = (st.vy * dt) / 1000 + st.ry;
    const dx = Math.trunc(mx);
    const dy = Math.trunc(my);
    st.rx = mx - dx;
    st.ry = my - dy;
    if (dx || dy) sendInput({ t: 'nudge', dx, dy });
  }

  const stickOff = () => {
    if (!st.on) return;
    st.on = false;
    cancelAnimationFrame(st.raf);
    st.vx = 0; st.vy = 0; st.rx = 0; st.ry = 0;
    setKnob(0, 0);
    stick.classList.remove('is-on');
  };

  stick.addEventListener('pointerdown', (e) => {
    if (!live.on) return;
    e.preventDefault();
    wake();
    const r = stick.getBoundingClientRect();
    const half = Math.max(28, r.width / 2);
    const kh = Math.max(14, (knob.offsetWidth || 44) / 2);
    st.reach = half - 6;              // sejauh mana jari boleh menarik dari titik tekan
    st.kmax = Math.max(8, half - kh - 2);
    st.dead = Math.max(2.5, st.reach * 0.07);
    st.on = true;
    st.id = e.pointerId;
    st.cx = r.left + r.width / 2;
    st.cy = r.top + r.height / 2;
    st.bx = e.clientX - st.cx;   // jari boleh menekan di mana saja dalam lingkaran
    st.by = e.clientY - st.cy;
    st.moved = 0;
    st.rx = 0; st.ry = 0; st.last = Date.now();
    stick.classList.add('is-on');
    try { stick.setPointerCapture(e.pointerId); } catch (_) { /* sebagian browser menolak */ }
    stickAim(e);
    cancelAnimationFrame(st.raf);
    st.raf = requestAnimationFrame(stickStep);
  });
  stick.addEventListener('pointermove', (e) => { if (st.on && e.pointerId === st.id) { wake(); stickAim(e); } });
  // Tuas yang dilepas tanpa digeser = klik sesuai menu; mode terakhir yang dipakai.
  stick.addEventListener('pointerup', () => {
    if (st.on && live.on && st.moved < 8) sendInput({ t: 'click', btn: CLICK[clickMode].btn, times: CLICK[clickMode].times });
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => stick.addEventListener(ev, stickOff));

  const hold = (el, fn) => {
    if (!el) return;
    let t = 0;
    const stop = () => clearInterval(t);
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      wake();
      fn();
      stop();
      t = setInterval(fn, 300);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => el.addEventListener(ev, stop));
  };
  hold($('btnScrollUp'), () => sendInput({ t: 'wheel', dy: -0.5 }));
  hold($('btnScrollDown'), () => sendInput({ t: 'wheel', dy: 0.5 }));

  /* Layar HP mati atau berpindah aplikasi bukan perintah memutus. Dulu aliran dibuang di sini,
     jadi HP yang kembali dari latar belakang menampilkan layar yang seolah putus sendiri.
     Sekarang aliran dibiarkan hidup dan hanya diperkecil; bila browser sempat membekukan tab,
     penjaga aliran yang menyambung ulang dalam diam. */
  document.addEventListener('visibilitychange', () => {
    if (!live.want) return;
    if (document.hidden) {
      live.tuneAt = Date.now();
      laptop('/api/live/opt', {
        method: 'POST', body: { fps: 2, w: 640, q: 30 }, timeout: 2500, retry: 0,
      }).catch(() => { /* laptop sedang tidak merespons: aliran tetap dipertahankan */ });
      return;
    }
    applyLive();
    if (!live.on || Date.now() - live.got > 4000) restartLive(true);
  });
}

/* ---------- pemutaran ---------- */

let mediaSite = 'spotify';

function wireMedia() {
  $('btnPlay').addEventListener('click', () => run('putar/jeda'));
  $('btnNext').addEventListener('click', () => run('next'));
  $('btnPrev').addEventListener('click', () => run('prev'));
  $('btnFwd5').addEventListener('click', () => run('maju 10 detik'));
  $('btnBack5').addEventListener('click', () => run('mundur 10 detik'));

  const pick = (which) => {
    mediaSite = which;
    $('btnMediaSpotify').classList.toggle('is-on', which === 'spotify');
    $('btnMediaSpotify').setAttribute('aria-pressed', String(which === 'spotify'));
    $('btnMediaYoutube').classList.toggle('is-on', which === 'youtube');
    $('btnMediaYoutube').setAttribute('aria-pressed', String(which === 'youtube'));
  };
  $('btnMediaSpotify').addEventListener('click', () => pick('spotify'));
  $('btnMediaYoutube').addEventListener('click', () => pick('youtube'));

  const go = () => {
    const q = ($('mediaQ').value || '').trim();
    if (!q) { notice('Tulis dulu judul lagu atau videonya.', 'info'); return; }
    run('putar ' + q + ' di ' + mediaSite);
    $('mediaQ').value = '';
  };
  $('btnMediaGo').addEventListener('click', go);
  $('mediaQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
}

/* ---------- koneksi: sheet ---------- */

function openSheet() {
  $('backdrop').hidden = false;
  $('sheet').hidden = false;
  renderConnInfo();
  if (conn && conn.device) $('deviceInput').value = conn.device;
  setTimeout(() => { (conn && conn.url ? $('sheetClose') : $('pairInput')).focus(); }, 60);
}

function closeSheet() {
  $('backdrop').hidden = true;
  $('sheet').hidden = true;
}

function parsePair(raw) {
  const parts = String(raw || '').trim().split('|').map((x) => x.trim());
  if (parts.length < 2) return null;
  const url = parts[0].replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) return null;
  const token = parts[1] || '';
  if (!token) return null;
  return { url, token, device: parts[2] || '' };
}

function saveConn(next) {
  conn = next;
  store.set(K.conn, conn);
  $('deviceLabel').textContent = conn.device || 'laptop';
  renderConnInfo();
}

function renderConnInfo() {
  const box = $('connInfo');
  const dl = $('connList');
  dl.innerHTML = '';
  if (!conn || !conn.url) { box.hidden = true; return; }
  box.hidden = false;
  const rows = [
    ['Alamat laptop', conn.url],
    ['Kode perangkat', conn.device || '(tidak ada)'],
    ['Token', conn.token ? conn.token.slice(0, 4) + '••••' + conn.token.slice(-3) : '(kosong)'],
    ['Koneksi terakhir', conn.lastMs != null ? fmtMs(conn.lastMs) + ' · ' + fmtAgo(lastGoodAt || Date.now()) : 'belum dicoba']
  ];
  if (laptopState) {
    rows.push(['Paanz', laptopState.version ? 'v' + laptopState.version : (conn.version ? 'v' + conn.version : '—')]);
    rows.push(['Nama laptop', laptopState.hostname || conn.hostname || '—']);
    rows.push(['Suara di laptop', laptopState.stt ? 'aktif' : 'belum aktif — tetap bisa dicoba']);
    rows.push(['Aplikasi dikenali', (laptopState.apps != null ? laptopState.apps : apps.length) + ' nama']);
    rows.push(['Layar', laptopState.locked ? 'terkunci — tekan Buka kunci'
      : laptopState.assistant ? 'terbuka' : 'belum terdeteksi — asisten layar kunci belum dipasang']);
    rows.push(['Sandi layar kunci', laptopState.hasPass ? 'tersimpan di laptop' : 'belum disimpan']);
  } else {
    rows.push(['Aplikasi dikenali', apps.length ? apps.length + ' nama' : 'belum dimuat']);
  }
  rows.forEach(([k, v]) => { dl.append(el('dt', null, k), el('dd', null, v)); });
}

/** Ping dulu (tanpa token) lalu cek token lewat /api/state. */
async function handshake() {
  const up = await ping({ quiet: true });
  if (!up) return { ok: false, why: $('statusText').textContent.includes('token') ? 'auth' : 'net' };
  const st = await fetchState();
  if (!st) return { ok: false, why: $('statusText').textContent.includes('token') ? 'auth' : 'state' };
  return { ok: true, state: st };
}

async function doPair() {
  const parsed = parsePair($('pairInput').value);
  const err = $('pairErr');
  if (!parsed) {
    err.textContent = 'Format kode belum benar. Harusnya alamat|token|kode perangkat, dipisah tanda | .';
    err.hidden = false;
    return;
  }
  err.hidden = true;
  saveConn(parsed);
  $('pairInput').value = '';
  $('btnPair').disabled = true;
  $('btnPair').textContent = 'Menyambungkan…';
  idleStatus();

  const done = await handshake();
  $('btnPair').disabled = false;
  $('btnPair').textContent = 'Sambungkan';

  if (done.ok) {
    notice('Tersambung ke ' + (parsed.device || 'laptop') + '. Tahan tombol hijau untuk bicara.', 'good');
    micAskOnce();
    loadApps(true);
    startPingLoop();
    if (offlineQueue.length) queueFlush();
    if (done.state && done.state.stt === false) {
      notice('Laptop bilang suara belum aktif. Tahan tetap bisa dicoba, atau pakai kolom ketik.', 'info');
    }
    setTimeout(closeSheet, 700);
  } else {
    $('sheet').hidden = false;
    $('backdrop').hidden = false;
    if (done.why === 'auth') {
      const e = $('pairErr');
      e.textContent = 'Alamatnya nyambung, tapi tokenya ditolak laptop. Salin ulang kode pairing dari Paanz.';
      e.hidden = false;
    } else {
      notice('Kode tersimpan, tapi laptop belum menjawab. Pastikan Paanz terbuka di laptop.', 'bad', true);
    }
  }
}

async function doFind() {
  const device = $('deviceInput').value.trim() || (conn && conn.device) || '';
  const err = $('pairErr');
  if (!device) {
    err.textContent = 'Isi dulu kode perangkatnya (sama seperti yang di akhir kode pairing).';
    err.hidden = false;
    return;
  }
  if (!conn || !conn.token) {
    err.textContent = 'Sekali saja: tempel kode pairing di atas. Setelah itu tinggal tekan "Cari laptop".';
    err.hidden = false;
    return;
  }
  err.hidden = true;
  const btn = $('btnFind');
  btn.disabled = true;
  btn.textContent = 'Mencari…';

  try {
    const data = await hubGet(device);
    if (!data || !data.url) {
      notice('Laptop belum terdaftar dengan kode itu. Buka Paanz di laptop, lalu coba lagi.', 'bad', true);
    } else {
      saveConn({ ...conn, url: String(data.url).replace(/\/+$/, ''), device });
      store.set(K.conn, conn);
      const done = await handshake();
      if (done.ok) {
        notice('Ketemu: ' + conn.url + '. Langsung bisa dipakai.', 'good');
        micAskOnce();
        loadApps(true);
        startPingLoop();
        if (offlineQueue.length) queueFlush();
        setTimeout(closeSheet, 700);
      } else if (done.why === 'auth') {
        const e = $('pairErr');
        e.textContent = 'Alamatnya ketemu, tapi tokenya ditolak laptop. Tempel ulang kode pairing sekali saja.';
        e.hidden = false;
      } else {
        notice('Alamat ' + device + ' terakhir sudah tidak menjawab. Mungkin laptopnya mati.', 'bad', true);
      }
    }
  } catch (_) {
    notice('Gagal menghubungi pusat alamat. Coba lagi sebentar.', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cari laptop';
  }
}

function forget() {
  store.del(K.conn);
  store.del(K.apps);
  conn = null;
  apps = [];
  laptopState = null;
  lastGoodAt = 0;
  idleStatus();
  renderConnInfo();
  notice('Laptop dilupakan dari HP ini.', 'info');
}

/* ---------- suara & ketik: pasang event ---------- */

function wireVoiceButton() {
  const b = $('voiceBtn');

  const down = (e) => {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    micProbe();
    if (b.setPointerCapture && e.pointerId != null) { try { b.setPointerCapture(e.pointerId); } catch (_) {} }
    startVoice();
  };
  const up = () => {
    if (!voice.active) return;
    if (voice.sr) { stopVoice(); return; }
    if (!voice.mr) { voice.wantStop = true; return; }   // rekaman belum siap
    stopVoice();
  };

  b.addEventListener('pointerdown', down);
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('lostpointercapture', up);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  b.addEventListener('dragstart', (e) => e.preventDefault());
}


/* Slider kecerahan & volume lewat jalur khusus /api/level, bukan lewat perintah teks. Hanya satu
   permintaan boleh terbang: nilai-nilai yang muncul selama jari masih bergeser diringkas jadi yang
   terbaru, jadi laptop tidak pernah tertinggal dari tangan. Angka pada kartu selalu hasil baca ulang
   laptop, bukan harapan HP. */
const brightCtl = { rng: 'brightRange', val: 'brightVal', key: 'bright', name: 'kecerahan', min: 1, real: -1, pend: -1, busy: false, drag: false };
const volCtl = { rng: 'volRange', val: 'volVal', key: 'vol', name: 'volume', min: 0, real: -1, pend: -1, busy: false, drag: false };

function paintSlider(c, v) {
  const rng = $(c.rng);
  if (!rng) return;
  if (v >= c.min && v <= 100) {
    rng.value = String(v);
    $(c.val).textContent = v + '%';
  } else {
    $(c.val).textContent = '—';
  }
}

/* force = balasan dari perintah teks/suara: jarum ikut kenyataan walau jari masih menempel. */
function syncSlider(c, level, force) {
  const v = Math.round(Number(level));
  if (!(v >= c.min && v <= 100)) {
    if (!c.drag && !c.busy && c.pend < 0) { c.real = -1; paintSlider(c, -1); }
    return;
  }
  c.real = v;
  if (c.pend >= 0 || c.busy) return;
  if (c.drag && !force) return;
  paintSlider(c, v);
}

const syncBright = (level, force) => syncSlider(brightCtl, level, force);
const syncVol = (level, force) => syncSlider(volCtl, level, force);

function pushLevel(c, v) {
  if (c.pend === v) return;
  if (c.pend < 0 && !c.busy && c.real === v) return;   // sudah persis begitu, jangan kirim angin-anginan
  c.pend = v;
  pumpLevel(c);
}

function pumpLevel(c) {
  if (c.busy || !(c.pend >= 0)) return;
  const v = c.pend;
  c.pend = -1;
  c.busy = true;
  laptop('/api/level?k=' + c.key + '&v=' + v, { timeout: 2600, retry: 0 })
    .then(({ data }) => {
      const got = Math.round(Number(data && data.level));
      if (got >= c.min && got <= 100) c.real = got;
      /* Kalau sudah tidak ada nilai lain di antrean, jarum menempel ke angka laptop. Kalau ada,
         biarkan jari yang memimpin sampai permintaan terakhir menjawab. */
      if (c.pend < 0) paintSlider(c, c.real);
    })
    .catch(() => {
      notice('Laptop tidak merespons ' + c.name + '. Slider kembali ke angka terakhir yang benar.', 'bad');
      paintSlider(c, c.real);
    })
    .finally(() => {
      c.busy = false;
      pumpLevel(c);
    });
}

function wireSlider(c) {
  const rng = $(c.rng);
  if (!rng) return;
  rng.addEventListener('pointerdown', () => { c.drag = true; });
  const lift = () => {
    c.drag = false;
    const v = Number(rng.value);
    if (v >= c.min && v <= 100) pushLevel(c, v);
  };
  rng.addEventListener('pointerup', lift);
  rng.addEventListener('pointercancel', () => { c.drag = false; });
  rng.addEventListener('lostpointercapture', lift);
  rng.addEventListener('input', () => {
    const v = Number(rng.value);
    $(c.val).textContent = v + '%';
    pushLevel(c, v);
  });
  rng.addEventListener('change', () => {
    if (c.drag) return;
    pushLevel(c, Number(rng.value));
  });
  rng.addEventListener('keydown', () => { c.drag = false; });
}

function wirePad() {
  wireSlider(brightCtl);
  wireSlider(volCtl);
  wireWake();

  const wake = $('btnWake');
  if (wake) wake.addEventListener('click', () => doWake());

  const sleep = $('btnSleep');
  if (sleep) sleep.addEventListener('click', () => doPower('sleep'));
  /* Tombolnya sudah berupa tindakan sadar, jadi tidak perlu konfirmasi kedua lewat cip di bawah
       kartu. Hitungan 15 detik + tombol "Batalkan hitungan" tetap ada sebagai rem. */
  const shut = $('btnShut');
  if (shut) shut.addEventListener('click', () => doPower('off'));
  const unlock = $('btnUnlock');
  if (unlock) unlock.addEventListener('click', () => doUnlock());
  const abort = $('btnAbort');
  if (abort) abort.addEventListener('click', () => { showAbort(false); run('batal'); });

  const qSend = $('qsend');
  if (qSend) qSend.addEventListener('click', () => { setStatus('checking', 'mengirim antrean…'); queueFlush(); });
  const qClear = $('qclear');
  if (qClear) qClear.addEventListener('click', queueClear);
}

function wireSheet() {
  $('btnSettings').addEventListener('click', openSheet);
  $('sheetClose').addEventListener('click', closeSheet);
  $('backdrop').addEventListener('click', closeSheet);
  $('btnPair').addEventListener('click', doPair);
  $('btnFind').addEventListener('click', doFind);
  $('btnRecheck').addEventListener('click', async () => {
    $('btnRecheck').disabled = true;
    $('btnRecheck').textContent = 'Mengecek…';
    const done = await handshake();
    await loadApps(true);
    renderConnInfo();
    $('btnRecheck').disabled = false;
    $('btnRecheck').textContent = 'Cek ulang';
    notice(done.ok ? 'Laptop menjawab, token diterima.' : (done.why === 'auth' ? 'Token ditolak laptop.' : 'Laptop masih belum menjawab.'), done.ok ? 'good' : 'bad');
  });
  $('passForm').addEventListener('submit', (e) => { e.preventDefault(); savePass(false); });
  $('btnPassDel').addEventListener('click', () => savePass(true));
  $('btnForget').addEventListener('click', () => { forget(); closeSheet(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('sheet').hidden) closeSheet();
  });
  $('pairInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doPair(); });
}

/* ---------- tab Remote / Tanya AI ---------- */

function setView(v, opts) {
  const o = opts || {};
  const view = v === 'ask' ? 'ask' : 'remote';
  document.body.dataset.view = view;
  const pairs = [['tabRemote', 'remote'], ['tabAsk', 'ask']];
  pairs.forEach(([id, mine]) => {
    const b = $(id);
    if (!b) return;
    const on = view === mine;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (o.keep !== true) store.set(K.view, view);
  if (o.focus && view === 'ask') {
    const box = $('chatInput');
    if (box) setTimeout(() => { try { box.focus({ preventScroll: true }); } catch (_) { box.focus(); } }, 140);
  }
}

function wireTabs() {
  const rem = $('tabRemote');
  const ask = $('tabAsk');
  if (rem) rem.addEventListener('click', () => setView('remote'));
  if (ask) ask.addEventListener('click', () => setView('ask', { focus: true }));
  setView(store.get(K.view, 'remote'), { keep: true });
}

/* ---------- obrolan AI ---------- */

function wireChat() {
  const box = $('chatInput');
  if (!box) return;
  const send = () => {
    const t = (box.value || '').trim();
    if (!t) { box.focus(); return; }
    ask(t);
  };
  $('btnChatSend').addEventListener('click', send);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  box.addEventListener('input', () => {
    box.style.height = 'auto';
    box.style.height = Math.min(box.scrollHeight, 110) + 'px';
  });
  const clear = $('btnClearChat');
  if (clear) clear.addEventListener('click', () => {
    chatLog = [];
    store.del(K.chat);
    renderChat();
  });
}

function wireTheme() {
  const saved = store.get(K.theme, 'dark');
  document.documentElement.dataset.theme = saved === 'light' ? 'light' : 'dark';
  $('btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    store.set(K.theme, next);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'light' ? '#f7f8fa' : '#101114');
  });
}

/* ---------- init ---------- */

/* ---------- penjaga versi ----------
   Perbaikan yang sudah naik ke server tidak ada gunanya kalau HP masih menjalankan berkas lama.
   Cap waktu app.js dibandingkan sekali saat buka dan setiap kali tab kembali ke depan; kalau
   bedakan, halaman memuat ulang sendiri. Saat layar live sedang jalan, HP hanya memberi tahu,
   supaya tidak ada sambungan yang diputus atas nama pembaruan. */

const BUILD_KEY = 'paanz.web.build.v1';
let buildAt = 0;

function checkBuild(force) {
  const now = Date.now();
  if (!force && now - buildAt < 60000) return;
  buildAt = now;
  fetch('app.js?cek=' + now, { method: 'HEAD', cache: 'no-store' })
    .then((r) => r.headers.get('etag') || r.headers.get('last-modified') || '')
    .then((tag) => {
      if (!tag) return;
      const seen = store.get(BUILD_KEY);
      if (!seen) { store.set(BUILD_KEY, tag); return; }
      if (seen === tag) return;
      store.set(BUILD_KEY, tag);
      if (live.want) notice('Versi Paanz baru sudah tersedia — tutup lalu buka lagi halamannya.', 'info', true);
      else location.reload();
    })
    .catch(() => { /* tidak ada jaringan: biarkan yang sedang jalan tetap dipakai */ });
}

function init() {
  checkBuild(true);
  wireTheme();
  wireTabs();
  wirePad();
  wireLive();
  wireMedia();
  wireSheet();
  wireChat();
  wireVoiceButton();
  renderQueue();
  renderChat();
  micProbe();

  $('btnCloseAll').addEventListener('click', () => run('tutup semua'));

  $('noticeX').addEventListener('click', () => { $('notice').hidden = true; });
  $('btnRun').addEventListener('click', () => run($('input').value));

  const input = $('input');
  input.addEventListener('input', () => { onType(); $('fieldHint').textContent = ''; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(input.value); }
  });
  input.addEventListener('focus', () => {
    // keyboard iOS tidak menutupi kolom ketik
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(() => input.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' }), 260);
  });

  idleStatus();

  /* Tautan pairing dari laptop (#pair=alamat|token|kode): sekali buka langsung tersambung. */
  const viaLink = readHashPair();
  if (viaLink && (!conn || conn.token !== viaLink.token || conn.url !== viaLink.url)) saveConn(viaLink);

  if (conn && conn.url) {
    /* Ping, state, dan daftar aplikasi jalan berbarengan supaya HP siap diperintah
       begitu halaman muncul — tidak ada giliran menunggu. */
    ping({ quiet: true });
    fetchState();
    loadApps(true);
    startPingLoop();
    if (offlineQueue.length) setTimeout(queueFlush, 900);
  } else {
    openSheet();
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      checkBuild();
      if (conn && conn.url && Date.now() - lastGoodAt > PING_EVERY) ping({ quiet: true });
    }
    if (document.hidden && voice.active) stopVoice();
  });

  window.addEventListener('pagehide', () => {
    /* Layar sengaja tidak dihentikan di sini: Chrome di HP mengirim pagehide hanya karena tab
       dipindah ke latar, lalu tab itu dihidupkan lagi — yang terlihat sebagai layar putus. */
    if (voice.active) {
      try { voice.mr && voice.mr.stop(); } catch (_) {}
      try { voice.sr && voice.sr.abort(); } catch (_) {}
      cleanupStream();
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
