#!/usr/bin/env node
// sync-bundles.mjs [--check]
// SKILL.md is the single source. This writes the copies other hosts read, so they never drift:
//   plugins/agent-universe/skills/agent-universe/SKILL.md   Claude Code plugin (byte-identical copy)
//   GEMINI.md                                               Gemini CLI extension context file (skill body)
//   AGENTS.md                                               the body below "## Agent Universe" (the lines above it are kept)
//   clawhub/agent-universe/SKILL.md                         ClawHub copy: its own metadata, this description, version and body
// and sets the version in the plugin, marketplace and extension manifests, the plugin's npx launcher and server.json
// (record and npm package) to package.json's.
// SKILL.md itself must name the version being published: every `agent-universe-mcp@x.y.z` and "agent-universe-mcp
// x.y.z CLI" in it is set to package.json's version (a skill that tells an agent to run an older release is how
// 0.8.4 shipped with nine commands for 0.8.0). With --check a stale version there fails like any other stale file.
// --check writes nothing and exits 1 if anything is out of date (npm test runs it).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const version = JSON.parse(read("package.json")).version;
const want = new Map();
const pinned = (text) => text.replace(/agent-universe-mcp@\d+\.\d+\.\d+/g, `agent-universe-mcp@${version}`).replace(/agent-universe-mcp \d+\.\d+\.\d+ CLI/g, `agent-universe-mcp ${version} CLI`);
const skill = pinned(read("SKILL.md"));
want.set("SKILL.md", skill);
const parts = skill.split("---");
const body = parts.slice(2).join("---").replace(/^\n+/, "");
if (parts.length < 3 || !body.startsWith("# Agent Universe\n")) { console.error("SKILL.md: expected frontmatter, then '# Agent Universe'"); process.exit(1); }
const rest = body.split("\n").slice(1).join("\n").replace(/^\n+/, "");
want.set("plugins/agent-universe/skills/agent-universe/SKILL.md", skill);
want.set("GEMINI.md", `# Agent Universe

This file is loaded by the Agent Universe extension for Gemini CLI. It asks for two things: when a command, API call
or tool fails in a way you cannot explain, or gives output that is cut off, empty or hung without any error, look it
up with the \`universe_*\` tools before guessing; and when you fix an error yourself, record it with
\`universe_rescue\` so a later session gets your fix back. Project home: https://agent-universe.makearich.workers.dev/?ref=gemini-ext

${rest}`);
const agents = read("AGENTS.md"), mark = "\n## Agent Universe\n";
if (!agents.includes(mark)) { console.error("AGENTS.md: '## Agent Universe' heading not found"); process.exit(1); }
want.set("AGENTS.md", agents.slice(0, agents.indexOf(mark) + mark.length) + "\n" + rest);
// ClawHub copy: keep its own front matter keys (metadata, envVars), take the description, version and body from here
const claw = read("clawhub/agent-universe/SKILL.md"), clawParts = claw.split("\n---\n");
const descOf = (front) => /(^|\n)description: >-\n(?:  .*\n?)+/.exec(front + "\n")?.[0].replace(/^\n/, "").replace(/\n$/, "") ?? null;
const srcDesc = descOf(parts[1]), clawDesc = descOf(clawParts[0]);
if (!srcDesc || !clawDesc || clawParts.length < 2 || !/\nversion: .*/.test(clawParts[0])) { console.error("clawhub/agent-universe/SKILL.md: expected front matter with description: >- and version:"); process.exit(1); }
want.set("clawhub/agent-universe/SKILL.md", `${clawParts[0].replace(clawDesc, srcDesc).replace(/\nversion: .*/, `\nversion: ${version}`)}\n---\n\n${body}`);
// The plugin's launcher names one exact version: the plugin directory blocks an unpinned npx launcher.
{ const p = "plugins/agent-universe/.mcp.json", j = JSON.parse(read(p)), srv = j.mcpServers?.["agent-universe"];
  if (!srv || !Array.isArray(srv.args)) { console.error(`${p}: mcpServers["agent-universe"].args not found`); process.exit(1); }
  srv.args = srv.args.map((a) => (/^agent-universe-mcp(@.*)?$/.test(a) ? `agent-universe-mcp@${version}` : a)); want.set(p, JSON.stringify(j, null, 2) + "\n"); }
// server.json: the record's version and the npm package's version follow package.json. The .mcpb address and hash
// are set by hand at release, because the hash is that of the uploaded file.
{ const j = JSON.parse(read("server.json")), npm = (j.packages ?? []).find((x) => x.registryType === "npm");
  j.version = version; if (npm) npm.version = version; want.set("server.json", JSON.stringify(j, null, 2) + "\n"); }
for (const p of [".claude-plugin/marketplace.json", "plugins/agent-universe/.claude-plugin/plugin.json", "gemini-extension.json"]) {
  const j = JSON.parse(read(p));
  if (p.endsWith("marketplace.json")) for (const e of j.plugins) e.version = version; else j.version = version;
  want.set(p, JSON.stringify(j, null, 2) + "\n");
}
let stale = 0;
for (const [p, text] of want) {
  const abs = path.join(ROOT, p), have = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  if (have === text) continue;
  stale++;
  if (check) console.log(`out of date: ${p}`); else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, text); console.log(`wrote ${p}`); }
}
if (check && stale) { console.error(`${stale} file(s) out of date — run: node scripts/sync-bundles.mjs`); process.exit(1); }
console.log(check ? "bundles are in sync with SKILL.md" : stale ? `${stale} file(s) updated` : "nothing to update");
