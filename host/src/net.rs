//! Sockets of the machine we run on. Nothing here ever blocks: a call that
//! cannot finish answers EAGAIN or EINPROGRESS and the green thread tries again.
use crate::os::sock::{self, Sock};
use tinydroid_core::vfs::{v4, WLAN};
use std::collections::{HashMap, VecDeque};

const EAGAIN: i32 = 11;
const EINPROGRESS: i32 = 115;
#[derive(PartialEq, Clone, Copy, Debug)]
enum St { New, Connecting, Asking(usize), Open, Dead(i32) }
struct S { fd: Sock, udp: bool, st: St, to: (Vec<u8>, u16), req: Vec<u8>, /* further CONNECT requests, one per proxy in a chain after the first */ reqs: VecDeque<Vec<u8>>, ans: Vec<u8>, /* datagrams: its address within the device, may others have it too, and what came from there */ at: Option<At>, share: bool, mail: VecDeque<(At, Vec<u8>)>, /* and the socket of the computer is connected, too */ out: bool }
type At = ([u8; 4], u16);
/// Datagrams that nobody fetches are lost, as with a kernel that has no room for more
const ROOM: usize = 212_992;
/// The computer, as it is called in the emulator of Android Studio: apps under development have this address of their server in their settings. 127.0.0.1 is the
/// device itself, and nothing of the computer can be reached there (`adb reverse` makes an exception: tinydroid_core::adb).
const COMPUTER: [u8; 4] = [10, 0, 2, 2];
/// A name server that runs on the computer, which most Linux systems have. Its own address begins with 127, too, so it gets the one of the name server in that emulator.
const NAMES: [u8; 4] = [10, 0, 2, 3];
/// Where that is on the network of the computer, and how somebody is called who comes from there. `asks`: that name server
fn outside(ip: [u8; 4], asks: Option<[u8; 4]>) -> [u8; 4] { match ip { COMPUTER => [127, 0, 0, 1], NAMES => asks.unwrap_or(ip), _ => ip } }
fn inside(from: At, asks: Option<[u8; 4]>) -> [u8; 4] { if from.0[0] != 127 { from.0 } else if from.1 == 53 && asks == Some(from.0) { NAMES } else { COMPUTER } }
/// Is that an address of the device itself?
fn here(ip: [u8; 4]) -> bool { ip[0] == 127 || ip == [0; 4] || ip == WLAN }
type Answers = std::sync::Arc<std::sync::Mutex<HashMap<String, Option<Vec<Vec<u8>>>>>>;
/// An HTTP proxy, as `--proxy` names it: `http://host:port`, or with a name and a password
/// for the proxy itself, `http://user:pass@host:port`. The password is kept only as the
/// `Proxy-Authorization` value that goes to that proxy; it is never printed or logged.
#[derive(Clone, PartialEq)]
pub struct Proxy { pub host: String, pub port: u16, auth: Option<String> }
impl std::fmt::Debug for Proxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "Proxy {{ host: {:?}, port: {}, auth: {} }}", self.host, self.port, if self.auth.is_some() { "Some(<redacted>)" } else { "None" }) }
}
fn hex(b: u8) -> Option<u8> { match b { b'0'..=b'9' => Some(b - b'0'), b'a'..=b'f' => Some(b - b'a' + 10), b'A'..=b'F' => Some(b - b'A' + 10), _ => None } }
/// Percent-decoding for the user name and password in a proxy address, as a URL writes them.
fn unescape(s: &str) -> Option<Vec<u8>> {
    let (b, mut v, mut i) = (s.as_bytes(), Vec::with_capacity(s.len()), 0);
    while i < b.len() {
        if b[i] == b'%' { v.push(hex(*b.get(i + 1)?)? << 4 | hex(*b.get(i + 2)?)?); i += 3; } else { v.push(b[i]); i += 1; }
    }
    Some(v)
}
fn base64(b: &[u8]) -> String {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for (i, sh) in [18, 12, 6, 0].into_iter().enumerate() { s.push(if i <= c.len() { A[(n >> sh) as usize & 63] as char } else { '=' }); }
    }
    s
}
/// Read a proxy address. None for anything that is not an HTTP proxy with a host and a port:
/// another scheme (https, socks5, ...) is refused rather than silently gone around, so that
/// a mistyped proxy never means the apps reach the network directly instead.
pub fn parse_proxy(p: &str) -> Option<Proxy> {
    let p = p.trim().trim_end_matches('/');
    let p = match p.split_once("://") { Some(("http", rest)) => rest, Some(_) => return None, None => p };
    if p.is_empty() || p.contains(['/', ' ', '\t', '\r', '\n']) { return None; }
    let (user, hostport) = match p.rsplit_once('@') { Some((u, h)) => (Some(u), h), None => (None, p) };
    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let (h, rest) = rest.split_once(']')?;
        (h, rest.strip_prefix(':')?)
    } else {
        hostport.rsplit_once(':')?
    };
    if host.is_empty() { return None; }
    let auth = match user {
        None => None,
        Some(u) => {
            let (name, pass) = u.split_once(':').unwrap_or((u, ""));
            if name.is_empty() { return None; }
            let mut v = unescape(name)?;
            v.push(b':');
            v.extend(unescape(pass)?);
            Some(base64(&v))
        }
    };
    Some(Proxy { host: host.into(), port: port.parse().ok()?, auth })
}
/// A chain of proxies, as `--proxy` names it when several stand there separated by commas:
/// each is asked in turn to reach the next, and the last one to reach the destination.
/// That is how a proxy that only this computer can reach (for example through a private
/// network tunnel) hands over to a proxy somewhere else, whose address the outside then
/// sees. A comma inside a name or password is percent-encoded (`%2C`), as in a URL.
pub fn parse_proxy_chain(p: &str) -> Option<Vec<Proxy>> {
    let v: Option<Vec<Proxy>> = p.split(',').map(|x| parse_proxy(x.trim())).collect();
    v.filter(|v| !v.is_empty())
}
/// The same proxy without its name and password, for places that may not see them:
/// the browser engine for web pages gets its proxy as a command-line argument, where
/// anybody on this computer could read it, and it cannot answer a proxy that asks anyway.
/// A chain it cannot follow at all, so for one this says nothing and its pages get no
/// network rather than a way around the chain.
pub fn proxy_without_credentials(p: &str) -> Option<String> {
    let v = parse_proxy_chain(p)?;
    let [p] = v.as_slice() else { return None };
    Some(if p.host.contains(':') { format!("http://[{}]:{}", p.host, p.port) } else { format!("http://{}:{}", p.host, p.port) })
}
/// What is asked of the proxy to reach `to:port`.
fn connect_request(to: &str, port: u16, proxy: &Proxy) -> Vec<u8> {
    let auth = proxy.auth.as_ref().map_or(String::new(), |a| format!("Proxy-Authorization: Basic {a}\r\n"));
    format!("CONNECT {to}:{port} HTTP/1.1\r\nHost: {to}:{port}\r\n{auth}\r\n").into_bytes()
}
/// What is asked of each proxy in a chain, in order: the first to reach the second,
/// and so on, and the last to reach `to:port`. Each carries only its own name and password.
fn connect_requests(to: &str, port: u16, chain: &[Proxy]) -> VecDeque<Vec<u8>> {
    chain.iter().enumerate().map(|(i, p)| match chain.get(i + 1) {
        Some(next) => connect_request(&next.host, next.port, p),
        None => connect_request(to, port, p),
    }).collect()
}
/// With a proxy, names stay names: each one gets an address of its own from
/// 198.18.0.0/15, and the proxy is asked for the name behind it.
#[derive(Default)]
pub struct Net { /* something has come from within the device */ pub rang: bool, pub on: bool, pub proxy: Option<Vec<Proxy>>, s: Vec<Option<S>>, names: Vec<String>, dns: Answers, /* the name server on this computer */ asks: Option<[u8; 4]>, /* the last traffic */ at: Option<std::time::Instant>, /* bytes and packets that came, bytes and packets that went */ pub count: [u64; 4] }
impl Net {
    pub fn new(on: bool, proxy: Option<String>) -> Net {
        Net { on, proxy: proxy.and_then(|p| parse_proxy_chain(&p)), ..Default::default() }
    }
    pub fn resolve(&mut self, h: &str) -> Result<Vec<Vec<u8>>, i32> {
        if h == "localhost" { return Ok(vec![vec![127, 0, 0, 1]]); }
        if !self.on { return Err(2); }
        self.busy();
        if self.proxy.is_some() { let i = self.names.iter().position(|n| n == h).unwrap_or_else(|| { self.names.push(h.into()); self.names.len() - 1 }) + 1; return Ok(vec![vec![198, 18, (i >> 8) as u8, i as u8]]); }
        sock::answers();
        let mut d = self.dns.lock().unwrap();
        match d.get(h) {
            Some(Some(v)) => { let v = v.clone(); d.remove(h); if v.is_empty() { Err(2) } else { Ok(v) } }
            Some(None) => Err(EAGAIN),
            // the answer may come at once, and wants to write down what it is
            None => { d.insert(h.into(), None); drop(d); let (n, t) = (h.to_string(), self.dns.clone()); sock::lookup(h, move |r| { t.lock().unwrap().insert(n, Some(r)); }); Err(EAGAIN) }
        }
    }
    /// Whom the computer asks for names. (With a proxy nobody here asks for any.)
    pub fn servers(&mut self) -> String {
        if !self.on || self.proxy.is_some() { return String::new(); }
        let mut l = sock::resolvers();
        self.asks = l.iter().copied().find(|a| a[0] == 127);
        for a in &mut l { if a[0] == 127 { *a = NAMES; } }
        l.dedup();
        l.iter().map(|a| std::net::Ipv4Addr::from(*a).to_string()).collect::<Vec<_>>().join(",")
    }
    fn way(&mut self, ip: [u8; 4]) -> [u8; 4] { if ip == NAMES && self.asks.is_none() { self.servers(); } outside(ip, self.asks) }
    pub fn socket(&mut self, ty: i32) -> Result<i32, i32> {
        let udp = ty & 15 == 2;
        let fd = sock::open(udp)?;
        let s = S { fd, udp, st: St::New, to: (vec![0; 4], 0), req: vec![], reqs: VecDeque::new(), ans: vec![], at: None, share: false, mail: VecDeque::new(), out: false };
        let i = self.s.iter().position(|x| x.is_none()).unwrap_or_else(|| { self.s.push(None); self.s.len() - 1 });
        self.s[i] = Some(s);
        Ok(i as i32)
    }
    /// How long ago the last traffic was, in ns
    pub fn quiet(&self) -> u64 { self.at.map_or(u64::MAX, |t| t.elapsed().as_nanos() as u64) }
    fn busy(&mut self) { self.at = Some(std::time::Instant::now()); }
    fn s(&mut self, h: i32) -> Result<&mut S, i32> { self.s.get_mut(h as usize).and_then(|x| x.as_mut()).ok_or(9) }
    /// No address: a socket for datagrams is not connected any more
    pub fn connect(&mut self, h: i32, ip: &[u8], port: u16) -> Result<(), i32> {
        if ip.is_empty() { let s = self.s(h)?; if s.udp { s.st = St::New; s.req.clear(); s.reqs.clear(); s.part(); } return Ok(()); }
        let ip = v4(ip).ok_or(101)?;
        // somebody in the device
        if let Some(to) = self.near(h, Some((&ip, port))) { self.known(h)?; let s = self.s(h)?; s.part(); (s.to, s.st) = ((to.0.to_vec(), to.1), St::Open); return Ok(()); }
        // nobody in the device: a datagram goes nowhere, and a connection is refused. (The socket has an address from then on)
        if here(ip) { if !self.s(h)?.udp { return Err(111); } self.known(h)?; let s = self.s(h)?; s.part(); (s.to, s.st) = ((ip.to_vec(), port), St::Open); return Ok(()); }
        // without the internet it is as on a phone in the airplane: there are sockets, and nothing can be reached
        if !self.on { return Err(101); }
        let name = if ip[..2] == [198, 18] { self.names.get(((ip[2] as usize) << 8 | ip[3] as usize).wrapping_sub(1)).cloned() } else { None };
        let proxy = self.proxy.clone();
        self.busy();
        if self.s(h)?.udp { self.known(h)?; }
        let there = self.way(ip);
        let s = self.s(h)?;
        // a socket for datagrams may choose another one at any time
        if s.udp { s.st = St::New; }
        if s.st == St::New {
            s.to = (ip.to_vec(), port);
            let ip = there;
            let a = match (&proxy, &name) {
                // datagrams do not go through an HTTP proxy, and must not go around it either
                (Some(_), _) if s.udp && ip != [127, 0, 0, 1] => return Err(101),
                (Some(chain), _) if ip != [127, 0, 0, 1] => { let to = name.unwrap_or_else(|| format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3])); s.reqs = connect_requests(&to, port, chain); s.req = s.reqs.pop_front().unwrap_or_default(); (sock::resolve(&chain[0].host).first().and_then(|a| v4(a)).ok_or(101)?, chain[0].port) }
                _ => (ip, port),
            };
            s.out = s.udp;
            match sock::connect(s.fd, a) { Ok(_) => s.st = if s.req.is_empty() { St::Open } else { St::Asking(0) }, Err(EINPROGRESS) => s.st = St::Connecting, Err(e) => { s.st = St::Dead(e); return Err(e); } }
        }
        s.go();
        match s.st { St::Open => Ok(()), St::Dead(e) => Err(e), _ => Err(EINPROGRESS) }
    }
    pub fn send(&mut self, h: i32, b: &[u8], to: Option<(&[u8], u16)>) -> Result<usize, i32> {
        let n = self.put(h, b, to)?;
        self.count[2] += n as u64; self.count[3] += n.div_ceil(1400) as u64;
        Ok(n)
    }
    fn put(&mut self, h: i32, b: &[u8], to: Option<(&[u8], u16)>) -> Result<usize, i32> {
        if let Some(to) = self.near(h, to) { return self.post(h, b, to); }
        let on = self.on;
        let s = self.s(h)?;
        let udp = s.udp;
        let at = match to { Some((ip, p)) if s.udp => Some((v4(ip).ok_or(101)?, p)), None if s.udp && s.st == St::Open => v4(&s.to.0).map(|ip| (ip, s.to.1)), _ => None };
        if at.is_some_and(|a| here(a.0)) { return Ok(b.len()); }
        if !on { return Err(101); }
        self.busy();
        // others in the device can answer to it, too
        if udp { self.known(h)?; }
        if let (Some(_), Some((ip, p))) = (to, at) { let to = (self.way(ip), p); return sock::send_to(self.s(h)?.fd, b, to); }
        let s = self.s(h)?;
        s.go();
        match s.st { St::Open => sock::send(s.fd, b), St::Dead(e) => Err(e), St::New => Err(107), _ => Err(EAGAIN) }
    }
    pub fn recv(&mut self, h: i32, b: &mut [u8], peek: bool) -> Result<(usize, Option<(Vec<u8>, u16)>), i32> {
        let asks = self.asks;
        let s = self.s(h)?;
        if let Some((from, d)) = if peek { s.mail.front().cloned() } else { s.mail.pop_front() } { let n = d.len().min(b.len()); b[..n].copy_from_slice(&d[..n]); return Ok((n, Some((from.0.to_vec(), from.1)))); }
        s.go();
        if !s.udp { match s.st { St::Open => {} St::Dead(e) => return Err(e), St::New => return Err(107), _ => return Err(EAGAIN) } }
        let (n, a) = sock::recv(s.fd, b, peek)?;
        let from = if s.udp { Some((inside(a, asks).to_vec(), a.1)) } else { None };
        self.busy();
        if !peek { self.count[0] += n as u64; self.count[1] += n.div_ceil(1400) as u64; }
        Ok((n, from))
    }
    pub fn poll(&mut self, h: i32) -> u16 {
        let s = match self.s(h) { Ok(s) => s, Err(_) => return 0x20 };
        s.go();
        match s.st { St::Dead(_) => return 0x1d, St::New if !s.udp => return 0x14, St::Connecting | St::Asking(_) => return 0, _ => {} }
        sock::ready(s.fd) | !s.mail.is_empty() as u16
    }
    pub fn error(&mut self, h: i32) -> i32 { match self.s(h) { Ok(S { st: St::Dead(e), .. }) => *e, Ok(_) => 0, Err(e) => e } }
    pub fn avail(&mut self, h: i32) -> usize { match self.s(h) { Ok(s) => { if let Some(m) = s.mail.front() { return m.1.len(); } s.go(); if s.udp || s.st == St::Open { sock::avail(s.fd) } else { 0 } } Err(_) => 0 } }
    pub fn udp(&mut self, h: i32) -> bool { self.s(h).map_or(false, |s| s.udp) }
    pub fn name(&mut self, h: i32, peer: bool) -> Option<(Vec<u8>, u16)> {
        let s = self.s(h).ok()?;
        if peer { return if s.st == St::Open { Some(s.to.clone()) } else { None }; }
        if let Some(a) = s.at { let ip = if s.st == St::Open && a.0 == [0; 4] { if s.to.0[0] == 127 { [127, 0, 0, 1] } else { WLAN } } else { a.0 }; return Some((ip.to_vec(), a.1)); }
        let a = sock::name(s.fd);
        // on its way to the computer it is the device
        Some((if a.0[0] == 127 { WLAN } else { a.0 }.to_vec(), a.1))
    }
    // ---- datagrams within the device: apps that are their own server (games, casting). Nothing of that is seen on the network of the computer. ----
    pub fn share(&mut self, h: i32) { if let Ok(s) = self.s(h) { s.share = true; } }
    pub fn bind(&mut self, h: i32, ip: &[u8], port: u16) -> Result<(), i32> {
        let ip = v4(ip).ok_or(99)?;
        let s = self.s(h)?;
        if s.at.is_some() { return Err(22); }
        let share = s.share;
        let taken = |n: &Net, p: u16, all: bool| n.s.iter().flatten().any(|s| s.at.is_some_and(|a| a.1 == p && (all || !(share && s.share) && (a.0 == ip || a.0 == [0; 4] || ip == [0; 4]))));
        let port = if port != 0 { if taken(self, port, false) { return Err(98); } port } else {
            let from = 32768 + (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |t| t.subsec_nanos()) >> 8) % 28000;
            (0..28000).map(|k| (32768 + (from - 32768 + k) % 28000) as u16).find(|p| !taken(self, *p, true)).ok_or(98)?
        };
        self.s(h)?.at = Some((ip, port));
        Ok(())
    }
    /// Whoever sends something has an address
    fn known(&mut self, h: i32) -> Result<At, i32> { if self.s(h)?.at.is_none() { self.bind(h, &[0; 4], 0)?; } Ok(self.s(h)?.at.unwrap()) }
    /// The address, if it is one where somebody in the device listens. None given: the one it is connected with
    fn near(&mut self, h: i32, to: Option<(&[u8], u16)>) -> Option<At> {
        let s = self.s(h).ok()?;
        if !s.udp { return None; }
        let to = match to { Some((ip, p)) => (v4(ip)?, p), None if s.st == St::Open => (v4(&s.to.0)?, s.to.1), None => return None };
        if !here(to.0) { return None; }
        let to = if to.0 == [0; 4] { ([127, 0, 0, 1], to.1) } else { to };
        self.box_of(to).map(|_| to)
    }
    fn box_of(&self, to: At) -> Option<usize> { self.s.iter().rposition(|s| s.as_ref().is_some_and(|s| s.at.is_some_and(|a| a.1 == to.1 && (a.0 == to.0 || a.0 == [0; 4])))) }
    fn post(&mut self, h: i32, b: &[u8], to: At) -> Result<usize, i32> {
        if b.len() > 65507 { return Err(90); }
        let from = self.known(h)?;
        let from = (if from.0 == [0; 4] { to.0 } else { from.0 }, from.1);
        let Some(s) = self.box_of(to).and_then(|i| self.s[i].as_mut()) else { return Ok(b.len()) };
        // who is connected hears only the other side
        let hears = s.st != St::Open || v4(&s.to.0) == Some(from.0) && s.to.1 == from.1;
        if hears && s.mail.iter().map(|m| m.1.len() + 256).sum::<usize>() + b.len() <= ROOM { s.mail.push_back((from, b.to_vec())); self.rang = true; }
        Ok(b.len())
    }
    pub fn shut(&mut self, h: i32, how: i32) { if let Ok(s) = self.s(h) { sock::shut(s.fd, how); } }
    pub fn close(&mut self, h: i32) { if let Some(x) = self.s.get_mut(h as usize) { if let Some(s) = x.take() { sock::close(s.fd); } } }
}
impl S {
    /// Datagrams may come to the socket of the computer from anybody again. (One that was never connected must not be asked for that:
    /// Windows calls it an error, and says from then on that the socket is broken.)
    fn part(&mut self) { if std::mem::take(&mut self.out) { let _ = sock::part(self.fd); } }
    /// Finish the connection as far as possible right now.
    fn go(&mut self) {
        if self.st == St::Connecting {
            self.st = match sock::connected(self.fd) { None => return, Some(0) => if self.req.is_empty() { St::Open } else { St::Asking(0) }, Some(e) => St::Dead(e) };
        }
        while let St::Asking(n) = self.st {
            if n < self.req.len() { match sock::send(self.fd, &self.req[n..]) { Ok(k) => { self.st = St::Asking(n + k); continue; } Err(EAGAIN) => return, Err(e) => { self.st = St::Dead(e); return; } } }
            // the answer ends with an empty line; not a byte more may be taken
            let mut b = [0u8; 1];
            match sock::recv(self.fd, &mut b, false).map(|r| r.0) {
                Ok(1) => { self.ans.push(b[0]); if self.ans.ends_with(b"\r\n\r\n") { self.st = if self.ans.get(9..12) != Some(b"200") { St::Dead(111) } else if let Some(next) = self.reqs.pop_front() { self.req = next; self.ans.clear(); St::Asking(0) } else { St::Open }; } else if self.ans.len() > 8192 { self.st = St::Dead(111); } }
                Ok(_) => self.st = St::Dead(104),
                Err(EAGAIN) => return,
                Err(e) => self.st = St::Dead(e),
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn whose_address() {
        let own = Some([127, 0, 0, 53]);
        assert_eq!((outside(COMPUTER, own), outside(NAMES, own), outside(NAMES, None), outside([9, 9, 9, 9], own)), ([127, 0, 0, 1], [127, 0, 0, 53], NAMES, [9, 9, 9, 9]));
        // the name server, something else on the computer, and somebody else's name server
        assert_eq!((inside(([127, 0, 0, 53], 53), own), inside(([127, 0, 0, 53], 99), own), inside(([9, 9, 9, 9], 53), own)), (NAMES, COMPUTER, [9, 9, 9, 9]));
        // offline there is none
        assert_eq!(Net::new(false, None).servers(), "");
        for a in Net::new(true, None).servers().split(',').filter(|a| !a.is_empty()) { assert!(!a.starts_with("127.") && a.parse::<std::net::Ipv4Addr>().is_ok(), "{a}"); }
    }
    #[test]
    fn a_proxy_address() {
        let plain = parse_proxy("http://proxy.example:8080").unwrap();
        assert_eq!((plain.host.as_str(), plain.port, plain.auth.as_deref()), ("proxy.example", 8080, None));
        assert_eq!(parse_proxy("proxy.example:3128/").unwrap().port, 3128);
        // a name and a password, percent-encoded as a URL writes them: user@x, p:ss
        let p = parse_proxy("http://user%40x:p%3Ass@proxy.example:8080").unwrap();
        assert_eq!((p.host.as_str(), p.port), ("proxy.example", 8080));
        assert_eq!(p.auth.as_deref(), Some(base64(b"user@x:p:ss").as_str()));
        // the request asks with them, and nothing else of the address is in it
        let req = String::from_utf8(connect_request("example.com", 443, &p)).unwrap();
        assert_eq!(req, format!("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic {}\r\n\r\n", base64(b"user@x:p:ss")));
        assert!(!req.contains("p:ss") && !format!("{p:?}").contains("p:ss"));
        // without a password there is no such line
        assert_eq!(String::from_utf8(connect_request("example.com", 80, &plain)).unwrap(), "CONNECT example.com:80 HTTP/1.1\r\nHost: example.com:80\r\n\r\n");
        // what the browser engine may see has neither name nor password
        assert_eq!(proxy_without_credentials("http://user%40x:p%3Ass@proxy.example:8080").as_deref(), Some("http://proxy.example:8080"));
        // refused, rather than gone around: another scheme, no port, a broken escape, no host
        for bad in ["socks5://proxy.example:1080", "https://proxy.example:8443", "http://proxy.example", "http://user:p%zz@proxy.example:8080", "http://:pass@proxy.example:8080", "http://proxy.example:99999", ""] {
            assert!(parse_proxy(bad).is_none(), "{bad}");
        }
    }
    #[test]
    fn through_a_proxy_that_asks() {
        use std::io::{Read, Write};
        // a small proxy on this computer that wants a name and a password, then echoes
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let told = seen.clone();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut b = Vec::new();
            let mut one = [0u8; 1];
            while !b.ends_with(b"\r\n\r\n") { if s.read(&mut one).unwrap() == 0 { break; } b.push(one[0]); }
            *told.lock().unwrap() = String::from_utf8_lossy(&b).into_owned();
            s.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").unwrap();
            let mut buf = [0u8; 4];
            s.read_exact(&mut buf).unwrap();
            s.write_all(&buf).unwrap();
        });
        let mut net = Net::new(true, Some(format!("http://user:pass@127.0.0.1:{}", at.port())));
        let ip = net.resolve("example.com").unwrap().remove(0);
        let h = net.socket(1).unwrap();
        let _ = net.connect(h, &ip, 443);
        let (mut sent, mut got) = (false, Vec::new());
        for _ in 0..200 {
            if !sent && net.send(h, b"ping", None).is_ok() { sent = true; }
            let mut buf = [0u8; 16];
            if let Ok((n, _)) = net.recv(h, &mut buf, false) { got.extend_from_slice(&buf[..n]); if got == b"ping" { break; } }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        server.join().unwrap();
        assert_eq!(got, b"ping");
        let req = seen.lock().unwrap().clone();
        assert!(req.starts_with("CONNECT example.com:443 HTTP/1.1\r\n"), "{req}");
        assert!(req.contains(&format!("Proxy-Authorization: Basic {}\r\n", base64(b"user:pass"))), "{req}");
        assert!(!req.contains("user:pass"), "{req}");
    }

    #[test]
    fn a_chain_of_proxies() {
        use std::io::{Read, Write};
        // parsing: two hops, each with its own name and password; a bad hop refuses all
        let chain = parse_proxy_chain("http://tunnel:3130, http://user:pass@100.64.0.2:8080").unwrap();
        assert_eq!(chain.len(), 2);
        assert_eq!((chain[0].host.as_str(), chain[0].port, chain[1].host.as_str(), chain[1].port), ("tunnel", 3130, "100.64.0.2", 8080));
        assert!(parse_proxy_chain("http://tunnel:3130,socks5://x:1080").is_none());
        assert!(proxy_without_credentials("http://tunnel:3130,http://user:pass@100.64.0.2:8080").is_none());
        // the requests, in order: first to the second proxy, then to the destination,
        // and each carries only its own password
        let reqs: Vec<String> = connect_requests("example.com", 443, &chain).into_iter().map(|r| String::from_utf8(r).unwrap()).collect();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].starts_with("CONNECT 100.64.0.2:8080 HTTP/1.1\r\n"), "{}", reqs[0]);
        assert!(!reqs[0].contains("Proxy-Authorization"), "{}", reqs[0]);
        assert!(reqs[1].starts_with("CONNECT example.com:443 HTTP/1.1\r\n"), "{}", reqs[1]);
        assert!(reqs[1].contains(&format!("Proxy-Authorization: Basic {}\r\n", base64(b"user:pass"))), "{}", reqs[1]);

        // and through two small proxies on this computer: the first forwards to the
        // second, the second echoes; what each was asked is checked
        fn read_request(s: &mut std::net::TcpStream) -> String {
            let mut b = Vec::new();
            let mut one = [0u8; 1];
            while !b.ends_with(b"\r\n\r\n") { if s.read(&mut one).unwrap() == 0 { break; } b.push(one[0]); }
            String::from_utf8_lossy(&b).into_owned()
        }
        let second = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let second_at = second.local_addr().unwrap();
        let first = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let first_at = first.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (seen1, seen2) = (seen.clone(), seen.clone());
        let t2 = std::thread::spawn(move || {
            let (mut s, _) = second.accept().unwrap();
            seen2.lock().unwrap().push(read_request(&mut s));
            s.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").unwrap();
            let mut buf = [0u8; 4];
            s.read_exact(&mut buf).unwrap();
            s.write_all(&buf).unwrap();
        });
        let t1 = std::thread::spawn(move || {
            let (mut s, _) = first.accept().unwrap();
            seen1.lock().unwrap().push(read_request(&mut s));
            let mut up = std::net::TcpStream::connect(second_at).unwrap();
            s.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").unwrap();
            let mut back = up.try_clone().unwrap();
            let mut forth = s.try_clone().unwrap();
            let a = std::thread::spawn(move || { let _ = std::io::copy(&mut forth, &mut up); });
            let _ = std::io::copy(&mut back, &mut s);
            let _ = a.join();
        });
        let mut net = Net::new(true, Some(format!("http://127.0.0.1:{},http://user:pass@127.0.0.1:{}", first_at.port(), second_at.port())));
        let ip = net.resolve("example.com").unwrap().remove(0);
        let h = net.socket(1).unwrap();
        let _ = net.connect(h, &ip, 443);
        let (mut sent, mut got) = (false, Vec::new());
        for _ in 0..300 {
            if !sent && net.send(h, b"ping", None).is_ok() { sent = true; }
            let mut buf = [0u8; 16];
            if let Ok((n, _)) = net.recv(h, &mut buf, false) { got.extend_from_slice(&buf[..n]); if got == b"ping" { break; } }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(got, b"ping");
        net.close(h);
        t2.join().unwrap();
        let _ = t1.join();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(seen.iter().any(|r| r.starts_with(&format!("CONNECT 127.0.0.1:{} HTTP/1.1\r\n", second_at.port())) && !r.contains("Proxy-Authorization")), "{seen:?}");
        assert!(seen.iter().any(|r| r.starts_with("CONNECT example.com:443 HTTP/1.1\r\n") && r.contains(&format!("Proxy-Authorization: Basic {}", base64(b"user:pass")))), "{seen:?}");
    }
}
