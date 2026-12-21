/**
 * `agent-universe-mcp autotune` — Retry Autotune for LiteLLM (+ the OpenAI SDK it uses underneath).
 *
 * 1. Detects the retry settings the project uses (or takes --current).
 * 2. Runs every candidate setting against a mock OpenAI-compatible server on 127.0.0.1, in the user's own Python,
 *    through a fixed scenario suite (recoveries, non-retryable 4xx, persistent failures). No LLM call, no API key,
 *    no outbound connection (refused at the socket level and counted).
 * 3. Keeps only candidates that pass every required rule, then picks the one with the fewest requests on persistent
 *    failure, then the shortest waits.
 * 4. Writes a before/after table, au-fix.patch (a template-based suggestion; never applied) and au-proof.json
 *    (a Verified Fix record built from an allowlist: exact versions, suite version, counts — no secret, path or name).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { homedir, hostname, platform as osPlatform, tmpdir, userInfo, arch as osArch } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { HARNESS_PY, SITES_PY } from "./autotune-harness.js";

// ── the suite ───────────────────────────────────────────────────────────────────────────────────────────────────────
export const SUITE_ID = "litellm-retry";
/** 2 (0.8.1): same scenarios as 1. --verify now refuses incomplete, unsealed or impossible proofs; records made by the
 *  0.8.0 verifier (suite 1), which could call an empty proof reproduced, are not accepted any more. */
export const SUITE_VERSION = "2";
export const RETRY_AFTER_S = 1;

type Step = number | "reset";
export interface Scenario { id: string; script: Step[]; then: Step; rule: "success_one_request" | "success" | "one_request" | "measure"; what: string }
export const SCENARIOS: Scenario[] = [
  { id: "ok_200", script: [], then: 200, rule: "success_one_request", what: "healthy server: one request, success" },
  { id: "recover_429", script: [429], then: 200, rule: "success", what: `one 429 (Retry-After: ${RETRY_AFTER_S}) then 200: must succeed, and must wait for Retry-After` },
  { id: "recover_500", script: [500], then: 200, rule: "success", what: "one 500 then 200: must succeed" },
  { id: "recover_503", script: [503, 503], then: 200, rule: "success", what: "two 503 then 200: must succeed" },
  { id: "recover_conn", script: ["reset"], then: 200, rule: "success", what: "connection dropped once, then 200: must succeed" },
  { id: "no_retry_400", script: [], then: 400, rule: "one_request", what: "400: must not be retried" },
  { id: "no_retry_401", script: [], then: 401, rule: "one_request", what: "401: must not be retried" },
  { id: "no_retry_404", script: [], then: 404, rule: "one_request", what: "404: must not be retried" },
  { id: "persist_429", script: [], then: 429, rule: "measure", what: `always 429 (Retry-After: ${RETRY_AFTER_S}): requests and time until the error` },
  { id: "persist_503", script: [], then: 503, rule: "measure", what: "always 503: requests and time until the error" },
  { id: "persist_conn", script: [], then: "reset", rule: "measure", what: "connection always dropped: requests and time until the error" },
];
const SCENARIO_BY_ID = new Map(SCENARIOS.map((s) => [s.id, s]));

// ── candidates ──────────────────────────────────────────────────────────────────────────────────────────────────────
export type Family = "completion" | "router" | "global";
export interface Settings { num_retries?: number; max_retries?: number; retry_strategy?: "constant_retry" | "exponential_backoff_retry"; deployment?: { max_retries?: number } }
export interface Candidate { id: string; family: Family; settings: Settings; explicit: boolean; patchable: boolean }
const RETRY_STRATEGIES = new Set(["constant_retry", "exponential_backoff_retry"]);

export function candidateId(family: Family, s: Settings): string {
  const parts: string[] = [];
  if (s.num_retries !== undefined) parts.push(`num_retries=${s.num_retries}`);
  if (s.max_retries !== undefined) parts.push(`max_retries=${s.max_retries}`);
  if (s.retry_strategy) parts.push(`retry_strategy=${s.retry_strategy}`);
  if (s.deployment?.max_retries !== undefined) parts.push(`deployment.max_retries=${s.deployment.max_retries}`);
  const body = parts.length ? parts.join(", ") : "defaults";
  return family === "completion" ? `completion(${body})` : family === "router" ? `Router(${body})` : `litellm.${body.replace(/, /g, "; litellm.")}`;
}
/** patchable: the setting can be written as keyword arguments of the call (a deployment's own settings cannot). */
export const make = (family: Family, settings: Settings, explicit = true): Candidate => ({ id: candidateId(family, settings), family, settings, explicit, patchable: family !== "global" && settings.deployment === undefined });

/** The search space for one family. Bounded on purpose: 0..3 retries covers every setting seen in practice. */
export function candidatesFor(family: Family, tenacity: boolean): Candidate[] {
  const out: Candidate[] = [];
  if (family === "completion") {
    out.push(make("completion", {}, false));
    for (const n of [0, 1, 2, 3]) out.push(make("completion", { max_retries: n }));
    for (const n of [1, 2, 3]) out.push(make("completion", { num_retries: n }));
    for (const n of [1, 2]) out.push(make("completion", { num_retries: n, max_retries: 0 }));
    if (tenacity) out.push(make("completion", { num_retries: 2, retry_strategy: "exponential_backoff_retry" }));
  } else if (family === "router") {
    out.push(make("router", {}, false));
    for (const n of [0, 1, 2, 3]) out.push(make("router", { num_retries: n }));
    for (const n of [0, 2]) out.push(make("router", { num_retries: 2, deployment: { max_retries: n } }));
    out.push(make("router", { num_retries: 0, deployment: { max_retries: 2 } }));
  } else {
    for (const n of [1, 2]) out.push(make("global", { num_retries: n }));
  }
  const seen = new Set<string>();
  return out.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

// ── the mock server ─────────────────────────────────────────────────────────────────────────────────────────────────
interface Hit { at: number; step: Step; retryCount: string | null }
export interface Mock { base: string; hits: Map<string, Hit[]>; close: () => Promise<void> }

const ERRORS: Record<number, [string, string]> = {
  400: ["invalid_request_error", "Bad request (mock)."], 401: ["invalid_request_error", "Invalid API key (mock)."],
  404: ["invalid_request_error", "Model not found (mock)."], 429: ["rate_limit_error", "Rate limit reached (mock)."],
  500: ["server_error", "Internal error (mock)."], 503: ["server_error", "Service unavailable (mock)."],
};
function okBody(): string {
  return JSON.stringify({ id: "chatcmpl-au-mock", object: "chat.completion", created: 1767000000, model: "au-mock",
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
}
export async function startMock(): Promise<Mock> {
  const hits = new Map<string, Hit[]>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const m = /^\/r\/([a-z0-9_]+)\/([a-z0-9]+)\/v1\/chat\/completions$/.exec(req.url ?? "");
      const scenario = m ? SCENARIO_BY_ID.get(m[1]!) : undefined;
      if (!m || !scenario || req.method !== "POST") { res.writeHead(404); res.end(); return; }
      const list = hits.get(m[2]!) ?? [];
      hits.set(m[2]!, list);
      const step = list.length < scenario.script.length ? scenario.script[list.length]! : scenario.then;
      const header = req.headers["x-stainless-retry-count"];
      list.push({ at: performance.now(), step, retryCount: typeof header === "string" && /^\d{1,3}$/.test(header) ? header : null });
      if (step === "reset") { req.socket.destroy(); return; }
      if (step === 200) { const body = okBody(); res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return; }
      const [type, message] = ERRORS[step] ?? ["server_error", "error (mock)"];
      const body = JSON.stringify({ error: { message, type, param: null, code: null } });
      const headers: Record<string, string | number> = { "content-type": "application/json", "content-length": Buffer.byteLength(body) };
      if (step === 429) headers["retry-after"] = String(RETRY_AFTER_S);
      res.writeHead(step, headers); res.end(body);
    });
  });
  server.keepAliveTimeout = 1000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { base: `http://127.0.0.1:${port}`, hits, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

// ── running the harness ─────────────────────────────────────────────────────────────────────────────────────────────
export interface Env { python: string; os: string; arch: string; packages: Record<string, string | null> }
export interface Run { candidate: string; scenario: string; run: string; outcome: string; error_class: string | null; status: number | null; wall_ms: number }
interface HarnessOut { env: Env | null; runs: Run[]; fatal: string | null; outboundBlocked: number; exitCode: number | null; stderrTail: string }

/** Environment for the child: an allowlist. No API key, token or proxy setting of the user's reaches it. */
export function childEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "VIRTUAL_ENV", "CONDA_PREFIX", "PYTHONPATH", "PYTHONHOME", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) if (source[key] !== undefined) env[key] = source[key];
  return { ...env, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1", LITELLM_LOCAL_MODEL_COST_MAP: "True", LITELLM_LOG: "CRITICAL", PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
}

