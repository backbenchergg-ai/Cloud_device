'use strict';

const crypto = require('crypto');

// Access password for the whole desktop (set ACCESS_PASSWORD in Render).
const PASSWORD = process.env.ACCESS_PASSWORD || '';
const COOKIE = 'rdp_session';
const SECRET_CONTEXT = 'cloud-device-rdp-auth-v1';

function tokenFor(password) {
  return crypto.createHmac('sha256', password).update(SECRET_CONTEXT).digest('hex');
}

const expected = PASSWORD ? tokenFor(PASSWORD) : null;

function isEnabled() {
  return !!expected;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  if (!expected) return true;
  const got = parseCookies(req)[COOKIE];
  if (!got || got.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  } catch (e) {
    return false;
  }
}

function middleware(req, res, next) {
  if (!expected || isAuthed(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'unauthorized' });
  return res.redirect('/login');
}

function loginHandler(req, res) {
  if (!expected) return res.json({ ok: true, message: 'No password configured' });
  const password = (req.body || {}).password;
  if (typeof password === 'string' && tokenFor(password) === expected) {
    res.setHeader('Set-Cookie', COOKIE + '=' + expected + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000');
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: 'Wrong password' });
}

module.exports = { middleware, loginHandler, isEnabled, isAuthed };
