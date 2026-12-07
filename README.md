# Paanz — kontrol laptop dari HP

Halaman web statis (vanilla HTML/CSS/JS, tanpa build step) untuk menyuruh laptop Paanz
menjalankan perintah dari HP: tahan tombol hijau untuk bicara, atau ketik.

## File

| file | isi |
| --- | --- |
| `index.html` | struktur halaman: kontrol + log + sheet koneksi |
| `styles.css` | token warna Paanz (diambil dari `QdouMini/renderer/style.css`), responsif 360→1440px |
| `app.js` | logika: suara (MediaRecorder), perintah, saran aplikasi, riwayat, status koneksi |
| `api/hub.js` | Vercel Serverless Function: penyimpan alamat tunnel laptop berdasarkan kode perangkat |
| `vercel.json` | `cleanUrls` + `Cache-Control: no-store` supaya perubahan langsung kelihatan |

## Deploy ke Vercel

1. Push folder ini ke repo GitHub, lalu **Import Project** di vercel.com.
   Vercel akan mendeteksi sebagai proyek tanpa framework (statis). Kalau ditanya, pilih **Other**.
2. Tambahkan Environment Variable:
   - `PAANZ_HUB_SECRET` — **wajib**. Secret yang juga dipakai laptop saat POST ke hub.
   - `BLOB_READ_WRITE_TOKEN` — **opsional**. Aktifkan Vercel Storage (Blob) dulu di dashboard.
     Tanpa token ini, hub menyimpan alamat di memori instance function (`x-hub-store: memory`):
     halaman tetap jalan, tapi alamat laptop bisa "hilang" saat function dingin, jadi user perlu
     tekan **Cari laptop** lagi. Untuk pemakaian harian, nyalakan Storage.
3. Deploy. Buka `https://<project>.vercel.app` dari HP.
4. Di halaman: **Pengaturan → tempel kode pairing → Sambungkan**.

Cek lokal (tanpa deploy):

```bash
node --check app.js && node --check api/hub.js   # atau: npm run check
npx --yes serve -l 5173 .                        # API hub tidak ikut jalan di sini
```

## Cara pakai

- **Tekan dan tahan** tombol hijau "TEKAN UNTUK BICARA", bicara, lepas.
- Hasil transkrip masuk ke kolom teks dan **bisa diedit dulu** — belum ada apa-apa yang jalan.
- Tekan **Jalankan** untuk menyuruh laptop. **Enter** di kolom teks = Jalankan, **Shift+Enter** = baris baru.
- **Tanya** = minta jawaban bebas Paanz (`/api/chat`), tidak menjalankan aksi apa pun.
- Kalau laptop balas "pilih dulu", muncul chip kandidat — tap satu untuk menjalankan.
- Chip "Sering dipakai" hanya mengirim teks biasa (mis. `buka YouTube`), jadi aksinya diatur laptop.
- Baris "Pernah dijalankan" bisa ditap untuk menjalankan ulang.
- Mikrofon ditolak browser? Tidak apa-apa: tinggal ketik, pesannya tenang.

## Yang harus disiapkan di sisi laptop

1. **CORS.** Halaman di-serve dari `*.vercel.app`, laptop jawab di `*.ngrok-free.dev`, jadi
   setiap respons laptop (termasuk `OPTIONS`) wajib mengirim:
   ```
   Access-Control-Allow-Origin: *
   Access-Control-Allow-Methods: GET, POST, OPTIONS
   Access-Control-Allow-Headers: content-type, x-paanz-token, ngrok-skip-browser-warning
   Access-Control-Max-Age: 86400
   ```
   Tanpa ini browser menolak semua request dan halaman cuma bisa bilang "laptop tidak terlihat".
2. **Header `ngrok-skip-browser-warning`.** Browser HP mengirim header ini (sudah dilakukan `app.js`)
   supaya ngrok free tidak menyisipkan halaman peringatan HTML. Jangan disaring di laptop.
3. **POST ke hub tiap ~25 detik:**
   ```
   POST https://<project>.vercel.app/api/hub
   content-type: application/json
   { "device": "PAANZ-UTAMA", "secret": "<PAANZ_HUB_SECRET>", "url": "https://abc.ngrok-free.dev" }
   ```
   Balasan: `200 {ok:true, store:"blob"|"memory"}`. `401` berarti secret salah, `400` berarti device/url tidak sah.
   `device` di-normalisasi ke huruf besar dan dibatasi `[A-Z0-9_.:/-]{1,64}`; `url` harus `http(s)`.
4. **Kode pairing** yang disalin user dari Paanz formatnya persis:
   `https://abc.ngrok-free.dev|<token>|PAANZ-UTAMA` (dipisah `|`, tanpa spasi).
5. **Batas waktu.** Web memakai timeout **8000 ms** dan mengulang 1 kali hanya untuk kegagalan
   jaringan/timeout (401 dan 4xx tidak diulang). Jadi `/api/cmd` dan `/api/stt` sebaiknya menjawab
   di bawah 8 detik; kalau model bisa lebih lambat, balas lebih awal dengan status, jangan diam.
6. **`/api/stt`** menerima `{audio, mime}` dengan `audio` = base64 *tanpa* prefiks `data:`.
   MIME dikirim apa adanya dari browser (`audio/webm;codecs=opus` di Chrome/Android,
   `audio/mp4` di Safari/iOS — keduanya harus bisa diterima laptop).
7. **Ukuran payload.** Rekaman 10 detik ≈ 30–60 kB, setelah base64 naik ~33%. Batas body function
   Vercel 4,5 MB, jadi aman, tapi ada baiknya laptop menolak audio > 60 detik.

## Kontrak yang dipakai web

| endpoint | dipakai untuk | catatan |
| --- | --- | --- |
| `GET /api/ping` | dot status + latency, tiap 15 detik | tanpa token |
| `GET /api/state` | cek token + tahu `stt`/jumlah aplikasi | dipanggil setelah ping, lalu tiap ~60 detik |
| `GET /api/apps` | saran live saat mengetik | disimpan di localStorage 6 jam |
| `POST /api/cmd` | jalankan perintah `{text}` / `{text,pick}` | `action:"ask"` → `matches` jadi chip |
| `POST /api/stt` | transkripsi suara `{audio,mime}` | bukan Web Speech API |
| `POST /api/chat` | tombol **Tanya** `{text}` | jawaban bebas |
| `GET /api/hub?device=` | tombol **Cari laptop** | same-origin, tidak perlu CORS |

## Catatan jujur

- Latency yang ditampilkan adalah bolak-balik HP → tunnel → laptop yang terukur di browser, bukan angka perkiraan.
- `x-hub-store: memory` (tanpa Storage) berarti alamat laptop bisa tertinggal sampai ~12 jam per instance,
  dan tiap instance punya memorinya sendiri.
- Token laptop disimpan di `localStorage` HP. Pakai di HP pribadi; kalau HP bersama, pakai **Lupakan laptop ini**.
- Tunnel ngrok free bisa berpindah alamat; **Cari laptop** mengurus itu tanpa perlu paste ulang kode.