let runCounter = 0;
const nextRunId = () => `r${(++runCounter).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export async function runHarness(python: string, job: Record<string, unknown>, timeoutMs: number): Promise<HarnessOut> {
  const dir = mkdtempSync(join(tmpdir(), "au-autotune-"));
  const script = join(dir, "au_harness.py");
  writeFileSync(script, HARNESS_PY);
  try {
    return await new Promise<HarnessOut>((resolve) => {
      const child = spawn(python, ["-B", script], { cwd: dir, env: childEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const out: HarnessOut = { env: null, runs: [], fatal: null, outboundBlocked: 0, exitCode: null, stderrTail: "" };
      let buffer = "";
      const timer = setTimeout(() => { out.fatal = out.fatal ?? "timeout"; child.kill("SIGKILL"); }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
          let msg: Record<string, unknown>; try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          if (msg.type === "env") out.env = msg as unknown as Env;
          else if (msg.type === "run") out.runs.push(msg as unknown as Run);
          else if (msg.type === "fatal") out.fatal = typeof msg.reason === "string" ? msg.reason : "fatal";
          else if (msg.type === "done") out.outboundBlocked = Number(msg.outbound_blocked) || 0;
        }
      });
      child.stderr.on("data", (chunk: Buffer) => { out.stderrTail = (out.stderrTail + chunk.toString("utf8")).slice(-2000); });
      child.on("error", () => { clearTimeout(timer); out.fatal = "python_not_found"; resolve(out); });
      child.on("close", (code) => { clearTimeout(timer); out.exitCode = code; resolve(out); });
      child.stdin.end(JSON.stringify(job));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── measuring ───────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Cell {
  scenario: string; outcome: string; error_class: string | null; status: number | null; requests: number; wall_ms: number;
  passed: boolean | null; early_after_retry_after: number; retry_count_headers: string | null;
}
export interface Measured { candidate: Candidate; cells: Record<string, Cell>; passes: boolean; failed_rules: string[]; failed_text: string[] }

export function cellFrom(run: Run, hits: Hit[]): Cell {
  const scenario = SCENARIO_BY_ID.get(run.scenario)!;
  const requests = hits.length;
  let early = 0;
  for (let i = 1; i < hits.length; i++) if (hits[i - 1]!.step === 429 && hits[i]!.at - hits[i - 1]!.at < RETRY_AFTER_S * 1000 * 0.9) early++;
  const ok = run.outcome === "ok";
  let passed: boolean | null = null;
  if (scenario.rule === "success_one_request") passed = ok && requests === 1;
  else if (scenario.rule === "success") passed = ok && (scenario.id !== "recover_429" || early === 0);
  else if (scenario.rule === "one_request") passed = !ok && requests === 1;
  const seq = hits.map((h) => h.retryCount ?? "-").join(",");
  return { scenario: run.scenario, outcome: run.outcome, error_class: run.error_class, status: run.status, requests, wall_ms: run.wall_ms, passed, early_after_retry_after: early, retry_count_headers: /\d/.test(seq) ? seq : null };
}
export function judge(candidate: Candidate, cells: Record<string, Cell>): Measured {
  const codes: string[] = [], text: string[] = [];
  const fail = (code: string, why: string) => { codes.push(code); text.push(why); };
  for (const s of SCENARIOS) {
    const cell = cells[s.id];
    if (!cell) { fail(`not_run:${s.id}`, `${s.id}: not run`); continue; }
    if (s.rule !== "measure" && !cell.passed) fail(`rule:${s.id}`, `${s.id}: ${s.what} (got ${cell.outcome === "ok" ? "success" : cell.error_class ?? "error"}, ${cell.requests} request${cell.requests === 1 ? "" : "s"})`);
  }
  if ((cells.persist_429?.early_after_retry_after ?? 0) > 0) fail("retry_after:persist_429", `persist_429: sent ${cells.persist_429!.early_after_retry_after} request(s) before Retry-After elapsed`);
  // a failure must surface as the library's typed error, so `except litellm.RateLimitError` and friends still work
  for (const s of SCENARIOS) { const cell = cells[s.id]; if (cell && cell.outcome === "error" && !TYPED_ERROR.test(cell.error_class ?? "")) fail(`untyped_error:${s.id}`, `${s.id}: failed with an untyped ${cell.error_class ?? "error"} instead of a typed error`); }
  return { candidate, cells, passes: codes.length === 0, failed_rules: codes, failed_text: text };
}

/** Class names of typed LiteLLM / OpenAI errors. A bare Exception (what LiteLLM raises when tenacity is missing) is not. */
export const TYPED_ERROR = /^(?!(?:Exception|Other|BaseException|RuntimeError|ValueError|TypeError)$)(?:[A-Z][A-Za-z0-9_]*(?:Error|Exception)|(?:[A-Z][A-Za-z0-9_]*)?Timeout)$/;
export const persistRequests = (m: Measured) => ["persist_429", "persist_503", "persist_conn"].reduce((a, id) => a + (m.cells[id]?.requests ?? 0), 0);
export const recoveryWait = (m: Measured) => ["recover_429", "recover_500", "recover_503", "recover_conn"].reduce((a, id) => a + (m.cells[id]?.wall_ms ?? 0), 0);
export const persistWait = (m: Measured) => ["persist_429", "persist_503", "persist_conn"].reduce((a, id) => a + (m.cells[id]?.wall_ms ?? 0), 0);

/** Ranking among candidates that pass: fewer requests on persistent failure, then shorter recovery, then shorter
 *  time to give up, then an explicit setting over relying on a library default, then the listed order. */
export function rank(measured: Measured[]): Measured[] {
  const order = new Map(measured.map((m, i) => [m.candidate.id, i]));
  const coarse = (ms: number) => Math.round(ms / 250);   // timing noise below 250 ms does not decide anything
  return measured.filter((m) => m.passes).sort((a, b) =>
    persistRequests(a) - persistRequests(b) || coarse(recoveryWait(a)) - coarse(recoveryWait(b)) || coarse(persistWait(a)) - coarse(persistWait(b)) ||
    Number(b.candidate.explicit) - Number(a.candidate.explicit) || order.get(a.candidate.id)! - order.get(b.candidate.id)!);
}

export async function measure(python: string, candidates: Candidate[], opts: { workers?: number; timeoutMs?: number } = {}): Promise<{ env: Env | null; measured: Measured[]; fatal: string | null; outboundBlocked: number; stderrTail: string }> {
  const mock = await startMock();
  try {
    const parallel = candidates.filter((c) => c.family !== "global"), sequential = candidates.filter((c) => c.family === "global");
    const jobs: Array<{ job: Record<string, unknown>; ids: Map<string, [Candidate, string]> }> = [];
    const plan = (list: Candidate[]) => { const ids = new Map<string, [Candidate, string]>(); const runs = list.flatMap((c) => SCENARIOS.map((s) => { const run = nextRunId(); ids.set(run, [c, s.id]); return { candidate: { id: c.id, family: c.family, settings: c.settings }, scenario: s.id, run }; })); return { runs, ids }; };
    if (parallel.length) { const p = plan(parallel); jobs.push({ job: { base: mock.base, runs: p.runs, mode: "parallel", workers: opts.workers ?? 8, timeout_s: 20 }, ids: p.ids }); }
    for (const c of sequential) { const p = plan([c]); jobs.push({ job: { base: mock.base, runs: p.runs.map((r) => ({ ...r, candidate: { ...r.candidate, family: "completion", settings: {} } })), mode: "sequential", globals: c.settings, timeout_s: 20 }, ids: p.ids }); }
    const outs = await Promise.all(jobs.map((j) => runHarness(python, j.job, opts.timeoutMs ?? 240_000)));
    const fatal = outs.find((o) => o.fatal)?.fatal ?? null;
    const byCandidate = new Map<string, Record<string, Cell>>();
    for (const [index, out] of outs.entries()) for (const run of out.runs) {
      const meta = jobs[index]!.ids.get(run.run); if (!meta) continue;
      const cells = byCandidate.get(meta[0].id) ?? {}; byCandidate.set(meta[0].id, cells);
      cells[meta[1]] = cellFrom({ ...run, candidate: meta[0].id }, mock.hits.get(run.run) ?? []);
    }
    return { env: outs[0]?.env ?? null, measured: candidates.map((c) => judge(c, byCandidate.get(c.id) ?? {})), fatal, outboundBlocked: outs.reduce((a, o) => a + o.outboundBlocked, 0), stderrTail: outs.map((o) => o.stderrTail).join("").slice(-2000) };
  } finally {
    await mock.close();
  }
}

// ── finding the current settings in the project (0.8.2: Python's own ast; symlinks are never followed) ────────────
export type SiteFamily = "completion" | "router" | "async" | "global";
export interface Site { file: string; line: number; callee: string; family: SiteFamily; settings: Settings | null; rewrite: boolean; reason: string | null }
export interface Rewrite { file: string; before: string; after: string; sites: number }
export interface Scan { ok: boolean; sites: Site[]; rewrites: Rewrite[]; unreadable: number; pythonTooOld: boolean }
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "env", ".env", "__pycache__", "site-packages", "dist", "build", ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", "au-autotune"]);

/** .py files under root, as forward-slash paths relative to root's real path. Symbolic links — to files or folders,
 *  inside or outside the project — are skipped, and every file's real path must lie under the root's real path. */
export function pythonFiles(root: string, limit = 3000): string[] {
  let base: string;
  try { base = realpathSync(root); } catch { return []; }
  const out: string[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 8 || out.length >= limit) return;
    let entries: Dirent[]; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (out.length >= limit) return;
      if (d.isSymbolicLink()) continue;
      const full = join(dir, d.name), r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name) && !d.name.startsWith(".")) walk(full, r, depth + 1); continue; }
      if (!d.isFile() || !d.name.endsWith(".py")) continue;
      try {
        const st = lstatSync(full); if (!st.isFile() || st.size > 1_000_000) continue;
        const real = realpathSync(full); if (real !== base && !real.startsWith(base + sep)) continue;
      } catch { continue; }
      out.push(r);
    }
  };
  walk(base, "", 0);
  return out;
}

export async function scanProject(python: string, root: string, job: { family?: Family; before?: Settings; after?: Settings } = {}): Promise<Scan> {
  let base: string; try { base = realpathSync(root); } catch { return { ok: false, sites: [], rewrites: [], unreadable: 0, pythonTooOld: false }; }
  const files = pythonFiles(base);
  if (!files.length) return { ok: true, sites: [], rewrites: [], unreadable: 0, pythonTooOld: false };
  const raw = await runSnippet(python, SITES_PY, JSON.stringify({ root: base, files, family: job.family ?? null, before: job.before ?? null, after: job.after ?? null }));
  let data: { python_ok?: boolean; files?: Array<Record<string, unknown>> };
  try { data = JSON.parse(raw) as typeof data; } catch { return { ok: false, sites: [], rewrites: [], unreadable: 0, pythonTooOld: false }; }
  const sites: Site[] = [], rewrites: Rewrite[] = [];
  let unreadable = 0;
  for (const f of data.files ?? []) {
    const file = String(f.file);
    if (!files.includes(file)) continue;
    if (f.error) { unreadable++; continue; }
    for (const g of (f.globals ?? []) as Array<Record<string, unknown>>) {
      const settings = g.key === "retry_strategy" ? (typeof g.value === "string" && RETRY_STRATEGIES.has(g.value) ? { retry_strategy: g.value as Settings["retry_strategy"] } : null) : Number.isInteger(g.value) ? { [String(g.key)]: g.value as number } as Settings : null;
      sites.push({ file, line: Number(g.line), callee: "litellm", family: "global", settings, rewrite: false, reason: "process_wide" });
    }
    for (const s of (f.sites ?? []) as Array<Record<string, unknown>>) {
      const settings = s.settings === null ? null : settingsFrom(s.settings);
      sites.push({ file, line: Number(s.line), callee: String(s.callee), family: s.family as SiteFamily, settings, rewrite: s.rewrite === true, reason: typeof s.reason === "string" ? s.reason : null });
    }
    if (typeof f.after_text === "string" && typeof f.before_text === "string") rewrites.push({ file, before: f.before_text, after: f.after_text, sites: ((f.sites ?? []) as Array<Record<string, unknown>>).filter((s) => s.rewrite === true).length });
    else if (f.rewrite_error) for (const s of sites) if (s.file === file && s.rewrite) { s.rewrite = false; s.reason = `rewrite_${String(f.rewrite_error)}`; }
  }
  return { ok: true, sites, rewrites, unreadable, pythonTooOld: data.python_ok === false };
}

/** "num_retries=2" / "max_retries=2, retry_strategy=exponential_backoff_retry" -> Settings (allowlisted keys and values only). */
export function parseSettings(text: string): Settings | null {
  const s: Settings = {};
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(num_retries|max_retries|retry_strategy)=(.+)$/.exec(part);
    if (!m) return null;
    if (m[1] === "retry_strategy") { if (!RETRY_STRATEGIES.has(m[2]!)) return null; s.retry_strategy = m[2] as Settings["retry_strategy"]; }
    else { if (!/^\d{1,2}$/.test(m[2]!) || Number(m[2]) > 10) return null; s[m[1] as "num_retries" | "max_retries"] = Number(m[2]); }
  }
  return s;
}

// ── the patch (0.8.2: end-of-file, missing final newline and CRLF handled; checked with git apply / patch) ────────
const NO_EOL = "\u0000no-eol";
function linesOf(text: string): string[] {
  if (text === "") return [];
  const eol = text.endsWith("\n"), lines = (eol ? text.slice(0, -1) : text).split("\n");
  if (!eol) lines[lines.length - 1] += NO_EOL;          // so "x" and "x\n" never compare equal
  return lines;
}
type Op = [" " | "-" | "+", string];
function diffOps(a: string[], b: string[]): Op[] {
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0; while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const x = a.slice(p, a.length - q), y = b.slice(p, b.length - q);
  const L: number[][] = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i]![j] = x[i] === y[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const mid: Op[] = []; let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { mid.push([" ", x[i]!]); i++; j++; }
    else if (i < x.length && (j === y.length || L[i + 1]![j]! >= L[i]![j + 1]!)) { mid.push(["-", x[i]!]); i++; }
    else { mid.push(["+", y[j]!]); j++; }
  }
  return [...a.slice(0, p).map((l): Op => [" ", l]), ...mid, ...a.slice(a.length - q).map((l): Op => [" ", l])];
}
/** A git-compatible unified diff of one file (paths relative to the project folder). */
export function unifiedDiff(file: string, before: string, after: string, context = 3): string {
  const ops = diffOps(linesOf(before), linesOf(after));
  const changed = ops.map((o, k) => (o[0] === " " ? -1 : k)).filter((k) => k >= 0);
  if (!changed.length) return "";
  const groups: Array<[number, number]> = [];
  for (const k of changed) { const g = groups[groups.length - 1]; if (g && k - g[1] <= 2 * context + 1) g[1] = k; else groups.push([k, k]); }
  const out = [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`];
  const oldBefore = (k: number) => ops.slice(0, k).filter((o) => o[0] !== "+").length, newBefore = (k: number) => ops.slice(0, k).filter((o) => o[0] !== "-").length;
  for (const [s, e] of groups) {
    const from = Math.max(0, s - context), to = Math.min(ops.length, e + context + 1), part = ops.slice(from, to);
    const oldCount = part.filter((o) => o[0] !== "+").length, newCount = part.filter((o) => o[0] !== "-").length;
    const oldStart = oldCount ? oldBefore(from) + 1 : oldBefore(from), newStart = newCount ? newBefore(from) + 1 : newBefore(from);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const [op, line] of part) {
      out.push(`${op}${line.endsWith(NO_EOL) ? line.slice(0, -NO_EOL.length) : line}`);
      if (line.endsWith(NO_EOL)) out.push("\\ No newline at end of file");
    }
  }
  return out.join("\n") + "\n";
}
export const buildPatch = (rewrites: Rewrite[]) => rewrites.map((r) => unifiedDiff(r.file, r.before, r.after)).join("");

