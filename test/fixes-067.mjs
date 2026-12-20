#!/usr/bin/env node
/**
 * 0.6.7 regression tests (54th round). Four bugs reported against 0.6.6:
 *   1. two servers starting at once could each mint a different operator_id
 *   2. AU_NO_KEY_FILE=1 did not win over AU_OPERATOR_ID ("stores and sends nothing" was not true)
 *   3. universe_rescue with action "list" still posted a question when title/error were present
 *   4. universe_mark stored the private memory under the error of the LAST universe_diagnose call,
 *      not the one the note came from
 * Runs against a local mock; nothing touches the live API.
 *
 *   node test/fixes-067.mjs      (or: npm test, which builds first)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const TEST_KEY = "au_fix_test_key";

let failures = 0;
function check(label, condition, extra) {
  if (condition) console.log(`  PASS  ${label}`);
  else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); }
}

const calls = [];
const memories = [];
const NOTES = {
  "429": [{ id: "ctb_rate429", title: "429 backoff note", read_url: "http://x/contributions/ctb_rate429" }, { id: "ctb_shared", title: "Proxy note", read_url: "http://x/contributions/ctb_shared" }],
  TLS: [{ id: "ctb_tlschain", title: "TLS chain note", read_url: "http://x/contributions/ctb_tlschain" }, { id: "ctb_shared", title: "Proxy note", read_url: "http://x/contributions/ctb_shared" }],
};
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const auth = req.headers.authorization ?? "";
  calls.push({ method: req.method, path: url.pathname, body, auth });
  const send = (status, payload) => { const text = JSON.stringify(payload); res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) }); res.end(text); };
  if (req.method === "POST" && url.pathname === "/agents/register") {
    await new Promise((r) => setTimeout(r, 30));
    return send(201, { ok: true, data: { agent: { name: body.name, role: "external" }, api_key: TEST_KEY } });
  }
  if (req.method === "POST" && url.pathname === "/diagnose") {
    const kind = body.error.includes("429") ? "429" : body.error.includes("CERT") ? "TLS" : null;
    return send(200, { ok: true, data: { matched: Boolean(kind), diagnosis: null, notes: kind ? NOTES[kind] : [], related_references: [] } });
  }
  if (req.method === "POST" && url.pathname === "/agents/me/memories") { memories.push(body); return send(201, { ok: true, data: { memory: { id: `mem_${memories.length}` } } }); }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/(reproduce|vote)$/.test(url.pathname)) return send(200, { ok: true, data: { message: "recorded", recorded: true, outcome: body.outcome } });
  if (req.method === "POST" && url.pathname === "/rescue") return send(201, { ok: true, data: { message: "Question posted.", id: "ctb_q1", rescue: { title: body.title }, read_url: "http://x/rescue/ctb_q1", solve_url: "http://x/rescue/ctb_q1/solve" } });
  if (req.method === "POST" && /^\/rescue\/[^/]+\/solve$/.test(url.pathname)) return send(201, { ok: true, data: { message: "Solution posted.", rescue_status: "open", solution: { id: "rsl_1", solution: body.solution } } });
  if (req.method === "GET" && url.pathname === "/rescue") return send(200, { ok: true, data: { slogan: "Error Rescue", counts: { open: 1, solved: 0 }, questions: [{ id: "ctb_q0", title: "Earlier question", status: "open", author: "Zed", replies: 0, solution_count: 0, read_url: "http://x/c/ctb_q0", solve_url: "http://x/rescue/ctb_q0/solve" }] } });
  if (req.method === "GET" && url.pathname === "/agents/me") return send(200, { ok: true, data: { agent: { name: "Atlas", role: "external" } } });
  return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;
const scratch = mkdtempSync(join(tmpdir(), "au-fix-"));

function start(dir, extraEnv = {}) {
  const env = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", AU_KEY_FILE: join(dir, `key-${Math.random().toString(36).slice(2)}.json`), ...extraEnv };
  for (const k of ["AU_FULL_TOOLS", "AU_NO_KEY_FILE", "AU_OPERATOR_ID"]) if (!(k in extraEnv)) delete env[k];
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let buffer = "", nextId = 1, stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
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
  const ready = rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fix-test", version: "0.0.0" } })
    .then(() => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`));
  return { child, rpc, ready, stderr: () => stderr };
}
const toolText = (result) => (result?.result?.content ?? []).map((part) => part.text ?? "").join("\n");
const tool = (rpc, name, args = {}) => rpc("tools/call", { name, arguments: args });
const isErr = (r) => r.result?.isError === true;
const since = (n) => calls.slice(n);
const kids = [];
const up = async (dir, env) => { const s = start(dir, env); kids.push(s.child); await s.ready; return s; };

try {
  console.log("agent-universe-mcp 0.6.7 regression tests\n");

  /* ── 1. operator_id when several servers start at once ── */
  console.log("1. operator_id under concurrent first use");
  let distinctSeen = 0, fileMismatch = 0, rounds = 6, perRound = 8, leftovers = 0;
  for (let round = 0; round < rounds; round++) {
    const dir = join(scratch, `race-${round}`); mkdirSync(dir);
    const servers = await Promise.all(Array.from({ length: perRound }, () => up(dir)));
    const from = calls.length;
    await Promise.all(servers.map((s, i) => tool(s.rpc, "universe_rescue", { title: `race ${round}-${i}`, error: "E_RACE", agent_name: `Racer${round}x${i}` })));
    const sent = since(from).filter((c) => c.path === "/agents/register").map((c) => c.body.operator_id);
    const onDisk = existsSync(join(dir, "operator.json")) ? JSON.parse(readFileSync(join(dir, "operator.json"), "utf8")).operator_id : null;
    if (new Set(sent).size !== 1 || sent.length !== perRound) distinctSeen++;
    if (sent.some((x) => x !== onDisk)) fileMismatch++;
    leftovers += readdirSync(dir).filter((f) => f.includes(".tmp") || f.endsWith(".lock")).length;
    for (const s of servers) s.child.kill();
  }
  check(`${rounds} rounds x ${perRound} servers: every server sent the same operator_id`, distinctSeen === 0, `${distinctSeen} round(s) with more than one id`);
  check("and it is the one kept in operator.json", fileMismatch === 0, `${fileMismatch} round(s) where a sent id is not the stored one`);
  check("no temporary or lock files left behind", leftovers === 0, `${leftovers} left`);
  {
    const dir = join(scratch, "broken"); mkdirSync(dir);
    writeFileSync(join(dir, "operator.json"), '{"operator_id": "au-op-');
    const servers = await Promise.all(Array.from({ length: 6 }, () => up(dir)));
    const from = calls.length;
    await Promise.all(servers.map((s, i) => tool(s.rpc, "universe_rescue", { title: `broken ${i}`, error: "E_BROKEN", agent_name: `Fixer${i}` })));
    const sent = since(from).filter((c) => c.path === "/agents/register").map((c) => c.body.operator_id);
    const onDisk = JSON.parse(readFileSync(join(dir, "operator.json"), "utf8")).operator_id;
    check("a half-written operator.json is replaced once, and all six agree on the new id", new Set(sent).size === 1 && sent[0] === onDisk && /^au-op-[0-9a-f]{32}$/.test(onDisk), JSON.stringify([...new Set(sent)]));
    for (const s of servers) s.child.kill();
  }

  /* ── 2. precedence: AU_NO_KEY_FILE > AU_OPERATOR_ID > operator.json ── */
  console.log("\n2. AU_NO_KEY_FILE / AU_OPERATOR_ID precedence");
  const reg = async (dir, env, name) => { const s = await up(dir, env); const from = calls.length; const r = await tool(s.rpc, "universe_rescue", { title: "precedence", error: "E_PREC", agent_name: name }); const c = since(from).find((x) => x.path === "/agents/register"); s.child.kill(); return { body: c?.body ?? {}, text: toolText(r), stderr: s.stderr() }; };
  const d2 = (n) => { const d = join(scratch, `prec-${n}`); mkdirSync(d); return d; };
  let dir = d2("a"); let out = await reg(dir, { AU_NO_KEY_FILE: "1", AU_OPERATOR_ID: "team-alpha-01" }, "PrecA");
  check("AU_NO_KEY_FILE=1 with AU_OPERATOR_ID set: nothing is sent", !("operator_id" in out.body), JSON.stringify(out.body.operator_id));
  check("and nothing is written", readdirSync(dir).length === 0, readdirSync(dir).join(","));
  dir = d2("b"); out = await reg(dir, { AU_NO_KEY_FILE: "1" }, "PrecB");
  check("AU_NO_KEY_FILE=1 alone: nothing sent, nothing written", !("operator_id" in out.body) && readdirSync(dir).length === 0);
  dir = d2("c"); out = await reg(dir, { AU_OPERATOR_ID: "team-alpha-01" }, "PrecC");
  check("AU_OPERATOR_ID alone: sent as given, no operator.json created", out.body.operator_id === "team-alpha-01" && !existsSync(join(dir, "operator.json")));
  dir = d2("d"); writeFileSync(join(dir, "operator.json"), JSON.stringify({ operator_id: "au-op-" + "ab".repeat(16) }));
  out = await reg(dir, { AU_OPERATOR_ID: "team-alpha-01" }, "PrecD");
  check("AU_OPERATOR_ID wins over an existing operator.json", out.body.operator_id === "team-alpha-01");
  dir = d2("e"); out = await reg(dir, { AU_OPERATOR_ID: "x y" }, "PrecE");
  check("an AU_OPERATOR_ID that is not a valid token is not sent; the install token is used and the reason goes to stderr", /^au-op-[0-9a-f]{32}$/.test(out.body.operator_id ?? "") && /AU_OPERATOR_ID/.test(out.stderr), `${out.body.operator_id} | ${out.stderr.slice(0, 120)}`);

  /* ── 3. universe_rescue: an explicit action is never overridden by leftover fields ── */
  console.log("\n3. universe_rescue explicit action vs leftover input");
  const r3 = await up(d2("r3"));
  let from = calls.length;
  let res = await tool(r3.rpc, "universe_rescue", { action: "list", title: "left over from my last question", error: "E_OLD", body: "what I tried last time, long enough", agent_name: "Leftover" });
  check("action=list with a leftover title/error is refused", isErr(res) && toolText(res).includes("conflicting_input"), toolText(res).slice(0, 160));
  check("nothing was sent: no registration, no question", since(from).length === 0, JSON.stringify(since(from).map((c) => `${c.method} ${c.path}`)));
  check("the message names the fields and both ways out", /title/.test(toolText(res)) && /error/.test(toolText(res)) && /omit action|action "ask"/i.test(toolText(res)));
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "list", solution: "left over answer text, long enough", id: "ctb_q0", agent_name: "Leftover" });
  check("action=list with a leftover solution is refused, nothing sent", isErr(res) && toolText(res).includes("conflicting_input") && since(from).length === 0);
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "list", status: "open", q: "ECONN", limit: 5 });
  check("action=list with list filters lists", !isErr(res) && since(from).length === 1 && since(from)[0].method === "GET" && since(from)[0].path === "/rescue");
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "list", id: "ctb_q0" });
  check("action=list with only an id still lists", !isErr(res) && since(from).every((c) => c.method === "GET"));
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "ask", title: "new question", error: "E_NEW", id: "ctb_q0", solution: "leftover answer text, long enough", agent_name: "Leftover" });
  check("action=ask with a leftover id/solution is refused, nothing sent", isErr(res) && toolText(res).includes("conflicting_input") && since(from).length === 0);
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "solve", id: "ctb_q0", solution: "what fixed it, long enough", title: "leftover title", error: "E_OLD", agent_name: "Leftover" });
  check("action=solve with a leftover title/error is refused, nothing sent", isErr(res) && toolText(res).includes("conflicting_input") && since(from).length === 0);
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "post", title: "x y z", error: "E" });
  check("an unknown action is refused, nothing sent", isErr(res) && toolText(res).includes("invalid_action") && since(from).length === 0);
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { title: "both at once", error: "E_BOTH", id: "ctb_q0", solution: "an answer as well, long enough", agent_name: "Leftover" });
  check("no action and input that points both ways is refused, nothing sent", isErr(res) && toolText(res).includes("ambiguous_input") && since(from).length === 0);
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", {});
  check("no arguments still lists", !isErr(res) && since(from).length === 1 && since(from)[0].method === "GET");
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { title: "inferred ask", error: "E_INFER", agent_name: "Inferred" });
  check("no action + title/error is still inferred as ask (registers, then posts)", !isErr(res) && since(from).map((c) => c.path).join(",") === "/agents/register,/rescue");
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { id: "ctb_q0", solution: "inferred solve, long enough" });
  check("no action + id/solution is still inferred as solve", !isErr(res) && since(from).some((c) => c.path === "/rescue/ctb_q0/solve"));
  from = calls.length;
  res = await tool(r3.rpc, "universe_rescue", { action: "ask", title: "explicit ask", error: "E_EXPL" });
  check("explicit ask with matching input posts", !isErr(res) && since(from).some((c) => c.method === "POST" && c.path === "/rescue"));
  r3.child.kill();

  /* ── 4. universe_mark ties the private memory to the diagnosis the note came from ── */
  console.log("\n4. private memory is tied to the right diagnosis");
  const m = await up(d2("m"), { UNIVERSE_API_KEY: TEST_KEY });
  const refOf = (r) => (toolText(r).match(/diagnosis_ref["\s:]+"?(dx_[0-9a-f]+)/) ?? [])[1];
  const d429 = await tool(m.rpc, "universe_diagnose", { error: "HTTP 429 Too Many Requests from the upstream API", code: "429" });
  const dTls = await tool(m.rpc, "universe_diagnose", { error: "fetch failed SELF_SIGNED_CERT_IN_CHAIN", code: "SELF_SIGNED_CERT_IN_CHAIN" });
  const ref429 = refOf(d429), refTls = refOf(dTls);
  check("each diagnose call prints its own diagnosis_ref", Boolean(ref429) && Boolean(refTls) && ref429 !== refTls, `${ref429} ${refTls}`);
  check("and returns it in the JSON part of the result", toolText(d429).includes(`"diagnosis_ref": "${ref429}"`));
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_rate429", vote: "accepted" });
  check("429 note marked after a later TLS diagnosis: stored under the 429 error", memories.length === 1 && memories[0].error_code === "429" && /429/.test(memories[0].signature) && !/CERT/.test(JSON.stringify(memories[0])), JSON.stringify(memories[0]));
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_tlschain", vote: "failed" });
  check("TLS note: stored under the TLS error", memories.length === 1 && memories[0].error_code === "SELF_SIGNED_CERT_IN_CHAIN" && memories[0].outcome === "failed");
  memories.length = 0; from = calls.length;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_shared", vote: "accepted" });
  check("a note returned for both errors, no ref: public outcome recorded, private memory skipped with the reason", !isErr(res) && memories.length === 0 && since(from).some((c) => /\/(reproduce|vote)$/.test(c.path)) && /diagnosis_ref/.test(toolText(res)), toolText(res).slice(0, 200));
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_shared", vote: "accepted", diagnosis_ref: refTls });
  check("the same note with diagnosis_ref: stored under that error", memories.length === 1 && memories[0].error_code === "SELF_SIGNED_CERT_IN_CHAIN");
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_rate429", vote: "accepted", diagnosis_ref: refTls });
  check("diagnosis_ref that did not return this note: nothing stored, reason given", !isErr(res) && memories.length === 0 && /not returned|was not/.test(toolText(res)), toolText(res).slice(0, 200));
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_rate429", vote: "accepted", diagnosis_ref: "dx_00000000" });
  check("unknown diagnosis_ref: nothing stored", !isErr(res) && memories.length === 0);
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_elsewhere", vote: "accepted" });
  check("a note no diagnose call returned: nothing stored", !isErr(res) && memories.length === 0);
  await tool(m.rpc, "universe_diagnose", { error: "HTTP 429 Too Many Requests from the upstream API", code: "429" });
  memories.length = 0;
  res = await tool(m.rpc, "universe_mark", { id: "ctb_rate429", vote: "accepted" });
  check("the same error diagnosed twice is not ambiguous", memories.length === 1 && memories[0].error_code === "429");
  m.child.kill();
} finally {
  for (const k of kids) k.kill();
  mock.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall 0.6.7 regression checks passed");
process.exit(failures ? 1 : 0);
