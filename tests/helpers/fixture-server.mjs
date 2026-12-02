// fixture-server.mjs — loopback HTTP server for deploy-group tests.
// Serves a fixed response on 127.0.0.1:<port>; never touches the network.
//
//   import { startFixtureServer } from './fixture-server.mjs';
//   const s = startFixtureServer({ port: 47911, html: '<x v1.0.0>', headers: {...} });
//   ... s.close();

import http from 'node:http';

export function startFixtureServer(opts) {
  const {
    port,
    html = '<html><body>fixture</body></html>',
    headers = {},
    status = 200,
    robots = null            // string body for /robots.txt, or null (404)
  } = opts;

  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      if (robots === null) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(robots);
      return;
    }
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(html);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      port,
      close: () => new Promise(r => server.close(() => r()))
    }));
  });
}