const has = (cmd: string) => spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;
/** Applies the patch to a copy of the original files with the real tool (git apply, else patch) and compares the
 *  result with the intended text byte for byte. Never touches the project. */
export function checkPatch(rewrites: Rewrite[], patch: string): { applies: boolean; checked_with: "git" | "patch" | null } {
  const tool = has("git") ? "git" : has("patch") ? "patch" : null;
  if (!tool || !patch) return { applies: false, checked_with: tool };
  const work = mkdtempSync(join(tmpdir(), "au-patch-")), tree = join(work, "tree"), file = join(work, "au-fix.patch");
  try {
    for (const r of rewrites) { const p = join(tree, ...r.file.split("/")); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, r.before); }
    writeFileSync(file, patch);
    const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: tree, stdio: "ignore", timeout: 30_000, env: { PATH: process.env.PATH ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1" } }).status === 0;
    const ok = tool === "git"
      ? run("git", ["init", "-q"]) && run("git", ["-c", "core.autocrlf=false", "apply", "--check", file]) && run("git", ["-c", "core.autocrlf=false", "apply", file])
      : run("patch", ["-p1", "--dry-run", "-s", "-i", file]) && run("patch", ["-p1", "-s", "-i", file]);
    const same = ok && rewrites.every((r) => readFileSync(join(tree, ...r.file.split("/")), "utf8") === r.after);
    return { applies: same, checked_with: tool };
  } finally { rmSync(work, { recursive: true, force: true }); }
}
/** How to apply from the project folder. Inside a larger git repository `git apply` run from a subfolder skips the
 *  files silently, so the instruction names --directory (or patch -p1). */
export function applyInstruction(root: string, patchPath: string): string {
  const prefix = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: root, encoding: "utf8", timeout: 10_000 });
  const p = prefix.status === 0 ? prefix.stdout.trim().replace(/\/$/, "") : "";
  return p ? `patch -p1 < ${patchPath}   (or, from the repository top: git apply --directory=${p} ${p}/${patchPath})` : `git apply ${patchPath}   (check first: git apply --check ${patchPath})`;
}

// ── before / after ──────────────────────────────────────────────────────────────────────────────────────────────────
export type State = "IMPROVED" | "REGRESSED" | "UNCHANGED" | "UNMEASURED" | "MISMATCH";
export interface Row { metric: string; unit: string; before: number | null; after: number | null; state: State }
const sum = (m: Measured, ids: string[], f: (c: Cell) => number) => (ids.every((id) => m.cells[id]) ? ids.reduce((a, id) => a + f(m.cells[id]!), 0) : null);
const lowerIsBetter = (before: number | null, after: number | null, tolerance = 0): State =>
  before === null || after === null ? "UNMEASURED" : Math.abs(after - before) <= tolerance ? "UNCHANGED" : after < before ? "IMPROVED" : "REGRESSED";
const timeTolerance = (a: number | null, b: number | null) => Math.max(300, 0.2 * Math.max(a ?? 0, b ?? 0));
export function compare(before: Measured, after: Measured): Row[] {
  const rows: Row[] = [];
  const add = (metric: string, unit: string, f: (m: Measured) => number | null, tol?: (a: number | null, b: number | null) => number) => {
    const b = f(before), a = f(after); rows.push({ metric, unit, before: b, after: a, state: lowerIsBetter(b, a, tol ? tol(b, a) : 0) });
  };
  add("required_rules_failed", "rules", (m) => m.failed_rules.length);
  for (const id of ["persist_429", "persist_503", "persist_conn"]) add(`requests_until_error:${id}`, "observed HTTP requests", (m) => m.cells[id]?.requests ?? null);
  add("extra_requests_on_4xx", "observed HTTP requests", (m) => sum(m, ["no_retry_400", "no_retry_401", "no_retry_404"], (c) => c.requests - 1));
  add("requests_before_retry_after", "observed HTTP requests", (m) => m.cells.persist_429?.early_after_retry_after ?? null);
  add("untyped_errors", "scenarios", (m) => m.failed_rules.filter((r) => r.startsWith("untyped_error:")).length);
  add("time_to_recover", "ms (4 recovery scenarios)", (m) => sum(m, ["recover_429", "recover_500", "recover_503", "recover_conn"], (c) => c.wall_ms), timeTolerance);
  add("time_until_error", "ms (3 persistent failures)", (m) => sum(m, ["persist_429", "persist_503", "persist_conn"], (c) => c.wall_ms), timeTolerance);
  const classes = (m: Measured) => SCENARIOS.filter((s) => m.cells[s.id]?.outcome === "error").map((s) => `${s.id}=${m.cells[s.id]!.error_class}`).join(";");
  const cb = classes(before), ca = classes(after);
  rows.push({ metric: "error_classes", unit: "classes raised", before: null, after: null, state: cb === ca ? "UNCHANGED" : !before.failed_rules.some((r) => r.startsWith("untyped")) && !after.failed_rules.some((r) => r.startsWith("untyped")) ? "MISMATCH" : lowerIsBetter(before.failed_rules.filter((r) => r.startsWith("untyped")).length, after.failed_rules.filter((r) => r.startsWith("untyped")).length) });
  return rows;
}
/** Measurably better: passes more rules, or fewer requests, or a clearly shorter time — never worse on any rule. */
export function isImprovement(rows: Row[]): boolean {
  return rows.some((r) => r.state === "IMPROVED") && !rows.some((r) => r.state === "REGRESSED" && !r.metric.startsWith("time_"));
}

