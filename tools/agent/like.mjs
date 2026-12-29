#!/usr/bin/env node
// Like-flow untuk task PR.SOCIAL/VBoost lewat Tinydroid lokal (Lightning + relay).
//
// Pakai:
//   node like.mjs <url-post|p/<id>|reel/<id>> --dry-run  # deteksi hati, screenshot, TIDAK mengetuk
//   node like.mjs <url-post|p/<id>|reel/<id>>            # deteksi + ketuk hati + verifikasi merah
//
// Satu sesi/boot, meniru follow.mjs: harness mendeteksi hati di action bar
// (detect-like.mjs; scroll wheel kalau action bar di bawah lipatan), wajib
// stabil 2x, lalu mengetuknya di sesi yang sama. Hati yang SUDAH merah
// tidak pernah di-tap (tap lagi = unlike) — keluar sebagai ALREADY.
// Sesudah tap, hati harus merah; kalau masih outline, exit 4 (kemungkinan
// action block). Tidak terdeteksi sampai timeout: exit 3, tidak ada tap.
//
// Konfigurasi lewat env (lihat README.md di folder ini):
//   AGENT_UPSTREAM  rantai proxy CONNECT keluar, mis.
//                   "http://tunnel:3130,http://<tailnet-hp-spare>:8080"
//                   (kosong = koneksi langsung dari komputer ini)
//   AGENT_PROFILE   folder profil persisten (default ./profile di sini;
//                   berisi sesi login — jangan pernah commit/bagikan)
//   RELAY_CHROME    path chrome-headless-shell/chromium untuk WebView
//   LIGHTNING_APK   path lightning.apk (default ./lightning.apk)
//   PACKS_DIR       folder system.pack/extra.pack (diteruskan ke harness)
//   TINY_WASM       path tinydroid_web.wasm (diteruskan ke harness)
// Relay dijalankan sendiri dengan token acak env-only. Beri jeda beberapa
// detik antar-run: engine Chrome run sebelumnya yang belum mati membuat
// relay jatuh ke temp profile (form login — bukan kehilangan sesi, tunggu
// lalu ulangi sekali). Pacing diatur pemanggil, bukan skrip ini.
//
// Keterbatasan: detektor terverifikasi untuk halaman post p/... (action
// bar putih). Reel (rel ikon kanan di atas video) dan comment-like belum
// terverifikasi live; kalau tidak terdeteksi, exit 3 tanpa tap.
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLike } from './detect-like.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..'); // root repo fork
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const target = args.find(a => !a.startsWith('--'));
if (!target) { console.error('pakai: node like.mjs <url-post|p/<id>|reel/<id>> [--dry-run]'); process.exit(2); }
const m = target.match(/(p|reel|reels)\/([A-Za-z0-9_-]+)/);
if (!m) { console.error('target tidak dikenali, butuh URL post/reel IG:', target); process.exit(2); }
const kind = m[1] === 'p' ? 'p' : 'reel';
const id = m[2];
const url = `https://www.instagram.com/${kind}/${id}`;
const shot = process.env.SHOT || (dryRun ? 'like-dryrun' : `like-${id}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const token = randomBytes(32).toString('hex');
const relay = spawn('node', [join(root, 'tools/relay.mjs'), '8917'], {
  env: {
    ...process.env, RELAY_TOKEN: token,
    RELAY_CHROME: process.env.RELAY_CHROME || join(here, 'chrome-headless-shell-linux64/chrome-headless-shell'),
    RELAY_PROFILE: process.env.AGENT_PROFILE || join(here, 'profile'),
    RELAY_UPSTREAM: process.env.AGENT_UPSTREAM || 'direct',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let relayLog = '';
relay.stdout.on('data', d => { relayLog += d; });
relay.stderr.on('data', d => { relayLog += d; });

try {
  for (let i = 0; ; i++) {
    try { await fetch('http://127.0.0.1:8917/'); break; }
    catch { if (i > 50) throw new Error('relay tidak mendengarkan di 8917'); await sleep(200); }
  }
  console.log(`[like] buka ${url} (${dryRun ? 'DRY-RUN, tanpa tap' : 'deteksi + tap satu sesi'})`);
  const env = { ...process.env, RELAY_TOKEN: token, OPEN_URL: url, SHOT: shot, LIKE_MODE: dryRun ? 'dry' : 'tap' };
  const h = spawn('node', [join(here, 'harness.mjs'), process.env.LIGHTNING_APK || join(here, 'lightning.apk'), '75'], { env, stdio: 'inherit' });
  await new Promise(r => h.on('close', r));
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '720x1280',
    '-i', join(here, shot + '.rgba'), join(here, shot + '.png')]);

  const result = existsSync(join(here, shot + '.json'))
    ? JSON.parse(readFileSync(join(here, shot + '.json'), 'utf8')) : {};
  const heart = result.detected || detectLike(readFileSync(join(here, shot + '.rgba')));
  if (!heart) {
    console.log('[like] hati TIDAK terdeteksi — halaman gagal render / layout beda. Lihat', shot + '.png');
    process.exitCode = 3;
  } else if (heart.state === 'liked') {
    console.log(`[like] ALREADY: hati sudah merah di x=${heart.x} y=${heart.y}, tidak ada tap. Screenshot`, join(here, shot + '.png'));
  } else if (dryRun) {
    console.log(`[like] DRY-RUN: hati outline terdeteksi stabil di x=${heart.x} y=${heart.y}, tidak ada tap. Screenshot`, join(here, shot + '.png'));
  } else if (!result.tapped) {
    console.log('[like] hati terdeteksi tapi tap tidak tercatat — cek screenshot', shot + '.png');
    process.exitCode = 4;
  } else {
    const after = result.afterTap ?? detectLike(readFileSync(join(here, shot + '.rgba')));
    console.log(after && after.state === 'liked'
      ? `[like] tap ${result.tapAtWib} WIB, hati jadi merah — like terverifikasi. Screenshot ` + join(here, shot + '.png')
      : '[like] PERINGATAN: hati belum merah sesudah tap — like mungkin gagal/action block, cek screenshot ' + shot + '.png');
    if (!after || after.state !== 'liked') process.exitCode = 4;
  }
  if (/profile busy|temp profile/i.test(relayLog)) console.log('[like] PERINGATAN: relay jatuh ke temp profile — sesi tidak terbaca, ulangi setelah jeda');
  if (/upstream refused/i.test(relayLog)) console.log('[like] PERINGATAN: upstream refused — proxy upstream (Every Proxy HP spare) mungkin mati');
} finally {
  relay.kill('SIGTERM');
  await sleep(3000);
  try { relay.kill('SIGKILL'); } catch {}
  console.log('[like] relay dimatikan');
}
