'use strict';

/**
 * Cloud Device — cloud browser (RDP-style control of a real Chromium)
 * + Google login support (persistent profile) + Android-style multi-point auto clicker.
 *
 * Streaming: Chrome DevTools Protocol screencast -> JPEG frames over WebSocket.
 * Input: mouse/keyboard forwarded from the web UI to the remote page.
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { chromium } = require('playwright');

// ---------- config ----------
const PORT = parseInt(process.env.PORT || '10000', 10);
const PROFILE_DIR = process.env.PROFILE_DIR || path.join(__dirname, 'data', 'profiles');
const VIEWPORT = {
  width: Math.min(3840, Math.max(320, parseInt(process.env.VIEWPORT_WIDTH || '1920', 10))),
  height: Math.min(2160, Math.max(240, parseInt(process.env.VIEWPORT_HEIGHT || '1080', 10)))
};
const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS || '1', 10);
const IDLE_SESSION_MS = parseInt(process.env.IDLE_SESSION_MS || '900000', 10);
const JPEG_QUALITY = Math.min(90, Math.max(30, parseInt(process.env.JPEG_QUALITY || '65', 10)));
const BASIC_USER = process.env.BASIC_AUTH_USER || '';
const BASIC_PASS = process.env.BASIC_AUTH_PASS || '';
const AUTH_ON = Boolean(BASIC_USER && BASIC_PASS);

const app = express();
app.use(express.json({ limit: '256kb' }));
app.disable('x-powered-by');

// ---------- auth ----------
function checkBasic(req) {
  if (!AUTH_ON) return true;
  const hdr = req.headers.authorization || '';
  if (hdr.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(hdr.slice(6), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      return decoded.slice(0, idx) === BASIC_USER && decoded.slice(idx + 1) === BASIC_PASS;
    } catch (e) { return false; }
  }
  return false;
}

app.use((req, res, next) => {
  if (req.path === '/healthz') return next();
  if (checkBasic(req)) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="cloud-device"');
  res.status(401).send('Authentication required. Set BASIC_AUTH_USER and BASIC_AUTH_PASS in Render, or remove them.');
});

// one-time tokens so the browser tab can open an authenticated WebSocket
const tokens = new Map();
app.get('/api/token', (req, res) => {
  const tk = crypto.randomBytes(24).toString('hex');
  tokens.set(tk, Date.now() + 60000);
  res.json({ token: tk });
});

app.get('/healthz', (req, res) => res.json({ ok: true, sessions: sessions.size, viewport: VIEWPORT }));

app.get('/api/status', (req, res) => {
  res.json({
    ok: true,
    viewport: VIEWPORT,
    maxSessions: MAX_SESSIONS,
    sessions: [...sessions.keys()],
    auto: Object.fromEntries([...sessions.entries()].map(([id, s]) => [id, s.auto ? { running: true, clicks: s.auto.clicks } : { running: false }]))
  });
});

app.post('/api/session/:id/autoclicker', async (req, res) => {
  try {
    const s = await getSession(req.params.id);
    startAuto(s, req.body || {});
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/session/:id/autoclicker', async (req, res) => {
  const s = sessions.get(req.params.id);
  if (s) stopAuto(s);
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, 'public')));

// ---------- browser sessions ----------
const sessions = new Map();

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function safeName(id) { return String(id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'main'; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function broadcast(sessionId, msg) {
  const s = sessions.get(sessionId);
  if (!s) return;
  let raw;
  try { raw = JSON.stringify(msg); } catch (e) { return; }
  for (const ws of s.watchers) {
    if (ws.readyState === 1) { try { ws.send(raw); } catch (e) { /* ignore */ } }
  }
}

function sendErr(ws, message) {
  try { ws.send(JSON.stringify({ t: 'error', message: String(message || 'error') })); } catch (e) { /* ignore */ }
}

