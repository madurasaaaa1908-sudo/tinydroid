// Detektor tombol Follow biru Instagram dari frame RGBA 720x1280.
//
// Tombol Follow = blok biru persegi lebar (>=180px, tinggi 35-110px, tepi
// kiri sejajar antar-baris). Ini membedakannya dari:
// - link teks biru di bio (run horizontal pendek, <180px),
// - foto profil bernuansa biru (lebar run berubah-ubah, tepi tidak sejajar),
// - tombol Following/Requested (abu-abu, tidak biru) -> null, jangan tap.
// Akun private tombolnya tetap "Follow" biru yang sama.
// Scan y=150..1150: di bawah header, di atas nav bawah; bio sangat panjang
// mendorong tombol sampai ~y=1030, bio pendek menaikkannya ke ~y=600.
export function detectFollow(frame, W = 720, H = 1280) {
  const isBlue = i => {
    const r = frame[i], g = frame[i + 1], b = frame[i + 2];
    return b > 150 && b > r + 60 && b > g + 20;
  };
  const rows = [];
  for (let y = 150; y < Math.min(H, 1150); y++) {
    let best = null, runStart = -1;
    for (let x = 0; x <= W; x++) {
      const blue = x < W && isBlue((y * W + x) * 4);
      if (blue && runStart < 0) runStart = x;
      if (!blue && runStart >= 0) {
        const w = x - runStart;
        if (!best || w > best.width) best = { left: runStart, right: x - 1, width: w };
        runStart = -1;
      }
    }
    if (best && best.width >= 180) rows.push({ y, ...best });
  }
  // Cluster baris berurutan; gap <=24 karena teks putih "Follow" memecah
  // run biru di baris tengah tombol (run terbelah <180px, baris hilang).
  for (let i = 0; i < rows.length;) {
    const c = [rows[i]];
    while (++i < rows.length && rows[i].y - c[c.length - 1].y <= 24) c.push(rows[i]);
    const height = c[c.length - 1].y - c[0].y + 1;
    if (height < 35 || height > 110) continue;
    const widths = c.map(r => r.width).sort((a, b) => a - b);
    const medW = widths[Math.floor(widths.length / 2)];
    const lefts = c.map(r => r.left).sort((a, b) => a - b);
    const medL = lefts[Math.floor(lefts.length / 2)];
    const rectangular = c.filter(r => Math.abs(r.width - medW) <= medW * 0.1 && Math.abs(r.left - medL) <= 6).length;
    if (rectangular < c.length * 0.8) continue; // bukan persegi: foto/elemen lain
    return {
      x: Math.round(medL + medW / 2),
      y: Math.round((c[0].y + c[c.length - 1].y) / 2),
      top: c[0].y, bottom: c[c.length - 1].y,
      left: medL, right: medL + medW - 1, width: medW, height,
    };
  }
  return null;
}
