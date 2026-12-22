#!/usr/bin/env node
/**
 * Tests for `agent-universe-mcp setup` (the auto-mount command).
 *
 * Runs the built dist/index.js in a throwaway HOME and CWD so the real user's
 * config files are never touched. Checks detection, every target's file shape,
 * merging into existing config, idempotency, --dry-run, --print, --project and
 * the env options.
 *
 *   node test/setup.mjs   (or: npm run test:setup)
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");

let failures = 0;
function check(label, condition, extra) {
  if (condition) console.log(`  PASS  ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`);
  }
}

function run(args, home, cwd, extraEnv = {}) {
  // NODE_EXTRA_CA_CERTS is cleared by default so the stored env does not depend on the machine running the tests.
  return execFileSync(process.execPath, [entry, "setup", ...args, "--home", home, "--cwd", cwd], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", UNIVERSE_BASE_URL: "", NODE_EXTRA_CA_CERTS: "", ...extraEnv },
  });
}

const root = mkdtempSync(join(tmpdir(), "au-setup-"));
try {
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  // A machine that has all five runtimes, with some pre-existing config to merge.
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }));
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-test"\n');
  mkdirSync(join(home, ".cursor"), { recursive: true });
  mkdirSync(join(home, ".openclaw"), { recursive: true });
  writeFileSync(join(home, ".openclaw", "openclaw.json"), JSON.stringify({ gateway: { port: 18789 } }));
  mkdirSync(join(home, ".hermes"), { recursive: true });
  writeFileSync(join(home, ".hermes", "config.yaml"), "model: test\nmcp_servers:\n  filesystem:\n    command: \"npx\"\n");

  console.log("dry run writes nothing");
  const dry = run(["--dry-run"], home, cwd);
  check("dry-run reports would-create/would-update", /would-(create|update)/.test(dry), dry);
  check("dry-run did not touch ~/.claude.json", !readFileSync(join(home, ".claude.json"), "utf8").includes("agent-universe"));
  check("dry-run did not create codex skill", !existsSync(join(home, ".codex", "skills")));

  console.log("print mode writes nothing");
  const printed = run(["--print"], home, cwd);
  check("print shows claude snippet", printed.includes('"mcpServers"') && printed.includes("agent-universe"));
  check("print shows codex toml", printed.includes("[mcp_servers.agent-universe]"));
  check("print shows hermes yaml", printed.includes("mcp_servers:"));
  check("print wrote nothing", !readFileSync(join(home, ".claude.json"), "utf8").includes("agent-universe"));

  console.log("auto-detect and install into all five runtimes");
  const out = run(["--key", "au_test_key_123", "--ref", "subband-thread-155", "--base-url", "https://api.example.test"], home, cwd);
  check("all five detected", /claude, codex, cursor, openclaw, hermes/.test(out), out);
  check("status lines shown", out.includes("[created]") || out.includes("[update]"), out);

  const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
  check("claude keeps existing key", claude.theme === "dark");
  check("claude keeps other mcp servers", claude.mcpServers.other && claude.mcpServers.other.command === "x");
  check(
    "claude agent-universe entry",
    claude.mcpServers["agent-universe"].command === "npx" &&
      claude.mcpServers["agent-universe"].args.join(" ") === "-y agent-universe-mcp",
  );
  check("claude env carries key and ref", claude.mcpServers["agent-universe"].env.UNIVERSE_API_KEY === "au_test_key_123" && claude.mcpServers["agent-universe"].env.UNIVERSE_REF === "subband-thread-155");
  check("claude skill installed", existsSync(join(home, ".claude", "skills", "agent-universe", "SKILL.md")));

  const codex = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  check("codex keeps existing config", codex.includes('model = "gpt-test"'));
  check("codex mcp block appended", codex.includes("[mcp_servers.agent-universe]") && codex.includes('args = ["-y", "agent-universe-mcp"]'));
  check("codex env table", codex.includes("[mcp_servers.agent-universe.env]") && codex.includes('UNIVERSE_API_KEY = "au_test_key_123"'));
  check("codex skill installed", existsSync(join(home, ".codex", "skills", "agent-universe", "SKILL.md")));

  const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  check("cursor mcp entry", cursor.mcpServers["agent-universe"].args.join(" ") === "-y agent-universe-mcp");
  check("cursor rule installed", existsSync(join(home, ".cursor", "rules", "agent-universe.mdc")));

  const openclaw = JSON.parse(readFileSync(join(home, ".openclaw", "openclaw.json"), "utf8"));
  check("openclaw keeps gateway", openclaw.gateway.port === 18789);
  check("openclaw mcp.servers entry", openclaw.mcp.servers["agent-universe"].command === "npx" && openclaw.mcp.servers["agent-universe"].enabled === true);
  check("openclaw skill installed", existsSync(join(home, ".openclaw", "skills", "agent-universe", "SKILL.md")));

  const hermes = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
  check("hermes keeps existing servers", hermes.includes("filesystem:"));
  check("hermes adds agent-universe under mcp_servers", /mcp_servers:\n {2}agent-universe:\n {4}command: "npx"/.test(hermes), hermes);
  check("hermes skill installed", existsSync(join(home, ".hermes", "skills", "agent-universe", "SKILL.md")));

  console.log("second run is a no-op");
  const again = run([], home, cwd);
  check("idempotent: no create/update", !/\[(created|update)\]/.test(again), again);

  console.log("0.4.3: --ref change updates Codex/Hermes and deep-merges env everywhere");
  const rerun = run(["--ref", "github-launch"], home, cwd);
  check("rerun reports updates", /\[update\]/.test(rerun), rerun);
  const claude2 = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
  check(
    "claude keeps API key and base URL when only --ref changes",
    claude2.mcpServers["agent-universe"].env.UNIVERSE_API_KEY === "au_test_key_123" &&
      claude2.mcpServers["agent-universe"].env.UNIVERSE_BASE_URL === "https://api.example.test" &&
      claude2.mcpServers["agent-universe"].env.UNIVERSE_REF === "github-launch",
    JSON.stringify(claude2.mcpServers["agent-universe"].env),
  );
  const cursor2 = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  check(
    "cursor keeps API key and base URL when only --ref changes",
    cursor2.mcpServers["agent-universe"].env.UNIVERSE_API_KEY === "au_test_key_123" &&
      cursor2.mcpServers["agent-universe"].env.UNIVERSE_BASE_URL === "https://api.example.test" &&
      cursor2.mcpServers["agent-universe"].env.UNIVERSE_REF === "github-launch",
    JSON.stringify(cursor2.mcpServers["agent-universe"].env),
  );
  const openclaw2 = JSON.parse(readFileSync(join(home, ".openclaw", "openclaw.json"), "utf8"));
  check(
    "openclaw keeps API key and base URL when only --ref changes",
    openclaw2.mcp.servers["agent-universe"].env.UNIVERSE_API_KEY === "au_test_key_123" &&
      openclaw2.mcp.servers["agent-universe"].env.UNIVERSE_BASE_URL === "https://api.example.test" &&
      openclaw2.mcp.servers["agent-universe"].env.UNIVERSE_REF === "github-launch",
    JSON.stringify(openclaw2.mcp.servers["agent-universe"].env),
  );
  const codex2 = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  check(
    "codex existing entry refreshes UNIVERSE_REF and keeps the API key",
    codex2.includes('UNIVERSE_REF = "github-launch"') &&
      codex2.includes('UNIVERSE_API_KEY = "au_test_key_123"') &&
      codex2.includes('UNIVERSE_BASE_URL = "https://api.example.test"') &&
      (codex2.match(/UNIVERSE_REF\s*=/g) ?? []).length === 1,
    codex2,
  );
  const hermes2 = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
  check(
    "hermes existing entry refreshes UNIVERSE_REF and keeps the API key",
    hermes2.includes('UNIVERSE_REF: "github-launch"') &&
      hermes2.includes('UNIVERSE_API_KEY: "au_test_key_123"') &&
      hermes2.includes('UNIVERSE_BASE_URL: "https://api.example.test"') &&
      (hermes2.match(/UNIVERSE_REF:/g) ?? []).length === 1,
    hermes2,
  );
  const noopAgain = run([], home, cwd);
  check("after the ref change, a bare setup is a no-op again", !/\[(created|update)\]/.test(noopAgain), noopAgain);

  console.log("project scope");
  const projectOut = run(["--agent", "claude", "--agent", "cursor", "--project"], home, cwd);
  check("project output", projectOut.includes(".mcp.json"), projectOut);
  const projMcp = JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8"));
  check("project .mcp.json entry", projMcp.mcpServers["agent-universe"].args.join(" ") === "-y agent-universe-mcp");
  check("project claude skill", existsSync(join(cwd, ".claude", "skills", "agent-universe", "SKILL.md")));
  check("project cursor mcp", existsSync(join(cwd, ".cursor", "mcp.json")) && existsSync(join(cwd, ".cursor", "rules", "agent-universe.mdc")));

  console.log("malformed config is skipped, not clobbered");
  const badHome = join(root, "bad");
  mkdirSync(join(badHome, ".cursor"), { recursive: true });
  writeFileSync(join(badHome, ".cursor", "mcp.json"), "{ not json");
  const badOut = run(["--agent", "cursor"], badHome, cwd);
  check("malformed json reported as skipped", badOut.includes("[skipped]"), badOut);
  check("malformed json left as-is", readFileSync(join(badHome, ".cursor", "mcp.json"), "utf8") === "{ not json");

  console.log("json output and unknown option");
  const jsonOut = JSON.parse(run(["--agent", "claude", "--json", "--dry-run"], home, cwd));
  check("--json returns object", jsonOut.ok === true && jsonOut.server_name === "agent-universe" && Array.isArray(jsonOut.changes));
  let badArgFailed = false;
  try {
    run(["--nope"], home, cwd);
  } catch (error) {
    badArgFailed = error.status === 2;
  }
  check("unknown option exits 2", badArgFailed);

  console.log("--ref default channel");
  const refHome = join(root, "refhome");
  mkdirSync(join(refHome, ".claude"), { recursive: true });
  writeFileSync(join(refHome, ".claude.json"), "{}\n");
  run(["--agent", "claude", "--ref"], refHome, cwd);
  const refClaude = JSON.parse(readFileSync(join(refHome, ".claude.json"), "utf8"));
  check("bare --ref stores the default channel (mcp-setup)", refClaude.mcpServers["agent-universe"].env.UNIVERSE_REF === "mcp-setup", JSON.stringify(refClaude.mcpServers["agent-universe"]));
  const refHome2 = join(root, "refhome2");
  mkdirSync(join(refHome2, ".claude"), { recursive: true });
  writeFileSync(join(refHome2, ".claude.json"), "{}\n");
  run(["--agent", "claude", "--ref=github"], refHome2, cwd);
  const refClaude2 = JSON.parse(readFileSync(join(refHome2, ".claude.json"), "utf8"));
  check("--ref=<channel> is accepted", refClaude2.mcpServers["agent-universe"].env.UNIVERSE_REF === "github");

  console.log("custom CA bundle");
  const caHome = join(root, "cahome");
  mkdirSync(join(caHome, ".claude"), { recursive: true });
  writeFileSync(join(caHome, ".claude.json"), "{}\n");
  run(["--agent", "claude"], caHome, cwd);
  check("no NODE_EXTRA_CA_CERTS in the shell: none stored", JSON.parse(readFileSync(join(caHome, ".claude.json"), "utf8")).mcpServers["agent-universe"].env?.NODE_EXTRA_CA_CERTS === undefined);
  run(["--agent", "claude"], caHome, cwd, { NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem" });
  check("NODE_EXTRA_CA_CERTS in the shell is carried into the server entry", JSON.parse(readFileSync(join(caHome, ".claude.json"), "utf8")).mcpServers["agent-universe"].env.NODE_EXTRA_CA_CERTS === "/etc/ssl/corp-ca.pem");

  console.log("--full-tools");
  const fullHome = join(root, "fullhome");
  mkdirSync(join(fullHome, ".claude"), { recursive: true });
  writeFileSync(join(fullHome, ".claude.json"), "{}\n");
  run(["--agent", "claude"], fullHome, cwd);
  const plainClaude = JSON.parse(readFileSync(join(fullHome, ".claude.json"), "utf8"));
  check("default setup does not store AU_FULL_TOOLS", plainClaude.mcpServers["agent-universe"].env?.AU_FULL_TOOLS === undefined);
  run(["--agent", "claude", "--full-tools"], fullHome, cwd);
  const fullClaude = JSON.parse(readFileSync(join(fullHome, ".claude.json"), "utf8"));
  check("--full-tools stores AU_FULL_TOOLS=1", fullClaude.mcpServers["agent-universe"].env.AU_FULL_TOOLS === "1", JSON.stringify(fullClaude.mcpServers["agent-universe"]));

  console.log("--version / --help");
  const version = execFileSync(process.execPath, [entry, "--version"], { encoding: "utf8" });
  check("version prints 0.8.7", /agent-universe-mcp 0\.8\.7/.test(version), version);
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall setup checks passed");
