'use strict';

/**
 * Cloud Device v2 — Virtual RDP
 * A full Linux desktop (Xvfb + fluxbox + Chromium) streamed to the browser
 * with noVNC. Every touch / click / scroll / keypress works anywhere on the
 * screen, exactly like RDP — VNC does the input mapping natively.
 *
 * This server:
 *   - serves noVNC (the desktop viewer) at /
 *   - relays the browser WebSocket (/websockify) to the local VNC server :5900
 *   - serves a control panel at /panel (URL bar, auto clicker, restart)
 *   - keeps everything behind one password (ACCESS_PASSWORD)
 */

const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const express = require('express');
const { WebSocketServer } = require('ws');

const auth = require('./src/auth');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const NOVNC_DIR = process.env.NOVNC_DIR || '/usr/share/novnc';
const DISPLAY = process.env.DISPLAY || ':0';
let SCREEN_W = parseInt(process.env.SCREEN_WIDTH || '1024', 10);
let SCREEN_H = parseInt(process.env.SCREEN_HEIGHT || '576', 10);
// Free-plan guard: keep the reported screen within the light desktop size.
// start-desktop.sh caps the real Xvfb the same way; set SCREEN_PROFILE=full on a paid plan.
if ((process.env.SCREEN_PROFILE || 'free') !== 'full') {
  SCREEN_W = Math.min(SCREEN_W, 1024);
  SCREEN_H = Math.min(SCREEN_H, 576);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)); }
  catch (e) { res.status(400).json({ error: String(e.message || e) }); }
};

/* ---------------- login page ---------------- */

