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
/** Lifecycle states (index.min.json, 0.8.7) under which an entry can no longer be entered. */
const ENDED = new Set(["closed", "closed_awaiting_result", "paid_after_close", "overdue", "archived", "stale_unverified"]);

export type Obj = Record<string, unknown>;
export interface IndexEntry {
  id: string; name: string; url: string | null; host: string; category: string | null; status: string; agents_allowed: string; payout_observed: string;
  payout_status: string | null; payout_rail: string | null; amount_band: string | null; payout_expected_by: string | null; gates: string[]; checked_at: string | null;
  closes_at?: string; closes_in_hours?: number;
  /** 0.8.7: the closing time is the earliest bound of a deadline whose time zone (or time) the page does not state. */
  closes_zone_unknown?: boolean;
  /** 0.8.7: lifecycle state from index.min.json (open, closed_awaiting_result, paid_after_close, overdue, closed, excluded, …); absent when read from index.json. */
  lifecycle?: string;
}
export interface IndexDoc { schema: string; generated_at: string | null; entries: IndexEntry[]; source_url: string; /** true when read from index.min.json, which carries lifecycle states and closing times. */ compact: boolean }
export interface ClosingDoc { generated_at: string | null; closing: Array<{ id: string; closes_at: string; zone_unknown?: boolean }>; just_opened: Array<{ id: string; opened_on: string }>; /** how far ahead the feed lists closing times; null = every known one */ horizon_hours: number | null }
export interface TodayItem { id: string; name: string; at?: string; state?: string; agents_allowed?: string; zone_unknown?: boolean; count?: number }
/** today.json (au-payout-today/1): what changed since yesterday. Typed values only. */
export interface TodayDoc {
  day: string; generated_at: string | null; counts: Record<string, number>;
  closed_last_24h: TodayItem[]; closing: TodayItem[]; results_due: TodayItem[]; just_opened: TodayItem[]; paid_7d: TodayItem[] | null; paid_read_on: string | null;
  changes: { status: number; payout: number; deadline: number; conditions: number };
}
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
/** An ISO time ending in Z, as the feeds write closing times; null for anything else. */
const isoZ = (value: unknown): string | null => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null);
const entryId = (value: unknown): string | null => (typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value) ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null);
function hostOf(url: string): string { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } }

export function normalizeEntry(raw: unknown): IndexEntry | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(raw.id)) return null;
  const p = isObj(raw.payout) ? raw.payout : {};
  let url: string | null = clean(raw.url, 300); try { const u = new URL(url); if (u.protocol !== "https:" && u.protocol !== "http:") url = null; } catch { url = null; }
  const named = clean(raw.name, 100), name = named && !INSTRUCTION.test(named) ? named : raw.id;
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  const life = isObj(raw.lifecycle) ? raw.lifecycle : {}, state = token(life.state), closes = isoZ(life.closes_at);
  return { ...(state ? { lifecycle: state } : {}), ...(closes ? { closes_at: closes, ...(isoZ(life.closes_at_latest) ? { closes_zone_unknown: true } : {}) } : {}), id: raw.id, name, url, host: url ? hostOf(url) : "", category: token(raw.category), status: token(raw.status) ?? "unknown", agents_allowed: token(raw.agents_allowed) ?? "unclear", payout_observed: token(raw.payout_observed) ?? "none",
    payout_status: token(p.status), payout_rail: label(p.rail, 60), amount_band: label(p.amount_band, 20), payout_expected_by: day(p.expected_by),
    gates: Array.isArray(raw.gates) ? raw.gates.map(token).filter((g): g is string => g !== null).slice(0, 24) : [], checked_at: day(raw.checked_at) };
}

