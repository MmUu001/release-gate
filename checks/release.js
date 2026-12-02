// checks/release.js — the release group (L1..L6), all local, no network.
//
// Every check follows the claim-audit constitution: a claim is only judged
// when a second truth source exists inside the repo; otherwise the row is
// SKIP (with a reason) or UNVERIFIED — never silently passed.
//
// External effects are injected so tests can run without real git or real
// bin execution:
//   runners.git(args)    -> { ok: true, stdout } | { ok: false, reason }
//   runners.bin(entryAbs) -> { ok: true, code, stdout } | { ok: false, reason }

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { STATUS, row } from '../shared/findings.js';

const GIT_TIMEOUT_MS = 5000;
const BIN_TIMEOUT_MS = 10000;

export function defaultRunners(repoDir = process.cwd()) {
  return {
    git(args) {
      // Always anchor to the repo being checked, never the CLI's own cwd.
      try {
        const stdout = execFileSync('git', ['-C', repoDir, ...args], { timeout: GIT_TIMEOUT_MS, encoding: 'utf8' });
        return { ok: true, stdout };
      } catch (e) {
        return { ok: false, reason: e.killSignal || e.signal ? `git timed out after ${GIT_TIMEOUT_MS}ms` : `git exited ${e.status}` };
      }
    },
    bin(entryAbs) {
      try {
        const stdout = execFileSync(process.execPath, [entryAbs, '--version'], { timeout: BIN_TIMEOUT_MS, encoding: 'utf8' });
        return { ok: true, code: 0, stdout };
      } catch (e) {
        const reason = e.killSignal || e.signal
          ? `bin smoke timed out after ${BIN_TIMEOUT_MS}ms`
          : `bin exited ${e.status}`;
        return { ok: false, reason, stdout: typeof e.stdout === 'string' ? e.stdout : '' };
      }
    }
  };
}

// ---------- pure helpers (exported for unit tests) ----------

// First `## [x.y.z]` / `## x.y.z` heading in the changelog body.
// Returns { version, line } or null. CRLF-safe (line endings stripped upstream).
export function parseChangelogHead(text) {
  const re = /^[ \t]*#{2,}[ \t]+\[?v?(\d+\.\d+\.\d+)\b[^\n]*/gm;
  const m = re.exec(text);
  if (!m) return null;
  const before = text.slice(0, m.index);
  const line = before.split('\n').length; // 1-based line number of the heading
  return { version: m[1], line };
}

// A YYYY-MM-DD date on the heading line itself or the line right after it.
// Returns { date: 'YYYY-MM-DD' } | null.
export function parseEntryDate(text, headingLine) {
  const lines = text.split('\n');
  const around = [lines[headingLine - 1], lines[headingLine]].filter(Boolean);
  for (const l of around) {
    const m = /(\d{4}-\d{2}-\d{2})/.exec(l);
    if (m) return { date: m[1] };
  }
  return null;
}

export function dateIsPastOrToday(date, today) {
  return date <= today; // ISO strings compare lexicographically
}

// Exact match on either vX.Y.Z or X.Y.Z.
export function tagsInclude(tagLines, version) {
  const wanted = new Set([version, `v${version}`]);
  return tagLines.split('\n').map(s => s.trim()).filter(Boolean).some(t => wanted.has(t));
}

