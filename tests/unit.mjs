// unit.mjs — pure helpers and injected-runner paths for the release group.
// No real git, no real bin execution: both effects are faked so these tests
// are deterministic on any machine.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRelease, defaultRunners, parseChangelogHead, parseEntryDate, tagsInclude, entryPoints, filesCover, localToday } from '../checks/release.js';
import { checkDrift, pinnedSelfCommands, actionUses, compareActionRef } from '../checks/drift.js';
import { checkDeploy, robotsBlocksAll } from '../checks/deploy.js';
import { loadConfig, initConfig, ConfigError, defaultConfig } from '../shared/config.js';
import { exitCode, summarize } from '../shared/findings.js';

let passed = 0;
const failures = [];

function ok(cond, label) {
  if (cond) { passed++; return; }
  failures.push(label);
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) { passed++; return; }
  failures.push(`${label}: expected ${b}, got ${a}`);
}

function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-unit-'));
  for (const [f, content] of Object.entries(files)) {
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

const FAKE_RUNNERS = {
  ...defaultRunners(),
  git(args) {
    if (globalThis.__fakeGitOk === false) return { ok: false, reason: 'git unavailable (fake)' };
    if (args[0] === 'tag') return { ok: true, stdout: globalThis.__fakeTags ?? '' };
    if (args[0] === 'status') return { ok: true, stdout: globalThis.__fakePorcelain ?? '' };
    return { ok: false, reason: `unexpected git call: ${args.join(' ')}` };
  },
  bin() { return { ok: true, code: 0, stdout: '' }; }
};

function runRelease(files, runners) {
  const dir = tmpRepo(files);
  fs.mkdirSync(path.join(dir, '.git'));
  const cfg = defaultConfig();
  const rows = checkRelease(dir, cfg, runners || FAKE_RUNNERS);
  const byId = Object.fromEntries(rows.map(r => [r.id, r.status]));
  return { dir, rows, byId, code: exitCode(rows) };
}

// ---------- L3: git tag matching ----------
{
  const saved = { t: globalThis.__fakeTags, p: globalThis.__fakePorcelain };
  globalThis.__fakeTags = 'v1.2.3\nv1.2.2\n';
  globalThis.__fakePorcelain = '';
  let r = runRelease({
    'package.json': '{"name":"x","version":"1.2.3"}',
    'CHANGELOG.md': '# C\n\n## [1.2.3] - 2026-01-01\n'
  });
  eq(r.byId.L3, 'PASS', 'L3 tag v-prefixed match');
  eq(r.byId.L4, 'PASS', 'L4 clean worktree');

  globalThis.__fakeTags = 'v1.0.0\n';
  r = runRelease({
    'package.json': '{"name":"x","version":"1.2.3"}',
    'CHANGELOG.md': '# C\n\n## [1.2.3] - 2026-01-01\n'
  });
  eq(r.byId.L3, 'FAIL', 'L3 missing tag fails');

  globalThis.__fakeTags = 'v1.2.3\n';
  globalThis.__fakePorcelain = ' M docs/a.md\n?? new.txt\n';
  r = runRelease({
    'package.json': '{"name":"x","version":"1.2.3"}',
    'CHANGELOG.md': '# C\n\n## [1.2.3] - 2026-01-01\n'
  });
  eq(r.byId.L4, 'FAIL', 'L4 dirty worktree fails');
  ok(r.rows.find(x => x.id === 'L4').evidence.includes('2 uncommitted'), 'L4 evidence counts dirty entries');

  globalThis.__fakeTags = '';
  globalThis.__fakeGitOk = false;
  globalThis.__fakePorcelain = ' M docs/a.md\n?? new.txt\n';
  r = runRelease({
    'package.json': '{"name":"x","version":"1.2.3"}',
    'CHANGELOG.md': '# C\n\n## [1.2.3] - 2026-01-01\n'
  });
  eq(r.byId.L3, 'SKIP', 'L3 git unavailable -> SKIP');
  eq(r.byId.L4, 'SKIP', 'L4 git unavailable -> SKIP');
  ok(r.rows.find(x => x.id === 'L4').evidence.includes('git unavailable'), 'L4 skip reason mentions git');

  globalThis.__fakeTags = saved.t;
  globalThis.__fakePorcelain = saved.p;
  delete globalThis.__fakeGitOk;
}

// bare version tag (no v prefix) also matches
ok(tagsInclude('1.2.3\nother\n', '1.2.3'), 'tagsInclude matches bare version');
ok(!tagsInclude('v1.2.30\n', '1.2.3'), 'tagsInclude does not prefix-match');

// ---------- L6: entry points and files coverage ----------
eq(entryPoints({ bin: './a.js', main: './b.js', exports: { '.': './a.js', './sub': { import: './c.js' } } }),
  ['a.js', 'b.js', 'c.js'], 'entryPoints collects bin/main/exports, deduped');

eq(entryPoints({}), [], 'entryPoints empty package');

{
  const dir = tmpRepo({ 'a.js': 'x', 'lib/c.js': 'x' });
  const cov = filesCover(['a.js', 'lib/c.js', 'missing.js'], ['a.js', 'lib'], dir);
  eq(cov.uncovered, [{ entry: 'missing.js', reason: 'not found on disk' }], 'filesCover flags only the uncovered');
}

// ---------- drift regressions from the live benchmark (chalk/uuid false positives) ----------
{
  const runners = { ...FAKE_RUNNERS, registryLatest: async () => ({ ok: true, latest: '1.0.0' }) };

  // A release-tag link may legitimately point at an OLD version (migration
  // guide) — R1 must not treat it as a claim about the current version.
  const tagLink = tmpRepo({
    'package.json': '{"name":"x","version":"6.0.1"}',
    'README.md': '# x\n\n**IMPORTANT:** Chalk 5 is ESM. [Read more.](https://github.com/x/x/releases/tag/v5.0.0)\n',
    '.release-gate.json': '{"owner":"a","repo":"x"}'
  });
  let r = await checkDrift(tagLink, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R1').status, 'PASS', 'R1 tag link to old version is NOT a mismatch');

  // A site-relative URL ("/owner/repo/blob/main/file.js") is a web page path,
  // not a repo file — R4 must not flag it even when the target exists on disk.
  const siteRel = tmpRepo({
    'package.json': '{"name":"y","version":"1.0.0"}',
    'README.md': '# y\n\n**Tested**: [builds](/y/y/blob/main/wdio.conf.js) run on CI.\n',
    'wdio.conf.js': 'module.exports = {};',
    '.release-gate.json': '{"owner":"a","repo":"y"}'
  });
  r = await checkDrift(siteRel, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R4').status, 'PASS', 'R4 site-relative blob URL is not a repo path');
}

// ---------- R6: no-README branch (empty dir vs real project) ----------
{
  const runners = { ...FAKE_RUNNERS, actionLatest: async () => ({ ok: true, latest: 'v1' }) };

  // A directory that is not a project at all: no README, no manifest.
  // Verified live: Glama's MCP health probe calls the tool with no repository
  // mounted, and a FAIL there reads as an unhealthy server.
  const empty = tmpRepo({ 'notes.txt': 'scratch' });
  let r = await checkDrift(empty, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R6').status, 'SKIP', 'R6 empty dir (no readme, no manifest) -> SKIP');
  eq(exitCode(r), 0, 'R6 empty dir does not fail the gate');

  // A real project that lost its README is a genuine gap and must still fail.
  const noDocs = tmpRepo({ 'package.json': '{"name":"x","version":"1.0.0"}' });
  r = await checkDrift(noDocs, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R6').status, 'FAIL', 'R6 manifest without README -> FAIL');
  eq(exitCode(r), 1, 'R6 missing README fails the gate');
}

// ---------- R11: GitHub Actions version drift ----------
{
  // parsing: only owner/repo@ref counts; local, docker://, and ref-less are skipped
  const yml = [
    'jobs:',
    '  a:',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4.0.1 # comment',
    '      - uses: ./.github/actions/local',
    '      - uses: docker://alpine:3.19',
    '      - uses: owner/repo/sub@v1',
    '      - uses: no-repo-ref'
  ].join('\n');
  const uses = actionUses(yml);
  eq(uses.length, 3, 'actionUses: three github refs; local/docker/ref-less skipped');
  eq(uses[0], { full: 'actions/checkout', ref: 'v4', line: 4, spec: 'actions/checkout@v4' }, 'actionUses: first entry with line');
  eq(uses[1].ref, 'v4.0.1', 'actionUses: full semver ref kept, comment stripped');
  eq(uses[2].full, 'owner/repo/sub', 'actionUses: subpath preserved');

  // comparison rules
  eq(compareActionRef('v4', 'v7.0.1'), 'stale', 'v4 vs v7 -> stale');
  eq(compareActionRef('v4', 'v4.1.0'), 'ok', 'v4 vs v4.1.0 -> ok (same major)');
  eq(compareActionRef('v7.0.1', 'v7.0.1'), 'ok', 'exact -> ok');
  eq(compareActionRef('v8', 'v7.0.1'), 'ok', 'newer than latest -> ok (never a false alarm)');
  eq(compareActionRef('a'.repeat(40), 'v7'), 'skip', '40-hex sha -> skip');
  eq(compareActionRef('main', 'v7'), 'skip', 'branch ref -> skip');

  const runners = {
    ...FAKE_RUNNERS,
    registryLatest: async () => ({ ok: true, latest: '1.0.0' }),
    actionLatest: async (full) => ({ ok: true, latest: full === 'actions/checkout' ? 'v7.0.1' : 'v4.2.0' })
  };
  const base = { 'package.json': '{"name":"x","version":"1.0.0"}', 'README.md': '# x\n' };

  let dir = tmpRepo({ ...base, '.github/workflows/ci.yml': 'steps:\n  - uses: actions/checkout@v4\n' });
  let r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R11').status, 'FAIL', 'R11 stale major pin -> FAIL');
  ok(r.find(x => x.id === 'R11').evidence.includes('v7.0.1'), 'R11 evidence names the latest release');

  dir = tmpRepo({ ...base, '.github/workflows/ci.yml': 'steps:\n  - uses: actions/checkout@v7\n' });
  r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R11').status, 'PASS', 'R11 current major -> PASS');

  dir = tmpRepo({ ...base, '.github/workflows/ci.yml': 'steps:\n  - uses: actions/checkout@' + 'a'.repeat(40) + '\n' });
  r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R11').status, 'SKIP', 'R11 sha-only -> SKIP (deliberate immutability)');

  dir = tmpRepo(base);
  r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R11').status, 'SKIP', 'R11 no workflow files -> SKIP');

  const down = { ...FAKE_RUNNERS, registryLatest: async () => ({ ok: true, latest: '1.0.0' }), actionLatest: async () => ({ ok: false, reason: 'network error: timeout' }) };
  dir = tmpRepo({ ...base, '.github/workflows/ci.yml': 'steps:\n  - uses: actions/checkout@v4\n' });
  r = await checkDrift(dir, defaultConfig(), down);
  eq(r.find(x => x.id === 'R11').status, 'UNVERIFIED', 'R11 unreachable -> UNVERIFIED, never FAIL');

  r = await checkDrift(dir, { ...defaultConfig(), offline: true }, runners);
  eq(r.find(x => x.id === 'R11').status, 'SKIP', 'R11 offline -> SKIP');
}

// ---------- changelog parsing ----------eq(parseChangelogHead('# Changelog\n\n## [1.2.3] - 2026-01-15\n').version, '1.2.3', 'head parse: bracketed');
eq(parseChangelogHead('# C\n\n## 1.2.3\n').version, '1.2.3', 'head parse: plain');
eq(parseChangelogHead('# C\n\n### [1.0.0]\n').version, '1.0.0', 'head parse: h3 counts');
eq(parseChangelogHead('# 1.0.0\n\n## [0.9.0]\n').version, '0.9.0', 'head parse: h1 is not an entry');
eq(parseChangelogHead('# C\n\ntext only\n'), null, 'head parse: no entry -> null');
eq(parseEntryDate('x\n## [1.0.0] - 2026-05-06\n', 2).date, '2026-05-06', 'entry date on heading line');
eq(parseEntryDate('## [1.0.0]\n2026-05-06\n', 1).date, '2026-05-06', 'entry date on next line');
eq(parseEntryDate('## [1.0.0]\nno date here\n', 1), null, 'entry date absent -> null');
ok(dateIsPast('2026-01-01', '2026-11-30') === true, 'date past');
ok(dateIsPast('2027-01-01', '2026-11-30') === false, 'date future');

function dateIsPast(date, today) { return date <= today; }

// ---------- CRLF handled at the checkRelease layer ----------
{
  const r = runRelease({
    'package.json': '{"name":"x","version":"2.0.0"}',
    'CHANGELOG.md': '# C\r\n\r\n## [2.0.0] - 2026-01-01\r\n'
  });
  eq(r.byId.L1, 'PASS', 'L1 passes with CRLF changelog');
}

// ---------- bin smoke via injected runner ----------
{
  const runners = {
    ...FAKE_RUNNERS,
    bin() { return { ok: false, reason: 'bin exited 3' }; }
  };
  const r = runRelease({
    'package.json': '{"name":"x","version":"1.0.0","bin":"./cli.js"}',
    'CHANGELOG.md': '# C\n\n## [1.0.0] - 2026-01-01\n'
  }, runners);
  eq(r.byId.L5, 'FAIL', 'L5 bin runner failure -> FAIL');
}

{
  const runners = {
    ...FAKE_RUNNERS,
    bin() { return { ok: true, code: 0, stdout: '1.0.0\n' }; }
  };
  const r = runRelease({
    'package.json': '{"name":"x","version":"1.0.0","bin":{"x":"./cli.js"}}',
    'CHANGELOG.md': '# C\n\n## [1.0.0] - 2026-01-01\n',
    'cli.js': "console.log('stub');"
  }, runners);
  eq(r.byId.L5, 'PASS', 'L5 bin smoke prints matching version');
}

// ---------- config validation ----------
{
  const dir = tmpRepo({ 'release-gate.config.json': '{ not json' });
  let threw = null;
  try { loadConfig(dir); } catch (e) { threw = e; }
  ok(threw instanceof ConfigError, 'bad JSON -> ConfigError');

  const dir2 = tmpRepo({ 'release-gate.config.json': '{"schema":2}' });
  threw = null;
  try { loadConfig(dir2); } catch (e) { threw = e; }
  ok(threw instanceof ConfigError && /schema/.test(threw.message), 'unknown schema -> ConfigError');

  const dir3 = tmpRepo({ 'release-gate.config.json': '{"nope":true}' });
  threw = null;
  try { loadConfig(dir3); } catch (e) { threw = e; }
  ok(threw instanceof ConfigError && /nope/.test(threw.message), 'unknown key -> ConfigError');

  const dir4 = tmpRepo({});
  const cfg = loadConfig(dir4);
  eq(cfg, defaultConfig(), 'missing config -> defaults');

  const res = initConfig(dir4);
  ok(res.written === true, 'init writes when absent');
  const again = initConfig(dir4);
  ok(again.written === false, 'init does not overwrite');
}

// ---------- aggregation ----------
eq(exitCode([{ status: 'PASS' }, { status: 'SKIP' }]), 0, 'skip tolerated by default');
eq(exitCode([{ status: 'PASS' }, { status: 'SKIP' }], true), 1, 'strict: SKIP fails the gate');
eq(exitCode([{ status: 'UNVERIFIED' }], true), 1, 'strict: UNVERIFIED fails the gate');
eq(exitCode([{ status: 'PASS' }, { status: 'PASS' }], true), 0, 'strict: clean rows still pass');
eq(exitCode([{ status: 'PASS' }, { status: 'FAIL' }]), 1, 'exit 1 with any fail');
eq(summarize([{ status: 'PASS' }, { status: 'FAIL' }, { status: 'SKIP' }]),
  { total: 3, PASS: 1, FAIL: 1, SKIP: 1, UNVERIFIED: 0 }, 'summarize counts');

// ---------- drift R6 branches: monorepo + opaque manifest ----------
{
  const runners = { ...FAKE_RUNNERS, registryLatest: async () => ({ ok: true, latest: '1.0.0' }) };

  const mono = tmpRepo({
    'README.md': '# monorepo\n',
    '.release-gate.json': '{"owner":"a","repo":"monorepo"}',
    'packages/app/package.json': '{"name":"app","version":"1.0.0"}'
  });
  let r = await checkDrift(mono, defaultConfig(), runners);
  const r6 = r.find(x => x.id === 'R6');
  eq(r6.status, 'SKIP', 'R6 monorepo -> SKIP');
  ok(r6.evidence.includes('packages/app/package.json'), 'R6 monorepo evidence names the nested manifest');
  eq(r.find(x => x.id === 'R1').status, 'SKIP', 'R1 monorepo -> SKIP');

  const opaque = tmpRepo({
    'README.md': '# opaque\n',
    'MySolution.sln': 'solution file'
  });
  r = await checkDrift(opaque, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R6').status, 'SKIP', 'R6 opaque manifest -> SKIP');
  ok(r.find(x => x.id === 'R6').evidence.includes('not machine-checkable'), 'R6 opaque evidence explains why');
}

// ---------- sanity on today ----------
ok(/^\d{4}-\d{2}-\d{2}$/.test(localToday()), 'localToday format');

// ---------- drift group: pinned self-command extraction ----------
eq(pinnedSelfCommands('```\nnpm i mypkg@1.2.3\n```', 'mypkg'), [{ name: 'mypkg', pinned: '1.2.3', line: 2 }], 'pin extraction: npm i');
eq(pinnedSelfCommands('npx -y mypkg@1.0.0', 'mypkg'), [{ name: 'mypkg', pinned: '1.0.0', line: 1 }], 'pin extraction: npx -y');
eq(pinnedSelfCommands('npm i @scope/mypkg@2.0.0', '@scope/mypkg'), [{ name: '@scope/mypkg', pinned: '2.0.0', line: 1 }], 'pin extraction: scoped name');
eq(pinnedSelfCommands('npm i other@1.0.0', 'mypkg'), [], 'pin extraction: other packages ignored');
eq(pinnedSelfCommands('npm i mypkg', 'mypkg'), [], 'pin extraction: unpinned ignored');
eq(pinnedSelfCommands('', 'mypkg'), [], 'pin extraction: empty text');

// ---------- drift group: R10 registry paths (injected fake) ----------
const NO_NET = { ok: false, reason: 'network down (fake)' };
function driftRepo(readmeBody, extra = {}) {
  const dir = tmpRepo({
    'package.json': JSON.stringify({ name: 'mypkg', version: '1.2.3', bin: './cli.js', files: ['cli.js', 'README.md'] }),
    'cli.js': "console.log('1.2.3');",
    'CHANGELOG.md': '# C\n\n## [1.2.3] - 2026-01-01\n',
    'README.md': readmeBody,
    ...extra
  });
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}
async function driftRows(dir, cfg, registryResult) {
  const runners = {
    ...FAKE_RUNNERS,
    registryLatest: async () => registryResult
  };
  const rows = await checkDrift(dir, cfg, runners);
  const byId = Object.fromEntries(rows.map(r => [r.id, r.status]));
  return { rows, byId, code: exitCode(rows) };
}

{
  const body = 'Install:\n\n```\nnpm i mypkg@1.2.3\n```\n';
  let r = await driftRows(driftRepo(body), defaultConfig(), { ok: true, latest: '1.2.3' });
  eq(r.byId.R10, 'PASS', 'R10 pinned == registry latest -> PASS');

  r = await driftRows(driftRepo(body), defaultConfig(), { ok: true, latest: '2.0.0' });
  eq(r.byId.R10, 'FAIL', 'R10 stale pin -> FAIL');
  ok(r.rows.find(x => x.id === 'R10').evidence.includes('registry latest 2.0.0'), 'R10 fail evidence names both versions');

  r = await driftRows(driftRepo(body), defaultConfig(), NO_NET);
  eq(r.byId.R10, 'UNVERIFIED', 'R10 registry unreachable -> UNVERIFIED, not FAIL');

  r = await driftRows(driftRepo(body), { ...defaultConfig(), offline: true }, { ok: true, latest: '2.0.0' });
  eq(r.byId.R10, 'SKIP', 'R10 offline mode -> SKIP');

  r = await driftRows(driftRepo(body), { ...defaultConfig(), registry: { enabled: false } }, { ok: true, latest: '2.0.0' });
  eq(r.byId.R10, 'SKIP', 'R10 disabled in config -> SKIP');

  r = await driftRows(driftRepo('No install commands here.\n'), defaultConfig(), NO_NET);
  eq(r.byId.R10, 'SKIP', 'R10 no pinned self-command -> SKIP without touching network');

  r = await driftRows(driftRepo('```\nnpm i other@0.1.0\n```\n'), defaultConfig(), NO_NET);
  eq(r.byId.R10, 'SKIP', 'R10 other-package pin ignored');
}

// ---------- drift group: structural paths ----------
{
  const runners = { ...FAKE_RUNNERS, registryLatest: async () => ({ ok: true, latest: '1.0.0' }) };

  let dir = tmpRepo({
    'package.json': '{"name":"x","version":"1.0.0"}',
    '.release-gate.json': '{"owner":"a","repo":"x"}'
  });
  let r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R6').status, 'FAIL', 'R6 no readme -> FAIL');

  dir = tmpRepo({
    'README.md': '# no manifest repo\n\nSome text.\n',
    '.release-gate.json': '{"owner":"a","repo":"no-manifest-repo"}'
  });
  r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R6').status, 'SKIP', 'R6 no manifest -> SKIP');
  eq(r.find(x => x.id === 'R1').status, 'SKIP', 'R1 without manifest -> SKIP');
  eq(r.find(x => x.id === 'R5a').status, 'SKIP', 'R5a without package name -> SKIP');

  dir = tmpRepo({
    'package.json': '{"name":"t","version":"1.0.0"}',
    'README.md': '# t\n\nThe CLI is coming soon.\n',
    '.release-gate.json': '{"owner":"a","repo":"t"}'
  });
  r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R9.1')?.status, 'UNVERIFIED', 'R9 tense -> UNVERIFIED row');
  eq(exitCode(r), 0, 'R9 UNVERIFIED does not fail the gate');

  dir = tmpRepo({
    'package.json': '{"name":"t2","version":"1.0.0"}',
    'README.md': '# t2\n\nSee [missing](docs/missing.md).\n',
    '.release-gate.json': '{"owner":"a","repo":"t2"}'
  });
  r = await checkDrift(dir, defaultConfig(), runners);
  eq(r.find(x => x.id === 'R4.1')?.status, 'FAIL', 'R4 missing linked file -> FAIL');
  eq(exitCode(r), 1, 'R4 FAIL fails the gate');

  // slug from git remote via injected runner
  dir = tmpRepo({
    'package.json': '{"name":"t3","version":"1.0.0"}',
    'README.md': '# t3\n\nRepo: https://github.com/oldowner/t3\n'
  });
  fs.mkdirSync(path.join(dir, '.git'));
  const gitRunners = {
    ...FAKE_RUNNERS,
    git(args) {
      if (args[0] === 'config') return { ok: true, stdout: 'https://github.com/realowner/t3.git\n' };
      return { ok: true, stdout: '' };
    },
    registryLatest: async () => ({ ok: true, latest: '1.0.0' })
  };
  r = await checkDrift(dir, defaultConfig(), gitRunners);
  eq(r.find(x => x.id === 'R5b.1')?.status, 'FAIL', 'R5b old owner in readme -> FAIL');
}

// ---------- deploy group: injected http runner ----------
function httpFake(map) {
  // map: url -> { status, headers, body } | { networkError: 'reason' }
  // exact key wins over prefix, so /robots.txt is not shadowed by /
  return async url => {
    if (url in map) return resolve(map[url], url);
    const key = Object.keys(map).find(k => url.startsWith(k));
    if (!key) return { ok: false, reason: `unexpected url: ${url}` };
    return resolve(map[key], url);
  };
  function resolve(v, url) {
    if (v.networkError) return { ok: false, reason: v.networkError };
    return { ok: true, status: v.status ?? 200, headers: v.headers ?? {}, body: v.body ?? '' };
  }
}
function deployRows(cfg, map) {
  return checkDeploy('.', cfg, { http: httpFake(map) });
}

{
  const GOOD = {
    status: 200,
    headers: {
      'content-security-policy': "default-src 'self'",
      'strict-transport-security': 'max-age=31536000',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'permissions-policy': 'geolocation=()'
    },
    body: '<html>ENGINE v1.0.0</html>'
  };
  const cfg = { ...defaultConfig(), deploy: { url: 'http://x/', versionToken: 'v1.0.0', securityHeaders: true, indexable: true, retired: false, timeoutMs: 15000 } };
  const map = { 'http://x/': GOOD, 'http://x/robots.txt': { status: 404 } };

  let r = await deployRows(cfg, map);
  eq(r.find(x => x.id === 'D1').status, 'PASS', 'D1 200 -> PASS');
  eq(r.find(x => x.id === 'D2').status, 'PASS', 'D2 token present -> PASS');
  eq(r.find(x => x.id === 'D3').status, 'PASS', 'D3 all six headers -> PASS');
  eq(r.find(x => x.id === 'D4').status, 'PASS', 'D4 indexable, robots 404 -> PASS');
  eq(r.find(x => x.id === 'D5').status, 'SKIP', 'D5 not in retired mode -> SKIP');
  eq(exitCode(r), 0, 'deploy green exits 0');

  const missing3 = { ...GOOD, headers: { 'x-content-type-options': 'nosniff' } };
  r = await deployRows(cfg, { 'http://x/': missing3, 'http://x/robots.txt': { status: 404 } });
  eq(r.find(x => x.id === 'D3').status, 'FAIL', 'D3 missing headers -> FAIL');
  ok(r.find(x => x.id === 'D3').evidence.includes('missing 5/6'), 'D3 evidence counts missing headers');

  r = await deployRows(cfg, { 'http://x/': { status: 500, headers: {}, body: '' }, 'http://x/robots.txt': { status: 404 } });
  eq(r.find(x => x.id === 'D1').status, 'FAIL', 'D1 HTTP 500 -> FAIL (not UNVERIFIED)');

  r = await deployRows(cfg, { 'http://x/': { networkError: 'timeout' } });
  eq(r.find(x => x.id === 'D1').status, 'UNVERIFIED', 'D1 network error -> UNVERIFIED');
  eq(r.find(x => x.id === 'D2').status, 'UNVERIFIED', 'D2 unreachable -> UNVERIFIED');

  // D2 no token configured
  r = await deployRows({ ...cfg, deploy: { ...cfg.deploy, versionToken: null } }, map);
  eq(r.find(x => x.id === 'D2').status, 'SKIP', 'D2 no token configured -> SKIP');

  // D3 custom subset
  r = await deployRows({ ...cfg, deploy: { ...cfg.deploy, securityHeaders: ['X-Content-Type-Options'] } }, map);
  eq(r.find(x => x.id === 'D3').status, 'PASS', 'D3 custom subset covered -> PASS');
  r = await deployRows({ ...cfg, deploy: { ...cfg.deploy, securityHeaders: [] } }, map);
  eq(r.find(x => x.id === 'D3').status, 'SKIP', 'D3 empty subset -> SKIP');

  // D4 noindex directions
  const noindexHtml = '<html><meta name="robots" content="noindex">x v1.0.0</html>';
  r = await deployRows(cfg, { 'http://x/': { ...GOOD, body: noindexHtml }, 'http://x/robots.txt': { status: 404 } });
  eq(r.find(x => x.id === 'D4').status, 'FAIL', 'D4 noindex but expects indexable -> FAIL');

  const retiredCfg = { ...cfg, deploy: { ...cfg.deploy, indexable: false } };
  r = await deployRows(retiredCfg, { 'http://x/': { ...GOOD, body: noindexHtml }, 'http://x/robots.txt': { status: 404 } });
  eq(r.find(x => x.id === 'D4').status, 'PASS', 'D4 noindex and expects noindex -> PASS');

  r = await deployRows(cfg, {
    'http://x/': GOOD,
    'http://x/robots.txt': { status: 200, body: 'User-agent: *\nDisallow: /\n' }
  });
  eq(r.find(x => x.id === 'D4').status, 'FAIL', 'D4 robots disallows all -> FAIL');

  // Live false positive: github.com has `Disallow: /` only in the Bytespider
  // group while its wildcard group is open. A whole-file regex flagged it as
  // "disallows the whole site". Only the `User-agent: *` group counts.
  const githubLike = [
    'User-agent: *',
    'Disallow: /*/pulse',
    'Disallow: /search',
    '',
    'User-agent: Bytespider',
    'Disallow: /'
  ].join('\n');
  eq(robotsBlocksAll(githubLike), false, 'robots: Bytespider-only Disallow / is not whole-site');
  eq(robotsBlocksAll('User-agent: *\nDisallow: /\n'), true, 'robots: wildcard Disallow / is whole-site');
  eq(robotsBlocksAll('User-agent: otherbot\nDisallow: /\n'), false, 'robots: non-wildcard rule alone is not whole-site');

  r = await deployRows(cfg, { 'http://x/': GOOD, 'http://x/robots.txt': { status: 200, body: githubLike } });
  eq(r.find(x => x.id === 'D4').status, 'PASS', 'D4 github-like robots -> indexable PASS');

  // A WAF answer (401/403/429) is not evidence about the deploy: the site can
  // be healthy for people while blocking automated requests (live: npmjs.com).
  r = await deployRows(cfg, { 'http://x/': { status: 403, headers: {}, body: 'blocked' } });
  eq(r.find(x => x.id === 'D1').status, 'UNVERIFIED', 'D1 403 -> UNVERIFIED, not FAIL');
  eq(r.find(x => x.id === 'D3').status, 'UNVERIFIED', 'D3 on 403 -> UNVERIFIED');
  eq(r.find(x => x.id === 'D4').status, 'UNVERIFIED', 'D4 on 403 -> UNVERIFIED');
  r = await deployRows(cfg, { 'http://x/': { status: 429, headers: {}, body: 'slow down' } });
  eq(r.find(x => x.id === 'D1').status, 'UNVERIFIED', 'D1 429 -> UNVERIFIED');

  // X-Robots-Tag header counts as noindex
  r = await deployRows(retiredCfg, { 'http://x/': { ...GOOD, headers: { ...GOOD.headers, 'x-robots-tag': 'noindex' } }, 'http://x/robots.txt': { status: 404 } });
  eq(r.find(x => x.id === 'D4').status, 'PASS', 'D4 x-robots-tag noindex satisfies retired expectation');
}

// D5 retired mode
{
  const cfg = { ...defaultConfig(), deploy: { url: 'http://dead/', apiPath: '/api/data', retired: true, timeoutMs: 15000 } };
  const map = { 'http://dead/': { status: 404, headers: {}, body: '' }, 'http://dead/api/data': { status: 410, headers: {}, body: '' } };
  let r = await deployRows(cfg, map);
  eq(r.find(x => x.id === 'D5').status, 'PASS', 'D5 both endpoints 404/410 -> PASS');
  eq(r.find(x => x.id === 'D1').status, 'SKIP', 'D5 mode skips D1-D4');

  r = await deployRows(cfg, { 'http://dead/': { status: 200, headers: {}, body: 'still here' }, 'http://dead/api/data': { status: 404, headers: {}, body: '' } });
  eq(r.find(x => x.id === 'D5').status, 'FAIL', 'D5 root still 200 -> FAIL');

  r = await deployRows(cfg, { 'http://dead/': { networkError: 'timeout' } });
  eq(r.find(x => x.id === 'D5').status, 'UNVERIFIED', 'D5 network error -> UNVERIFIED');
}

// deploy group not configured / offline
{
  let r = await deployRows(defaultConfig(), {});
  eq(r.filter(x => x.group === 'deploy' && x.status === 'SKIP').length, 5, 'unconfigured deploy -> five SKIP rows');
  r = await deployRows({ ...defaultConfig(), offline: true, deploy: { ...defaultConfig().deploy, url: 'http://x/' } }, {});
  eq(r.filter(x => x.group === 'deploy' && x.status === 'SKIP').length, 5, 'offline deploy -> five SKIP rows');
}

// ---------- report ----------
console.log(`unit: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.error('  FAIL ' + f);
  process.exit(1);
}
