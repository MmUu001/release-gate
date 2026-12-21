# Changelog

## [0.1.2] - 2026-12-21

- drift: new R11 — GitHub Actions `uses:` pins are compared against each action's latest release major (first run flagged this repo's own `actions/checkout@v4`)
- drift: R6 now SKIPs a directory that is neither a project nor has a manifest (found by Glama's health probe, which calls the tool with nothing mounted)
- deploy: D4 parses `robots.txt` per user-agent group (github.com ships `Disallow: /` only for Bytespider; a whole-file regex called it "whole site")
- deploy: D1 treats 401/403/429 as UNVERIFIED, not FAIL (a WAF answer is not evidence about the deploy; live: npmjs.com)
- Dockerfile, .dockerignore and `glama.json` for the Glama listing
- `prepublishOnly` runs the gate on every `npm publish` (dogfood)

## [0.1.1] - 2026-12-02

- repository/homepage/bugs metadata (npm page now links the GitHub repo)
- `mcpName` field + `server.json` per the official MCP Registry schema — enables listing in registry.modelcontextprotocol.io

## [0.1.0] - 2026-11-30

- initial release of the gate: `release` group (L1-L6), `drift` group (R1/R4/R5/R6/R8/R9 plus new R10 release-side drift against the npm registry), `deploy` group (D1-D5)
- MCP server exposing `release_gate_check` / `release_gate_init` over stdio JSON-RPC
- golden-snapshot fixtures (16) and real-process E2E (CLI + MCP + loopback HTTP)
- published as `@leeruu/release-gate` (the unscoped name `release-gate` is blocked by npm's similarity check against the existing `releasegate` package)