interface Cached { at: number; value?: unknown; error?: string }
const cache = new Map<string, Cached>();
async function getJson(url: string, userAgent: string, now: number, failCacheMs = FAIL_CACHE_MS): Promise<unknown> {
  const hit = cache.get(url);
  if (hit && now - hit.at < (hit.error ? failCacheMs : CACHE_MS)) { if (hit.error) throw new PayoutIndexError(hit.error); return hit.value; }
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

/**
 * 0.8.7: reads the compact list first (index.min.json, about a sixth of the size, with lifecycle states and closing times) and
 * falls back to the full record (index.json) when the compact list is not there. A missing compact list is not asked for again for 10 minutes.
 */
export async function loadIndex(base: string, userAgent: string, now = Date.now()): Promise<IndexDoc> {
  try {
    const min = await getJson(`${base}/index.min.json`, userAgent, now, CACHE_MS);
    if (isObj(min) && typeof min.schema === "string" && min.schema.startsWith("au-payout-index-min/") && Array.isArray(min.entries)) {
      const entries = applyClock(min.entries.map(normalizeEntry).filter((e): e is IndexEntry => e !== null), now);
      if (entries.length) return { schema: clean(min.schema, 40), generated_at: clean(min.index_generated_at ?? min.generated_at, 40) || null, entries, source_url: `${base}/index.min.json`, compact: true };
    }
  } catch { /* fall back to the full record */ }
  const doc = await getJson(`${base}/index.json`, userAgent, now);
  if (!isObj(doc) || typeof doc.schema !== "string" || !doc.schema.startsWith("au-payout-index/") || !Array.isArray(doc.entries)) throw new PayoutIndexError("unexpected index format");
  const entries = doc.entries.map(normalizeEntry).filter((e): e is IndexEntry => e !== null);
  return { schema: clean(doc.schema, 40), generated_at: clean(doc.generated_at, 40) || null, entries, source_url: `${base}/index.json`, compact: false };
}
/** Turns a stored closing time into hours from now; a time already past is dropped. */
function applyClock(entries: IndexEntry[], now: number): IndexEntry[] {
  return entries.map((e) => {
    if (!e.closes_at) return e;
    const ms = Date.parse(e.closes_at);
    if (ms > now) return { ...e, closes_in_hours: Math.floor((ms - now) / HOUR_MS) };
    const { closes_at: _past, closes_zone_unknown: _zone, ...rest } = e; return rest;
  });
}
/**
 * closing.json is optional: null when it is not there yet or cannot be read. Two formats are read:
 *   au-payout-closing/1 (au-101): closing[] with closes_at, covering 72 hours;
 *   au-closing/1 (the format the index publishes): closing_72h[], closing_7d[], beyond_7d[] with deadline_utc, or — when the page
 *   states no time zone — earliest_utc_if_kst, used as the closing time and marked as such.
 */
export async function loadClosing(base: string, userAgent: string, now = Date.now()): Promise<ClosingDoc | null> {
  try {
    const doc = await getJson(`${base}/closing.json`, userAgent, now);
    if (!isObj(doc) || typeof doc.schema !== "string") return null;
    const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
    const opened = list(doc.just_opened).map((r) => ({ id: entryId(r.id), on: typeof r.opened_on === "string" ? r.opened_on : typeof r.opened_utc === "string" ? r.opened_utc.slice(0, 10) : "" }))
      .filter((r): r is { id: string; on: string } => r.id !== null && /^\d{4}-\d{2}-\d{2}$/.test(r.on)).map((r) => ({ id: r.id, opened_on: r.on }));
    if (doc.schema.startsWith("au-payout-closing/")) {
      const closing = list(doc.closing).map((r) => ({ id: entryId(r.id), closes_at: isoZ(r.closes_at) })).filter((r): r is { id: string; closes_at: string } => r.id !== null && r.closes_at !== null);
      return { generated_at: clean(doc.generated_at, 40) || null, closing, just_opened: opened, horizon_hours: 72 };
    }
    if (doc.schema.startsWith("au-closing/")) {
      const closing: ClosingDoc["closing"] = [];
      for (const r of [...list(doc.closing_72h), ...list(doc.closing_7d), ...list(doc.beyond_7d)]) {
        const id = entryId(r.id), exact = isoZ(r.deadline_utc), earliest = isoZ(r.earliest_utc_if_kst);
        if (id && exact) closing.push({ id, closes_at: exact }); else if (id && earliest) closing.push({ id, closes_at: earliest, zone_unknown: true });
      }
      return { generated_at: clean(doc.generated_at, 40) || null, closing, just_opened: opened, horizon_hours: null };
    }
    return null;
  } catch { return null; }
}
/**
 * paid-week.json is optional. Only counts and dates are read. Two formats: sources[] (au-101) and projects[] (the format the index
 * publishes, with mainnet / testnet objects holding last_7_days and all_time counts).
 */
export async function loadPaidWeek(base: string, userAgent: string, now = Date.now()): Promise<PaidWeekSource[] | null> {
  try {
    const doc = await getJson(`${base}/paid-week.json`, userAgent, now);
    if (!isObj(doc) || typeof doc.schema !== "string" || !doc.schema.startsWith("au-paid-week/")) return null;
    const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
    if (Array.isArray(doc.sources)) {
      return doc.sources.filter(isObj).slice(0, 8).map((s) => ({ name: label(s.name, 40) ?? "source", read: token(s.read) ?? "unreadable",
        buckets: ([["mainnet", s.mainnet], ["testnet", s.testnet], ["network not stated", s.network_unstated]] as Array<[string, unknown]>).filter((b): b is [string, Obj] => isObj(b[1]))
          .map(([name, b]) => ({ label: name, paid_7d: count(b.paid_7d), paid_all: count(b.paid_all), last_paid_at: day(b.last_paid_at) })) }));
    }
    if (Array.isArray(doc.projects)) {
      return doc.projects.filter(isObj).slice(0, 8).map((p) => {
        const buckets = ([["mainnet", p.mainnet], ["testnet", p.testnet]] as Array<[string, unknown]>).filter((b): b is [string, Obj] => isObj(b[1])).map(([name, b]) => {
          const week = isObj(b.last_7_days) ? b.last_7_days : {}, all = isObj(b.all_time) ? b.all_time : {};
          return { label: name, paid_7d: count(week.paid_count), paid_all: count(all.paid_count), last_paid_at: day(b.last_paid_at) };
        });
        return { name: label(p.name, 40) ?? "source", read: buckets.length ? "ok" : "unreadable", buckets };
      });
    }
    return null;
  } catch { return null; }
}
/** today.json is optional: null when it is not there or is not the expected file. Values are typed; names go through the same checks as index names. */
export async function loadToday(base: string, userAgent: string, now = Date.now()): Promise<TodayDoc | null> {
  try {
    const doc = await getJson(`${base}/today.json`, userAgent, now, CACHE_MS);
    if (!isObj(doc) || typeof doc.schema !== "string" || !doc.schema.startsWith("au-payout-today/") || typeof doc.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(doc.day)) return null;
    const dayOf = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    const items = (v: unknown, at: (r: Obj) => string | null, more: (r: Obj) => Partial<TodayItem> = () => ({})): TodayItem[] => (Array.isArray(v) ? v.filter(isObj).slice(0, 8) : []).flatMap((r) => {
      const id = entryId(r.id), when = at(r); if (!id || !when) return [];
      const named = clean(r.name, 60); return [{ id, name: named && !INSTRUCTION.test(named) ? named : id, at: when, ...more(r) }];
    });
    const state = (r: Obj) => { const s = token(r.now); return s ? { state: s } : {}; };
    const closing = (r: Obj) => ({ ...(token(r.agents_allowed) ? { agents_allowed: token(r.agents_allowed)! } : {}), ...(r.time_zone_not_stated === true ? { zone_unknown: true } : {}) });
    const counts: Record<string, number> = {}; if (isObj(doc.counts)) for (const [k, v] of Object.entries(doc.counts)) { const c = count(v); if (token(k) && c !== null) counts[k] = c; }
    const ch = isObj(doc.changes_since_yesterday) ? doc.changes_since_yesterday : {}, paid = isObj(doc.paid_7d) ? doc.paid_7d : null;
    return { day: doc.day, generated_at: isoZ(doc.generated_at), counts,
      closed_last_24h: items(doc.closed_last_24h, (r) => isoZ(r.closed_at), state), closing: [...items(doc.closing_24h, (r) => isoZ(r.closes_at), closing), ...items(doc.closing_72h, (r) => isoZ(r.closes_at), closing)],
      results_due: items(doc.results_due, (r) => dayOf(r.expected_by), state), just_opened: items(doc.just_opened, (r) => dayOf(r.opened_on)),
      paid_7d: paid ? (Array.isArray(paid.by_source) ? paid.by_source.filter(isObj).slice(0, 8) : []).flatMap((r) => { const id = entryId(r.id), c = count(r.mainnet_paid_7d); return id && c !== null ? [{ id, name: label(r.name, 40) ?? id, count: c, ...(dayOf(r.last_paid_on) ? { at: dayOf(r.last_paid_on)! } : {}) }] : []; }) : null,
      paid_read_on: paid && typeof paid.read_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(paid.read_at) ? paid.read_at.slice(0, 10) : null,
      changes: { status: count(ch.status) ?? 0, payout: count(ch.payout) ?? 0, deadline: count(ch.deadline) ?? 0, conditions: count(ch.conditions) ?? 0 } };
  } catch { return null; }
}
/** The daily brief built from today.json: one small read. Hours are counted at read time; a closing time already past is left out. */
export function todayLines(today: TodayDoc, base: string, now = Date.now()): string[] {
  const hours = (at: string) => Math.floor((Date.parse(at) - now) / HOUR_MS), more = (total: number | undefined, shown: number) => (typeof total === "number" && total > shown ? ` (+${total - shown} more in the compact list)` : "");
  const soon = today.closing.filter((c) => Date.parse(c.at!) > now).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!)), d1 = soon.filter((c) => hours(c.at!) < 24), d3 = soon.filter((c) => hours(c.at!) >= 24 && hours(c.at!) < 72);
  const show = (list: TodayItem[]) => (list.length ? " — " + list.map((c) => `${c.name} (in ${hours(c.at!)}h${c.agents_allowed ? `, agents: ${c.agents_allowed}` : ""}${c.zone_unknown ? ", time zone not stated" : ""})`).join("; ") : "");
  const lines = [`Payout index (${PAYOUT_INDEX_LABEL}, today.json for ${today.day}${today.generated_at ? `, built ${today.generated_at}` : ""}):`];
  lines.push(`  Closed in the last 24h: ${today.counts.closed_last_24h ?? today.closed_last_24h.length}${today.closed_last_24h.length ? " — " + today.closed_last_24h.map((c) => `${c.name}${c.state ? ` (now ${c.state})` : ""}`).join("; ") : ""}`);
  lines.push(`  Closing within 24h: ${d1.length}${show(d1)}`, `  Closing within 72h: ${d1.length + d3.length}${show(d3)}${more(today.counts.closing_72h, today.closing.length)}`);
  lines.push(`  Results due: ${today.counts.results_due ?? today.results_due.length}${today.results_due.length ? " — " + today.results_due.map((c) => `${c.name} (payout stated for ${c.at}${c.state ? `, now ${c.state}` : ""})`).join("; ") : ""}`);
  if (today.paid_7d) lines.push(`  Paid in 7 days (operators' own public payout pages, mainnet${today.paid_read_on ? `, read ${today.paid_read_on}` : ""}): ${today.paid_7d.map((p) => `${p.name} ${p.count}`).join(" · ") || "no source read"}`);
  lines.push(`  Just opened: ${today.just_opened.length}${today.just_opened.length ? " — " + today.just_opened.map((c) => `${c.name} (${c.at})`).join("; ") : ""}`);
  lines.push(`  Changes since yesterday: status ${today.changes.status}, payout ${today.changes.payout}, deadline ${today.changes.deadline}, conditions ${today.changes.conditions} — ${base}/watch?since=${today.day}`);
  if (typeof today.counts.open_checks === "number") lines.push(`  Open checks anyone can verify from a public page: ${today.counts.open_checks} — ${base}/open-checks.json`);
  lines.push(`  ${PAYOUT_INDEX_NOTE}`);
  return lines;
}
/** Adds closes_at / closes_in_hours to the entries the closing feed lists (times already past are left out). */
export function withClosing(entries: IndexEntry[], closing: ClosingDoc | null, now = Date.now()): IndexEntry[] {
  if (!closing) return entries;
  // the earliest time still ahead per entry (the published feed can list several for one entry)
  const at = new Map<string, { closes_at: string; zone_unknown?: boolean }>();
  for (const c of closing.closing) { const ms = Date.parse(c.closes_at), have = at.get(c.id); if (ms > now && (!have || ms < Date.parse(have.closes_at))) at.set(c.id, c); }
  return entries.map((e) => {
    if (e.closes_at) return e;                                     // already set from the compact list's lifecycle
    const c = at.get(e.id);
    return c ? { ...e, closes_at: c.closes_at, closes_in_hours: Math.floor((Date.parse(c.closes_at) - now) / HOUR_MS), ...(c.zone_unknown ? { closes_zone_unknown: true } : {}) } : e;
  });
}

