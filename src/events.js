// Server-Sent Events (SSE) broadcaster for real-time DB change notifications.
// The backend NEVER contacts the frontend or backoffice directly.
// Clients optionally subscribe to GET /api/events on the backend to learn when DB rows changed,
// then fetch fresh data from the backend REST API.

const clients = new Set();

export function addEventClient(res, origin = '') {
  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Content-Type-Options': 'nosniff',
    'X-Accel-Buffering': 'no'
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers.Vary = 'Origin';
  }
  res.writeHead(200, headers);

  res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
  clients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
      clients.delete(res);
    }
  }, 25000);

  res.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
}

export function broadcastEvent(entity, action = 'updated', meta = {}) {
  const payload = JSON.stringify({
    type: 'db_change',
    entity,
    action,
    ...meta,
    ts: Date.now()
  });
  for (const res of clients) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch {
      clients.delete(res);
    }
  }
}

export function getConnectedClientCount() {
  return clients.size;
}
