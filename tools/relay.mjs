// relay.mjs: a WebSocket-to-TCP relay for the Tinydroid browser build.
//
// A web page cannot open TCP sockets, so the device in the page speaks to
// this relay instead: one WebSocket per connection of an app. The first
// message says where to go ({"host":"example.com","port":443}); after the
// relay answers {"ok":true}, binary messages are the byte stream itself,
// in both directions. TLS stays end to end between the app and the server.
//
// This is not a public proxy and must not become one:
// - it refuses to start without RELAY_TOKEN, and every connection must
//   present it as ?token=... (compared in constant time);
// - it listens on 127.0.0.1 unless RELAY_BIND says otherwise;
// - only ports 80 and 443 (RELAY_PORTS) may be reached;
// - destinations that resolve to a private, loopback or link-local
//   address are refused unless RELAY_ALLOW_PRIVATE=1;
// - RELAY_ALLOW=host:port,host:port narrows it further to exactly those.
//
// Run: RELAY_TOKEN=<secret> node tools/relay.mjs [port]   (default 8917)
// RELAY_PROFILE=<dir> gives the WebView Chrome a fixed --user-data-dir so
// logins survive between sessions; without it each engine gets a temp dir.
// With a profile, the device's boot-time cookie/storage wipes are
// swallowed (see WebEngine.send) so they cannot erase those logins.
// The profile holds live session cookies: keep it private (created 0700),
// never commit or share it. It is never deleted by the relay.
// Upstream: where the relay itself may not open TCP directly (Muse's
// container), it goes through HTTP CONNECT proxies instead:
// RELAY_UPSTREAM=http://host:port, defaulting to $https_proxy when set.
// RELAY_UPSTREAM=direct forces direct connections (the spare phone).
// Several proxies may be chained with commas, asked in turn, each hop
// receiving only its own credentials (percent-encode special characters
// in them): RELAY_UPSTREAM=http://tunnel:3130,http://user:pass@100.64.0.2:8080
// reaches the phone proxy at its tailnet address through Muse's tunnel
// proxy, so connections leave from the phone's home Wi-Fi. Credentials
// come from the environment only and are never logged. A malformed or
// non-HTTP upstream refuses to start rather than connecting directly.
import { createServer } from 'node:http';
import { connect as tcpConnect, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { createHash, timingSafeEqual } from 'node:crypto';

const token = process.env.RELAY_TOKEN || '';
if (!token) { console.error('relay: RELAY_TOKEN is not set; refusing to start (fail closed)'); process.exit(2); }
const port = +(process.argv[2] || process.env.RELAY_PORT || 8917);
const bind = process.env.RELAY_BIND || '127.0.0.1';
const ports = new Set((process.env.RELAY_PORTS || '80,443').split(',').map(Number));
const allow = process.env.RELAY_ALLOW ? new Set(process.env.RELAY_ALLOW.split(',').map(s => s.trim())) : null;
const allowPrivate = process.env.RELAY_ALLOW_PRIVATE === '1';
const upstreamRaw = process.env.RELAY_UPSTREAM ?? process.env.https_proxy ?? process.env.HTTPS_PROXY ?? '';
// The chain of CONNECT proxies to ask in turn; empty means direct.
const upstreams = (() => {
  if (!upstreamRaw || upstreamRaw === 'direct') return [];
  try {
    return upstreamRaw.split(',').map(s => {
      const u = new URL(s.trim());
      if (u.protocol !== 'http:' || !u.hostname) throw new Error('bad upstream');
      return u;
    });
  } catch {
    console.error('relay: RELAY_UPSTREAM is not a comma-separated list of http:// proxy URLs; refusing to start (fail closed)');
    process.exit(2);
  }
})();
const MAX = 64; // simultaneous connections

const privateIp = ip => {
  if (isIP(ip) === 6) return ip === '::1' || /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 240;
  // 198.18.0.0/15 is not blocked: it is a benchmarking range that some
  // resolvers (including Muse's container) answer with as fake addresses
  // for public names, and the connection still leaves through them.
};

const authority = (host, port) => `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
const hopAuthority = u => authority(u.hostname, +u.port || 3128);
const hopAuth = u => u.username
  ? `Proxy-Authorization: Basic ${Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64')}\r\n`
  : '';

// Open a TCP stream to host:port through the upstream chain: CONNECT to
// the next hop (or the destination, from the last hop), each hop seeing
// only its own credentials. Calls back with the connected socket and any
// bytes that arrived past the final CONNECT answer.
function connectChain(host, port, done) {
  let settled = false;
  const fail = e => { if (!settled) { settled = true; done(e); } };
  const tcp = tcpConnect(+upstreams[0].port || 3128, upstreams[0].hostname);
  tcp.setNoDelay(true);
  tcp.setTimeout(30000, () => { tcp.destroy(); fail(new Error('upstream timeout')); });
  let hop = 0, head = Buffer.alloc(0);
  const ask = () => {
    const target = hop + 1 < upstreams.length ? hopAuthority(upstreams[hop + 1]) : authority(host, port);
    tcp.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${hopAuth(upstreams[hop])}\r\n`);
  };
  tcp.on('connect', ask);
  tcp.on('data', d => {
    if (settled) return;
    head = Buffer.concat([head, d]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) { if (head.length > 8192) { tcp.destroy(); fail(new Error('upstream answer too large')); } return; }
    if (!/^HTTP\/1\.[01] 200/.test(head.toString('latin1', 0, end))) {
      tcp.destroy(); return fail(new Error(`upstream hop ${hop + 1} refused`));
    }
    const rest = head.subarray(end + 4);
    head = Buffer.alloc(0);
    hop++;
    if (hop < upstreams.length) {
      if (rest.length) { tcp.destroy(); return fail(new Error('upstream sent data before the chain finished')); }
      return ask();
    }
    settled = true;
    tcp.setTimeout(0);
    tcp.removeAllListeners('data');
    done(null, tcp, rest);
  });
  tcp.on('error', fail);
  tcp.on('close', () => fail(new Error('upstream closed')));
}

let live = 0;
const server = createServer((req, res) => { res.writeHead(426); res.end('websocket only\n'); });
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://relay');
  const given = Buffer.from(url.searchParams.get('token') || '');
  const want = Buffer.from(token);
  if (given.length !== want.length || !timingSafeEqual(given, want)) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key || live >= MAX) { socket.destroy(); return; }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  live++;
  new Conn(socket, url.searchParams.get('mode'));
});

class Conn {
  constructor(ws, mode) {
    this.mode = mode; this.engine = null;
    this.ws = ws; this.tcp = null; this.buf = Buffer.alloc(0); this.frag = [];
    this.dead = false; this.queued = [];
    ws.on('data', d => this.feed(d));
    ws.on('error', () => this.close());
    ws.on('close', () => this.close());
  }
  close() {
    if (this.dead) return; this.dead = true; live--;
    try { this.tcp?.destroy(); } catch {}
    try { this.engine?.proc?.kill(); } catch {}
    try { this.ws.destroy(); } catch {}
  }
  send(op, payload) {
    if (this.dead) return;
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n])
      : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
    this.ws.write(Buffer.concat([head, payload]));
  }
  text(s) { this.send(1, Buffer.from(s)); }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 15, masked = b[1] & 0x80;
      let len = b[1] & 127, at = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); at = 10; }
      if (len > 4 * 1024 * 1024) return this.close();
      const mask = masked ? b.subarray(at, at + 4) : null;
      if (masked) at += 4;
      if (b.length < at + len) return;
      let payload = Buffer.from(b.subarray(at, at + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(at + len);
      if (op === 8) return this.close();
      if (op === 9) { this.send(10, payload); continue; }
      if (op === 10) continue;
      this.frag.push(payload);
      if (!fin) continue;
      const whole = Buffer.concat(this.frag); this.frag = [];
      if (this.mode === 'web' && op === 1) {
        if (!this.engine) this.engine = new WebEngine(this);
        const ok = this.engine.tell(whole.toString());
        this.text(JSON.stringify({ ok }));
      }
      else if (op === 1 || (op === 0 && !this.tcp && !this.asked)) this.ask(whole.toString());
      else if (this.tcp) this.tcp.write(whole);
      else this.queued.push(whole);
    }
  }
  async ask(s) {
    if (this.asked) return this.close();
    this.asked = true;
    let host, port;
    try { ({ host, port } = JSON.parse(s)); } catch { return this.close(); }
    if (typeof host !== 'string' || !/^[a-zA-Z0-9._:\[\]-]+$/.test(host) || !ports.has(port) ||
        (allow && !allow.has(`${host}:${port}`))) {
      console.log(`relay: refused ${host}:${port}`);
      this.text('{"error":"refused"}'); return this.close();
    }
    try {
      if (!allowPrivate && ((isIP(host) && privateIp(host)) || host === 'localhost')) throw new Error('private destination');
      let tcp;
      if (upstreams.length) {
        // the last proxy in the chain resolves the name and connects
        console.log(`relay: connect ${host}:${port} via ${upstreams.length} upstream ${upstreams.length === 1 ? 'proxy' : 'proxies'}`);
        connectChain(host, port, (e, sock, rest) => {
          if (e) {
            console.log(`relay: upstream refused ${host}:${port} (${e.message})`);
            this.text('{"error":"connect"}'); return this.close();
          }
          this.tcp = sock;
          sock.on('data', d => this.send(2, d));
          sock.on('error', err => { console.log(`relay: ${host}:${port} ${err.code || err.message}`); this.close(); });
          sock.on('close', () => this.close());
          this.text('{"ok":true}');
          for (const q of this.queued) sock.write(q);
          this.queued = [];
          if (rest.length) this.send(2, rest);
        });
        return;
      } else {
        const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
        const target = addrs.find(a => allowPrivate || !privateIp(a.address));
        if (!target) throw new Error('private destination');
        console.log(`relay: connect ${host}:${port} (${target.address})`);
        tcp = tcpConnect(port, target.address);
        this.tcp = tcp;
        tcp.setNoDelay(true);
        tcp.on('connect', () => {
          this.text('{"ok":true}');
          for (const q of this.queued) tcp.write(q);
          this.queued = [];
        });
        tcp.on('data', d => this.send(2, d));
      }
      tcp.on('error', e => { console.log(`relay: ${host}:${port} ${e.code || e.message}`); this.text('{"error":"connect"}'); this.close(); });
      tcp.on('close', () => this.close());
    } catch (e) {
      console.log(`relay: refused ${host}:${port} (${e.message})`);
      this.text('{"error":"refused"}'); this.close();
    }
  }
}

server.listen(port, bind, () => console.log(`relay: ws://${bind}:${port} (token required, ports ${[...ports].join('/')}${allow ? ', allow ' + [...allow].join(' ') : ''})`));

// ---- WebView engine: a headless Chrome here, spoken to over the relay ----
// The native build shows WebViews with the computer's Chrome through the
// DevTools protocol (host/src/web.rs). The browser build has no Chrome of
// its own, so the relay can be that computer: with RELAY_CHROME=/path/to/
// chrome (or chromium), a WebSocket with ?mode=web carries the same
// commands tinydroid.WebEngine sends the native host ("there", "open SCALE
// FOLDER", "page N", "send N MESSAGE", "shut N", "quit") and answers with
// {"page":N,"msg":"..."} DevTools messages. Chrome's own network goes
// through a loopback-only CONNECT proxy below, with the same port and
// private-destination rules as app connections, so the page exits where
// the relay exits (the spare phone, later) and nowhere else.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const chromeExe = process.env.RELAY_CHROME || '';
const profileDir = process.env.RELAY_PROFILE || '';
if (profileDir) {
  try { mkdirSync(profileDir, { recursive: true, mode: 0o700 }); }
  catch (e) { console.error(`relay: RELAY_PROFILE cannot be created (${e.code || e.message}); refusing to start`); process.exit(2); }
}
let profileInUse = false; // one Chrome per profile dir; extras fall back to temp
const webProxyPort = port + 1;

// Loopback CONNECT proxy for the engine's Chrome. Not reachable from
// anywhere else: it binds 127.0.0.1 always.
const webProxy = createServer((req, res) => { res.writeHead(405); res.end(); });
webProxy.on('connect', (req, client, head) => {
  const [host, p] = req.url.split(/:(?=\d+$)/);
  const destPort = +p;
  if (!host || !ports.has(destPort) || (!allowPrivate && (host === 'localhost' || (isIP(host) && privateIp(host))))) {
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
  }
  const fail = () => { try { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {} };
  if (upstreams.length) {
    connectChain(host, destPort, (e, tcp, rest) => {
      if (e) return fail();
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) tcp.write(head);
      if (rest.length) client.write(rest);
      client.pipe(tcp); tcp.pipe(client);
      tcp.on('error', () => client.destroy());
      client.on('error', () => tcp.destroy());
    });
  } else {
    lookup(host, { all: true }).then(addrs => {
      const target = isIP(host) ? host : addrs.find(a => allowPrivate || !privateIp(a.address))?.address;
      if (!target) return fail();
      const tcp = tcpConnect(destPort, target, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) tcp.write(head);
        client.pipe(tcp); tcp.pipe(client);
      });
      tcp.on('error', fail);
      client.on('error', () => tcp.destroy());
    }).catch(fail);
  }
});
if (chromeExe) webProxy.listen(webProxyPort, '127.0.0.1', () => console.log(`relay: web engine proxy 127.0.0.1:${webProxyPort}`));

class WebEngine {
  // CDP methods that destroy cookies/storage; blocked only when the
  // engine runs on the persistent profile (see send()).
  static WIPE = new Set([
    'Storage.clearCookies',
    'Network.clearBrowserCookies',
    'Storage.clearDataForOrigin',
  ]);
  constructor(conn) {
    this.conn = conn; this.pages = []; this.made = []; this.id = 1000000000;
    this.version = ''; this.first = null; this.up = false; this.gone = false;
    this.buf = Buffer.alloc(0); this.proc = null;
  }
  say(page, msg) { this.conn.text(JSON.stringify({ page, msg })); }
  own(n, step, method, params) {
    this.id++; this.made.push([this.id, n, step]);
    this.put(JSON.stringify({ id: this.id, method, params }));
  }
  put(m) { try { this.proc?.stdio[3].write(m + '\0'); } catch {} }
  page(n) { return this.pages.find(p => p.n === n); }
  send(n, m) {
    const p = this.page(n); if (!p) return;
    // Tinydroid's WebView sends Storage.clearCookies on every boot, which
    // is right for a throwaway profile but would erase saved logins from
    // the persistent RELAY_PROFILE. When persistent, swallow CDP methods
    // that wipe cookies or origin storage and answer with fake success;
    // the device cannot tell, and the profile keeps its sessions.
    // Network.clearBrowserCache is deliberately NOT blocked: clearing
    // cache is harmless and keeps pages fresh. Temp profiles pass
    // everything through unchanged.
    if (this.persistent) {
      let o; try { o = JSON.parse(m); } catch { o = null; }
      if (o && WebEngine.WIPE.has(o.method)) {
        if (o.id !== undefined) this.say(n, JSON.stringify({ id: o.id, result: {} }));
        return;
      }
    }
    if (!p.session) { p.wait.push(m); return; }
    const o = JSON.parse(m); o.sessionId = p.session;
    this.put(JSON.stringify(o));
  }
  add(n) {
    this.pages.push({ n, target: '', session: '', wait: [] });
    if (this.up) this.give(n);
  }
  give(n) {
    if (this.first) { const t = this.first; this.first = null; this.attach(n, t); }
    else this.own(n, 3, 'Target.createTarget', { url: 'about:blank', newWindow: true });
  }
  attach(n, t) {
    const p = this.page(n); if (p) p.target = t;
    this.own(n, 4, 'Target.attachToTarget', { targetId: t, flatten: true });
  }
  shut(n) {
    const i = this.pages.findIndex(p => p.n === n);
    if (i < 0) return;
    const [p] = this.pages.splice(i, 1);
    if (!this.pages.length && p.session) {
      this.own(0, 1, 'Target.detachFromTarget', { sessionId: p.session });
      this.own(0, 1, 'Target.createTarget', { url: 'about:blank', newWindow: true });
    }
    if (p.target) this.own(0, 1, 'Target.closeTarget', { targetId: p.target });
  }
  start(scale) {
    const persistent = profileDir && !profileInUse;
    if (profileDir && !persistent) console.log('relay: profile busy, this engine uses a temp profile');
    if (persistent) profileInUse = true;
    this.persistent = persistent;
    const dir = persistent ? profileDir : mkdtempSync(join(tmpdir(), 'tinydroid-web-'));
    const args = ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
      '--in-process-gpu', '--disable-gpu', '--renderer-process-limit=1', '--enable-low-end-device-mode',
      '--disable-extensions', '--disable-default-apps', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--metrics-recording-only', '--no-pings', '--disk-cache-size=1048576', '--media-cache-size=1048576',
      '--hide-scrollbars', '--overscroll-history-navigation=0', '--allow-pre-commit-input', '--password-store=basic',
      '--use-mock-keychain', '--disable-notifications', '--no-sandbox',
      '--disable-features=BackForwardCache,OverscrollHistoryNavigation,SpareRendererForSitePerProcess,Translate,OptimizationHints,MediaRouter,AutofillServerCommunication,AudioServiceOutOfProcess',
      `--user-data-dir=${dir}`, `--force-device-scale-factor=${scale || 1}`,
      `--proxy-server=http://127.0.0.1:${webProxyPort}`, 'about:blank'];
    // Only where the relay's own egress intercepts TLS with a private CA
    // (Muse's container): never on a home connection.
    if (process.env.RELAY_WEB_INSECURE === '1') args.push('--ignore-certificate-errors');
    this.proc = spawn(chromeExe, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', d => process.stderr.write(`web: ${d}`));
    this.proc.stdio[4].on('data', d => this.feed(d));
    this.proc.on('exit', () => {
      if (this.persistent) { profileInUse = false; this.persistent = false; }
      if (!this.gone) { this.gone = true; this.say(0, '{"method":"Tinydroid.gone","params":{}}'); }
    });
    this.own(0, 0, 'Browser.getVersion', {});
    this.own(0, 1, 'Target.setDiscoverTargets', { discover: true });
    this.own(0, 2, 'Target.getTargets', {});
  }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const e = this.buf.indexOf(0);
      if (e < 0) return;
      const m = this.buf.subarray(0, e).toString();
      this.buf = this.buf.subarray(e + 1);
      this.sort(m);
    }
  }
  sort(m) {
    let o; try { o = JSON.parse(m); } catch { return; }
    if (o.id !== undefined) {
      const i = this.made.findIndex(x => x[0] === o.id);
      if (i >= 0) { const [, n, step] = this.made.splice(i, 1)[0]; return this.done(n, step, o); }
    }
    if (o.sessionId) {
      const p = this.pages.find(p => p.session === o.sessionId);
      if (p) this.say(p.n, m);
      return;
    }
    if (o.method === 'Target.targetCreated' && o.params?.targetInfo?.openerId && o.params.targetInfo.type === 'page') {
      this.own(0, 1, 'Target.closeTarget', { targetId: o.params.targetInfo.targetId });
    }
  }
  done(n, step, o) {
    if (step === 0) this.version = (o.result?.product || '').split('/')[1] || '';
    else if (step === 2) {
      const t = (o.result?.targetInfos || []).find(t => t.type === 'page');
      this.first = t?.targetId || null;
      this.up = true;
      for (const p of [...this.pages]) this.give(p.n);
    } else if (step === 3) {
      if (o.result?.targetId) this.attach(n, o.result.targetId);
    } else if (step === 4) {
      const p = this.page(n);
      if (!p || !o.result?.sessionId) return;
      p.session = o.result.sessionId;
      const w = p.wait; p.wait = [];
      for (const m of w) this.send(n, m);
      this.say(n, JSON.stringify({ method: 'Tinydroid.ready', params: { version: this.version } }));
    }
  }
  tell(cmd) {
    const [k, v = ''] = cmd.split(/ (.*)/s).filter(x => x !== undefined);
    const [ns, m = ''] = v.split(/ (.*)/s).filter(x => x !== undefined);
    const n = +ns || 0;
    if (k === 'there') return !!chromeExe;
    if (!chromeExe) return false;
    if (k === 'open') { if (!this.proc) this.start(ns); return true; }
    if (k === 'page') { this.add(n); return true; }
    if (k === 'send') { this.send(n, m); return true; }
    if (k === 'shut') { this.shut(n); return true; }
    if (k === 'quit') { this.own(0, 1, 'Browser.close', {}); this.proc?.kill(); this.proc = null; return true; }
    return false;
  }
}
