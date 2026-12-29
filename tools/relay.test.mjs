// Tests for relay.mjs upstream chaining: two mock CONNECT proxies prove
// the CONNECT order and that each hop receives only its own credentials.
// Run: node --test tools/relay.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const relayPath = join(dirname(fileURLToPath(import.meta.url)), 'relay.mjs');
const basic = s => 'Basic ' + Buffer.from(s).toString('base64');

// A mock CONNECT proxy: records authority + Proxy-Authorization, checks
// the credentials it was given, then pipes to `next` (a port) or, when
// next is null, to the echo server whatever authority was asked for.
function mockProxy(name, wantAuth, next, log) {
  const server = createServer(sock => {
    let buf = Buffer.alloc(0);
    sock.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.removeListener('data', onData);
      const head = buf.toString('latin1', 0, end);
      const authority = head.split(' ')[1];
      const auth = /proxy-authorization:\s*(.+)/i.exec(head)?.[1]?.trim() || '';
      log.push({ name, authority, auth });
      if (auth !== wantAuth) { sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
      const upstream = connect(next, '127.0.0.1', () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.subarray(end + 4);
        if (rest.length) upstream.write(rest);
        sock.pipe(upstream); upstream.pipe(sock);
      });
      upstream.on('error', () => sock.destroy());
    });
  });
  return new Promise(res => server.listen(0, '127.0.0.1', () => res({ server, port: server.address().port })));
}

function startRelay(port, upstream) {
  const proc = spawn(process.execPath, [relayPath, String(port)], {
    env: { ...process.env, RELAY_TOKEN: 'test-token', RELAY_UPSTREAM: upstream, RELAY_CHROME: '/bin/true', https_proxy: '', HTTPS_PROXY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', d => out += d);
  proc.stderr.on('data', d => out += d);
  return { proc, out: () => out };
}

const waitFor = async (fn, what) => {
  for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('timed out waiting for ' + what);
};

test('chain: tunnel hop then phone hop, per-hop auth, app socket and web proxy', async t => {
  const echo = createServer(s => s.pipe(s));
  await new Promise(r => echo.listen(0, '127.0.0.1', r));
  const log = [];
  const phone = await mockProxy('phone', basic('user2:p@ss'), echo.address().port, log);
  const tunnel = await mockProxy('tunnel', basic('user1:pass1'), phone.port, log);
  t.after(() => { echo.close(); phone.server.close(); tunnel.server.close(); });

  const upstream = `http://user1:pass1@127.0.0.1:${tunnel.port},http://user2:p%40ss@127.0.0.1:${phone.port}`;
  const relay = startRelay(18917, upstream);
  t.after(() => relay.proc.kill());
  await waitFor(() => relay.out().includes('ws://127.0.0.1:18917'), 'relay start');

  // App socket path (WebSocket).
  const ws = new WebSocket('ws://127.0.0.1:18917/?token=test-token');
  ws.binaryType = 'arraybuffer';
  const messages = [];
  ws.onmessage = e => messages.push(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ host: 'example.com', port: 443 }));
  await waitFor(() => messages.includes('{"ok":true}'), 'chain ok');
  ws.send(Buffer.from('hello chain'));
  await waitFor(() => messages.includes('hello chain'), 'echo through chain');
  ws.close();

  assert.deepEqual(log, [
    { name: 'tunnel', authority: `127.0.0.1:${phone.port}`, auth: basic('user1:pass1') },
    { name: 'phone', authority: 'example.com:443', auth: basic('user2:p@ss') },
  ]);

  // Web engine proxy path (loopback CONNECT proxy on relay port + 1).
  log.length = 0;
  const answer = await new Promise((res, rej) => {
    const s = connect(18918, '127.0.0.1', () => s.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'));
    let buf = '';
    s.on('data', d => {
      buf += d;
      if (buf.includes('\r\n\r\n') && !s.wrote) { s.wrote = true; s.write('web echo'); }
      if (buf.includes('web echo')) { s.destroy(); res(buf); }
    });
    s.on('error', rej);
    setTimeout(() => rej(new Error('web proxy timeout: ' + buf)), 5000);
  });
  assert.match(answer, /^HTTP\/1\.1 200/);
  assert.deepEqual(log.map(x => x.name), ['tunnel', 'phone']);
  assert.ok(!relay.out().includes('pass1') && !relay.out().includes('p@ss'), 'credentials must not be logged');
});

test('wrong phone credentials are refused, not bypassed', async t => {
  const echo = createServer(s => s.pipe(s));
  await new Promise(r => echo.listen(0, '127.0.0.1', r));
  const log = [];
  const phone = await mockProxy('phone', basic('user2:right'), echo.address().port, log);
  const tunnel = await mockProxy('tunnel', '', phone.port, log);
  t.after(() => { echo.close(); phone.server.close(); tunnel.server.close(); });

  const relay = startRelay(18927, `http://127.0.0.1:${tunnel.port},http://user2:wrong@127.0.0.1:${phone.port}`);
  t.after(() => relay.proc.kill());
  await waitFor(() => relay.out().includes('ws://127.0.0.1:18927'), 'relay start');

  const ws = new WebSocket('ws://127.0.0.1:18927/?token=test-token');
  const messages = [];
  ws.onmessage = e => messages.push(String(e.data));
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ host: 'example.com', port: 443 }));
  await waitFor(() => messages.some(m => m.includes('error')), 'refusal');
  ws.close();
  assert.ok(!messages.includes('{"ok":true}'));
  assert.ok(!relay.out().includes('wrong'), 'credentials must not be logged');
});

