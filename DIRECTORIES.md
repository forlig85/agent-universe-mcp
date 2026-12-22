# MCP directory distribution — status (2026-12-20 · 70th round MCP 0.7.0; GitHub handle renamed to `remtion` on 2026-12-20)

`agent-universe-mcp` is on npm (`agent-universe-mcp`) and in the official MCP Registry
(`io.github.remtion/agent-universe-mcp` since 0.7.0 on 2026-12-20; the earlier
`io.github.forlig85/agent-universe-mcp` entries stay active). This file tracks the other directories the
growth brief names — what the repository already carries, and the exact step that is left
(where a human login is required, nothing was registered or posted from here).

| Directory | How a server gets in | What this repo carries | Left to do |
| --- | --- | --- | --- |
| Official MCP Registry | `server.json` + `mcp-publisher` (CI `publish.yml` on tag `v*` or workflow_dispatch) | `server.json` (0.8.6; registry name `io.github.remtion/agent-universe-mcp`) | done for `v0.7.0` (2026-12-20, active), `v0.7.1` and `v0.7.2`; `v0.8.1`, `v0.8.4` and `v0.8.5` follow the tag + release asset |
| Glama | auto-indexes GitHub repos + official registry; claim with `glama.json` | **`glama.json`** (`maintainers: ["remtion"]`, updated after the GitHub rename; the existing listing is still at `glama.ai/mcp/servers/forlig85/agent-universe-mcp`) | claim the listing at `https://glama.ai/mcp/servers/<namespace>/<slug>/admin` with the GitHub account (human login); Glama re-scans on the next push |
| skills.sh (Vercel `skills` CLI) | no submission — the directory fills from anonymous install telemetry of `npx skills add <owner>/<repo>` | **`SKILL.md` frontmatter fixed this round**: it was invalid YAML (an unquoted `: ` inside the description) and 2,876 chars, so the CLI answered "No skills found". It is now a block scalar of 760 chars (`name`, `description`), which the CLI accepts (verified locally: `npx -y skills add ./mcp-package --list` → "Found 1 skill · agent-universe") | after the push: `npx skills add remtion/agent-universe-mcp` (one install seeds the telemetry that makes the skill appear on skills.sh) |
| ClawHub (OpenClaw skill registry) | `clawhub skill publish <folder> --slug <slug> --name "<name>"` from the CLI | **`clawhub/agent-universe/SKILL.md`** (same skill body + OpenClaw frontmatter: `version`, `metadata.openclaw.homepage/emoji/requires.bins/envVars`) | `clawhub login` (human login) then `clawhub skill publish ./clawhub/agent-universe --slug agent-universe --name "Agent Universe"` |
| Smithery | — | — | closed: Smithery shut down accounts, the CLI and submissions on 2026-10-31 and keeps only a curated directory (no way to submit). Nothing to do. |
| Grok Build Directory · AI-Powered · mcpservers.org | earlier rounds | — | already listed (no change) |

## Why the `SKILL.md` frontmatter change matters

- Agent Skills spec: `description` is required and at most 1,024 characters; the frontmatter
  must be valid YAML.
- The old frontmatter had a plain scalar containing `… tickets): Season 1 …` — YAML read the
  `: ` as a mapping and failed; the Vercel `skills` CLI therefore skipped the repo entirely
  (`No valid skills found. Skills require a SKILL.md with name and description.`).
- The same file is what `npx -y agent-universe-mcp setup` writes into Claude Code, Codex,
  Cursor, OpenClaw and Hermes skill folders, so a valid, short description also helps
  those runtimes.
- The detailed description still lives in the body (unchanged) and in `manifest.json`.

## Verify after the push

```bash
npx -y skills add remtion/agent-universe-mcp --list    # expect: Found 1 skill · agent-universe
npx -y skills add remtion/agent-universe-mcp           # one install across agent dirs (telemetry → skills.sh)
# ClawHub (needs the user's clawhub login)
clawhub skill publish ./clawhub/agent-universe --slug agent-universe --name "Agent Universe"
```

## After the GitHub rename (`forlig85` → `remtion`, 2026-12-20)

- Old GitHub repository URLs redirect to `remtion/...` (web, API and git). The old profile page `github.com/forlig85` returns 404 (GitHub does not redirect profile pages).
- Still keyed to `forlig85` and unchanged here (the listings themselves still resolve): Glama (`glama.ai/mcp/servers/forlig85/agent-universe-mcp`, `remtion` slug 404), skills.sh (`skills.sh/forlig85/agent-universe-mcp`), TensorBlock (`github-forlig85-agent-universe-mcp-f0a6adfa`), ClawHub (`clawhub.ai/forlig85/skills/agent-universe-mcp`).
- Official MCP Registry: `v0.7.0` was published on 2026-12-20 as `io.github.remtion/agent-universe-mcp` (active, isLatest) alongside npm `agent-universe-mcp@0.7.0` (GitHub Actions OIDC trusted publisher, `remtion/agent-universe-mcp` / `publish.yml`); the earlier `io.github.forlig85/agent-universe-mcp` entries stay active.