const LOGIN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in — Virtual RDP</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0d1117;color:#e6e9f0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  .card{background:#161b26;border:1px solid #2a3142;border-radius:14px;padding:32px;width:min(340px,90vw)}
  h1{font-size:18px;margin:0 0 4px}p{margin:0 0 18px;color:#8b93a7;font-size:13px}
  input{width:100%;box-sizing:border-box;background:#1c2230;color:#e6e9f0;border:1px solid #2a3142;
        border-radius:10px;padding:12px;font-size:15px}
  button{width:100%;margin-top:14px;background:#4f8cff;border:0;border-radius:10px;
         padding:12px;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
  .err{color:#ff6b6b;font-size:13px;min-height:18px;margin-top:10px}
</style></head>
<body><div class="card">
  <h1>Virtual RDP</h1><p>Enter the access password to open the desktop.</p>
  <form id="f"><input id="p" type="password" placeholder="Access password" autofocus autocomplete="current-password">
  <button type="submit">Sign in</button><div class="err" id="e"></div></form>
</div>
<script>
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const r = await fetch('/api/login', { method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ password: document.getElementById('p').value }) });
  if (r.ok) location.href = '/';
  else document.getElementById('e').textContent = 'Wrong password';
});
</script></body></html>`;

app.get('/login', (req, res) => {
  if (!auth.isEnabled()) return res.redirect('/');
  res.type('html').send(LOGIN_PAGE);
});
app.post('/api/login', auth.loginHandler);

/* Render health check — must stay public */
app.get('/healthz', (req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

/* ---------------- auth gate for everything below ---------------- */

app.use(auth.middleware);

/* ---------------- routes ---------------- */

/* ---------------- boot / launcher page (root) ----------------
 * Solves the free-plan cold-start experience:
 *   1. Renders a "Starting your cloud desktop..." screen instead of
 *      redirecting straight into noVNC (which would show "Failed to
 *      connect" while x11vnc is still booting).
 *   2. Polls /api/status until x11 AND vnc are really up, then embeds the
 *      full-screen VNC viewer.
 *   3. Keeps a 4-minute heartbeat while the tab is open so the Render free
 *      container does not spin down mid-session (15 min idle limit).       */
const WAIT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Virtual RDP</title>
<style>
  body{margin:0;background:#0d1117;color:#e6e9f0;height:100vh;overflow:hidden;
       font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  #boot{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;
        justify-content:center;gap:14px;z-index:10}
  .spin{width:44px;height:44px;border:4px solid #2a3142;border-top-color:#4f8cff;
        border-radius:50%;animation:sp 1s linear infinite}
  @keyframes sp{to{transform:rotate(360deg)}}
  h1{font-size:18px;margin:0}
  p{margin:0;color:#8b93a7;font-size:13px;text-align:center;max-width:84vw;line-height:1.5}
  a{color:#4f8cff;text-decoration:none}
  #elapsed{color:#4f8cff;font-size:13px;font-variant-numeric:tabular-nums}
  #retry{display:none;background:#4f8cff;border:0;border-radius:10px;padding:10px 18px;
         color:#fff;font-size:14px;cursor:pointer}
  #stage{position:fixed;inset:0;display:none}
  iframe{border:0;width:100%;height:100%}
  #panelBtn{position:fixed;top:8px;right:8px;z-index:20;background:rgba(22,27,38,.8);
            color:#8b93a7;border:1px solid #2a3142;border-radius:8px;padding:5px 11px;
            font-size:12px;text-decoration:none;opacity:.75}
  #panelBtn:hover{color:#e6e9f0;opacity:1}
</style></head>
<body>
<div id="stage"><iframe id="vnc" allow="clipboard-read; clipboard-write"
  src="/vnc.html?autoconnect=true&amp;reconnect=true&amp;reconnect_delay=2000&amp;resize=scale&amp;path=websockify"></iframe></div>
<div id="boot">
  <div class="spin"></div>
  <h1>Starting your cloud desktop…</h1>
  <p>Free-plan containers sleep when idle — cold start can take up to 60 seconds.<br>
     This page connects automatically. Keep it open.</p>
  <div id="elapsed">0 s</div>
  <button id="retry" onclick="location.reload()">Retry now</button>
  <p><a href="/vnc.html?autoconnect=true&amp;reconnect=true&amp;reconnect_delay=2000&amp;resize=scale&amp;path=websockify">Open desktop view directly</a>
     &nbsp;·&nbsp; <a href="/panel">Control panel</a></p>
</div>
<a id="panelBtn" href="/panel" style="display:none">Panel</a>
<script>
var stage=document.getElementById('stage'),boot=document.getElementById('boot'),
    elapsedEl=document.getElementById('elapsed'),retryBtn=document.getElementById('retry'),
    panelBtn=document.getElementById('panelBtn');
var started=Date.now(),ready=false,consecFail=0;
function elapsed(){return Math.round((Date.now()-started)/1000)}
function showDesktop(){
  if(ready)return;ready=true;
  boot.style.display='none';stage.style.display='block';panelBtn.style.display='block';
}
function check(){
  fetch('/api/status',{cache:'no-store'}).then(function(r){
    if(!r.ok)throw new Error('http '+r.status);
    return r.json();
  }).then(function(d){
    consecFail=0;
    if(d&&d.x11&&d.vnc)showDesktop();
  }).catch(function(){consecFail++;});
}
check();
var fast=setInterval(function(){
  if(ready){clearInterval(fast);return;}
  elapsedEl.textContent=elapsed()+' s';
  if(consecFail>=15){
    elapsedEl.textContent='Backend not reachable ('+elapsed()+' s)';
    retryBtn.style.display='block';
  } else { check(); }
},2000);
/* Keep-alive heartbeat: one tiny request every 4 minutes keeps the free
   container awake for as long as this tab stays open (15 min idle limit). */
setInterval(function(){ if(ready)check(); },240000);
/* After 2 minutes with no backend, surface the retry button. */
setTimeout(function(){
  if(ready)return;
  retryBtn.style.display='block';
  elapsedEl.textContent='Still starting… ('+elapsed()+' s)';
},120000);
</script>
</body></html>`;

// Root = boot screen that auto-connects to the full desktop once it is ready.
app.get('/', (req, res) => {
  res.type('html').send(WAIT_PAGE);
});

app.get('/panel', (req, res) => res.sendFile(path.join(__dirname, 'public', 'panel.html')));

// Quick VNC reachability probe (127.0.0.1:5900)
function probeVnc() {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: 5900 });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, 800);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