// ── au-proof.json: built from an allowlist, then checked twice ─────────────────────────────────────────────────────
export const PROOF_SCHEMA = "au-verified-fix/1";
const VERSION_RE = /^\d+(?:\.\d+){1,3}(?:[.-]?(?:a|b|rc|post|dev)\d{1,4})?$/;
const OS_ALLOW = new Set(["Linux", "Darwin", "Windows"]), ARCH_ALLOW = new Set(["x86_64", "AMD64", "amd64", "arm64", "aarch64", "ARM64", "i686", "x86"]);
const cleanVersion = (v: unknown) => (typeof v === "string" && v.length <= 24 && VERSION_RE.test(v) ? v : v == null ? null : "unrecognized");
export const BILLING_NOTE = "Counts are HTTP requests received by a local mock server. Whether a provider bills a failed request (429, 5xx, dropped connection) was not measured.";
export const SELECTION_RULE = "Keep candidates that pass every required rule (recover from each transient failure, wait for Retry-After, never retry 400/401/404, fail with a typed error). Among them pick the fewest requests until a persistent failure surfaces, then the shortest recovery time, then the shortest time until the error, then an explicit setting over a library default.";

export function cellOut(c: Cell | undefined) {
  if (!c) return null;
  return { passed: c.passed, outcome: c.outcome === "ok" ? "ok" : c.outcome === "error" ? "error" : "wrong_content", error_class: c.error_class, status: c.status, requests: c.requests, wall_ms: c.wall_ms, requests_before_retry_after: c.early_after_retry_after, retry_count_headers: c.retry_count_headers };
}
export function sideOut(m: Measured, source: "detected" | "given" | "default" | "selected") {
  return { config: { id: m.candidate.id, family: m.candidate.family, settings: m.candidate.settings }, source, passes: m.passes, failed_rules: m.failed_rules, cells: Object.fromEntries(SCENARIOS.map((s) => [s.id, cellOut(m.cells[s.id])])) };
}
export function environmentOut(env: Env | null) {
  const pk = env?.packages ?? {};
  return {
    environment: { os: OS_ALLOW.has(env?.os ?? "") ? env!.os : "Other", arch: ARCH_ALLOW.has(env?.arch ?? "") ? env!.arch : "Other", python: cleanVersion(env?.python) ?? "unknown", node: cleanVersion(process.versions.node) ?? "unknown" },
    packages: ["litellm", "openai", "httpx", "tenacity"].map((name) => ({ ecosystem: "pypi", name, version: cleanVersion(pk[name]) })),
  };
}
export const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export function seal<T extends Record<string, unknown>>(record: T): T & { proof_sha256: string } {
  const { proof_sha256: _drop, ...rest } = record as T & { proof_sha256?: string };
  return { ...(rest as T), proof_sha256: sha256(canonical(rest)) };
}

/** Second layer: every string in the record must be one of the shapes the tool itself produces. */
const STRING_SHAPES: RegExp[] = [
  VERSION_RE, /^\d{4}-\d{2}-\d{2}$/, /^[0-9a-f]{64}$/, /^[0-9,-]{1,64}$/,
  /^(?:completion|Router)\((?:defaults|(?:num_retries=\d{1,2}|max_retries=\d{1,2}|retry_strategy=(?:constant_retry|exponential_backoff_retry)|deployment\.max_retries=\d{1,2})(?:, (?:num_retries=\d{1,2}|max_retries=\d{1,2}|retry_strategy=(?:constant_retry|exponential_backoff_retry)|deployment\.max_retries=\d{1,2}))*)\)$/,
  /^litellm\.num_retries=\d{1,2}$/, /^(?:rule|untyped_error|not_run):[a-z0-9_]{2,20}$/, /^retry_after:persist_429$/,
  /^(?:requests_until_error):[a-z0-9_]{2,20}$/, /^[A-Za-z_][A-Za-z0-9_]{0,63}$/,
];
const FIXED_STRINGS = new Set([PROOF_SCHEMA, SUITE_ID, "au-proof/1", BILLING_NOTE, SELECTION_RULE, "127.0.0.1", "observed HTTP requests", "ms (4 recovery scenarios)", "ms (3 persistent failures)", "classes raised", "rules", "scenarios", "agent-universe-mcp", ...SCENARIOS.map((s) => s.what)]);
export function privacyProblems(record: unknown, forbidden: string[]): string[] {
  const problems: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v === "string") { if (!FIXED_STRINGS.has(v) && !STRING_SHAPES.some((re) => re.test(v))) problems.push(`${path}: value outside the allowlist`); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (!/^[a-z0-9_]{1,40}$/.test(k) && !SCENARIO_BY_ID.has(k)) problems.push(`${path}: key outside the allowlist`); walk(x, `${path}.${k}`); }
  };
  walk(record, "$");
  // third layer: nothing machine- or person-specific anywhere in the serialized text
  const text = JSON.stringify(record), lower = text.toLowerCase(), tokens = new Set(lower.split(/[^a-z0-9._-]+/));
  for (const f of forbidden) {
    if (!f || f.length < 3) continue;
    const hit = /[\\/:]/.test(f) ? lower.includes(f.toLowerCase()) || lower.includes(JSON.stringify(f).slice(1, -1).toLowerCase()) : tokens.has(f.toLowerCase());
    if (hit) problems.push("contains a machine- or project-specific value");
  }
  if (/https?:|\/\/|[A-Za-z]:\\\\|\\\\\\\\|\/(?:home|Users|tmp|var|etc|opt|root)\b|sk-[A-Za-z0-9]/.test(text)) problems.push("contains a URL, a path or a key-like value");
  return [...new Set(problems)];
}
export function forbiddenValues(root: string): string[] {
  const values = new Set<string>();
  const add = (v: string | undefined) => { if (v && v.length >= 3) values.add(v); };
  add(homedir()); add(tmpdir()); add(root); add(hostname());
  try { add(userInfo().username); } catch { /* no user name on this platform */ }
  const base = root.split(/[\\/]/).filter(Boolean).pop();
  const harmless = new Set(["litellm", "openai", "httpx", "tenacity", "completion", "router", "defaults", "python", "app", "src", "project"]);
  if (base && base.length >= 4 && !harmless.has(base.toLowerCase())) add(base);
  return [...values];
}

// ── finding Python ──────────────────────────────────────────────────────────────────────────────────────────────────
export function pythonCandidates(root: string, given?: string): Array<{ cmd: string; label: string }> {
  if (given) return [{ cmd: given, label: "--python" }];
  const win = osPlatform() === "win32", out: Array<{ cmd: string; label: string }> = [];
  for (const dir of [".venv", "venv", "env"]) {
    const p = win ? join(root, dir, "Scripts", "python.exe") : join(root, dir, "bin", "python");
    if (existsSync(p)) out.push({ cmd: p, label: `project ${dir}` });
  }
  if (process.env.VIRTUAL_ENV) out.push({ cmd: win ? join(process.env.VIRTUAL_ENV, "Scripts", "python.exe") : join(process.env.VIRTUAL_ENV, "bin", "python"), label: "active virtualenv" });
  out.push({ cmd: win ? "python" : "python3", label: "python on PATH" }, { cmd: win ? "py" : "python", label: "python on PATH" });
  return out;
}

// ── one autotune run ────────────────────────────────────────────────────────────────────────────────────────────────
export interface AutotuneOptions { root: string; python?: string; current?: string; family?: Family; out?: string; write?: boolean; workers?: number }
export interface AutotuneResult {
  ok: boolean; message: string; python_label: string | null; env: Env | null; outboundBlocked: number;
  sites: Site[]; before: Measured | null; after: Measured | null; ranked: Measured[]; measured: Measured[]; rows: Row[];
  change: "patch" | "no_change" | "manual"; patch: string | null; patchCheck: { files: number; sites: number; applies: boolean; parses: boolean; checked_with: "git" | "patch" | null } | null;
  proof: Record<string, unknown> | null; files: string[]; findings: string[]; instruction: string | null;
}

