#!/usr/bin/env node
// release-gate — one command, a PASS/FAIL table, evidence for every row.
//
//   release-gate init            write release-gate.config.json (never overwrites)
//   release-gate check [dir]     run checks, print the table, exit 0/1/2
//
// Exit codes: 0 = no FAIL, 1 = at least one FAIL, 2 = configuration error.
// v0.1 implements the release group (L1..L6). deploy (D*) and drift (R*)
// groups land in later builds; asking for them by name is a config error,
// not a silent skip.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, initConfig, ConfigError } from '../shared/config.js';
import { checkRelease, defaultRunners } from '../checks/release.js';
import { checkDrift, defaultRegistryRunner, defaultActionLatest } from '../checks/drift.js';
import { checkDeploy, defaultHttpRunner } from '../checks/deploy.js';
import { exitCode, summarize } from '../shared/findings.js';
import { renderTable, renderJson } from '../shared/render.js';

export const IMPLEMENTED_GROUPS = ['release', 'drift', 'deploy'];

export async function runCheck(repoDir, { only = null, json = false, strict = false } = {}) {
  if (only && !IMPLEMENTED_GROUPS.includes(only)) {
    throw new ConfigError(`check group "${only}" is not implemented in this build (implemented: ${IMPLEMENTED_GROUPS.join(', ')})`);
  }
  const groups = only ? [only] : IMPLEMENTED_GROUPS;
  const cfg = loadConfig(repoDir);
  const rows = [];
  for (const g of groups) {
    if (g === 'release') rows.push(...checkRelease(repoDir, cfg, defaultRunners(repoDir)));
    else if (g === 'drift') rows.push(...await checkDrift(repoDir, cfg, { ...defaultRunners(repoDir), registryLatest: defaultRegistryRunner(), actionLatest: defaultActionLatest() }));
    else if (g === 'deploy') rows.push(...await checkDeploy(repoDir, cfg, { http: defaultHttpRunner(cfg.deploy && cfg.deploy.timeoutMs ? cfg.deploy.timeoutMs : 15000) }));
  }
  const summary = summarize(rows);
  const out = json ? renderJson(rows, summary) : renderTable(rows, summary, strict);
  return { out, rows, code: exitCode(rows, strict) };
}

async function main(argv) {
  if (argv[0] === '--version' || argv[0] === '-v') {
    // L5 checks that a bin answers --version with the manifest version;
    // this CLI must pass its own check.
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(pkg.version);
    return 0;
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === 'init') {
    const dir = path.resolve(rest[0] && !rest[0].startsWith('--') ? rest[0] : '.');
    const res = initConfig(dir);
    if (res.written) {
      console.log(`wrote ${res.path}`);
      return 0;
    }
    console.log(`kept ${res.path} (${res.reason})`);
    return 0;
  }

  if (cmd === 'check') {
    let dir = '.';
    let only = null;
    let json = false;
    let strict = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--json') json = true;
      else if (a === '--strict') strict = true;
      else if (a.startsWith('--only=')) only = a.slice(7);
      else if (!a.startsWith('--')) dir = a;
      else {
        console.error(`unknown flag: ${a}`);
        return 2;
      }
    }
    try {
      const { out, code } = await runCheck(path.resolve(dir), { only, json, strict });
      console.log(out);
      if (strict && code === 1) console.error('strict mode: SKIP/UNVERIFIED rows count as failures');
      return code;
    } catch (e) {
      if (e instanceof ConfigError) {
        console.error(`config error: ${e.message}`);
        return 2;
      }
      console.error(`check failed: ${e.message}`);
      return 2;
    }
  }

  console.log('release-gate — pre-release and post-deploy gate');
  console.log('');
  console.log('  release-gate init [dir]     write release-gate.config.json');
  console.log('  release-gate check [dir]    run checks and print the PASS/FAIL table');
  console.log('');
  console.log('  flags: --json | --only=<group> | --strict');
  console.log('  exit codes: 0 clean, 1 any FAIL (or SKIP/UNVERIFIED with --strict), 2 config error');
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // Assign exitCode instead of calling process.exit(): a hard exit can abort
  // (0xC0000409 on Windows) while undici's keep-alive sockets are pending.
  // Natural exit waits for the pool to drain (sub-second in practice).
  process.exitCode = await main(process.argv.slice(2));
}
