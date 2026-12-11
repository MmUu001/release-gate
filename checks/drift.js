// checks/drift.js — documentation drift group, ported from claim-audit v0.2.0
// (scan.mjs) with the original rules preserved: R1, R4, R5a/b, R6, R8, R9.
// New in this build: R10 — pinned install commands for THIS package are
// checked against the npm registry's latest dist-tag ("release-side drift").
//
// Rule semantics follow the claim-audit constitution:
//   - a claim is only judged when a second truth source exists;
//   - missing truth sources are SKIP/UNVERIFIED, never silent passes.
//
// Status mapping (gate semantics, stricter than the audit report):
//   ERR finding      -> FAIL  (blocks the gate)
//   WARN finding     -> FAIL  (real drift: missing refs, leaks, stale pins)
//   INFO finding     -> UNVERIFIED (needs a human: R9 tense, R4 gitignored)
//   structural gaps  -> SKIP  (no readme, no manifest, offline, ...)
//
// External effects are injected, same as the release group:
//   runners.git(args)                  -> { ok, stdout } | { ok: false, reason }
//   runners.registryLatest(name)       -> { ok: true, latest } | { ok: false, reason }

import fs from 'node:fs';
import path from 'node:path';
import { row, STATUS } from '../shared/findings.js';

const REGISTRY_TIMEOUT_MS = 15000;
const REGISTRY_RETRIES = 1;

// ---------- helpers ported from claim-audit scan.mjs (unchanged logic) ----------

function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }

export function findReadme(dir) {
  try {
    const f = fs.readdirSync(dir).find(x => /^readme(\.md|\.markdown|\.txt|\.rst|\.adoc|\.org)?$/i.test(x));
    return f || null;
  } catch { return null; }
}

