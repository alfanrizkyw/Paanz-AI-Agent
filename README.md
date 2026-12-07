# Paanz — kontrol laptop dari HP

Halaman web statis (vanilla HTML/CSS/JS, tanpa build step) untuk menyuruh laptop Paanz
menjalankan perintah dari HP: tahan tombol hijau untuk bicara, atau ketik.

## File

| file | isi |
| --- | --- |
| `index.html` | struktur halaman: kontrol + pad jendela + log + sheet koneksi |
| `styles.css` | token warna Paanz (diambil dari `QdouMini/renderer/style.css`), responsif 360→1440px |
| `app.js` | logika: suara (SpeechRecognition browser, cadangan rekaman → laptop), perintah, antrean offline, pad kontrol jendela, Wake-on-LAN, saran aplikasi, riwayat, status |
| `api/hub.js` | Vercel Serverless Function: alamat tunnel per perangkat, antrean perintah, pengirim paket Wake-on-LAN |
| `vercel.json` | `framework: null` + `outputDirectory: "."` (situs statis murni), `cleanUrls`, `Cache-Control: no-store`, fungsi `api/hub.js` |

## Deploy ke Vercel

Project `paanz-ai-agent` (scope `alfanrizky200807-8317s-projects`) sudah terhubung ke repo, jadi setiap push ke
`main` memicu deployment. `vercel.json` mengunci `framework: null`, `buildCommand`, dan `outputDirectory: "."`
supaya build tidak bergantung pada preset di dashboard (preset framework yang salah adalah penyebab umum
deployment gagal pada situs statis). Domain produksi dilihat di **Settings → Domains**.
Langkah yang masih manual (tidak bisa dikerjakan dari kode):

1. Environment Variable di **Settings → Environment Variables**:
   - `PAANZ_HUB_SECRET` — **wajib**. Secret yang juga dipakai laptop saat POST ke hub.
   - `BLOB_READ_WRITE_TOKEN` — **opsional**. Aktifkan Vercel Storage (Blob) dulu di dashboard.
     Tanpa token ini, hub menyimpan alamat di memori instance function (`x-hub-store: memory`):
     halaman tetap jalan, tapi alamat laptop bisa "hilang" saat function dingin, jadi user perlu
     tekan **Cari laptop** lagi. Untuk pemakaian harian, nyalakan Storage.
2. Salin nilai `PAANZ_HUB_SECRET` yang sama ke Paanz di laptop: **tab HP → secret hub → simpan**.
3. Buka situs dari HP: **Pengaturan → tempel kode pairing → Sambungkan**.

Cek lokal (tanpa deploy):

```bash
node --check app.js && node --check api/hub.js   # atau: npm run check
npx --yes serve -l 5173 .                        # API hub tidak ikut jalan di sini
```

## Cara pakai

- **Tekan dan tahan** tombol hijau "TEKAN UNTUK BICARA", bicara, lepas. Tidak ada kata buka.
- Browser mengenal suaranya sendiri (SpeechRecognition) → transkrip masuk ke kolom teks **dan langsung dijalankan**.
  Kalau kata yang terbaca salah, tinggal ketik ulang lalu tekan **Jalankan**.
- Browser tanpa SpeechRecognition (atau mikrofon ditolak untuk itu) → rekaman dikirim ke laptop untuk ditranskrip,
  lalu tetap dijalankan.
- Tekan **Jalankan** untuk menyuruh laptop. **Enter** di kolom teks = Jalankan, **Shift+Enter** = baris baru.
- **Tanya** = minta jawaban bebas Paanz (`/api/chat`), tidak menjalankan aksi apa pun.
- Kalau laptop balas "pilih dulu", muncul chip kandidat — tap satu untuk menjalankan.
- Chip "Sering dipakai" hanya mengirim teks biasa (mis. `buka YouTube`), jadi aksinya diatur laptop.
- Baris "Pernah dijalankan" bisa ditap untuk menjalankan ulang.
- Mikrofon ditolak browser? Tidak apa-apa: tinggal ketik, pesannya tenang.

## Saat laptop mati, tidur, atau shutdown

Yang tidak bisa dilangkahi: laptop yang mati tidak bisa menerima perintah apa pun. Jadi web pakai dua jalur:

1. **Antre.** Kalau `POST /api/cmd` gagal karena jaringan/timeout, perintah masuk antrean —
   di `localStorage` HP **dan** di server (`POST /api/hub {action:"queue",device,token,text}`,
   tahan 24 jam, maksimal 40 per perangkat). Begitu laptop hidup dan Paanz terbuka, jembatan laptop
   mengambil sendiri (`{action:"take"}`) lalu menjalankan, walau tab HP sudah ditutup.
   Kalau item belum sampai ke server (mis. HP offline), HP yang mengirimnya begitu laptop terdeteksi hidup.