function normalizeUrl(input) {
  let u = String(input || '').trim();
  if (!u) return 'https://www.google.com';
  if (/^(https?:\/\/|about:|data:|file:)/i.test(u)) return u;
  if (!u.includes(' ') && /^[\w-]+(\.[\w-]+)+(:\d+)?([\/?#]\S*)?$/.test(u)) return 'https://' + u;
  return 'https://www.google.com/search?q=' + encodeURIComponent(u);
}

async function getSession(id) {
  const existing = sessions.get(id);
  if (existing) return existing;
  if (sessions.size >= MAX_SESSIONS) throw new Error('Session limit reached (MAX_SESSIONS=' + MAX_SESSIONS + '). Wait for idle sessions to close.');

  const userDataDir = path.join(PROFILE_DIR, safeName(id));
  fs.mkdirSync(userDataDir, { recursive: true });

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    viewport: VIEWPORT,
    locale: 'en-US',
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--mute-audio',
      '--force-device-scale-factor=1'
    ]
  });

  const page = context.pages()[0] || await context.newPage();
  const s = { id: id, context: context, page: page, cdp: null, watchers: new Set(), auto: null, created: Date.now(), lastActive: Date.now() };
  sessions.set(id, s);

  try {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  } catch (e) { /* ignore */ }

  context.on('close', () => { stopAuto(s); sessions.delete(id); });
  context.on('page', (p) => {
    if (!p.isClosed() && p !== s.page) switchToPage(s, p).catch(() => {});
  });

  await wireScreencast(s, page);

  page.goto('https://www.google.com', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
  return s;
}

async function wireScreencast(s, page) {
  if (s.cdp) {
    try { await s.cdp.send('Page.stopScreencast'); } catch (e) { /* ignore */ }
    try { await s.cdp.detach(); } catch (e) { /* ignore */ }
  }
  s.page = page;
  s.cdp = await s.context.newCDPSession(page);

  s.cdp.on('Page.screencastFrame', async (frame) => {
    const meta = frame.metadata || {};
    broadcast(s.id, { t: 'frame', data: frame.data, w: meta.deviceWidth || VIEWPORT.width, h: meta.deviceHeight || VIEWPORT.height });
    try { await s.cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }); } catch (e) { /* ignore */ }
  });

  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) broadcast(s.id, { t: 'info', url: page.url() });
  });
  page.once('close', () => {
    if (s.page === page) handlePageClose(s, page).catch(() => {});
  });

  await s.cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: JPEG_QUALITY,
    maxWidth: VIEWPORT.width,
    maxHeight: VIEWPORT.height,
    everyNthFrame: 1
  }).catch(() => {});
}

async function switchToPage(s, page) {
  if (!page || page.isClosed()) return;
  await wireScreencast(s, page);
  broadcast(s.id, { t: 'info', url: page.url() });
}

async function handlePageClose(s, closed) {
  const others = s.context.pages().filter((p) => !p.isClosed() && p !== closed);
  if (others.length) {
    await switchToPage(s, others[others.length - 1]);
    return;
  }
  const fresh = await s.context.newPage().catch(() => null);
  if (fresh) {
    await wireScreencast(s, fresh);
    broadcast(s.id, { t: 'info', url: fresh.url() });
  } else {
    stopAuto(s);
    sessions.delete(s.id);
    try { await s.context.close(); } catch (e) { /* ignore */ }
  }
}

// ---------- mouse / keyboard ----------
async function applyMouse(s, msg) {
  const vp = s.page.viewportSize() || VIEWPORT;
  const x = clamp(Math.round((Number(msg.x) || 0) * vp.width), 0, vp.width - 1);
  const y = clamp(Math.round((Number(msg.y) || 0) * vp.height), 0, vp.height - 1);
  const m = s.page.mouse;
  const button = ['left', 'right', 'middle'].includes(msg.button) ? msg.button : 'left';
  const clickCount = msg.clickCount === 2 ? 2 : 1;
  switch (msg.act) {
    case 'move': await m.move(x, y); break;
    case 'down': await m.move(x, y); await m.down({ button: button, clickCount: clickCount }); break;
    case 'up': await m.up({ button: button, clickCount: clickCount }); break;
    case 'click': await m.move(x, y); await m.click(x, y, { button: button, clickCount: clickCount }); break;
    case 'wheel': await m.wheel({ deltaX: Number(msg.dx) || 0, deltaY: Number(msg.dy) || 0 }); break;
    default: throw new Error('unknown mouse act: ' + msg.act);
  }
}

// ---------- auto clicker (Auto Clicker 4 style: multi-step sequences) ----------
function validateSteps(rawSteps) {
  const list = Array.isArray(rawSteps) ? rawSteps.slice(0, 50) : [];
  return list.map((st) => ({
    action: ['click', 'double', 'longpress', 'swipe'].includes(st.action) ? st.action : 'click',
    x: Math.round(Number(st.x) || 0),
    y: Math.round(Number(st.y) || 0),
    x2: Math.round(Number(st.x2) || 0),
    y2: Math.round(Number(st.y2) || 0),
    button: ['left', 'right', 'middle'].includes(st.button) ? st.button : 'left',
    delayAfterMs: clamp(parseInt(st.delayAfterMs, 10) || 0, 0, 600000),
    holdMs: clamp(parseInt(st.holdMs, 10) || 800, 50, 60000),
    durationMs: clamp(parseInt(st.durationMs, 10) || 400, 50, 60000),
    jitterPx: clamp(parseInt(st.jitterPx, 10) || 0, 0, 200)
  }));
}