function runSnippet(python: string, code: string, input: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "au-autotune-")), script = join(dir, "au_check.py");
  writeFileSync(script, code);
  return new Promise((resolve) => {
    const child = spawn(python, ["-B", script], { cwd: dir, env: childEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = ""; child.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.on("error", () => { rmSync(dir, { recursive: true, force: true }); resolve(""); });
    child.on("close", () => { rmSync(dir, { recursive: true, force: true }); resolve(out); });
    child.stdin.end(input);
  });
}

/** Facts this run measured, phrased from the cells (nothing here comes from documentation). */
export function findings(measured: Measured[], before: Measured | null): string[] {
  const out: string[] = [];
  const retried4xx = (m: Measured) => Math.max(...["no_retry_400", "no_retry_401", "no_retry_404"].map((id) => m.cells[id]?.requests ?? 1));
  if (before && before.candidate.family !== "router") {
    if (retried4xx(before) > 1) out.push(`${before.candidate.id} sent ${retried4xx(before)} requests for a 400/401/404 that cannot succeed.`);
    const early = before.cells.persist_429?.early_after_retry_after ?? 0;
    if (early) out.push(`${before.candidate.id} sent ${early} of ${before.cells.persist_429!.requests} requests before Retry-After elapsed on a persistent 429 (retry-count header ${before.cells.persist_429!.retry_count_headers ?? "-"}).`);
  }
  const nr = measured.filter((m) => m.candidate.family === "completion" && m.candidate.settings.num_retries);
  if (nr.length && nr.every((m) => retried4xx(m) > 1)) out.push(`Every num_retries setting tried (${nr.map((m) => m.candidate.id.replace(/^completion\(|\)$/g, "")).join("; ")}) also retried 400/401/404; max_retries alone did not.`);
  const untyped = measured.filter((m) => m.failed_rules.some((r) => r.startsWith("untyped_error:")));
  if (untyped.length) out.push(`With tenacity not installed, ${untyped.map((m) => m.candidate.id).join(", ")} raised a bare ${untyped[0]!.cells.persist_429?.error_class ?? "Exception"} for every failure, so except litellm.RateLimitError / AuthenticationError no longer matches.`);
  const g = measured.find((m) => m.candidate.family === "global");
  if (g && (g.cells.no_retry_400?.requests ?? 0) > 1 && (g.cells.no_retry_401?.requests ?? 0) === 1) out.push(`${g.candidate.id} applied to the first failing call in the process only (400: ${g.cells.no_retry_400!.requests} requests; the 401 that followed: 1 request).`);
  const r = measured.find((m) => m.candidate.id === "Router(num_retries=2, deployment.max_retries=0)"), r2 = measured.find((m) => m.candidate.id === "Router(num_retries=2)");
  if (r && r2 && r.cells.persist_503?.requests === r2.cells.persist_503?.requests) out.push("Router ignored the deployment's max_retries: the request count was the same with deployment.max_retries=0 and without it.");
  return out;
}

export async function autotune(opts: AutotuneOptions): Promise<AutotuneResult> {
  const result: AutotuneResult = { ok: false, message: "", python_label: null, env: null, outboundBlocked: 0, sites: [], before: null, after: null, ranked: [], measured: [], rows: [], change: "no_change", patch: null, patchCheck: null, proof: null, files: [], findings: [], instruction: null };
  if (opts.current !== undefined && !parseSettings(opts.current)) { result.message = `--current: use settings like "num_retries=2" or "max_retries=2, retry_strategy=exponential_backoff_retry" (got something else).`; return result; }
  // 1. Python with litellm (the same interpreter reads the project with its own ast)
  let env: Env | null = null, python: string | null = null;
  for (const c of pythonCandidates(opts.root, opts.python)) {
    const probe = await runHarness(c.cmd, { base: "http://127.0.0.1:9", runs: [] }, 60_000);
    if (probe.fatal === "python_not_found" || !probe.env) continue;
    env = probe.env; python = c.cmd; result.python_label = c.label;
    if (probe.fatal === "litellm_import_failed" || !env.packages.litellm) { result.env = env; result.message = `litellm is not installed in the ${c.label} (${c.cmd}). Pass --python with the interpreter your project uses.`; if (opts.python) return result; python = null; continue; }
    break;
  }
  if (!python || !env) { result.message = result.message || "No Python with litellm found (tried the project's .venv / venv, the active virtualenv and python on PATH). Pass --python <path>."; return result; }
  result.env = env;
  // 2. what the project uses now: only calls whose retry settings are literals count
  const scan = await scanProject(python, opts.root);
  if (!scan.ok) { result.message = "Could not read the project's Python files."; return result; }
  result.sites = scan.sites;
  const explicit = (f: SiteFamily) => scan.sites.filter((s) => s.family === f && s.settings && Object.keys(s.settings).length > 0);
  let family: Family = opts.family ?? "completion", beforeSettings: Settings = {}, source: "detected" | "given" | "default" = "default";
  if (opts.current !== undefined) { beforeSettings = parseSettings(opts.current)!; source = "given"; }
  else {
    if (!opts.family) family = explicit("router").length > explicit("completion").length ? "router" : !explicit("completion").length && !explicit("router").length && explicit("global").length ? "global" : "completion";
    const pool = explicit(family);
    if (pool.length) {
      const tally = new Map<string, { settings: Settings; n: number }>();
      for (const s of pool) { const k = canonical(s.settings); tally.set(k, { settings: s.settings!, n: (tally.get(k)?.n ?? 0) + 1 }); }
      beforeSettings = [...tally.values()].sort((a, b) => b.n - a.n)[0]!.settings; source = "detected";
    }
  }
  // 3. measure every candidate of the family, plus the current setting
  const tenacity = Boolean(env.packages.tenacity);
  const candidateFamily: Family = family === "global" ? "completion" : family;
  const pool = candidatesFor(candidateFamily, tenacity);
  const beforeCandidate = make(family, beforeSettings, Object.keys(beforeSettings).length > 0);
  if (!pool.some((c) => c.id === beforeCandidate.id)) pool.unshift(beforeCandidate);
  const run = await measure(python, pool, { workers: opts.workers });
  result.outboundBlocked = run.outboundBlocked; result.measured = run.measured;
  if (run.fatal) { result.message = `The measurement stopped (${run.fatal}).${run.stderrTail ? " Last output from Python:\n" + run.stderrTail.split("\n").slice(-6).join("\n") : ""}`; return result; }
  const before = run.measured.find((m) => m.candidate.id === beforeCandidate.id)!;
  result.before = before; result.findings = findings(run.measured, before);
  // 4. pick among settings a call's keyword arguments can express
  const ranked = rank(run.measured.filter((m) => m.candidate.family === candidateFamily));
  result.ranked = ranked;
  const best = ranked.filter((m) => m.candidate.patchable)[0] ?? null;
  if (!best) { result.message = "No candidate passed every required rule in this environment. See the candidate table."; }
  else {
    result.after = best;
    result.rows = compare(before, best);
    if (best.candidate.id === before.candidate.id || !isImprovement(result.rows)) result.change = "no_change";
    else if (family === "global") result.change = "manual";   // a process-wide setting is never rewritten
    else {
      // 5. rewrite only calls whose literal settings are exactly the measured ones, then check with git apply / patch
      const rescan = await scanProject(python, opts.root, { family, before: beforeSettings, after: best.candidate.settings });
      result.sites = rescan.sites;
      const patch = buildPatch(rescan.rewrites);
      if (patch) {
        const check = checkPatch(rescan.rewrites, patch);
        result.patch = patch;
        result.patchCheck = { files: rescan.rewrites.length, sites: rescan.rewrites.reduce((a, r) => a + r.sites, 0), applies: check.applies, parses: true, checked_with: check.checked_with };
        result.change = check.applies && check.checked_with ? "patch" : "manual";
      } else result.change = "manual";
    }
  }
  // 6. the proof; the generator holds itself to the verifier's rules
  const proof = buildProof({ env, before, after: result.after, source, change: result.change, rows: result.rows, measured: run.measured, outboundBlocked: run.outboundBlocked, patchCheck: result.change === "patch" ? result.patchCheck : null });
  if (result.after) {
    const own = proofProblems(proof);
    if (own.length) { result.message = `au-proof.json was not written: it does not pass its own checks (${own.slice(0, 3).join("; ")}).`; return result; }
  }
  const problems = privacyProblems(proof, forbiddenValues(opts.root));
  if (problems.length) { result.message = `au-proof.json was not written: ${problems.join("; ")}.`; return result; }
  result.proof = proof;
  // 7. files
  if (opts.write !== false) {
    const out = opts.out ?? join(opts.root, "au-autotune");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "au-proof.json"), `${JSON.stringify(proof, null, 2)}\n`); result.files.push(join(out, "au-proof.json"));
    if (result.patch && result.change === "patch") {
      writeFileSync(join(out, "au-fix.patch"), result.patch); result.files.push(join(out, "au-fix.patch"));
      result.instruction = applyInstruction(opts.root, relative(opts.root, join(out, "au-fix.patch")).split(sep).join("/") || "au-fix.patch");
    } else rmSync(join(out, "au-fix.patch"), { force: true });
    writeFileSync(join(out, "au-report.md"), renderReport(result, "md")); result.files.push(join(out, "au-report.md"));
  }
  result.ok = true;
  return result;
}
export const SUITE_RECORD = () => ({ id: SUITE_ID, version: SUITE_VERSION, retry_after_s: RETRY_AFTER_S, scenarios: SCENARIOS.map((s) => ({ id: s.id, rule: s.rule, what: s.what })), selection: SELECTION_RULE });
export interface ProofInput { env: Env | null; before: Measured; after: Measured | null; source: "detected" | "given" | "default"; change: AutotuneResult["change"]; rows: Row[]; measured: Measured[]; outboundBlocked: number; patchCheck: AutotuneResult["patchCheck"]; measuredOn?: string }
export function buildProof(i: ProofInput): Record<string, unknown> & { proof_sha256: string } {
  return seal({
    schema: PROOF_SCHEMA, record: "fix", kind: "retry_autotune",
    tool: { name: "agent-universe-mcp", version: TOOL_VERSION },
    suite: SUITE_RECORD(),
    measured_on: i.measuredOn ?? new Date().toISOString().slice(0, 10),
    ...environmentOut(i.env),
    before: sideOut(i.before, i.source),
    after: i.after ? sideOut(i.after, "selected") : null,
    change: i.change,
    comparison: i.rows,
    candidates: i.measured.map((m) => ({ id: m.candidate.id, passes: m.passes, requests_until_error: persistRequests(m), failed_rules: m.failed_rules })),
    billing: { measured: false, note: BILLING_NOTE },
    network: { mock: "127.0.0.1", outbound_blocked: i.outboundBlocked },
    patch: i.patchCheck ? { files: i.patchCheck.files, sites: i.patchCheck.sites, applies: i.patchCheck.applies, parses: i.patchCheck.parses, checked_with: i.patchCheck.checked_with } : null,
    privacy: { allowlist: "au-proof/1", layers: 3 },
  });
}
export let TOOL_VERSION = "0.0.0";
export const setToolVersion = (v: string) => { TOOL_VERSION = cleanVersion(v) ?? "0.0.0"; };

