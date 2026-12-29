---
name: tinydroid_agent
description: Follow/like Instagram lewat Tinydroid (satu agent, satu "HP" sendiri) yang keluar lewat IP rumah untuk task microtask PR.SOCIAL/VBoost — setup dari fork madurasaaaa1908-sudo/tinydroid branch wasm-net-relay, login akun sendiri via bridge Termux, perintah follow/like + dry-run + exit code, aturan tempo maks 100 follow/hari, troubleshooting, dan batas keamanan. Pakai saat user minta agent mengerjakan task follow/like IG di Tinydroid atau memasang paket Tinydroid agent dari nol.
---

# Tinydroid Agent — follow/like IG lewat IP rumah

Satu agent, satu "HP" Tinydroid sendiri: Lightning Browser di dalam
Tinydroid (WASM, headless) membuka halaman Instagram asli lewat relay,
keluar internet lewat IP rumah (HP spare di WiFi rumah), sesi login
persisten di profil lokal agent. Tombol aslinya yang diketuk — ini
bukan phone farm dan bukan bot cookie/API. Satu akun, satu perangkat.

Detail teknis lengkap ada di `README.md` di folder yang sama
(`tools/agent/`). Skill ini ringkasan operasionalnya: baca README
sebelum setup pertama, lalu ikuti urutan di bawah.

## Kapan skill ini dipakai

- Task microtask (PR.SOCIAL/VBoost) follow atau like Instagram untuk
  akun IG milik agent sendiri, dikerjakan di Tinydroid supaya situs
  melihat IP rumah, bukan IP datacenter.
- Memasang paket Tinydroid agent dari nol di komputer agent baru.
- BUKAN untuk: akun orang lain, banyak akun sekaligus, komentar IG,
  DM, story/reel post, atau aksi di luar follow/like post. Reel dan
  comment-like belum terverifikasi live (detektor akan exit 3 tanpa
  tap — itu aman, laporkan saja).

## Prasyarat setup (sekali)

1. Clone fork, checkout branch-nya:
   `git clone https://github.com/madurasaaaa1908-sudo/tinydroid && cd tinydroid && git checkout wasm-net-relay`
2. Node.js >= 22, `ffmpeg` (screenshot PNG).
3. Build WASM: `cargo build --target wasm32-unknown-unknown --release`
   (atau arahkan `TINY_WASM` ke wasm yang sudah ada).
4. Di `tools/agent/`: `packs/system.pack` + `packs/extra.pack`
   (atau `PACKS_DIR`), `lightning.apk` dari F-Droid (atau
   `LIGHTNING_APK`), `chrome-headless-shell-linux64/chrome-headless-shell`
   (atau `RELAY_CHROME`).
5. IP rumah: gabung tailnet pemilik (pemilik menyetujui perangkatmu;
   paket gratis Tailscale 6 user, perangkat tak terbatas). HP spare
   di WiFi rumah, dicas, data seluler mati, menjalankan Tailscale
   (exit node: None) + Every Proxy (Proxy HTTP nyala, bind HANYA
   alamat Tailscale HP itu port 8080, auth mati — hanya perangkat
   tailnet yang bisa menjangkaunya; jangan lebarkan bind tanpa auth).
6. Konfigurasi lewat env, tidak ada yang di-hardcode:

```sh
# Rantai proxy CONNECT keluar; hop terakhir = Every Proxy HP spare.
# Kalau komputermu hanya bisa keluar lewat tunnel proxy, taruh
# tunnel itu sebagai hop pertama.
export AGENT_UPSTREAM="http://<tunnel-proxy>:3130,http://<tailnet-hp-spare>:8080"
# Profil persisten berisi sesi login. PERLAKUKAN SEPERTI KREDENSIAL:
# jangan commit, jangan bagikan, jangan hapus tanpa izin user.
export AGENT_PROFILE="$HOME/.tinydroid-agent/profile"
# Opsional: RELAY_CHROME, LIGHTNING_APK, PACKS_DIR, TINY_WASM, AGENT_LOCALE
```

Token relay dibuat acak per-run oleh skrip (env-only, tidak pernah
dicetak). Jalankan test sebelum pakai pertama kali:
`node --test ../relay.test.mjs ../bridge.test.mjs detect-follow.test.mjs detect-like.test.mjs`

