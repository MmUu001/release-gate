// checks/deploy.js — the deploy group (D1..D5): post-deployment verification
// against a live URL, plus the retirement double-404 verdict.
//
// Gate semantics:
//   HTTP status / header / body mismatches -> FAIL (the server answered, it is wrong)
//   network unreachable after retries      -> UNVERIFIED (never a false alarm)
//   blocked by the site itself (401/403/429) -> UNVERIFIED: an automated request
//     cannot tell a broken deploy from a WAF answer; the page body is not the
//     real page either, so D2..D4 are not judged on it
//   group not configured / offline         -> SKIP (honest, visible)
//
// The HTTP runner is injected so tests are deterministic without sockets:
//   runners.http(url) -> { ok: true, status, headers, body } | { ok: false, reason }
// Default runner: native fetch, hard timeout from config, one retry on
// network-class errors (timeouts, connection resets) — retry only retries
// transport failures, never re-judges an HTTP status.

import { row, STATUS } from '../shared/findings.js';

export const SECURITY_HEADERS = [
  'Content-Security-Policy',
  'Strict-Transport-Security',
  'X-Content-Type-Options',
  'Referrer-Policy',
  'X-Frame-Options',
  'Permissions-Policy'
];

const RETRY_ONCE = 1;

// Does robots.txt disallow the whole site for the wildcard agent?
//
// A whole-file regex is wrong: github.com ships `Disallow: /` inside the
// Bytespider group only, and a real gate run flagged it as "whole site".
// Parse per group and only honour the `User-agent: *` group.
export function robotsBlocksAll(body) {
  const groups = [];
  let agents = [];
  let rules = [];
  const push = () => { if (agents.length) groups.push({ agents, rules }); agents = []; rules = []; };
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) { push(); continue; }   // a blank line ends the group (RFC 9309)
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (rules.length) push(); // a new user-agent after rules starts a new group
      agents.push(value.toLowerCase());
    } else if (field === 'disallow') {
      if (value === '/' || value === '/*') rules.push('/');
    }
  }
  push();
  return groups.some(g => g.agents.includes('*') && g.rules.includes('/'));
}

export function defaultHttpRunner(timeoutMs) {
  return async function http(url) {
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_ONCE; attempt++) {
      try {
        const res = await fetch(url, {
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs)
        });
        const headers = {};
        res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
        const body = await res.text();
        return { ok: true, status: res.status, headers, body };
      } catch (e) {
        lastErr = e && e.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : `network error: ${e.message}`;
      }
    }
    return { ok: false, reason: lastErr };
  };
}

