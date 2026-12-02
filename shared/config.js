// config.js — load and validate release-gate.config.json.
// Constitution (inherited from claim-audit): a guessed config field is worse
// than a missing one. The schema below only contains fields whose checks
// actually exist in this build. Unknown keys are a config error, not a warning.

import fs from 'node:fs';
import path from 'node:path';

export class ConfigError extends Error {}

const KNOWN_KEYS = new Set([
  'schema',
  'packageDir',      // dir containing package.json (default: repo root)
  'changelog',       // changelog path relative to repo root (default: CHANGELOG.md)
  'binSmoke',        // run the declared bin with --version and compare (default: true)
  'git',             // run git-dependent checks L3/L4 and the drift slug (default: true)
  'offline',         // force network checks off; affected rows report SKIP (unverified)
  'drift',           // { files } — docs scanned by the drift group
  'registry',        // { enabled } — R10 registry lookup
  'deploy'           // { url, versionToken, securityHeaders, indexable, retired, apiPath, timeoutMs }
]);

export function defaultConfig() {
  return {
    schema: 1,
    packageDir: '.',
    changelog: 'CHANGELOG.md',
    binSmoke: true,
    git: true,
    offline: false,
    drift: { files: ['README.md'] },
    registry: { enabled: true },
    deploy: { url: null, versionToken: null, securityHeaders: true, indexable: true, retired: false, apiPath: null, timeoutMs: 15000 }
  };
}

export function loadConfig(repoDir) {
  const p = path.join(repoDir, 'release-gate.config.json');
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    // No config file is fine: all defaults apply. init writes one for you.
    return defaultConfig();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new ConfigError(`release-gate.config.json is not valid JSON: ${e.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError('release-gate.config.json must be a JSON object');
  }
  if (parsed.schema !== undefined && parsed.schema !== 1) {
    throw new ConfigError(`unsupported config schema: ${JSON.stringify(parsed.schema)} (this build understands schema 1)`);
  }
  for (const key of Object.keys(parsed)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new ConfigError(`unknown config key "${key}" — this build does not implement it; remove it or upgrade release-gate`);
    }
  }
  const cfg = { ...defaultConfig(), ...parsed };
  if (typeof cfg.packageDir !== 'string' || typeof cfg.changelog !== 'string') {
    throw new ConfigError('"packageDir" and "changelog" must be strings');
  }
  if (typeof cfg.binSmoke !== 'boolean' || typeof cfg.git !== 'boolean' || typeof cfg.offline !== 'boolean') {
    throw new ConfigError('"binSmoke", "git" and "offline" must be booleans');
  }
  if (cfg.drift !== undefined) {
    if (typeof cfg.drift !== 'object' || cfg.drift === null || Array.isArray(cfg.drift)) {
      throw new ConfigError('"drift" must be an object');
    }
    for (const k of Object.keys(cfg.drift)) {
      if (k !== 'files') throw new ConfigError(`unknown key "drift.${k}"`);
    }
    if (!Array.isArray(cfg.drift.files) || cfg.drift.files.some(f => typeof f !== 'string')) {
      throw new ConfigError('"drift.files" must be an array of strings');
    }
    cfg.drift = { files: cfg.drift.files };
  }
  if (cfg.registry !== undefined) {
    if (typeof cfg.registry !== 'object' || cfg.registry === null || Array.isArray(cfg.registry)) {
      throw new ConfigError('"registry" must be an object');
    }
    for (const k of Object.keys(cfg.registry)) {
      if (k !== 'enabled') throw new ConfigError(`unknown key "registry.${k}"`);
    }
    if (typeof cfg.registry.enabled !== 'boolean') throw new ConfigError('"registry.enabled" must be a boolean');
    cfg.registry = { enabled: cfg.registry.enabled };
  }
  if (cfg.deploy !== undefined) {
    if (typeof cfg.deploy !== 'object' || cfg.deploy === null || Array.isArray(cfg.deploy)) {
      throw new ConfigError('"deploy" must be an object');
    }
    const DEPLOY_KEYS = new Set(['url', 'versionToken', 'securityHeaders', 'indexable', 'retired', 'apiPath', 'timeoutMs']);
    for (const k of Object.keys(cfg.deploy)) {
      if (!DEPLOY_KEYS.has(k)) throw new ConfigError(`unknown key "deploy.${k}"`);
    }
    const d = { ...defaultConfig().deploy, ...cfg.deploy };
    if (d.url !== null && (typeof d.url !== 'string' || !/^https?:\/\//i.test(d.url))) {
      throw new ConfigError('"deploy.url" must be an http(s) URL or null');
    }
    if (d.versionToken !== null && typeof d.versionToken !== 'string') {
      throw new ConfigError('"deploy.versionToken" must be a string or null');
    }
    if (d.securityHeaders !== true && !(Array.isArray(d.securityHeaders) && d.securityHeaders.every(s => typeof s === 'string'))) {
      throw new ConfigError('"deploy.securityHeaders" must be true or an array of header names');
    }
    if (typeof d.indexable !== 'boolean' || typeof d.retired !== 'boolean') {
      throw new ConfigError('"deploy.indexable" and "deploy.retired" must be booleans');
    }
    if (d.apiPath !== null && (typeof d.apiPath !== 'string' || !d.apiPath.startsWith('/'))) {
      throw new ConfigError('"deploy.apiPath" must be a path starting with "/" or null');
    }
    if (typeof d.timeoutMs !== 'number' || !Number.isFinite(d.timeoutMs) || d.timeoutMs <= 0) {
      throw new ConfigError('"deploy.timeoutMs" must be a positive number');
    }
    cfg.deploy = d;
  }
  return cfg;
}

// init: write a config file only when absent. Never overwrite silently.
export function initConfig(repoDir) {
  const p = path.join(repoDir, 'release-gate.config.json');
  if (fs.existsSync(p)) {
    return { written: false, path: p, reason: 'already exists; not overwritten' };
  }
  const body = JSON.stringify(defaultConfig(), null, 2) + '\n';
  fs.writeFileSync(p, body, 'utf8');
  return { written: true, path: p, reason: null };
}
