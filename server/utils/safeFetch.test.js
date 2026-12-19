const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dns = require('node:dns');
const zlib = require('node:zlib');
const { safeFetch, configuredFetch, isPublicAddress } = require('./safeFetch');
const { sniffImageType, coverExtension } = require('./imageType');

const blocked = { message: 'error.address_blocked' };
const servers = [];
function listen(handler) {
  return new Promise(resolve => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`));
    servers.push(s);
  });
}
test.after(() => servers.forEach(s => { s.closeAllConnections(); s.close(); }));
test.afterEach(() => { delete process.env.BLOCK_PRIVATE_NETWORKS; delete process.env.ALLOWED_PRIVATE_HOSTS; });

test('isPublicAddress', () => {
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1', 'fe80::1', 'fe80::1%eth0',
    'fd00::1', 'ff02::1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nonsense']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('private targets are refused however they are written', async () => {
  let hits = 0;
  const base = await listen((q, r) => { hits++; r.end('secret'); });
  const { port } = new URL(base);
  for (const host of ['127.0.0.1', 'localhost', '2130706433', '0x7f.1', '127.1', '[::ffff:127.0.0.1]', '0.0.0.0', '[::1]']) {
    await assert.rejects(safeFetch(`http://${host}:${port}/`), blocked, host);
  }
  await assert.rejects(safeFetch('file:///etc/passwd'), blocked);
  assert.equal(hits, 0);
});

test('the configured server works, another port on it does not', async () => {
  const mine = await listen((q, r) => r.end('catalog'));
  const other = await listen((q, r) => r.end('secret'));
  assert.equal(await (await safeFetch(`${mine}/x`, {}, mine)).text(), 'catalog');
  await assert.rejects(safeFetch(other, {}, mine), blocked);
});

test('redirects are followed on the configured server but not to other private targets', async () => {
  const secret = await listen((q, r) => r.end('secret'));
  const mine = await listen((q, r) => {
    if (q.url === '/ok') { r.writeHead(302, { Location: '/final' }); return r.end(); }
    if (q.url === '/bad') { r.writeHead(302, { Location: secret }); return r.end(); }
    if (q.url === '/loop') { r.writeHead(302, { Location: '/loop' }); return r.end(); }
    r.end(`final ${q.headers.authorization}`);
  });
  const opts = { headers: { Authorization: 'Basic abc' } };
  assert.equal(await (await safeFetch(`${mine}/ok`, opts, mine)).text(), 'final Basic abc');
  await assert.rejects(safeFetch(`${mine}/bad`, opts, mine), blocked);
  await assert.rejects(safeFetch(`${mine}/loop`, opts, mine), /too many redirects/);
});

test('credentials are dropped when a redirect leaves the origin', async () => {
  const b = await listen((q, r) => r.end(String(q.headers.authorization)));
  const a = await listen((q, r) => { r.writeHead(302, { Location: b }); r.end(); });
  process.env.ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
  assert.equal(await (await safeFetch(a, { headers: { Authorization: 'Basic abc' } })).text(), 'undefined');
});

test('a name that also resolves to a private address never connects there', async (t) => {
  const asked = [];
  t.mock.method(dns, 'lookup', (host, opts, cb) => { asked.push(host); cb(null, [{ address: '10.0.0.5', family: 4 }, { address: '::1', family: 6 }]); });
  await assert.rejects(safeFetch('http://rebind.example/'), blocked);
  assert.deepEqual(asked, ['rebind.example']);
});

test('link-local and cloud metadata are refused even as the configured server', async (t) => {
  for (const host of ['169.254.169.254', '169.254.1.1', '2852039166', '[::ffff:169.254.169.254]', '[64:ff9b::a9fe:a9fe]', '[fe80::1]', '[fd00:ec2::254]', '168.63.129.16', '100.100.100.200']) {
    const url = `http://${host}/latest/meta-data/`;
    await assert.rejects(safeFetch(url, {}, url), blocked, host);
    await assert.rejects(configuredFetch(url), blocked, host);
  }
  t.mock.method(dns, 'lookup', (host, opts, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }]));
  await assert.rejects(configuredFetch('http://meta.example/'), blocked);
});

test('BLOCK_PRIVATE_NETWORKS covers configured servers, ALLOWED_PRIVATE_HOSTS makes exceptions', async () => {
  const mine = await listen((q, r) => r.end('ok'));
  const { port } = new URL(mine);
  assert.equal((await configuredFetch(mine)).status, 200);
  process.env.BLOCK_PRIVATE_NETWORKS = 'true';
  await assert.rejects(safeFetch(mine, {}, mine), blocked);
  await assert.rejects(configuredFetch(mine), blocked);
  process.env.ALLOWED_PRIVATE_HOSTS = `books.lan, 127.0.0.1:${port}`;
  assert.equal((await configuredFetch(mine)).status, 200);
  process.env.ALLOWED_PRIVATE_HOSTS = '127.0.0.1:1';
  await assert.rejects(configuredFetch(mine), blocked);
});

test('requests to public hosts behave like fetch', async (t) => {
  // Pretend 127.0.0.1 is what a public name resolved to, by answering the socket layer directly.
  const base = await listen((q, r) => {
    if (q.url === '/empty') { r.writeHead(204); return r.end(); }
    if (q.url === '/hang') return;
    let body = '';
    q.on('data', d => { body += d; }).on('end', () => {
      r.writeHead(200, { 'Content-Encoding': 'gzip', 'Set-Cookie': ['a=1', 'b=2'] });
      r.end(zlib.gzipSync(JSON.stringify({ method: q.method, body, type: q.headers['content-type'] })));
    });
  });
  const real = http.request;
  t.mock.method(http, 'request', (u, o, cb) => real(u, { ...o, lookup: (h, lo, done) => done(null, lo.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4) }, cb));
  const url = base.replace('127.0.0.1', 'public.example');
  const r = await safeFetch(url, { method: 'POST', body: '{"é":1}', headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await r.json(), { method: 'POST', body: '{"é":1}', type: 'application/json' });
  assert.deepEqual(r.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.equal((await safeFetch(`${url}/empty`)).status, 204);
  await assert.rejects(safeFetch(`${url}/hang`, { signal: AbortSignal.timeout(100) }), { name: 'TimeoutError' });
});

test('sniffImageType accepts bitmaps only', () => {
  const pad = (x) => Buffer.concat([Buffer.from(x, 'latin1'), Buffer.alloc(16)]);
  assert.equal(sniffImageType(pad('\xff\xd8\xff')), 'image/jpeg');
  assert.equal(sniffImageType(pad('\x89PNG\r\n\x1a\n')), 'image/png');
  assert.equal(sniffImageType(pad('RIFF\0\0\0\0WEBP')), 'image/webp');
  for (const x of ['<svg xmlns="http://www.w3.org/2000/svg">', '<!DOCTYPE html>', '{"secret":1}', '', 'BM secret text']) {
    assert.equal(sniffImageType(pad(x)), null, x);
  }
});

test('covers are never stored under a name a browser would run', () => {
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(16)]);
  assert.equal(coverExtension('img/Cover.JPEG', Buffer.alloc(20)), '.jpeg');
  assert.equal(coverExtension('cover.js', png), '.png');
  assert.equal(coverExtension('cover', png), '.png');
  assert.equal(coverExtension('cover.js', Buffer.from('alert(document.cookie)')), null);
  assert.equal(coverExtension('cover.html', Buffer.from('<!DOCTYPE html><html>')), null);
});
