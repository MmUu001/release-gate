// verify.mjs — fixture-level gate with a golden snapshot and real-process E2E.
//
//   node tests/verify.mjs            assert fixtures reproduce expectations
//   node tests/verify.mjs --update   regenerate tests/golden.json (review the diff!)
//
// The golden file pins every row's [id, status] sequence per fixture. Evidence
// strings are intentionally not pinned (they embed today's date); statuses are
// the behavior contract. Broken fixtures must exit 1, green/edge fixtures 0.
//
// Deploy fixtures talk to loopback servers (127.0.0.1:47911/47912) that are
// started BEFORE the fixture loop and closed in a finally block, so golden
// rows and E2E runs both see a live server and nothing leaks on failure.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './helpers/fixture-server.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(base, '..');
const fixturesDir = path.join(root, 'fixtures');
const goldenPath = path.join(base, 'golden.json');
const UPDATE = process.argv.includes('--update');

const SKIP_DIRS = new Set(['_node_modules']);

let failures = 0;

function fail(label, detail) {
  failures++;
  console.error(`  FAIL ${label}${detail ? ': ' + detail : ''}`);
}

const golden = UPDATE ? {} : JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
const produced = {};

const { runCheck } = await import('../bin/release-gate.mjs');

const greenServer = await startFixtureServer({
  port: 47911,
  html: '<html><body>ENGINE v1.0.0</body></html>',
  headers: {
    'content-security-policy': "default-src 'self'",
    'strict-transport-security': 'max-age=31536000',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'permissions-policy': 'geolocation=()'
  }
});
const brokenServer = await startFixtureServer({
  port: 47912,
  html: '<html><meta name="robots" content="noindex">ENGINE v0.0.1</body></html>',
  headers: { 'x-content-type-options': 'nosniff' }
});

