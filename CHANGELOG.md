# Changelog

## [0.1.1] - 2026-12-02

- repository/homepage/bugs metadata (npm page now links the GitHub repo)
- `mcpName` field + `server.json` per the official MCP Registry schema — enables listing in registry.modelcontextprotocol.io

## [0.1.0] - 2026-11-30

- initial release of the gate: `release` group (L1-L6), `drift` group (R1/R4/R5/R6/R8/R9 plus new R10 release-side drift against the npm registry), `deploy` group (D1-D5)
- MCP server exposing `release_gate_check` / `release_gate_init` over stdio JSON-RPC
- golden-snapshot fixtures (16) and real-process E2E (CLI + MCP + loopback HTTP)
- published as `@leeruu/release-gate` (the unscoped name `release-gate` is blocked by npm's similarity check against the existing `releasegate` package)
