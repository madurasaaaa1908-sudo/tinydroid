// Unit test detektor tombol Follow: frame sintetis + frame tersimpan.
// Jalankan: node --test detect-follow.test.mjs
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectFollow } from './detect-follow.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const W = 720, H = 1280;
const BLUE = [74, 93, 249, 255]; // biru tombol IG dark mode (dari frame nyata)
function frame() { const f = new Uint8Array(W * H * 4); for (let i = 0; i < f.length; i += 4) f[i + 3] = 255; return f; }
function rect(f, x, y, w, h, c = BLUE) {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) f.set(c, (yy * W + xx) * 4);
}

test('bio pendek: tombol di y~600 terdeteksi', () => {
  const f = frame(); rect(f, 16, 575, 330, 65);
  const b = detectFollow(f);
  assert.equal(b.x, 181); assert.equal(b.y, 607);
});

test('bio panjang + link biru di bio: tombol rendah y~1000, link dilewati', () => {
  const f = frame();
  rect(f, 16, 820, 140, 18);          // link teks biru di bio
  rect(f, 16, 860, 110, 18);          // link lain
  rect(f, 16, 964, 330, 64);          // tombol Follow (kasus theartnewspaper)
  const b = detectFollow(f);
  assert.equal(b.y, 996); assert.equal(b.top, 964);
});

test('sudah Following: hanya link biru, tidak ada tombol -> null', () => {
  const f = frame();
  rect(f, 16, 700, 150, 18);
  rect(f, 16, 800, 330, 64, [60, 60, 60, 255]); // tombol Following abu-abu
  assert.equal(detectFollow(f), null);
});

test('foto profil biru tidak persegi -> null', () => {
  const f = frame();
  for (let y = 200; y < 380; y++) { // lingkaran biru diameter 180
    const dy = y - 290, half = Math.floor(Math.sqrt(Math.max(0, 90 * 90 - dy * dy)));
    rect(f, 100 - half, y, half * 2, 1);
  }
  assert.equal(detectFollow(f), null);
});

test('tombol full-width (tanpa Message) terdeteksi', () => {
  const f = frame(); rect(f, 16, 700, 688, 64);
  const b = detectFollow(f);
  assert.equal(b.x, 360); assert.equal(b.width, 688);
});

test('frame nyata cristiano (follow-dryrun.rgba): tombol ~172,807', () => {
  const p = join(here, 'follow-dryrun.rgba');
  if (!existsSync(p)) return;
  const b = detectFollow(readFileSync(p));
  assert.ok(b, 'tombol harus terdeteksi');
  assert.ok(Math.abs(b.x - 172) <= 10 && Math.abs(b.y - 807) <= 10, JSON.stringify(b));
});

test('frame nyata theartnewspaper Following: null', () => {
  const p = join(here, 'follow-theartnewspaper.official.rgba');
  if (!existsSync(p)) return;
  assert.equal(detectFollow(readFileSync(p)), null);
});
