#!/usr/bin/env node
// metrics-snapshot.mjs — the fixed yardstick for the release-gate verdict.
//
// One protocol, collected the same way every time:
//   - GitHub traffic for the repo (views / clones, 14-day window; needs a token
//     because GitHub only serves traffic to push-access owners)
//   - npm weekly downloads for this package AND its two siblings (agentguard,
//     changeguard) — the siblings are the noise baseline: the three curves move
//     together because scanners touch all of them, so a download number alone
//     is not evidence of a user
//   - daily download correlation between the three (Pearson r) — prints the
//     number that made the old "weekly downloads" criterion unusable
//   - the two awesome-mcp-servers PRs, and the live versions on npm / MCP
//     Registry
//
//   node tools/metrics-snapshot.mjs          human table
//   node tools/metrics-snapshot.mjs --json   machine form (for the verdict doc)

import { spawnSync } from 'node:child_process';

const OUT_JSON = process.argv.includes('--json');

const REPO_OWNER = 'MmUu001';
const REPO = 'release-gate';
const PKG = '@leeruu/release-gate';
const SIBLINGS = ['@leeruu/agentguard', 'changeguard'];
const PRS = [
  { repo: 'punkpeye/awesome-mcp-servers', number: 22575 },   // release-gate
  { repo: 'punkpeye/awesome-mcp-servers', number: 21316 }    // changeguard
];
const MCP_NAME = 'io.github.MmUu001/release-gate';

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = new Date();
const start14 = new Date(today.getTime() - 13 * 86400000);

function ghToken() {
  const f = spawnSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8'
  });
  const m = (f.stdout || '').match(/password=([^\r\n]+)/);
  return m ? m[1] : null;
}

const TOKEN = ghToken();
const GH_HEADERS = {
  accept: 'application/vnd.github+json',
  'user-agent': 'release-gate-metrics',
  ...(TOKEN ? { authorization: 'token ' + TOKEN } : {})
};

async function getJson(url, headers) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = null; }
  return { status: r.status, body };
}

function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  const ma = a.slice(0, n).reduce((s, x) => s + x, 0) / n;
  const mb = b.slice(0, n).reduce((s, x) => s + x, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return (da > 0 && db > 0) ? +(num / Math.sqrt(da * db)).toFixed(2) : null;
}

async function npmDaySeries(name) {
  const url = `https://api.npmjs.org/downloads/range/${ymd(start14)}:${ymd(today)}/${encodeURIComponent(name)}`;
  const res = await getJson(url, { accept: 'application/json' });
  if (res.status !== 200 || !res.body || !Array.isArray(res.body.downloads)) return null;
  return res.body.downloads.map(d => ({ day: d.day, downloads: d.downloads }));
}

