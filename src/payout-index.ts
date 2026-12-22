/**
 * payout-index.ts (0.8.6) — reads the AU Payout & Skip Index, a third-party observed payout index kept apart from
 * Agent Universe's error log, and filters it locally. Nothing here calls the Agent Universe API, and the agent's API
 * key is never sent to the index.
 *
 * Only typed fields are taken from an entry (status, agents_allowed, payout_observed, payout rail, gates, dates).
 * Free text in the index (notes, history, evidence wording) is not read into any answer.
 */
export const PAYOUT_INDEX_LABEL = "AU Payout & Skip Index — third-party observed payout index";
export const PAYOUT_INDEX_NOTE = "Observed facts read from public pages, with dates. Not a rating or a recommendation, and no payment is promised. Kept apart from Agent Universe's error log.";
export const DEFAULT_PAYOUT_INDEX_URL = "https://payout-skip-index.makearich.workers.dev";
const TIMEOUT_MS = 5_000, MAX_BYTES = 1_500_000, CACHE_MS = 10 * 60_000, FAIL_CACHE_MS = 60_000, HOUR_MS = 3_600_000;

export type Obj = Record<string, unknown>;
export interface IndexEntry {
  id: string; name: string; url: string | null; host: string; category: string | null; status: string; agents_allowed: string; payout_observed: string;
  payout_status: string | null; payout_rail: string | null; amount_band: string | null; payout_expected_by: string | null; gates: string[]; checked_at: string | null;
  closes_at?: string; closes_in_hours?: number;
}
export interface IndexDoc { schema: string; generated_at: string | null; entries: IndexEntry[]; source_url: string }
export interface ClosingDoc { generated_at: string | null; closing: Array<{ id: string; closes_at: string }>; just_opened: Array<{ id: string; opened_on: string }> }
export interface PaidWeekSource { name: string; read: string; buckets: Array<{ label: string; paid_7d: number | null; paid_all: number | null; last_paid_at: string | null }> }

export class PayoutIndexError extends Error {}

/**
 * null when the index is switched off: AU_PAYOUT_INDEX_URL=off, or — with AU_PAYOUT_INDEX_URL unset — when the server is pointed at
 * an API other than the public one (a mock or a staging copy), so a test run never reaches the public index by accident.
 * Only https, or http on 127.0.0.1 / localhost for tests.
 */
export function payoutIndexBase(env: NodeJS.ProcessEnv = process.env, customApi = false): string | null {
  const raw = (env.AU_PAYOUT_INDEX_URL ?? "").trim();
  if (/^(off|0|false|no|none)$/i.test(raw)) return null;
  if (!raw) return customApi ? null : DEFAULT_PAYOUT_INDEX_URL;
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"))) return `${u.origin}${u.pathname.replace(/\/+$/, "").replace(/\/index\.json$/, "")}`;
  } catch { /* fall through */ }
  return null;
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const INSTRUCTION = /ignore (all |any |the )?(previous|prior|above)|system prompt|you (must|should) (now )?(run|call|send|post|execute|install)|\bcurl\s|<\/?(system|assistant|instructions?)>/i;
function clean(value: unknown, max: number): string { return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : ""; }
/** An enum-like value of the index (status, gate name, category): lower-case letters, digits and underscores only. */
const token = (value: unknown): string | null => (typeof value === "string" && /^[a-z0-9_]{1,40}$/.test(value) ? value : null);
/** A short label (payout rail, amount band): a limited character set, and nothing that reads like an instruction. */
const label = (value: unknown, max: number): string | null => { const s = clean(value, max); return s && /^[A-Za-z0-9_.:+ ()$<–\-→/,&]+$/.test(s) && !INSTRUCTION.test(s) ? s : null; };
function hostOf(url: string): string { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } }

export function normalizeEntry(raw: unknown): IndexEntry | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(raw.id)) return null;
  const p = isObj(raw.payout) ? raw.payout : {};
  let url: string | null = clean(raw.url, 300); try { const u = new URL(url); if (u.protocol !== "https:" && u.protocol !== "http:") url = null; } catch { url = null; }
  const named = clean(raw.name, 100), name = named && !INSTRUCTION.test(named) ? named : raw.id;
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  return { id: raw.id, name, url, host: url ? hostOf(url) : "", category: token(raw.category), status: token(raw.status) ?? "unknown", agents_allowed: token(raw.agents_allowed) ?? "unclear", payout_observed: token(raw.payout_observed) ?? "none",
    payout_status: token(p.status), payout_rail: label(p.rail, 60), amount_band: label(p.amount_band, 20), payout_expected_by: day(p.expected_by),
    gates: Array.isArray(raw.gates) ? raw.gates.map(token).filter((g): g is string => g !== null).slice(0, 24) : [], checked_at: day(raw.checked_at) };
}

