//! The device inside a web page. JavaScript supplies time, random numbers and
//! bytes of files; everything else happens in here, on one thread, in one
//! linear memory.
mod fs;
mod pages;
use tinydroid_core::gfx::geom::IRect;
use tinydroid_core::machine::*;
use tinydroid_core::vm::*;

#[link(wasm_import_module = "env")]
extern "C" {
    fn js_now() -> f64;
    fn js_wall() -> f64;
    fn js_log(prio: i32, p: *const u8, n: usize);
    fn js_random(p: *mut u8, n: usize);
    fn js_event(p: *const u8, n: usize);
    fn js_audio(p: *const i16, n: usize);
    /// w x h pixels for the canvas at x, y; `last` of what changed together
    fn js_show(p: *const u8, x: i32, y: i32, w: i32, h: i32, last: i32);
    /// Synchronous read from a source: packs from 0, apps of the user from 100, the store from 1000.
    fn js_read(src: u32, off: f64, p: *mut u8, n: usize) -> i32;
    fn js_size(src: u32) -> f64;
    fn js_store_new() -> i32;
    fn js_store_write(id: u32, off: f64, p: *const u8, n: usize) -> i32;
    fn js_store_free(id: u32);
    /// Directory of the last checkpoint: its length, or its bytes if there is somewhere to put them.
    fn js_meta(p: *mut u8) -> i32;
    fn js_commit(p: *const u8, n: usize);
    /// These store files are in use, all others can go.
    fn js_keep(p: *const u32, n: usize);
    /// Network through a relay (tools/relay.mjs): a web page has no sockets,
    /// so JavaScript carries each connection over a WebSocket to the relay,
    /// which makes the TCP connection. Without a relay configured there,
    /// js_net_connect fails and the device is offline, as before.
    /// Start connecting socket `h` to `host:port`: 0, or a negative errno.
    fn js_net_connect(h: i32, p: *const u8, n: usize, port: i32) -> i32;
    /// Bytes taken, or a negative errno (EAGAIN when its buffer is full).
    fn js_net_send(h: i32, p: *const u8, n: usize) -> i32;
    /// Bytes read, 0 at the end, or a negative errno (EAGAIN: nothing yet).
    fn js_net_recv(h: i32, p: *mut u8, n: usize, peek: i32) -> i32;
    /// poll bits: 1 readable, 4 writable (connected), 8 error, 16 hung up.
    fn js_net_poll(h: i32) -> i32;
    fn js_net_avail(h: i32) -> i32;
    fn js_net_error(h: i32) -> i32;
    fn js_net_shut(h: i32, how: i32);
    fn js_net_close(h: i32);
    /// WebView engine at the relay (tools/relay.mjs, mode=web): a command
    /// for it, as the native host takes them. 1 if a relay is configured.
    fn js_web(p: *const u8, n: usize) -> i32;
    /// Page number of the next engine message, or -1 if none is waiting.
    fn js_web_said_page() -> i32;
    /// Copy that message into the buffer; its length, or 0 if it does not fit.
    fn js_web_said(p: *mut u8, cap: usize) -> i32;
}
fn log(p: i32, s: &str) { unsafe { js_log(p, s.as_ptr(), s.len()) } }

