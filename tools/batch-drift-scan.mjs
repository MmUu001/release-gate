// batch-drift-scan.mjs — live drift benchmark over well-known npm repos.
// Repos are resolved via the npm registry (never guessed GitHub names),
// cloned depth-1 read-only with a hard timeout, and scanned with the drift
// group ONLY — the release group's bin smoke would execute third-party code,
// which this benchmark must never do.
//
//   node tools/batch-drift-scan.mjs [--out benchmarks/live-drift.json]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = process.argv.includes('--out')
  ? path.resolve(process.argv[process.argv.indexOf('--out') + 1])
  : path.join(ROOT, 'benchmarks', 'live-drift.json');

const PACKAGES = ['chalk', 'commander', 'debug', 'semver', 'uuid', 'ms', 'yaml', 'rimraf', 'minimist', 'graceful-fs'];
const CLONE_TIMEOUT_MS = 90000;
const REG_TIMEOUT_MS = 15000;

async function repoUrlFor(pkg) {
  for (let a = 0; a <= 1; a++) {
    try {
      const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}`, {
        // Full doc on purpose: the install-v1 packed manifest omits the
        // repository field entirely, and we must not guess GitHub names.
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REG_TIMEOUT_MS)
      });
      if (!res.ok) return { ok: false, reason: `registry ${res.status}` };
      const j = await res.json();
      const latest = j['dist-tags'] && j['dist-tags'].latest;
      const v = latest && j.versions && j.versions[latest];
      const repo = v && v.repository;
      if (!repo) return { ok: false, reason: 'no repository field' };
      const url = typeof repo === 'string' ? repo : repo.url;
      return { ok: true, url: url.replace(/^git\+/, '').replace(/^git:/i, 'https:').replace(/\.git$/i, '') + '.git', latest };
    } catch (e) {
      if (a === 1) return { ok: false, reason: `registry: ${e.message}` };
    }
  }
}

async function clone(url, dir) {
  // git-protocol clones kept failing on this machine's intermittent network
  // window; a single-stream codeload tarball survives it far better.
  // url: https://github.com/{owner}/{repo}.git
  const m = url.match(/github\.com[/:]+([^/]+)\/([^/.]+)/i);
  if (!m) return { ok: false, reason: 'not a github url' };
  const tarball = `https://codeload.github.com/${m[1]}/${m[2]}/tar.gz/HEAD`;
  let lastErr = null;
  for (let attempt = 0; attempt <= 1; attempt++) {
    try {
      const res = await fetch(tarball, { signal: AbortSignal.timeout(CLONE_TIMEOUT_MS), redirect: 'follow' });
      if (!res.ok) { lastErr = `codeload ${res.status}`; continue; }
      const tgz = path.join(dir + '.tgz');
      fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
      fs.mkdirSync(dir, { recursive: true });
      const un = spawnSync('tar', ['-xzf', tgz, '-C', dir, '--strip-components', '1'], { encoding: 'utf8' });
      fs.rmSync(tgz, { force: true });
      if (un.status !== 0) return { ok: false, reason: `untar: ${un.stderr}` };
      return { ok: true };
    } catch (e) {
      lastErr = e.name === 'TimeoutError' ? `codeload timed out after ${CLONE_TIMEOUT_MS}ms` : `codeload: ${e.message}`;
    }
  }
  return { ok: false, reason: lastErr };
}

function runDrift(dir) {
  const bin = path.join(ROOT, 'bin', 'release-gate.mjs');
  const r = spawnSync(process.execPath, [bin, 'check', dir, '--only=drift', '--json'], { timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status === null) return { ok: false, reason: 'check timed out' };
  try {
    const j = JSON.parse(r.stdout);
    return { ok: true, rows: j.rows };
  } catch {
    return { ok: false, reason: `check crashed: ${(r.stderr || '').slice(0, 200)}` };
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-batch-'));
const results = [];

for (const pkg of PACKAGES) {
  const entry = { package: pkg };
  process.stdout.write(`${pkg}: `);
  const meta = await repoUrlFor(pkg);
  if (!meta.ok) {
    entry.error = meta.reason;
    console.log(`SKIP (${meta.reason})`);
    results.push(entry);
    continue;
  }
  entry.repo = meta.url.replace(/\.git$/, '');
  entry.registryLatest = meta.latest;
  const dir = path.join(work, pkg.replace(/[^\w.-]/g, '_'));
  const cl = await clone(meta.url, dir);
  if (!cl.ok) {
    entry.error = `clone: ${cl.reason}`;
    console.log(`SKIP (${cl.reason})`);
    results.push(entry);
    continue;
  }
  const scan = runDrift(dir);
  if (!scan.ok) {
    entry.error = scan.reason;
    console.log(`ERROR (${scan.reason})`);
    results.push(entry);
    fs.rmSync(dir, { recursive: true, force: true });
    continue;
  }
  entry.findings = scan.rows.filter(x => x.status === 'FAIL' || x.status === 'UNVERIFIED')
    .map(x => ({ id: x.id, status: x.status, evidence: x.evidence }));
  entry.summary = scan.rows.reduce((a, x) => { a[x.status] = (a[x.status] || 0) + 1; return a; }, {});
  console.log(`${entry.findings.length} finding(s) [${Object.entries(entry.summary).map(([k, v]) => `${k}=${v}`).join(' ')}]`);
  results.push(entry);
  fs.rmSync(dir, { recursive: true, force: true });
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ scannedAt: new Date().toISOString(), packages: PACKAGES.length, results }, null, 2), 'utf8');
fs.rmSync(work, { recursive: true, force: true });

const totalFindings = results.reduce((a, r) => a + (r.findings ? r.findings.length : 0), 0);
const scanned = results.filter(r => !r.error).length;
console.log(`\nscanned ${scanned}/${PACKAGES.length} repos, ${totalFindings} finding(s) -> ${path.relative(ROOT, OUT)}`);