async function main() {
  const out = { collectedAt: new Date().toISOString(), window: `${ymd(start14)}..${ymd(today)}` };

  // --- GitHub repo + traffic ---
  const repoRes = await getJson(`https://api.github.com/repos/${REPO_OWNER}/${REPO}`, GH_HEADERS);
  if (repoRes.status === 200) {
    const r = repoRes.body;
    out.repo = { stars: r.stargazers_count, forks: r.forks_count, openIssues: r.open_issues_count, subscribers: r.subscribers_count };
  }
  const viewsRes = await getJson(`https://api.github.com/repos/${REPO_OWNER}/${REPO}/traffic/views`, GH_HEADERS);
  if (viewsRes.status === 200) out.views14 = { count: viewsRes.body.count, unique: viewsRes.body.uniques };
  else out.views14 = { error: `HTTP ${viewsRes.status}${TOKEN ? '' : ' (no token)'}` };
  const clonesRes = await getJson(`https://api.github.com/repos/${REPO_OWNER}/${REPO}/traffic/clones`, GH_HEADERS);
  if (clonesRes.status === 200) out.clones14 = { count: clonesRes.body.count, unique: clonesRes.body.uniques };
  else out.clones14 = { error: `HTTP ${clonesRes.status}` };

  // --- npm: weekly point numbers + daily series for the noise baseline ---
  const week = {};
  for (const name of [PKG, ...SIBLINGS]) {
    const res = await getJson(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(name)}`, { accept: 'application/json' });
    week[name] = res.status === 200 ? { downloads: res.body.downloads, from: res.body.start, to: res.body.end } : { error: `HTTP ${res.status}` };
  }
  out.npmWeek = week;

  const series = {};
  for (const name of [PKG, ...SIBLINGS]) series[name] = await npmDaySeries(name);
  const allDays = [...new Set(Object.values(series).flatMap(s => (s || []).map(d => d.day)))].sort();
  const aligned = {};
  for (const name of [PKG, ...SIBLINGS]) {
    const m = Object.fromEntries((series[name] || []).map(d => [d.day, d.downloads]));
    aligned[name] = allDays.map(day => m[day] ?? 0);
  }
  out.correlation = {
    days: allDays.length,
    ['release-vs-agentguard']: pearson(aligned[PKG], aligned[SIBLINGS[0]]),
    ['release-vs-changeguard']: pearson(aligned[PKG], aligned[SIBLINGS[1]]),
    ['agentguard-vs-changeguard']: pearson(aligned[SIBLINGS[0]], aligned[SIBLINGS[1]])
  };

  // --- PRs ---
  out.prs = [];
  for (const p of PRS) {
    const res = await getJson(`https://api.github.com/repos/${p.repo}/pulls/${p.number}`, GH_HEADERS);
    if (res.status === 200) {
      const j = res.body;
      out.prs.push({ number: p.number, state: j.state, merged: j.merged, comments: j.comments, updatedAt: j.updated_at, title: j.title });
    } else {
      out.prs.push({ number: p.number, error: `HTTP ${res.status}` });
    }
  }

  // --- live versions on npm / MCP Registry ---
  const tags = await getJson(`https://registry.npmjs.org/-/package/${PKG.replace('/', '%2f')}/dist-tags`, { accept: 'application/json' });
  out.npmLatest = tags.status === 200 ? tags.body.latest : `HTTP ${tags.status}`;
  const mcp = await getJson(`https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent('release-gate')}`, { accept: 'application/json' });
  if (mcp.status === 200) {
    const mine = (mcp.body.servers || []).map(s => s.server || s).filter(s => s.name === MCP_NAME);
    out.mcpRegistry = { versions: mine.map(s => s.version).sort() };
  } else out.mcpRegistry = { error: `HTTP ${mcp.status}` };

  if (OUT_JSON) { console.log(JSON.stringify(out, null, 2)); return; }

  const w = out;
  console.log(`metrics snapshot · ${w.collectedAt.slice(0, 10)} · window ${w.window}`);
  console.log(`  GitHub            stars ${w.repo?.stars} | forks ${w.repo?.forks} | open issues ${w.repo?.openIssues} | watchers ${w.repo?.subscribers}`);
  console.log(`  traffic (14d)     views ${w.views14?.count} / unique ${w.views14?.unique}   clones ${w.clones14?.count} / unique ${w.clones14?.unique}`);
  for (const name of [PKG, ...SIBLINGS]) {
    const x = w.npmWeek[name];
    console.log(`  npm last-week     ${name.padEnd(22)} ${x.downloads ?? x.error}  (${x.from || ''}..${x.to || ''})`);
  }
  console.log(`  download r        release↔agentguard ${w.correlation['release-vs-agentguard']} | release↔changeguard ${w.correlation['release-vs-changeguard']} | agentguard↔changeguard ${w.correlation['agentguard-vs-changeguard']}`);
  for (const p of w.prs) {
    console.log(`  PR #${p.number}${' '.repeat(6)} ${p.state ?? p.error} | merged ${p.merged} | comments ${p.comments} | updated ${p.updatedAt}`);
  }
  console.log(`  npm latest        ${w.npmLatest}`);
  console.log(`  MCP Registry      ${(w.mcpRegistry.versions || []).join(', ')}`);
}

await main();