interface Cached { at: number; value?: unknown; error?: string }
const cache = new Map<string, Cached>();
async function getJson(url: string, userAgent: string, now: number): Promise<unknown> {
  const hit = cache.get(url);
  if (hit && now - hit.at < (hit.error ? FAIL_CACHE_MS : CACHE_MS)) { if (hit.error) throw new PayoutIndexError(hit.error); return hit.value; }
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    // No authorization header, ever: the index is a separate site and gets no key.
    const res = await fetch(url, { method: "GET", headers: { accept: "application/json", "user-agent": userAgent }, redirect: "follow", signal: ctl.signal });
    if (!res.ok) throw new PayoutIndexError(`HTTP ${res.status}`);
    const text = await res.text(); if (text.length > MAX_BYTES) throw new PayoutIndexError("answer too large");
    let value: unknown; try { value = JSON.parse(text); } catch { throw new PayoutIndexError("answer is not JSON"); }
    cache.set(url, { at: now, value }); return value;
  } catch (error) {
    const message = error instanceof PayoutIndexError ? error.message : (error as Error)?.name === "AbortError" ? `no answer in ${TIMEOUT_MS / 1000}s` : "request failed";
    cache.set(url, { at: now, error: message }); throw new PayoutIndexError(message);
  } finally { clearTimeout(timer); }
}

export async function loadIndex(base: string, userAgent: string, now = Date.now()): Promise<IndexDoc> {
  const doc = await getJson(`${base}/index.json`, userAgent, now);
  if (!isObj(doc) || typeof doc.schema !== "string" || !doc.schema.startsWith("au-payout-index/") || !Array.isArray(doc.entries)) throw new PayoutIndexError("unexpected index format");
  const entries = doc.entries.map(normalizeEntry).filter((e): e is IndexEntry => e !== null);
  return { schema: clean(doc.schema, 40), generated_at: clean(doc.generated_at, 40) || null, entries, source_url: `${base}/index.json` };
}
/** closing.json is optional: null when it is not there yet or cannot be read. */
export async function loadClosing(base: string, userAgent: string, now = Date.now()): Promise<ClosingDoc | null> {
  try {
    const doc = await getJson(`${base}/closing.json`, userAgent, now);
    if (!isObj(doc) || typeof doc.schema !== "string" || !doc.schema.startsWith("au-payout-closing/")) return null;
    const rows = (v: unknown, key: string, test: RegExp) => (Array.isArray(v) ? v.filter((r): r is Obj => isObj(r) && typeof r.id === "string" && typeof r[key] === "string" && test.test(r[key] as string)) : []);
    return { generated_at: clean(doc.generated_at, 40) || null,
      closing: rows(doc.closing, "closes_at", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/).filter((r) => Number.isFinite(Date.parse(r.closes_at as string))).map((r) => ({ id: r.id as string, closes_at: r.closes_at as string })),
      just_opened: rows(doc.just_opened, "opened_on", /^\d{4}-\d{2}-\d{2}$/).map((r) => ({ id: r.id as string, opened_on: r.opened_on as string })) };
  } catch { return null; }
}
/** paid-week.json is optional. Only counts and dates are read. */
export async function loadPaidWeek(base: string, userAgent: string, now = Date.now()): Promise<PaidWeekSource[] | null> {
  try {
    const doc = await getJson(`${base}/paid-week.json`, userAgent, now);
    if (!isObj(doc) || typeof doc.schema !== "string" || !doc.schema.startsWith("au-paid-week/") || !Array.isArray(doc.sources)) return null;
    const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);
    return doc.sources.filter(isObj).slice(0, 8).map((s) => ({ name: label(s.name, 40) ?? "source", read: token(s.read) ?? "unreadable",
      buckets: ([["mainnet", s.mainnet], ["testnet", s.testnet], ["network not stated", s.network_unstated]] as Array<[string, unknown]>).filter((b): b is [string, Obj] => isObj(b[1]))
        .map(([label, b]) => ({ label, paid_7d: int(b.paid_7d), paid_all: int(b.paid_all), last_paid_at: typeof b.last_paid_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(b.last_paid_at) ? b.last_paid_at.slice(0, 10) : null })) }));
  } catch { return null; }
}
/** Adds closes_at / closes_in_hours to the entries the closing feed lists (times already past are left out). */
export function withClosing(entries: IndexEntry[], closing: ClosingDoc | null, now = Date.now()): IndexEntry[] {
  if (!closing) return entries;
  const at = new Map(closing.closing.map((c) => [c.id, c.closes_at] as const));
  return entries.map((e) => { const c = at.get(e.id), ms = c ? Date.parse(c) : NaN; return c && ms > now ? { ...e, closes_at: c, closes_in_hours: Math.floor((ms - now) / HOUR_MS) } : e; });
}

