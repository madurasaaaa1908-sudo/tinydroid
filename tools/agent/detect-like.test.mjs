// Unit test detektor hati like: frame sintetis.
// Jalankan: node --test detect-like.test.mjs
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLike } from './detect-like.mjs';

const here = dirname(fileURLToPath(import.meta.url));

const W = 720, H = 1280;
function frame() { const f = new Uint8Array(W * H * 4); for (let i = 0; i < f.length; i += 4) { f[i] = f[i + 1] = f[i + 2] = 40; f[i + 3] = 255; } return f; }
function rect(f, x, y, w, h, c) {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) f.set(c, (yy * W + xx) * 4);
}
const WHITE = [255, 255, 255, 255], BLACK = [20, 20, 20, 255], RED = [255, 48, 64, 255];

test('post belum di-like: outline hitam di action bar -> unliked', () => {
  const f = frame();
  rect(f, 0, 900, W, 90, WHITE);            // action bar
  rect(f, 24, 920, 48, 8, BLACK);           // outline hati (atas)
  rect(f, 24, 920, 8, 44, BLACK);
  rect(f, 64, 920, 8, 44, BLACK);
  rect(f, 24, 956, 48, 8, BLACK);
  rect(f, 110, 920, 48, 48, BLACK);         // ikon komentar (di luar x<140 sebagian)
  const b = detectLike(f);
  assert.equal(b.state, 'unliked');
  assert.ok(Math.abs(b.x - 48) <= 6 && Math.abs(b.y - 942) <= 6, JSON.stringify(b));
});

test('post sudah di-like: hati merah penuh -> liked', () => {
  const f = frame();
  rect(f, 0, 900, W, 90, WHITE);
  rect(f, 24, 920, 48, 44, RED);
  const b = detectLike(f);
  assert.equal(b.state, 'liked');
});

test('foto memenuhi layar, action bar di bawah lipatan -> null', () => {
  const f = frame();
  rect(f, 0, 1230, W, 50, WHITE);           // banner bawah saja
  assert.equal(detectLike(f), null);
});

test('pita putih tanpa ikon kiri (banner Lite) -> null', () => {
  const f = frame();
  rect(f, 0, 1100, W, 90, WHITE);
  rect(f, 300, 1130, 200, 24, [40, 90, 240, 255]); // teks biru tengah
  assert.equal(detectLike(f), null);
});

test('frame nyata p/DhiZhM7pX-2 sudah di-like: liked di ~56,1055', () => {
  const p = join(here, 'like-dryrun-liked.rgba');
  if (!existsSync(p)) return;
  const b = detectLike(readFileSync(p));
  assert.equal(b.state, 'liked');
  assert.ok(Math.abs(b.x - 56) <= 6 && Math.abs(b.y - 1055) <= 6, JSON.stringify(b));
});