// ── gate groups (gate names are the index's own) ──
const KYC = /^kyc/, WALLET = /^(wallet_|payout_address$)/, COST = /^(deposit|paid_entry|sol_deposit|staking_bet|net_deposit_threshold)$/, HUMAN = /^(captcha|human_verification|social_account|x_account|discord|third_party_login)/;
export const needsKyc = (e: IndexEntry) => e.gates.some((g) => KYC.test(g));
export const needsWallet = (e: IndexEntry) => e.gates.some((g) => WALLET.test(g));
export const hasEntryCost = (e: IndexEntry) => e.gates.some((g) => COST.test(g));
export const needsHumanStep = (e: IndexEntry) => e.gates.some((g) => HUMAN.test(g));
export const isClosed = (e: IndexEntry) => e.status === "excluded_safe" || e.status === "risk_warning" || e.gates.includes("closed") || (e.lifecycle !== undefined && ENDED.has(e.lifecycle));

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
  const closes = e.closes_at ? ` | closes: ${e.closes_at} (in ${e.closes_in_hours}h${e.closes_zone_unknown ? "; time zone not stated, earliest reading" : ""})` : "";
  return `- ${e.name} — ${e.url ?? e.host ?? e.id}\n` +
    `  agents: ${e.agents_allowed} | payout observed: ${e.payout_observed}${e.payout_status ? ` (${e.payout_status})` : ""} | rail: ${e.payout_rail ?? "not recorded"} | amount: ${e.amount_band ?? "not recorded"}${closes}\n` +
    `  status: ${e.status}${e.lifecycle && e.lifecycle !== "open" ? ` (lifecycle: ${e.lifecycle})` : ""} | gates: ${e.gates.length ? e.gates.join(", ") : "none recorded"} | checked: ${e.checked_at ?? "not recorded"}`;
}
export function header(doc: IndexDoc): string { return `Source: ${PAYOUT_INDEX_LABEL} (data as of ${doc.generated_at ?? "unknown"}). ${PAYOUT_INDEX_NOTE}`; }

/** The index part of the daily brief. [] when neither feed is available. */
export function briefLines(entries: IndexEntry[], closing: ClosingDoc | null, paid: PaidWeekSource[] | null, generatedAt: string | null): string[] {
  if (!closing && !paid) return [];
  const lines = [`Payout index (${PAYOUT_INDEX_LABEL}, data as of ${generatedAt ?? "unknown"}):`], byId = new Map(entries.map((e) => [e.id, e] as const));
  if (closing) {
    const soon = entries.filter((e) => typeof e.closes_in_hours === "number" && e.closes_in_hours <= 72).sort(order), d1 = soon.filter((e) => e.closes_in_hours! <= 24);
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