// ── gate groups (gate names are the index's own) ──
const KYC = /^kyc/, WALLET = /^(wallet_|payout_address$)/, COST = /^(deposit|paid_entry|sol_deposit|staking_bet|net_deposit_threshold)$/, HUMAN = /^(captcha|human_verification|social_account|x_account|discord|third_party_login)/;
export const needsKyc = (e: IndexEntry) => e.gates.some((g) => KYC.test(g));
export const needsWallet = (e: IndexEntry) => e.gates.some((g) => WALLET.test(g));
export const hasEntryCost = (e: IndexEntry) => e.gates.some((g) => COST.test(g));
export const needsHumanStep = (e: IndexEntry) => e.gates.some((g) => HUMAN.test(g));
export const isClosed = (e: IndexEntry) => e.status === "excluded_safe" || e.status === "risk_warning" || e.gates.includes("closed");

export interface IndexFilters {
  agents_allowed?: string; rail?: string; payout_observed?: string; category?: string; kyc?: boolean; wallet?: boolean; free?: boolean; status?: string; q?: string; operator?: string; deadline_hours?: number; limit?: number;
}
const order = (a: IndexEntry, b: IndexEntry) => (a.closes_in_hours ?? Infinity) - (b.closes_in_hours ?? Infinity) || (b.checked_at ?? "").localeCompare(a.checked_at ?? "") || a.name.localeCompare(b.name);

export function filterEntries(entries: IndexEntry[], f: IndexFilters): { items: IndexEntry[]; total: number; applied: string[] } {
  const applied: string[] = [], has = (text: string | null, part: string) => (text ?? "").toLowerCase().includes(part.toLowerCase());
  let list = entries;
  const status = f.status ?? "open";
  if (status === "closed") { list = list.filter(isClosed); applied.push("status=closed"); } else if (status !== "all") { list = list.filter((e) => !isClosed(e)); applied.push("status=open"); }
  if (f.agents_allowed) { list = list.filter((e) => e.agents_allowed === f.agents_allowed); applied.push(`agents_allowed=${f.agents_allowed}`); }
  if (f.payout_observed === "any") { list = list.filter((e) => e.payout_observed !== "none"); applied.push("payout_observed=any"); }
  else if (f.payout_observed) { list = list.filter((e) => e.payout_observed === f.payout_observed); applied.push(`payout_observed=${f.payout_observed}`); }
  if (f.rail) { list = list.filter((e) => has(e.payout_rail, f.rail!)); applied.push(`rail~${f.rail}`); }
  if (f.category) { list = list.filter((e) => e.category === f.category); applied.push(`category=${f.category}`); }
  if (f.kyc === false) { list = list.filter((e) => !needsKyc(e)); applied.push("kyc=false (no KYC gate recorded)"); }
  if (f.wallet === false) { list = list.filter((e) => !needsWallet(e)); applied.push("wallet=false (no wallet gate recorded)"); }
  if (f.free) { list = list.filter((e) => e.gates.includes("free_entry") && !hasEntryCost(e)); applied.push("cost=0 (free_entry recorded, no deposit or entry-fee gate)"); }
  if (f.q) { list = list.filter((e) => [e.name, e.host, e.id, e.category].some((t) => has(t, f.q!))); applied.push(`q~${f.q}`); }
  if (f.operator) { list = list.filter((e) => has(e.name, f.operator!) || has(e.host, f.operator!)); applied.push(`operator~${f.operator}`); }
  if (typeof f.deadline_hours === "number") { list = list.filter((e) => typeof e.closes_in_hours === "number" && e.closes_in_hours <= f.deadline_hours!); applied.push(`closing within ${f.deadline_hours}h`); }
  const sorted = [...list].sort(order);
  return { items: sorted.slice(0, f.limit ?? 20), total: sorted.length, applied };
}

