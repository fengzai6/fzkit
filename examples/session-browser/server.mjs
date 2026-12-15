import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { WebSocketServer } from 'ws';

export async function startServer() {
  const html = await readFile(new URL('./index.html', import.meta.url));
  const bundle = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: ['client.js'],
    bundle: true,
    write: false,
    platform: 'browser',
  });
  const server = createServer((req, res) => {
    const send = (code, body = '', type = 'text/plain') => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };
    const auth = req.headers.authorization;
    switch (req.url) {
      case '/':
        return send(200, html, 'text/html; charset=utf-8');
      case '/client.js':
        return send(200, bundle.outputFiles[0].contents, 'text/javascript');
      case '/profile':
        return req.headers.cookie === 'example=active' ? send(200, 'profile') : send(401);
      case '/renew-cookie':
        if (req.method !== 'POST') return send(405);
        res.setHeader('Set-Cookie', 'example=active; HttpOnly; SameSite=Strict; Path=/');
        return send(204);
      case '/refresh/A':
      case '/refresh/B':
        if (req.method !== 'POST') return send(405);
        // 模拟续期耗时，让多个协议的拒绝同时到达。
        return setTimeout(() => {
          if (req.headers['x-reject'] === 'yes') return send(401);
          send(200, req.url.endsWith('/A') ? 'A1' : 'B1');
        }, 200);
      case '/orders':
        return auth === 'Bearer A1' ? send(200, 'ok') : send(401);
      case '/reports':
        if (auth !== 'Bearer B1') return send(401);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ready\n\n');
        return; // 保持连接，直到浏览器取消订阅。
      default:
        return send(404);
    }
  });
  const sockets = new WebSocketServer({ server, path: '/notifications' });
  sockets.on('connection', (socket) => {
    let authenticated = false;
    let subscribed = false;
    socket.on('message', (frame) => {
      const message = frame.toString();
      if (message === 'auth A0' && !subscribed) authenticated = true;
      else if (message === 'subscribe' && authenticated) {
        subscribed = true;
        socket.send('subscribed');
      } else if (message === 'challenge' && subscribed) {
        authenticated = false;
        socket.send('reauth');
      } else if (message === 'auth A1' && subscribed) {
        authenticated = true;
        socket.send('renewed');
      } else if (message === 'ping' && authenticated && subscribed) socket.send('notification');
      else socket.close(1008, 'Unexpected message');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, sockets, url: `http://127.0.0.1:${server.address().port}` };
}

if (import.meta.main) console.log((await startServer()).url);
