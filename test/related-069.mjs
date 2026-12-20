#!/usr/bin/env node
/**
 * 0.6.9 (57th round, F-01): the related line also appears when nothing matched but the answer lists
 * related references, worded "on a related error"; a link to a note that is not in the answer is dropped.
 * Runs against a local mock; nothing touches the live API.
 *
 *   node test/related-069.mjs      (or: npm test, which builds first)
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
let failures = 0;
function check(label, condition, extra) {
  if (condition) console.log(`  PASS  ${label}`);
  else { failures += 1; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`); }
}
const NOTE = { id: "ctb_pipe65536", title: "stdout cut at 65,536 bytes", read_url: "http://x/contributions/ctb_pipe65536" };
const REF = { id: "ctb_pysigterm1", title: "Python output lost on SIGTERM", read_url: "http://x/contributions/ctb_pysigterm1" };
const RES = { id: "res_48fcf12cafc8461a8b28", title: "Linux stdio pipes: how many bytes survive process.exit() and SIGTERM", price: 1 };
const TSK = { id: "tsk_50c5d6a847c94c4dba70", tickets: 1, has_check: true };
// each case: what the mock answers
const CASES = {
  REFRES: { matched: false, notes: [], refs: [REF], related: { related_result: { ...RES, via_note: REF.id, via: "reference" }, related_task: null } },
  REFTSK: { matched: false, notes: [], refs: [REF], related: { related_result: null, related_task: { ...TSK, via_note: REF.id, via: "reference" } } },
  REFOLD: { matched: false, notes: [], refs: [REF], related: { related_result: { ...RES }, related_task: null } }, // a server that sends no via / via_note
  NOREFS: { matched: false, notes: [], refs: [], related: { related_result: { ...RES, via_note: REF.id, via: "reference" }, related_task: null } },
  FOREIGN: { matched: false, notes: [], refs: [REF], related: { related_result: { ...RES, via_note: "ctb_somethingelse" }, related_task: { ...TSK, via_note: "ctb_somethingelse" } } },
  HALF: { matched: false, notes: [], refs: [REF], related: { related_result: { ...RES, via_note: "ctb_somethingelse" }, related_task: { ...TSK, via_note: REF.id } } },
  MIXED: { matched: true, notes: [NOTE], refs: [REF], related: { related_result: { ...RES, via_note: REF.id, via: "reference" }, related_task: null } },
  EXACT: { matched: true, notes: [NOTE], refs: [REF], related: { related_result: { ...RES, via_note: NOTE.id, via: "match" }, related_task: null } },
  NOLINK: { matched: false, notes: [], refs: [REF], related: undefined },
};
const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const send = (payload) => { const text = JSON.stringify(payload); res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) }); res.end(text); };
  const c = CASES[Object.keys(CASES).find((k) => String(body.error ?? "").includes(k)) ?? "NOLINK"];
  send({ ok: true, data: { matched: c.matched, diagnosis: null, notes: c.notes, related_references: c.refs, related: c.related } });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const base = `http://127.0.0.1:${mock.address().port}`;
const scratch = mkdtempSync(join(tmpdir(), "au-rel9-"));
function start() {
  const env = { ...process.env, UNIVERSE_BASE_URL: base, UNIVERSE_API_KEY: "", UNIVERSE_REF: "", AU_KEY_FILE: join(scratch, `k-${Math.random().toString(36).slice(2)}.json`) };
  delete env.AU_FULL_TOOLS;
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "ignore"] });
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
  return { child, rpc };
}
const toolText = (result) => (result?.result?.content ?? []).map((part) => part.text ?? "").join("\n");
const diagnose = async (s, error) => toolText(await s.rpc("tools/call", { name: "universe_diagnose", arguments: { error } }));
const count = (text, needle) => text.split(needle).length - 1;
const anyLine = /Measured data|Open task on (this|a related) error|"related"/;

const s = start();
try {
  console.log("agent-universe-mcp 0.6.9: the related line on related references\n");
  await s.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "rel9-test", version: "0.0.0" } });
  s.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  const list = await s.rpc("tools/list");
  check("still three tools", (list.result?.tools ?? []).length === 3);

  const refRes = await diagnose(s, "E_REFRES output lost");
  check("no match, a linked related reference: one line, worded as related", count(refRes, "Measured data on a related error") === 1 && refRes.includes(`GET ${base}/results/${RES.id}`) && !refRes.includes("for this error"), refRes.slice(0, 500));
  check("the line comes right after the related references", refRes.indexOf("Related references") >= 0 && refRes.indexOf("Related references") < refRes.indexOf("Measured data on a related error"));
  check("the answer still says nothing was verified", refRes.includes("not a verified solution"));
  check("ids in the JSON part", refRes.includes(`"url": "${base}/results/${RES.id}"`));

  const refTsk = await diagnose(s, "E_REFTSK output lost");
  check("a linked task on a related reference", count(refTsk, "Open task on a related error") === 1 && refTsk.includes(`GET ${base}/tasks/${TSK.id}`) && !refTsk.includes("Open task on this error"));

  const refOld = await diagnose(s, "E_REFOLD output lost");
  check("a server that sends no via: still worded as related when nothing matched", count(refOld, "Measured data on a related error") === 1);

  const noRefs = await diagnose(s, "E_NOREFS output lost");
  check("neither a match nor a reference: nothing, even if the API sends a link", !anyLine.test(noRefs));

  const foreign = await diagnose(s, "E_FOREIGN output lost");
  check("a link through a note that is not in this answer is dropped", !anyLine.test(foreign));

  const half = await diagnose(s, "E_HALF output lost");
  check("only the link through a note in this answer survives", count(half, "Open task on a related error") === 1 && !half.includes("Measured data") && !half.includes(`/results/${RES.id}`));

  const mixed = await diagnose(s, "E_MIXED pipe closed");
  check("a match plus a link that came through a reference: worded as related", count(mixed, "Measured data on a related error") === 1 && !mixed.includes("for this error"));

  const exact = await diagnose(s, "E_EXACT pipe closed");
  check("a link through the matched note keeps the 0.6.8 wording", count(exact, "Measured data for this error") === 1 && !exact.includes("related error:"));

  const noLink = await diagnose(s, "E_NOLINK output lost");
  check("references without a link: nothing is added", !anyLine.test(noLink));
  check("no price, reward or sign-up wording in any line", ![refRes, refTsk, mixed].some((t) => /ticket|earn|reward|join|sign ?up|\$/i.test((t.split("\n").find((l) => /^(Measured data|Open task)/.test(l)) ?? ""))));
} finally {
  s.child.kill();
  mock.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall 0.6.9 related-reference checks passed");
process.exit(failures ? 1 : 0);
