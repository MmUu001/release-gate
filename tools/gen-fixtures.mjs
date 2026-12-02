// gen-fixtures.mjs — generate the synthetic fixture set from the green template.
// Every fixture is a self-contained fake repo; none contains a .git directory,
// so git-backed checks report SKIP there and the git logic is covered by
// injected-runner unit tests instead.
//
//   node tools/gen-fixtures.mjs [--force]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(base, '..', 'fixtures');

const FORCE = process.argv.includes('--force');

const cliMjs = [
  "import { createRequire } from 'node:module';",
  "import { readFileSync } from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  '',
  "const dir = path.dirname(fileURLToPath(import.meta.url));",
  "const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));",
  'console.log(pkg.version);',
  ''
].join('\n');

function pkgFor(name, version, extra = {}) {
  return JSON.stringify({
    name,
    version,
    description: `synthetic fixture: ${name}`,
    type: 'module',
    bin: { [name]: './cli.mjs' },
    files: ['cli.mjs', 'README.md'],
    ...extra
  }, null, 2) + '\n';
}

const readme = n => `# ${n}\n\nSynthetic fixture.\n`;

const specs = {
  // broken fixtures: each breaks exactly one gate row, all exit 1
  'broken-version': {
    files: {
      'package.json': pkgFor('broken-version', '1.2.3'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.2.2] - 2026-01-10\n\n- old entry\n',
      'README.md': readme('broken-version')
    },
    expect: 'L1 FAIL -> exit 1'
  },
  'broken-date': {
    files: {
      'package.json': pkgFor('broken-date', '1.2.3'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3] - 2027-01-01\n\n- dated in the future\n',
      'README.md': readme('broken-date')
    },
    expect: 'L2 FAIL -> exit 1'
  },
  'broken-bin': {
    files: {
      'package.json': pkgFor('broken-bin', '1.2.3'),
      'cli.mjs': cliMjs.replace('pkg.version', "'0.0.9'"),
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3] - 2026-01-15\n\n- fine\n',
      'README.md': readme('broken-bin')
    },
    expect: 'L5 FAIL -> exit 1'
  },
  'broken-files': {
    files: {
      'package.json': pkgFor('broken-files', '1.2.3', {
        exports: { '.': './missing.js' }
      }),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3] - 2026-01-15\n\n- fine\n',
      'README.md': readme('broken-files')
    },
    expect: 'L6 FAIL (missing.js not on disk) -> exit 1'
  },

  // edge fixtures: structural gaps must SKIP honestly, all exit 0
  'edge-no-changelog': {
    files: {
      'package.json': pkgFor('edge-no-changelog', '1.2.3'),
      'cli.mjs': cliMjs,
      'README.md': readme('edge-no-changelog')
    },
    expect: 'L1/L2 SKIP -> exit 0'
  },
  'edge-crlf': {
    files: {
      'package.json': pkgFor('edge-crlf', '1.2.3'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\r\n\r\n## [1.2.3] - 2026-01-15\r\n\r\n- crlf endings\r\n',
      'README.md': readme('edge-crlf')
    },
    expect: 'L1 PASS despite CRLF -> exit 0'
  },
  'edge space dir': {
    files: {
      'package.json': pkgFor('edge-space', '1.2.3'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3] - 2026-01-15\n\n- lives in a directory with a space\n',
      'README.md': readme('edge-space')
    },
    expect: 'paths with spaces work -> exit 0'
  },
  // drift fixtures: release group must stay green/predictable so the default
  // two-group run has a stable golden. No .git anywhere -> L3/L4 SKIP; no
  // pinned self-install commands -> R10 SKIP (registry paths live in unit
  // tests with an injected fake registry, keeping every fixture offline).
  'drift-green': {
    files: {
      'package.json': pkgFor('drift-green', '1.0.0'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.0.0] - 2026-01-15\n\n- fine\n',
      'README.md': [
        '# drift-green',
        '',
        'Read the [Guide](docs/guide.md).',
        '',
        'Install:',
        '',
        '```',
        'npm i drift-green',
        '```',
        '',
        'Repo: https://github.com/alice/drift-green',
        ''
      ].join('\n'),
      'docs/guide.md': '# Guide\n\nUse `docs/guide.md` wisely.\n',
      '.release-gate.json': '{\n  "owner": "alice",\n  "repo": "drift-green"\n}\n'
    },
    expect: 'release green + drift green, R10 SKIP (no pinned self-install) -> exit 0'
  },
  'drift-broken-ref': {
    files: {
      'package.json': pkgFor('drift-broken-ref', '1.0.0'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.0.0] - 2026-01-15\n\n- fine\n',
      'README.md': '# drift-broken-ref\n\nRead the [Guide](docs/missing.md).\n',
      'docs/guide.md': '# Guide\n\nReal page.\n',
      '.release-gate.json': '{\n  "owner": "alice",\n  "repo": "drift-broken-ref"\n}\n'
    },
    expect: 'R4.1 FAIL (docs/missing.md linked but absent) -> exit 1'
  },
  'drift-broken-leak': {
    files: {
      'package.json': pkgFor('drift-broken-leak', '1.0.0'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.0.0] - 2026-01-15\n\n- fine\n',
      'README.md': '# drift-broken-leak\n\nDuring development we ran it from C:\\Users\\alice\\projects\\app directly.\n',
      '.release-gate.json': '{\n  "owner": "alice",\n  "repo": "drift-broken-leak"\n}\n'
    },
    expect: 'R8.1 FAIL (machine path leaked) -> exit 1'
  },
  'drift-broken-pin': {
    files: {
      'package.json': pkgFor('drift-broken-pin', '1.0.0'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.0.0] - 2026-01-15\n\n- fine\n',
      'README.md': '# drift-broken-pin\n\nInstall the companion tool:\n\n```\nnpm i other-pkg@0.1.0\n```\n',
      '.release-gate.json': '{\n  "owner": "alice",\n  "repo": "drift-broken-pin"\n}\n'
    },
    expect: 'R1.1 FAIL (pinned 0.1.0, manifest 1.0.0); R10 SKIP (other package pin) -> exit 1'
  },
  'drift-edge-tense': {
    files: {
      'package.json': pkgFor('drift-edge-tense', '1.0.0'),
      'cli.mjs': cliMjs,
      'CHANGELOG.md': '# Changelog\n\n## [1.0.0] - 2026-01-15\n\n- fine\n',
      'README.md': '# drift-edge-tense\n\nThe CLI is coming soon.\n',
      '.release-gate.json': '{\n  "owner": "alice",\n  "repo": "drift-edge-tense"\n}\n'
    },
    expect: 'R9.1 UNVERIFIED (human confirm), not a gate failure -> exit 0'
  },
  'drift-edge-unverifiable': {
    files: {
      'README.md': '# drift-edge-unverifiable\n\nNo manifest in this repo.\n',
      '.release-gate.json': '{\n  "owner": "alice",\n  "repo": "drift-edge-unverifiable"\n}\n'
    },
    expect: 'release group all SKIP (no package.json); drift R6 SKIP; exit 0'
  }
};

let written = 0;
for (const [name, spec] of Object.entries(specs)) {
  const dir = path.join(root, name);
  if (fs.existsSync(dir) && !FORCE) {
    console.log(`skip ${name} (exists; use --force)`);
    continue;
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, content] of Object.entries(spec.files)) {
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  fs.writeFileSync(path.join(dir, '.fixture.json'), JSON.stringify({ name, expect: spec.expect }, null, 2) + '\n', 'utf8');
  written++;
  console.log(`wrote ${name} (${Object.keys(spec.files).length} files)`);
}
console.log(`done: ${written} fixture(s)`);