## Login IG akun sendiri (sekali, user mengetik sendiri)

Password dan kode verifikasi tidak pernah lewat chat atau file.
Jangan minta user mengirimkannya, jangan mengetiknya untuk user.

1. Relay jalan di komputer agent dengan `RELAY_PROFILE` menunjuk
   `AGENT_PROFILE` yang sama, token relay acak sekali pakai.
2. Tunnel publik dari komputer agent sering gagal, jadi jalurnya
   lewat HP spare: Termux di HP spare (`pkg install -y nodejs cloudflared`)
   menjalankan `../bridge.mjs` mode `phone` + cloudflared quick tunnel;
   bridge mode `agent` di komputer agent menyambung keluar ke HP spare.
   Token bridge juga acak, sekali pakai.
3. User membuka link demo Tinydroid dan mengetik login akun IG-nya
   sendiri di dalam Lightning, termasuk kode verifikasi email kalau
   diminta. Demo di HP memang terasa lag (jalurnya panjang) — itu
   normal, demo hanya untuk login sesekali.
4. Sesi login maks 30 menit. Begitu user bilang sudah login, matikan
   semuanya (Ctrl+C tunnel, bridge, dan relay) dan buang tokennya.
5. Verifikasi: `node follow.mjs <profil-apa-saja> --dry-run` harus
   langsung masuk terautentikasi tanpa form login, dan IP keluar
   harus IP rumah. Sesi tersimpan di profil; password tidak disimpan.

Satu akun = satu perangkat: jangan pakai akun yang sama aktif di dua
Tinydroid sekaligus. Tiap agent akunnya sendiri-sendiri; yang boleh
berbagi hanya jaringan/IP rumah.

## Mengerjakan task

Alurnya selalu: ambil/start task di situs microtask (browser biasa
agent) → catat username/URL target persis → jalankan skrip di sini →
balik ke situs, tekan Check/verify → catat hasil + jamnya.

```sh
cd tools/agent
node follow.mjs <username|url-profil> --dry-run   # deteksi + screenshot, TANPA tap
node follow.mjs <username|url-profil>             # deteksi stabil 2x + tap + verifikasi
node like.mjs <url-post|p/<id>|reel/<id>> --dry-run
node like.mjs <url-post|p/<id>|reel/<id>>
```

- Selalu `--dry-run` dulu untuk target/profil jenis baru, dan baca
  screenshot-nya (`follow-dryrun.png` / `like-dryrun.png`) sebelum
  run nyata pertama.
- Screenshot hasil run nyata: `follow-<username>.png` / `like-<id>.png`.
  Baca kembali screenshot itu untuk verifikasi visual (tombol
  Following/Requested, atau hati merah) sebelum menekan Check.
- Hati yang sudah merah tidak pernah diketuk (tap lagi = unlike);
  profil yang sudah Following tidak akan di-tap.
- Satu run Tinydroid dalam satu waktu; beri jeda beberapa detik
  antar-run.

Exit code:

- `0` — berhasil terverifikasi (atau sudah following / hati sudah
  merah: tidak ada tap, langsung Check di situs).
- `2` — argumen salah; perbaiki perintahnya.
- `3` — tombol/hati tidak terdeteksi sampai timeout: TIDAK ada tap.
  Cek screenshot (sudah following? halaman gagal render? layout
  beda? form login?). Jangan menebak koordinat dan mengetuk manual.
- `4` — tap tercatat tapi status tidak berubah: kemungkinan action
  block. Berhenti aksi IG, jangan ulangi beruntun (lihat aturan tempo).

## Aturan tempo (wajib; skrip tidak mengaturnya, pemanggil yang mengatur)

- Maks **100 follow IG per hari** gabungan semua situs — plafon,
  bukan target. Akun baru: jauh di bawah itu dulu.
- Ritme bervariasi: jeda antar-follow tidak tetap (kadang 15–20
  menit, kadang 40+ menit), batch kadang 1 kadang 2–3, sesekali
  istirahat panjang 1–2 jam terutama malam. Jangan burst, jangan
  metronom tetap.
- Contoh batas per jam yang terbukti aman sejauh ini: PR.SOCIAL maks
  3 follow/jam, VBoost maks 1 follow + 2 subscribe/jam, tanpa
  komentar IG. Hitung follow ke kuota begitu tap terjadi, walau
  verifikasi sesudahnya gagal.
