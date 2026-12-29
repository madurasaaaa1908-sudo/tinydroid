// Tests for bridge.mjs + relay profile: demo client -> phone bridge ->
// agent -> relay -> mock upstream echo, plus fail-closed checks.
// Run: node --test tools/bridge.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const waitFor = async (fn, what) => {
  for (let i = 0; i < 120; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('timed out waiting for ' + what);
};
function run(file, args, env) {
  const proc = spawn(process.execPath, [join(here, file), ...args], {
    env: { ...process.env, https_proxy: '', HTTPS_PROXY: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', d => out += d);
  proc.stderr.on('data', d => out += d);
  return { proc, out: () => out };
}

test('bridge carries a demo connection to the relay and back; wrong tokens refused', async t => {
  const echo = createServer(s => s.pipe(s));
  await new Promise(r => echo.listen(0, '127.0.0.1', r));
  // Mock CONNECT proxy standing in for the upstream chain.
  const proxy = createServer(sock => {
    let buf = Buffer.alloc(0);
    sock.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.removeListener('data', onData);
      const up = connect(echo.address().port, '127.0.0.1', () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.subarray(end + 4);
        if (rest.length) up.write(rest);
        sock.pipe(up); up.pipe(sock);
      });
      up.on('error', () => sock.destroy());
    });
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { echo.close(); proxy.close(); });

  const profile = join(mkdtempSync(join(tmpdir(), 'bridge-test-')), 'profile');
  const relay = run('relay.mjs', ['18947'], {
    RELAY_TOKEN: 'relay-secret', RELAY_CHROME: '/bin/true', RELAY_PROFILE: profile,
    RELAY_UPSTREAM: `http://127.0.0.1:${proxy.address().port}`,
  });
  const phone = run('bridge.mjs', ['phone', '18957'], { BRIDGE_TOKEN: 'bridge-secret' });
  t.after(() => { relay.proc.kill(); phone.proc.kill(); });
  await waitFor(() => relay.out().includes('ws://127.0.0.1:18947'), 'relay start');
  await waitFor(() => phone.out().includes('phone mode'), 'phone bridge start');
  assert.ok(existsSync(profile), 'RELAY_PROFILE dir created');
  assert.equal(statSync(profile).mode & 0o777, 0o700, 'profile dir is private');

  // Demo before agent attaches: refused.
  await assert.rejects(new Promise((res, rej) => {
    const ws = new WebSocket('ws://127.0.0.1:18957/?token=relay-secret');
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('refused as expected'));
  }), /refused/);

  // Agent with the wrong bridge token: never attaches.
  const badAgent = run('bridge.mjs', ['agent'], {
    BRIDGE_TOKEN: 'wrong', BRIDGE_CONNECT: '127.0.0.1:18957', RELAY_LOCAL: '127.0.0.1:18947',
  });
  t.after(() => badAgent.proc.kill());
  await waitFor(() => phone.out().includes('agent refused'), 'wrong-token agent refused');
  badAgent.proc.kill();

  const agent = run('bridge.mjs', ['agent'], {
    BRIDGE_TOKEN: 'bridge-secret', BRIDGE_CONNECT: '127.0.0.1:18957', RELAY_LOCAL: '127.0.0.1:18947',
  });
  t.after(() => agent.proc.kill());
  await waitFor(() => agent.out().includes('agent attached'), 'agent attach');

  // Two demo connections at once (multiplexing), one text ask + binary echo.
  async function demoRoundTrip(payload) {
    const ws = new WebSocket('ws://127.0.0.1:18957/?token=relay-secret');
    ws.binaryType = 'arraybuffer';
    const messages = [];
    ws.onmessage = e => messages.push(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.send(JSON.stringify({ host: 'example.com', port: 443 }));
    await waitFor(() => messages.includes('{"ok":true}'), 'relay ok through bridge');
    ws.send(Buffer.from(payload));
    await waitFor(() => messages.includes(payload), 'echo through bridge');
    ws.close();
  }
  await Promise.all([demoRoundTrip('hello bridge one'), demoRoundTrip('hello bridge two')]);

  // Wrong relay token through the bridge: relay refuses, no ok.
  const ws = new WebSocket('ws://127.0.0.1:18957/?token=nope');
  const got = [];
  ws.onmessage = e => got.push(String(e.data));
  await new Promise(res => { ws.onopen = res; ws.onerror = res; });
  try { ws.send(JSON.stringify({ host: 'example.com', port: 443 })); } catch {}
  await new Promise(r => setTimeout(r, 500));
  assert.ok(!got.includes('{"ok":true}'), 'wrong relay token must not connect');
  ws.close();

  assert.ok(!phone.out().includes('bridge-secret') && !agent.out().includes('bridge-secret'), 'bridge token not logged');
  assert.ok(!relay.out().includes('relay-secret'), 'relay token not logged');
});

test('agent dials the phone through a CONNECT proxy (tunnel route)', async t => {
  const seen = [];
  const proxy = createServer(sock => {
    let buf = Buffer.alloc(0);
    sock.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.removeListener('data', onData);
      seen.push(buf.toString('latin1', 0, end).split('\r\n')[0]);
      const up = connect(18977, '127.0.0.1', () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.subarray(end + 4);
        if (rest.length) up.write(rest);
        sock.pipe(up); up.pipe(sock);
      });
      up.on('error', () => sock.destroy());
    });
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const phone = run('bridge.mjs', ['phone', '18977'], { BRIDGE_TOKEN: 'bridge-secret' });
  t.after(() => phone.proc.kill());
  await waitFor(() => phone.out().includes('phone mode'), 'phone bridge start');
  const agent = run('bridge.mjs', ['agent'], {
    BRIDGE_TOKEN: 'bridge-secret', BRIDGE_CONNECT: '100.97.140.10:18977',
    BRIDGE_VIA: `http://127.0.0.1:${proxy.address().port}`, RELAY_LOCAL: '127.0.0.1:18947',
  });
  t.after(() => agent.proc.kill());
  await waitFor(() => agent.out().includes('agent attached'), 'agent attach via proxy');
  assert.deepEqual(seen, ['CONNECT 100.97.140.10:18977 HTTP/1.1']);
});

test('bridge refuses to start without a token', async () => {
  const p = run('bridge.mjs', ['phone', '18967'], { BRIDGE_TOKEN: '' });
  assert.equal(await new Promise(res => p.proc.on('exit', res)), 2);
});
