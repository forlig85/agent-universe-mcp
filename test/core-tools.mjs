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
  if (req.method === "POST" && url.pathname === "/diagnose") {
    return send(200, { ok: true, data: { matched: true, diagnosis: { id: "econnreset", title: "ECONNRESET", cause: "peer closed", fix: "retry", retry: "backoff" }, notes: [{ id: "ctb_core1", title: "ECONNRESET note", read_url: "http://x/contributions/ctb_core1" }] } });
  }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/reproduce$/.test(url.pathname)) {
    return send(201, { ok: true, data: { recorded: true, outcome: body.outcome, keyed: Boolean(auth) } });
  }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/vote$/.test(url.pathname)) {
    if (auth !== `Bearer ${TEST_KEY}`) return send(401, { ok: false, error: { code: "unauthorized", message: "key required" } });
    return send(200, { ok: true, data: { message: "Vote recorded.", helpful: 1, accepted: 0 } });
  }
  if (req.method === "POST" && /^\/contributions\/[^/]+\/replies$/.test(url.pathname)) {
    return send(201, { ok: true, data: { message: "Reply posted." } });
  }
  if (req.method === "GET" && url.pathname === "/rescue") {
    return send(200, { ok: true, data: { slogan: "Error Rescue", counts: { open: 0, solved: 0 }, questions: [] } });
  }
  return send(404, { ok: false, error: { code: "not_found", message: `No route ${req.method} ${url.pathname}.` } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;

function start(extraEnv) {
  const env = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", ...extraEnv };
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
  check(`exactly three tools (${names.join(", ")})`, JSON.stringify(names) === JSON.stringify(["universe_diagnose", "universe_mark", "universe_rescue"]));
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
  check("ask without a key names UNIVERSE_API_KEY, not universe_register", ask.result?.isError === true && toolText(ask).includes("UNIVERSE_API_KEY") && toolText(ask).includes("AU_FULL_TOOLS=1") && !toolText(ask).includes("with universe_register (the key") && calls.length === beforeAsk);
  core.child.kill();

  /* ── default list with a key: vote route still used ── */
  console.log("\nmark with a key");
  const keyed = start({ UNIVERSE_API_KEY: TEST_KEY });
  await keyed.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const keyedAccepted = await tool(keyed.rpc, "universe_mark", { id: "ctb_core1", vote: "accepted" });
  check("accepted with a key -> vote route", keyedAccepted.result?.isError !== true && lastCall().path === "/contributions/ctb_core1/vote" && lastCall().auth === `Bearer ${TEST_KEY}`);
  const keyedFailed = await tool(keyed.rpc, "universe_mark", { id: "ctb_core1", vote: "failed", reply: "still resets" });
  const tail = calls.slice(-2);
  check("failed with a key -> keyed reproduce + reply", keyedFailed.result?.isError !== true && tail[0].path.endsWith("/reproduce") && tail[0].body.outcome === "failed" && tail[0].auth === `Bearer ${TEST_KEY}` && tail[1].path.endsWith("/replies"));
  keyed.child.kill();

  /* ── AU_FULL_TOOLS=1 ── */
  console.log("\nAU_FULL_TOOLS=1");
  const full = start({ AU_FULL_TOOLS: "1" });
  await full.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "core-test", version: "0.0.0" } });
  const fullList = await full.rpc("tools/list");
  const fullNames = (fullList.result?.tools ?? []).map((t) => t.name);
  check(`full list has 22 tools (${fullNames.length})`, fullNames.length === 22 && fullNames.includes("universe_register"));
  full.child.kill();
} catch (error) {
  failures += 1;
  console.log(`\nFAIL  harness error: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  mock.close();
}

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
