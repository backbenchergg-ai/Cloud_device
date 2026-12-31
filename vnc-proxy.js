'use strict';

/* Guard + diagnostic TCP proxy in front of x11vnc (v2).
 *
 * Findings so far (live container):
 *  - Render's platform port-scanner sends "HEAD / HTTP/1.1" to EVERY open
 *    port every few seconds. libvncserver kills such connections with
 *    "webSocketsHandshake: invalid client header" (first 4 bytes are not
 *    "RFB " or "GET ").
 *  - Debian's x11vnc with -localhost appears to bind ::1 only, so upstream
 *    connects to 127.0.0.1 get ECONNREFUSED. v2 tries 127.0.0.1 first and
 *    falls back to ::1 automatically, remembering what worked.
 *
 * Behavior:
 *   - listens on 127.0.0.1:5900 (all existing clients keep working)
 *   - forwards to the real x11vnc on 5901 (auto v4/v6)
 *   - resolves the PEER pid/comm from /proc at accept time (best effort)
 *   - classifies first bytes: RFB / GET / SILENT / GARBAGE (+ hex dump)
 *   - drops GARBAGE clients; everything else is forwarded transparently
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
    if (parts.length !== 4) return 'peer ' + rip + ':' + rport;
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
      if (f[1] === localKey && (f[2].endsWith(':170C') || f[2].endsWith(':170D')) && f[3] === '01') { inode = f[9]; break; }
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
    return 'inode=' + inode + ' owner-not-found(netns sidecar?)';
  } catch (e) {
    return 'lookup-error ' + e.message;
  }
}

/* Upstream host: remembered across connections; auto-detect v4 vs v6. */
let upHost = null; // null = not yet detected
function connectUp(cb) {
  const hosts = upHost ? [upHost] : ['127.0.0.1', '::1'];
  let i = 0;
  const attempt = () => {
    if (i >= hosts.length) return cb(null);
    const host = hosts[i++];
    const s = net.connect({ host: host, port: TARGET_PORT });
    s.once('connect', () => { if (!upHost) appendLog('upstream connected via ' + host + ':' + TARGET_PORT); upHost = host; cb(s); });
    s.once('error', (e) => {
      appendLog('upstream ' + host + ':' + TARGET_PORT + ' failed: ' + (e.code || e.message));
      try { s.destroy(); } catch (err) {}
      attempt();
    });
  };
  attempt();
}

const server = net.createServer((client) => {
  const owner = peerOwner(client);
  const t0 = Date.now();
  client.setNoDelay(true);

  let up = null;
  let decided = false;
  let garbage = false;
  let pending = [];
  let firstForUp = null; // bytes to replay once upstream is ready

  connectUp((socket) => {
    if (!socket) {
      appendLog('conn from ' + client.remoteAddress + ':' + client.remotePort +
        ' owner[' + owner + '] NO UPSTREAM (x11vnc not listening on 5901?)');
      try { client.destroy(); } catch (e) {}
      return;
    }
    up = socket;
    up.setNoDelay(true);
    up.on('data', (d) => {
      if (!garbage && client.writable) client.write(d);
    });
    up.on('error', (e) => {
      appendLog('upstream error ' + (e.code || e.message) + ' owner[' + owner + ']');
      try { client.destroy(); } catch (err) {}
    });
    up.on('close', () => { try { client.destroy(); } catch (err) {} });
    if (firstForUp && up.writable) { up.write(firstForUp); firstForUp = null; }
  });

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
      if (up) { try { up.destroy(); } catch (e) {} }
      try { client.destroy(); } catch (e) {}
      return;
    }
    if (first.length) {
      if (up && up.writable) up.write(first);
      else firstForUp = first;
    }
  };

  client.setTimeout(2000);
  client.on('timeout', () => { if (!decided) decide(); });

  client.on('data', (d) => {
    if (!decided) {
      pending.push(d);
      let total = 0;
      for (const b of pending) total += b.length;
      if (total >= 4) decide();
      return;
    }
    if (garbage) return;
    if (up && up.writable) up.write(d);
  });

  const cleanup = () => { try { client.destroy(); } catch (e) {} if (up) { try { up.destroy(); } catch (e) {} } };
  client.on('close', cleanup);
  client.on('error', cleanup);
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  appendLog('v2 listening on 127.0.0.1:' + LISTEN_PORT + ' -> x11vnc :' + TARGET_PORT + ' (auto v4/v6)');
});
