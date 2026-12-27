import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDirectory = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || 10000);
const isProduction = process.env.NODE_ENV === 'production';
const accessPassword = process.env.CLOUD_DEVICE_PASSWORD || '';
const authRequired = Boolean(accessPassword);

if (isProduction && !authRequired) {
  console.error('CLOUD_DEVICE_PASSWORD is required when NODE_ENV=production. Set it in the Render environment.');
  process.exit(1);
}

const app = express();
const sessions = new Map();
const activity = [];
const authTokens = new Map();
let browser = null;
let browserLaunch = null;
let packagedRuntime = null;

app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function safeEqual(received, expected) {
  const receivedBuffer = Buffer.from(String(received || ''));
  const expectedBuffer = Buffer.from(String(expected || ''));
  return receivedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
}

function cookiesFrom(request) {
  return Object.fromEntries(
    String(request.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const separator = part.indexOf('=');
        return separator === -1
          ? [part, '']
          : [part.slice(0, separator), part.slice(separator + 1)];
      }),
  );
}

function validAuthToken(request) {
  if (!authRequired) return true;
  const token = cookiesFrom(request).cloud_device_session;
  const expiry = token ? authTokens.get(token) : null;
  if (!expiry || expiry < Date.now()) {
    if (token) authTokens.delete(token);
    return false;
  }
  return true;
}

function requireAuth(request, response, next) {
  if (validAuthToken(request)) return next();
  return response.status(401).json({ error: 'Please sign in to your CloudDevice workspace.' });
}

function recordActivity(type, message, sessionId = null) {
  activity.unshift({ id: crypto.randomUUID(), type, message, sessionId, createdAt: new Date().toISOString() });
  if (activity.length > 100) activity.length = 100;
}

function cleanBrowserUrl(value) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return String(value || '');
  }
}

function activityUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'about:' ? value : url.origin;
  } catch {
    return 'page';
  }
}

function isPrivateIp(address) {
  const version = net.isIP(address);
  if (!version) return false;
  if (version === 6) {
    const normalized = address.toLowerCase();
    return normalized === '::1' || normalized === '::' || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe80');
  }
  const parts = address.split('.').map(Number);
  return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
}

function normalizeUrl(value, { allowBlank = true } = {}) {
  const input = String(value || '').trim();
  if (!input && allowBlank) return 'about:blank';
  if (input === 'about:blank') return input;
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw httpError(400, 'Enter a valid URL, including https://');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw httpError(400, 'Only public HTTP and HTTPS websites can be opened.');
  }
  if (parsed.username || parsed.password) {
    throw httpError(400, 'Credentials in URLs are not allowed. Use the page login form instead.');
  }
  const allowLocalBrowser = process.env.ALLOW_LOCAL_BROWSER === 'true';
  if (!allowLocalBrowser && (isPrivateIp(parsed.hostname.replace(/^\[|\]$/g, '')) || ['localhost', 'localhost.localdomain'].includes(parsed.hostname.toLowerCase()))) {
    throw httpError(400, 'Local and private network addresses are not allowed. Set ALLOW_LOCAL_BROWSER=true only for local development.');
  }
  return parsed.toString();
}

async function getChromiumLaunchOptions() {
  const baseArgs = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
  if (process.env.CHROMIUM_EXECUTABLE_PATH) {
    return { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args: baseArgs };
  }
  // Use the npm-packaged browser by default so a Render build does not need to
  // download a browser from an external CDN. Playwright remains an option for
  // developers who already have its browser installed.
  if (process.env.CLOUD_DEVICE_CHROMIUM === 'playwright') return { args: baseArgs };
  if (!packagedRuntime) {
    const previousAwsEnvironment = process.env.AWS_EXECUTION_ENV;
    // The package uses this flag to include its bundled Linux shared libraries.
    // It is restored immediately after extraction; LD_LIBRARY_PATH remains set.
    process.env.AWS_EXECUTION_ENV = 'Lambda nodejs22.x';
    try {
      const { default: packagedChromium } = await import('@sparticuz/chromium');
      packagedRuntime = { executablePath: await packagedChromium.executablePath() };
    } finally {
      if (previousAwsEnvironment === undefined) delete process.env.AWS_EXECUTION_ENV;
      else process.env.AWS_EXECUTION_ENV = previousAwsEnvironment;
    }
  }
  return { executablePath: packagedRuntime.executablePath, args: baseArgs };
}

