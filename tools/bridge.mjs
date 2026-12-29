// bridge.mjs: reverse bridge so a Tinydroid demo page anywhere can reach
// a relay that cannot accept inbound connections (Muse's container).
//
//   demo page --wss--> cloudflared (phone) --> bridge phone mode (Termux)
//     <-- one agent WebSocket, dialed OUT by Muse through its tunnel
//         proxy to the phone's tailnet address --
//   bridge agent mode (Muse) --> relay on 127.0.0.1 (token checked there)
//
// Phone mode:  BRIDGE_TOKEN=<secret> BRIDGE_BIND=<tailnet ip> \
//              node tools/bridge.mjs phone [port]        (default 8917)
// Agent mode:  BRIDGE_TOKEN=<secret> BRIDGE_CONNECT=<tailnet ip>:8917 \
//              BRIDGE_VIA=http://tunnel:3130 RELAY_LOCAL=127.0.0.1:8917 \
//              node tools/bridge.mjs agent
//
// Fail closed: no BRIDGE_TOKEN, no start. Exactly one agent may attach,
// with the token (constant-time compare); demo connections are refused
// while no agent is attached. The bridge itself grants nothing: every
// demo connection still has to present the relay token, which only the
// relay checks. Tokens come from the environment and are never logged.
//
// Multiplexing: demo messages travel over the agent link as JSON text
// frames {t:"open"|"msg"|"close", id, path?, op?, data?} with payloads
// base64-encoded, so binary relay frames survive untouched.
import { createServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const mode = process.argv[2];
const token = process.env.BRIDGE_TOKEN || '';
if (!token || (mode !== 'phone' && mode !== 'agent')) {
  console.error('bridge: usage BRIDGE_TOKEN=<secret> node tools/bridge.mjs phone|agent (fail closed)');
  process.exit(2);
}
const MAX_DEMO = 64;
const MAX_FRAME = 8 * 1024 * 1024;

// ---- minimal WebSocket framing (both roles, no dependencies) ----
function frame(op, payload, mask) {
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | op, n]);
  else if (n < 65536) head = Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= key[i & 3];
  return Buffer.concat([head, key, body]);
}

// Parses frames from a socket; calls onMessage(op, payload) for whole
// (reassembled) data messages, answers pings itself.
class Ws {
  constructor(sock, { maskSend, onMessage, onClose }) {
    this.sock = sock; this.maskSend = maskSend;
    this.onMessage = onMessage; this.onClose = onClose;
    this.buf = Buffer.alloc(0); this.frag = []; this.fragOp = 0; this.dead = false;
    sock.on('data', d => this.feed(d));
    sock.on('error', () => this.close());
    sock.on('close', () => this.close());
  }
  send(op, payload) { if (!this.dead) try { this.sock.write(frame(op, payload, this.maskSend)); } catch { this.close(); } }
  text(s) { this.send(1, Buffer.from(s)); }
  close() {
    if (this.dead) return; this.dead = true;
    try { this.sock.destroy(); } catch {}
    this.onClose?.();
  }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 15, masked = b[1] & 0x80;
      let len = b[1] & 127, at = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); at = 10; }
      if (len > MAX_FRAME) return this.close();
      const mask = masked ? b.subarray(at, at + 4) : null;
      if (masked) at += 4;
      if (b.length < at + len) return;
      let payload = Buffer.from(b.subarray(at, at + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(at + len);
      if (op === 8) return this.close();
      if (op === 9) { this.send(10, payload); continue; }
      if (op === 10) continue;
      if (op !== 0) this.fragOp = op;
      this.frag.push(payload);
      if (!fin) continue;
      const whole = Buffer.concat(this.frag); this.frag = [];
      this.onMessage(this.fragOp, whole);
    }
  }
}

const tokenOk = given => {
  const g = Buffer.from(given || ''), w = Buffer.from(token);
  return g.length === w.length && timingSafeEqual(g, w);
};
const acceptKey = key => createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

