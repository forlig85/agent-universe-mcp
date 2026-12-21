#!/usr/bin/env node
/**
 * 0.8.1: the three 0.7.2 leftovers found in independent QA.
 *  1. --json / --save / the MCP snapshot kept raw version text (file:, git+, link:, workspace:, URLs) of package.json entries
 *  2. a requirements-dev.txt given on its own also read the sibling package.json / requirements.txt / .mcp.json
 *  3. compound Python specifiers were reduced to their first clause (">=1.70,<1.80" -> ">=1.70"), "!=" and "(...)" missed
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requirementEntry, npmEntry, canonicalPackage, readStackFile, readLocalStack } from "../dist/stack.js";

let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${JSON.stringify(extra).slice(0, 400)}` : ""}`); } };
console.log("Agent Universe stack canonical-form test (0.8.1)\n\nrequirements lines");
const LINES = [
  ["litellm==1.74.15", "pypi:litellm==1.74.15", "pinned"],
  ["rich===13.7.1", "pypi:rich==13.7.1", "pinned"],
  ["requests~=2.31   # inline comment", "pypi:requests~=2.31", "range"],
  ["numpy>=1.26; sys_platform == 'linux'", "pypi:numpy>=1.26", "range"],
  ["anthropic (>=0.30)", "pypi:anthropic>=0.30", "range"],
  ["tenacity==9.2.1 ; python_version > \"3.8\"", "pypi:tenacity==9.2.1", "pinned"],
  ["pydantic==2.7.1 --hash=sha256:deadbeef", "pypi:pydantic==2.7.1", "pinned"],
  ["LiteLLM[proxy]==1.74.15", "pypi:litellm==1.74.15", "pinned"],
  ["litellm>=1.70,<1.80", "pypi:litellm", "compound"],
  ["litellm >= 1.70 , < 1.80", "pypi:litellm", "compound"],
  ["litellm (>=1.70,<1.80)", "pypi:litellm", "compound"],
  ["openai!=1.75.0", "pypi:openai", "compound"],
  ["httpx==0.28.*", "pypi:httpx", "compound"],
  ["litellm==1.74.15+acme.internal", "pypi:litellm==?", "invalid"],
  ["litellm==1.2.3?token=abc", "pypi:litellm==?", "invalid"],
  ["litellm>=1.70,<1.80+local", "pypi:litellm==?", "invalid"],
  ["acme-proxy[x] @ https://user:TOKEN@acme.internal/pkg.whl", "pypi:acme-proxy", "url"],
  ["litellm", "pypi:litellm", "none"],
];
for (const [line, entry, kind] of LINES) { const r = requirementEntry(line); check(`${line} -> ${entry} [${kind}]`, r && r.entry === entry && r.kind === kind, r); }
check("options, comments and blank lines are skipped", ["-r other.txt", "-e git+https://x/y.git#egg=y", "--index-url https://x", "# comment", "   "].every((l) => requirementEntry(l) === null));

console.log("\npackage.json specs");
const SPECS = [["5.0.301", "npm:ai@5.0.301"], ["^5.0.301", "npm:ai@^5.0.301"], ["file:../../home/me/acme", "npm:ai@?"], ["git+https://u:ghp_x@github.com/a/b.git", "npm:ai@?"], ["link:/home/me/sdk", "npm:ai@?"], ["workspace:*", "npm:ai@?"], ["latest", "npm:ai@?"], ["1.0.0-beta.1", "npm:ai@?"], [">=1 <2", "npm:ai@?"], [42, "npm:ai@?"]];
for (const [spec, entry] of SPECS) { const e = npmEntry("ai", spec); check(`ai: ${String(spec)} -> ${entry}`, e && e.entry === entry, e); }
check("names outside the allowlist are dropped", npmEntry("Upper", "1.0.0") === null && npmEntry("../x", "1.0.0") === null && npmEntry("a".repeat(200), "1") === null);
check("held entries keep a fixed marker, never the raw text", canonicalPackage("npm:ai@file:../x")?.entry === "npm:ai@?" && canonicalPackage("npm:ai@file:../x")?.held === true && canonicalPackage("npm:ai@?")?.entry === "npm:ai@?" && canonicalPackage("pypi:litellm==?")?.held === true && canonicalPackage("npm:ai")?.held === false && canonicalPackage("pypi:litellm==1.74.15")?.entry === "pypi:litellm==1.74.15" && canonicalPackage("ai@5") === null && canonicalPackage("npm:../../etc") === null);

console.log("\nfiles");
const dir = mkdtempSync(join(tmpdir(), "au-canon-"));
writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { ai: "file:../../home/me/acme-secret", openai: "git+https://user:ghp_TOKEN@github.com/acme/x.git", "@ai-sdk/anthropic": "link:/home/me/acme/sdk", express: "workspace:*", "@langchain/anthropic": "0.3.20" } }));
writeFileSync(join(dir, "requirements.txt"), "litellm==1.74.15\n");
writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { fc: { command: "npx", args: ["-y", "firecrawl-mcp"] } } }));
writeFileSync(join(dir, "requirements-dev.txt"), "openai>=1.70,<2\nlong==1.2.3 \\\n    --hash=sha256:abc\n");
const folder = readLocalStack(dir), text = JSON.stringify(folder);
check("folder: only canonical entries are kept", JSON.stringify(folder.packages) === JSON.stringify(["npm:ai@?", "npm:openai@?", "npm:@ai-sdk/anthropic@?", "npm:express@?", "npm:@langchain/anthropic@0.3.20", "pypi:litellm==1.74.15"]), folder.packages);
check("folder: no raw spec text anywhere (file:, git+, link:, workspace:, token, path)", !/file:|git\+|link:|workspace|ghp_|TOKEN|\/home\/|acme-secret/.test(text), text);
const single = readStackFile(join(dir, "requirements-dev.txt"));
check("single requirements file: only that file is read", JSON.stringify(single.files) === '["requirements-dev.txt"]' && single.servers.length === 0 && JSON.stringify(single.packages) === '["pypi:openai","pypi:long==1.2.3"]', single);
check("single requirements file: held versions are noted", (single.notes ?? []).some((n) => /pypi:openai — version spec has several conditions or excludes versions; the name is sent without a version/.test(n)));
mkdirSync(join(dir, "sub"));
writeFileSync(join(dir, "sub", "requirements.in"), "litellm==1.74.15\n");
check("a file that is neither JSON nor .txt is not read as requirements", readStackFile(join(dir, "sub", "requirements.in")).packages.length === 0);
rmSync(dir, { recursive: true, force: true });

console.log(failures ? `\n${failures} check(s) failed` : "\nAll canonical-form checks passed");
process.exit(failures ? 1 : 0);
