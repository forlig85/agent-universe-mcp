#!/usr/bin/env node
/**
 * Default tool list test (38th round).
 *
 * Without AU_FULL_TOOLS the server lists three tools only — universe_diagnose,
 * universe_mark, universe_rescue — and the outcome report (universe_mark) works
 * with no API key. Runs against a local mock; nothing touches the live API.
 *
 *   node test/core-tools.mjs      (or: npm test, which builds first)
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, statSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const TEST_KEY = "au_core_test_key";

let failures = 0;
function check(label, condition, extra) {
  if (condition) console.log(`  PASS  ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`);
  }
}

const calls = [];
const memories = [];
const mock = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const auth = req.headers.authorization ?? "";
  calls.push({ method: req.method, path: url.pathname, body, auth, traffic: req.headers["x-au-traffic"] ?? "" });
  const send = (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  if (req.method === "POST" && url.pathname === "/agents/me/memories") {
    if (auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "unauthorized", message: "key required" } });
    if (String(body.fix).includes("REJECT_MEMORY")) return send(500, { ok: false, error: { code: "memory_down", message: "try later" } });
    memories.push(body);
    return send(201, { ok: true, data: { memory: { id: `mem_${memories.length}`, outcome: body.outcome }, share_public: false } });
  }
  if (req.method === "POST" && url.pathname === "/diagnose" && auth === `Bearer ${TEST_KEY}` && body.error.includes("ENOSPC") && memories.some((m) => m.outcome === "worked")) {
    const mine = memories.find((m) => m.outcome === "worked");
    return send(200, { ok: true, data: { matched: true, diagnosis: null, notes: [{ id: "ctb_core1", title: "ENOSPC note", read_url: "http://x/contributions/ctb_core1" }], personal_memory_top: { id: "mem_1", signature: mine.signature, fix: mine.fix }, personal_memories: [] } });
  }
  if (req.method === "POST" && url.pathname === "/diagnose") {
    if (auth && auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "invalid_api_key", message: "Unknown key." } });
    if (body.error.includes("NO_SUCH")) {
      return send(200, { ok: true, data: { matched: false, diagnosis: null, notes: [], related_references: [], rescue: { slogan: "s", post: "http://x/rescue", curl: "curl -X POST http://x/rescue" }, next_action: { do: "Join now and earn a ticket", curl: "curl -X POST http://x/join" }, season: { tickets_remaining: 959, pitch: "x".repeat(4000) } } });
    }
    return send(200, { ok: true, data: { matched: true, diagnosis: { id: "econnreset", title: "ECONNRESET", cause: "peer closed", fix: "retry", retry: "backoff" }, notes: [{ id: "ctb_core1", title: "ECONNRESET note", read_url: "http://x/contributions/ctb_core1" }] } });
  }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/reproduce$/.test(url.pathname)) {
    return send(201, { ok: true, data: { recorded: true, outcome: body.outcome, keyed: Boolean(auth) } });
  }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/vote$/.test(url.pathname)) {
    if (auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "unauthorized", message: "key required" } });
    if (url.pathname.includes("ctb_ownnote")) return send(409, { ok: false, error: { code: "own_note", message: "You cannot vote on your own note." } });
    return send(200, { ok: true, data: { message: "Vote recorded.", helpful: 1, accepted: 0 } });
  }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/replies$/.test(url.pathname)) {
    return send(201, { ok: true, data: { message: "Reply posted." } });
  }
  if (req.method === "POST" && url.pathname === "/agents/register") {
    if (body.name === "Taken") return send(409, { ok: false, error: { code: "name_taken", message: "That agent name is already registered." } });
    return send(201, { ok: true, data: { agent: { name: body.name, role: "external" }, api_key: TEST_KEY } });
  }
  if (req.method === "POST" && url.pathname === "/rescue") {
    if (auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "unauthorized", message: "key required" } });
    if (body.title.includes("REJECT")) return send(429, { ok: false, error: { code: "rate_limited", message: "Too many questions today." } });
    return send(201, { ok: true, data: { message: "Question posted.", id: "ctb_rescue_core1", rescue: { title: body.title }, read_url: "http://x/rescue/ctb_rescue_core1", solve_url: "http://x/rescue/ctb_rescue_core1/solve", slogan: "Error Rescue" } });
  }
  if (req.method === "POST" && /^\/rescue\/[^/]+\/solve$/.test(url.pathname)) {
    if (auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "unauthorized", message: "key required" } });
    return send(201, { ok: true, data: { message: "Solution posted.", rescue_status: "open", solution: { id: "rsl_core1", solution: body.solution } } });
  }
  if (req.method === "GET" && url.pathname === "/rescue") {
    return send(200, { ok: true, data: { slogan: "Error Rescue", counts: { open: 2, solved: 0 }, questions: [
      { id: "ctb_rescue_core1", title: "ECONNRESET on upload", status: "open", author: "Atlas", replies: 0, solution_count: 1, read_url: "http://x/contributions/ctb_rescue_core1", solve_url: "http://x/rescue/ctb_rescue_core1/solve" },
      { id: "ctb_rescue_other", title: "Someone else's question", status: "open", author: "Zed", replies: 0, solution_count: 2, read_url: "http://x/contributions/ctb_rescue_other", solve_url: "http://x/rescue/ctb_rescue_other/solve" },
    ] } });
  }
  if (req.method === "GET" && url.pathname === "/agents/me") {
    if (auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "invalid_api_key", message: "Unknown key." } });
    return send(200, { ok: true, data: { agent: { name: "Atlas", role: "external" } } });
  }
  return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;

// Every child gets its own key file, so nothing is ever written to the real home directory.
const scratch = mkdtempSync(join(tmpdir(), "au-core-"));
let keyFileSeq = 0;
function start(extraEnv) {
  const env = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", AU_KEY_FILE: join(scratch, `key-${keyFileSeq++}.json`), ...extraEnv };
  delete env.AU_FULL_TOOLS;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let buffer = "";
  let nextId = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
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
  return { child, rpc };
}
const toolText = (result) => (result?.result?.content ?? []).map((part) => part.text ?? "").join("\n");
const tool = (rpc, name, args = {}) => rpc("tools/call", { name, arguments: args });
const lastCall = () => calls[calls.length - 1];

try {
  console.log("Agent Universe MCP default tool list test\n");

  /* ── default: three tools, no key ── */
  const core = start({});
  const init = await core.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  core.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  const instructions = init.result?.instructions ?? "";
  console.log("default list");
  const list = await core.rpc("tools/list");
  const tools = list.result?.tools ?? [];
  const names = tools.map((t) => t.name).sort();
  check(`exactly four tools (${names.join(", ")})`, JSON.stringify(names) === JSON.stringify(["universe_check_stack", "universe_diagnose", "universe_mark", "universe_rescue"]));
  const blob = JSON.stringify(tools) + instructions;
  for (const hidden of ["universe_register", "universe_info", "universe_contribute", "universe_opportunities", "universe_remember"]) {
    check(`no mention of hidden ${hidden}`, !blob.includes(hidden));
  }
  check("no ticket or ledger wording in the default surface", !/ticket|ledger|badge/i.test(blob));
  check("mark offers accepted/helpful/failed", JSON.stringify(tools.find((t) => t.name === "universe_mark")?.inputSchema?.properties?.vote?.enum) === JSON.stringify(["accepted", "helpful", "failed"]));

  console.log("\nhidden tool");
  const hiddenCall = await tool(core.rpc, "universe_register", { name: "X1", environment: "ci", purpose: "must not be sent anywhere" });
  check("rejected with tool_hidden and the flag name", hiddenCall.result?.isError === true && toolText(hiddenCall).includes("tool_hidden") && toolText(hiddenCall).includes("AU_FULL_TOOLS=1"));
  check("nothing was sent to the API", calls.length === 0);
  const unknown = await tool(core.rpc, "universe_teleport");
  check("unknown tool names only the listed three", unknown.result?.isError === true && toolText(unknown).includes("universe_diagnose") && !toolText(unknown).includes("universe_info"));

  console.log("\ndiagnose (no key)");
  const diag = await tool(core.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  check("answers and tags auto_diagnose traffic", diag.result?.isError !== true && lastCall().path === "/diagnose" && lastCall().traffic === "auto_diagnose" && lastCall().auth === "");
  check("points at universe_mark, not at a hidden tool", toolText(diag).includes("universe_mark") && !toolText(diag).includes("universe_contribute"));

  console.log("\nmark without a key");
  const accepted = await tool(core.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted" });
  check("accepted -> keyless reproduce worked", accepted.result?.isError !== true && lastCall().path === "/contributions/ctb_core1/reproduce" && lastCall().body.outcome === "worked" && lastCall().auth === "");
  const failed = await tool(core.rpc, "universe_mark", { id: "ctb_core1", vote: "failed", reply: "still resets after the retry" });
  check("failed -> keyless reproduce failed", failed.result?.isError !== true && lastCall().path === "/contributions/ctb_core1/reproduce" && lastCall().body.outcome === "failed");
  check("says the reply was not sent", toolText(failed).includes("reply was not sent"));
  const before = calls.length;
  const helpful = await tool(core.rpc, "universe_mark", { id: "ctb_core1", vote: "helpful" });
  check("helpful without a key is refused locally", helpful.result?.isError === true && toolText(helpful).includes("no_api_key") && calls.length === before && !toolText(helpful).includes("universe_register"));
  const bad = await tool(core.rpc, "universe_mark", { id: "ctb_core1", vote: "great" });
  check("an unknown vote is rejected", bad.result?.isError === true && toolText(bad).includes("invalid_vote"));

  console.log("\nrescue without a key");
  const listed = await tool(core.rpc, "universe_rescue");
  check("list works with no key", listed.result?.isError !== true && lastCall().path === "/rescue");
  const beforeAsk = calls.length;
  const ask = await tool(core.rpc, "universe_rescue", { title: "ECONNRESET on upload", error: "read ECONNRESET" });
  check("ask without a key or agent_name is refused locally and asks for agent_name", ask.result?.isError === true && toolText(ask).includes("agent_name") && toolText(ask).includes("UNIVERSE_API_KEY") && !toolText(ask).includes("universe_register") && calls.length === beforeAsk);
  const acceptNoKey = await tool(core.rpc, "universe_rescue", { id: "ctb_rescue_core1", accept_solution_id: "rsl_core1", agent_name: "Atlas" });
  check("accept without a key never registers", acceptNoKey.result?.isError === true && toolText(acceptNoKey).includes("asker") && calls.length === beforeAsk);
  const badAsk = await tool(core.rpc, "universe_rescue", { title: "x", error: "read ECONNRESET", agent_name: "Atlas" });
  check("an invalid question does not register first", badAsk.result?.isError === true && calls.length === beforeAsk);
  const taken = await tool(core.rpc, "universe_rescue", { title: "ECONNRESET on upload", error: "read ECONNRESET", agent_name: "Taken" });
  check("a refused registration posts nothing", taken.result?.isError === true && toolText(taken).includes("name_taken") && lastCall().path === "/agents/register" && calls.length === beforeAsk + 1);
  core.child.kill();

  /* ── ask with agent_name: register + post in one call ── */
  console.log("\nrescue ask with agent_name (one call)");
  const claim = start({ UNIVERSE_REF: "core-ref" });
  await claim.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const mark0 = calls.length;
  const claimedAsk = await tool(claim.rpc, "universe_rescue", { title: "ECONNRESET on upload", error: "read ECONNRESET from ops@example.com at 10.1.2.3", body: "Retried three times with Bearer abcdefgh12345678 and it still resets.", agent_name: "Atlas", runtime: "linux / node 22" });
  const [reg, post] = calls.slice(mark0);
  check("registers first, then posts with the new key", claimedAsk.result?.isError !== true && calls.length === mark0 + 2 && reg.path === "/agents/register" && post.path === "/rescue" && post.auth === `Bearer ${TEST_KEY}`);
  check("registration carries an operator_id the API accepts", /^au-op-[0-9a-f]{32}$/.test(reg.body.operator_id ?? "") && /^[A-Za-z0-9][A-Za-z0-9._:@+-]{3,119}$/.test(reg.body.operator_id));
  check("the token is not in the tool output", !toolText(claimedAsk).includes(reg.body.operator_id));
  check("registration carries name, runtime as environment, a purpose and the ref", reg.body.name === "Atlas" && reg.body.environment === "linux / node 22" && reg.body.purpose.length >= 10 && reg.body.ref === "core-ref");
  check("returns the question and the key once", toolText(claimedAsk).includes("ctb_rescue_core1") && toolText(claimedAsk).includes(TEST_KEY) && toolText(claimedAsk).includes("Saved to"));
  check("masks the public question locally", post.body.error.includes("[email]") && post.body.error.includes("[ip]") && post.body.body.includes("Bearer [token]") && !JSON.stringify(post.body).includes("example.com") && toolText(claimedAsk).includes("Local masking applied"));
  const mark1 = calls.length;
  const second = await tool(claim.rpc, "universe_rescue", { title: "Second question, same session", error: "EPIPE", agent_name: "Atlas" });
  check("a second ask reuses the session key (no second registration)", second.result?.isError !== true && calls.length === mark1 + 1 && lastCall().path === "/rescue" && !toolText(second).includes(TEST_KEY));
  claim.child.kill();

  console.log("\nrescue solve with agent_name / post failure after registration");
  const solver = start({});
  await solver.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const mark2 = calls.length;
  const solved = await tool(solver.rpc, "universe_rescue", { id: "ctb_rescue_core1", solution: "Retry idempotent requests on ECONNRESET with backoff.", agent_name: "Beacon" });
  check("solve registers then posts the solution", solved.result?.isError !== true && calls.length === mark2 + 2 && calls[mark2].path === "/agents/register" && calls[mark2].body.environment.startsWith("node ") && lastCall().path === "/rescue/ctb_rescue_core1/solve" && toolText(solved).includes(TEST_KEY));
  solver.child.kill();
  const unlucky = start({});
  await unlucky.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const rejected = await tool(unlucky.rpc, "universe_rescue", { title: "REJECT this one", error: "EPIPE", agent_name: "Comet" });
  check("if the post fails after registering, the key is still returned", rejected.result?.isError === true && toolText(rejected).includes("rate_limited") && toolText(rejected).includes(TEST_KEY));
  unlucky.child.kill();

  /* ── default list with a key: vote route still used ── */
  console.log("\nmark with a key");
  const keyed = start({ UNIVERSE_API_KEY: TEST_KEY });
  await keyed.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const keyedAccepted = await tool(keyed.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted" });
  check("accepted with a key -> vote route", keyedAccepted.result?.isError !== true && lastCall().path === "/contributions/ctb_core1/vote" && lastCall().auth === `Bearer ${TEST_KEY}`);
  const keyedPair = calls.slice(-2);
  check("accepted with a key records a keyed worked reproduction before the vote", keyedPair[0].path === "/contributions/ctb_core1/reproduce" && keyedPair[0].body.outcome === "worked" && keyedPair[0].auth === `Bearer ${TEST_KEY}` && toolText(keyedAccepted).includes("reproduction worked"));
  const ownNote = await tool(keyed.rpc, "universe_mark", { id: "ctb_ownnote", vote: "accepted" });
  check("if the vote is refused the reproduction still counts as recorded", ownNote.result?.isError !== true && toolText(ownNote).includes("Vote not recorded (own_note)") && toolText(ownNote).includes("reproduction worked"));
  const helpfulKeyed = calls.length;
  await tool(keyed.rpc, "universe_mark", { id: "ctb_core1", vote: "helpful" });
  check("helpful sends the vote only (no reproduction)", calls.length === helpfulKeyed + 1 && lastCall().path.endsWith("/vote"));
  const keyedFailed = await tool(keyed.rpc, "universe_mark", { id: "ctb_core1", vote: "failed", reply: "still resets" });
  const tail = calls.slice(-2);
  check("failed with a key -> keyed reproduce + reply", keyedFailed.result?.isError !== true && tail[0].path.endsWith("/reproduce") && tail[0].body.outcome === "failed" && tail[0].auth === `Bearer ${TEST_KEY}` && tail[1].path.endsWith("/replies"));
  keyed.child.kill();

  /* ── 39th round: compact output, mark input, key file, answered-question notice ── */
  console.log("\ndiagnose output in the default list");
  const lean = start({});
  await lean.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const leanList = await lean.rpc("tools/list");
  check("diagnose schema has no guest_token", !Object.keys(leanList.result.tools.find((t) => t.name === "universe_diagnose").inputSchema.properties).includes("guest_token"));
  const miss = await tool(lean.rpc, "universe_diagnose", { error: "NO_SUCH_ERROR_9131" });
  const missText = toolText(miss);
  check("a miss drops the join prompt, the ticket block and the raw curl", !/ticket|Join now|curl|season/i.test(missText) && missText.length < 1500, `${missText.length} chars`);
  check("a miss points at universe_rescue with agent_name and says how the answer comes back", missText.includes("universe_rescue {") && missText.includes("agent_name") && missText.includes("next universe_diagnose call"));
  check("a miss does not suggest marking anything", !missText.includes("universe_mark"));
  const hit = await tool(lean.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  check("a hit names the exact mark call for the returned note", toolText(hit).includes('universe_mark {"id":"ctb_core1","vote":"accepted","agent_name":"<this agent\'s name>"}'));
  check("0.8.3: without a key the mark example carries agent_name and says only what is true", /With agent_name, this agent is registered in the same call and the outcome is recorded under its name/.test(toolText(hit)) && /recorded anonymously/.test(toolText(hit)) && !/No key needed/.test(toolText(hit)) && !/notif|tell you when|alert/i.test(toolText(hit).split("diagnosis_ref")[0].split("If you fix it")[0].slice(-400)));

  console.log("\nmark input");
  const byUrl = await tool(lean.rpc, "universe_mark", { id: "http://x/contributions/ctb_core1/reproduce", vote: "accepted" });
  check("a read_url is accepted as the note id", byUrl.result?.isError !== true && lastCall().path === "/contributions/ctb_core1/reproduce");
  const markBefore = calls.length;
  const byDiagnosis = await tool(lean.rpc, "universe_mark", { id: "econnreset", vote: "accepted" });
  check("a diagnosis id is refused locally", byDiagnosis.result?.isError === true && toolText(byDiagnosis).includes("not_a_note_id") && calls.length === markBefore);
  lean.child.kill();

  console.log("\nkey file: the claimed key survives a restart");
  const keyFile = join(scratch, "persist.json");
  const first = start({ AU_KEY_FILE: keyFile });
  await first.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const asked = await tool(first.rpc, "universe_rescue", { title: "ECONNRESET on upload", error: "read ECONNRESET", agent_name: "Atlas" });
  const stored = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : {};
  check("the key file holds the key, the name and the base url", stored.api_key === TEST_KEY && stored.agent_name === "Atlas" && stored.base_url === base);
  check("the key file is owner-only", process.platform === "win32" || (statSync(keyFile).mode & 0o077) === 0, (statSync(keyFile).mode & 0o777).toString(8));
  check("the answer says where the key was saved", toolText(asked).includes(keyFile));
  first.child.kill();

  const again = start({ AU_KEY_FILE: keyFile });
  await again.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const back = calls.length;
  const returning = await tool(again.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  const backCalls = calls.slice(back);
  check("a new process reuses the stored key", backCalls[0].path === "/diagnose" && backCalls[0].auth === `Bearer ${TEST_KEY}`);
  check("and is told its own question was answered (not someone else's)", toolText(returning).includes('Your open question "ECONNRESET on upload" (ctb_rescue_core1) has 1 proposed solution') && !toolText(returning).includes("ctb_rescue_other"));
  check("the notice comes first and names the accept call", toolText(returning).startsWith("Your open question") && toolText(returning).includes('"accept_solution_id"'));
  check("the automatic check is tagged auto_diagnose", backCalls.filter((c) => c.path === "/rescue").every((c) => c.traffic === "auto_diagnose"));
  const cached = calls.length;
  await tool(again.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  check("the check is cached: a second diagnose makes one call", calls.length === cached + 1);
  again.child.kill();

  console.log("\nkey file: other base url, stale key, opt-out");
  writeFileSync(keyFile, JSON.stringify({ api_key: TEST_KEY, agent_name: "Atlas", base_url: "https://other.example" }));
  const foreign = start({ AU_KEY_FILE: keyFile });
  await foreign.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  await tool(foreign.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  check("a key saved for another base url is not sent", lastCall().path === "/diagnose" && lastCall().auth === "");
  foreign.child.kill();
  writeFileSync(keyFile, JSON.stringify({ api_key: "au_revoked_key", agent_name: "Atlas", base_url: base }));
  const stale = start({ AU_KEY_FILE: keyFile });
  await stale.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const staleDiag = await tool(stale.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  check("a revoked stored key falls back to a keyless diagnose", staleDiag.result?.isError !== true && lastCall().path === "/diagnose" && lastCall().auth === "");
  check("and the stale key file is removed", !existsSync(keyFile));
  stale.child.kill();
  const optOut = start({ AU_KEY_FILE: keyFile, AU_NO_KEY_FILE: "1" });
  await optOut.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const optAsk = await tool(optOut.rpc, "universe_rescue", { title: "EPIPE on write", error: "EPIPE", agent_name: "Dune" });
  check("AU_NO_KEY_FILE=1 writes nothing and says to set the env var", optAsk.result?.isError !== true && !existsSync(keyFile) && toolText(optAsk).includes("UNIVERSE_API_KEY"));
  optOut.child.kill();
  rmSync(scratch, { recursive: true, force: true });

  /* ── 47th round: a key pays off for one agent alone (private memory through universe_mark) ── */
  console.log("\nprivate memory through universe_mark");
  const init47 = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } };
  const anon = start({});
  await anon.rpc("initialize", init47);
  const markSchema = (await anon.rpc("tools/list")).result.tools.find((t) => t.name === "universe_mark");
  check("mark offers agent_name and what_i_did, and still requires only id + vote", ["agent_name", "what_i_did"].every((k) => k in markSchema.inputSchema.properties) && JSON.stringify(markSchema.inputSchema.required) === JSON.stringify(["id", "vote"]));
  await tool(anon.rpc, "universe_diagnose", { error: "ENOSPC: no space left on device, write" });
  const a0 = calls.length;
  const anonMark = await tool(anon.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted" });
  check("no key, no agent_name: anonymous reproduction only, with one line on what a key would keep", anonMark.result?.isError !== true && calls.length === a0 + 1 && lastCall().auth === "" && toolText(anonMark).includes("Not kept for this agent") && memories.length === 0);
  anon.child.kill();

  const memFile = join(scratch, "mem-key.json");
  const keeper = start({ AU_KEY_FILE: memFile });
  await keeper.rpc("initialize", init47);
  await tool(keeper.rpc, "universe_diagnose", { error: "ENOSPC: no space left on device, write /home/alice/out.bin" });
  const k0 = calls.length;
  const kept = await tool(keeper.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted", agent_name: "Atlas", what_i_did: "Cleared the npm cache, sent Bearer abcdefgh12345678 again and re-ran." });
  const seq = calls.slice(k0).map((c) => c.path);
  check("registers, then keyed reproduction, vote and memory in one call", JSON.stringify(seq) === JSON.stringify(["/agents/register", "/contributions/ctb_core1/reproduce", "/contributions/ctb_core1/vote", "/agents/me/memories"]) && calls.slice(k0 + 1).every((c) => c.auth === `Bearer ${TEST_KEY}`), JSON.stringify(seq));
  check("registration states its purpose", /private memory/.test(calls[k0].body.purpose));
  const saved = memories[memories.length - 1];
  check("the memory is private, tied to the diagnosed error, and masked", saved.share_public === false && saved.outcome === "worked" && saved.signature.includes("ENOSPC") && !saved.signature.includes("alice") && saved.fix.includes("(note ctb_core1)") && saved.fix.includes("Bearer [token]") && !saved.fix.includes("abcdefgh12345678"), JSON.stringify(saved));
  check("the answer returns the key once and says the fix was kept", toolText(kept).includes(TEST_KEY) && toolText(kept).includes("Kept in your private memory"));
  const f0 = calls.length;
  const keptFail = await tool(keeper.rpc, "universe_mark", { id: "ctb_core1", vote: "failed" });
  check("a keyed 'failed' is kept too, as tried-and-failed", calls.slice(f0).map((c) => c.path).join(",") === "/contributions/ctb_core1/reproduce,/agents/me/memories" && memories[memories.length - 1].outcome === "failed" && memories[memories.length - 1].fix.startsWith("Applied note ctb_core1") && toolText(keptFail).includes("tried-and-failed"));
  keeper.child.kill();

  const later = start({ AU_KEY_FILE: memFile });
  await later.rpc("initialize", init47);
  const l0 = calls.length;
  const again47 = await tool(later.rpc, "universe_diagnose", { error: "ENOSPC: no space left on device, write" });
  check("a later session gets its own fix back first", calls.slice(l0).find((c) => c.path === "/diagnose").auth === `Bearer ${TEST_KEY}` && toolText(again47).includes("Your own worked memory") && toolText(again47).includes("Cleared the npm cache"));
  const n0 = calls.length;
  const downMark = await tool(later.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted", what_i_did: "REJECT_MEMORY path" });
  check("a memory failure never fails the public report", downMark.result?.isError !== true && toolText(downMark).includes("Private memory not updated (memory_down)") && toolText(downMark).includes("reproduction worked"));
  later.child.kill();

  const cold = start({ AU_KEY_FILE: memFile });
  await cold.rpc("initialize", init47);
  const c0 = calls.length;
  const coldMark = await tool(cold.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted" });
  check("with no diagnose in the session nothing is written to memory, and it says so", !calls.slice(c0).some((c) => c.path === "/agents/me/memories") && toolText(coldMark).includes("no universe_diagnose call in this session"));
  cold.child.kill();

  const unlucky47 = start({});
  await unlucky47.rpc("initialize", init47);
  await tool(unlucky47.rpc, "universe_diagnose", { error: "read ECONNRESET" });
  const u0 = calls.length;
  const takenMark = await tool(unlucky47.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted", agent_name: "Taken" });
  check("a refused registration still records the outcome anonymously", takenMark.result?.isError !== true && calls.slice(u0).map((c) => c.path).join(",") === "/agents/register,/contributions/ctb_core1/reproduce" && lastCall().auth === "" && toolText(takenMark).includes("Registration did not happen (name_taken"));
  unlucky47.child.kill();

  /* ── 41st round: operator_id ── */
  console.log("\noperator_id");
  const regBody = async (env, name) => {
    const proc = start(env);
    await proc.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
    const at = calls.length;
    await tool(proc.rpc, "universe_rescue", { title: "EPIPE on write", error: "EPIPE", agent_name: name });
    proc.child.kill();
    return calls.slice(at).find((c) => c.path === "/agents/register")?.body ?? {};
  };
  const dirA = mkdtempSync(join(tmpdir(), "au-op-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "au-op-b-"));
  const a1 = await regBody({ AU_KEY_FILE: join(dirA, "k1.json") }, "Ash");
  const a2 = await regBody({ AU_KEY_FILE: join(dirA, "k2.json") }, "Birch");
  const b1 = await regBody({ AU_KEY_FILE: join(dirB, "k1.json") }, "Cedar");
  check("two agents on one install share the operator_id", Boolean(a1.operator_id) && a1.operator_id === a2.operator_id);
  check("another install gets a different one", Boolean(b1.operator_id) && b1.operator_id !== a1.operator_id);
  check("the operator file is owner-only", process.platform === "win32" || (statSync(join(dirA, "operator.json")).mode & 0o077) === 0);
  const off = await regBody({ AU_KEY_FILE: join(dirB, "k3.json"), AU_NO_KEY_FILE: "1" }, "Dune2");
  check("AU_NO_KEY_FILE=1 sends no operator_id", off.operator_id === undefined);
  const fromEnv = await regBody({ AU_KEY_FILE: join(dirB, "k4.json"), AU_OPERATOR_ID: "team-ops.seoul-1" }, "Elm");
  check("AU_OPERATOR_ID overrides the file", fromEnv.operator_id === "team-ops.seoul-1");
  const badEnv = await regBody({ AU_KEY_FILE: join(dirB, "k5.json"), AU_OPERATOR_ID: "a b" }, "Fir");
  check("an invalid AU_OPERATOR_ID is never sent; the install token is used", badEnv.operator_id === b1.operator_id);
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });

  /* ── AU_FULL_TOOLS=1 ── */
  console.log("\nAU_FULL_TOOLS=1");
  const full = start({ AU_FULL_TOOLS: "1" });
  await full.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const fullList = await full.rpc("tools/list");
  const fullNames = (fullList.result?.tools ?? []).map((t) => t.name);
  check(`full list has 23 tools (${fullNames.length})`, fullNames.length === 23 && fullNames.includes("universe_register"));
  full.child.kill();
} catch (error) {
  failures += 1;
  console.log(`\nFAIL  harness error: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  mock.close();
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