app.get('/api/status', wrap(async () => {
  const all = [...clickers.values()];
  const xSock = '/tmp/.X11-unix/X' + String(DISPLAY).replace(/^:/, '').split('.')[0];
  return {
    ok: true,
    screen: { width: SCREEN_W, height: SCREEN_H },
    uptime: Math.round(process.uptime()),
    x11: fs.existsSync(xSock),
    vnc: await probeVnc(),
    clickersRunning: all.filter((c) => c.running).length,
    auth: auth.isEnabled() ? 'password' : 'off'
  };
}));

// Deep diagnostics: supervisor state, memory, processes, real logs.
function runCmd(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs || 10000 }, (err, stdout, stderr) => {
      resolve({
        err: err ? String(err.message || err).split('\n')[0] : null,
        out: String(stdout || '') + (stderr ? '\n[stderr] ' + String(stderr) : '')
      });
    });
  });
}

async function tailFile(p, n) {
  try {
    const t = await fs.promises.readFile(p, 'utf8');
    return t.slice(-n);
  } catch (e) { return '(' + p + ': ' + e.message + ')'; }
}

app.get('/api/diag', wrap(async () => {
  const [sup, ps, x11log, chrlog, suplog] = await Promise.all([
    runCmd('supervisorctl', ['-c', '/app/supervisord.conf', 'status']),
    runCmd('ps', ['-eo', 'pid,rss,etime,args', '--sort=-rss']),
    tailFile('/tmp/x11vnc.log', 5000),
    tailFile('/tmp/chromium.log', 3000),
    tailFile('/tmp/supervisord.log', 4000)
  ]);
  let mem = null;
  try {
    const mi = await fs.promises.readFile('/proc/meminfo', 'utf8');
    const avail = mi.match(/MemAvailable:\s+(\d+) kB/);
    const total = mi.match(/MemTotal:\s+(\d+) kB/);
    mem = {
      availableMB: avail ? Math.round(parseInt(avail[1], 10) / 1024) : null,
      totalMB: total ? Math.round(parseInt(total[1], 10) / 1024) : null
    };
  } catch (e) {}
  return {
    ok: true,
    supervisor: sup.out + (sup.err ? '\n[err] ' + sup.err : ''),
    mem: mem,
    psTop: ps.out.split('\n').slice(0, 14).join('\n'),
    x11vncLog: x11log,
    chromiumLog: chrlog,
    logTail: suplog
  };
}));

/* static: our panel + the noVNC client (installed by the Docker image) */
app.use(express.static(path.join(__dirname, 'public')));
if (fs.existsSync(NOVNC_DIR)) {
  app.use(express.static(NOVNC_DIR));
}

/* ---------------- xdotool helpers (drive the real desktop) ---------------- */

function xdo(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile('xdotool', args, { env: Object.assign({}, process.env, { DISPLAY: DISPLAY }), timeout: timeoutMs || 15000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).split('\n')[0]));
        resolve(String(stdout || ''));
      });
  });
}

async function focusChromium() {
  try {
    await xdo(['search', '--onlyvisible', '--class', '.*hromium.*', 'windowactivate', '--sync']);
  } catch (e) { /* window may not exist yet — keys will go to whatever has focus */ }
}

// xdotool key names differ slightly from common names
function keySym(name) {
  const map = {
    enter: 'Return', backspace: 'BackSpace', esc: 'Escape', escape: 'Escape',
    up: 'Up', down: 'Down', left: 'Left', right: 'Right',
    pageup: 'Page_Up', pagedown: 'Page_Down', home: 'Home', end: 'End',
    space: 'space', tab: 'Tab', delete: 'Delete'
  };
  return map[String(name).toLowerCase()] || String(name);
}

/* ---------------- API: remote control ---------------- */

// Open a URL: types it into Chromium's address bar and presses Enter.
app.post('/api/nav', wrap(async (req) => {
  let url = String((req.body || {}).url || '').trim();
  if (!url) throw new Error('URL is required');
  if (!/^(https?:\/\/|about:)/i.test(url) && !/^[\w-]+(\.[\w-]+)+/.test(url) && !url.includes(' ')) url = 'https://' + url;
  if (url.includes(' ') && !/^https?:/i.test(url)) {
    url = 'https://www.google.com/search?q=' + encodeURIComponent(url);
  }
  await focusChromium();
  await xdo(['key', '--clearmodifiers', 'ctrl+l']);
  await sleep(400);
  await xdo(['type', '--delay', '20', '--', url]);
  await sleep(250);
  await xdo(['key', '--clearmodifiers', 'Return']);
  return { ok: true, url: url };
}));