// ── the report ──────────────────────────────────────────────────────────────────────────────────────────────────────
const kwargText = (s: Settings) => [s.num_retries !== undefined ? `num_retries=${s.num_retries}` : "", s.max_retries !== undefined ? `max_retries=${s.max_retries}` : "", s.retry_strategy ? `retry_strategy="${s.retry_strategy}"` : ""].filter(Boolean).join(", ");
const SITE_REASON: Record<string, string> = {
  process_wide: "process-wide setting: not rewritten (change it by hand; it applies to every call, measured or not)",
  dynamic: "computed retry value: not rewritten", kwargs: "*args / **kwargs in the call: not rewritten", async: "acompletion: not measured by this suite",
  other_family: "other kind of call: not measured in this run", different_setting: "different setting from the measured one: left as it is",
  comment_in_span: "a comment sits between the arguments: not rewritten", python_too_old: "Python older than 3.9: not rewritten",
  nothing_to_rewrite: "no retry keyword to replace", empty_after: "the selected setting has no keyword to write",
  rewrite_does_not_parse: "rewrite did not parse: not rewritten", rewrite_check_failed: "rewrite changed more than the retry keywords: not rewritten",
};
const fmt = (n: number | null, unit: string) => (n === null ? "-" : unit.startsWith("ms") ? `${(n / 1000).toFixed(1)} s` : String(n));
const METRIC_LABEL: Record<string, string> = {
  required_rules_failed: "required rules failed", "requests_until_error:persist_429": "requests until error, 429 every time", "requests_until_error:persist_503": "requests until error, 503 every time",
  "requests_until_error:persist_conn": "requests until error, connection always dropped", extra_requests_on_4xx: "extra requests on 400/401/404", requests_before_retry_after: "requests sent before Retry-After",
  untyped_errors: "failures raised as a bare Exception", time_to_recover: "time to recover (4 transient failures)", time_until_error: "time until the error (3 persistent failures)", error_classes: "error classes raised",
};
export function renderReport(r: AutotuneResult, style: "text" | "md"): string {
  const L: string[] = [], md = style === "md";
  const pk = r.env?.packages ?? {};
  L.push(md ? "# AU Retry Autotune" : "AU Retry Autotune", "",
    `Measured: litellm ${pk.litellm ?? "?"}, openai ${pk.openai ?? "?"}, httpx ${pk.httpx ?? "?"}, tenacity ${pk.tenacity ?? "not installed"}, Python ${r.env?.python ?? "?"} (${r.python_label ?? "?"}). Suite ${SUITE_ID}/${SUITE_VERSION}: ${SCENARIOS.length} scenarios against a mock server on 127.0.0.1; outbound connections refused: ${r.outboundBlocked}. No API key, no LLM call.`, "");
  if (r.sites.length) {
    L.push(md ? "## Retry settings found in the project" : "Retry settings found in the project:");
    const shown = r.sites.filter((s) => s.family === "global" || s.rewrite || s.reason || (s.settings && Object.keys(s.settings).length));
    for (const s of shown.slice(0, 30)) {
      const what = s.family === "global" ? `litellm.${kwargText(s.settings ?? {}).replace(/, /g, "; litellm.") || "<retry setting>"}` : `${s.callee}(${s.settings ? kwargText(s.settings) : "<computed retry value>"})`;
      L.push(`${md ? "- " : "  "}${s.file}:${s.line}  ${what}  — ${s.rewrite ? "in au-fix.patch" : SITE_REASON[s.reason ?? ""] ?? "not changed"}`);
    }
    if (shown.length > 30) L.push(`  ... ${shown.length - 30} more`);
    if (r.sites.length > 20) L.push(`  ... ${r.sites.length - 20} more`);
    L.push("");
  }
  if (r.before && r.after) {
    L.push(md ? "## Before -> after" : "Before -> after:", "", `before: ${r.before.candidate.id}${r.before.passes ? "" : `  (fails ${r.before.failed_rules.length} required rule${r.before.failed_rules.length === 1 ? "" : "s"})`}`, `after:  ${r.after.candidate.id}`, "");
    const w = Math.max(...r.rows.map((x) => (METRIC_LABEL[x.metric] ?? x.metric).length));
    if (md) L.push("| metric | before | after | state |", "|---|---:|---:|---|");
    for (const row of r.rows) {
      const label = METRIC_LABEL[row.metric] ?? row.metric;
      if (row.metric === "error_classes") { if (md) L.push(`| ${label} | | | ${row.state} |`); else L.push(`  ${label.padEnd(w)}  ${"".padStart(8)}  ${"".padStart(8)}  ${row.state}`); continue; }
      if (md) L.push(`| ${label} | ${fmt(row.before, row.unit)} | ${fmt(row.after, row.unit)} | ${row.state} |`);
      else L.push(`  ${label.padEnd(w)}  ${fmt(row.before, row.unit).padStart(8)}  ${fmt(row.after, row.unit).padStart(8)}  ${row.state}`);
    }
    L.push("", "Requests are HTTP requests seen by the mock server, not billed cost: whether a provider bills a failed request was not measured.", "");
    if (!r.before.passes) { L.push(md ? "### Why the current setting fails" : "Why the current setting fails:"); for (const t of r.before.failed_text) L.push(`${md ? "- " : "  - "}${t}`); L.push(""); }
  }
  if (r.findings.length) { L.push(md ? "## Measured in this environment" : "Measured in this environment:"); for (const f of r.findings) L.push(`${md ? "- " : "  - "}${f}`); L.push(""); }
  L.push(md ? "## Candidates" : "Candidates (requests until error: 429 / 503 / dropped connection):");
  for (const m of r.measured) {
    const req = ["persist_429", "persist_503", "persist_conn"].map((id) => m.cells[id]?.requests ?? "-").join("/");
    L.push(`${md ? "- " : "  "}${m.passes ? "PASS" : "fail"}  ${m.candidate.id}  ${req}${m.passes ? "" : `  — ${m.failed_rules.length} rule${m.failed_rules.length === 1 ? "" : "s"} failed`}${r.after && m.candidate.id === r.after.candidate.id ? "  <- selected" : ""}`);
  }
  L.push("");
  if (r.change === "patch" && r.patchCheck) L.push(`au-fix.patch: ${r.patchCheck.sites} call site(s) in ${r.patchCheck.files} file(s), only calls whose literal settings are the measured "before"; applied with ${r.patchCheck.checked_with} to a copy and compared byte for byte, and every LiteLLM call re-parsed. Nothing was changed in your project. Review it, then: ${r.instruction ?? "git apply au-autotune/au-fix.patch"}`);
  else if (r.change === "manual" && r.after) L.push(`No patch written${r.patchCheck && !r.patchCheck.checked_with ? " (neither git nor patch is available to check one)" : r.patchCheck && !r.patchCheck.applies ? " (the patch did not apply cleanly to a copy)" : ""}. Set ${kwargText(r.after.candidate.settings) || "the library defaults"} by hand where you call ${r.after.candidate.family === "router" ? "Router(...)" : "litellm.completion(...)"}${r.sites.some((s) => s.family === "global") ? ", and remove the process-wide litellm retry setting listed above" : ""}.`);
  else if (r.after) L.push(`No change needed: ${r.before?.candidate.id} is as good as the best candidate on every measured row.`);
  L.push("", `To check this result on another machine: npx -y agent-universe-mcp autotune --verify au-autotune/au-proof.json`);
  return L.join("\n") + "\n";
}

// ── proof validation (0.8.1): what a fix record must satisfy before anything is run ────────────────────────────────
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/, HEADERS_RE = /^[0-9-]{1,3}(?:,[0-9-]{1,3}){0,59}$/;
const isInt = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const HTTP_STATUS: Record<string, number> = { no_retry_400: 400, no_retry_401: 401, no_retry_404: 404, persist_429: 429, persist_503: 503 };

/** One claimed cell -> problems. The mock server's script decides what can and cannot happen in each scenario. */
export function cellProblems(scenarioId: string, raw: unknown): string[] {
  const s = SCENARIO_BY_ID.get(scenarioId)!, at = scenarioId, out: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [`${at}: no measurement`];
  const c = raw as Record<string, unknown>;
  const keys = ["passed", "outcome", "error_class", "status", "requests", "wall_ms", "requests_before_retry_after", "retry_count_headers"];
  if (Object.keys(c).some((k) => !keys.includes(k)) || keys.some((k) => !(k in c))) out.push(`${at}: fields are not exactly ${keys.join(", ")}`);
  if (!isInt(c.requests, 1, 60)) return [...out, `${at}: requests must be a whole number from 1 to 60 (every scenario reaches the server at least once)`];
  const requests = c.requests;
  if (c.outcome !== "ok" && c.outcome !== "error" && c.outcome !== "wrong_content") out.push(`${at}: unknown outcome`);
  if (c.outcome === "error") {
    if (typeof c.error_class !== "string" || !IDENT_RE.test(c.error_class)) out.push(`${at}: an error needs an error class name`);
    if (c.status !== null && !isInt(c.status, 100, 599)) out.push(`${at}: status must be null or an HTTP status`);
    const expected = HTTP_STATUS[scenarioId];
    if (expected !== undefined && c.status !== null && c.status !== expected) out.push(`${at}: status ${String(c.status)} cannot come from a server that answers ${expected}`);
  } else if (c.error_class !== null || c.status !== null) out.push(`${at}: a success has no error class or status`);
  if (!isInt(c.wall_ms, 0, 600_000)) out.push(`${at}: wall_ms must be a whole number of milliseconds`);
  if (!isInt(c.requests_before_retry_after, 0, requests - 1)) out.push(`${at}: requests_before_retry_after must be between 0 and requests - 1`);
  else if (c.requests_before_retry_after > 0 && !s.script.includes(429) && s.then !== 429) out.push(`${at}: no 429 in this scenario, so nothing can be early`);
  if (c.retry_count_headers !== null && (typeof c.retry_count_headers !== "string" || !HEADERS_RE.test(c.retry_count_headers) || c.retry_count_headers.split(",").length !== requests)) out.push(`${at}: retry_count_headers must have one entry per request`);
  // what the mock makes possible
  const okAt = s.then === 200 ? s.script.length + 1 : null;
  if (c.outcome === "ok" || c.outcome === "wrong_content") {
    if (okAt === null) out.push(`${at}: the server never answers 200 here, so this cannot succeed`);
    else if (requests !== okAt) out.push(`${at}: a success here takes exactly ${okAt} request${okAt === 1 ? "" : "s"}`);
  } else if (c.outcome === "error" && okAt !== null && requests >= okAt) out.push(`${at}: request ${okAt} is answered with 200, so an error after ${requests} requests is impossible`);
  const early = isInt(c.requests_before_retry_after, 0, 60) ? c.requests_before_retry_after : 0;
  const expectedPassed = s.rule === "measure" ? null : s.rule === "success_one_request" ? c.outcome === "ok" && requests === 1 : s.rule === "success" ? c.outcome === "ok" && (scenarioId !== "recover_429" || early === 0) : c.outcome !== "ok" && requests === 1;
  if (c.passed !== expectedPassed) out.push(`${at}: passed must be ${String(expectedPassed)} for these values`);
  return out;
}
const asCell = (id: string, c: Record<string, unknown>): Cell => ({ scenario: id, outcome: String(c.outcome), error_class: (c.error_class as string | null) ?? null, status: (c.status as number | null) ?? null, requests: c.requests as number, wall_ms: c.wall_ms as number, passed: (c.passed as boolean | null) ?? null, early_after_retry_after: c.requests_before_retry_after as number, retry_count_headers: (c.retry_count_headers as string | null) ?? null });

/** Everything a fix record must satisfy before --verify runs it. An empty list means: complete, sealed, possible.
 *  0.8.3: never throws (a malformed record is a problem, not a crash), every object must have exactly its own keys,
 *  constants must equal this tool's, and contradictions between fields are refused. */