function loadPkg(dir) {
  const t = readText(path.join(dir, 'package.json'));
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

function metaSlug(dir) {
  for (const name of ['.release-gate.json', '.claim-audit.json']) {
    const t = readText(path.join(dir, name));
    if (!t) continue;
    try {
      const j = JSON.parse(t);
      if (j.owner && j.repo) return { owner: j.owner, repo: j.repo, via: name };
    } catch { /* next */ }
  }
  return null;
}

function gitignorePatterns(dir) {
  const t = readText(path.join(dir, '.gitignore'));
  if (!t) return [];
  return t.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
}

export function isIgnored(rel, patterns) {
  const norm = rel.replace(/\\/g, '/');
  const base = norm.split('/').pop();
  return patterns.some(raw => {
    if (!raw || raw.startsWith('#') || raw.startsWith('!')) return false;
    const p = raw.replace(/^\.?\//, '');
    if (!p) return false;
    if (p.endsWith('/')) return norm.startsWith(p);
    if (!p.includes('/')) {
      if (p.startsWith('*.')) return base.endsWith(p.slice(1));
      return base === p || norm === p || norm.startsWith(p + '/');
    }
    if (p.startsWith('*.')) return norm.endsWith(p.slice(1));
    return norm === p || norm.startsWith(p + '/');
  });
}

const EXTS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.yml', '.yaml', '.sh', '.py', '.toml'];
function existsWithFallback(dir, rel) {
  for (const e of EXTS) {
    try { if (fs.statSync(path.join(dir, rel + e))) return true; } catch { /* next */ }
  }
  return false;
}

const CODEY = /\.(json|js|mjs|cjs|ts|tsx|jsx|md|yml|yaml|sh|toml|py|txt|cfg|conf|html|css)$/i;
const CREATEY = /\b(create|add|make|generate|copy|rename|export)\b|创建|新建|生成|写入|寫入|写成|寫成|复制|複製|重命名/i;

export function createdBasenames(text) {
  const set = new Set();
  let inFence = false;
  for (const s of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(s)) { inFence = !inFence; continue; }
    if (inFence || !CREATEY.test(s)) continue;
    for (const m of s.matchAll(/`([^`]+)`/g)) {
      const base = m[1].trim().replace(/^\.?\//, '').split('/').pop();
      if (base && /=|\./.test(base)) set.add(base);
    }
  }
  return set;
}

export function pathRefs(text) {
  const out = new Map();
  let inFence = false;
  text.split(/\r?\n/).forEach((s, i) => {
    if (/^\s*(```|~~~)/.test(s)) { inFence = !inFence; return; }
    if (inFence) return;

    const add = (raw, kind) => {
      const tok = raw.trim();
      if (!tok || tok.length > 120) return;
      if (/^(https?:|#|mailto:|www\.)/i.test(tok)) return;
      // Site-relative URLs ("/uuidjs/uuid/blob/main/x.js") are web page
      // paths, not repo files — and stripping the leading slash would turn
      // them into fake multi-segment repo paths. Same for GitHub blob/tree
      // page paths appearing without scheme.
      if (tok.startsWith('/')) return;
      if (/\/(blob|tree)\/[\w.-]+(\/|$)/.test(tok)) return;
      if (/[<>*|${}]/.test(tok)) return;
      if (!/^[\w.@\-/]+$/.test(tok)) return;
      const hasSlash = tok.includes('/');
      if (!hasSlash && !CODEY.test(tok)) return;
      const rel = tok.replace(/^\.?\//, '').replace(/\/$/, '');
      if (!rel || rel.startsWith('..') || rel.startsWith('node_modules')) return;
      const key = rel + '|' + kind;
      if (!out.has(key)) out.set(key, { rel, line: i + 1, kind });
    };

    for (const m of s.matchAll(/\]\(([^)\s]+)\)/g)) add(m[1], 'link');
    for (const m of s.matchAll(/(?:src|href)="([^"]+)"/g)) add(m[1], 'link');
    if (!CREATEY.test(s)) for (const m of s.matchAll(/`([^`]+)`/g)) add(m[1], 'inline');
  });
  return [...out.values()];
}

export function normalizeName(n) {
  return String(n || '').replace(/^@[^/]+\//, '').toLowerCase().replace(/\.js$/, '').replace(/[-_]js$/, '');
}

const MACHINE_MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'pubspec.yaml', 'pom.xml', 'build.gradle'];
const OPAQUE_MANIFESTS = /\.(sln|csproj|vcxproj|fsproj)$|^packages\.config$/i;
const SCAFFOLD_NAME = /starter|boilerplate|template|scaffold|example|demo|untitled|^my[-_]|^test$/i;
const MONOREPO_GROUPS = /^(apps|packages|services|libs|crates|cmd|modules|plugins|integrations|examples|sdk|sdks)$/i;

function findNestedManifests(dir, limit = 5) {
  const hits = [];
  let groups = [];
  try { groups = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && MONOREPO_GROUPS.test(d.name)); } catch { return hits; }
  for (const g of groups) {
    const base = path.join(dir, g.name);
    let subs = [];
    try { subs = fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { continue; }
    for (const sub of subs) {
      const found = MACHINE_MANIFESTS.find(m => fs.existsSync(path.join(base, sub.name, m)));
      if (found) hits.push(g.name + '/' + sub.name + '/' + found);
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

const OUTPUT_SEG = /(^|\/)(dist|build|out|target|coverage|\.next|\.nuxt|vendor)(\/|$)/i;
const ABS_PATH = /[A-Za-z]:\\Users\\[\w.\-]+|\/Users\/[\w.\-]+|\/home\/[\w.\-]+/;
const TENSE = /not yet (released|published)|coming soon|尚未发布|即将发布|即将上线|未发布/i;

function pathFindings(dir, fileName, text, ign, basePrefix) {
  const out = [];
  const created = createdBasenames(text);
  for (const r of pathRefs(text)) {
    if (existsWithFallback(dir, (basePrefix || '') + r.rel)) continue;
    if (OUTPUT_SEG.test(r.rel)) continue;
    const top = r.rel.split('/')[0];
    const ignored = isIgnored(r.rel, ign);
    const base = r.rel.split('/').pop();
    if (r.kind === 'inline' && !ignored && !fs.existsSync(path.join(dir, (basePrefix || '') + top))) continue;
    if (ignored && created.has(base)) {
      out.push({ level: 'INFO', file: fileName, line: r.line, rule: 'R4', code: 'gitignored-and-instructed', msg: r.rel + ' (file states how to create it)' });
      continue;
    }
    const level = r.kind === 'link' && !ignored ? 'ERR' : 'WARN';
    out.push({
      level, file: fileName, line: r.line, rule: 'R4',
      code: ignored ? 'referenced-but-gitignored' : 'referenced-but-missing',
      msg: r.rel + (ignored ? ' (gitignored; file should say how to create it)' : ''),
    });
  }
  return out;
}

function absPathFindings(fileName, text) {
  const out = [];
  text.split(/\r?\n/).forEach((s, i) => {
    const m = s.match(ABS_PATH);
    if (m && !/^(you|your|user|username|name|example|foo|bar|me)$/i.test(m[0].split(/[\\/]/).pop())) out.push({ level: 'WARN', file: fileName, line: i + 1, rule: 'R8', code: 'local-path', msg: m[0] + ' (machine-specific path or username)' });
  });
  return out;
}

function tenseFindings(fileName, text) {
  const out = [];
  text.split(/\r?\n/).forEach((s, i) => {
    const m = s.match(TENSE);
    if (m) out.push({ level: 'INFO', file: fileName, line: i + 1, rule: 'R9', code: 'release-tense', msg: '\'' + m[0] + '\'' + ' — confirm against the current release state' });
  });
  return out;
}

function versionFindings(fileName, text, pkgVersion) {
  // Only an npm-install pin is an unambiguous claim about the CURRENT version
  // ("install this package at this exact version" must match the manifest).
  // Release-tag links are deliberately NOT checked: docs legitimately link to
  // old tags all the time (migration guides, changelog anchors) — a live
  // benchmark over 10 real repos caught chalk/chalk being wrongly flagged for
  // exactly that. Tag mismatches stay a human review question.
  const PATTERNS = [
    /npm\s+(?:i|install)(?:\s+-g)?\s+((?:@[\w.-]+\/)?[\w.-]+)@v?(\d+\.\d+\.\d+)/
  ];
  const out = [];
  text.split(/\r?\n/).forEach((s, i) => {
    for (const re of PATTERNS) {
      const m = s.match(re);
      if (!m) continue;
      const pinned = m[2];
      if (pinned !== pkgVersion) {
        out.push({ level: 'WARN', file: fileName, line: i + 1, rule: 'R1', code: 'version-mismatch', msg: 'pinned ' + pinned + ', manifest says ' + pkgVersion });
        break;
      }
    }
  });
  return out;
}

// ---------- R10: release-side drift (new in this build) ----------

// Pinned install commands for THIS package, e.g. `npm i release-gate@1.2.0`.
// Deps and other packages documented with pins are someone else's claim.
export function pinnedSelfCommands(text, pkgName) {
  const out = [];
  const target = normalizeName(pkgName);
  if (!target) return out;
  const RES = [
    /npm\s+(?:i|install)(?:\s+-g)?\s+((?:@[\w.-]+\/)?[\w.-]+)@v?(\d+\.\d+\.\d+)/g,
    /npx\s+(?:-y\s+)?((?:@[\w.-]+\/)?[\w.-]+)@v?(\d+\.\d+\.\d+)/g
  ];
  text.split(/\r?\n/).forEach((s, i) => {
    for (const re of RES) {
      for (const m of s.matchAll(re)) {
        if (normalizeName(m[1]) !== target) continue;
        out.push({ name: m[1], pinned: m[2], line: i + 1 });
      }
    }
  });
  // dedupe by line+pinned
  const seen = new Set();
  return out.filter(x => {
    const k = x.line + '|' + x.pinned;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------- default registry runner ----------

export function defaultRegistryRunner() {
  return async function registryLatest(name) {
    let lastErr = null;
    for (let attempt = 0; attempt <= REGISTRY_RETRIES; attempt++) {
      try {
        const res = await fetch(`https://registry.npmjs.org/-/package/${encodeURIComponent(name)}/dist-tags`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS)
        });
        if (res.status === 404) return { ok: false, reason: 'package not on npm registry' };
        if (res.ok) {
          const j = await res.json();
          if (j && typeof j.latest === 'string') return { ok: true, latest: j.latest };
          return { ok: false, reason: 'registry response missing dist-tags.latest' };
        }
        lastErr = `registry responded ${res.status}`;
      } catch (e) {
        lastErr = e && e.name === 'TimeoutError' ? `registry timed out after ${REGISTRY_TIMEOUT_MS}ms` : `network error: ${e.message}`;
      }
    }
    return { ok: false, reason: lastErr };
  };
}