test('malformed upstream refuses to start', async () => {
  const relay = startRelay(18937, 'socks5://127.0.0.1:1080');
  const code = await new Promise(res => relay.proc.on('exit', res));
  assert.equal(code, 2);
});

// Fake Chrome for the WebEngine pipe: answers the relay's own CDP calls,
// logs every method it receives, echoes success for the rest.
const FAKE_CHROME = `#!/usr/bin/env node
import { createReadStream, createWriteStream, appendFileSync } from 'node:fs';
const inp = createReadStream(null, { fd: 3 });
const out = createWriteStream(null, { fd: 4 });
let buf = Buffer.alloc(0);
inp.on('data', d => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const e = buf.indexOf(0);
    if (e < 0) return;
    const m = buf.subarray(0, e).toString(); buf = buf.subarray(e + 1);
    let o; try { o = JSON.parse(m); } catch { continue; }
    if (process.env.FAKE_CHROME_LOG) appendFileSync(process.env.FAKE_CHROME_LOG, o.method + '\\n');
    let result = {};
    if (o.method === 'Browser.getVersion') result = { product: 'Chrome/999' };
    else if (o.method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'T1' }] };
    else if (o.method === 'Target.attachToTarget') result = { sessionId: 'S1' };
    if (o.id !== undefined) out.write(JSON.stringify({ id: o.id, sessionId: o.sessionId, result }) + '\\0');
  }
});
`;

async function wipeScenario(t, port, persistent) {
  const { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'relay-wipe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'fake-chrome.mjs');
  writeFileSync(fake, FAKE_CHROME); chmodSync(fake, 0o755);
  const logPath = join(dir, 'methods.log');
  const proc = spawn(process.execPath, [relayPath, String(port)], {
    env: {
      ...process.env, RELAY_TOKEN: 'test-token', RELAY_UPSTREAM: 'direct',
      RELAY_CHROME: fake, FAKE_CHROME_LOG: logPath,
      RELAY_PROFILE: persistent ? join(dir, 'profile') : '',
      https_proxy: '', HTTPS_PROXY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => proc.kill());
  let out = '';
  proc.stdout.on('data', d => out += d); proc.stderr.on('data', d => out += d);
  await waitFor(() => out.includes(`ws://127.0.0.1:${port}`), 'relay start');

  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=test-token&mode=web`);
  const replies = [];
  ws.onmessage = e => { try { replies.push(JSON.parse(String(e.data))); } catch {} };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send('open 1');
  ws.send('page 1');
  await waitFor(() => replies.some(r => r.msg?.includes('Tinydroid.ready')), 'engine ready');
  const methods = ['Storage.clearCookies', 'Network.clearBrowserCookies',
    'Storage.clearDataForOrigin', 'Network.clearBrowserCache'];
  methods.forEach((method, i) =>
    ws.send(`send 1 ${JSON.stringify({ id: 7 + i, method, params: {} })}`));
  // Every command gets a success reply either way (fake or echoed).
  await waitFor(() => [7, 8, 9, 10].every(id =>
    replies.some(r => { try { const m = JSON.parse(r.msg); return m.id === id && m.result; } catch { return false; } })),
    'all replies');
  ws.close(); proc.kill();
  return readFileSync(logPath, 'utf8').split('\n');
}

test('persistent profile: cookie/storage wipes swallowed, cache clear forwarded', async t => {
  const seen = await wipeScenario(t, 18987, true);
  assert.ok(!seen.includes('Storage.clearCookies'), 'clearCookies must not reach Chrome');
  assert.ok(!seen.includes('Network.clearBrowserCookies'));
  assert.ok(!seen.includes('Storage.clearDataForOrigin'));
  assert.ok(seen.includes('Network.clearBrowserCache'), 'cache clear is harmless, forwarded');
});

test('temp profile: wipes pass through unchanged', async t => {
  const seen = await wipeScenario(t, 18997, false);
  assert.ok(seen.includes('Storage.clearCookies'));
  assert.ok(seen.includes('Network.clearBrowserCookies'));
  assert.ok(seen.includes('Storage.clearDataForOrigin'));
  assert.ok(seen.includes('Network.clearBrowserCache'));
});
