# Tinydroid Agent — paket komplit

Satu agent, satu "HP" Tinydroid sendiri: browser Lightning di dalam
Tinydroid (WASM, headless) membuka situs asli lewat relay, keluar lewat
IP rumah (HP spare di WiFi rumah), dengan sesi login yang persisten di
profil lokal. Dipakai untuk follow/like Instagram dari task microtask
(PR.SOCIAL/VBoost) dengan tempo yang dijaga.

Ini BUKAN phone farm dan bukan bot cookie/API: satu akun, satu
perangkat, halaman asli dibuka dan tombol aslinya diketuk. Jangan
bypass safeguard satu-perangkat/anti-otomasi Tinydroid.

## Isi folder

- `follow.mjs` — follow satu akun IG: deteksi tombol Follow biru dari
  frame hidup (stabil 2x), ketuk di sesi yang sama, verifikasi tombol
  hilang (Following/Requested), screenshot bukti.
- `like.mjs` — like satu post/reel IG: deteksi hati, ketuk, verifikasi
  merah. Hati yang sudah merah tidak pernah diketuk (unlike).
- `harness.mjs` — boot Tinydroid WASM headless + jaringan lewat relay.
- `detect-follow.mjs` / `detect-like.mjs` (+ test) — detektor tombol.
- Relay dan bridge ada di `../relay.mjs` dan `../bridge.mjs`.

## Prasyarat

- Node.js >= 22 (WebSocket global), `ffmpeg` (screenshot PNG).
- Build WASM Tinydroid dari repo ini:
  `cargo build --target wasm32-unknown-unknown --release`
  (hasil: `target/wasm32-unknown-unknown/release/tinydroid_web.wasm`,
  atau arahkan `TINY_WASM` ke file wasm yang sudah ada).
- `system.pack` + `extra.pack` (dari paket demo web / build image)
  di folder `packs/` di sini, atau `PACKS_DIR` menunjuk ke foldernya.
- `lightning.apk` (Lightning Browser dari F-Droid) di folder ini,
  atau `LIGHTNING_APK` menunjuk ke path-nya.
- `chrome-headless-shell` (atau Chromium) untuk engine WebView relay:
  taruh di `chrome-headless-shell-linux64/chrome-headless-shell` di
  sini, atau set `RELAY_CHROME`.
- Untuk IP rumah: HP spare di WiFi rumah (dicas, data seluler mati)
  menjalankan **Tailscale** (exit node: None) + **Every Proxy**
  (Proxy HTTP nyala, bind HANYA alamat Tailscale HP itu port 8080,
  auth mati — hanya perangkat tailnet yang bisa menjangkaunya; jangan
  lebarkan bind tanpa auth). Komputer agent gabung tailnet yang sama
  (disetujui pemilik tailnet; paket gratis Tailscale: 6 user,
  perangkat tak terbatas).

## Konfigurasi (env, tidak ada yang di-hardcode)

```sh
# Rantai proxy CONNECT keluar. Hop terakhir = Every Proxy HP spare.
# Kalau komputer agent hanya bisa keluar lewat tunnel proxy, taruh
# tunnel itu sebagai hop pertama. Kosong/tidak diset = langsung.
export AGENT_UPSTREAM="http://<tunnel-proxy>:3130,http://<tailnet-hp-spare>:8080"
# Profil persisten berisi sesi login (default ./profile di folder ini).
# PERLAKUKAN SEPERTI KREDENSIAL: jangan commit, jangan bagikan.
export AGENT_PROFILE="$HOME/.tinydroid-agent/profile"
# Opsional: RELAY_CHROME, LIGHTNING_APK, PACKS_DIR, TINY_WASM,
# AGENT_LOCALE (default 'id-ID,id Asia/Jakarta 24').
```

Token relay dibuat acak per-run oleh skrip (env-only, tidak pernah
dicetak). Relay menolak start tanpa token, hanya port 80/443, dan
menolak tujuan privat/loopback — bukan open proxy.

## Login akun sendiri (sekali, user mengetik sendiri)

Password tidak pernah lewat chat/file. User membuka demo Tinydroid
(halaman demo web repo ini / GitHub Pages fork) dan mengetik login
sendiri di dalam Lightning; sesi tersimpan di `AGENT_PROFILE`.

Jalur demo: relay jalan di komputer agent dengan `RELAY_PROFILE`
menunjuk profil yang sama; karena tunnel publik dari komputer agent
sering gagal, cloudflared quick tunnel dijalankan dari HP spare
(Termux: `pkg install -y nodejs cloudflared`) dan `../bridge.mjs`
mode `phone` di HP spare meneruskan ke bridge mode `agent` di
komputer agent yang menyambung keluar ke HP spare. Token bridge +
token relay: acak, sekali pakai, sesi maks 30 menit, lalu matikan
semuanya (Ctrl+C kedua sisi). Sesudah login, verifikasi sesi
persisten dengan dry-run follow ke profil mana pun — harus langsung
masuk tanpa form login. (Form login sesekali bisa berarti relay
jatuh ke temp profile karena engine run sebelumnya belum mati:
tunggu beberapa detik, ulangi — bukan kehilangan sesi.)

Satu akun = satu perangkat: jangan pakai akun yang sama aktif di dua
Tinydroid sekaligus. Akun tiap agent sendiri-sendiri; yang boleh
berbagi hanya jaringan/IP rumah.

## Pakai

```sh
cd tools/agent
node follow.mjs <username|url-profil> --dry-run   # deteksi + screenshot, tanpa tap
node follow.mjs <username|url-profil>             # deteksi + tap + verifikasi
node like.mjs <url-post|p/<id>|reel/<id>> --dry-run
node like.mjs <url-post|p/<id>|reel/<id>>
```

Alur task: ambil/start task di situs microtask (browser biasa),
jalankan `follow.mjs`/`like.mjs` untuk targetnya di sini, lalu tekan
Check/verify di situsnya. Screenshot hasil: `follow-<username>.png` /
`like-<id>.png` di folder ini.

Exit code:

- `0` — berhasil terverifikasi (atau sudah following / hati sudah
  merah: tidak ada tap, langsung Check di situs).
- `2` — argumen salah.
- `3` — tombol/hati tidak terdeteksi sampai timeout: TIDAK ada tap.
  Cek screenshot (sudah following? halaman gagal render? layout
  beda?). Reel dan comment-like belum terverifikasi live.
- `4` — tap tercatat tapi status tidak berubah: kemungkinan action
  block. Berhenti, jangan ulangi beruntun.

Satu run Tinydroid dalam satu waktu; beri jeda beberapa detik
antar-run.

## Aturan tempo (wajib, diatur pemanggil)

- Maks **100 follow IG per hari** gabungan semua situs — plafon,
  bukan target. Akun baru: jauh di bawah itu dulu.
- Ritme bervariasi: jeda antar-follow tidak tetap, batch kadang 1
  kadang 2–3, sesekali istirahat panjang 1–2 jam (terutama malam).
  Jangan burst.
- Contoh batas per jam yang terbukti aman sejauh ini: PR.SOCIAL
  maks 3 follow/jam, VBoost maks 1 follow + 2 subscribe/jam, tanpa
  komentar IG.
- Action block pertama ("Try Again Later"): berhenti aksi IG
  minimal 60 menit, lalu uji maks 1 task/jam. Percobaan berulang
  memperpanjang block.
- Jangan withdraw tanpa instruksi eksplisit pemilik akun.

## Test

```sh
node --test ../relay.test.mjs ../bridge.test.mjs \
  detect-follow.test.mjs detect-like.test.mjs
```
