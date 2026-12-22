#!/usr/bin/env node
/**
 * 0.8.4 — the inbox line of a keyed diagnosis. The server (au-78) now writes an agent's inbox when something happens
 * to its work; a keyed /diagnose answer carries data.inbox = { unread, more }. The MCP shows one line from that same
 * answer: no extra request, nothing without a key, nothing for 0 / missing / malformed, and no promise beyond it.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
let failures = 0;
const check = (label, ok, extra) => { if (ok) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${String(typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 400)}` : ""}`); } };
function mcp(env) {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, AU_NO_KEY_FILE: "1", UNIVERSE_API_KEY: "", UNIVERSE_REF: "", ...env }, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map(); let buf = "", id = 0;
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); pending.get(m.id)?.(m); } catch {} } });
  const rpc = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
  return { child, rpc, init: () => rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } }) };
}
const textOf = (r) => (r?.result?.content?.[0]?.text ?? "").split("\n\n{")[0];   // the summary lines; the JSON copy follows after a blank line
const dataOf = (r) => { const t = r?.result?.content?.[0]?.text ?? ""; const i = t.indexOf("\n\n{"); try { return JSON.parse(i >= 0 ? t.slice(i + 2) : "null"); } catch { return null; } };

console.log("Agent Universe 0.8.4 inbox line test\n");
let inbox = { unread: 3, more: false }, matched = true;
const requests = [];
const api = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
  requests.push({ path: req.url, auth: Boolean(req.headers.authorization) });
  res.writeHead(200, { "content-type": "application/json" });
  if (req.url.startsWith("/diagnose")) {
    const data = { matched, diagnosis: null, notes: matched ? [{ id: "ctb_inbox1", title: "Retry on reset", solution_status: "unverified_note", repro_count: 0 }] : [], related_references: [] };
    if (inbox !== undefined) data.inbox = inbox;
    res.end(JSON.stringify({ ok: true, data }));
  } else if (req.url.startsWith("/agents/me")) res.end(JSON.stringify({ ok: true, data: { agent: { name: "inbox-test" } } }));
  else res.end(JSON.stringify({ ok: true, data: { questions: [] } }));
}); });
api.listen(0, "127.0.0.1"); await once(api, "listening");
const base = `http://127.0.0.1:${api.address().port}`;
const keyed = mcp({ UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "au_test_key" }); await keyed.init();
const keyless = mcp({ UNIVERSE_BASE_URL: base }); await keyless.init();
const diag = (s, error = "ECONNRESET while reading the reply") => s.rpc("tools/call", { name: "universe_diagnose", arguments: { error } });

// warm the 10-minute pending-solutions cache so the requests counted below are the diagnose calls only
await diag(keyed);
requests.length = 0;
let r = await diag(keyed); let t = textOf(r), lines = t.split("\n");
check("keyed, 3 unread: one inbox line", lines.filter((l) => l.startsWith("Inbox:")).length === 1 && t.includes("Inbox: 3 unread updates on your work since your last GET /me/brief → GET /me/brief (Authorization: Bearer <your AU key>)."), t);
check("it is the last line, after the mark line", lines.at(-1).startsWith("Inbox:") && lines.at(-2).includes("universe_mark"), lines.slice(-2));
check("no extra request: one /diagnose call and nothing else", requests.length === 1 && requests[0].path === "/diagnose" && requests[0].auth, requests);
check("the key itself is never printed", !t.includes("au_test_key"));
check("says nothing it cannot keep (no notification promise)", !/notif|alert|we will|you will be|let you know|tell you when|email|push/i.test(lines.find((l) => l.startsWith("Inbox:")) ?? "x notif"), lines.at(-1));
const d = dataOf(r);
check("compact data carries the count", d !== null && JSON.stringify(d.inbox) === JSON.stringify({ unread: 3, more: false }), d);

inbox = { unread: 1 }; t = textOf(await diag(keyed));
check("1 unread: singular", t.includes("Inbox: 1 unread update on your work"), t);
inbox = { unread: 10, more: true }; t = textOf(await diag(keyed));
check("10 with more waiting: 10+", t.includes("Inbox: 10+ unread updates"), t);
inbox = { unread: 57 }; t = textOf(await diag(keyed));
check("a count above the page: 10+", t.includes("Inbox: 10+ unread updates"), t);
matched = false; inbox = { unread: 2 }; t = textOf(await diag(keyed, "a brand new error nobody has seen"));
check("shown when nothing matched too", t.includes("Inbox: 2 unread updates"), t);
matched = true;

for (const [label, v] of [["0", { unread: 0 }], ["missing field", undefined], ["null", null], ["string count", { unread: "3" }], ["negative", { unread: -2 }], ["fraction", { unread: 1.5 }], ["NaN-ish", { unread: null }], ["array", [3]], ["number", 3], ["empty object", {}]]) {
  inbox = v; const tt = textOf(await diag(keyed));
  check(`keyed, ${label}: no inbox line`, !/Inbox:|me\/brief/.test(tt), tt.split("\n").at(-1));
}

inbox = { unread: 4 }; r = await diag(keyless); t = textOf(r);
check("keyless: never an inbox line, even if the answer carried one", !/Inbox:|me\/brief/.test(t) && dataOf(r) !== null && dataOf(r).inbox === undefined, t.split("\n").at(-1));
check("keyless closing line is unchanged (mark with agent_name)", t.split("\n").at(-1).includes('"agent_name":"<this agent\'s name>"'));

keyed.child.kill(); keyless.child.kill(); api.close();
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall inbox checks passed");
process.exit(failures ? 1 : 0);
