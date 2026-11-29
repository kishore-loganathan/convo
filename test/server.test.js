import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp, originsFromEnv } from '../server.js';

async function start(t, options) {
  const app = createApp(options);
  app.server.listen(0);
  await once(app.server, 'listening');
  t.after(app.close);
  return `127.0.0.1:${app.server.address().port}`;
}

async function connect(host, id, options) {
  const socket = new WebSocket(`ws://${host}/ws`, options);
  const inbox = [];
  socket.on('message', (data) => inbox.push(JSON.parse(data)));
  await once(socket, 'open');
  const waitFor = async (type) => {
    for (;;) {
      const index = inbox.findIndex((m) => m.type === type);
      if (index >= 0) return inbox.splice(index, 1)[0];
      await once(socket, 'message');
    }
  };
  const send = (m) => socket.send(JSON.stringify(m));
  send({ type: 'join', room: 'abcd2345', name: id, clientId: id });
  return { socket, send, waitFor };
}

test('serves the site and blocks path traversal', async (t) => {
  const host = await start(t);
  for (const path of ['/', '/r/abcd2345', '/js/app.js', '/style.css', '/healthz']) {
    assert.equal((await fetch(`http://${host}${path}`)).status, 200, path);
  }
  for (const path of ['/..%2fserver.js', '/%2e%2e%2fpackage.json', '/js/..%2f..%2flib%2frooms.js', '/nope.js']) {
    assert.equal((await fetch(`http://${host}${path}`)).status, 404, path);
  }
});

test('two people can signal and chat', async (t) => {
  const host = await start(t);
  const a = await connect(host, 'a');
  await a.waitFor('joined');
  const b = await connect(host, 'b');
  await b.waitFor('waiting');
  a.send({ type: 'answer', id: (await a.waitFor('join-request')).id, accept: true });
  await b.waitFor('joined');
  await a.waitFor('peer-joined');
  a.send({ type: 'signal', data: { hello: 1 } });
  assert.deepEqual((await b.waitFor('signal')).data, { hello: 1 });
  b.send({ type: 'chat', text: 'hi' });
  assert.equal((await a.waitFor('chat')).message.text, 'hi');
  b.socket.close();
  await a.waitFor('peer-left');
});

test('rejects sockets opened by another website', async (t) => {
  const host = await start(t);
  const socket = new WebSocket(`ws://${host}/ws`, { origin: 'https://evil.example' });
  const [error] = await once(socket, 'error');
  assert.match(error.message, /401/);
});

test('accepts the websites listed in ALLOWED_ORIGINS', async (t) => {
  const allowedOrigins = originsFromEnv(' https://site.example/ , https://b.example');
  const host = await start(t, { allowedOrigins });
  const a = await connect(host, 'a', { origin: 'https://site.example' });
  await a.waitFor('joined');
});