// Collect every relative file path a package declares as an entry point:
// bin (string or object), main, and all string leaves of exports.
export function entryPoints(pkg) {
  const out = [];
  const push = p => { if (typeof p === 'string' && p.length) out.push(p); };
  const bin = pkg.bin;
  if (typeof bin === 'string') push(bin);
  else if (bin && typeof bin === 'object') for (const v of Object.values(bin)) push(v);
  push(pkg.main);
  const walk = node => {
    if (typeof node === 'string') push(node);
    else if (node && typeof node === 'object') for (const v of Object.values(node)) walk(v);
  };
  walk(pkg.exports);
  return [...new Set(out.map(p => p.replace(/^\.\//, '')))];
}

// npm-style coverage: a files entry covers an entry point when it equals it
// or names a directory prefix above it. Dotfiles inside are npm's business,
// not ours — we only flag entry points that no files entry could possibly ship.
export function filesCover(entries, filesArr, repoDir) {
  const norm = s => s.replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+$/, '');
  const files = filesArr.map(norm);
  const uncovered = [];
  for (const e of entries) {
    const p = norm(e);
    const covered = files.some(f => f === p || p.startsWith(f + '/'));
    const onDisk = fs.existsSync(path.join(repoDir, p));
    if (!onDisk) uncovered.push({ entry: e, reason: 'not found on disk' });
    else if (!covered) uncovered.push({ entry: e, reason: 'outside files allowlist' });
  }
  return { uncovered };
}

// ---------- the check group ----------

export function checkRelease(repoDir, cfg, runners = defaultRunners(), today = localToday()) {
  const rows = [];
  const pkgDir = path.join(repoDir, cfg.packageDir);
  const pkgPath = path.join(pkgDir, 'package.json');
  const pkgRaw = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf8') : null;
  if (pkgRaw === null) {
    // No manifest: nothing to verify against. Honest full-group SKIP, not a crash.
    const descs = [
      ['L1', 'package.json version matches CHANGELOG head'],
      ['L2', 'CHANGELOG head entry date is today or earlier'],
      ['L3', 'current version has a matching git tag'],
      ['L4', 'worktree has no uncommitted changes'],
      ['L5', 'bin entry prints the manifest version on --version'],
      ['L6', 'files allowlist covers every declared entry point']
    ];
    for (const [id, desc] of descs) {
      rows.push(row(id, 'release', desc, STATUS.SKIP, `no package.json at ${cfg.packageDir}`));
    }
    return rows;
  }
  let pkg;
  try {
    pkg = JSON.parse(pkgRaw);
  } catch (e) {
    rows.push(row('L1', 'release', 'package.json version matches CHANGELOG head', STATUS.FAIL, 'package.json is not valid JSON', e.message));
    return rows;
  }
  const version = pkg.version;

  if (!version) {
    rows.push(row('L1', 'release', 'package.json version matches CHANGELOG head', STATUS.SKIP, 'no version field in package.json'));
    return rows.slice(); // nothing else can run meaningfully without a version
  }

  // L1 — manifest version vs changelog head
  const clPath = path.join(repoDir, cfg.changelog);
  const cl = fs.existsSync(clPath) ? fs.readFileSync(clPath, 'utf8').replace(/\r\n/g, '\n') : null;
  if (cl === null) {
    rows.push(row('L1', 'release', 'package.json version matches CHANGELOG head', STATUS.SKIP, `no changelog at ${cfg.changelog}`));
    rows.push(row('L2', 'release', 'CHANGELOG head entry date is today or earlier', STATUS.SKIP, 'no changelog'));
  } else {
    const head = parseChangelogHead(cl);
    if (!head) {
      rows.push(row('L1', 'release', 'package.json version matches CHANGELOG head', STATUS.FAIL, `no version entry in ${cfg.changelog}`, `manifest says ${version}`));
    } else if (head.version === version) {
      rows.push(row('L1', 'release', 'package.json version matches CHANGELOG head', STATUS.PASS, `${version} == ${version} @ line ${head.line}`));
    } else {
      rows.push(row('L1', 'release', 'package.json version matches CHANGELOG head', STATUS.FAIL, `manifest ${version} != changelog ${head.version} @ line ${head.line}`));
    }

    // L2 — head entry date
    const d = head ? parseEntryDate(cl, head.line) : null;
    if (!head || !d) {
      rows.push(row('L2', 'release', 'CHANGELOG head entry date is today or earlier', STATUS.SKIP, 'head entry has no date'));
    } else if (dateIsPastOrToday(d.date, today)) {
      rows.push(row('L2', 'release', 'CHANGELOG head entry date is today or earlier', STATUS.PASS, `${d.date} <= ${today}`));
    } else {
      rows.push(row('L2', 'release', 'CHANGELOG head entry date is today or earlier', STATUS.FAIL, `${d.date} is in the future (today: ${today})`));
    }
  }

  // L3 / L4 — git-backed checks
  const gitActive = cfg.git && fs.existsSync(path.join(repoDir, '.git'));
  if (!cfg.git) {
    rows.push(row('L3', 'release', 'current version has a matching git tag', STATUS.SKIP, 'git checks disabled in config'));
    rows.push(row('L4', 'release', 'worktree has no uncommitted changes', STATUS.SKIP, 'git checks disabled in config'));
  } else if (!gitActive) {
    rows.push(row('L3', 'release', 'current version has a matching git tag', STATUS.SKIP, 'not a git repository'));
    rows.push(row('L4', 'release', 'worktree has no uncommitted changes', STATUS.SKIP, 'not a git repository'));
  } else {
    const tags = runners.git(['tag', '--list']);
    if (!tags.ok) {
      rows.push(row('L3', 'release', 'current version has a matching git tag', STATUS.SKIP, `git unavailable: ${tags.reason}`));
    } else if (tagsInclude(tags.stdout, version)) {
      rows.push(row('L3', 'release', 'current version has a matching git tag', STATUS.PASS, `tag found for ${version}`));
    } else {
      rows.push(row('L3', 'release', 'current version has a matching git tag', STATUS.FAIL, `no tag v${version} or ${version}`));
    }

    const st = runners.git(['status', '--porcelain']);
    if (!st.ok) {
      rows.push(row('L4', 'release', 'worktree has no uncommitted changes', STATUS.SKIP, `git unavailable: ${st.reason}`));
    } else {
      const dirty = st.stdout.split('\n').map(s => s.trim()).filter(Boolean);
      if (dirty.length === 0) {
        rows.push(row('L4', 'release', 'worktree has no uncommitted changes', STATUS.PASS, 'clean worktree'));
      } else {
        rows.push(row('L4', 'release', 'worktree has no uncommitted changes', STATUS.FAIL, `${dirty.length} uncommitted change(s), e.g. "${dirty[0]}"`));
      }
    }
  }

  // L5 — bin smoke: run the declared bin with --version, compare to manifest
  if (!cfg.binSmoke) {
    rows.push(row('L5', 'release', 'bin entry prints the manifest version on --version', STATUS.SKIP, 'disabled in config'));
  } else {
    const bin = pkg.bin;
    const rel = typeof bin === 'string' ? bin : (bin && typeof bin === 'object' ? Object.values(bin)[0] : null);
    if (!rel) {
      rows.push(row('L5', 'release', 'bin entry prints the manifest version on --version', STATUS.SKIP, 'no bin declared'));
    } else {
      const entryAbs = path.join(pkgDir, rel.replace(/^\.\//, ''));
      if (!fs.existsSync(entryAbs)) {
        rows.push(row('L5', 'release', 'bin entry prints the manifest version on --version', STATUS.FAIL, `bin entry not found: ${rel}`));
      } else {
        const r = runners.bin(entryAbs);
        if (!r.ok) {
          rows.push(row('L5', 'release', 'bin entry prints the manifest version on --version', STATUS.FAIL, r.reason));
        } else {
          const printed = String(r.stdout).trim();
          if (printed === version) {
            rows.push(row('L5', 'release', 'bin entry prints the manifest version on --version', STATUS.PASS, `printed ${printed}`));
          } else {
            rows.push(row('L5', 'release', 'bin entry prints the manifest version on --version', STATUS.FAIL, `printed "${printed}", manifest says ${version}`));
          }
        }
      }
    }
  }

  // L6 — files allowlist covers every declared entry point
  const entries = entryPoints(pkg);
  if (entries.length === 0) {
    rows.push(row('L6', 'release', 'files allowlist covers every declared entry point', STATUS.SKIP, 'no bin/main/exports declared'));
  } else if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    rows.push(row('L6', 'release', 'files allowlist covers every declared entry point', STATUS.SKIP, 'no files allowlist; npm includes everything'));
  } else {
    const { uncovered } = filesCover(entries, pkg.files, pkgDir);
    if (uncovered.length === 0) {
      rows.push(row('L6', 'release', 'files allowlist covers every declared entry point', STATUS.PASS, `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} covered`));
    } else {
      const first = uncovered[0];
      rows.push(row('L6', 'release', 'files allowlist covers every declared entry point', STATUS.FAIL, `${first.entry}: ${first.reason}${uncovered.length > 1 ? ` (+${uncovered.length - 1} more)` : ''}`));
    }
  }

  return rows;
}

export function localToday() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}
