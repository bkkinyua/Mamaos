const WebSocket = require('ws');
const logger = require('../utils/logger');

let wss;
const clients = new Set();

const setupWebSocket = (server) => {
  wss = new WebSocket.Server({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    clients.add(ws);
    logger.info(`WebSocket client connected. Total: ${clients.size}`);

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data);
        if (msg.type === 'PING') ws.send(JSON.stringify({ type: 'PONG' }));
      } catch (_) {}
    });

    ws.on('close', () => {
      clients.delete(ws);
      logger.info(`WebSocket client disconnected. Total: ${clients.size}`);
    });

    ws.on('error', (err) => {
      logger.error('WebSocket error', err);
      clients.delete(ws);
    });

    // Send welcome
    ws.send(JSON.stringify({ type: 'CONNECTED', ts: new Date() }));
  });
};

const broadcast = (message) => {
  if (!wss) return;
  const payload = JSON.stringify({ ...message, ts: new Date() });
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
};

module.exports = { setupWebSocket, broadcast };