async function getBrowser() {
  if (browser?.isConnected()) return browser;
  if (!browserLaunch) {
    browserLaunch = (async () => {
      const options = await getChromiumLaunchOptions();
      const launchedBrowser = await chromium.launch({ headless: true, ...options });
      browser = launchedBrowser;
      launchedBrowser.on('disconnected', () => {
        browser = null;
          for (const session of sessions.values()) {
            stopAutomation(session);
            session.status = 'error';
            session.lastError = 'The browser runtime disconnected. Open a new browser session.';
          }
      });
      return launchedBrowser;
    })().finally(() => {
      browserLaunch = null;
    });
  }
  return browserLaunch;
}

function publicAutomation(automation) {
  if (!automation) return null;
  return {
    enabled: automation.enabled,
    intervalMs: automation.intervalMs,
    clicks: automation.clicks,
    startedAt: automation.startedAt,
    lastError: automation.lastError,
  };
}

function publicSession(session) {
  return {
    id: session.id,
    name: session.name,
    url: cleanBrowserUrl(session.page.url()),
    title: session.title || 'Untitled page',
    status: session.status,
    createdAt: session.createdAt,
    lastActivity: session.lastActivity,
    automation: publicAutomation(session.automation),
    lastError: session.lastError || null,
  };
}

function getSession(request, response, next) {
  const session = sessions.get(request.params.id);
  if (!session) return next(httpError(404, 'This browser session no longer exists.'));
  request.session = session;
  return next();
}

function touch(session) {
  session.lastActivity = new Date().toISOString();
}

function stopAutomation(session, reason = 'stopped') {
  const automation = session.automation;
  if (!automation) return;
  if (automation.timer) clearInterval(automation.timer);
  automation.enabled = false;
  automation.timer = null;
  if (reason === 'navigation') automation.lastError = 'Stopped because the page changed.';
}

async function updatePageMetadata(session) {
  try {
    session.title = await session.page.title();
  } catch {
    // The title is optional; the URL and screenshot are still useful during navigation.
  }
  touch(session);
}

async function navigate(session, value) {
  const url = normalizeUrl(value);
  if (url === 'about:blank') {
    stopAutomation(session, 'navigation');
    await session.page.goto('about:blank');
  } else {
    stopAutomation(session, 'navigation');
    await session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }
  await updatePageMetadata(session);
  recordActivity('navigation', `Opened ${activityUrl(session.page.url())}`, session.id);
  return publicSession(session);
}

async function getElements(session) {
  return session.page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll(
      'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]',
    ));
    return candidates
      .filter((element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      })
      .slice(0, 80)
      .map((element, index) => {
        const id = `cd-${index}`;
        element.setAttribute('data-cloud-device-id', id);
        const rect = element.getBoundingClientRect();
        const tag = element.tagName.toLowerCase();
        const type = element.getAttribute('type') || (tag === 'input' ? 'text' : '');
        const rawLabel = element.innerText || element.getAttribute('aria-label') ||
          element.getAttribute('placeholder') || element.getAttribute('name') || '';
        const label = rawLabel.trim().replace(/\s+/g, ' ').slice(0, 100) ||
          (tag === 'input' ? `${type || 'text'} field` : tag);
        return {
          id,
          tag,
          type,
          label,
          selector: `[data-cloud-device-id="${id}"]`,
          x: Math.round(rect.x + rect.width / 2),
          y: Math.round(rect.y + rect.height / 2),
        };
      });
  });
}

function targetFromBody(body) {
  const { elementId, selector } = body;
  if (elementId) {
    if (!/^cd-\d+$/.test(String(elementId))) throw httpError(400, 'Choose a valid page element.');
    return `[data-cloud-device-id="${elementId}"]`;
  }
  if (selector) {
    const value = String(selector).trim();
    if (value.length > 500) throw httpError(400, 'The CSS selector is too long.');
    return value;
  }
  throw httpError(400, 'Choose a page element or provide a CSS selector.');
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, browserConnected: Boolean(browser?.isConnected()), sessions: sessions.size });
});

