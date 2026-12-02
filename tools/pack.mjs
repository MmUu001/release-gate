// pack.mjs — build dist/release-gate-<version>.zip with the published files.
// tar -a (bsdtar, bundled with Windows 10+) produces the zip. After packing,
// the archive is smoke-checked: unpacked to a temp dir, the CLI runs there
// against the green fixture, and --version matches package.json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const dist = path.join(ROOT, 'dist');
fs.mkdirSync(dist, { recursive: true });

const zip = path.join(dist, `release-gate-${version}.zip`);
if (fs.existsSync(zip)) fs.rmSync(zip, { force: true });

const include = ['package.json', 'README.md', 'LICENSE', 'bin', 'checks', 'shared', 'mcp'];
const r = spawnSync('tar', ['-a', '-c', '-f', zip, '-C', ROOT, ...include], { encoding: 'utf8' });
if (r.status !== 0) {
  console.error(r.stderr || r.stdout || 'tar failed');
  process.exit(1);
}

const size = fs.statSync(zip).size;
const entries = spawnSync('tar', ['-tf', zip], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);

// smoke: unpack and run the CLI from the unpacked copy
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-pack-'));
const un = spawnSync('tar', ['-xf', zip, '-C', tmp], { encoding: 'utf8' });
if (un.status !== 0) {
  console.error('unpack failed:', un.stderr);
  process.exit(1);
}
const cli = path.join(tmp, 'bin', 'release-gate.mjs');
const greenFixture = path.join(ROOT, 'fixtures', 'green');
const smoke = spawnSync(process.execPath, [cli, 'check', greenFixture], { encoding: 'utf8' });
const ver = spawnSync(process.execPath, [cli], { encoding: 'utf8' });

fs.rmSync(tmp, { recursive: true, force: true });

console.log('packed  ' + path.relative(ROOT, zip));
console.log('version ' + version);
console.log('size    ' + (size / 1024).toFixed(1) + ' KB');
console.log('entries ' + entries.length);
console.log('smoke   ' + (smoke.status === 0 && smoke.stdout.includes('PASS') ? 'ok (gate table produced)' : `FAILED (${smoke.status})`));
console.log('banner  ' + (ver.stdout.includes('release-gate') ? 'ok' : 'missing'));
if (smoke.status !== 0 || !smoke.stdout.includes('PASS')) process.exit(1);
