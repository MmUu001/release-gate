// render.js — terminal table and JSON output. Evidence must survive rendering:
// every row prints its id, status and the evidence string that justified it.

import { summarize, STATUS } from './findings.js';

const PAD = { PASS: ' ', FAIL: ' ', SKIP: ' ', UNVERIFIED: ' ' };

function pad(s, n) {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

export function renderTable(rows, summary, strict = false) {
  const lines = [];
  const idW = Math.max(2, ...rows.map(r => r.id.length));
  const stW = Math.max(5, ...rows.map(r => r.status.length));
  lines.push('');
  lines.push(strict ? 'release-gate (strict)' : 'release-gate');
  lines.push('');
  for (const r of rows) {
    const ev = r.evidence ? `  # ${r.evidence}` : '';
    lines.push(`  [${r.status.padEnd(stW)}] ${pad(r.id, idW)}  ${r.desc}${ev}`);
  }
  lines.push('');
  lines.push(
    `  summary: ${summary.total} checks | ` +
    `${summary.PASS} pass | ${summary.FAIL} fail | ${summary.SKIP} skip | ${summary.UNVERIFIED} unverified` +
    (strict ? ' | strict: SKIP/UNVERIFIED count as failures' : '')
  );
  lines.push('');
  return lines.join('\n');
}

export function renderJson(rows, summary) {
  return JSON.stringify({ summary, rows }, null, 2);
}