2. **Bangunkan.** Tombol **Bangunkan laptop** memanggil `POST /api/hub {action:"wake",device,token}`;
   function Vercel mengirim *magic packet* UDP ke MAC yang dilaporkan laptop (`macs` saat register),
   ke IP publik peminta, alamat broadcast LAN, dan IP LAN-nya.

Syarat supaya wake benar-benar bekerja:

- **Di laptop:** Wake-on-LAN aktif di driver jaringan (Power Management → "Allow this device to
  wake the computer") dan biasanya juga di BIOS. Sleep/hibernate lebih mudah dibangunkan daripada shutdown penuh.
- **Di router:** UDP port 9 (atau port yang dipilih) diteruskan ke IP LAN laptop, atau pakai fitur
  "Directed Broadcast". Tanpa ini paket dari internet berhenti di router — dari HP yang satu Wi-Fi tetap bisa.
- Laptop harus pernah online lewat hub supaya MAC + IP LAN-nya tersimpan; kalau belum, hub membalas
  `mac_belum_diketahui` (paket siaran tetap dikirim, cuma peluangnya kecil).
- Bangun dari **shutdown penuh** lewat internet hanya berhasil kalau IP publik rumah benar-benar publik
  (bukan CGNAT) **dan** router meneruskan UDP 9 ke laptop. Kalau ragu, pakai **sleep** — itu yang paling
  reliably bangun, dan situs ini tetap menyimpan perintah di antrean sampai laptop hidup sendiri.

`token` di aksi queue/take/wake adalah token pairing yang sama yang sudah dipakai HP. Hub menyimpan
`sha256(token)` (bukan token aslinya) dan hanya menuliskannya lewat register yang lolos `PAANZ_HUB_SECRET`.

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
   {
     "device": "PAANZ-UTAMA",
     "secret": "<PAANZ_HUB_SECRET>",
     "url": "https://abc.ngrok-free.dev",
     "token": "<token pairing yang sama>",
     "macs": [{ "ip": "192.168.1.8", "mac": "f4:7b:09:aa:bb:cc" }]
   }
   ```
   Balasan: `200 {ok:true, macs:1, store:"blob"|"memory"}`. `401` berarti secret salah, `400` berarti device/url tidak sah.
   `device` di-normalisasi ke huruf besar dan dibatasi `[A-Z0-9_.:/-]{1,64}`; `url` harus `http(s)`.
   `macs` hanya menerima MAC format `xx:xx:xx:xx:xx:xx` + IPv4, `token` hanya disimpan sebagai SHA-256.
   Jembatan laptop juga ikut mengambil antrean (`{action:"take"}`) pada tick yang sama.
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
| `GET /api/state` | cek token + tahu `stt`/`ai`/jumlah aplikasi/`macs` | dipanggil setelah ping, lalu tiap ~60 detik |
| `GET /api/apps` | saran live saat mengetik | disimpan di localStorage 6 jam |
| `POST /api/cmd` | jalankan perintah `{text}` / `{text,pick}` / `{text,confirmed:true}` | `action:"ask"` → `matches` jadi chip; `confirm` → tombol "Ya, jalankan" |
| `POST /api/stt` | cadangan: transkripsi rekaman `{audio,mime}` | dilewati kalau browser punya SpeechRecognition |
| `POST /api/chat` | tombol **Tanya** `{text}` | jawaban bebas; balas "AI mati" kalau `agentAi` off |
| `GET /api/hub?device=` | tombol **Cari laptop** | same-origin, tidak perlu CORS |
| `POST /api/hub` | `queue` / `peek` / `take` / `wake` | butuh `device` + `token` pairing |

Perintah yang bekerja ke jendela aktif (semuanya dieksekusi lokal di laptop, tanpa AI):
`ketik …`, `tekan enter|tab|esc|ctrl+t|…`, `klik [kanan] [x y] [2x]`, `scroll atas|bawah N`,
`volume naik|turun N`, `kecerahan 40|naik|turun|maksimal|minimal`, `pindah ke X`, `perkecil`, `besarkan`,
`tutup tab`, `tutup jendela ini`, `tutup X`, `apa yang terbuka`, `tutup semua` (konfirmasi dulu).
Kecerahan memakai WMI panel internal laptop (`root/Wmi`, tanpa izin admin); nilai sekarang dibaca
laptop lalu dikirim ke HP lewat `/api/state` supaya slider tidak menipu.

## Catatan jujur

- Latency yang ditampilkan adalah bolak-balik HP → tunnel → laptop yang terukur di browser, bukan angka perkiraan.
- `x-hub-store: memory` (tanpa Storage) berarti alamat laptop bisa tertinggal sampai ~12 jam per instance,
  dan tiap instance punya memorinya sendiri.
- Token laptop disimpan di `localStorage` HP. Pakai di HP pribadi; kalau HP bersama, pakai **Lupakan laptop ini**.
- Tunnel ngrok free bisa berpindah alamat; **Cari laptop** mengurus itu tanpa perlu paste ulang kode.