// ---------- R11: GitHub Actions version drift ----------

const WORKFLOW_DIR = '.github/workflows';
const WORKFLOW_FILE = /\.ya?ml$/i;

// The files whose `uses:` lines are versioned by GitHub tags. Docs are excluded
// on purpose: a README example pin is not a behaviour of this repo.
export function workflowFiles(repoDir) {
  const out = [];
  const dir = path.join(repoDir, WORKFLOW_DIR);
  try {
    for (const f of fs.readdirSync(dir).sort()) {
      if (WORKFLOW_FILE.test(f)) out.push(`${WORKFLOW_DIR}/${f}`);
    }
  } catch { /* no workflows directory */ }
  for (const root of ['action.yml', 'action.yaml']) {
    if (readText(path.join(repoDir, root)) !== null) out.push(root);
  }
  return out;
}

// Extract `uses: owner/repo@ref` (also `owner/repo/sub@ref`). Local actions
// (./path) and docker:// refs carry no GitHub tag, so they are not claims about
// a version and are skipped here rather than reported.
export function actionUses(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const m = line.match(/^\s*-?\s*uses:\s*["']?([^"'\s#]+)["']?/);
    if (!m) return;
    const spec = m[1];
    if (/^\.\//.test(spec) || /^docker:\/\//i.test(spec)) return;
    const at = spec.lastIndexOf('@');
    if (at <= 0) return;
    const full = spec.slice(0, at);
    const ref = spec.slice(at + 1);
    if (!/^[\w.-]+\/[\w.-]+/.test(full)) return;
    out.push({ full, ref, line: i + 1, spec });
  });
  return out;
}

