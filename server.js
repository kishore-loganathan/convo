import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createHub } from './lib/rooms.js';

const PUBLIC = fileURLToPath(new URL('./public', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // YouTube embeds refuse to play when no referrer is sent.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' https://www.youtube.com",
    'frame-src https://www.youtube.com https://www.youtube-nocookie.com',
    'media-src * blob:',
    "img-src 'self' data: https://i.ytimg.com",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
  ].join('; '),
};

export function iceServersFromEnv(env = process.env) {
  const servers = [{ urls: env.STUN_URL || 'stun:stun.l.google.com:19302' }];
  if (env.TURN_URL) {
    servers.push({
      urls: env.TURN_URL.split(','),
      username: env.TURN_USERNAME,
      credential: env.TURN_PASSWORD,
    });
  }
  return servers;
}

/** Other websites allowed to use this server, e.g. the copy of the site on Vercel. */
export function originsFromEnv(value = process.env.ALLOWED_ORIGINS || '') {
  return value.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
}

export function createApp({
  iceServers = iceServersFromEnv(),
  allowedOrigins = originsFromEnv(),
} = {}) {
  const hub = createHub({ iceServers });

  const server = createServer(async (req, res) => {
    const reply = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, 'Method not allowed');
    let path;
    try {
      path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      return reply(400, 'Bad request');
    }
    if (path === '/healthz') return reply(200, 'ok');
    if (path === '/' || path.startsWith('/r/')) path = '/index.html';
    const file = normalize(join(PUBLIC, path));
    if (!file.startsWith(PUBLIC + sep) || !TYPES[extname(file)]) return reply(404, 'Not found');
    try {
      reply(200, await readFile(file), TYPES[extname(file)]);
    } catch {
      reply(404, 'Not found');
    }
  });

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 128 * 1024,
    // Browsers always send Origin; reject other sites opening sockets here.
    verifyClient: ({ origin, req }) => {
      if (!origin || allowedOrigins.includes(origin)) return true;
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    },
  });

  wss.on('connection', (socket) => {
    let member = null;
    socket.isAlive = true;
    const send = (message) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    };
    socket.on('pong', () => (socket.isAlive = true));
    socket.on('error', () => socket.terminate());
    socket.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (member) hub.handle(member, message);
      else if (message?.type === 'join') {
        member = hub.join(message, send, () => socket.close());
        if (!member) socket.close();
      }
    });
    socket.on('close', () => member && hub.leave(member));
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) socket.terminate();
      else {
        socket.isAlive = false;
        socket.ping();
      }
    }
    hub.sweep();
  }, 25_000);

  const close = () =>
    new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      server.close(resolve);
    });

  return { server, hub, close };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const port = Number(process.env.PORT) || 3000;
  createApp().server.listen(port, () => console.log(`Couple Room on http://localhost:${port}`));
}