export function proofProblems(proof: unknown): string[] {
  try { return proofProblemsInner(proof); } catch { return ["the record is malformed"]; }
}
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const exactKeys = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const FIX_KEYS = ["schema", "record", "kind", "tool", "suite", "measured_on", "environment", "packages", "before", "after", "change", "comparison", "candidates", "billing", "network", "patch", "privacy", "proof_sha256"];
const CANDIDATE_ID = /^(?:(?:completion|Router)\((?:defaults|(?:num_retries=\d{1,2}|max_retries=\d{1,2}|retry_strategy=(?:constant_retry|exponential_backoff_retry)|deployment\.max_retries=\d{1,2})(?:, (?:num_retries=\d{1,2}|max_retries=\d{1,2}|retry_strategy=(?:constant_retry|exponential_backoff_retry)|deployment\.max_retries=\d{1,2}))*)\)|litellm\.num_retries=\d{1,2})$/;
const RULE_CODE = /^(?:(?:rule|untyped_error|not_run):[a-z0-9_]{2,20}|retry_after:persist_429)$/;
function proofProblemsInner(input: unknown): string[] {
  const proof = rec(input);
  if (!proof) return ["not a JSON object"];
  const out: string[] = [];
  const suite = rec(proof.suite);
  if (proof.schema !== PROOF_SCHEMA || proof.record !== "fix" || proof.kind !== "retry_autotune") return [`not a ${PROOF_SCHEMA} retry_autotune fix record`];
  if (!suite || suite.id !== SUITE_ID) return [`not suite ${SUITE_ID}`];
  if (suite.version !== SUITE_VERSION) return [`suite version ${String(suite.version).slice(0, 8)}; this tool accepts version ${SUITE_VERSION} only (re-run autotune with agent-universe-mcp 0.8.1 or later)`];
  if (!exactKeys(proof, FIX_KEYS)) out.push("the record's fields are not exactly those of a fix record");
  if (typeof proof.proof_sha256 !== "string" || proof.proof_sha256 !== sha256(canonical(Object.fromEntries(Object.entries(proof).filter(([k]) => k !== "proof_sha256"))))) out.push("proof_sha256 does not match the record (changed after it was sealed, or never sealed)");
  // constants of this suite and tool
  if (canonical(suite) !== canonical(SUITE_RECORD())) out.push("suite description differs from suite version " + SUITE_VERSION);
  const tool = rec(proof.tool);
  if (!tool || !exactKeys(tool, ["name", "version"]) || tool.name !== "agent-universe-mcp" || typeof tool.version !== "string" || !VERSION_RE.test(tool.version)) out.push("tool is not agent-universe-mcp with a version");
  if (canonical(proof.billing) !== canonical({ measured: false, note: BILLING_NOTE })) out.push("billing differs from this tool's (request counts are never billed cost)");
  if (canonical(proof.privacy) !== canonical({ allowlist: "au-proof/1", layers: 3 })) out.push("privacy block differs from this tool's");
  const net = rec(proof.network);
  if (!net || !exactKeys(net, ["mock", "outbound_blocked"]) || net.mock !== "127.0.0.1" || !isInt(net.outbound_blocked, 0, 1_000_000)) out.push("network must be the local mock with a whole number of refused connections");
  // date: a real day, not before this suite existed, not in the future
  const today = new Date().toISOString().slice(0, 10);
  if (typeof proof.measured_on !== "string" || !DATE_RE.test(proof.measured_on) || Number.isNaN(Date.parse(proof.measured_on)) || proof.measured_on < "2026-12-01" || proof.measured_on > today) out.push("measured_on is not a date between 2026-12-01 and today");
  const env = rec(proof.environment);
  if (!env || !exactKeys(env, ["os", "arch", "python", "node"]) || (!OS_ALLOW.has(String(env.os)) && env.os !== "Other") || (!ARCH_ALLOW.has(String(env.arch)) && env.arch !== "Other") || typeof env.python !== "string" || !VERSION_RE.test(env.python) || typeof env.node !== "string" || !VERSION_RE.test(env.node)) out.push("environment is missing or outside the allowlist");
  const pkRaw = Array.isArray(proof.packages) ? (proof.packages as unknown[]) : [];
  const pk = pkRaw.map(rec);
  const names = ["litellm", "openai", "httpx", "tenacity"];
  if (pkRaw.length !== 4 || pk.some((p) => !p || !exactKeys(p, ["ecosystem", "name", "version"])) || names.some((n) => pk.filter((p) => p?.ecosystem === "pypi" && p?.name === n).length !== 1)) out.push("packages must list litellm, openai, httpx and tenacity once each");
  for (const n of ["litellm", "openai"]) { const v = pk.find((p) => p?.name === n)?.version; if (typeof v !== "string" || !VERSION_RE.test(v)) out.push(`${n} has no exact version`); }
  for (const n of ["httpx", "tenacity"]) { const v = pk.find((p) => p?.name === n)?.version; if (v !== null && (typeof v !== "string" || !VERSION_RE.test(v))) out.push(`${n} version is not a version`); }
  // the two sides
  const measured: Partial<Record<"before" | "after", Measured>> = {};
  for (const side of ["before", "after"] as const) {
    const sd = rec(proof[side]);
    if (!sd) { out.push(`${side} is missing: a fix record needs both sides measured`); continue; }
    if (!exactKeys(sd, ["config", "source", "passes", "failed_rules", "cells"])) out.push(`${side}: fields are not exactly config, source, passes, failed_rules, cells`);
    const okSource = side === "after" ? sd.source === "selected" : ["detected", "given", "default"].includes(String(sd.source));
    if (!okSource) out.push(`${side}: source must be ${side === "after" ? "selected" : "detected, given or default"}`);
    const config = rec(sd.config), family = config?.family, settings = settingsFrom(config?.settings);
    if (!config || !exactKeys(config, ["id", "family", "settings"]) || (family !== "completion" && family !== "router" && family !== "global") || !settings) { out.push(`${side}: configuration outside what this tool can run`); continue; }
    const cand = make(family, settings);
    if (config.id !== cand.id) out.push(`${side}: config id does not match its settings`);
    const cells = rec(sd.cells);
    const ids = cells ? Object.keys(cells) : [];
    if (!cells || ids.length !== SCENARIOS.length || SCENARIOS.some((x) => !ids.includes(x.id))) { out.push(`${side}: cells must cover exactly the ${SCENARIOS.length} scenarios of suite ${SUITE_ID}/${SUITE_VERSION}`); continue; }
    const problems = SCENARIOS.flatMap((x) => cellProblems(x.id, cells[x.id])).map((p) => `${side}.${p}`);
    out.push(...problems);
    if (problems.length) continue;
    if (!Array.isArray(sd.failed_rules) || sd.failed_rules.some((r) => typeof r !== "string" || !RULE_CODE.test(r))) { out.push(`${side}: failed_rules must be a list of rule codes`); continue; }
    const m = judge(cand, Object.fromEntries(SCENARIOS.map((x) => [x.id, asCell(x.id, cells[x.id] as Record<string, unknown>)])));
    if (sd.passes !== m.passes || canonical(sd.failed_rules) !== canonical(m.failed_rules)) out.push(`${side}: passes / failed_rules do not follow from its own cells`);
    measured[side] = m;
  }
  const b = measured.before, a = measured.after;
  if (a && !a.passes) out.push("after fails a required rule, so it is not a fix");
  if (b && a) {
    const sameFamily = b.candidate.family === a.candidate.family || (b.candidate.family === "global" && a.candidate.family === "completion");
    if (!sameFamily) out.push("before and after are different kinds of call");
    if (a.candidate.family === "global") out.push("after cannot be a process-wide setting");
    const rows = compare(b, a);
    if (canonical(proof.comparison) !== canonical(rows)) out.push("comparison does not follow from the two sides' cells");
    const better = a.candidate.id !== b.candidate.id && isImprovement(rows);
    if ((proof.change === "patch" || proof.change === "manual") && !better) out.push(`change is ${String(proof.change)} but after is not measurably better than before`);
    if (proof.change === "no_change" && better) out.push("change is no_change but after is measurably better than before");
    if (proof.change === "patch" && b.candidate.family === "global") out.push("a process-wide setting is never patched");
    const listedRaw = Array.isArray(proof.candidates) ? (proof.candidates as unknown[]) : null;
    const listed = (listedRaw ?? []).map(rec);
    if (!listedRaw || listed.some((c) => !c || !exactKeys(c, ["id", "passes", "requests_until_error", "failed_rules"]) || typeof c.id !== "string" || !CANDIDATE_ID.test(c.id) || typeof c.passes !== "boolean" || !isInt(c.requests_until_error, 3, 180) || !Array.isArray(c.failed_rules) || (c.failed_rules as unknown[]).some((r) => typeof r !== "string" || !RULE_CODE.test(r)) || c.passes !== ((c.failed_rules as unknown[]).length === 0))) out.push("candidates must each have an id, passes, requests_until_error and failed_rules that agree with passes");
    else {
      if (new Set(listed.map((c) => c!.id)).size !== listed.length) out.push("a candidate is listed twice");
      if (!listed.some((c) => c!.id === a.candidate.id && c!.passes === true && c!.requests_until_error === persistRequests(a) && canonical(c!.failed_rules) === "[]")) out.push("after is not among the candidates as a passing setting with the same request count");
      if (!listed.some((c) => c!.id === b.candidate.id && c!.passes === b.passes && c!.requests_until_error === persistRequests(b) && canonical(c!.failed_rules) === canonical(b.failed_rules))) out.push("before is not among the candidates with its own measurement");
    }
  }
  if (!["patch", "no_change", "manual"].includes(String(proof.change))) out.push("change is not patch, no_change or manual");
  const patch = proof.patch === null ? null : rec(proof.patch);
  if (proof.patch !== null && !patch) out.push("patch must be null or an object");
  if (patch && !exactKeys(patch, ["files", "sites", "applies", "parses", "checked_with"])) out.push("patch fields are not exactly files, sites, applies, parses, checked_with");
  if (proof.change === "patch" && (!patch || patch.applies !== true || patch.parses !== true || !isInt(patch.files, 1, 10_000) || !isInt(patch.sites, 1, 10_000) || (patch.checked_with !== "git" && patch.checked_with !== "patch"))) out.push("change is patch but the patch was not checked with git apply or patch");
  if (proof.change !== "patch" && proof.patch !== null) out.push("a patch check is recorded but change is not patch");
  // the string allowlist the generator applies, applied again here
  if (privacyProblems(proof, []).length) out.push("a value is outside the allowlist of what this tool writes");
  return [...new Set(out)];
}

