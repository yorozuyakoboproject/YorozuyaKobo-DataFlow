import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const port = 4174;
const server = spawn(process.execPath, [fileURLToPath(new URL('./serve.mjs', import.meta.url))], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
let ready = false;
server.stdout.on('data', chunk => { if (String(chunk).includes('running')) ready = true; });
try {
  for (let i = 0; i < 20 && !ready; i += 1) await delay(100);
  await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/`, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200 || !body.includes('串口工作台')) reject(new Error('index page smoke check failed'));
        else resolve();
      });
    }).on('error', reject);
  });
  console.log('browser-check: static server and index page OK');
} finally {
  server.kill();
}
