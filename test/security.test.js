import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, normalizeUrl } from '../server/index.js';

test('accepts public HTTP and HTTPS URLs', () => {
  assert.equal(normalizeUrl('https://example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('http://example.com/path?q=1'), 'http://example.com/path?q=1');
});

test('supports an intentionally blank browser page', () => {
  assert.equal(normalizeUrl(''), 'about:blank');
  assert.equal(normalizeUrl('about:blank'), 'about:blank');
});

test('rejects unsafe protocols and malformed URLs', () => {
  assert.throws(() => normalizeUrl('javascript:alert(1)'), /Only public HTTP and HTTPS/);
  assert.throws(() => normalizeUrl('file:///etc/passwd'), /Only public HTTP and HTTPS/);
  assert.throws(() => normalizeUrl('https://user:password@example.com'), /Credentials in URLs/);
  assert.throws(() => normalizeUrl('not a url'), /valid URL/);
});

test('blocks local and private addresses by default', () => {
  assert.throws(() => normalizeUrl('http://127.0.0.1:8000'), /Local and private/);
  assert.throws(() => normalizeUrl('http://localhost:8000'), /Local and private/);
  assert.throws(() => normalizeUrl('http://192.168.1.4'), /Local and private/);
  assert.equal(isPrivateIp('10.0.0.2'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
});

test('allows local fixture URLs only when explicitly enabled', () => {
  const previous = process.env.ALLOW_LOCAL_BROWSER;
  process.env.ALLOW_LOCAL_BROWSER = 'true';
  try {
    assert.equal(normalizeUrl('http://127.0.0.1:8000'), 'http://127.0.0.1:8000/');
  } finally {
    if (previous === undefined) delete process.env.ALLOW_LOCAL_BROWSER;
    else process.env.ALLOW_LOCAL_BROWSER = previous;
  }
});