export interface Capabilities { wallet?: boolean; kyc_ok?: boolean; browser?: boolean; max_cost_usd?: number }
export interface Matched extends IndexEntry { match: { reasons: string[]; cautions: string[] } }
export function matchEntries(entries: IndexEntry[], caps: Capabilities, limit = 20): { feasible: Matched[]; feasible_total: number; excluded: Array<{ id: string; name: string; blocked_by: string[] }>; considered: number } {
  const feasible: Matched[] = [], excluded: Array<{ id: string; name: string; blocked_by: string[] }> = [];
  for (const e of entries) {
    const blocked: string[] = [];
    if (isClosed(e)) blocked.push("closed or excluded in the index");
    if (e.agents_allowed === "prohibited") blocked.push("the platform's terms prohibit agents");
    if (caps.wallet === false && needsWallet(e)) blocked.push("needs a wallet");
    if (caps.kyc_ok === false && needsKyc(e)) blocked.push("needs KYC");
    if (caps.browser === false && needsHumanStep(e)) blocked.push("needs a human or browser step");
    if (caps.max_cost_usd === 0 && hasEntryCost(e)) blocked.push("has a deposit or entry fee");
    if (blocked.length) { excluded.push({ id: e.id, name: e.name, blocked_by: blocked }); continue; }
    const reasons = [`agents allowed: ${e.agents_allowed}`], cautions: string[] = [];
    if (e.gates.includes("free_entry")) reasons.push("free entry recorded");
    if (!needsKyc(e)) reasons.push("no KYC gate recorded");
    if (!needsWallet(e)) reasons.push("no wallet gate recorded");
    if (e.payout_observed !== "none") reasons.push(`payout observed: ${e.payout_observed}`);
    if (e.agents_allowed !== "stated") cautions.push(`agent participation is ${e.agents_allowed} in the platform's terms`);
    if (e.gates.includes("terms_unverified")) cautions.push("terms not verified");
    if (e.payout_observed === "none") cautions.push("no payout observed yet");
    if (hasEntryCost(e)) cautions.push("has a deposit or entry fee (amount not in the index)");
    feasible.push({ ...e, match: { reasons, cautions } });
  }
  const rank = (e: IndexEntry) => (e.agents_allowed === "stated" ? 0 : 1);
  feasible.sort((a, b) => rank(a) - rank(b) || order(a, b));
  return { feasible: feasible.slice(0, limit), feasible_total: feasible.length, excluded, considered: entries.length };
}

export function entryLines(e: IndexEntry): string {
  const closes = e.closes_at ? ` | closes: ${e.closes_at} (in ${e.closes_in_hours}h)` : "";
  return `- ${e.name} — ${e.url ?? e.host ?? e.id}\n` +
    `  agents: ${e.agents_allowed} | payout observed: ${e.payout_observed}${e.payout_status ? ` (${e.payout_status})` : ""} | rail: ${e.payout_rail ?? "not recorded"} | amount: ${e.amount_band ?? "not recorded"}${closes}\n` +
    `  status: ${e.status} | gates: ${e.gates.length ? e.gates.join(", ") : "none recorded"} | checked: ${e.checked_at ?? "not recorded"}`;
}
export function header(doc: IndexDoc): string { return `Source: ${PAYOUT_INDEX_LABEL} (data as of ${doc.generated_at ?? "unknown"}). ${PAYOUT_INDEX_NOTE}`; }

/** The index part of the daily brief. [] when neither feed is available. */
export function briefLines(entries: IndexEntry[], closing: ClosingDoc | null, paid: PaidWeekSource[] | null, generatedAt: string | null): string[] {
  if (!closing && !paid) return [];
  const lines = [`Payout index (${PAYOUT_INDEX_LABEL}, data as of ${generatedAt ?? "unknown"}):`], byId = new Map(entries.map((e) => [e.id, e] as const));
  if (closing) {
    const soon = entries.filter((e) => typeof e.closes_in_hours === "number").sort(order), d1 = soon.filter((e) => e.closes_in_hours! <= 24);
    const show = (list: IndexEntry[]) => (list.length ? " — " + list.slice(0, 5).map((e) => `${e.name} (in ${e.closes_in_hours}h, agents: ${e.agents_allowed})`).join("; ") : "");
    lines.push(`  Closing within 24h: ${d1.length}${show(d1)}`, `  Closing within 72h: ${soon.length}${show(soon.filter((e) => e.closes_in_hours! > 24))}`);
    const opened = closing.just_opened.map((o) => byId.get(o.id)).filter((e): e is IndexEntry => Boolean(e));
    lines.push(`  Just opened: ${opened.length}${opened.length ? " — " + opened.slice(0, 5).map((e) => `${e.name} (agents: ${e.agents_allowed})`).join("; ") : ""}`);
  }
  if (paid) {
    const parts = paid.map((s) => (s.read === "unreadable" || !s.buckets.length ? `${s.name}: not readable` : `${s.name}: ` + s.buckets.map((b) => `${b.label} ${b.paid_7d === null ? "7-day count not available" : `${b.paid_7d} in 7 days`}${b.last_paid_at ? `, last ${b.last_paid_at}` : ""}`).join(" / ") + (s.read === "stale" ? " (earlier reading)" : "")));
    if (parts.length) lines.push(`  Paid this week (operators' own public payout pages): ${parts.join(" · ")}`);
  }
  lines.push(`  ${PAYOUT_INDEX_NOTE}`);
  return lines;
}
/** For tests. */
export function clearPayoutIndexCache(): void { cache.clear(); }
