const test = require('node:test');
const assert = require('node:assert');
const { isLocalHop } = require('./localHop');

test('only this machine and local networks count as a proxy hop', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.17.0.1', '192.168.28.5', '::ffff:192.168.1.1', 'fd00::5', 'fe80::1%eth0', '100.100.1.1'])
    assert.equal(isLocalHop(a), true, a);
  for (const a of ['8.8.8.8', '::ffff:1.1.1.1', '172.32.0.1', '2a00:1450::1', '', undefined, 'garbage'])
    assert.equal(isLocalHop(a), false, String(a));
});
