#!/usr/bin/env node
// Follow-flow untuk task PR.SOCIAL lewat Tinydroid lokal (Lightning + relay).
//
// Pakai:
//   node follow.mjs <username|url-profil> --dry-run   # buka profil, deteksi tombol Follow, screenshot, TIDAK mengetuk
//   node follow.mjs <username|url-profil>             # deteksi + ketuk Follow + verifikasi, screenshot bukti
//
// Satu sesi/boot: harness mendeteksi tombol Follow biru dari frame hidup
// (detect-follow.mjs; koordinat tidak di-hardcode karena layout profil
// beda-beda), wajib stabil 2x, lalu mengetuknya di sesi yang sama — tidak
// ada boot ulang dan tidak ada risiko layout berubah antar-fase. Sesudah
// tap, tombol biru harus hilang (berubah Following/Requested). Kalau tombol
// biru tidak terdeteksi sampai timeout, akun mungkin sudah di-follow atau
// halaman gagal render — tidak ada tap sama sekali (exit 3).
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
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectFollow } from './detect-follow.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..'); // root repo fork
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const target = args.find(a => !a.startsWith('--'));
if (!target) { console.error('pakai: node follow.mjs <username|url-profil> [--dry-run]'); process.exit(2); }
const username = target.replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/.*$/, '');
const url = `https://www.instagram.com/${username}`; // tanpa slash akhir: harness menambahkannya di intent
const shot = process.env.SHOT || (dryRun ? 'follow-dryrun' : `follow-${username}`);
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
  console.log(`[follow] buka ${url} (${dryRun ? 'DRY-RUN, tanpa tap' : 'deteksi + tap satu sesi'})`);
  const env = { ...process.env, RELAY_TOKEN: token, OPEN_URL: url, SHOT: shot, FOLLOW_MODE: dryRun ? 'dry' : 'tap' };
  const h = spawn('node', [join(here, 'harness.mjs'), process.env.LIGHTNING_APK || join(here, 'lightning.apk'), '60'], { env, stdio: 'inherit' });
  await new Promise(r => h.on('close', r));
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '720x1280',
    '-i', join(here, shot + '.rgba'), join(here, shot + '.png')]);

  const result = existsSync(join(here, shot + '.json'))
    ? JSON.parse(readFileSync(join(here, shot + '.json'), 'utf8')) : {};
  const btn = result.detected || detectFollow(readFileSync(join(here, shot + '.rgba')));
  if (!btn) {
    console.log('[follow] tombol Follow biru TIDAK terdeteksi — sudah following, atau halaman gagal render. Lihat', shot + '.png');
    process.exitCode = 3;
  } else if (dryRun) {
    console.log(`[follow] DRY-RUN: tombol Follow terdeteksi stabil di x=${btn.x} y=${btn.y} (baris ${btn.top}-${btn.bottom}), tidak ada tap. Screenshot`, join(here, shot + '.png'));
  } else if (!result.tapped) {
    console.log('[follow] tombol terdeteksi tapi tap tidak tercatat — cek screenshot', shot + '.png');
    process.exitCode = 4;
  } else {
    const after = result.afterTap ?? detectFollow(readFileSync(join(here, shot + '.rgba')));
    console.log(after
      ? `[follow] PERINGATAN: tombol biru masih terdeteksi di ${after.x},${after.y} sesudah tap — follow mungkin gagal, cek screenshot`
      : `[follow] tap ${result.tapAtWib} WIB, tombol biru hilang — berubah Following/Requested. Screenshot ` + join(here, shot + '.png'));
    if (after) process.exitCode = 4;
  }
  if (/profile busy|temp profile/i.test(relayLog)) console.log('[follow] PERINGATAN: relay jatuh ke temp profile — sesi tidak terbaca, ulangi setelah jeda');
  if (/upstream refused/i.test(relayLog)) console.log('[follow] PERINGATAN: upstream refused — proxy upstream (Every Proxy HP spare) mungkin mati');
} finally {
  relay.kill('SIGTERM');
  await sleep(3000);
  try { relay.kill('SIGKILL'); } catch {}
  console.log('[follow] relay dimatikan');
}