app.post('/api/auth/login', (req, res) => {
  if (!authRequired) return res.json({ authenticated: true, authRequired: false });
  if (!safeEqual(req.body?.password, accessPassword)) {
    return res.status(401).json({ error: 'That access password is not correct.' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  authTokens.set(token, Date.now() + 8 * 60 * 60 * 1000);
  const secure = isProduction ? '; Secure' : '';
  res.setHeader('Set-Cookie', `cloud_device_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure}`);
  return res.json({ authenticated: true, authRequired: true });
});

app.get('/api/auth/me', (req, res) => {
  res.json({ authenticated: validAuthToken(req), authRequired });
});

app.post('/api/auth/logout', (req, res) => {
  const token = cookiesFrom(req).cloud_device_session;
  if (token) authTokens.delete(token);
  res.setHeader('Set-Cookie', 'cloud_device_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ authenticated: false });
});

app.use('/api', requireAuth);

app.get('/api/sessions', (req, res) => {
  const items = Array.from(sessions.values()).map(publicSession);
  res.json({
    sessions: items,
    stats: {
      activeBrowsers: items.filter((session) => session.status === 'ready').length,
      activeAutomations: items.filter((session) => session.automation?.enabled).length,
      totalSessions: items.length,
    },
  });
});

app.post('/api/sessions', asyncRoute(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80) || 'Cloud browser';
  const initialUrl = normalizeUrl(req.body?.url, { allowBlank: true });
  const launchedBrowser = await getBrowser();
  const context = await launchedBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    acceptDownloads: false,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(30000);
  const session = {
    id: crypto.randomUUID(),
    name,
    context,
    page,
    status: 'ready',
    title: '',
    createdAt: new Date().toISOString(),
    lastActivity: new Date().toISOString(),
    automation: null,
    lastError: null,
  };
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      if (session.automation?.enabled) stopAutomation(session, 'navigation');
      touch(session);
    }
  });
  sessions.set(session.id, session);
  try {
    if (initialUrl !== 'about:blank') await navigate(session, initialUrl);
    else await page.goto('about:blank');
  } catch (error) {
    session.status = 'error';
    session.lastError = error.message;
    sessions.delete(session.id);
    await context.close().catch(() => {});
    throw error;
  }
  recordActivity('session', `Started “${name}”`, session.id);
  res.status(201).json({ session: publicSession(session) });
}));

app.get('/api/sessions/:id', getSession, asyncRoute(async (req, res) => {
  const session = req.session;
  await updatePageMetadata(session);
  res.json({ session: publicSession(session) });
}));

app.get('/api/sessions/:id/screenshot', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  if (session.status !== 'ready') throw httpError(409, session.lastError || 'This browser is not ready.');
  const image = await session.page.screenshot({ type: 'png', animations: 'disabled' });
  res.setHeader('Cache-Control', 'no-store');
  res.type('png').send(image);
}));

app.get('/api/sessions/:id/elements', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const elements = await getElements(session);
  res.json({ elements, url: cleanBrowserUrl(session.page.url()) });
}));

app.post('/api/sessions/:id/navigate', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const result = await navigate(session, req.body?.url);
  res.json({ session: result });
}));

app.post('/api/sessions/:id/history', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const action = String(req.body?.action || '');
  if (!['back', 'forward', 'reload'].includes(action)) throw httpError(400, 'Choose back, forward, or reload.');
  stopAutomation(session, 'navigation');
  if (action === 'back') await session.page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  if (action === 'forward') await session.page.goForward({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  if (action === 'reload') await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
  await updatePageMetadata(session);
  res.json({ session: publicSession(session) });
}));

app.post('/api/sessions/:id/click', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const { x, y } = req.body || {};
  if (x !== undefined || y !== undefined) {
    const horizontal = Number(x);
    const vertical = Number(y);
    const viewport = session.page.viewportSize();
    if (!Number.isFinite(horizontal) || !Number.isFinite(vertical) || horizontal < 0 || vertical < 0 ||
      horizontal > (viewport?.width || 0) || vertical > (viewport?.height || 0)) {
      throw httpError(400, 'Click coordinates are outside the browser viewport.');
    }
    await session.page.mouse.click(horizontal, vertical);
  } else {
    const selector = targetFromBody(req.body || {});
    await session.page.locator(selector).first().click({ timeout: 7000 });
  }
  await updatePageMetadata(session);
  recordActivity('click', 'Clicked a page element', session.id);
  res.json({ session: publicSession(session) });
}));

