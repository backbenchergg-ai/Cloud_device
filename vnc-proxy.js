'use strict';

/* Guard + diagnostic TCP proxy in front of x11vnc.
 *
 * Why: libvncserver (Debian's x11vnc) closes ANY connection whose first 4
 * bytes are neither "RFB " nor "GET " — logging only
 * "webSocketsHandshake: invalid client header" — and never reveals the
 * sender. Something inside the container connects to :5900 every few
 * seconds and sends such garbage, and every clean client was being
 * starved. This proxy:
 *   - listens on 127.0.0.1:5900 (all existing clients keep working)
 *   - forwards to the real x11vnc on 127.0.0.1:5901
 *   - resolves the PEER pid/comm from /proc at accept time
 *   - classifies the first bytes: RFB / GET / SILENT / GARBAGE
 *   - drops GARBAGE clients before they can reach (or disturb) x11vnc
 *   - appends findings to /tmp/x11vnc.log (visible through /api/diag)
 */

const net = require('net');
const fs = require('fs');

const LISTEN_PORT = parseInt(process.env.VNC_PROXY_PORT || '5900', 10);
const TARGET_PORT = parseInt(process.env.VNC_PROXY_TARGET || '5901', 10);

function appendLog(line) {
  try { fs.appendFileSync('/tmp/x11vnc.log', '[vnc-proxy] ' + line + '\n'); } catch (e) {}
  try { console.log('[vnc-proxy] ' + line); } catch (e) {}
}

/* Map a connected socket to its owning pid + comm via /proc/net/tcp. */
function peerOwner(sock) {
  try {
    const rip = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    const rport = sock.remotePort;
    if (!rip || !rport) return 'no-peer-info';
    const parts = rip.split('.').map(Number);
    if (parts.length !== 4) return 'peer-v6 ' + rip + ':' + rport;
    const hexIp =
      parts[3].toString(16).padStart(2, '0') +
      parts[2].toString(16).padStart(2, '0') +
      parts[1].toString(16).padStart(2, '0') +
      parts[0].toString(16).padStart(2, '0');
    const localKey = hexIp + ':' + rport.toString(16).padStart(4, '0');
    const lines = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n');
    let inode = null;
    for (const line of lines) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      if (f[1] === localKey && f[2].endsWith(':170C') && f[3] === '01') { inode = f[9]; break; }
    }
    if (!inode) return 'inode-not-found';
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let fds;
      try { fds = fs.readdirSync('/proc/' + pid + '/fd'); } catch (e) { continue; }
      for (const fd of fds) {
        let link = '';
        try { link = fs.readlinkSync('/proc/' + pid + '/fd/' + fd); } catch (e) { continue; }
        if (link === 'socket:[' + inode + ']') {
          let comm = '';
          try { comm = fs.readFileSync('/proc/' + pid + '/comm', 'utf8').trim(); } catch (e) {}
          return 'pid=' + pid + ' comm=' + comm + ' inode=' + inode;
        }
      }
    }
    return 'inode=' + inode + ' owner-not-found';
  } catch (e) {
    return 'lookup-error ' + e.message;
  }
}

const server = net.createServer((client) => {
  const owner = peerOwner(client);
  const t0 = Date.now();
  const up = net.connect({ host: '127.0.0.1', port: TARGET_PORT });
  up.setNoDelay(true);
  client.setNoDelay(true);

  let decided = false;
  let garbage = false;
  let pending = [];
  let total = 0;

  const decide = () => {
    if (decided) return;
    decided = true;
    client.setTimeout(0);
    const first = Buffer.concat(pending);
    pending = null;
    let cls;
    if (first.length === 0) cls = 'SILENT(server-first: noVNC via bridge / probe)';
    else if (first.subarray(0, 4).toString('latin1') === 'RFB ') cls = 'RFB-plain';
    else if (first.subarray(0, 4).toString('latin1') === 'GET ') cls = 'GET-ws';
    else cls = 'GARBAGE hex=' + first.toString('hex').slice(0, 48) +
               ' ascii=' + JSON.stringify(first.toString('latin1').slice(0, 16));
    appendLog('conn from ' + client.remoteAddress + ':' + client.remotePort +
      ' owner[' + owner + '] class=' + cls + ' afterMs=' + (Date.now() - t0));
    if (cls.indexOf('GARBAGE') === 0) {
      garbage = true;
      try { client.destroy(); } catch (e) {}
      try { up.destroy(); } catch (e) {}
      return;
    }
    if (first.length && up.writable) up.write(first);
  };

  client.setTimeout(2000);
  client.on('timeout', () => { if (!decided) decide(); });

  client.on('data', (d) => {
    if (!decided) {
      pending.push(d);
      total += d.length;
      if (total >= 4) decide();
      return;
    }
    if (garbage) return;
    if (!up.destroyed && up.writable) up.write(d);
  });

  up.on('data', (d) => {
    if (!garbage && client.writable) client.write(d);
  });

  const cleanup = () => { try { client.destroy(); } catch (e) {} try { up.destroy(); } catch (e) {} };
  client.on('close', cleanup);
  client.on('error', cleanup);
  up.on('close', () => { try { client.destroy(); } catch (e) {} });
  up.on('error', () => { try { client.destroy(); } catch (e) {} });
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  appendLog('listening on 127.0.0.1:' + LISTEN_PORT + ' -> 127.0.0.1:' + TARGET_PORT);
});
