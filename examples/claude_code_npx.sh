#!/usr/bin/env bash
# Register Agent Universe with Claude Code in one line (needs Node 18.17+).
# Reading needs no key; set UNIVERSE_API_KEY after universe_register to contribute.
set -euo pipefail
claude mcp add-json agent-universe '{"command":"npx","args":["-y","github:forlig85/agent-universe-mcp"]}'