// Press a key (e.g. "Return", "BackSpace", "ctrl+t", "ctrl+w").
app.post('/api/key', wrap(async (req) => {
  const raw = String((req.body || {}).key || '').trim();
  if (!raw || raw.length > 40 || /[;&|`$]/.test(raw)) throw new Error('Invalid key');
  await focusChromium();
  await xdo(['key', '--clearmodifiers', keySym(raw)]);
  return { ok: true };
}));

// Single manual tap at desktop coordinates.
app.post('/api/click', wrap(async (req) => {
  const b = req.body || {};
  const x = Math.max(0, Math.round(Number(b.x) || 0));
  const y = Math.max(0, Math.round(Number(b.y) || 0));
  if (x > SCREEN_W || y > SCREEN_H) throw new Error('Coordinates outside the screen');
  await xdo(['mousemove', '--sync', String(x), String(y), 'click', b.button === 'right' ? '3' : '1']);
  return { ok: true };
}));

// Restart Chromium if it ever freezes or went FATAL (supervisorctl works even then).
app.post('/api/restart-chrome', wrap(async () => {
  let via = 'supervisorctl';
  const ok = await new Promise((resolve) => {
    execFile('supervisorctl', ['-c', '/app/supervisord.conf', 'restart', 'chromium'],
      { timeout: 20000 }, (err) => resolve(!err));
  });
  if (!ok) {
    via = 'pkill';
    await new Promise((resolve) => execFile('pkill', ['-f', 'chromium'], { timeout: 10000 }, () => resolve()));
  }
  await sleep(1500);
  return { ok: true, via: via };
}));

/* ---------------- auto clicker (desktop-level, via xdotool) ---------------- */

const clickers = new Map();
const MAX_RUNNING = 3;

function serialize(s) {
  return {
    id: s.id, name: s.name, x: s.x, y: s.y,
    intervalMs: s.intervalMs, button: s.button, dbl: s.dbl,
    max: s.max, running: s.running, clicks: s.clicks,
    lastError: s.lastError, stoppedReason: s.stoppedReason
  };
}

app.get('/api/clickers', (req, res) => res.json([...clickers.values()].map(serialize)));

app.post('/api/clickers', wrap(async (req) => {
  const b = req.body || {};
  const s = {
    id: Math.random().toString(36).slice(2, 10),
    name: String(b.name || 'Clicker').slice(0, 60),
    x: Math.max(0, Math.round(Number(b.x) || 0)),
    y: Math.max(0, Math.round(Number(b.y) || 0)),
    intervalMs: Math.min(3600000, Math.max(100, parseInt(b.intervalMs, 10) || 1000)),
    button: b.button === 'right' ? 'right' : 'left',
    dbl: !!b.dbl,
    max: Math.max(0, parseInt(b.max, 10) || 0),
    running: false, clicks: 0, timer: null,
    lastError: null, stoppedReason: null, errors: 0
  };
  if (s.x > SCREEN_W || s.y > SCREEN_H) throw new Error('Coordinates outside the screen (' + SCREEN_W + 'x' + SCREEN_H + ')');
  clickers.set(s.id, s);
  return serialize(s);
}));

app.post('/api/clickers/:id/start', wrap(async (req) => {
  const s = clickers.get(req.params.id);
  if (!s) throw new Error('Clicker not found');
  if (!s.running) {
    const running = [...clickers.values()].filter((c) => c.running).length;
    if (running >= MAX_RUNNING) throw new Error('Max ' + MAX_RUNNING + ' clickers running — stop one first');
    startClicker(s);
  }
  return serialize(s);
}));

app.post('/api/clickers/:id/stop', wrap(async (req) => {
  const s = clickers.get(req.params.id);
  if (!s) throw new Error('Clicker not found');
  stopClicker(s.id, 'stopped manually');
  return serialize(s);
}));

app.delete('/api/clickers/:id', wrap(async (req) => {
  stopClicker(req.params.id);
  clickers.delete(req.params.id);
  return { ok: true };
}));

function startClicker(s) {
  if (s.running) return;
  s.running = true; s.clicks = 0; s.errors = 0;
  s.lastError = null; s.stoppedReason = null;
  const tick = async () => {
    if (!s.running) return;
    try {
      const btn = s.button === 'right' ? '3' : '1';
      const args = ['mousemove', '--sync', String(s.x), String(s.y)];
      if (s.dbl) args.push('click', '--repeat', '2', '--delay', '80', btn);
      else args.push('click', btn);
      await xdo(args, 10000);
      s.clicks += 1; s.errors = 0; s.lastError = null;
      if (s.max && s.clicks >= s.max) {
        stopClicker(s.id, 'finished: ' + s.clicks + ' clicks');
        return;
      }
    } catch (e) {
      s.errors += 1;
      s.lastError = String(e.message || e).slice(0, 200);
      if (s.errors >= 5) {
        stopClicker(s.id, 'stopped after repeated errors');
        return;
      }
    }
    if (!s.running) return;
    s.timer = setTimeout(tick, s.intervalMs);
  };
  s.timer = setTimeout(tick, 0);
}

function stopClicker(id, reason) {
  const s = clickers.get(id);
  if (!s) return;
  if (s.timer) { clearTimeout(s.timer); s.timer = null; }
  s.running = false;
  if (reason) s.stoppedReason = String(reason).slice(0, 200);
}

/* ---------------- WebSocket relay: browser  <->  x11vnc :5900 ---------------- */

// Standard websockify architecture (same as every noVNC deployment):
//   browser <-> WebSocket terminated HERE by the `ws` library
//           <-> plain RFB TCP stream to 127.0.0.1:5900 (x11vnc)
//
// Why not let x11vnc speak WebSocket itself (raw pipe)?  Debian's x11vnc
// (libvncserver 0.9.13) ECHOES `Sec-WebSocket-Protocol: binary` even when the
// client requested NO subprotocol.  noVNC 1.3+ connects with protocols=[] so
// the response violates RFC 6455 and Chrome kills the socket (close 1006,
// "Failed to connect to server").  Terminating the WebSocket here fixes that,
// and x11vnc then sees a normal RFB client (its most tested code path —
// auto-detected: it only enters websocket mode when the first bytes are HTTP).
const wss = new WebSocketServer({
  noServer: true,
  // echo a subprotocol ONLY if the client requested one (RFC 6455 §4.2.2)
  handleProtocols: (protocols) =>
    protocols && protocols.size ? (protocols.has('binary') ? 'binary' : [...protocols][0]) : false
});

const server = http.createServer(app);

server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/websockify')) { socket.destroy(); return; }
  if (!auth.isAuthed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => bridge(ws));
});

function bridge(ws) {
  const vnc = net.connect({ host: '127.0.0.1', port: 5900 });
  vnc.setNoDelay(true);

  vnc.on('data', (buf) => {
    if (ws.readyState === ws.OPEN) {
      try { ws.send(buf, { binary: true }); } catch (e) { /* client gone */ }
    }
  });
  vnc.on('error', () => { try { ws.close(); } catch (e) {} });
  vnc.on('close', () => { try { ws.close(); } catch (e) {} });

  ws.on('message', (data) => {
    if (vnc.writable) vnc.write(Buffer.isBuffer(data) ? data : Buffer.from(data));
  });
  ws.on('close', () => vnc.destroy());
  ws.on('error', () => vnc.destroy());
}

/* ---------------- start ---------------- */

const PORT = parseInt(process.env.PORT || '10000', 10);
server.listen(PORT, '0.0.0.0', () => {
  console.log('[cloud-device] Virtual RDP control server on :' + PORT);
  console.log('[cloud-device] desktop ' + SCREEN_W + 'x' + SCREEN_H + ' on display ' + DISPLAY);
  console.log('[cloud-device] password protection: ' + (auth.isEnabled() ? 'ON' : 'OFF (set ACCESS_PASSWORD!)'));
});

process.on('SIGTERM', () => {
  for (const id of [...clickers.keys()]) stopClicker(id, 'server stopping');
  process.exit(0);
});
process.on('uncaughtException', (e) => console.error('[uncaught]', e && e.message));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && (e.message || e)));