/// One socket of an app. Names are not resolved here: as with a proxy in
/// the native build (host/src/net.rs), each name gets an address of its own
/// from 198.18.0.0/15 and the relay is asked for the name, so DNS happens
/// where the connection leaves, not in the page.
#[derive(Default)]
struct H { names: Vec<String>, socks: std::collections::HashMap<i32, Sock>, next: i32, count: [u64; 4] }
struct Sock { udp: bool, to: Option<(Vec<u8>, u16)>, started: bool }
/// Linear memory minus what was never touched: parts of mapped files that
/// nobody has read, the card table of address space without a heap, and
/// stacks and buffers as far as nobody has written to them.
fn used() -> u64 { let (all, have) = tinydroid_core::mem::usage(); (core::arch::wasm32::memory_size(0) as u64 * 65536).saturating_sub((all - have) as u64 + tinydroid_core::heap::CARDS as u64 + pages::untouched() as u64) }
impl Host for H {
    // the page shows what is on the canvas when the device has had its turn, so nobody sees half a picture
    fn show(&mut self, all: &IRect, part: &IRect, px: &[u8], _stride: usize, more: bool) { unsafe { js_show(px.as_ptr(), part.l, part.t, part.w(), part.h(), (part.b == all.b && !more) as i32) } }
    fn turned(&mut self, w: i32, h: i32) { event(&format!("turned {w} {h}")) }
    fn listening(&self) -> bool { unsafe { SOUND } }
    fn audio(&mut self, pcm: &[i16]) { unsafe { js_audio(pcm.as_ptr(), pcm.len()) } }
    fn now(&self) -> u64 { (unsafe { js_now() } * 1e6) as u64 + 1_000_000_000 }
    fn wall_ms(&self) -> i64 { unsafe { js_wall() as i64 } }
    fn log(&mut self, p: i32, tag: &str, m: &str) { if p >= unsafe { LEVEL } { log(p, &format!("{tag}: {m}")); } }
    fn random(&mut self, b: &mut [u8]) { unsafe { js_random(b.as_mut_ptr(), b.len()) } }
    fn rss_kb(&self) -> (u64, u64) { let u = used() >> 10; (u, u) }
    // network: through the relay JavaScript knows about, or not at all
    fn resolve(&mut self, h: &str) -> Result<Vec<Vec<u8>>, i32> {
        if h == "localhost" { return Ok(vec![vec![127, 0, 0, 1]]); }
        let i = self.names.iter().position(|n| n == h).unwrap_or_else(|| { self.names.push(h.into()); self.names.len() - 1 }) + 1;
        Ok(vec![vec![198, 18, (i >> 8) as u8, i as u8]])
    }
    fn net_socket(&mut self, _family: i32, ty: i32) -> Result<i32, i32> {
        self.next += 1;
        self.socks.insert(self.next, Sock { udp: ty & 15 == 2, to: None, started: false });
        Ok(self.next)
    }
    fn net_connect(&mut self, h: i32, ip: &[u8], port: u16) -> Result<(), i32> {
        if ip.is_empty() { return Ok(()); } // disconnecting a datagram socket
        let Some(s) = self.socks.get_mut(&h) else { return Err(9) };
        if s.udp { return Err(101); } // datagrams do not go through the relay
        if s.started {
            let e = unsafe { js_net_error(h) };
            if e != 0 { return Err(e); }
            return if unsafe { js_net_poll(h) } & 4 != 0 { Ok(()) } else { Err(115) };
        }
        let host = if ip.len() == 4 && ip[..2] == [198, 18] {
            match self.names.get(((ip[2] as usize) << 8 | ip[3] as usize).wrapping_sub(1)) { Some(n) => n.clone(), None => return Err(101) }
        } else if ip.len() == 4 {
            if ip[0] == 127 || ip == [0, 0, 0, 0] { return Err(111); }
            format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3])
        } else { return Err(101) };
        s.to = Some((ip.to_vec(), port));
        s.started = true;
        let r = unsafe { js_net_connect(h, host.as_ptr(), host.len(), port as i32) };
        if r < 0 { return Err(-r); }
        Err(115)
    }
    fn net_send(&mut self, h: i32, b: &[u8], _to: Option<(&[u8], u16)>) -> Result<usize, i32> {
        if self.socks.get(&h).is_none_or(|s| s.udp || !s.started) { return Err(107); }
        match unsafe { js_net_send(h, b.as_ptr(), b.len()) } {
            n if n >= 0 => { self.count[2] += n as u64; self.count[3] += (n as u64).div_ceil(1400); Ok(n as usize) }
            e => Err(-e),
        }
    }
    fn net_recv(&mut self, h: i32, b: &mut [u8], peek: bool) -> Result<(usize, Option<(Vec<u8>, u16)>), i32> {
        if self.socks.get(&h).is_none_or(|s| s.udp || !s.started) { return Err(107); }
        match unsafe { js_net_recv(h, b.as_mut_ptr(), b.len(), peek as i32) } {
            n if n >= 0 => { self.count[0] += n as u64; self.count[1] += (n as u64).div_ceil(1400); Ok((n as usize, None)) }
            e => Err(-e),
        }
    }
    fn net_avail(&mut self, h: i32) -> usize { unsafe { js_net_avail(h).max(0) as usize } }
    fn net_udp(&mut self, h: i32) -> bool { self.socks.get(&h).is_some_and(|s| s.udp) }
    fn net_name(&mut self, h: i32, peer: bool) -> Option<(Vec<u8>, u16)> {
        if peer { self.socks.get(&h).and_then(|s| s.to.clone()) } else { Some((vec![10, 0, 2, 16], 0)) }
    }
    fn net_shut(&mut self, h: i32, how: i32) { unsafe { js_net_shut(h, how) } }
    fn net_poll(&mut self, h: i32) -> u16 {
        match self.socks.get(&h) { None => 0x20, Some(s) if s.udp || !s.started => 0x14, Some(_) => unsafe { js_net_poll(h) as u16 } }
    }
    fn net_error(&mut self, h: i32) -> i32 { unsafe { js_net_error(h) } }
    fn net_close(&mut self, h: i32) { self.socks.remove(&h); unsafe { js_net_close(h) } }
    fn net_count(&mut self) -> [u64; 4] { self.count }
    // web pages: the relay's Chrome is the engine, as the computer's is natively
    fn web(&mut self, cmd: &str) -> bool { unsafe { js_web(cmd.as_ptr(), cmd.len()) != 0 } }
    fn web_said(&mut self) -> Option<(u32, String)> {
        let page = unsafe { js_web_said_page() };
        if page < 0 { return None; }
        let mut b = vec![0u8; 1 << 20];
        let n = unsafe { js_web_said(b.as_mut_ptr(), b.len()) };
        if n <= 0 { return None; }
        b.truncate(n as usize);
        Some((page as u32, String::from_utf8_lossy(&b).into_owned()))
    }
}
static mut LEVEL: i32 = 4;
static mut SOUND: bool = false;
/// Somebody listens from now on.
#[no_mangle]
pub extern "C" fn sound() { unsafe { SOUND = true } }
static mut M: Option<Machine> = None;
fn m() -> &'static mut Machine { #[allow(static_mut_refs)] unsafe { M.as_mut().unwrap() } }
fn event(s: &str) { unsafe { js_event(s.as_ptr(), s.len()) } }

