'use strict';

const net = require('net');
const { WebSocketServer } = require('ws');

// libvncserver peeks at the first client bytes for 100 ms to distinguish a
// normal RFB client from a WebSocket client. Sending the client ProtocolVersion
// immediately avoids the silent-connection "unknown connection error" path.
const RFB_CLIENT_VERSION = Buffer.from('RFB 003.008\n', 'ascii');

function createVncBridge({ vncHost = '127.0.0.1', vncPort = 5900, auth, logger = console } = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    // Never invent a subprotocol the browser did not request. Modern noVNC
    // requests "binary"; clients that request nothing are accepted as well.
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  const active = new Set();

  function bridge(ws) {
    const vnc = net.connect({ host: vncHost, port: vncPort });
    const pendingToVnc = [];
    let vncConnected = false;
    let browserDataReceived = false;
    let settled = false;

    const connection = { ws, vnc, close };
    active.add(connection);

    function close(code = 1011, reason = 'VNC connection closed') {
      if (settled) return;
      settled = true;
      active.delete(connection);
      if (!vnc.destroyed) vnc.destroy();
      if (ws.readyState === 0 || ws.readyState === 1) {
        try { ws.close(code, reason); } catch { /* already closing */ }
      }
    }

    function writeToVnc(data) {
      if (settled) return;
      if (!vncConnected) {
        pendingToVnc.push(Buffer.from(data));
        return;
      }
      if (vnc.writable) vnc.write(data);
    }

    vnc.setNoDelay(true);
    vnc.on('connect', () => {
      vncConnected = true;
      // If the browser has already sent data, that data is the RFB greeting and
      // must remain first. Otherwise send our own greeting immediately.
      if (!browserDataReceived) vnc.write(RFB_CLIENT_VERSION);
      while (pendingToVnc.length) vnc.write(pendingToVnc.shift());
    });
    vnc.on('data', (buffer) => {
      if (settled || ws.readyState !== 1) return;
      try {
        ws.send(buffer, { binary: true }, (error) => {
          if (error) close();
        });
      } catch {
        close();
      }
    });
    vnc.on('error', (error) => {
      if (logger && typeof logger.error === 'function') {
        logger.error(`[vnc-bridge] ${error.message}`);
      }
      close();
    });
    vnc.on('close', () => close());

    ws.on('message', (data, isBinary) => {
      if (settled) return;
      if (!isBinary) {
        close(1003, 'Binary WebSocket required');
        return;
      }
      browserDataReceived = true;
      writeToVnc(data);
    });
    ws.on('close', () => {
      if (settled) return;
      settled = true;
      active.delete(connection);
      if (!vnc.destroyed) vnc.destroy();
    });
    ws.on('error', () => {
      if (settled) return;
      settled = true;
      active.delete(connection);
      if (!vnc.destroyed) vnc.destroy();
    });
  }

  function handleUpgrade(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/websockify') {
      socket.destroy();
      return;
    }
    if (auth && !auth.isAuthed(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    try {
      wss.handleUpgrade(req, socket, head, bridge);
    } catch (error) {
      if (logger && typeof logger.error === 'function') logger.error(`[vnc-bridge] ${error.message}`);
      socket.destroy();
    }
  }

  function close() {
    for (const connection of [...active]) connection.close(1001, 'Server shutting down');
    wss.close();
  }

  return { wss, handleUpgrade, close, active };
}

module.exports = { createVncBridge, RFB_CLIENT_VERSION };
