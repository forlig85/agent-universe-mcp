#!/usr/bin/env node
/**
 * 80th round: universe_check_stack and the `check` command.
 *  - config files are read locally; only names and versions of packages in the public measured list are sent
 *  - env values, keys, paths, private package names and unmeasured server names never leave the machine
 *  - before/after gives one of five states per item; unmeasured items carry next actions
 * The mock answers with responses recorded from the server module (test/fixtures/check-stack-080.json) and
 * answers 500 to any request body that is not in the recording. Nothing touches the live API.
 *
 *   node test/check-stack-080.mjs      (or: npm test, which builds first)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "check-stack-080.json"), "utf8"));
const SECRET = "sk-live-DO-NOT-LEAK-12345";
let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${String(extra).slice(0, 600)}` : ""}`); } };

const calls = [];
let routeExists = true;
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  calls.push({ method: req.method, path: url.pathname, raw, auth: req.headers.authorization ?? "", headers: JSON.stringify(req.headers) });
  const send = (status, payload) => { const text = JSON.stringify(payload); res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) }); res.end(text); };
  if (url.pathname !== "/check-stack" || !routeExists) return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
  if (req.method === "GET") return send(200, FIXTURE.listing);
  if (FIXTURE.posts[raw]) return send(200, FIXTURE.posts[raw]);
  return send(500, { ok: false, error: { code: "unexpected_body", message: `The test did not expect this body: ${raw.slice(0, 300)}` } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;
const scratch = mkdtempSync(join(tmpdir(), "au-stack-"));
const ENV = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", AU_NO_KEY_FILE: "1" };
for (const k of ["AU_FULL_TOOLS", "AU_OPERATOR_ID"]) delete ENV[k];

/* two states of one project: before and after a dependency / server change */
function project(name, { ai, litellm, servers }) {
  const dir = join(scratch, name); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", dependencies: { ai, "@acme/internal-billing": "1.2.3", express: "^4.19.0" }, devDependencies: { typescript: "^5" } }));
  writeFileSync(join(dir, "requirements.txt"), `# deps\nlitellm==${litellm}\nacme-private-lib==1.0\nrequests>=2\n`);
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
  return dir;
}
const shared = {
  exa: { command: "npx", args: ["-y", "exa-mcp-server@3.7.0", "--key", SECRET] },
  internal: { command: "npx", args: ["-y", "@acme/secret-mcp@2.0.0"] },
  local: { command: "node", args: ["/home/me/secret-project/server.js", SECRET] },
  remote: { url: `https://mcp.example.com/sse?token=${SECRET}` },
};
const dirBefore = project("before", { ai: "^5.0.301", litellm: "1.74.15", servers: { firecrawl: { command: "npx", args: ["-y", "firecrawl-mcp"], env: { FIRECRAWL_API_KEY: SECRET } }, ...shared } });
const dirAfter = project("after", { ai: "7.1.15", litellm: "1.114.2", servers: { ...shared, tavily: { command: "npx", args: ["-y", "tavily-mcp"], env: { TAVILY_API_KEY: SECRET } }, newpriv: { command: "npx", args: ["@acme/other-mcp"] } } });
const dirPrivate = join(scratch, "private"); mkdirSync(dirPrivate);
writeFileSync(join(dirPrivate, "package.json"), JSON.stringify({ dependencies: { "@acme/internal-billing": "1.2.3" } }));
writeFileSync(join(dirPrivate, ".mcp.json"), JSON.stringify({ mcpServers: { internal: shared.internal } }));
const dirEmpty = join(scratch, "empty"); mkdirSync(dirEmpty);

function start() {
  const child = spawn(process.execPath, [entry], { env: ENV, cwd: dirEmpty, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map(); let buffer = "", nextId = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString(); let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
    }
  });
  const rpc = (method, params = {}) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, 15_000); pending.set(id, (message) => { clearTimeout(timer); resolve(message); }); });
  };
  return { child, rpc };
}
const toolText = (r) => (r?.result?.content ?? []).map((part) => part.text ?? "").join("\n");
const payloadOf = (r) => { const t = toolText(r); return JSON.parse(t.slice(t.indexOf("\n\n{") + 2)); };
const cli = (args, extraEnv = {}, cwd = dirEmpty) => new Promise((resolve) => {   // async: the mock lives in this process
  const child = spawn(process.execPath, [entry, "check", ...args], { env: { ...ENV, ...extraEnv }, cwd, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; }); child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});
const leaked = (text) => text.includes(SECRET) || /acme|secret-project|mcp\.example\.com|express|typescript|requests/.test(text);