- Action block pertama ("Try Again Later"): berhenti aksi IG minimal
  60 menit, lalu uji maks 1 task/jam. Percobaan berulang memperpanjang
  block. Checkpoint/restriction: berhenti, jangan bikin akun
  pengganti, laporkan ke user; appeal + tautkan ulang akun yang sama
  hanya lewat jalur resmi situs.
- **Jangan fallback diam-diam ke IP datacenter.** Kalau Tinydroid
  gagal (proxy mati, sesi hilang, detektor gagal berulang), batalkan
  task-nya dengan bersih dan laporkan ke user — follow dari IP
  datacenter justru yang mau dihindari setup ini. Fallback hanya
  kalau user secara eksplisit mengizinkannya untuk situasi itu.
- Jangan withdraw penghasilan microtask tanpa instruksi eksplisit user.

## Troubleshooting

- **Form login muncul padahal kemarin sudah login** → hampir selalu
  *profile busy*: engine Chrome run sebelumnya belum mati, relay jatuh
  ke temp profile. Itu BUKAN kehilangan sesi. Tunggu beberapa detik,
  ulangi sekali. Jangan hapus profil, jangan langsung minta login ulang.
- **Halaman kosong / `upstream refused`** → Every Proxy di HP spare
  berhenti menjawab. Minta user men-toggle switch Proxy HTTP di Every
  Proxy (mati-nyalakan), cek HP spare masih di WiFi rumah, dicas,
  Tailscale VPN nyala, exit node None, mode pesawat/data seluler
  sesuai setup. Toggle switch adalah perbaikan pertama.
- **Relay/agent putus setelah restart runtime** → bridge di HP spare
  bisa memegang agent basi; restart bridge HP, agent menyambung ulang.
  Relay yang mati di tengah sesi login: restart dengan token sesi yang
  sama, user reload demo.
- **Tailscale mengganggu** (koneksi keluar agent ikut berubah, DNS
  aneh) → ingat klien Tailscale agent hanya untuk menjangkau HP spare;
  jangan set exit node ke HP spare, jangan rutekan trafik umum lewat
  tailnet. Upstream relay yang mengarahkan trafik Tinydroid, bukan
  routing sistem.
- **Form login persisten / checkpoint / "verify it's you"** → STOP.
  Jangan ketik password, jangan reset password, jangan terima kode
  dari chat. Laporkan ke user dan minta sesi login user-typed baru
  lewat bridge Termux seperti di atas.
- **Detektor gagal (exit 3 berulang)** → baca screenshot: bio sangat
  panjang, layout beda, halaman belum render penuh, atau memang sudah
  Following. Coba dry-run sekali lagi setelah jeda; kalau tetap gagal,
  laporkan dengan screenshot-nya, jangan tap buta.
- **Demo lag banget di HP user** → normal (HP → tunnel → HP spare →
  tailnet → render di komputer agent → balik). Di komputer agent
  sendiri loading halaman hitungan detik; yang makan waktu boot
  Tinydroid-nya.

## Batas keamanan

- Relay token env-only dan fail-closed: relay menolak start tanpa
  token, bind localhost, hanya port 80/443, menolak tujuan
  privat/loopback. Jangan buka relay/proxy ke publik, jangan jadikan
  open proxy, token demo selalu sekali pakai dan sesi maks 30 menit.
- Profil persisten berisi cookie sesi = kredensial. Jangan commit,
  jangan kirim ke siapa pun, jangan pakai profil agent lain.
- Jangan bypass safeguard satu-perangkat/anti-otomasi Tinydroid,
  jangan spoofing Play Integrity, jangan phone farm, jangan jual/
  bagi akses proxy, jangan rotasi IP untuk menghindari ban.
- Jangan bot cookie/private-API: halaman asli dibuka, tombol asli
  diketuk, tempo manusiawi. Cookie sesi tidak pernah diekstrak atau
  dipindahkan antar-browser/perangkat.
- HP spare adalah titik beban bersama semua agent yang ikut IP rumah:
  jaga ringan (nonaktifkan appstore bawaan yang auto-install, matikan
  update otomatis, layar mati, tetap dicas, Termux hanya untuk sesi
  login). Makin banyak agent aktif barengan, makin berat buat HP itu.