try {
  // 1) per-fixture gate against the golden snapshot (all implemented groups)
  for (const name of fs.readdirSync(fixturesDir)) {
    const dir = path.join(fixturesDir, name);
    if (SKIP_DIRS.has(name) || !fs.statSync(dir).isDirectory()) continue;

    const res = await runCheck(dir, { json: false });
    const rows = res.rows;
    const code = res.code;

    const sig = rows.map(r => [r.id, r.status]);
    produced[name] = sig;

    const expectBroken = name.includes('broken');
    const expectCode = expectBroken ? 1 : 0;
    if (code !== expectCode) fail(`${name} exit code`, `expected ${expectCode}, got ${code}`);

    if (!UPDATE) {
      const want = golden[name];
      if (!want) fail(`${name}`, 'missing from golden.json (run with --update after review)');
      else if (JSON.stringify(want.sig) !== JSON.stringify(sig)) {
        fail(`${name} snapshot`, `expected ${JSON.stringify(want.sig)}, got ${JSON.stringify(sig)}`);
      }
    }

    // semantic spot-checks that must hold regardless of golden
    const hasFail = rows.some(r => r.status === 'FAIL');
    if (expectBroken && !hasFail) fail(`${name}`, 'broken fixture produced no FAIL row');
    if (!expectBroken && hasFail) fail(`${name}`, 'clean fixture produced a FAIL row');
  }

  // 2) real-process E2E: the CLI must propagate exit codes and emit parseable JSON
  {
    const binPath = path.join(root, 'bin', 'release-gate.mjs');

    const green = spawnSync(process.execPath, [binPath, 'check', path.join(fixturesDir, 'green'), '--json'], { encoding: 'utf8' });
    if (green.status !== 0) fail('E2E green exit', `expected 0, got ${green.status}`);
    try {
      const j = JSON.parse(green.stdout);
      if (!Array.isArray(j.rows) || j.rows.length === 0) fail('E2E green --json', 'no rows in output');
      if (typeof j.summary?.total !== 'number') fail('E2E green --json', 'missing summary.total');
    } catch (e) {
      fail('E2E green --json', `stdout is not valid JSON: ${e.message}`);
    }

    const broken = spawnSync(process.execPath, [binPath, 'check', path.join(fixturesDir, 'broken-version')], { encoding: 'utf8' });
    if (broken.status !== 1) fail('E2E broken exit', `expected 1, got ${broken.status}`);
    if (!/FAIL/.test(broken.stdout)) fail('E2E broken output', 'no FAIL marker in table output');

    const badGroup = spawnSync(process.execPath, [binPath, 'check', path.join(fixturesDir, 'green'), '--only=unknown'], { encoding: 'utf8' });
    if (badGroup.status !== 2) fail('E2E unknown group exit', `expected 2, got ${badGroup.status}`);

    const spaceDir = path.join(fixturesDir, 'edge space dir');
    const spaced = spawnSync(process.execPath, [binPath, 'check', spaceDir], { encoding: 'utf8' });
    if (spaced.status !== 0) fail('E2E spaced dir exit', `expected 0, got ${spaced.status}`);

    // strict mode: the green fixture carries SKIP rows (no git), so strict
    // must fail the gate while the default run passes.
    const strictRun = await spawnAwait([binPath, 'check', path.join(fixturesDir, 'green'), '--strict', '--json']);
    if (strictRun.status !== 1) fail('E2E strict exit', `expected 1 (SKIP rows present), got ${strictRun.status}`);
    try {
      const j = JSON.parse(strictRun.stdout);
      if (!j.rows.some(x => x.status === 'SKIP')) fail('E2E strict --json', 'expected at least one SKIP row');
    } catch (e) {
      fail('E2E strict --json', `stdout is not valid JSON: ${e.message}`);
    }
    const lenientRun = await spawnAwait([binPath, 'check', path.join(fixturesDir, 'green'), '--json']);
    if (lenientRun.status !== 0) fail('E2E lenient exit', `expected 0, got ${lenientRun.status}`);

    // deploy group against the loopback servers. Must use async spawn:
    // spawnSync blocks this process's event loop, and the loopback server
    // lives on that loop — it could never answer a synchronous child.
    function spawnAwait(args) {
      return new Promise(resolve => {
        const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', d => { out += d; });
        p.on('close', code => resolve({ status: code, stdout: out }));
      });
    }

    const depGreen = await spawnAwait([binPath, 'check', path.join(fixturesDir, 'deploy-green'), '--only=deploy', '--json']);
    if (depGreen.status !== 0) fail('E2E deploy green exit', `expected 0, got ${depGreen.status}`);
    try {
      const j = JSON.parse(depGreen.stdout);
      const d3 = j.rows.find(x => x.id === 'D3');
      if (!d3 || d3.status !== 'PASS') fail('E2E deploy green D3', `expected PASS, got ${d3 && d3.status}`);
      const d2 = j.rows.find(x => x.id === 'D2');
      if (!d2 || d2.status !== 'PASS') fail('E2E deploy green D2', `expected PASS, got ${d2 && d2.status}`);
    } catch (e) {
      fail('E2E deploy green --json', `stdout is not valid JSON: ${e.message}`);
    }

    const depBroken = await spawnAwait([binPath, 'check', path.join(fixturesDir, 'deploy-broken'), '--only=deploy']);
    if (depBroken.status !== 1) fail('E2E deploy broken exit', `expected 1, got ${depBroken.status}`);
    if (!/D2|D3|D4/.test(depBroken.stdout)) fail('E2E deploy broken output', 'expected FAIL rows for D2/D3/D4');
  }

  // 3) MCP server E2E: real stdio process, newline-delimited JSON-RPC.
  {
    const mcpPath = path.join(root, 'mcp', 'release-gate-mcp.mjs');
    const child = spawn(process.execPath, [mcpPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const pending = new Map();
    child.stdout.on('data', d => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
          }
        } catch { /* partial frame; wait for more data */ }
      }
    });
    let rpcSeq = 0;
    function rpc(method, params) {
      const id = ++rpcSeq;
      return new Promise(resolve => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }

    const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify', version: '0' } });
    if (!init.result || !init.result.serverInfo || init.result.serverInfo.name !== 'release-gate') {
      fail('MCP initialize', `unexpected serverInfo: ${JSON.stringify(init.result)}`);
    }
    // serverInfo.version must track package.json: a hardcoded string here was
    // already caught drifting once (0.1.0 while the manifest said 0.1.1).
    {
      const manifestVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
      const servedVersion = init.result && init.result.serverInfo && init.result.serverInfo.version;
      if (servedVersion !== manifestVersion) {
        fail('MCP serverInfo.version', `serves ${servedVersion}, manifest says ${manifestVersion}`);
      }
    }

    const list = await rpc('tools/list', {});
    const names = (list.result && list.result.tools ? list.result.tools : []).map(t => t.name);
    if (!names.includes('release_gate_check') || !names.includes('release_gate_init')) {
      fail('MCP tools/list', `missing tools: ${JSON.stringify(names)}`);
    }

    const call = await rpc('tools/call', { name: 'release_gate_check', arguments: { repoDir: path.join(fixturesDir, 'green') } });
    const text = call.result && call.result.content && call.result.content[0] ? call.result.content[0].text : '';
    if (!/\[PASS\s*\]\s+L1/.test(text)) fail('MCP call check', 'table missing L1 PASS row');
    if (!/exit code: 0/.test(text)) fail('MCP call check', 'missing exit code line');

    const bad = await rpc('tools/call', { name: 'release_gate_check', arguments: { repoDir: path.join(fixturesDir, 'broken-version') } });
    const badText = bad.result && bad.result.content && bad.result.content[0] ? bad.result.content[0].text : '';
    if (!/exit code: 1/.test(badText)) fail('MCP call broken', 'gate FAIL not reported in tool output');

    child.kill();
    await new Promise(r => child.on('close', r));
  }

  // 3) write or compare
  if (UPDATE) {
    const body = {};
    for (const [name, sig] of Object.entries(produced)) {
      body[name] = { sig };
    }
    fs.writeFileSync(goldenPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
    console.log(`golden updated: ${Object.keys(body).length} fixtures -> tests/golden.json`);
    console.log('review the diff, then run without --update to enforce.');
  } else {
    const missing = Object.keys(produced).filter(n => !golden[n]).length;
    console.log(`verify: ${Object.keys(produced).length} fixtures checked, ${failures} failure(s), ${missing} missing from golden`);
  }
} finally {
  await greenServer.close();
  await brokenServer.close();
}

process.exit(failures ? 1 : 0);