// ---- phone mode ----
if (mode === 'phone') {
  const port = +(process.argv[3] || process.env.BRIDGE_PORT || 8917);
  const bind = process.env.BRIDGE_BIND || '127.0.0.1';
  let agent = null, nextId = 1;
  const demos = new Map(); // id -> Ws
  const toAgent = o => agent?.text(JSON.stringify(o));

  const server = createServer((req, res) => { res.writeHead(426); res.end('websocket only\n'); });
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://bridge');
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const isAgent = url.pathname === '/agent';
    if (isAgent && (!tokenOk(url.searchParams.get('token')) || agent)) {
      console.log('bridge: agent refused (bad token or one already attached)');
      return socket.destroy();
    }
    if (!isAgent && (!agent || demos.size >= MAX_DEMO)) {
      console.log('bridge: demo refused (no agent attached)');
      return socket.destroy();
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
    if (isAgent) {
      agent = new Ws(socket, {
        maskSend: false,
        onMessage: (op, payload) => {
          let m; try { m = JSON.parse(payload.toString()); } catch { return; }
          const demo = demos.get(m.id);
          if (!demo) return;
          if (m.t === 'msg') demo.send(m.op === 1 ? 1 : 2, Buffer.from(m.data || '', 'base64'));
          else if (m.t === 'close') demo.close();
        },
        onClose: () => {
          console.log('bridge: agent detached');
          agent = null;
          for (const d of [...demos.values()]) d.close();
          demos.clear();
        },
      });
      console.log('bridge: agent attached');
    } else {
      const id = nextId++;
      const demo = new Ws(socket, {
        maskSend: false,
        onMessage: (op, payload) => toAgent({ t: 'msg', id, op, data: payload.toString('base64') }),
        onClose: () => { if (demos.delete(id)) toAgent({ t: 'close', id }); },
      });
      demos.set(id, demo);
      toAgent({ t: 'open', id, path: req.url });
    }
  });
  server.listen(port, bind, () => console.log(`bridge: phone mode ws://${bind}:${port} (agent token required)`));
}

