'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createVncBridge, RFB_CLIENT_VERSION } = require('../src/vnc-bridge');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

async function waitFor(predicate, timeout = 2500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for bridge data');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createHarness(t, protocols) {
  const received = [];
  const messages = [];
  let fakeVncSocket;
  let bannerSent = false;
  const fakeVnc = net.createServer((socket) => {
    fakeVncSocket = socket;
    socket.on('data', (chunk) => {
      received.push(Buffer.from(chunk));
      if (!bannerSent && chunk.includes('RFB 003.008')) {
        bannerSent = true;
        socket.write('RFB 003.008\n');
      }
    });
  });
  await listen(fakeVnc);

  const appServer = http.createServer();
  const bridge = createVncBridge({
    vncPort: fakeVnc.address().port,
    logger: { error() {} },
  });
  appServer.on('upgrade', bridge.handleUpgrade);
  await listen(appServer);

  const url = `ws://127.0.0.1:${appServer.address().port}/websockify`;
  const ws = protocols === undefined ? new WebSocket(url) : new WebSocket(url, protocols);
  ws.on('message', (data) => messages.push(Buffer.from(data)));
  await once(ws, 'open');

  t.after(async () => {
    if (ws.readyState === 0 || ws.readyState === 1) ws.close();
    bridge.close();
    if (fakeVncSocket) fakeVncSocket.destroy();
    await closeServer(appServer);
    await closeServer(fakeVnc);
  });

  return { ws, received, messages };
}

test('bridges binary WebSocket frames and sends RFB greeting immediately', async (t) => {
  const { ws, received, messages } = await createHarness(t, ['binary']);
  assert.equal(ws.protocol, 'binary');
  await waitFor(() => messages.length > 0);
  assert.equal(messages[0].toString('ascii'), 'RFB 003.008\n');
  assert.ok(Buffer.concat(received).includes(RFB_CLIENT_VERSION));

  const payload = Buffer.from([0, 1, 2, 255]);
  ws.send(payload);
  await waitFor(() => Buffer.concat(received).includes(payload));
  assert.ok(Buffer.concat(received).includes(payload));
});

test('does not force a subprotocol when the client requests none', async (t) => {
  const { ws, messages } = await createHarness(t);
  assert.equal(ws.protocol, '');
  await waitFor(() => messages.length > 0);
  assert.equal(messages[0].toString('ascii'), 'RFB 003.008\n');
});
