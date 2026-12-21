#!/usr/bin/env node
/**
 * 0.7.2 privacy hotfix: the check-stack client used to filter by public package name only and send the version
 * string raw. This test captures every request body at a local mock server and proves:
 *  - synthetic paths / file: / URLs / git+ssh / query, build and comment suffixes / whitespace / newline /
 *    overlong strings / wildcards / latest / complex ranges / pre-releases are held locally: 0 bytes in any body
 *  - an ecosystem + name pair that is not in the public measured catalog (pypi:ai, npm:litellm, ...) is blocked
 *  - a range keeps its range operator and is never collapsed to a pinned version; an MCP server range is sent
 *    unpinned (name only) and a pre-release MCP version is held
 *  - valid pinned values (npm:ai@5.0.301, pypi:litellm==1.106.12, firecrawl-mcp@1.2.3, ...) are sent and answered
 * Nothing touches the live API.
 *
 *   node test/check-stack-privacy-072.mjs      (or: npm test, which builds first)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "check-stack-080.json"), "utf8"));
const SECRET = "sk-live-DO-NOT-LEAK-072";
let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${String(extra).slice(0, 600)}` : ""}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const calls = [];
const replyFor = (raw) => {
  let body = {};
  try { body = JSON.parse(raw); } catch { /* ignore */ }
  const side = body.after ?? body;
  const servers = Array.isArray(side.mcp_servers) ? side.mcp_servers : [];
  const data = { sdk: { matched: [], packages_without_measurements: 0, measured_packages: [], limits: [] } };
  if (servers.length) {
    data.mcp_context_cost = {
      approx_tokens_before_first_call: 1234,
      counted_servers: servers.length,
      unmeasured_servers: 0,
      measured: servers.map((spec) => { const at = spec.lastIndexOf("@"); const name = at > 0 ? spec.slice(0, at) : spec; return { package: name, measured_version: "3.46.0", approx_tokens: 617, tools: 28 }; }),
      unmeasured: [],
      limits: ["tokens = characters ÷ 4"],
      evidence: { page: "https://remtion.github.io/agent-error-repros/mcp-server-context-cost.html" },
    };
  }
  return { ok: true, data };
};

