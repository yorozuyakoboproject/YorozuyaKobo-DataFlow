import http from 'node:http';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const rawRoot = normalize(fileURLToPath(new URL('../dist/', import.meta.url)));
const port = Number(process.env.PORT || 4173);
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

if (!existsSync(join(rawRoot, 'index.html'))) {
  console.error(`[serve] dist/index.html not found at ${rawRoot}. Run "npm run build" first.`);
  process.exit(1);
}

const realRoot = realpathSync(rawRoot);
const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;

const server = http.createServer((request, response) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent((request.url || '/').split('?')[0]);
  } catch {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Bad Request');
    return;
  }

  const pathname = urlPath === '/' ? '/index.html' : urlPath;
  const candidate = normalize(join(realRoot, pathname));
  if (!candidate.startsWith(rootPrefix) || !existsSync(candidate)) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }

  let realFile;
  try {
    realFile = realpathSync(candidate);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }

  // Block symlink escapes outside dist/
  if (!realFile.startsWith(rootPrefix) || !statSync(realFile).isFile()) {
    response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Forbidden');
    return;
  }

  response.writeHead(200, {
    'Content-Type': mime[extname(realFile)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
  });

  const stream = createReadStream(realFile);
  stream.on('error', (err) => {
    console.error(`[serve] Failed to read ${realFile}:`, err);
    if (!response.headersSent) {
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    response.end('Internal Server Error');
  });
  stream.pipe(response);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`YorozuyaKobo DataFlow running at http://127.0.0.1:${port} (serving ${realRoot})`);
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