export function isCommitSha(ref) { return /^[0-9a-f]{40}$/i.test(ref); }

// A ref that starts with a letter and is not v<number> is a branch or alias
// (main, master, latest) — not a version claim we can judge.
export function isUnpinnedRef(ref) {
  return !/^v?\d/.test(ref);
}

// Compare a `uses:` ref against the action's newest tag.
//   'skip'  — ref is a commit SHA, a branch, or unparseable
//   'ok'    — major version matches (v4 vs v5.1.2 => stale; v4 vs v4.0.7 => ok)
//   'stale' — the pinned major is behind the latest release's major
export function compareActionRef(ref, latestTag) {
  if (isCommitSha(ref) || isUnpinnedRef(ref)) return 'skip';
  const refMajor = (ref.match(/^v?(\d+)/) || [])[1];
  const latestMajor = (String(latestTag).match(/v?(\d+)/) || [])[1];
  if (!refMajor || !latestMajor) return 'skip';
  return Number(refMajor) < Number(latestMajor) ? 'stale' : 'ok';
}

// Default runner: the action's latest release tag, falling back to its newest
// tag when the repo publishes no releases (many actions tag only).
export function defaultActionLatest() {
  return async function actionLatest(fullName) {
    const H = { accept: 'application/vnd.github+json', 'user-agent': 'release-gate' };
    let lastErr = null;
    for (let attempt = 0; attempt <= REGISTRY_RETRIES; attempt++) {
      try {
        let res = await fetch(`https://api.github.com/repos/${fullName}/releases/latest`, {
          headers: H, signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS)
        });
        if (res.status === 403) {
          // Unauthenticated API is 60 requests/hour; do not burn retries on it.
          return { ok: false, reason: 'GitHub API rate limit reached (unauthenticated) — rerun later or use --offline' };
        }
        if (res.ok) {
          const j = await res.json();
          if (j && typeof j.tag_name === 'string') return { ok: true, latest: j.tag_name };
        }
        res = await fetch(`https://api.github.com/repos/${fullName}/tags?per_page=1`, {
          headers: H, signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS)
        });
        if (res.ok) {
          const arr = await res.json();
          if (Array.isArray(arr) && arr[0] && typeof arr[0].name === 'string') return { ok: true, latest: arr[0].name };
          return { ok: false, reason: 'no tags on the action repository' };
        }
        lastErr = `github responded ${res.status}`;
      } catch (e) {
        lastErr = e && e.name === 'TimeoutError' ? `github timed out after ${REGISTRY_TIMEOUT_MS}ms` : `network error: ${e.message}`;
      }
    }
    return { ok: false, reason: lastErr };
  };
}

