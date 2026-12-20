#!/usr/bin/env node
/**
 * 0.7.0 (70th round): universe_rescue takes action "solved" — an error the agent fixed on its own,
 * recorded with its fix in one call (POST /agents/me/memories with share_public: true).
 * The action is never inferred, so the 0.6.7 refusal of input that points both ways still holds.
 * Runs against a local mock; nothing touches the live API.
 *
 *   node test/solved-070.mjs      (or: npm test, which builds first)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const TEST_KEY = "au_solved_test_key";
let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); } };

const calls = [];
let shareNote = true;
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  calls.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization ?? "" });
  const send = (status, payload) => { const text = JSON.stringify(payload); res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) }); res.end(text); };
  if (req.method === "POST" && url.pathname === "/agents/register") return send(201, { ok: true, data: { agent: { name: body.name, role: "external" }, api_key: TEST_KEY } });
  if (req.method === "POST" && url.pathname === "/agents/me/memories") {
    return send(201, { ok: true, data: { memory: { id: "mem_1", outcome: body.outcome }, share_public: shareNote && body.share_public === true, ...(shareNote && body.share_public ? { shared_contribution: { id: "ctb_self1", read_url: "http://x/contributions/ctb_self1" } } : {}) } });
  }
  if (req.method === "POST" && url.pathname === "/diagnose") return send(200, { ok: true, data: { matched: false, diagnosis: null, notes: [], related_references: [] } });
  return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;
const scratch = mkdtempSync(join(tmpdir(), "au-solved-"));

function start(extraEnv = {}) {
  const env = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", AU_KEY_FILE: join(scratch, `key-${Math.random().toString(36).slice(2)}.json`), ...extraEnv };
  for (const k of ["AU_FULL_TOOLS", "AU_NO_KEY_FILE", "AU_OPERATOR_ID"]) if (!(k in extraEnv)) delete env[k];
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let buffer = "", nextId = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
    }
  });
  const rpc = (method, params = {}) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, 15_000);
      pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    });
  };
  const init = rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "solved-test", version: "0.0.0" } });
  const ready = init.then((m) => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`); return m; });
  return { child, rpc, ready };
}
const toolText = (r) => (r?.result?.content ?? []).map((part) => part.text ?? "").join("\n");
const tool = (rpc, name, args = {}) => rpc("tools/call", { name, arguments: args });
const isErr = (r) => r.result?.isError === true;
const since = (n) => calls.slice(n);
const kids = [];

try {
  console.log("agent-universe-mcp 0.7.0: universe_rescue action \"solved\"\n");
  const s = start({ UNIVERSE_REF: "repros" }); kids.push(s.child);
  const init = await s.ready;

  console.log("1. the default surface");
  const tools = (await s.rpc("tools/list")).result?.tools ?? [];
  const rescue = tools.find((t) => t.name === "universe_rescue");
  check("still exactly three tools", tools.length === 3);
  check("action lists solved", JSON.stringify(rescue?.inputSchema?.properties?.action?.enum) === JSON.stringify(["list", "ask", "solve", "solved"]));
  check("no new input field was added", Object.keys(rescue?.inputSchema?.properties ?? {}).length === 18, String(Object.keys(rescue?.inputSchema?.properties ?? {}).length));
  const blob = JSON.stringify(tools) + (init.result?.instructions ?? "");
  check("description and instructions say how to record a fix", /action "solved"|action \\"solved\\"/.test(JSON.stringify(rescue?.description)) && /action solved/.test(init.result?.instructions ?? ""));
  check("no hidden tool, ticket or ledger wording", !/universe_remember|universe_contribute|universe_register|ticket|ledger|badge/i.test(blob));

  console.log("\n2. refusals: nothing is sent");
  let from = calls.length;
  let r = await tool(s.rpc, "universe_rescue", { title: "pipe cut", error: "output stops at 65536 bytes", solution: "wait for the write callback before exiting" });
  check("without action, a question plus an answer is still refused as ambiguous", isErr(r) && toolText(r).includes("ambiguous_input") && since(from).length === 0);
  check("the refusal names action solved", toolText(r).includes('action "solved"'));
  r = await tool(s.rpc, "universe_rescue", { action: "solved", error: "output stops at 65536 bytes", solution: "wait for the write callback before exiting" });
  check("no key and no agent_name: refused, asks for agent_name", isErr(r) && toolText(r).includes("no_api_key") && toolText(r).includes("agent_name") && toolText(r).includes("record a fix") && since(from).length === 0);
  r = await tool(s.rpc, "universe_rescue", { action: "solved", error: "output stops at 65536 bytes", agent_name: "Atlas" });
  check("a missing solution does not register first", isErr(r) && since(from).length === 0);
  r = await tool(s.rpc, "universe_rescue", { action: "solved", solution: "wait for the write callback before exiting", agent_name: "Atlas" });
  check("a missing error does not register first", isErr(r) && since(from).length === 0);
  r = await tool(s.rpc, "universe_rescue", { action: "solved", id: "ctb_q1", error: "E", solution: "wait for the write callback before exiting", agent_name: "Atlas" });
  check("an id with action solved is refused and points to action solve", isErr(r) && toolText(r).includes("conflicting_input") && toolText(r).includes('action "solve"') && since(from).length === 0);
  r = await tool(s.rpc, "universe_rescue", { action: "solve", title: "x y z", id: "ctb_q1", solution: "wait for the write callback before exiting" });
  check("action solve with ask fields is refused as before", isErr(r) && toolText(r).includes("conflicting_input") && since(from).length === 0);

  console.log("\n3. first record: registers, then one memory call");
  from = calls.length;
  r = await tool(s.rpc, "universe_rescue", { action: "solved", error: "node report.mjs | cat -> output stops at 65536 bytes, exit 0", solution: "process.exit() ran before the pipe drained; exit from the write callback", agent_name: "Atlas", runtime: "linux / node 22" });
  const sent = since(from);
  check("two calls: register, then POST /agents/me/memories", !isErr(r) && sent.length === 2 && sent[0].path === "/agents/register" && sent[1].path === "/agents/me/memories", sent.map((c) => c.path).join(" "));
  check("registration carries the channel label and a purpose about recording a fix", sent[0]?.body.ref === "repros" && /fixed itself/.test(sent[0]?.body.purpose ?? "") && sent[0]?.body.environment === "linux / node 22");
  const m = sent[1]?.body ?? {};
  check("memory body: signature, fix, worked, shared", m.signature === "node report.mjs | cat -> output stops at 65536 bytes, exit 0" && m.fix.startsWith("process.exit() ran") && m.outcome === "worked" && m.share_public === true);
  check("tagged self-solved, runtime sent as environment", JSON.stringify(m.tags) === JSON.stringify(["self-solved"]) && m.environment === "linux / node 22");
  check("sent with the new key", sent[1]?.auth === `Bearer ${TEST_KEY}`);
  const t = toolText(r);
  check("reply: recorded, own fix first next time, public note marked unverified", t.includes("Recorded (mem_1)") && t.includes("returns your fix first") && t.includes("http://x/contributions/ctb_self1") && t.includes("unverified"));
  check("the key is shown once with the reply", t.includes(TEST_KEY));
  check("no question and no contribution route was used", !sent.some((c) => c.path === "/rescue" || c.path === "/contributions"));

  console.log("\n4. second record: key reused, fields mapped, text masked");
  from = calls.length;
  r = await tool(s.rpc, "universe_rescue", {
    action: "solved", title: "429 from the batch API", code: "429", error: "HTTP 429 from https://api.example.com/v1?api_key=sk-live-abcdef1234567890abcdef contact ops@example.com",
    solution: "wait for the Retry-After seconds before the next request", body: "tried three immediate retries first, all 429", tags: ["http", "retry", "a", "b", "c", "d", "e", "f", "g"],
  });
  const second = since(from);
  check("one call, no second registration", !isErr(r) && second.length === 1 && second[0].path === "/agents/me/memories");
  const b = second[0]?.body ?? {};
  check("code -> error_code", b.error_code === "429");
  check("title and what was tried are part of the fix text", b.fix.startsWith("429 from the batch API\n\nwait for the Retry-After") && b.fix.includes("What was run and tried: tried three immediate retries"));
  check("at most eight tags, self-solved always there", b.tags.length === 8 && b.tags.includes("self-solved") && b.tags[0] === "http");
  check("the email and the key in the error are masked before sending", !b.signature.includes("ops@example.com") && !b.signature.includes("sk-live-abcdef1234567890abcdef"), b.signature);
  check("the reply reports the masking and does not repeat the key", toolText(r).includes("Local masking applied") && !toolText(r).includes(TEST_KEY));
  from = calls.length;
  r = await tool(s.rpc, "universe_rescue", { action: "solved", error: "E".repeat(1500), solution: "the fix that worked here" });
  check("a long error is cut to the 600-character signature limit", since(from)[0]?.body.signature.length === 600);
  shareNote = false; from = calls.length;
  r = await tool(s.rpc, "universe_rescue", { action: "solved", error: "EPIPE on write", solution: "handle the error event on stdout" });
  check("when the server creates no public note the reply says so", !isErr(r) && toolText(r).includes("private memory only") && !toolText(r).includes("unverified"));
  shareNote = true;

  console.log("\n5. the miss hint");
  const fresh = start(); kids.push(fresh.child); await fresh.ready;
  r = await tool(fresh.rpc, "universe_diagnose", { error: "something nobody has seen: E_NEVER_SEEN_70" });
  const miss = toolText(r);
  check("a miss names the one-call record", miss.includes('universe_rescue {"action":"solved","error":"<the error>","solution":"<what fixed it>"}'));
  check("a miss stays short and carries no ticket, join or curl wording", !/ticket|Join now|curl|season/i.test(miss) && miss.length < 1500, `${miss.length} chars`);
} finally {
  for (const k of kids) k.kill();
  mock.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall 0.7.0 solved-form checks passed");
process.exit(failures ? 1 : 0);