// ---- agent mode ----
// Dials the phone bridge (through BRIDGE_VIA CONNECT proxy when set, e.g.
// Muse's tunnel proxy), then mirrors each demo connection onto the local
// relay as an ordinary WebSocket client, path and all, so the relay sees
// exactly what the demo page sent (?token=...&mode=web included).
if (mode === 'agent') {
  const target = process.env.BRIDGE_CONNECT || '';
  const relayLocal = process.env.RELAY_LOCAL || '127.0.0.1:8917';
  const via = process.env.BRIDGE_VIA || '';
  if (!/^[\w.-]+:\d+$/.test(target) || !/^[\w.-]+:\d+$/.test(relayLocal)) {
    console.error('bridge: BRIDGE_CONNECT and RELAY_LOCAL must be host:port (fail closed)');
    process.exit(2);
  }
  let viaUrl = null;
  if (via) {
    try { viaUrl = new URL(via); if (viaUrl.protocol !== 'http:') throw 0; }
    catch { console.error('bridge: BRIDGE_VIA must be an http:// proxy URL (fail closed)'); process.exit(2); }
  }

  // Open TCP to host:port, via the CONNECT proxy when configured.
  function dial(host, port, done) {
    if (!viaUrl) {
      const s = tcpConnect(port, host);
      s.once('connect', () => done(null, s, Buffer.alloc(0)));
      s.once('error', e => done(e));
      return;
    }
    const s = tcpConnect(+viaUrl.port || 3128, viaUrl.hostname);
    let head = Buffer.alloc(0), settled = false;
    const fail = e => { if (!settled) { settled = true; s.destroy(); done(e); } };
    s.setTimeout(30000, () => fail(new Error('proxy timeout')));
    s.once('connect', () => {
      const auth = viaUrl.username
        ? `Proxy-Authorization: Basic ${Buffer.from(decodeURIComponent(viaUrl.username) + ':' + decodeURIComponent(viaUrl.password)).toString('base64')}\r\n` : '';
      s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    });
    s.on('data', function onData(d) {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) { if (head.length > 8192) fail(new Error('proxy answer too large')); return; }
      if (!/^HTTP\/1\.[01] 200/.test(head.toString('latin1', 0, end))) return fail(new Error('proxy refused'));
      settled = true; s.setTimeout(0);
      s.removeListener('data', onData);
      done(null, s, head.subarray(end + 4));
    });
    s.once('error', fail);
    s.once('close', () => fail(new Error('proxy closed')));
  }

  // WebSocket client handshake over an open socket; rest = bytes already read.
  function wsClient(sock, rest, hostHeader, path, handlers) {
    const key = randomBytes(16).toString('base64');
    sock.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    let head = Buffer.alloc(0), done = false;
    const onData = d => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) { if (head.length > 8192) { sock.destroy(); handlers.onClose(); } return; }
      sock.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 101/.test(head.toString('latin1', 0, end))) {
        sock.destroy(); return handlers.onClose();
      }
      done = true;
      const ws = new Ws(sock, { maskSend: true, ...handlers });
      handlers.onOpen?.(ws);
      const extra = Buffer.concat([rest, head.subarray(end + 4)]);
      if (extra.length) ws.feed(extra);
    };
    sock.on('data', onData);
    sock.once('error', () => { if (!done) handlers.onClose(); });
    sock.once('close', () => { if (!done) handlers.onClose(); });
  }

  function run() {
    const [host, port] = target.split(/:(?=\d+$)/);
    dial(host, +port, (e, sock, rest) => {
      if (e) { console.log(`bridge: cannot reach phone (${e.message}); retry in 5s`); return setTimeout(run, 5000); }
      const relays = new Map(); // id -> {ws, queue}
      let link = null;
      const toPhone = o => link?.text(JSON.stringify(o));
      wsClient(sock, rest, target, `/agent?token=${encodeURIComponent(token)}`, {
        onOpen: ws => { link = ws; console.log('bridge: agent attached to phone'); },
        onMessage: (op, payload) => {
          let m; try { m = JSON.parse(payload.toString()); } catch { return; }
          if (m.t === 'open') {
            const entry = { ws: null, queue: [] };
            relays.set(m.id, entry);
            const [rh, rp] = relayLocal.split(/:(?=\d+$)/);
            dialRelay(rh, +rp, m.path || '/', {
              onOpen: ws => { entry.ws = ws; for (const q of entry.queue) ws.send(q[0], q[1]); entry.queue = []; },
              onMessage: (rop, rpayload) => toPhone({ t: 'msg', id: m.id, op: rop, data: rpayload.toString('base64') }),
              onClose: () => { if (relays.delete(m.id)) toPhone({ t: 'close', id: m.id }); },
            });
          } else if (m.t === 'msg') {
            const entry = relays.get(m.id);
            if (!entry) return;
            const data = Buffer.from(m.data || '', 'base64');
            if (entry.ws) entry.ws.send(m.op === 1 ? 1 : 2, data);
            else entry.queue.push([m.op === 1 ? 1 : 2, data]);
          } else if (m.t === 'close') {
            relays.get(m.id)?.ws?.close();
            relays.delete(m.id);
          }
        },
        onClose: () => {
          console.log('bridge: phone link closed; retry in 5s');
          for (const r of relays.values()) r.ws?.close();
          relays.clear();
          setTimeout(run, 5000);
        },
      });
    });
  }
  // The local relay is on loopback: dial it directly, never via the proxy.
  function dialRelay(host, port, path, handlers) {
    const s = tcpConnect(port, host);
    s.once('connect', () => wsClient(s, Buffer.alloc(0), relayLocal, path, handlers));
    s.once('error', () => handlers.onClose());
  }
  run();
}
