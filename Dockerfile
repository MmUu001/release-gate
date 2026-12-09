# Dockerfile for the release-gate MCP server (stdio transport).
#
# The package has zero runtime dependencies, so there is no npm install step:
# the image is just Node plus the source tree. That keeps the image small and
# removes the supply-chain surface a dependency tree would add.
#
# Usage as an MCP server:
#   docker build -t release-gate-mcp .
#   docker run -i --rm -v /path/to/your/repo:/work release-gate-mcp
#
# The server speaks newline-delimited JSON-RPC on stdio. Mount the repository
# you want checked at /work; with no repoDir argument the server resolves '.'
# which is /work, so the mount is picked up without further configuration.

FROM node:22-alpine

# Source lives in /app and is never written to.
WORKDIR /app

# Only the runtime surface. Tests, fixtures and tooling stay out of the image.
COPY package.json README.md LICENSE ./
COPY bin/ ./bin/
COPY checks/ ./checks/
COPY shared/ ./shared/
COPY mcp/ ./mcp/

# Conventional mount point for the repository under test. Pre-created and
# owned by the runtime user so a read-write mount works out of the box.
RUN mkdir -p /work && chown node:node /work

USER node

# The server resolves an omitted repoDir to '.', so the process cwd decides the
# default target. Setting it to /work makes the mount the default repository.
WORKDIR /work

ENTRYPOINT ["node", "/app/mcp/release-gate-mcp.mjs"]