// ---------- the check group ----------

// Convert one finding to a row. Finding rows always carry a sequence suffix
// (R4.1, R4.2, ...) so a clean rule (plain "R4" PASS) never shares its id
// with a failing one; snapshots and CI can pin either unambiguously.
function findingRow(f, seq) {
  const id = `${f.rule}.${seq + 1}`;
  const ev = `${f.file}${f.line ? ':' + f.line : ''} ${f.code} ${f.msg}`;
  if (f.rule === 'R9') return row(id, 'drift', 'release-tense marker needs human confirmation', STATUS.UNVERIFIED, ev);
  if (f.level === 'INFO') return row(id, 'drift', f.code, STATUS.UNVERIFIED, ev);
  return row(id, 'drift', f.code, STATUS.FAIL, ev);
}

// Emit either a clean PASS row for the rule or one row per finding.
function ruleRows(rowsOut, rule, desc, findings, cleanEvidence) {
  if (findings.length === 0) {
    rowsOut.push(row(rule, 'drift', desc, STATUS.PASS, cleanEvidence));
    return;
  }
  findings.forEach((f, i) => rowsOut.push(findingRow(f, i)));
}

export async function checkDrift(repoDir, cfg, runners) {
  const rows = [];
  const pkgDir = path.join(repoDir, cfg.packageDir);
  const pkg = loadPkg(pkgDir);
  const docs = (cfg.drift && Array.isArray(cfg.drift.files) && cfg.drift.files.length)
    ? cfg.drift.files
    : ['README.md'];

  // Slug: git remote first (via the injected git runner), then meta file.
  let slug = null;
  if (cfg.git && fs.existsSync(path.join(repoDir, '.git'))) {
    const r = runners.git(['config', '--get', 'remote.origin.url']);
    if (r.ok) {
      const m = r.stdout && r.stdout.match(/github\.com[:/]+([^/]+)\/([^/.]+)/i);
      if (m) slug = { owner: m[1], repo: m[2] };
    }
  }
  if (!slug) slug = metaSlug(repoDir);

  const readmeName = findReadme(repoDir);
  const readmeFiles = [];
  for (const f of docs) {
    if (f === 'README.md' && readmeName && readmeName !== 'README.md') readmeFiles.push(readmeName);
    else if (fs.existsSync(path.join(repoDir, f))) readmeFiles.push(f);
  }
  const scanned = readmeFiles.length ? [...new Set(readmeFiles)] : [];

  // R6 — truth-source presence.
  // A directory with neither a README nor a manifest is not a project: there is
  // nothing to make claims about, so this is SKIP, not FAIL. Failing there turns
  // `release-gate check` in any scratch directory (or an MCP health probe with no
  // repository mounted) into a false alarm. A real project that lost its README
  // is still a genuine gap and keeps failing.
  const hasMachineManifest = (pkg && pkg.version) || MACHINE_MANIFESTS.some(f => fs.existsSync(path.join(repoDir, f)));
  const hasOpaqueManifest = (() => {
    try { return fs.readdirSync(repoDir).some(f => OPAQUE_MANIFESTS.test(f)); } catch { return false; }
  })();
  if (scanned.length === 0) {
    if (!hasMachineManifest && !hasOpaqueManifest) {
      rows.push(row('R6', 'drift', 'documentation truth sources present', STATUS.SKIP, 'not a project: no README and no manifest to make claims about'));
    } else {
      rows.push(row('R6', 'drift', 'documentation truth sources present', STATUS.FAIL, 'no README found; nothing to scan for drift'));
    }
    return rows;
  }
  const nested = hasMachineManifest ? [] : findNestedManifests(repoDir);

  let manifestUsable = Boolean(pkg && pkg.version);
  if (!manifestUsable) {
    if (nested.length) {
      rows.push(row('R6', 'drift', 'documentation truth sources present', STATUS.SKIP, `monorepo manifest in ${nested[0]}; top-level claims left unchecked`));
    } else if (hasOpaqueManifest) {
      rows.push(row('R6', 'drift', 'documentation truth sources present', STATUS.SKIP, 'manifest present but not machine-checkable'));
    } else {
      rows.push(row('R6', 'drift', 'documentation truth sources present', STATUS.SKIP, 'no machine-readable manifest; claims cannot be checked'));
    }
  } else {
    rows.push(row('R6', 'drift', 'documentation truth sources present', STATUS.PASS, `readme + manifest (v${pkg.version})`));
  }

  // Per-file rule runs (R4, R8, R9, R1)
  const r4 = [];
  const r8 = [];
  const r9 = [];
  const r1 = [];
  const ign = gitignorePatterns(repoDir);
  for (const f of scanned) {
    const text = readText(path.join(repoDir, f)) || '';
    r4.push(...pathFindings(repoDir, f, text, ign, ''));
    r8.push(...absPathFindings(f, text));
    r9.push(...tenseFindings(f, text));
    if (manifestUsable) r1.push(...versionFindings(f, text, pkg.version));
  }
  ruleRows(rows, 'R4', 'referenced files exist', r4, `${scanned.length} file(s) scanned, no missing refs`);
  ruleRows(rows, 'R8', 'no machine-specific paths leaked into docs', r8, 'no local paths found');
  ruleRows(rows, 'R9', 'no release-tense markers needing review', r9, 'no tense markers found');
  if (!manifestUsable) {
    rows.push(row('R1', 'drift', 'pinned versions match the manifest', STATUS.SKIP, 'no machine-readable manifest version'));
  } else {
    ruleRows(rows, 'R1', 'pinned versions match the manifest', r1, 'no version claims disagree with the manifest');
  }

  // R5a / R5b — identifier drift vs slug
  if (!slug) {
    rows.push(row('R5a', 'drift', 'package name matches the repository', STATUS.SKIP, 'no git remote or meta slug; name drift unchecked'));
    rows.push(row('R5b', 'drift', 'GitHub links point at the current owner', STATUS.SKIP, 'no git remote or meta slug; owner drift unchecked'));
  } else {
    const allReadmeText = scanned.map(f => readText(path.join(repoDir, f)) || '').join('\n');

    if (!(pkg && pkg.name)) {
      rows.push(row('R5a', 'drift', 'package name matches the repository', STATUS.SKIP, 'no package name declared'));
    } else {
      const scaffoldHit = (normalizeName(pkg.name) !== normalizeName(slug.repo) && SCAFFOLD_NAME.test(normalizeName(pkg.name)))
        ? [{ level: 'INFO', file: 'package.json', line: 0, rule: 'R5a', code: 'name-drift', msg: `package "${pkg.name}" looks like a scaffold name, repo is "${slug.repo}"` }]
        : [];
      ruleRows(rows, 'R5a', 'package name matches the repository', scaffoldHit, `"${pkg.name}" vs repo "${slug.repo}"`);
    }

    const ownerHits = [];
    const ownerRe = /github\.com[:/]+([\w.-]+)\/([\w.-]+)/g;
    const seen = new Set();
    for (const m of allReadmeText.matchAll(ownerRe)) {
      const owner = m[1];
      const repo = m[2].replace(/\.git$/i, '');
      if (normalizeName(repo) !== normalizeName(slug.repo)) continue;
      if (owner.toLowerCase() === slug.owner.toLowerCase()) continue;
      const key = owner.toLowerCase();
      if (!seen.has(key)) { seen.add(key); ownerHits.push({ level: 'WARN', file: scanned[0], line: 0, rule: 'R5b', code: 'old-owner', msg: `${owner} != ${slug.owner} (points at this repo)` }); }
    }
    ruleRows(rows, 'R5b', 'GitHub links point at the current owner', ownerHits, `owner "${slug.owner}" consistent`);
  }

  // R10 — pinned install commands vs the npm registry (network, injected)
  const registryEnabled = cfg.registry ? cfg.registry.enabled !== false : true;
  const selfPins = [];
  for (const f of scanned) {
    const text = readText(path.join(repoDir, f)) || '';
    for (const p of pinnedSelfCommands(text, pkg && pkg.name)) selfPins.push({ ...p, file: f });
  }

  if (!manifestUsable || !(pkg && pkg.name)) {
    rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.SKIP, 'no package name to check against the registry'));
  } else if (cfg.offline) {
    rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.SKIP, 'offline mode'));
  } else if (!registryEnabled) {
    rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.SKIP, 'registry checks disabled in config'));
  } else if (selfPins.length === 0) {
    rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.SKIP, 'no pinned install command for this package (unpinned installs always fetch latest)'));
  } else {
    let netFail = null;
    const mismatches = [];
    for (const p of selfPins) {
      const r = await runners.registryLatest(p.name);
      if (!r.ok) { netFail = r.reason; break; }
      if (r.latest !== p.pinned) {
        mismatches.push({ pinned: p.pinned, latest: r.latest, line: p.line, file: p.file });
      }
    }
    if (netFail) {
      rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.UNVERIFIED, `registry unreachable: ${netFail} (${selfPins.length} pin(s) unchecked)`));
    } else if (mismatches.length === 0) {
      rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.PASS, `${selfPins.length} pin(s) == registry latest`));
    } else {
      const m0 = mismatches[0];
      rows.push(row('R10', 'drift', 'pinned install commands match the registry latest', STATUS.FAIL, `${m0.file}:${m0.line} pinned ${m0.pinned}, registry latest ${m0.latest}${mismatches.length > 1 ? ` (+${mismatches.length - 1} more)` : ''}`));
    }
  }

  // R11 — GitHub Actions pins vs the action's latest release (network, injected)
  const wfFiles = workflowFiles(repoDir);
  if (wfFiles.length === 0) {
    rows.push(row('R11', 'drift', 'GitHub Actions pins are current', STATUS.SKIP, 'no workflow or action files'));
  } else if (cfg.offline) {
    rows.push(row('R11', 'drift', 'GitHub Actions pins are current', STATUS.SKIP, 'offline mode'));
  } else {
    const allUses = [];
    for (const f of wfFiles) {
      const text = readText(path.join(repoDir, f)) || '';
      for (const u of actionUses(text)) allUses.push({ ...u, file: f });
    }
    // Only version-tag refs are judged; commit SHAs are deliberate immutability
    // and branch refs are not a version claim.
    const judged = allUses.filter(u => !isCommitSha(u.ref) && !isUnpinnedRef(u.ref));
    if (judged.length === 0) {
      rows.push(row('R11', 'drift', 'GitHub Actions pins are current', STATUS.SKIP, `${allUses.length} uses ref(s), none pinned to a version tag to check`));
    } else {
      const cache = new Map();
      let netFail = null;
      const stale = [];
      for (const u of judged) {
        if (!cache.has(u.full)) cache.set(u.full, await runners.actionLatest(u.full));
        const r = cache.get(u.full);
        if (!r.ok) { netFail = r.reason; break; }
        if (compareActionRef(u.ref, r.latest) === 'stale') stale.push({ ...u, latest: r.latest });
      }
      const count = `${judged.length} pin(s) across ${wfFiles.length} file(s)`;
      if (netFail) {
        rows.push(row('R11', 'drift', 'GitHub Actions pins are current', STATUS.UNVERIFIED, `github unreachable: ${netFail} (${count})`));
      } else if (stale.length === 0) {
        rows.push(row('R11', 'drift', 'GitHub Actions pins are current', STATUS.PASS, count));
      } else {
        const s0 = stale[0];
        rows.push(row('R11', 'drift', 'GitHub Actions pins are current', STATUS.FAIL, `${s0.file}:${s0.line} ${s0.full}@${s0.ref}, latest ${s0.latest}${stale.length > 1 ? ` (+${stale.length - 1} more)` : ''}`));
      }
    }
  }

  return rows;
}
