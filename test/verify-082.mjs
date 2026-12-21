#!/usr/bin/env node
/**
 * 0.8.1: `autotune --verify` must refuse, before running anything and without writing au-verify.json, every proof that
 * is not a complete, sealed and possible measurement. Reproduces the independent QA findings on 0.8.0 (an empty proof
 * and an empty proof with a wrong hash were "reproduced"; zero-request, wrong status/class and incomplete proofs were
 * run). Needs no Python: the refusals happen before an interpreter is looked for.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as A from "../dist/autotune.js";

const here = dirname(fileURLToPath(import.meta.url));
const FX = JSON.parse(readFileSync(join(here, "fixtures", "autotune-cells-081.json"), "utf8"));
let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${JSON.stringify(extra).slice(0, 400)}` : ""}`); } };
const clone = (x) => JSON.parse(JSON.stringify(x));
const scratch = mkdtempSync(join(tmpdir(), "au-verify-082-"));

// a valid suite-2 proof, built the way autotune builds it, from cells really measured in the 81st round
const toCell = (id, c) => ({ scenario: id, outcome: c.outcome, error_class: c.error_class, status: c.status, requests: c.requests, wall_ms: c.wall_ms, passed: c.passed, early_after_retry_after: c.requests_before_retry_after, retry_count_headers: c.retry_count_headers });
const measuredFrom = (side) => A.judge(A.make(side.config.family, side.config.settings), Object.fromEntries(Object.entries(side.cells).map(([id, c]) => [id, toCell(id, c)])));
const before = measuredFrom(FX.before), after = measuredFrom(FX.after);
const env = { python: FX.environment.python, os: FX.environment.os, arch: FX.environment.arch, packages: Object.fromEntries(FX.packages.map((p) => [p.name, p.version])) };
const valid = A.buildProof({ env, before, after, source: "detected", change: "patch", rows: A.compare(before, after), measured: [before, after], outboundBlocked: 0, patchCheck: { files: 1, sites: 3, applies: true, parses: true, checked_with: "git" }, measuredOn: "2026-12-21" });

console.log("Agent Universe --verify input checks (0.8.1)\n");
check("suite version is 2", A.SUITE_VERSION === "2" && valid.suite.version === "2");
check("a valid proof built from real cells has no problems", A.proofProblems(valid).length === 0, A.proofProblems(valid));

const reseal = (mutate) => { const p = clone(valid); mutate(p); return A.seal(p); };
const keepHash = (mutate) => { const p = clone(valid); mutate(p); return p; };
const empty = { schema: A.PROOF_SCHEMA, record: "fix", kind: "retry_autotune", suite: { id: A.SUITE_ID, version: A.SUITE_VERSION }, packages: valid.packages };
const CASES = [
  ["empty proof (QA 1)", empty, /before is missing|proof_sha256/],
  ["empty proof with a wrong hash (QA 2)", { ...empty, proof_sha256: "0".repeat(64) }, /proof_sha256/],
  ["empty proof, correctly sealed", A.seal({ ...empty }), /before is missing/],
  ["changed after sealing", keepHash((p) => { p.before.cells.persist_429.requests = 9; }), /proof_sha256/],
  ["zero requests, re-sealed (QA)", reseal((p) => { for (const s of ["before", "after"]) for (const c of Object.values(p[s].cells)) c.requests = 0; }), /requests must be a whole number from 1/],
  ["impossible status, re-sealed (QA)", reseal((p) => { p.after.cells.persist_429.status = 999; }), /status must be null or an HTTP status/],
  ["status from another scenario", reseal((p) => { p.after.cells.persist_429.status = 503; }), /cannot come from a server that answers 429/],
  ["error class that is not a class name (QA)", reseal((p) => { p.after.cells.no_retry_401.error_class = "sk-live-abc /home/x"; }), /needs an error class name/],
  ["success where the server never answers 200", reseal((p) => { Object.assign(p.after.cells.persist_429, { outcome: "ok", error_class: null, status: null }); }), /never answers 200/],
  ["success too early (503,503 then 200 in 1 request)", reseal((p) => { p.after.cells.recover_503.requests = 1; p.after.cells.recover_503.retry_count_headers = "0"; }), /takes exactly 3 requests/],
  ["error after the 200 was served", reseal((p) => { Object.assign(p.after.cells.recover_500, { outcome: "error", error_class: "InternalServerError", status: 500, passed: false }); }), /error after 2 requests is impossible/],
  ["a scenario missing (QA: incomplete)", reseal((p) => { delete p.after.cells.persist_conn; }), /cover exactly the 11 scenarios/],
  ["an extra scenario", reseal((p) => { p.after.cells.extra = clone(p.after.cells.ok_200); }), /cover exactly the 11 scenarios/],
  ["an extra field in a cell", reseal((p) => { p.after.cells.ok_200.note = "x"; }), /fields are not exactly/],
  ["after is null", reseal((p) => { p.after = null; }), /after is missing/],
  ["before removed", reseal((p) => { delete p.before; }), /before is missing/],
  ["passed flag contradicts the cell", reseal((p) => { p.before.cells.no_retry_401.passed = true; }), /passed must be false/],
  ["passes / failed_rules made up", reseal((p) => { p.before.passes = true; p.before.failed_rules = []; }), /do not follow from its own cells/],
  ["after fails a rule (it is not a fix)", reseal((p) => { p.after = clone(p.before); p.after.source = "selected"; }), /not a fix/],
  ["comparison rewritten", reseal((p) => { p.comparison[0].state = "UNCHANGED"; }), /comparison does not follow/],
  ["after not among the candidates", reseal((p) => { p.candidates = p.candidates.filter((c) => c.id !== p.after.config.id); }), /not among the candidates/],
  ["config id does not match its settings", reseal((p) => { p.after.config.id = "completion(max_retries=0)"; }), /config id does not match/],
  ["unknown setting", reseal((p) => { p.after.config.settings.api_key = "x"; }), /outside what this tool can run/],
  ["retry-count headers, wrong count", reseal((p) => { p.after.cells.persist_503.retry_count_headers = "0,1"; }), /one entry per request/],
  ["early request where there is no 429", reseal((p) => { p.after.cells.persist_503.requests_before_retry_after = 1; }), /no 429 in this scenario/],
  ["litellm version missing", reseal((p) => { p.packages[0].version = null; }), /litellm has no exact version/],
  ["a package listed twice", reseal((p) => { p.packages.push(clone(p.packages[0])); }), /once each/],
  ["change=patch without a passing patch check", reseal((p) => { p.patch = null; }), /not checked with git apply or patch/],
  ["change=patch checked only by the tool itself (the 0.8.0 failure)", reseal((p) => { p.patch.checked_with = null; }), /not checked with git apply or patch/],
  ["a patch check recorded without a patch", reseal((p) => { p.change = "no_change"; }), /recorded but change is not patch/],
  ["a 0.8.0 record (suite 1)", reseal((p) => { p.suite.version = "1"; }), /accepts version 2 only/],
  ["another record kind", { ...valid, record: "verification" }, /not a au-verified-fix\/1 retry_autotune fix record/],
];
for (const [label, proof, pattern] of CASES) {
  const problems = A.proofProblems(proof);
  const out = join(scratch, label.replace(/[^a-z0-9]+/gi, "-"));
  const v = await A.verifyProof(JSON.stringify(proof), { root: scratch, out });
  check(`refused before running: ${label}`, problems.some((p) => pattern.test(p)) && !v.ok && /Not verified/.test(v.message) && !existsSync(join(out, "au-verify.json")), problems.slice(0, 3));
}
check("not JSON is refused", !(await A.verifyProof("{", { root: scratch })).ok);
check("the refusal lists the problems", /proof_sha256 does not match/.test((await A.verifyProof(JSON.stringify(CASES[3][1]), { root: scratch, write: false })).message));
check("status is now a compared field", /status/.test(readFileSync(new URL("../dist/autotune.js", import.meta.url), "utf8").match(/const fields = \[[^\]]+\]/)?.[0] ?? ""));

rmSync(scratch, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed` : "\nAll --verify input checks passed");
process.exit(failures ? 1 : 0);