app.post('/api/sessions/:id/type', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const text = req.body?.text;
  if (typeof text !== 'string' || text.length > 4096) throw httpError(400, 'Text must be less than 4096 characters.');
  const selector = targetFromBody(req.body || {});
  const locator = session.page.locator(selector).first();
  // The text is deliberately not saved on the session, in activity, or in logs.
  await locator.fill(text);
  await updatePageMetadata(session);
  res.json({ ok: true, session: publicSession(session) });
}));

app.post('/api/sessions/:id/press', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const key = String(req.body?.key || '');
  if (!['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp'].includes(key)) {
    throw httpError(400, 'That keyboard key is not supported.');
  }
  await session.page.keyboard.press(key);
  await updatePageMetadata(session);
  res.json({ ok: true, session: publicSession(session) });
}));

app.post('/api/sessions/:id/automation', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  const enabled = req.body?.enabled !== false;
  stopAutomation(session);
  if (!enabled) {
    recordActivity('automation', `Stopped auto-clicker in “${session.name}”`, session.id);
    return res.json({ session: publicSession(session) });
  }
  const selector = targetFromBody(req.body || {});
  const intervalMs = Number(req.body?.intervalMs || 3000);
  if (!Number.isFinite(intervalMs) || intervalMs < 1000 || intervalMs > 60000) {
    throw httpError(400, 'Choose an interval between 1 and 60 seconds.');
  }
  const automation = {
    enabled: true,
    selector,
    intervalMs: Math.round(intervalMs),
    clicks: 0,
    startedAt: new Date().toISOString(),
    lastError: null,
    timer: null,
    running: false,
  };
  session.automation = automation;
  automation.timer = setInterval(async () => {
    if (session.automation !== automation || !automation.enabled || automation.running) return;
    automation.running = true;
    try {
      await session.page.locator(automation.selector).first().click({ timeout: 4000 });
      automation.clicks += 1;
      touch(session);
    } catch {
      automation.enabled = false;
      automation.lastError = 'The element is no longer available. Reopen Elements and choose it again.';
      if (automation.timer) clearInterval(automation.timer);
      automation.timer = null;
    } finally {
      automation.running = false;
    }
  }, automation.intervalMs);
  automation.timer.unref?.();
  recordActivity('automation', `Started auto-clicker in “${session.name}”`, session.id);
  res.json({ session: publicSession(session) });
}));

app.delete('/api/sessions/:id/automation', getSession, (req, res) => {
  const session = sessions.get(req.params.id);
  stopAutomation(session);
  recordActivity('automation', `Stopped auto-clicker in “${session.name}”`, session.id);
  res.json({ session: publicSession(session) });
});

app.delete('/api/sessions/:id', getSession, asyncRoute(async (req, res) => {
  const session = sessions.get(req.params.id);
  stopAutomation(session);
  sessions.delete(session.id);
  await session.context.close().catch(() => {});
  recordActivity('session', `Closed “${session.name}”`, session.id);
  res.json({ ok: true });
}));

app.get('/api/activity', (req, res) => {
  res.json({ activity });
});

app.use(express.static(path.join(rootDirectory, 'public')));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next(httpError(404, 'API route not found.'));
  return res.sendFile(path.join(rootDirectory, 'public', 'index.html'));
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status || 500;
  if (status >= 500) console.error(`Request failed: ${error.message}`);
  return res.status(status).json({ error: status >= 500 ? 'The browser could not complete that action. Try again.' : error.message });
});

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
let server;

if (isMainModule) {
  server = app.listen(port, '0.0.0.0', () => {
    console.log(`CloudDevice listening on 0.0.0.0:${port}${authRequired ? ' (access password enabled)' : ' (local mode)'}`);
  });
}

async function shutdown() {
  for (const session of sessions.values()) stopAutomation(session);
  if (server) server.close();
  if (browser) await browser.close().catch(() => {});
  process.exit(0);
}

if (isMainModule) {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

export { app, isPrivateIp, normalizeUrl };
