// live-deploy-batch.mjs — one-off: run the deploy group (D1..D4) against a set of
// public sites to see how real CDNs answer. Read-only GETs, no user sites.
//
// Each site gets a temp dir with a minimal release-gate.config.json whose
// deploy.url points at it; the CLI is spawned exactly as a user would run it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = 'D:/defaults/ohh/release-gate/bin/release-gate.mjs';

const SITES = [
  'https://github.com/',
  'https://www.mozilla.org/',
  'https://www.cloudflare.com/',
  'https://vercel.com/',
  'https://www.npmjs.com/',
  'https://developer.mozilla.org/',
  'https://react.dev/',
  'https://example.com/'
];

for (const url of SITES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-deploy-live-'));
  fs.writeFileSync(path.join(dir, 'release-gate.config.json'), JSON.stringify({
    schema: 1,
    deploy: { url }
  }));
  const r = spawnSync(process.execPath, [BIN, 'check', dir, '--only=deploy', '--json'], { encoding: 'utf8', timeout: 90000 });
  let rows = [];
  try { rows = JSON.parse(r.stdout).rows; } catch { rows = null; }
  if (!rows) { console.log(url, 'PARSE FAIL', (r.stderr || '').slice(0, 200)); continue; }
  const d3 = rows.find(x => x.id === 'D3');
  const d4 = rows.find(x => x.id === 'D4');
  const d1 = rows.find(x => x.id === 'D1');
  console.log(`${url}\n   D1 ${d1.status.padEnd(10)} ${d1.evidence}\n   D3 ${d3.status.padEnd(10)} ${(d3.evidence || '').slice(0, 110)}\n   D4 ${d4.status.padEnd(10)} ${(d4.evidence || '').slice(0, 90)}`);
  fs.rmSync(dir, { recursive: true, force: true });
}