try {
  console.log("Agent Universe MCP check-stack test\n");
  const s = start();
  await s.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "stack-test", version: "0.0.0" } });
  s.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);

  console.log("tool list");
  const tools = (await s.rpc("tools/list")).result?.tools ?? [];
  const mine = tools.find((t) => t.name === "universe_check_stack");
  check("listed by default, four tools in all", !!mine && tools.length === 4);
  check("description says what leaves the machine and names the five states", /never sent/.test(mine.description) && ["IMPROVED", "REGRESSED", "UNCHANGED", "UNMEASURED", "MISMATCH"].every((w) => mine.description.includes(w)) && /no overall score/i.test(mine.description));
  check("no argument is required", (mine.inputSchema.required ?? []).length === 0 && !!mine.inputSchema.properties.before);

  console.log("\none project (tool)");
  let mark = calls.length;
  const first = await s.rpc("tools/call", { name: "universe_check_stack", arguments: { path: dirBefore } });
  let text = toolText(first), sent = calls.slice(mark);
  check("one GET for the public list, one POST", sent.map((c) => c.method).join() === "GET,POST" && sent.every((c) => c.path === "/check-stack"), sent.map((c) => c.method + c.path).join());
  check("POST body is identifiers of measured packages only", sent[1].raw === JSON.stringify({ packages: ["npm:ai@^5.0.301", "pypi:litellm==1.74.15"], mcp_servers: ["firecrawl-mcp", "exa-mcp-server@3.7.0"] }), sent[1].raw);
  check("no key, secret, path, private or unmeasured name in any request", sent.every((c) => c.auth === "" && !leaked(c.raw) && !leaked(c.path)));
  check("context total and the large server", /about 27,863 tokens from 2 measured server\(s\) — 3 more UNMEASURED/.test(text) && /firecrawl \(firecrawl-mcp@3\.46\.0\): about 27,317 tokens, 28 tools — 98% of the measured total/.test(text), text.slice(0, 400));
  check("limits are stated", /characters ÷ 4 \(an estimate\)/.test(text) && /no credentials/.test(text));
  check("unmeasured server: three next actions, built locally", /UNMEASURED internal \(@acme\/secret-mcp\) — its name was not sent/.test(text) && /find_existing_request: https:\/\/github\.com\/remtion\/agent-error-repros\/issues\?q=/.test(text) && /request_measurement: .*template=matrix-request\.yml/.test(text) && /measure_locally: .*npm i @acme\/secret-mcp@2\.0\.0 .*bench\.mjs/.test(text));
  check("non-package servers are named as unmeasured without their arguments", /UNMEASURED local \(not an npx-style launch/.test(text) && /UNMEASURED remote/.test(text) && !text.includes(SECRET) && !text.includes("secret-project") && !text.includes("mcp.example.com"));
  check("litellm findings with fix and basis", /litellm 1\.74\.15 \(pypi\) — measured at your version/.test(text) && /has no `refusal` field/.test(text) && /receives 5 requests, not 3/.test(text) && /Use `max_retries=N`/.test(text) && /Upgrade litellm to 1\.108\.0 or later\. \[basis: local_check\]/.test(text));
  check("ai finding + range warning + table link", /ai 5\.0\.301 \(npm\) — measured at your version \(your spec is a range/.test(text) && /total 150/.test(text) && /sdk-refusal-compatibility\.html/.test(text) && /mcp-server-context-cost\.html/.test(text));
  check("says what was sent", /Sent: 2 package name\(s\) with version and 2 MCP server name\(s\)/.test(text) && /No file content, env value, key or path was sent/.test(text));
  const snapshot = payloadOf(first).snapshot;
  check("snapshot is returned for a later comparison (it stays local)", snapshot.packages.length === 7 && snapshot.mcp_servers.join() === "firecrawl-mcp,exa-mcp-server@3.7.0,@acme/secret-mcp@2.0.0");

  console.log("\nbefore -> after (tool)");
  mark = calls.length;
  const second = await s.rpc("tools/call", { name: "universe_check_stack", arguments: { path: dirAfter, before: snapshot } });
  text = toolText(second); sent = calls.slice(mark);
  check("both sides sent as public identifiers only", sent[1].raw === JSON.stringify({ before: { packages: ["npm:ai@^5.0.301", "pypi:litellm==1.74.15"], mcp_servers: ["firecrawl-mcp", "exa-mcp-server@3.7.0"] }, after: { packages: ["npm:ai@7.1.15", "pypi:litellm==1.114.2"], mcp_servers: ["exa-mcp-server@3.7.0", "tavily-mcp"] } }) && !leaked(sent[1].raw), sent[1]?.raw);
  check("IMPROVED: firecrawl removed, measured total down", /IMPROVED MCP firecrawl-mcp \(removed\): -27,317 tokens/.test(text) && /IMPROVED MCP context, measured servers only: 27,863 -> 2,470 tokens/.test(text));
  check("REGRESSED: a measured server added", /REGRESSED MCP tavily-mcp \(added\): \+1,924 tokens/.test(text));
  check("UNCHANGED: same server, and the same private server", /UNCHANGED MCP exa-mcp-server \(same\)/.test(text) && /UNCHANGED MCP @acme\/secret-mcp \(same; never measured/.test(text));
  check("UNMEASURED: a private server added", /UNMEASURED MCP @acme\/other-mcp \(added; never measured, its name was not sent\)/.test(text));
  check("IMPROVED: litellm 1.74.15 -> 1.114.2, with what is gone", /IMPROVED litellm 1\.74\.15 -> 1\.114\.2\n\s+gone: The message returned for a refusal has no `refusal` field/.test(text));
  check("MISMATCH: ai 5 -> 7 (usage figure changed meaning)", /MISMATCH ai 5\.0\.301 -> 7\.1\.15\n\s+gone: .*total 150.*\n\s+new: .*total 1150/.test(text));
  const states = [...text.matchAll(/^\s{2}([A-Z]{6,})\s/gm)].map((m) => m[1]);
  check("only the five states are used, and no score", states.length >= 8 && states.every((x) => ["IMPROVED", "REGRESSED", "UNCHANGED", "UNMEASURED", "MISMATCH"].includes(x)) && !/\bscore\b/i.test(text.split("\n\n{")[0].replace(/no overall score/g, "")) && !/probab|\bsafe\b/i.test(text.split("\n\n{")[0]), states.join());

  console.log("\nnothing public to send");
  mark = calls.length;
  text = toolText(await s.rpc("tools/call", { name: "universe_check_stack", arguments: { path: dirPrivate } }));
  check("only the list is fetched; no POST", calls.slice(mark).map((c) => c.method).join() === "GET" && /none of the 1 connected server\(s\) is in the measured list/.test(text) && /Not measured is not the same as fine/.test(text));
  mark = calls.length;
  text = toolText(await s.rpc("tools/call", { name: "universe_check_stack", arguments: {} }));
  check("empty folder: no request at all", calls.length === mark && /Nothing to check/.test(text));
  mark = calls.length;
  text = toolText(await s.rpc("tools/call", { name: "universe_check_stack", arguments: { packages: ["pypi:litellm==1.74.15", "npm:ai@^5.0.301"].reverse(), mcp_servers: ["firecrawl-mcp", "exa-mcp-server@3.7.0"] } }));
  check("arguments instead of files", calls.slice(mark).length === 2 && /27,863/.test(text), text.slice(0, 200));

  console.log("\nserver without the route");
  routeExists = false; mark = calls.length;
  const missing = await s.rpc("tools/call", { name: "universe_check_stack", arguments: { path: dirBefore } });
  check("says so, sends nothing", missing.result?.isError === true && /does not serve \/check-stack/.test(toolText(missing)) && calls.slice(mark).every((c) => c.method === "GET"));
  routeExists = true;
  s.child.kill();

  console.log("\ncommand line: npx agent-universe-mcp check");
  const saved = join(scratch, "saved.json");
  mark = calls.length;
  let run = await cli([dirBefore, "--save", saved]);
  check("prints the same report, exit 0, no key needed", run.status === 0 && /about 27,863 tokens/.test(run.stdout) && /has no `refusal` field/.test(run.stdout) && calls.slice(mark).every((c) => c.auth === "" && !leaked(c.raw)), run.stderr || run.stdout.slice(0, 300));
  check("--save writes identifiers only", existsSync(saved) && !readFileSync(saved, "utf8").includes(SECRET) && JSON.parse(readFileSync(saved, "utf8")).mcp_servers.length === 3 && /check --before/.test(run.stdout));
  run = await cli(["--before", saved], {}, dirAfter);
  check("--before compares, current folder as default", run.status === 0 && /IMPROVED litellm 1\.74\.15 -> 1\.114\.2/.test(run.stdout) && /MISMATCH ai/.test(run.stdout), run.stderr || run.stdout.slice(-400));
  run = await cli([join(dirBefore, ".mcp.json")]);
  check("one MCP config file", run.status === 0 && /about 27,863 tokens/.test(run.stdout) && !/AI SDK findings/.test(run.stdout) && /Read: \.mcp\.json\./.test(run.stdout), run.stderr || run.stdout.slice(0, 300));
  const home = join(scratch, "home"); mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { exa: { command: "npx", args: ["exa-mcp-server@3.7.0"], env: { K: SECRET } }, fc: { command: "npx", args: ["firecrawl-mcp"] } } }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { fc: { command: "npx", args: ["firecrawl-mcp"] } }, oauthAccount: { token: SECRET } }));
  mark = calls.length;
  run = await cli(["--global"], { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData") });
  check("--global reads the home configs, sends no secret", run.status === 0 && /about 27,863 tokens from 2 measured/.test(run.stdout) && calls.slice(mark).every((c) => !leaked(c.raw)), run.stderr || run.stdout.slice(0, 300));
  run = await cli([dirBefore, "--json"]);
  check("--json", run.status === 0 && JSON.parse(run.stdout).mcp_context_cost.approx_tokens_before_first_call === 27863);
  check("unknown option exits 2; --help prints usage", (await cli(["--nope"])).status === 2 && /npx -y agent-universe-mcp check/.test((await cli(["--help"])).stdout));
  check("unreadable --before exits 2", (await cli(["--before", join(scratch, "missing.json")])).status === 2);
  routeExists = false;
  run = await cli([dirBefore]);
  check("server without the route: exit 1 with the reason", run.status === 1 && /does not serve \/check-stack/.test(run.stderr));
  routeExists = true;
} catch (error) {
  failures += 1; console.log(`  FAIL  unexpected: ${error instanceof Error ? error.stack : error}`);
} finally {
  mock.close(); rmSync(scratch, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nAll check-stack checks passed");
process.exit(failures ? 1 : 0);
