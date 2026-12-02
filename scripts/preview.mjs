import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const mimeTypes = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  png: 'image/png'
};

export function createPreviewServer() {
  return createServer(async (request, response) => {
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const path = pathname === '/' ? '/index.html' : pathname;
    if (!/^\/(?:index\.html|styles\.css|js\/[a-z-]+\.mjs|assets\/[a-z-]+\.png)$/.test(path)) {
      response.writeHead(404).end();
      return;
    }
    try {
      const contents = await readFile(resolve(root, path.slice(1)));
      response.writeHead(200, {
        'Content-Type': mimeTypes[path.split('.').at(-1)],
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self' blob:; object-src 'none'; base-uri 'none'",
        'X-Content-Type-Options': 'nosniff'
      }).end(request.method === 'HEAD' ? undefined : contents);
    } catch (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 4173);
  createPreviewServer().listen(port, '127.0.0.1', function () {
    console.log('HERMES preview http://127.0.0.1:' + this.address().port + '/');
  });
}