function sleepInterruptible(s, state, ms) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (s.auto !== state || Date.now() - t0 >= ms) { clearInterval(iv); resolve(); }
    }, 80);
  });
}

async function runStep(s, st) {
  const vp = s.page.viewportSize() || VIEWPORT;
  const jx = st.jitterPx ? Math.round((Math.random() * 2 - 1) * st.jitterPx) : 0;
  const jy = st.jitterPx ? Math.round((Math.random() * 2 - 1) * st.jitterPx) : 0;
  const x = clamp(st.x + jx, 0, vp.width - 1);
  const y = clamp(st.y + jy, 0, vp.height - 1);
  const m = s.page.mouse;
  switch (st.action) {
    case 'click':
      await m.move(x, y); await m.click(x, y, { button: st.button });
      break;
    case 'double':
      await m.move(x, y); await m.click(x, y, { button: st.button, clickCount: 2 });
      break;
    case 'longpress':
      await m.move(x, y); await m.down({ button: st.button });
      await sleep(st.holdMs); await m.up({ button: st.button });
      break;
    case 'swipe': {
      const x2 = clamp(st.x2 + jx, 0, vp.width - 1);
      const y2 = clamp(st.y2 + jy, 0, vp.height - 1);
      await m.move(x, y); await m.down({ button: st.button });
      const n = Math.max(2, Math.ceil(st.durationMs / 25));
      for (let k = 1; k <= n; k++) {
        await m.move(x + ((x2 - x) * k) / n, y + ((y2 - y) * k) / n);
        await sleep(st.durationMs / n);
      }
      await m.up({ button: st.button });
      break;
    }
    default:
      throw new Error('unknown action: ' + st.action);
  }
}

function startAuto(s, cfg) {
  stopAuto(s);
  const steps = validateSteps(cfg.steps);
  if (!steps.length) throw new Error('Add at least one step to the auto clicker.');
  const cycles = clamp(parseInt(cfg.cycles, 10) || 0, 0, 1000000);
  const state = { clicks: 0, cycle: 0 };
  s.auto = state;
  broadcast(s.id, { t: 'ac', running: true, total: steps.length, cycles: cycles, clicks: 0 });

  (async () => {
    let err = null;
    try {
      while (s.auto === state) {
        for (let i = 0; i < steps.length && s.auto === state; i++) {
          broadcast(s.id, { t: 'ac', running: true, step: i + 1, total: steps.length, cycle: state.cycle + 1, cycles: cycles, clicks: state.clicks });
          await runStep(s, steps[i]);
          state.clicks += 1;
          if (steps[i].delayAfterMs) await sleepInterruptible(s, state, steps[i].delayAfterMs);
        }
        if (s.auto !== state) break;
        state.cycle += 1;
        if (cycles > 0 && state.cycle >= cycles) break;
        if (steps.every((st) => !st.delayAfterMs)) await sleepInterruptible(s, state, 1000);
      }
    } catch (e) { err = e; }
    if (s.auto === state) {
      s.auto = null;
      broadcast(s.id, { t: 'ac', running: false, clicks: state.clicks, error: err ? err.message : undefined });
    }
  })();
}

function stopAuto(s) {
  if (!s || !s.auto) return;
  const clicks = s.auto.clicks;
  s.auto = null;
  broadcast(s.id, { t: 'ac', running: false, clicks: clicks, stopped: true });
}

