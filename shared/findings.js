// findings.js — the shared row format and aggregation for all check groups.
// Every check produces rows; every row carries machine-verifiable evidence.
// Four statuses only. No scores, ever.

export const STATUS = {
  PASS: 'PASS',
  FAIL: 'FAIL',
  SKIP: 'SKIP',
  UNVERIFIED: 'UNVERIFIED'
};

// Build one row. `id` is stable (L1, D2, R10, ...) so snapshots and CI can pin it.
export function row(id, group, desc, status, evidence, detail = null) {
  return { id, group, desc, status, evidence, detail };
}

// Exit-code policy:
//   default: 1 when at least one FAIL, otherwise 0 (SKIP is visible but allowed)
//   strict:  SKIP and UNVERIFIED also fail — for CI, where a structural gap
//            or an unreachable truth source must never pass silently.
export function exitCode(rows, strict = false) {
  if (rows.some(r => r.status === STATUS.FAIL)) return 1;
  if (strict && rows.some(r => r.status === STATUS.SKIP || r.status === STATUS.UNVERIFIED)) return 1;
  return 0;
}

export function summarize(rows) {
  const by = { PASS: 0, FAIL: 0, SKIP: 0, UNVERIFIED: 0 };
  for (const r of rows) by[r.status] = (by[r.status] || 0) + 1;
  return { total: rows.length, ...by };
}
