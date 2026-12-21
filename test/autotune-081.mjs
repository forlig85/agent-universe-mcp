#!/usr/bin/env node
/**
 * 81st round: `agent-universe-mcp autotune` (LiteLLM retry settings).
 * Part A needs no Python: scanner, patch, judging, ranking, comparison states, the proof's privacy layers, --verify input checks.
 * Part B runs the real measurement when a Python with litellm is available (AU_TEST_PYTHON, or python3 on PATH);
 * otherwise it prints SKIP. Nothing here reaches the network: the mock server listens on 127.0.0.1.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as A from "../dist/autotune.js";

let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${String(typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 500)}` : ""}`); } };
const scratch = mkdtempSync(join(tmpdir(), "au-autotune-test-"));

console.log("Agent Universe autotune test\n\nscanner");
const SAMPLE = `import litellm
from litellm import Router, completion

litellm.num_retries = 2   # set once

def ask(p):
    # num_retries=9 in a comment
    note = "num_retries=7 in a string"
    doc = """max_retries=8 in a docstring"""
    return litellm.completion(model="openai/x", messages=[{"role": "user", "content": p}], num_retries=2, timeout=30)

def ask_multi(p):
    return completion(
        model="openai/x",
        messages=[{"role": "user", "content": f"{p} (max_retries=5)"}],
        num_retries=2,
        max_retries=0,
    )

router = Router(model_list=[{"model_name": "m", "litellm_params": {"model": "openai/x", "max_retries": 4}}], num_retries=3)

async def a(p):
    return await litellm.acompletion(model="openai/x", messages=[], num_retries=2)

other = SomethingElse(max_retries=4)
x = num_retries_total == 3
`;
const proj = join(scratch, "acme-internal-billing"); mkdirSync(join(proj, "pkg"), { recursive: true });
mkdirSync(join(proj, ".venv", "lib"), { recursive: true });
writeFileSync(join(proj, "pkg", "llm.py"), SAMPLE);
writeFileSync(join(proj, ".venv", "lib", "ignored.py"), "import litellm\nlitellm.completion(num_retries=9)\n");
const sites = A.findSites(proj);
const brief = sites.map((s) => `${s.line}:${s.family}:${JSON.stringify(s.settings)}`);
check("finds the six call sites, ignores comments, strings, docstrings, f-strings, == and .venv", JSON.stringify(brief) === JSON.stringify(['4:global:{"num_retries":2}', '10:completion:{"num_retries":2}', '16:completion:{"num_retries":2,"max_retries":0}', '20:router:{"num_retries":3}', '23:async:{"num_retries":2}', '25:unknown:{"max_retries":4}']), brief);
check("relative, forward-slash file names", sites.every((s) => s.file === "pkg/llm.py"));
check("parseSettings allowlist", JSON.stringify(A.parseSettings("num_retries=2, retry_strategy=exponential_backoff_retry")) === '{"num_retries":2,"retry_strategy":"exponential_backoff_retry"}' && A.parseSettings("num_retries=2; api_key=sk") === null && A.parseSettings("num_retries=99") === null && A.parseSettings("retry_strategy=rm -rf") === null);

console.log("\npatch");
const pick = sites.filter((s) => s.family === "completion" || s.family === "global");
const built = A.buildPatch(proj, pick, { max_retries: 2 });
const after = built.files[0].after;
check("rewrites both completion calls and comments out the process-wide line", built.sites === 3 && after.includes("num_retries=2, timeout") === false && after.includes("max_retries=2, timeout=30)") && /\n        max_retries=2,\n    \)/.test(after) && after.includes("# litellm.num_retries = 2") && !/\n {8}max_retries=0/.test(after), after);
check("leaves Router, acompletion, unknown calls, comments and strings alone", after.includes("num_retries=3)") && after.includes("acompletion(model=\"openai/x\", messages=[], num_retries=2)") && after.includes("SomethingElse(max_retries=4)") && after.includes("# num_retries=9 in a comment") && after.includes('"num_retries=7 in a string"'));
check("patch applies to the original and gives the same text", A.applyUnified(SAMPLE, built.patch) === after);
check("hunks list only changed lines as - / +", (built.patch.match(/^[-+](?![-+])/gm) ?? []).length === 7, built.patch);
const gitOk = spawnSync("git", ["--version"]).status === 0;
if (gitOk) {
  spawnSync("git", ["init", "-q"], { cwd: proj }); writeFileSync(join(scratch, "fix.patch"), built.patch);
  check("git apply --check accepts it", spawnSync("git", ["apply", "--check", join(scratch, "fix.patch")], { cwd: proj }).status === 0);
} else console.log("  SKIP  git apply --check (git not found)");
const rt = A.buildPatch(proj, sites.filter((s) => s.family === "router"), { num_retries: 2 });
check("router patch changes only num_retries", rt.files[0].after.includes("num_retries=2)") && rt.sites === 1 && A.applyUnified(SAMPLE, rt.patch) === rt.files[0].after);
check("no patch when nothing changes", A.buildPatch(proj, sites.filter((s) => s.family === "router"), { num_retries: 3 }).patch === "");

console.log("\njudging and ranking (synthetic cells)");
const cell = (scenario, outcome, requests, extra = {}) => ({ scenario, outcome, error_class: outcome === "ok" ? null : "RateLimitError", status: outcome === "ok" ? null : 429, requests, wall_ms: 100 * requests, passed: null, early_after_retry_after: 0, retry_count_headers: null, ...extra });
const cand = (id, settings = {}, family = "completion") => ({ id, family, settings, explicit: Object.keys(settings).length > 0, patchable: true });
function cells(spec) {
  const out = {};
  for (const s of A.SCENARIOS) {
    const ok = s.rule === "success" || s.rule === "success_one_request";
    const c = cell(s.id, ok ? "ok" : "error", spec[s.id] ?? (s.rule === "measure" ? 3 : s.rule === "one_request" || s.rule === "success_one_request" ? 1 : s.script.length + 1), spec.extra?.[s.id] ?? {});
    c.passed = s.rule === "success_one_request" ? c.outcome === "ok" && c.requests === 1 : s.rule === "success" ? c.outcome === "ok" && !c.early_after_retry_after : s.rule === "one_request" ? c.outcome !== "ok" && c.requests === 1 : null;
    out[s.id] = c;
  }
  return out;
}
const good = A.judge(cand("completion(max_retries=2)", { max_retries: 2 }), cells({}));
const dflt = A.judge(cand("completion(defaults)"), cells({}));
const more = A.judge(cand("completion(max_retries=3)", { max_retries: 3 }), cells({ persist_429: 4, persist_503: 4, persist_conn: 4 }));
const nr = A.judge(cand("completion(num_retries=2)", { num_retries: 2 }), cells({ no_retry_401: 3, persist_429: 5, extra: { persist_429: { early_after_retry_after: 2 } } }));
const untyped = A.judge(cand("completion(num_retries=2)", { num_retries: 2 }), cells({ extra: { persist_503: { error_class: "Exception" } } }));
check("4xx retry and early 429 retry fail with stable codes", !nr.passes && JSON.stringify(nr.failed_rules) === JSON.stringify(["rule:no_retry_401", "retry_after:persist_429"]), nr.failed_rules);
check("a bare Exception fails the typed-error rule", !untyped.passes && untyped.failed_rules.includes("untyped_error:persist_503"));
check("typed error classes accepted, bare ones refused", ["RateLimitError", "APIConnectionError", "ServiceUnavailableError", "Timeout"].every((x) => A.TYPED_ERROR.test(x)) && ["Exception", "Other", "ValueError", ""].every((x) => !A.TYPED_ERROR.test(x)));
const ranked = A.rank([more, nr, dflt, good]);
check("rank: failing candidates out; fewest requests; explicit before default", ranked.map((m) => m.candidate.id).join(" > ") === "completion(max_retries=2) > completion(defaults) > completion(max_retries=3)", ranked.map((m) => m.candidate.id));

console.log("\nbefore / after rows");
const rows = A.compare(nr, good), st = Object.fromEntries(rows.map((r) => [r.metric, r.state]));
check("states", st.required_rules_failed === "IMPROVED" && st["requests_until_error:persist_429"] === "IMPROVED" && st["requests_until_error:persist_503"] === "UNCHANGED" && st.extra_requests_on_4xx === "IMPROVED" && st.requests_before_retry_after === "IMPROVED", st);
check("only the five states, no score field", rows.every((r) => ["IMPROVED", "REGRESSED", "UNCHANGED", "UNMEASURED", "MISMATCH"].includes(r.state)) && !JSON.stringify(rows).match(/score|probab/i));
check("an improvement with no regressed rule counts; a regression does not", A.isImprovement(rows) && !A.isImprovement(A.compare(good, nr)));
const partial = A.judge(cand("completion(max_retries=2)", { max_retries: 2 }), Object.fromEntries(Object.entries(cells({})).filter(([k]) => k !== "persist_conn")));
check("a missing cell is UNMEASURED, not a direction", A.compare(good, partial).find((r) => r.metric === "requests_until_error:persist_conn").state === "UNMEASURED");
check("timing noise below the tolerance is UNCHANGED", A.compare(good, A.judge(good.candidate, cells({ extra: { recover_503: { wall_ms: 450 } } }))).find((r) => r.metric === "time_to_recover").state === "UNCHANGED");

console.log("\nproof privacy");
const env = { python: "3.12.3", os: "Linux", arch: "x86_64", packages: { litellm: "1.74.15", openai: "3.74.1", httpx: "0.28.1", tenacity: null } };
const record = A.seal({ schema: A.PROOF_SCHEMA, record: "fix", kind: "retry_autotune", ...A.environmentOut(env), billing: { measured: false, note: A.BILLING_NOTE }, before: { config: { id: nr.candidate.id, family: "completion", settings: nr.candidate.settings }, failed_rules: nr.failed_rules }, comparison: rows });
const forbidden = A.forbiddenValues(proj);
check("a clean record passes all layers", A.privacyProblems(record, forbidden).length === 0, A.privacyProblems(record, forbidden));
check("the project folder name is a forbidden token", forbidden.includes("acme-internal-billing"));
const dirty = (patch) => A.privacyProblems({ ...record, ...patch }, forbidden).length > 0;
check("refuses a path, a URL, a key, the project name, the home folder", dirty({ x: "/home/someone/app" }) && dirty({ note: "see https://example.com" }) && dirty({ k: "sk-abc123" }) && dirty({ name: "acme-internal-billing" }) && dirty({ h: A.forbiddenValues(proj)[0] }));
check("refuses unknown keys and free text", dirty({ "Weird Key": 1 }) && dirty({ note: "Customer Kim's billing service failed at 3am" }));
check("weird version strings become 'unrecognized' or null", JSON.stringify(A.environmentOut({ ...env, packages: { litellm: "1.0.0+local.acme", openai: "file:../x", httpx: null, tenacity: "9.2.1" } }).packages.map((p) => p.version)) === '["unrecognized","unrecognized",null,"9.2.1"]');
check("the child process gets no API key or proxy setting", (() => { const e = A.childEnv({ PATH: "/bin", OPENAI_API_KEY: "sk-x", ANTHROPIC_API_KEY: "y", HTTPS_PROXY: "http://p", AWS_SECRET_ACCESS_KEY: "z", HOME: "/h" }); return e.PATH === "/bin" && e.HOME === "/h" && !e.OPENAI_API_KEY && !e.ANTHROPIC_API_KEY && !e.HTTPS_PROXY && !e.AWS_SECRET_ACCESS_KEY && e.NO_PROXY.includes("127.0.0.1") && e.LITELLM_LOCAL_MODEL_COST_MAP === "True"; })());
check("seal: the hash covers everything else, and changes when anything changes", record.proof_sha256 === A.sha256(A.canonical(Object.fromEntries(Object.entries(record).filter(([k]) => k !== "proof_sha256")))) && A.seal({ ...record, kind: "x" }).proof_sha256 !== record.proof_sha256);

console.log("\nmock server");
const mock = await A.startMock();
const post = (path) => fetch(`${mock.base}${path}`, { method: "POST", body: "{}" }).then((r) => r.status, () => "reset");
const seq = [await post("/r/recover_503/t1/v1/chat/completions"), await post("/r/recover_503/t1/v1/chat/completions"), await post("/r/recover_503/t1/v1/chat/completions")];
check("recover_503 answers 503, 503, 200", seq.join() === "503,503,200", seq);
check("persist_conn drops the connection", (await post("/r/persist_conn/t2/v1/chat/completions")) === "reset");
const r429 = await fetch(`${mock.base}/r/persist_429/t3/v1/chat/completions`, { method: "POST", body: "{}" });
check("429 carries Retry-After", r429.status === 429 && r429.headers.get("retry-after") === String(A.RETRY_AFTER_S));
check("unknown paths are 404 and not counted", (await post("/etc/passwd")) === 404 && !mock.hits.has("passwd"));
check("listens on 127.0.0.1 only", mock.base.startsWith("http://127.0.0.1:"));
await mock.close();

console.log("\n--verify input checks (no Python needed)");
const vbad = await A.verifyProof("{not json", { root: proj, write: false });
const hostile = { schema: A.PROOF_SCHEMA, record: "fix", kind: "retry_autotune", suite: { id: A.SUITE_ID, version: A.SUITE_VERSION }, before: { config: { family: "completion", settings: { num_retries: "../../etc" } } } };
const vh = await A.verifyProof(JSON.stringify(hostile), { root: proj, write: false });
const vs = await A.verifyProof(JSON.stringify({ ...hostile, suite: { id: A.SUITE_ID, version: "99" } }), { root: proj, write: false });
const vx = await A.verifyProof(JSON.stringify({ ...hostile, before: { config: { family: "completion", settings: { api_key: "x" } } } }), { root: proj, write: false });
check("refuses non-JSON, other suite versions, out-of-range or unknown settings before running anything", !vbad.ok && !vh.ok && /outside what this tool can run/.test(vh.message) && !vs.ok && /suite version/.test(vs.message) && !vx.ok);

console.log("\nmeasurement in a real Python (part B)");
const candidates = [process.env.AU_TEST_PYTHON, "python3", "python"].filter(Boolean);
let py = null;
for (const c of candidates) { const r = spawnSync(c, ["-c", "import litellm, openai"], { encoding: "utf8", env: A.childEnv() }); if (r.status === 0) { py = c; break; } }
if (!py) console.log("  SKIP  no Python with litellm found (set AU_TEST_PYTHON to run this part)");
else {
  const t0 = Date.now();
  const res = await A.autotune({ root: proj, python: py, out: join(scratch, "out") });
  check(`autotune finishes (${((Date.now() - t0) / 1000).toFixed(0)} s)`, res.ok, res.message);
  if (res.ok) {
    const proof = JSON.parse(readFileSync(join(scratch, "out", "au-proof.json"), "utf8")), text = JSON.stringify(proof);
    check("current setting detected: completion(num_retries=2)", proof.before.config.id === "completion(num_retries=2)" && proof.before.source === "detected");
    check("the selected setting passes every rule", proof.after.passes === true && proof.after.failed_rules.length === 0);
    check("comparison uses only the five states", proof.comparison.every((r) => ["IMPROVED", "REGRESSED", "UNCHANGED", "UNMEASURED", "MISMATCH"].includes(r.state)));
    check("no outbound connection and no project-specific value in the proof", proof.network.outbound_blocked === 0 && !text.includes("acme") && !text.includes(scratch) && !/https?:/.test(text));
    check("exact package versions recorded", proof.packages.find((p) => p.name === "litellm").version && /^\d/.test(proof.packages.find((p) => p.name === "openai").version));
    if (proof.change === "patch") check("au-fix.patch written, applies, parses", existsSync(join(scratch, "out", "au-fix.patch")) && proof.patch.applies && proof.patch.parses);
    check("the project itself is unchanged", readFileSync(join(proj, "pkg", "llm.py"), "utf8") === SAMPLE);
    const v = await A.verifyProof(readFileSync(join(scratch, "out", "au-proof.json"), "utf8"), { root: proj, python: py, out: join(scratch, "out") });
    check("--verify in the same environment: reproduced", v.ok && v.record.verdict === "reproduced" && v.record.target_integrity === true, v.message);
  }
  const blocked = await A.runHarness(py, { base: "http://example.com", runs: [{ candidate: { id: "c", family: "completion", settings: { max_retries: 0 } }, scenario: "ok_200", run: "x1" }] }, 60_000);
  check("an outbound connection is refused and counted", blocked.outboundBlocked > 0 && blocked.runs[0]?.outcome === "error", { blocked: blocked.outboundBlocked, run: blocked.runs[0] });
}

rmSync(scratch, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed` : "\nAll autotune checks passed");
process.exit(failures ? 1 : 0);