// ---------- websocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let ok = !AUTH_ON;
  if (AUTH_ON) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const tk = url.searchParams.get('token');
      if (tk && tokens.get(tk) > Date.now()) { tokens.delete(tk); ok = true; }
      else ok = checkBasic(req);
    } catch (e) { ok = false; }
  }
  if (!ok) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { ws.close(); return; }
  const sessionId = url.searchParams.get('session') || 'main';
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    ws.isAlive = true;
    try {
      switch (msg.t) {
        case 'attach': {
          const s = await getSession(sessionId);
          s.watchers.add(ws);
          s.lastActive = Date.now();
          ws.send(JSON.stringify({ t: 'info', url: s.page.url(), viewport: VIEWPORT, session: sessionId }));
          await s.cdp.send('Page.startScreencast', { format: 'jpeg', quality: JPEG_QUALITY, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 }).catch(() => {});
          break;
        }
        case 'mouse': {
          const s = sessions.get(sessionId);
          if (!s) throw new Error('no session - send attach first');
          s.lastActive = Date.now();
          await applyMouse(s, msg);
          break;
        }
        case 'key': {
          const s = sessions.get(sessionId);
          if (!s) break;
          s.lastActive = Date.now();
          const key = String(msg.key || '').slice(0, 40);
          if (!key) break;
          if (msg.act === 'down') await s.page.keyboard.down(key);
          else await s.page.keyboard.up(key);
          break;
        }
        case 'type': {
          const s = sessions.get(sessionId);
          if (!s) break;
          s.lastActive = Date.now();
          await s.page.keyboard.type(String(msg.text || '').slice(0, 5000), { delay: 12 });
          break;
        }
        case 'insert': {
          const s = sessions.get(sessionId);
          if (!s) break;
          s.lastActive = Date.now();
          await s.page.keyboard.insertText(String(msg.text || '').slice(0, 20000));
          break;
        }
        case 'nav': {
          const s = sessions.get(sessionId);
          if (!s) break;
          s.lastActive = Date.now();
          await s.page.goto(normalizeUrl(msg.url), { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
          broadcast(sessionId, { t: 'info', url: s.page.url() });
          break;
        }
        case 'back': { const s = sessions.get(sessionId); if (s) await s.page.goBack({ timeout: 60000 }).catch(() => {}); break; }
        case 'forward': { const s = sessions.get(sessionId); if (s) await s.page.goForward({ timeout: 60000 }).catch(() => {}); break; }
        case 'reload': { const s = sessions.get(sessionId); if (s) await s.page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {}); break; }
        case 'home': {
          const s = sessions.get(sessionId);
          if (s) { await s.page.goto('https://www.google.com', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {}); broadcast(sessionId, { t: 'info', url: s.page.url() }); }
          break;
        }
        case 'google-login': {
          const s = sessions.get(sessionId);
          if (s) { await s.page.goto('https://accounts.google.com', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {}); broadcast(sessionId, { t: 'info', url: s.page.url() }); }
          break;
        }
        case 'autoclicker-start': {
          const s = sessions.get(sessionId);
          if (!s) throw new Error('no session - send attach first');
          startAuto(s, msg.cfg || {});
          break;
        }
        case 'autoclicker-stop': { const s = sessions.get(sessionId); if (s) stopAuto(s); break; }
        default:
          sendErr(ws, 'unknown message type: ' + msg.t);
      }
    } catch (e) {
      sendErr(ws, e.message);
    }
  });

  ws.on('close', () => {
    const s = sessions.get(sessionId);
    if (s) s.watchers.delete(ws);
  });
});

// ---------- housekeeping ----------
const heartbeat = setInterval(() => {
  for (const [, s] of sessions) {
    for (const w of [...s.watchers]) {
      if (w.readyState !== 1) { s.watchers.delete(w); continue; }
      if (!w.isAlive) { w.terminate(); s.watchers.delete(w); continue; }
      w.isAlive = false;
      try { w.ping(); } catch (e) { /* ignore */ }
    }
  }
}, 30000);
heartbeat.unref();

const reaper = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of [...sessions.entries()]) {
    const hasLiveWatcher = [...s.watchers].some((w) => w.readyState === 1);
    if (!hasLiveWatcher && now - s.lastActive > IDLE_SESSION_MS) {
      console.log('[session ' + id + '] idle - closing browser (profile is kept)');
      stopAuto(s);
      sessions.delete(id);
      s.context.close().catch(() => {});
    }
  }
}, 60000);
reaper.unref();

async function shutdown() {
  console.log('shutting down...');
  for (const [, s] of [...sessions.entries()]) {
    stopAuto(s);
    try { await s.context.close(); } catch (e) { /* ignore */ }
  }
  sessions.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (e) => console.error('uncaught:', e && e.message));
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e && (e.message || e)));

server.listen(PORT, '0.0.0.0', () => {
  console.log('Cloud Device running on port ' + PORT + ' (viewport ' + VIEWPORT.width + 'x' + VIEWPORT.height + ')');
});
