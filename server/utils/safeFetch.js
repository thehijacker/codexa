// Guarded outbound HTTP for URLs a user can influence (OPDS catalogs, covers, book links).
//
// A plain fetch(userUrl) lets any account use this server to reach things only the server can
// see: localhost services, the LAN, cloud metadata addresses. Blocking every private address
// isn't an option though — an OPDS server on the home network is a normal Codexa setup. So:
//
//   - the server the user configured (`trusted`) may live anywhere, private or not;
//   - every other URL, including each redirect hop, must resolve to a public address, and the
//     connection is pinned to the address that was checked (no DNS rebinding in between).
//
// The admin can tighten that with environment variables:
//   BLOCK_PRIVATE_NETWORKS=true      configured servers must be public as well
//   ALLOWED_PRIVATE_HOSTS=a,b:8080   exceptions, always reachable

const dns   = require('dns');
const net   = require('net');
const http  = require('http');
const https = require('https');
const zlib  = require('zlib');
const { Readable } = require('stream');

const MAX_REDIRECTS = 5;

class BlockedAddressError extends Error {
  constructor() { super('error.address_blocked'); this.name = 'BlockedAddressError'; }
}

const V4_BLOCKED = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) V4_BLOCKED.addSubnet(addr, bits, 'ipv4');

// Expands an IPv6 address to eight numbers, or null. URL does the canonicalising (embedded
// dotted IPv4 becomes hex) and rejects what isn't a plain address, e.g. a %zone suffix.
function v6Groups(ip) {
  let host;
  try { host = new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return null; }
  const [head, tail] = host.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = host.includes('::') ? Array(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map(x => parseInt(x, 16));
}

function isPublicAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return !V4_BLOCKED.check(ip, 'ipv4');
  if (family !== 6) return false;
  const g = v6Groups(ip);
  if (!g) return false;
  const embedded = () => isPublicAddress([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.'));
  const zero = (from, to) => g.slice(from, to).every(x => x === 0);
  if (zero(0, 5) && g[5] === 0xffff) return embedded();                        // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return embedded();       // NAT64
  if ((g[0] & 0xe000) !== 0x2000) return false; // only 2000::/3 is global: drops ::1, fc00::, fe80::, ff00::
  if (g[0] === 0x2002) return false;                                          // 6to4 (embeds IPv4)
  if (g[0] === 0x2001 && (g[1] < 0x200 || g[1] === 0x0db8)) return false;      // Teredo etc., documentation
  return true;
}

const bareHost = (u) => u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
const portOf   = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');

function isAllowlisted(u) {
  return (process.env.ALLOWED_PRIVATE_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean)
    .some(entry => {
      try {
        // A bare IPv6 entry needs brackets before URL can read it.
        const e = new URL(`http://${net.isIPv6(entry) ? `[${entry}]` : entry}`);
        const hasPort = /:\d+$/.test(entry) && !net.isIPv6(entry);
        return bareHost(e) === bareHost(u) && (!hasPort || portOf(e) === portOf(u));
      } catch { return false; }
    });
}

const strictMode = () => process.env.BLOCK_PRIVATE_NETWORKS === 'true';

// Same machine and port as the configured server. A different port on that host only counts if
// it's the scheme's default one, so http://books.lan redirecting to https://books.lan works.
function isTrusted(u, trusted) {
  if (strictMode() || !trusted) return false;
  let t;
  try { t = new URL(trusted); } catch { return false; }
  return bareHost(t) === bareHost(u) && (portOf(t) === portOf(u) || u.port === '');
}

// dns.lookup that only ever hands public addresses to the socket.
function publicLookup(hostname, options, cb) {
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter(a => isPublicAddress(a.address));
    if (!ok.length) return cb(new BlockedAddressError());
    if (options.all) cb(null, ok);
    else cb(null, ok[0].address, ok[0].family);
  });
}

// One request over http(s).request, because built-in fetch offers no way to choose the address
// it connects to. Returns a standard Response so callers can't tell the difference.
function pinnedRequest(u, { method = 'GET', headers, body, signal }) {
  const host = bareHost(u);
  // Literal addresses never go through lookup.
  if (net.isIP(host) && !isPublicAddress(host)) return Promise.reject(new BlockedAddressError());
  const h = Object.fromEntries(new Headers(headers));
  if (!h['accept-encoding']) h['accept-encoding'] = 'gzip, deflate';
  if (!h['user-agent']) h['user-agent'] = 'node';
  if (body != null) h['content-length'] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const fail = (err) => reject(signal?.aborted ? signal.reason : err);
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method, headers: h, signal, lookup: publicLookup,
      agent: false, // never reuse a pooled socket that wasn't opened through publicLookup
    }, (res) => {
      const out = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        try { out.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch { /* malformed header */ }
      }
      const empty = method === 'HEAD' || [204, 205, 304].includes(res.statusCode);
      let stream = res;
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      const unzip = /^(x-)?gzip$/.test(enc) ? zlib.createGunzip()
        : enc === 'deflate' ? zlib.createInflate()
        : enc === 'br' ? zlib.createBrotliDecompress() : null;
      if (unzip && !empty) {
        res.on('error', err => unzip.destroy(err));
        stream = res.pipe(unzip);
      }
      if (empty) res.resume();
      try {
        resolve(new Response(empty ? null : Readable.toWeb(stream), {
          status: res.statusCode, statusText: res.statusMessage, headers: out,
        }));
      } catch (err) { req.destroy(); reject(err); }
    });
    req.on('error', fail);
    req.end(body ?? undefined);
  });
}

// fetch() replacement. `trusted` is the URL of the server the user configured, if any.
// `body`, when given, must be a string or Buffer.
async function safeFetch(url, options = {}, trusted = null) {
  let u = new URL(url);
  let { method = 'GET', body } = options;
  const headers = new Headers(options.headers);
  for (let hop = 0; ; hop++) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedAddressError();
    const opts = { ...options, method, headers, body, redirect: 'manual' };
    const res = (isTrusted(u, trusted) || isAllowlisted(u))
      ? await fetch(u, opts)
      : await pinnedRequest(u, opts);
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error('too many redirects');
    const next = new URL(location, u);
    // Same rules as fetch: credentials stay with their origin, and a redirected POST becomes GET.
    if (next.origin !== u.origin) { headers.delete('authorization'); headers.delete('cookie'); }
    if ((res.status === 303 && method !== 'HEAD') || (res.status < 303 && method === 'POST')) {
      method = 'GET'; body = undefined;
      headers.delete('content-type'); headers.delete('content-length');
    }
    u = next;
  }
}

// For KOSync/BookOrbit, which only ever call the server the user configured: an ordinary fetch
// unless the admin has turned private networks off.
function configuredFetch(url, options = {}) {
  return strictMode() ? safeFetch(url, options) : fetch(url, options);
}

module.exports = { safeFetch, configuredFetch, isPublicAddress, BlockedAddressError };