// ── --verify ────────────────────────────────────────────────────────────────────────────────────────────────────────
function settingsFrom(value: unknown): Settings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>, s: Settings = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "num_retries" || k === "max_retries") { if (!Number.isInteger(x) || (x as number) < 0 || (x as number) > 10) return null; s[k] = x as number; }
    else if (k === "retry_strategy") { if (typeof x !== "string" || !RETRY_STRATEGIES.has(x)) return null; s.retry_strategy = x as Settings["retry_strategy"]; }
    else if (k === "deployment") { const d = x as Record<string, unknown>; if (!d || typeof d !== "object" || Object.keys(d).some((y) => y !== "max_retries") || !Number.isInteger(d.max_retries) || (d.max_retries as number) > 10) return null; s.deployment = { max_retries: d.max_retries as number }; }
    else return null;
  }
  return s;
}
export async function verifyProof(proofText: string, opts: { root: string; python?: string; out?: string; write?: boolean }): Promise<{ ok: boolean; message: string; record: Record<string, unknown> | null; text: string }> {
  let proof: Record<string, unknown>;
  try { proof = JSON.parse(proofText) as Record<string, unknown>; } catch { return { ok: false, message: "The proof is not JSON.", record: null, text: "" }; }
  // 0.8.1: nothing runs, and nothing is written, for a proof that is incomplete, unsealed or impossible
  const invalid = proofProblems(proof);
  if (invalid.length) return { ok: false, message: `Not verified: the proof is not a complete, sealed measurement.\n${invalid.slice(0, 40).map((p) => `  - ${p}`).join("\n")}${invalid.length > 40 ? `\n  ... ${invalid.length - 40} more` : ""}`, record: null, text: "" };
  const integrity = true;
  const sides: Array<["before" | "after", Candidate, Record<string, unknown>]> = [];
  for (const side of ["before", "after"] as const) {
    const sd = proof[side] as Record<string, unknown>, config = sd.config as Record<string, unknown>;
    sides.push([side, make(config.family as Family, settingsFrom(config.settings)!), sd.cells as Record<string, unknown>]);
  }
  let env: Env | null = null, python: string | null = null, label = "";
  for (const c of pythonCandidates(opts.root, opts.python)) {
    const probe = await runHarness(c.cmd, { base: "http://127.0.0.1:9", runs: [] }, 60_000);
    if (probe.env && probe.env.packages.litellm && probe.fatal !== "litellm_import_failed") { env = probe.env; python = c.cmd; label = c.label; break; }
    if (opts.python) break;
  }
  if (!python || !env) return { ok: false, message: "No Python with litellm found. Pass --python <path>.", record: null, text: "" };
  const run = await measure(python, sides.map(([, c]) => c));
  if (run.fatal) return { ok: false, message: `The measurement stopped (${run.fatal}).`, record: null, text: "" };
  const mine = environmentOut(env), claimed = (proof.packages ?? []) as Array<Record<string, unknown>>;
  const versionsMatch = ["litellm", "openai", "httpx", "tenacity"].every((n) => (claimed.find((p) => p.name === n)?.version ?? null) === (mine.packages.find((p) => p.name === n)?.version ?? null));
  const fields = ["passed", "outcome", "error_class", "status", "requests", "requests_before_retry_after"] as const;
  const result: Record<string, unknown> = {}, lines: string[] = [];
  let allMatch = true, counterexample = false;
  for (const [side, cand, cells] of sides) {
    const m = run.measured.find((x) => x.candidate.id === cand.id)!;
    const mismatches: Array<Record<string, unknown>> = [];
    for (const s of SCENARIOS) {
      const claim = (cells[s.id] ?? null) as Record<string, unknown> | null, seen = cellOut(m.cells[s.id]) as Record<string, unknown> | null;
      for (const f of fields) if ((claim?.[f] ?? null) !== (seen?.[f] ?? null)) mismatches.push({ scenario: s.id, field: f, claimed: typeof claim?.[f] === "string" || typeof claim?.[f] === "number" || typeof claim?.[f] === "boolean" ? claim[f] : null, observed: seen?.[f] ?? null });
    }
    if (mismatches.length) allMatch = false;
    if (side === "after" && !m.passes) counterexample = true;
    result[side] = { config: { id: cand.id, family: cand.family, settings: cand.settings }, passes: m.passes, failed_rules: m.failed_rules, matches: mismatches.length === 0, mismatches: mismatches.slice(0, 40) };
    lines.push(`${side}: ${cand.id} — ${mismatches.length ? `${mismatches.length} field(s) differ` : "every deterministic field matches"}${m.passes ? "" : `; fails ${m.failed_rules.length} required rule(s) here`}`);
    for (const x of mismatches.slice(0, 8)) lines.push(`  ${x.scenario}.${x.field}: claimed ${JSON.stringify(x.claimed)}, observed ${JSON.stringify(x.observed)}`);
  }
  const verdict = !versionsMatch ? "different_versions" : allMatch ? "reproduced" : "not_reproduced";
  const record = seal({
    schema: PROOF_SCHEMA, record: "verification", kind: "retry_autotune",
    tool: { name: "agent-universe-mcp", version: TOOL_VERSION }, suite: { id: SUITE_ID, version: SUITE_VERSION },
    target_proof_sha256: typeof proof.proof_sha256 === "string" && /^[0-9a-f]{64}$/.test(proof.proof_sha256) ? proof.proof_sha256 : null,
    target_integrity: integrity, measured_on: new Date().toISOString().slice(0, 10), ...mine,
    versions_match: versionsMatch, verdict, counterexample, ...result,
    compared_fields: [...fields], network: { mock: "127.0.0.1", outbound_blocked: run.outboundBlocked }, privacy: { allowlist: "au-proof/1", layers: 3 },
  });
  const problems = privacyProblems(record, forbiddenValues(opts.root));
  if (problems.length) return { ok: false, message: `au-verify.json was not written: ${problems.join("; ")}.`, record: null, text: "" };
  const head = [`AU Retry Autotune — verification (${label}: litellm ${env.packages.litellm}, openai ${env.packages.openai}, tenacity ${env.packages.tenacity ?? "not installed"})`, `target proof: ${integrity ? "intact" : "MODIFIED after it was sealed (hash does not match)"}`, `versions: ${versionsMatch ? "same as the proof" : "different from the proof, so this is not a re-run of the same claim"}`, `verdict: ${verdict}${counterexample ? " — the proposed setting fails a required rule in this environment (counterexample)" : ""}`, "", ...lines, "", "Wall times are reported but not compared: backoff includes random jitter. Compared fields: " + fields.join(", ") + "."];
  if (opts.write !== false) { const out = opts.out ?? join(opts.root, "au-autotune"); mkdirSync(out, { recursive: true }); writeFileSync(join(out, "au-verify.json"), `${JSON.stringify(record, null, 2)}\n`); head.push("", `Wrote ${relative(opts.root, join(out, "au-verify.json")) || "au-verify.json"}.`); }
  return { ok: true, message: verdict, record, text: head.join("\n") + "\n" };
}

// ── command line ────────────────────────────────────────────────────────────────────────────────────────────────────
export const AUTOTUNE_USAGE = `agent-universe-mcp autotune — find the retry setting for LiteLLM that recovers from transient failures with the fewest requests

  npx -y agent-universe-mcp autotune [folder]              measure, compare with what the project uses, write au-autotune/
      --python <path>        the interpreter your project uses (default: ./.venv, ./venv, the active virtualenv, python3)
      --current "<settings>" the setting to compare against, e.g. "num_retries=2" (default: found in the project's .py files)
      --family completion|router   which call to tune (default: the one the project uses most)
      --out <dir>            where to write au-proof.json, au-fix.patch, au-report.md (default: <folder>/au-autotune)
      --json                 print the proof record instead of the report
  npx -y agent-universe-mcp autotune --verify <au-proof.json>   re-run someone's proof here; writes au-verify.json

Runs in your own Python against a mock server on 127.0.0.1: no API key, no LLM call, outbound connections refused.
Nothing in your project is changed: au-fix.patch is a suggestion for you to review and apply.
au-proof.json holds exact versions, the suite version and request counts — no key, path, host or project name.
`;
export async function runAutotuneCommand(argv: string[], version: string): Promise<number> {
  setToolVersion(version);
  const opts: AutotuneOptions = { root: process.cwd() };
  let json = false, verify = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") { process.stdout.write(AUTOTUNE_USAGE); return 0; }
    else if (a === "--json") json = true;
    else if (a === "--python") opts.python = argv[++i];
    else if (a === "--current") opts.current = argv[++i] ?? "";
    else if (a === "--family") { const f = argv[++i]; if (f !== "completion" && f !== "router") { process.stderr.write("--family: completion or router\n"); return 2; } opts.family = f; }
    else if (a === "--out") opts.out = argv[++i];
    else if (a === "--verify") verify = argv[++i] ?? "";
    else if (a === "--workers") opts.workers = Math.max(1, Math.min(16, Number(argv[++i]) || 8));
    else if (a.startsWith("-")) { process.stderr.write(`Unknown option ${a}\n\n${AUTOTUNE_USAGE}`); return 2; }
    else opts.root = a;
  }
  if (!existsSync(opts.root) || !statSync(opts.root).isDirectory()) { process.stderr.write(`Not a folder: ${opts.root}\n`); return 2; }
  if (verify) {
    let text: string; try { text = readFileSync(verify, "utf8"); } catch { process.stderr.write(`Cannot read ${verify}\n`); return 2; }
    const v = await verifyProof(text, { root: opts.root, python: opts.python, out: opts.out });
    if (!v.ok) { process.stderr.write(`${v.message}\n`); return 1; }
    process.stdout.write(json ? `${JSON.stringify(v.record, null, 2)}\n` : v.text);
    return 0;
  }
  process.stderr.write("Measuring retry settings against a local mock server (about 20-40 seconds)...\n");
  const r = await autotune(opts);
  if (!r.ok) { process.stderr.write(`${r.message}\n`); return 1; }
  process.stdout.write(json ? `${JSON.stringify(r.proof, null, 2)}\n` : `${renderReport(r, "text")}\nWrote ${r.files.map((f) => relative(opts.root, f) || f).join(", ")}.\n`);
  return 0;
}