const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  calls.push({ method: req.method, path: url.pathname, fullPath: req.url, raw, auth: req.headers.authorization ?? "", headers: JSON.stringify(req.headers) });
  const send = (status, payload) => { const text = JSON.stringify(payload); res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) }); res.end(text); };
  if (url.pathname !== "/check-stack") return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
  if (req.method === "GET") return send(200, FIXTURE.listing);
  if (req.method === "POST") return send(200, replyFor(raw));
  return send(405, { ok: false, error: { code: "method_not_allowed", message: "no" } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;
const scratch = mkdtempSync(join(tmpdir(), "au-stack-072-"));
const ENV = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", AU_NO_KEY_FILE: "1" };
for (const k of ["AU_FULL_TOOLS", "AU_OPERATOR_ID"]) delete ENV[k];

function start() {
  const child = spawn(process.execPath, [entry], { env: ENV, cwd: scratch, stdio: ["pipe", "pipe", "pipe"] });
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
const cli = (args, cwd = scratch) => new Promise((resolve) => {
  const child = spawn(process.execPath, [entry, "check", ...args], { env: ENV, cwd, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; }); child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});

/* every one of these markers is synthetic and must appear in no request body or query */
const FORBIDDEN = [
  "file:", "https://", "git+", "ssh://", "/Users/alice", "C:\\secret", "..", "?token", "token=abc",
  "+build", "build.secret", "# comment", "workspace:", "github:", "1.108.0-rc1", "1.108.0rc1", "rc1", "X-Injected",
  "9".repeat(40), "private.git", "private-repo", "private.host", "private.example", "secret-ai-pkg",
  SECRET, "^3.7.0", "~3.46.0", ">=", "^1.0.0", "||", "<2.0.0",
];
const cleanBody = (raw) => FORBIDDEN.every((marker) => !raw.includes(marker));

const packageVariants = [
  "npm:ai@file:../secret",
  "npm:ai@/Users/alice/pkg",
  "npm:ai@C:\\secret\\pkg",
  "npm:ai@https://user:pass@private.git/pkg.git",
  "npm:ai@git+ssh://git@github.com/private/repo.git",
  "npm:ai@1.2.3?token=abc",
  "npm:ai@1.2.3+build.secret",
  "npm:ai@1.2.3 # comment",
  "npm:ai@1.2.3/../../secret",
  "npm:ai@workspace:*",
  "npm:ai@github:user/private-repo#main",
  "npm:ai@1.2.3\nX-Injected: yes",
  "npm:ai@  1.2.3",
  "npm:ai@1.108.0-rc1",
  "npm:ai@latest",
  "npm:ai@*",
  "npm:ai@^1.0.0 || ^2.0.0",
  "npm:ai@>=1.0.0 <2.0.0",
  `npm:ai@${"9".repeat(80)}.0.0`,
  `npm:ai@${"9".repeat(220)}`,
  "npm:ai@",
  "ai@file:../secret",
  "pypi:litellm @ file:///secret/pkg",
  "pypi:litellm==1.2.3?token=abc",
  "pypi:litellm==1.108.0rc1",
  "pypi:litellm==1.2.3+local.secret",
];
const serverVariants = [
  "exa-mcp-server@file:../secret",
  "exa-mcp-server@/Users/alice/pkg",
  "exa-mcp-server@C:\\secret\\pkg",
  "exa-mcp-server@https://user:pass@private.git/pkg.git",
  "exa-mcp-server@git+ssh://git@github.com/private/repo.git",
  "exa-mcp-server@1.2.3?token=abc",
  "exa-mcp-server@1.2.3+build.secret",
  "exa-mcp-server@1.2.3 # comment",
  "exa-mcp-server@1.2.3/../../secret",
  "exa-mcp-server@latest",
  "exa-mcp-server@*",
  "exa-mcp-server@>=1.0.0 <2.0.0",
  "exa-mcp-server@3.7.0-rc1",
  "exa-mcp-server@  3.7.0",
  `exa-mcp-server@${"9".repeat(80)}.0.0`,
  "exa-mcp-server@",
  "exa-mcp-server@github:user/private-repo#main",
];

let mark = 0;
async function callStack(s, args) {
  mark = calls.length;
  const r = await s.rpc("tools/call", { name: "universe_check_stack", arguments: args });
  return { res: r, text: toolText(r), payload: payloadOf(r), sent: calls.slice(mark) };
}

try {
  console.log("Agent Universe MCP check-stack privacy test (0.7.2)\n");
  const s = start();
  await s.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "privacy-test", version: "0.0.0" } });
  s.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);

  console.log("tool list");
  const tools = (await s.rpc("tools/list")).result?.tools ?? [];
  check("universe_check_stack still listed by default, four tools in all", tools.some((t) => t.name === "universe_check_stack") && tools.length === 4);

  console.log("\nA. synthetic path / URL / suffix variants — 0 bytes sent (26 package + 17 server variants)");
  let run = await callStack(s, { packages: ["npm:ai@5.0.301", ...packageVariants], mcp_servers: ["firecrawl-mcp@3.46.0", ...serverVariants] });
  let post = run.sent.find((c) => c.method === "POST");
  let body = JSON.parse(post?.raw ?? "{}");
  check("valid sentinel sent, every package variant dropped", same(body.packages, ["npm:ai@5.0.301"]), post?.raw);
  check("valid sentinel sent, every server variant dropped", same(body.mcp_servers, ["firecrawl-mcp@3.46.0"]), post?.raw);
  check("not one forbidden marker or byte in the POST body", cleanBody(post?.raw ?? "x"), post?.raw);
  check("every request is GET/POST /check-stack with no query, no key", run.sent.every((c) => c.path === "/check-stack" && c.fullPath === "/check-stack" && c.auth === "" && !c.headers.toLowerCase().includes("authorization")), run.sent.map((c) => c.fullPath).join());
  const visible = run.text.split("\n\n{")[0];
  check("held locally warning is printed without echoing the raw specs", /Held locally \(not sent\):/.test(visible) && !/file:\.\.\/secret|\/Users\/alice|C:\\\\secret|private\.git|token=abc|X-Injected/.test(visible), visible.slice(-800));
  check("payload lists held_local reasons without any raw spec", Array.isArray(run.payload.held_local) && run.payload.held_local.length >= 4 && run.payload.held_local.some((line) => /npm:ai/.test(line)) && run.payload.held_local.some((line) => /exa-mcp-server/.test(line)) && run.payload.held_local.every((line) => !/file:|https:\/\/|Users|private|token|secret|rc1/.test(line)), JSON.stringify(run.payload.held_local));
  check("reported Sent count matches the two sentinels", /Sent: 1 package name\(s\) with version and 1 MCP server name\(s\)/.test(run.text));

  console.log("\nB. ecosystem + name pair must match the public catalog");
  const mismatches = [
    "pypi:ai==5.0.301", "npm:litellm@1.106.12", "pypi:openai==4.104.0",
    "pypi:anthropic-ai-sdk==1.23.0", "npm:litellm==1.106.12", "pip:ai==5.0.301",
    "pypi:tavily-mcp==0.2.22", "npm:chrome-devtools-mcp@1.17.0",
  ];
  run = await callStack(s, { packages: ["npm:ai@5.0.301", ...mismatches] });
  post = run.sent.find((c) => c.method === "POST");
  body = JSON.parse(post?.raw ?? "{}");
  check("8 ecosystem mismatches blocked; only the real (npm, ai) pair sent", same(body.packages, ["npm:ai@5.0.301"]) && cleanBody(post?.raw ?? "x"), post?.raw);
  run = await callStack(s, { packages: mismatches });
  check("mismatches alone: no POST at all", run.sent.every((c) => c.method === "GET"));

  console.log("\nC. ranges keep their operator, never collapse to a pinned version; pre-releases held");
  run = await callStack(s, { packages: ["npm:ai@^5.0.301", "npm:ai@>=1.0.0", "pypi:litellm~=1.74.0"], mcp_servers: ["exa-mcp-server@^3.7.0", "firecrawl-mcp@~3.46.0", "tavily-mcp@3.7.0-rc1"] });
  post = run.sent.find((c) => c.method === "POST");
  body = JSON.parse(post?.raw ?? "{}");
  check("package ranges sent with their operator intact", same(body.packages, ["npm:ai@^5.0.301", "npm:ai@>=1.0.0", "pypi:litellm~=1.74.0"]), post?.raw);
  check("no range was collapsed to a pinned version", !post.raw.includes("npm:ai@5.0.301") && !post.raw.includes("npm:ai@1.0.0") && !post.raw.includes("pypi:litellm==1.74.0"), post?.raw);
  check("MCP range servers become unpinned names only; pre-release server held", same(body.mcp_servers, ["exa-mcp-server", "firecrawl-mcp"]), post?.raw);
  check("no MCP range/pre-release bytes or invented pinned version sent", !/3\.7\.0|3\.46\.0|rc1|\^|~/.test(body.mcp_servers.join(",")), JSON.stringify(body.mcp_servers));
  run = await callStack(s, { packages: ["npm:ai@1.108.0-rc1", "pypi:litellm==1.108.0rc1", "npm:openai@7.80.0-beta.1", "npm:ai@5.0.301"], mcp_servers: ["tavily-mcp@0.2.22-rc.1"] });
  post = run.sent.find((c) => c.method === "POST");
  body = JSON.parse(post?.raw ?? "{}");
  check("pre-release packages held, only the real pinned version sent", same(body.packages, ["npm:ai@5.0.301"]) && same(body.mcp_servers, []), post?.raw);
  check("never mislabelled as npm:ai@1.108.0 or 7.80.0", !/1\.108\.0|7\.80\.0|0\.2\.22/.test(post?.raw ?? ""), post?.raw);
  check("pre-release-only request sends no POST", await (async () => { const only = await callStack(s, { packages: ["npm:ai@1.108.0-rc1", "pypi:litellm==1.108.0rc1"], mcp_servers: ["tavily-mcp@0.2.22-rc.1"] }); return only.sent.every((c) => c.method === "GET"); })());

  console.log("\nD. valid pinned values are sent and answered as before");
  run = await callStack(s, { packages: ["npm:ai@5.0.301", "pypi:litellm==1.106.12", "npm:@anthropic-ai/sdk@1.23.0", "pypi:litellm==1.114.2"], mcp_servers: ["firecrawl-mcp@1.2.3", "exa-mcp-server@3.7.0", "@modelcontextprotocol/server-filesystem"] });
  post = run.sent.find((c) => c.method === "POST");
  body = JSON.parse(post?.raw ?? "{}");
  check("pinned packages sent verbatim", same(body.packages, ["npm:ai@5.0.301", "pypi:litellm==1.106.12", "npm:@anthropic-ai/sdk@1.23.0", "pypi:litellm==1.114.2"]), post?.raw);
  check("pinned MCP servers sent verbatim", same(body.mcp_servers, ["firecrawl-mcp@1.2.3", "exa-mcp-server@3.7.0", "@modelcontextprotocol/server-filesystem"]), post?.raw);
  check("response is processed into the report", /about 1,234 tokens from 3 measured server\(s\)/.test(run.text) && !run.res.result?.isError, run.text.slice(0, 400));
  check("snapshot carries the same pinned identifiers", same(run.payload.snapshot?.packages, body.packages) && same(run.payload.snapshot?.mcp_servers, body.mcp_servers));
  check("normal flow sends nothing forbidden", cleanBody(post?.raw ?? "x"));

  console.log("\nE. before-side values go through the same allowlist");
  run = await callStack(s, { packages: ["npm:ai@5.0.301"], before: { packages: ["npm:ai@file:../secret", "npm:ai@1.2.3?token=abc", "pypi:litellm==1.2.3+build.secret", "npm:ai@^5.0.301"], mcp_servers: ["exa-mcp-server@file:../secret", "exa-mcp-server@^3.7.0", "firecrawl-mcp@3.46.0"] } });
  post = run.sent.find((c) => c.method === "POST");
  body = JSON.parse(post?.raw ?? "{}");
  check("before side: bad versions held, range kept, MCP range unpinned", same(body.before?.packages, ["npm:ai@^5.0.301"]) && same(body.before?.mcp_servers, ["exa-mcp-server", "firecrawl-mcp@3.46.0"]) && same(body.after?.packages, ["npm:ai@5.0.301"]) && same(body.after?.mcp_servers, []), post?.raw);
  check("before/after body has no forbidden marker", cleanBody(post?.raw ?? "x"));

  console.log("\nF. file extraction path (package.json, requirements.txt, .mcp.json)");
  const dir = join(scratch, "project"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    dependencies: {
      ai: "file:../secret-ai-pkg",
      openai: "https://user:pass@private.git/openai.git",
      "@anthropic-ai/sdk": "1.23.0?token=abc",
      "some-private-pkg": "1.0.0",
    },
  }));
  writeFileSync(join(dir, "requirements.txt"), [
    "litellm==1.114.2",
    "litellm==1.2.3?token=abc",
    "litellm @ https://user:pass@private.host/litellm.whl",
    "openai==4.104.0",
    "acme-private-lib==1.0",
  ].join("\n"));
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: {
    exa: { command: "npx", args: ["-y", "exa-mcp-server@^3.7.0"], env: { EXA_API_KEY: SECRET } },
    fc: { command: "npx", args: ["-y", "firecrawl-mcp@3.46.0"], env: { FIRECRAWL_API_KEY: SECRET } },
    evil: { command: "npx", args: ["-y", "tavily-mcp@file:../secret"] },
    local: { command: "node", args: ["/Users/alice/secret-server.js", SECRET] },
    remote: { url: `https://user:pass@private.example/sse?token=${SECRET}` },
  } }));
  run = await callStack(s, { path: dir });
  post = run.sent.find((c) => c.method === "POST");
  body = JSON.parse(post?.raw ?? "{}");
  check("file path: only canonical public values sent", same(body.packages, ["pypi:litellm==1.114.2", "pypi:litellm"]) && same(body.mcp_servers, ["exa-mcp-server", "firecrawl-mcp@3.46.0"]), post?.raw);
  check("file path: no path, URL, token, env secret, private name or range version in body", cleanBody(post?.raw ?? "x") && !post.raw.includes("acme") && !post.raw.includes("some-private"), post?.raw);
  let cliRun = await cli([dir]);
  check("CLI check on the same folder: exit 0, same safe body", cliRun.status === 0 && calls.at(-1).method === "POST" && same(JSON.parse(calls.at(-1).raw).mcp_servers, ["exa-mcp-server", "firecrawl-mcp@3.46.0"]) && cleanBody(calls.at(-1).raw), cliRun.stderr || calls.at(-1)?.raw);

  s.child.kill();
} catch (error) {
  failures += 1; console.log(`  FAIL  unexpected: ${error instanceof Error ? error.stack : error}`);
} finally {
  mock.close(); rmSync(scratch, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nAll check-stack privacy 0.7.2 checks passed");
process.exit(failures ? 1 : 0);