const NOINDEX_RE = /<meta[^>]+name\s*=\s*["']robots["'][^>]*content\s*=\s*["'][^"']*noindex/i;

function looksNoindex(res) {
  if (res.headers['x-robots-tag'] && /noindex/i.test(res.headers['x-robots-tag'])) return true;
  return NOINDEX_RE.test(res.body || '');
}

export async function checkDeploy(repoDir, cfg, runners) {
  const rows = [];
  const dep = cfg.deploy || {};
  const http = runners.http;

  const notConfigured = reason => {
    rows.push(row('D1', 'deploy', 'deployed site responds within the timeout', STATUS.SKIP, reason));
    rows.push(row('D2', 'deploy', 'deployed page carries the expected version token', STATUS.SKIP, reason));
    rows.push(row('D3', 'deploy', 'expected security headers are present', STATUS.SKIP, reason));
    rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.SKIP, reason));
    rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.SKIP, reason));
    return rows;
  };

  if (cfg.offline) return notConfigured('offline mode');
  if (!dep.url) return notConfigured('no deploy.url in release-gate.config.json');

  const timeoutMs = dep.timeoutMs || 15000;

  // D5 mode: retirement verdict. Root and API must both answer 404/410.
  if (dep.retired) {
    for (const [id, desc, url] of [
      ['D1', 'deployed site responds within the timeout', dep.url],
      ['D2', 'deployed page carries the expected version token', dep.url],
      ['D3', 'expected security headers are present', dep.url],
      ['D4', 'indexability matches the configured expectation', dep.url]
    ]) {
      rows.push(row(id, 'deploy', desc, STATUS.SKIP, 'retired check mode: D1-D4 not applicable'));
    }
    const targets = [dep.url, ...(dep.apiPath ? [dep.url.replace(/\/+$/, '') + dep.apiPath] : [])];
    const stillServing = [];
    let netFail = null;
    for (const u of targets) {
      const r = await http(u);
      if (!r.ok) { netFail = `${u}: ${r.reason}`; break; }
      if (r.status !== 404 && r.status !== 410) stillServing.push({ u, status: r.status });
    }
    if (netFail) {
      rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.UNVERIFIED, `network: ${netFail}`));
    } else if (stillServing.length === 0) {
      rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.PASS, `${targets.length} endpoint(s) all 404/410`));
    } else {
      const s0 = stillServing[0];
      rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.FAIL, `${s0.u} still serves ${s0.status}${stillServing.length > 1 ? ` (+${stillServing.length - 1} more)` : ''}`));
    }
    return rows;
  }

  // D1 — reachability (the same response feeds D2..D4)
  const main = await http(dep.url);
  if (!main.ok) {
    rows.push(row('D1', 'deploy', 'deployed site responds within the timeout', STATUS.UNVERIFIED, main.reason));
    rows.push(row('D2', 'deploy', 'deployed page carries the expected version token', STATUS.UNVERIFIED, 'unreachable'));
    rows.push(row('D3', 'deploy', 'expected security headers are present', STATUS.UNVERIFIED, 'unreachable'));
    rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.UNVERIFIED, 'unreachable'));
    rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.SKIP, 'not in retired mode'));
    return rows;
  }
  // Blocked answers are not evidence about the deploy: a WAF answers 403/429
  // to automated requests on sites that are perfectly healthy for people.
  if (main.status === 401 || main.status === 403 || main.status === 429) {
    const ev = `HTTP ${main.status} — blocked; cannot verify from an automated request`;
    rows.push(row('D1', 'deploy', 'deployed site responds within the timeout', STATUS.UNVERIFIED, ev));
    rows.push(row('D2', 'deploy', 'deployed page carries the expected version token', STATUS.UNVERIFIED, 'blocked'));
    rows.push(row('D3', 'deploy', 'expected security headers are present', STATUS.UNVERIFIED, 'blocked'));
    rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.UNVERIFIED, 'blocked'));
    rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.SKIP, 'not in retired mode'));
    return rows;
  }
  if (main.status >= 200 && main.status < 400) {
    rows.push(row('D1', 'deploy', 'deployed site responds within the timeout', STATUS.PASS, `HTTP ${main.status}`));
  } else {
    rows.push(row('D1', 'deploy', 'deployed site responds within the timeout', STATUS.FAIL, `HTTP ${main.status}`));
  }

  // D2 — version token
  if (dep.versionToken) {
    if ((main.body || '').includes(dep.versionToken)) {
      rows.push(row('D2', 'deploy', 'deployed page carries the expected version token', STATUS.PASS, `"${dep.versionToken}" found in body`));
    } else {
      rows.push(row('D2', 'deploy', 'deployed page carries the expected version token', STATUS.FAIL, `"${dep.versionToken}" not found in body`));
    }
  } else {
    rows.push(row('D2', 'deploy', 'deployed page carries the expected version token', STATUS.SKIP, 'no deploy.versionToken configured'));
  }

  // D3 — security headers
  const wanted = dep.securityHeaders === true || dep.securityHeaders === undefined
    ? SECURITY_HEADERS
    : dep.securityHeaders;
  if (wanted.length === 0) {
    rows.push(row('D3', 'deploy', 'expected security headers are present', STATUS.SKIP, 'empty securityHeaders list'));
  } else {
    const missing = wanted.filter(h => !(main.headers || {})[h.toLowerCase()]);
    if (missing.length === 0) {
      rows.push(row('D3', 'deploy', 'expected security headers are present', STATUS.PASS, `${wanted.length}/${wanted.length} present`));
    } else {
      rows.push(row('D3', 'deploy', 'expected security headers are present', STATUS.FAIL, `missing ${missing.length}/${wanted.length}: ${missing.join(', ')}`));
    }
  }

  // D4 — indexability
  const noindex = looksNoindex(main);
  let robotsVerdict = null; // null = robots gave no usable verdict
  if (dep.indexable) {
    const robots = await http(dep.url.replace(/\/+$/, '') + '/robots.txt');
    if (robots.ok && robots.status === 200 && robotsBlocksAll(robots.body || '')) {
      robotsVerdict = 'blocked-by-robots';
    }
  }
  if (dep.indexable) {
    if (noindex) {
      rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.FAIL, 'page carries noindex but config expects indexable'));
    } else if (robotsVerdict === 'blocked-by-robots') {
      rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.FAIL, 'robots.txt disallows the whole site but config expects indexable'));
    } else {
      rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.PASS, 'no noindex found, robots does not disallow'));
    }
  } else {
    if (noindex) {
      rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.PASS, 'noindex present as configured'));
    } else {
      rows.push(row('D4', 'deploy', 'indexability matches the configured expectation', STATUS.FAIL, 'page is indexable but config expects noindex'));
    }
  }

  // D5 — retired mode not active here
  rows.push(row('D5', 'deploy', 'retired site serves 404/410 on root and API', STATUS.SKIP, 'not in retired mode'));
  return rows;
}