#[no_mangle]
pub extern "C" fn alloc(n: usize) -> *mut u8 { let mut v = Vec::<u8>::with_capacity(n); let p = v.as_mut_ptr(); std::mem::forget(v); p }
#[no_mangle]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) { drop(Vec::from_raw_parts(p, 0, n)) }
unsafe fn text_arg(p: *mut u8, n: usize) -> String { String::from_utf8_lossy(&Vec::from_raw_parts(p, n, n)).into_owned() }

/// Start the runtime with an app ("path intent", or "" for the home screen).
/// `apps`: what the browser says about languages (the best one first, with commas), the one whose dates it has, the time zone and the hours of a day, and then the APKs of the user: "path source" per line. Returns 0 if it worked.
#[no_mangle]
pub unsafe extern "C" fn boot(w: i32, h: i32, dpi: i32, level: i32, open: *mut u8, on: usize, apps: *mut u8, an: usize) -> i32 {
    let (open, apps) = (text_arg(open, on), text_arg(apps, an));
    LEVEL = level;
    std::panic::set_hook(Box::new(|i| { log(7, &format!("panic: {i}")); event(&format!("panic {i}")); #[allow(static_mut_refs)] if let Some(x) = M.as_mut() { let s = x.vm.stack(); log(7, &s); } }));
    let mut f = match fs::WebFs::new() { Ok(f) => f, Err(e) => { log(7, &e); return 1; } };
    let mut jars = vec![];
    for n in ["tinydroid.dex", "classes.dex", "classes2.dex", "classes3.dex", "classes4.dex", "classes5.dex", "classes6.dex"] {
        if let Some(d) = f.map_system(&format!("/system/framework/{n}")) { jars.push((if n == "tinydroid.dex" { "/system/framework/tinydroid.jar" } else { "/system/framework/framework.jar" }.to_string(), d)); }
    }
    let mut apps = apps.lines();
    let mut c = Config { w, h, dpi, cache: "/data/cache".into(), net: true, ..Default::default() };
    let here: Vec<&str> = apps.next().unwrap_or("").split(' ').collect();
    if let [shown, counts, zone, hours] = here[..] {
        let set = f.map_system("/data/system/prefs").map_or(String::new(), |d| String::from_utf8_lossy(d).into_owned());
        c.here(tinydroid_core::machine::languages(&shown.split(',').map(|s| s.to_string()).collect::<Vec<_>>(), counts), zone.into(), match hours { "24" => Some(true), "12" => Some(false), _ => None }, &set);
    }
    for l in apps { if let Some((p, i)) = l.rsplit_once(' ') { f.bind(p, i.parse().unwrap_or(0)); } }
    let mut x = match Machine::new(Box::new(H::default()), Box::new(f), &jars, &c) { Ok(x) => x, Err(e) => { log(7, &e); return 2; } };
    if let Err(e) = x.open(&open) { log(7, &e); return 3; }
    M = Some(x);
    0
}
/// Run for up to `ms`; returns the milliseconds until there is something to do.
#[no_mangle]
pub extern "C" fn step(ms: f64) -> f64 {
    let d = m().step((ms * 1e6) as u64);
    for e in m().events() { event(&match e { Event::Home => "home".into(), Event::Open(s) => format!("open {s}"), Event::Keyboard(b) => format!("keyboard {}", b as i32), Event::Drawn(s) => format!("drawn {s}"), Event::Idle(s) => format!("idle {s}"), Event::Crash(s) => format!("crash {s}"), Event::Other(s) => s }); }
    if let Some(c) = m().vm.exit_code { event(&format!("exit {c}")); return -1.; }
    if d == u64::MAX { 1e9 } else { d as f64 / 1e6 }
}
#[no_mangle]
pub extern "C" fn touch(a: i32, x: f32, y: f32) { m().touch(a, x, y) }
#[no_mangle]
pub extern "C" fn wheel(x: f32, y: f32, dx: f32, dy: f32, notch: i32) { m().wheel(x, y, dx, dy, notch != 0) }
#[no_mangle]
pub extern "C" fn key(a: i32, code: i32, meta: i32) { m().key(a, code, meta) }
#[no_mangle]
pub unsafe extern "C" fn text(p: *mut u8, n: usize) { let s = text_arg(p, n); m().text(&s) }
/// What an input method is working on
#[no_mangle]
pub unsafe extern "C" fn compose(p: *mut u8, n: usize) { let s = text_arg(p, n); m().compose(&s) }
/// Write everything that would be lost to the store.
#[no_mangle]
pub extern "C" fn save() { m().vm.ext.files.fs.sync() }
#[no_mangle]
pub extern "C" fn gc() { m().vm.gc(true); }
/// What to write to the log besides messages, for debugging.
#[no_mangle]
pub extern "C" fn trace(flags: u32) { m().vm.trace = flags; }
static mut STATS: [f64; 8] = [0.; 8];
/// [memory in use, linear memory, mapped files, of which read, java heap, classes, instructions, threads]
#[no_mangle]
pub extern "C" fn stats() -> *const f64 {
    let (all, have) = tinydroid_core::mem::usage();
    unsafe { pages::scan(24 << 20); }
    let v = &m().vm;
    #[allow(static_mut_refs)]
    unsafe { STATS = [used() as f64, core::arch::wasm32::memory_size(0) as f64 * 65536., all as f64, have as f64, v.heap.used_bytes() as f64, v.nloaded as f64, v.insns as f64, v.threads.iter().flatten().count() as f64]; STATS.as_ptr() }
}
