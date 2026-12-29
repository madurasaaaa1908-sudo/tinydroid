// Headless WASM Tinydroid + relay network, booting an APK (default Droidify).
// Env: RELAY_TOKEN (wajib), OPEN_URL, SHOT, FOLLOW_MODE/LIKE_MODE=dry|tap,
// PACKS_DIR (folder system.pack/extra.pack, default ./packs),
// TINY_WASM (default <repo>/target/wasm32-unknown-unknown/release/tinydroid_web.wasm),
// AGENT_LOCALE (default 'id-ID,id Asia/Jakarta 24').
// Same env contract as fork/web/www/device.js, including js_net_*.
import { readFileSync, writeFileSync } from 'node:fs';
import { detectFollow } from './detect-follow.mjs';
import { detectLike } from './detect-like.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..'); // root repo fork
const apkFile = process.argv[2] || join(here, 'droidify.apk');
const seconds = +(process.argv[3] || 120);
const W = 720, H = 1280, EXT = 65536;
const frame = new Uint8Array(W * H * 4);
const dec = new TextDecoder(), enc = new TextEncoder();
const src = {}, ram = [];
let ex, mem, meta = null, ids = 1000, extents = 0, free = [], limbo = [], shows = 0;

for (const [i, f] of ['system.pack', 'extra.pack'].entries()) {
  const b = readFileSync(join(process.env.PACKS_DIR || join(here, 'packs'), f));
  src[i] = { size: b.length, buf: new Uint8Array(b) };
}
const apk = readFileSync(apkFile);
src[100] = { size: apk.length, buf: new Uint8Array(apk) };
let seedLines = '';
if (process.env.SEED_FENNEC) {
  const ini = '[Profile0]\nName=default\nIsRelative=1\nPath=tinydroid.default\nDefault=1\n\n[General]\nStartWithLastProfile=1\nVersion=2\n';
  const user = [
    'layers.gpu-process.enabled', 'browser.tabs.remote.autostart', 'fission.autostart',
    'media.rdd-process.enabled', 'network.process.enabled', 'extensions.webextensions.remote',
    'dom.ipc.forkserver.enable', 'browser.tabs.remote.separatePrivilegedContentProcess', 'dom.ipc.processPrelaunch.enabled', 'network.http.http3.enable',
  ].map(k => `user_pref("${k}", false);`).join('\n') + '\nuser_pref("dom.ipc.processCount", 1);\nuser_pref("dom.ipc.processCount.webIsolated", 1);\nuser_pref("gfx.webrender.software", true);\nuser_pref("security.enterprise_roots.enabled", true);\nuser_pref("datareporting.healthreport.uploadEnabled", false);\nuser_pref("toolkit.telemetry.enabled", false);\n';
  src[101] = { size: ini.length, buf: enc.encode(ini) };
  src[102] = { size: user.length, buf: enc.encode(user) };
  const base = '/data/user/0/org.mozilla.fennec_fdroid/files/mozilla';
  const prefs = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n<boolean name="pref_key_is_first_run" value="false" />\n<boolean name="pref_key_terms_accepted" value="true" />\n<long name="pref_key_onboarding_completed_timestamp" value="1798500000000" />\n<boolean name="pref_key_should_show_marketing_onboarding" value="false" />\n</map>\n`;
  src[103] = { size: prefs.length, buf: enc.encode(prefs) };
  seedLines = `\n${base}/profiles.ini 101\n${base}/tinydroid.default/user.js 102\n/data/user/0/org.mozilla.fennec_fdroid/shared_prefs/fenix_preferences.xml 103`;
}
const guest = '/data/app/' + apkFile.split('/').pop();
const openArg = process.env.OPEN_URL ? guest + ' intent://' + process.env.OPEN_URL.replace(/^https?:\/\//,'') + '/#Intent;scheme=https;action=android.intent.action.VIEW;end' : guest;

const bytes = (p, n) => new Uint8Array(mem.buffer, p >>> 0, n);
const str = (p, n) => dec.decode(bytes(p, n).slice());
const put = s => { const b = enc.encode(s), p = ex.alloc(b.length || 1); bytes(p, b.length).set(b); return [p, b.length]; };
function each(s, off, n, f) { for (let at = 0; at < n;) { const o = (off + at) % EXT, k = Math.min(n - at, EXT - o); f(s.ext[Math.floor((off + at) / EXT)], o, k, at); at += k; } }

// ---- network through the relay: same logic as device.js ----
const socks = new Map();
let netBytes = [0, 0];
function netConnect(h, host, port) {
  console.log('[net] connect', host + ':' + port);
  const s = { ws: null, buf: [], len: 0, out: [], open: false, eof: false, err: 0 };
  socks.set(h, s);
  const ws = new WebSocket('ws://127.0.0.1:8917/?token=' + process.env.RELAY_TOKEN + '');
  s.ws = ws;
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify({ host, port }));
  ws.onmessage = e => {
    if (typeof e.data === 'string') {
      let ok = false;
      try { ok = JSON.parse(e.data).ok === true; } catch {}
      if (ok) { s.open = true; console.log('[net] open', host + ':' + port); for (const b of s.out) ws.send(b); s.out = []; }
      else if (!s.open) { s.err = 111; console.log('[net] refused', host + ':' + port); }
    } else {
      const b = new Uint8Array(e.data);
      s.buf.push(b); s.len += b.length; netBytes[0] += b.length;
    }
  };
  ws.onerror = () => { if (!s.open && !s.err) s.err = 111; };
  ws.onclose = () => { s.eof = true; if (!s.open && !s.err) s.err = 111; };
  return 0;
}

let webWs = null, webOut = [], webSaid = [];
function webTell(cmd) {
  console.log('[web]', cmd.slice(0, 160));
  if (cmd === 'own') return 0;
  if (cmd === 'there') return 1;
  if (!webWs) {
    webWs = new WebSocket('ws://127.0.0.1:8917/?token=' + process.env.RELAY_TOKEN + '&mode=web');
    webWs.onopen = () => { for (const c of webOut) webWs.send(c); webOut = []; };
    webWs.onmessage = e => {
      try { const o = JSON.parse(e.data); if (o.msg !== undefined) { webSaid.push([o.page, enc.encode(o.msg)]); console.log('[web said]', o.page, o.msg.slice(0,160)); } } catch {}
    };
    webWs.onclose = () => { webWs = null; };
  }
  if (webWs.readyState === 1) webWs.send(cmd); else webOut.push(cmd);
  return 1;
}

const env = {
  js_now: () => performance.now(),
  js_wall: () => Date.now(),
  js_random: (p, n) => { for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes(p + i, Math.min(65536, n - i))); },
  js_log: (prio, p, n) => { const s = str(p, n); if (prio >= 4) console.log('[log]', s.slice(0, 300)); },
  js_event: (p, n) => console.log('[event]', str(p, n).slice(0, 300)),
  js_audio: () => {},
  js_show: (p, x, y, w, h, last) => {
    const px = bytes(p, w * h * 4);
    for (let row = 0; row < h; row++) frame.set(px.subarray(row * w * 4, (row + 1) * w * 4), ((y + row) * W + x) * 4);
    shows += last;
  },
  js_read: (id, off, p, n) => {
    const s = src[id]; if (!s) return -1;
    n = Math.min(n, s.size - off); if (n <= 0) return 0;
    if (s.ext) each(s, off, n, (e, o, k, at) => bytes(p + at, k).set(ram[e].subarray(o, o + k)));
    else bytes(p, n).set(s.buf.subarray(off, off + n));
    return n;
  },
  js_size: id => src[id] ? src[id].size : 0,
  js_store_new: () => { src[ids] = { size: 0, ext: [] }; return ids++; },
  js_store_write: (id, off, p, n) => {
    const s = src[id];
    while (s.ext.length * EXT < off + n) s.ext.push(free.pop() ?? extents++);
    each(s, off, n, (e, o, k, at) => { (ram[e] ||= new Uint8Array(EXT)).set(bytes(p + at, k), o); });
    s.size = Math.max(s.size, off + n);
    return n;
  },
  js_store_free: id => { if (src[id]) limbo.push(...src[id].ext); delete src[id]; },
  js_meta: p => { if (meta && p) bytes(p, meta.length).set(meta); return meta ? meta.length : 0; },
  js_commit: (p, n) => { meta = bytes(p, n).slice(); free.push(...limbo); limbo = []; },
  js_keep: (p, n) => { const k = new Set(new Uint32Array(mem.buffer, p >>> 0, n)); for (const i in src) if (+i >= 1000 && !k.has(+i)) env.js_store_free(+i); },
  js_net_connect: (h, p, n, port) => netConnect(h, str(p, n), port),
  js_net_send: (h, p, n) => {
    const s = socks.get(h);
    if (!s || s.err) return -32;
    if (s.out.length > 256) return -11;
    const b = bytes(p, n).slice();
    netBytes[1] += n;
    if (s.open) s.ws.send(b); else s.out.push(b);
    return n;
  },
  js_net_recv: (h, p, n, peek) => {
    const s = socks.get(h);
    if (!s) return -107;
    if (!s.len) return s.eof ? (s.err && !s.open ? -s.err : 0) : -11;
    let done = 0; const keep = [];
    for (const b of s.buf) {
      if (done >= n) { keep.push(b); continue; }
      const k = Math.min(b.length, n - done);
      bytes(p + done, k).set(b.subarray(0, k));
      done += k;
      if (k < b.length) keep.push(b.subarray(k));
    }
    if (!peek) { s.buf = keep; s.len -= done; }
    return done;
  },
  js_net_poll: h => {
    const s = socks.get(h);
    if (!s) return 0x20;
    return (s.len || s.eof ? 1 : 0) | (s.open ? 4 : 0) | (s.err ? 8 : 0) | (s.eof ? 16 : 0);
  },
  js_net_avail: h => socks.get(h)?.len || 0,
  js_net_error: h => socks.get(h)?.err || 0,
  js_net_shut: (h, how) => { const s = socks.get(h); if (s && how !== 0) { try { s.ws?.close(); } catch {} } },
  js_net_close: h => { const s = socks.get(h); socks.delete(h); try { s?.ws?.close(); } catch {} },
  js_web: (p, n) => webTell(str(p, n)),
  js_web_said_page: () => webSaid.length ? webSaid[0][0] : -1,
  js_web_said: (p, cap) => {
    if (!webSaid.length || webSaid[0][1].length > cap) return 0;
    const b = webSaid.shift()[1];
    bytes(p, b.length).set(b);
    return b.length;
  },
};

const module = await WebAssembly.compile(readFileSync(process.env.TINY_WASM || join(root, 'target/wasm32-unknown-unknown/release/tinydroid_web.wasm')));
const inst = await WebAssembly.instantiate(module, { env });
ex = inst.exports; mem = ex.memory;
const t0 = performance.now();
const r = ex.boot(W, H, 320, 4, ...put(openArg), ...put((process.env.AGENT_LOCALE || 'id-ID,id Asia/Jakarta 24') + '\n' + guest + ' 100' + seedLines));
console.log('boot returned', r, 'in', Math.round(performance.now() - t0), 'ms, guest', guest);
if (r) process.exit(1);

let deadline = Date.now() + seconds * 1000;
let lastShot = 0;
// FOLLOW_MODE=dry|tap: deteksi tombol Follow dari frame hidup tiap 2s
// (setelah 12s), wajib stabil 2x berturut-turut (selisih <=8px) sebelum
// dianggap sah. dry: selesai sesudah deteksi stabil, tanpa tap.
// tap: ketuk sekali di sesi yang sama, tunggu 10s, deteksi ulang, selesai.
// Hasil ditulis ke SHOT.json. Tanpa deteksi sampai deadline: detected=null.
const followMode = process.env.FOLLOW_MODE || '';
let lastDetectCheck = 0, prevBtn = null, followDone = false;
const followResult = { mode: followMode, detected: null, tapped: false, afterTap: undefined };
function saveFollowResult() {
  if (process.env.SHOT) writeFileSync(join(here, process.env.SHOT + '.json'), JSON.stringify(followResult, null, 2));
}
// LIKE_MODE=dry|tap: sama seperti FOLLOW_MODE tapi detektor hati.
// Action bar post ada di bawah foto (di bawah lipatan), jadi kalau hati
// belum terdeteksi, scroll ke bawah pakai wheel (maks 8x) di antara cek.
// state 'liked' = sudah merah: TIDAK PERNAH tap (tap lagi = unlike),
// selesai sebagai already. tap hanya untuk state 'unliked' stabil 2x.
const likeMode = process.env.LIKE_MODE || '';
let lastLikeCheck = 0, prevHeart = null, likeDone = false, likeScrolls = 0;
const likeResult = { mode: likeMode, detected: null, tapped: false, afterTap: undefined, scrolls: 0 };
function saveLikeResult() {
  if (process.env.SHOT) writeFileSync(join(here, process.env.SHOT + '.json'), JSON.stringify(likeResult, null, 2));
}
// Optional single tap: TAP="x,y,atSeconds" in device pixels (720x1280).
const tap = process.env.TAP ? process.env.TAP.split(',').map(Number) : null;
let tapped = false;
const started = Date.now();
await new Promise(done => {
  const loop = () => {
    if (Date.now() > deadline) return done();
    if (tap && !tapped && Date.now() - started > tap[2] * 1000) {
      tapped = true;
      console.log('[tap]', tap[0], tap[1], 'at', Math.round((Date.now() - started) / 1000), 's');
      ex.touch(0, tap[0], tap[1]);
      setTimeout(() => ex.touch(1, tap[0], tap[1]), 150);
    }
    if (followMode && !followDone && Date.now() - started > 12000 && Date.now() - lastDetectCheck > 2000) {
      lastDetectCheck = Date.now();
      const btn = detectFollow(frame, W, H);
      console.log('[follow-detect]', btn ? `${btn.x},${btn.y} rows ${btn.top}-${btn.bottom}` : 'null',
        'at', Math.round((Date.now() - started) / 1000), 's');
      if (btn && prevBtn && Math.abs(btn.x - prevBtn.x) <= 8 && Math.abs(btn.y - prevBtn.y) <= 8) {
        followDone = true;
        followResult.detected = btn;
        if (followMode === 'tap') {
          followResult.tapped = true;
          followResult.tapAtWib = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
          console.log('[follow-tap]', btn.x, btn.y, followResult.tapAtWib, 'WIB');
          ex.touch(0, btn.x, btn.y);
          setTimeout(() => ex.touch(1, btn.x, btn.y), 150);
          deadline = Date.now() + 10000; // beri waktu UI berubah + screenshot akhir
          setTimeout(() => {
            followResult.afterTap = detectFollow(frame, W, H);
            console.log('[follow-after]', followResult.afterTap ? 'tombol biru MASIH ada' : 'tombol biru hilang');
            saveFollowResult();
          }, 9000);
        } else {
          deadline = Date.now() + 1000;
        }
        saveFollowResult();
      }
      prevBtn = btn;
    }
    if (likeMode && !likeDone && Date.now() - started > 12000 && Date.now() - lastLikeCheck > 2000) {
      lastLikeCheck = Date.now();
      const heart = detectLike(frame, W, H);
      console.log('[like-detect]', heart ? `${heart.state} ${heart.x},${heart.y}` : 'null',
        'at', Math.round((Date.now() - started) / 1000), 's scrolls', likeScrolls);
      if (heart && prevHeart && heart.state === prevHeart.state &&
          Math.abs(heart.x - prevHeart.x) <= 8 && Math.abs(heart.y - prevHeart.y) <= 8) {
        likeDone = true;
        likeResult.detected = heart;
        likeResult.scrolls = likeScrolls;
        if (likeMode === 'tap' && heart.state === 'unliked') {
          likeResult.tapped = true;
          likeResult.tapAtWib = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
          console.log('[like-tap]', heart.x, heart.y, likeResult.tapAtWib, 'WIB');
          ex.touch(0, heart.x, heart.y);
          setTimeout(() => ex.touch(1, heart.x, heart.y), 150);
          deadline = Date.now() + 10000;
          setTimeout(() => {
            likeResult.afterTap = detectLike(frame, W, H);
            console.log('[like-after]', likeResult.afterTap ? likeResult.afterTap.state : 'null');
            saveLikeResult();
          }, 9000);
        } else {
          deadline = Date.now() + 1000;
        }
        saveLikeResult();
      } else if (!heart && likeScrolls < 8) {
        likeScrolls++;
        try { ex.wheel(360, 800, 0, -168, 1); } catch (e) { console.log('[like-scroll] wheel gagal', e); }
      }
      prevHeart = heart;
    }
    let d;
    try { d = ex.step(8); } catch (e) { console.log('step died', e); return done(); }
    if (Date.now() - lastShot > 15000) {
      lastShot = Date.now();
      const s = new Float64Array(mem.buffer, ex.stats(), 8);
      console.log('[stats] usedMB', (s[0] / 1048576).toFixed(1), 'classes', s[5], 'threads', s[7], 'frames', shows, 'net in/out', netBytes.join('/'));
      writeFileSync(join(here, 'frame.rgba'), frame);
      if (process.env.SHOT) writeFileSync(join(here, process.env.SHOT + '.rgba'), frame);
    }
    setTimeout(loop, d < 1 ? 0 : Math.min(d, 50));
  };
  loop();
});
const s = new Float64Array(mem.buffer, ex.stats(), 8);
console.log('final usedMB', (s[0] / 1048576).toFixed(1), 'classes', s[5], 'threads', s[7], 'frames', shows, 'net in/out', netBytes.join('/'));
writeFileSync(join(here, 'frame.rgba'), frame);
if (process.env.SHOT) writeFileSync(join(here, process.env.SHOT + '.rgba'), frame);
if (followMode) saveFollowResult();
if (likeMode) { likeResult.scrolls = likeScrolls; saveLikeResult(); }
process.exit(0);
