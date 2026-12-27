const net = require('net');

// Addresses a reverse proxy in front of Codexa connects from: this machine, the local network,
// Docker networks, and the shared range Tailscale and carrier NAT use.
const LOCAL = new net.BlockList();
for (const [a, n] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]]) LOCAL.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) LOCAL.addSubnet(a, n, 'ipv6');

function isLocalHop(addr) {
  const s = String(addr || '').replace(/%.*$/, ''); // drop an IPv6 zone like fe80::1%eth0
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (v4) return LOCAL.check(v4[1], 'ipv4');
  const v = net.isIP(s);
  return v ? LOCAL.check(s, v === 6 ? 'ipv6' : 'ipv4') : false;
}

module.exports = { isLocalHop };
