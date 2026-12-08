import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

function fetchText(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    }).on('error', reject);
  });
}

const port = Number(process.env.SMOKE_PORT || 4179);
const server = spawn(process.execPath, [fileURLToPath(new URL('./serve.mjs', import.meta.url))], {
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let ready = false;
server.stdout.on('data', (chunk) => {
  if (String(chunk).includes('running')) ready = true;
});

try {
  for (let i = 0; i < 30 && !ready; i += 1) await delay(100);
  if (!ready) throw new Error('static server did not start in time');

  // 1) Verify index.html title + COOP/COEP headers for SharedArrayBuffer isolation
  const indexRes = await fetchText(`http://127.0.0.1:${port}/`);
  if (indexRes.status !== 200 || !indexRes.body.includes('YorozuyaKobo DataFlow')) {
    throw new Error(`index page smoke check failed (status=${indexRes.status})`);
  }
  if (
    indexRes.headers['cross-origin-opener-policy'] !== 'same-origin' ||
    indexRes.headers['cross-origin-embedder-policy'] !== 'credentialless'
  ) {
    throw new Error('COOP/COEP headers missing on index.html');
  }

  // 2) Verify manta ray logo SVG asset is served cleanly from dist/
  const logoRes = await fetchText(`http://127.0.0.1:${port}/platform-logo.svg`);
  if (logoRes.status !== 200 || !logoRes.body.includes('#22b8d0')) {
    throw new Error(`platform-logo.svg smoke check failed (status=${logoRes.status})`);
  }

  // 3) Verify built /assets/*.js entry bundle referenced by dist/index.html is served with 200
  const assetMatch = indexRes.body.match(/src="(\.?\/assets\/[^"]+\.js)"/);
  if (!assetMatch) throw new Error('built JS asset link not found in dist/index.html');
  const assetPath = assetMatch[1].startsWith('./') ? assetMatch[1].slice(1) : assetMatch[1];
  const assetRes = await fetchText(`http://127.0.0.1:${port}${assetPath}`);
  if (assetRes.status !== 200 || assetRes.body.length < 1024) {
    throw new Error(`built JS asset ${assetPath} failed (status=${assetRes.status})`);
  }

  // 4) Verify malformed percent-encoded URL safely returns 400 without crashing server
  const badUrlRes = await fetchText(`http://127.0.0.1:${port}/%E0%A4%A`);
  if (badUrlRes.status !== 400) {
    throw new Error(`malformed URL check expected 400, got ${badUrlRes.status}`);
  }

  console.log('browser-check: dist static server, COOP/COEP headers, manta logo, JS bundle, and 400 guard OK');
} finally {
  server.kill();
}
