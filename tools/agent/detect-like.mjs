// Detektor tombol hati (like) Instagram dari frame RGBA 720x1280.
//
// Halaman post (p/...): action bar adalah pita putih lebar di bawah foto;
// ikon pertama dari kiri adalah hati. Belum di-like = outline hitam,
// sudah = merah penuh (#ff3040-ish). Detektor mencari pita yang >=85%
// pikselnya nyaris putih (tinggi >=50px), lalu memeriksa klaster piksel
// gelap/merah paling kiri (x<140) di dalam pita: bbox 25-80px dua arah.
// Merah dominan -> state 'liked' (JANGAN tap: tap lagi = unlike).
// Gelap dominan -> state 'unliked', aman di-tap.
// Foto post sendiri tidak di-scan karena bukan pita putih; banner
// "Use Instagram Lite" di bawah juga pita putih tapi ikon kirinya tidak
// ada (teks biru di tengah, x silang di kanan) sehingga tidak cocok.
//
// Reel (reel/...): rel ikon vertikal di kanan atas video gelap; hati
// outline putih / merah penuh. Belum terverifikasi live — detektor reel
// mencari klaster merah/putih di x>600; lihat catatan di like.mjs.
export function detectLike(frame, W = 720, H = 1280) {
  const px = (x, y) => (y * W + x) * 4;
  const isWhite = i => frame[i] > 235 && frame[i + 1] > 235 && frame[i + 2] > 235;
  const isRed = i => frame[i] > 170 && frame[i] > frame[i + 1] + 80 && frame[i] > frame[i + 2] + 60 && frame[i + 1] < 130;
  const isDark = i => frame[i] < 90 && frame[i + 1] < 90 && frame[i + 2] < 90;

  // Baris yang nyaris seluruhnya putih.
  const whiteRow = new Array(H).fill(false);
  // Mulai y=400: di bawah header post, avatar (~y316) jangan terdeteksi.
  for (let y = 400; y < H - 20; y++) {
    let white = 0;
    for (let x = 0; x < W; x += 2) if (isWhite(px(x, y))) white++;
    whiteRow[y] = white >= (W / 2) * 0.75; // baris ikon+count ~0.78-0.9 putih (frame nyata)
  }
  // Pita putih berurutan (gap kecil ditoleransi: baris ikon sendiri
  // menurunkan fraksi putih sedikit).
  for (let y0 = 400; y0 < H - 20;) {
    if (!whiteRow[y0]) { y0++; continue; }
    let y1 = y0, gap = 0;
    while (y1 + 1 < H - 20 && (whiteRow[y1 + 1] || gap < 6)) {
      y1++;
      gap = whiteRow[y1] ? 0 : gap + 1;
    }
    const bandTop = y0, bandBottom = y1 - gap;
    y0 = y1 + 1;
    if (bandBottom - bandTop < 50) continue;
    // Action bar ada di atas caption dalam pita putih yang sama, jadi
    // klaster hanya diambil dari jendela 60px sejak baris ikon pertama.
    // Hati x~32-79; angka count mulai x~93, ikon komentar lebih kanan.
    let iconTop = -1;
    for (let y = bandTop; y <= bandBottom && iconTop < 0; y++) {
      let n = 0;
      for (let x = 5; x < 90; x++) { const i = px(x, y); if (isRed(i) || isDark(i)) n++; }
      if (n >= 5) iconTop = y;
    }
    if (iconTop < 0) continue;
    let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, red = 0, dark = 0;
    for (let y = iconTop; y <= Math.min(bandBottom, iconTop + 60); y++) {
      for (let x = 5; x < 90; x++) {
        const i = px(x, y);
        const r = isRed(i), d = isDark(i);
        if (!r && !d) continue;
        if (r) red++; else dark++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < 0) continue;
    const w = maxX - minX + 1, h = maxY - minY + 1;
    if (w < 25 || w > 85 || h < 25 || h > 85) continue;
    if (red > 150 && red > dark) {
      return { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2), state: 'liked', left: minX, right: maxX, top: minY, bottom: maxY, red, dark, bandTop, bandBottom };
    }
    if (dark > 120 && dark >= red) {
      return { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2), state: 'unliked', left: minX, right: maxX, top: minY, bottom: maxY, red, dark, bandTop, bandBottom };
    }
  }
  return null;
}
