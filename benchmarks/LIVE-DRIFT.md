# Live drift benchmark — 10 well-known npm repositories

Date: 2026-11-30 · build: release-gate 0.1.0 (pre-publish) · runner: `tools/batch-drift-scan.mjs`

Method: repositories resolved via the npm registry's full doc (never guessed
GitHub names), pulled as codeload tarballs (git-protocol clones kept dying on
this machine's intermittent network window), depth-only, read-only, deleted
after scan. Drift group only — the release group's bin smoke executes
third-party code and is intentionally not part of this benchmark.

## Result

| # | Repository | Findings (first run) | After fixes |
|---|---|---|---|
| 1 | chalk/chalk | 1 FAIL (R1.1) | 0 |
| 2 | tj/commander.js | 0 | 0 |
| 3 | debug-js/debug | 0 | 0 |
| 4 | npm/node-semver | 0 | 0 |
| 5 | uuidjs/uuid | 1 FAIL (R4.1) | 0 |
| 6 | vercel/ms | 0 | 0 |
| 7 | eemeli/yaml | 0 | 0 |
| 8 | isaacs/rimraf | 0 | 0 |
| 9 | minimistjs/minimist | 0 | 0 |
| 10 | isaacs/node-graceful-fs | 0 | 0 |

## Findings hand-verified — both were false positives, both fixed

### 1. chalk R1.1 — release-tag link treated as a current-version claim

The flagged line is a deliberate historical note ("Chalk 5 is ESM; TypeScript
users should use Chalk 4") linking to `releases/tag/v5.0.0`. A release-tag
link legitimately points at an old version; only an npm-install pin claims
what the current version is. Fix: R1 dropped the release-tag pattern entirely;
tag-vs-manifest mismatches stay a human review question. Regression test:
release-tag link to an old version no longer produces a finding.

### 2. uuid R4.1 — site-relative URL treated as a repo path

The flagged line links to `/uuidjs/uuid/blob/main/wdio.conf.js` — a
site-relative URL (a GitHub page path, rendered as
github.com/uuidjs/uuid/blob/main/wdio.conf.js). pathRefs stripped the leading
slash and checked `uuidjs/uuid/blob/main/wdio.conf.js` as a repo file. The
actual file (`wdio.conf.js`) exists on disk. Fix: pathRefs now excludes
tokens starting with `/` and GitHub blob/tree page paths. Regression test
added.

## Numbers

- repos scanned: 10/10
- findings first run: 2 — hand-verified 2/2 against source — confirmed false positives: 2, confirmed true positives: 0
- findings after fixes: 0
- false positives remaining: 0

The benchmark does not prove the scanner finds drift (none of these repos
happens to contain it); it proves the scanner does not hallucinate it on ten
real, widely-used repositories. Claim-audit's frozen-repo benchmark remains
the true-positive proof.
