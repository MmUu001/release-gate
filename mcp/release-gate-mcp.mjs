#!/usr/bin/env node
// release-gate MCP server — stdio, newline-delimited JSON-RPC 2.0, zero deps.
//
// Exposes two tools over the Model Context Protocol:
//   release_gate_check { repoDir?, only? }  run the gate, return the PASS/FAIL table
//   release_gate_init  { repoDir? }         write release-gate.config.json (never overwrites)
//
// Protocol discipline (learned the hard way elsewhere):
//   - stdout carries ONLY protocol frames, one JSON object per line
//   - all diagnostics go to stderr
//   - notifications (messages without an id) get no reply
//   - a tool returning gate FAIL rows is a valid result, not a protocol error

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, IMPLEMENTED_GROUPS } from '../bin/release-gate.mjs';
import { initConfig, ConfigError } from '../shared/config.js';

// Read the version from the manifest instead of hardcoding it: a hardcoded
// string is exactly the kind of drift this tool exists to catch.
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const TOOLS = [
  {
    name: 'release_gate_check',
    description: 'Run the release gate (release/drift/deploy checks) on a repository and return the PASS/FAIL table with evidence for every row. Exit-code semantics: rows with FAIL status mean the gate blocks; network-unreachable checks are reported as UNVERIFIED, not failed.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string', description: 'Repository directory to check. Defaults to the current working directory.' },
        only: { type: 'string', enum: IMPLEMENTED_GROUPS, description: 'Run a single check group. Defaults to all implemented groups.' },
        strict: { type: 'boolean', description: 'When true, SKIP/UNVERIFIED rows also count as gate failures (CI semantics).' }
      },
      required: []
    }
  },
  {
    name: 'release_gate_init',
    description: 'Write release-gate.config.json into a repository with defaults. Refuses to overwrite an existing config.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string', description: 'Repository directory. Defaults to the current working directory.' }
      },
      required: []
    }
  }
];

function toolText(text) {
  return { content: [{ type: 'text', text }], isError: false };
}

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

async function callTool(name, args) {
  args = args || {};
  const repoDir = path.resolve(args.repoDir || '.');
  if (name === 'release_gate_check') {
    const { out, code } = await runCheck(repoDir, { only: args.only || null, json: false, strict: args.strict === true });
    return toolText(`${out}\nexit code: ${code}`);
  }
  if (name === 'release_gate_init') {
    const res = initConfig(repoDir);
    return toolText(res.written ? `wrote ${res.path}` : `kept ${res.path} (${res.reason})`);
  }
  return toolError(`unknown tool: ${name}`);
}

function handle(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.id === undefined || msg.id === null) return null; // notification: no reply

  if (msg.method === 'initialize') {
    return {
      id: msg.id,
      result: {
        protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'release-gate', version: VERSION }
      }
    };
  }
  if (msg.method === 'ping') {
    return { id: msg.id, result: {} };
  }
  if (msg.method === 'tools/list') {
    return { id: msg.id, result: { tools: TOOLS } };
  }
  if (msg.method === 'tools/call') {
    // async handled by the caller
    return null;
  }
  return { id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
}

export async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.id === undefined || msg.id === null) return null;
  if (msg.method === 'tools/call') {
    try {
      const result = await callTool(msg.params && msg.params.name, msg.params && msg.params.arguments);
      return { id: msg.id, result };
    } catch (e) {
      if (e instanceof ConfigError) {
        return { id: msg.id, result: toolError(`config error: ${e.message}`) };
      }
      return { id: msg.id, result: toolError(`check failed: ${e.message}`) };
    }
  }
  return handle(msg);
}

function main() {
  process.stderr.write(`release-gate MCP server v${VERSION} ready\n`);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (e) {
      // Unparseable line: answer as a protocol error if it looks like a request,
      // otherwise ignore silently (stderr note only).
      process.stderr.write(`unparseable frame: ${e.message}\n`);
      return;
    }
    handleMessage(msg)
      .then(res => { if (res) process.stdout.write(JSON.stringify(res) + '\n'); })
      .catch(e => {
        if (msg.id !== undefined && msg.id !== null) {
          process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32603, message: e.message } }) + '\n');
        }
        process.stderr.write(`handler error: ${e.message}\n`);
      });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
