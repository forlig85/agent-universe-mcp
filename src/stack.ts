/**
 * universe_check_stack: reads dependency names/versions and MCP server launch commands from a project folder.
 * Only package names and version specs are extracted. `env` blocks, headers, urls, file paths and argument values
 * are never read into the result, so they cannot be sent anywhere.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";

export type VersionKind = "none" | "pinned" | "range" | "invalid";

export interface StackServer { label: string; package: string | null; version: string | null; versionKind?: VersionKind }
export interface LocalStack { packages: string[]; servers: StackServer[]; files: string[]; notes?: string[] }
export interface SplitNpmSpec { name: string; version: string | null; versionSpec: string | null; versionKind: VersionKind }
export interface ParsedPackageSpec { ecosystem: "npm" | "pypi"; name: string; versionSpec: string | null; versionKind: VersionKind }

// Strict, lowercase-only npm package name used for anything that may leave the machine.
const NPM_NAME_STRICT = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const MAX_FILE_BYTES = 2_000_000;
const MAX_SPEC_LENGTH = 200;
const MAX_NAME_LENGTH = 120;
const MAX_VERSION_LENGTH = 24;
const STRICT_VERSION = /^\d+(?:\.\d+){1,3}$/;
const RANGE_VERSION = /^(===|==|~=|\^|~|>=|<=|>|<|=)(\d+(?:\.\d+){1,3})$/;
const NPM_RANGE_OPS = new Set(["^", "~", ">=", "<=", ">", "<", "="]);
const PYPI_RANGE_OPS = new Set(["===", "==", "~=", ">=", "<=", ">", "<"]);

/**
 * Strict allowlist for a version string (0.7.2): only a plain pinned dotted number (1-4 numeric parts) or a single
 * simple comparator with such a number. Anything else (paths, file:, URLs, git+, query/hash suffixes, build metadata,
 * pre-releases, whitespace, wildcards, latest, complex ranges, overlong strings) is "invalid" and must not be sent.
 */
export function classifyVersion(raw: string, ecosystem: "npm" | "pypi"): { version: string | null; versionSpec: string | null; versionKind: VersionKind } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_VERSION_LENGTH) return { version: null, versionSpec: null, versionKind: "invalid" };
  if (STRICT_VERSION.test(raw)) return { version: raw, versionSpec: raw, versionKind: "pinned" };
  const m = RANGE_VERSION.exec(raw);
  if (m) {
    const op = m[1] as string, num = m[2] as string;
    if ((ecosystem === "npm" ? NPM_RANGE_OPS : PYPI_RANGE_OPS).has(op)) return { version: null, versionSpec: `${op}${num}`, versionKind: "range" };
  }
  return { version: null, versionSpec: null, versionKind: "invalid" };
}

/**
 * 0.8.1: one package.json dependency -> a canonical identifier. Only an allowlisted name and an allowlisted version
 * (pinned or one simple comparator) are kept; any other spec (file:, link:, git+, workspace:, URLs, tags, ranges with
 * several parts) leaves the name alone. The raw spec text is never stored.
 */
export function npmEntry(name: string, rawSpec: unknown): { entry: string; held: boolean } | null {
  if (!NPM_NAME_STRICT.test(name) || name.length > MAX_NAME_LENGTH) return null;
  const c = typeof rawSpec === "string" ? classifyVersion(rawSpec.trim(), "npm") : { versionSpec: null, versionKind: "invalid" as VersionKind };
  if (c.versionKind === "pinned" || c.versionKind === "range") return { entry: `npm:${name}@${c.versionSpec}`, held: false };
  return { entry: `npm:${name}${HELD_NPM}`, held: true };
}

/** Marker for "a version was given but it is not an allowlisted version": the entry is held locally and never sent.
 *  It replaces the raw text, and survives --save / --before, so a held entry stays held. */
export const HELD_NPM = "@?", HELD_PYPI = "==?";
export type RequirementKind = VersionKind | "compound" | "url";
/**
 * 0.8.1: one requirements.txt line (PEP 508 subset) -> a canonical identifier. Handles extras, environment markers,
 * inline comments, --hash options, parenthesised specifiers and "name @ url". A specifier set with more than one
 * clause (">=1.70,<1.80"), "!=" or a wildcard is not reduced to one of its clauses: the version is held and only the
 * name is kept. Options (-r, -e, --index-url ...) and anything that does not parse are skipped.
 */
export function requirementEntry(rawLine: string): { entry: string; kind: RequirementKind } | null {
  let line = rawLine.replace(/(^|\s)#.*$/, "").trim();
  if (!line || line.startsWith("-")) return null;
  line = line.replace(/\s+--\S.*$/, "").trim();
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(\[[^\]]*\])?\s*(.*)$/.exec(line);
  if (!m) return null;
  const name = m[1]!.toLowerCase().replace(/[._]+/g, "-");
  if (name.length > MAX_NAME_LENGTH) return null;
  let rest = m[3]!.trim();
  if (rest.startsWith("@")) return { entry: `pypi:${name}`, kind: "url" };
  const marker = rest.indexOf(";");
  if (marker >= 0) rest = rest.slice(0, marker).trim();
  if (rest.startsWith("(") && rest.endsWith(")")) rest = rest.slice(1, -1).trim();
  if (!rest) return { entry: `pypi:${name}`, kind: "none" };
  const clauses = rest.split(",").map((c) => c.replace(/\s+/g, "")).filter(Boolean);
  // every clause must be a plain comparator with a plain version (a trailing .* only with == or !=); anything else
  // (local versions "+acme", pre-releases, query strings, URLs) makes the version junk: the entry is held
  const legit = (c: string) => /^(===|==|!=|~=|>=|<=|>|<)\d+(?:\.\d+){0,3}$/.test(c) || /^(==|!=)\d+(?:\.\d+){0,2}\.\*$/.test(c);
  if (!clauses.length || !clauses.every(legit)) return { entry: `pypi:${name}${HELD_PYPI}`, kind: "invalid" };
  if (clauses.length !== 1) return { entry: `pypi:${name}`, kind: "compound" };
  const c = /^(===|==|~=|>=|<=|>|<)(\d+(?:\.\d+){1,3})$/.exec(clauses[0]!);
  if (!c) return { entry: `pypi:${name}`, kind: "compound" };
  const exact = c[1] === "==" || c[1] === "===";
  return { entry: `pypi:${name}${exact ? "==" : c[1]}${c[2]}`, kind: exact ? "pinned" : "range" };
}
function requirementsInto(stack: LocalStack, text: string): void {
  const joined = text.replace(/\\\r?\n/g, " ");
  for (const line of joined.split(/\r?\n/)) {
    const r = requirementEntry(line);
    if (!r) continue;
    stack.packages.push(r.entry);
    if (r.kind === "compound" || r.kind === "url") (stack.notes ??= []).push(`${r.entry} — ${r.kind === "compound" ? "version spec has several conditions or excludes versions" : "installed from a URL"}; the name is sent without a version`);
    else if (r.kind === "invalid") (stack.notes ??= []).push(`${r.entry} — version spec is not a plain version; held locally, not sent`);
  }
}
function dependenciesInto(stack: LocalStack, pkg: Record<string, unknown>): void {
  for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const deps = pkg[key];
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      const e = npmEntry(name, spec);
      if (!e) continue;
      stack.packages.push(e.entry);
      if (e.held) (stack.notes ??= []).push(`${e.entry} — version spec is not a plain version; held locally, not sent`);
    }
  }
}

/** 0.8.2: a manifest inside a scanned folder is read only if its real path stays inside that folder (a symbolic link
 *  that leads out of the project is not followed). A file the user names explicitly is read as given. */
function readInside(dir: string, name: string): string | null {
  // 0.8.3: the real path is checked whatever is a link — the file itself or any folder on the way (.cursor, .vscode)
  try {
    const base = realpathSync(dir), path = join(dir, name);
    if (!existsSync(path)) return null;
    const real = realpathSync(path);
    if (!real.startsWith(base + sep)) return null;
    return readSmall(real);
  } catch {
    return null;
  }
}
function readSmall(path: string): string | null {
  try {
    if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size > MAX_FILE_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
function object(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
/**
 * "name@1.2.3" / "@scope/name@1.2.3" / "name" -> { name, version, versionKind }. A version tail that is not a plain
 * pinned version (range, pre-release, path, URL, suffix, ...) is never reduced to its leading digits: version stays
 * null and versionKind records why (0.7.2). Specs whose name is not a valid npm name return null.
 */
export function splitNpmSpec(spec: string): SplitNpmSpec | null {
  if (typeof spec !== "string" || spec.length > MAX_SPEC_LENGTH) return null;
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  if (!NPM_NAME_STRICT.test(name) || name.length > MAX_NAME_LENGTH) return null;
  if (at <= 0) return { name, version: null, versionSpec: null, versionKind: "none" };
  const classified = classifyVersion(spec.slice(at + 1), "npm");
  return { name, version: classified.version, versionSpec: classified.versionSpec, versionKind: classified.versionKind };
}

/**
 * Parses an explicit ecosystem-prefixed package entry ("npm:ai@5.0.301", "pypi:litellm==1.106.12", "pip:...").
 * Requires the ecosystem prefix; returns null on any syntax outside the allowlist. The caller still has to match
 * (ecosystem, name) against the public measured catalog.
 */
export function parsePackageSpec(spec: string): ParsedPackageSpec | null {
  if (typeof spec !== "string" || spec.length > MAX_SPEC_LENGTH) return null;
  const pre = /^(npm|pypi|pip):/i.exec(spec);
  if (!pre) return null;
  const ecosystem: "npm" | "pypi" = pre[1]!.toLowerCase() === "npm" ? "npm" : "pypi";
  const body = spec.slice(pre[0]!.length);
  if (!body || body.length > 160) return null;
  if (ecosystem === "npm") {
    const m = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(.*))?$/.exec(body);
    if (!m) return null;
    const name = m[1]!;
    if (name.length > MAX_NAME_LENGTH) return null;
    if (m[2] === undefined) return { ecosystem, name, versionSpec: null, versionKind: "none" };
    const classified = classifyVersion(m[2], "npm");
    return { ecosystem, name, versionSpec: classified.versionSpec, versionKind: classified.versionKind };
  }
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:(===|==|~=|>=|<=|>|<)(.*))?$/.exec(body);
  if (!m) return null;
  const name = m[1]!.toLowerCase().replace(/[._]+/g, "-");
  if (name.length > MAX_NAME_LENGTH) return null;
  if (m[2] === undefined) return { ecosystem, name, versionSpec: null, versionKind: "none" };
  const classified = classifyVersion(`${m[2]}${m[3] ?? ""}`, "pypi");
  return { ecosystem, name, versionSpec: classified.versionSpec, versionKind: classified.versionKind };
}

/**
 * 0.8.1: the only form a package entry is ever kept in (snapshot, --save, --json, MCP payload): rebuilt from the
 * parsed name and an allowlisted version, never the input text. Returns null for anything that does not parse.
 */
export function canonicalPackage(spec: string): { entry: string; held: boolean } | null {
  const p = parsePackageSpec(spec);
  if (!p) return null;
  const base = `${p.ecosystem}:${p.name}`;
  if (p.versionKind === "pinned") return { entry: p.ecosystem === "npm" ? `${base}@${p.versionSpec}` : `${base}==${p.versionSpec}`, held: false };
  if (p.versionKind === "range") return { entry: p.ecosystem === "npm" ? `${base}@${p.versionSpec}` : `${base}${p.versionSpec}`, held: false };
  if (p.versionKind === "invalid") return { entry: p.ecosystem === "npm" ? `${base}${HELD_NPM}` : `${base}${HELD_PYPI}`, held: true };
  return { entry: base, held: false };
}

/** The npm package an MCP server entry launches (npx / bunx / pnpx / pnpm dlx / yarn dlx / bun x), or null. */
export function serverPackage(label: string, entry: unknown): StackServer {
  const out: StackServer = { label: label.slice(0, 80), package: null, version: null, versionKind: "none" };
  if (!entry || typeof entry !== "object") return out;
  const e = entry as Record<string, unknown>;
  const command = (typeof e.command === "string" ? e.command : "").split(/[\\/]/).pop()?.replace(/\.(cmd|exe)$/i, "") ?? "";
  const all = Array.isArray(e.args) ? e.args.filter((a): a is string => typeof a === "string") : [];
  const runner = ["npx", "bunx", "pnpx"].includes(command);
  const dlx = ["pnpm", "yarn", "bun"].includes(command) && ["dlx", "x"].includes(all[0] ?? "");
  if (!runner && !dlx) return out;
  let skip = false;
  for (const arg of dlx ? all.slice(1) : all) {
    if (skip) { skip = false; continue; }
    if (arg === "-p" || arg === "--package") { skip = true; continue; }
    if (arg.startsWith("-")) continue;
    const spec = splitNpmSpec(arg);
    if (spec) { out.package = spec.name; out.version = spec.version; out.versionKind = spec.versionKind; }
    break;
  }
  return out;
}

export function serversFromConfig(config: Record<string, unknown> | null): StackServer[] {
  if (!config) return [];
  const map = config.mcpServers ?? config.servers ?? (config.mcp as Record<string, unknown> | undefined)?.servers;
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  return Object.entries(map as Record<string, unknown>).slice(0, 60).map(([label, entry]) => serverPackage(label, entry));
}

/** Reads package.json, requirements.txt and the MCP config files of one folder. Missing files are skipped. */
export function readLocalStack(dir: string): LocalStack {
  const stack: LocalStack = { packages: [], servers: [], files: [] };
  const pkg = object(readInside(dir, "package.json"));
  if (pkg) {
    stack.files.push("package.json");
    dependenciesInto(stack, pkg);
  }
  const requirements = readInside(dir, "requirements.txt");
  if (requirements !== null) {
    stack.files.push("requirements.txt");
    requirementsInto(stack, requirements);
  }
  for (const file of [".mcp.json", join(".cursor", "mcp.json"), join(".vscode", "mcp.json")]) {
    const config = object(readInside(dir, file));
    if (!config) continue;
    stack.files.push(file.replace(/\\/g, "/"));
    for (const server of serversFromConfig(config)) {
      if (!stack.servers.some((s) => s.label === server.label && s.package === server.package)) stack.servers.push(server);
    }
  }
  stack.packages = [...new Set(stack.packages)].slice(0, 400);
  return stack;
}

/** A single file: an MCP config (any name), a package.json or a requirements.txt. */
export function readStackFile(file: string): LocalStack {
  const stack: LocalStack = { packages: [], servers: [], files: [] };
  const text = readSmall(file);
  if (text === null) return stack;
  const base = basename(file);
  // 0.8.1: a requirements file given on its own is read on its own; its folder's other manifests are not
  if (/\.txt$/i.test(base)) {
    stack.files.push(base);
    requirementsInto(stack, text);
    stack.packages = [...new Set(stack.packages)].slice(0, 400);
    return stack;
  }
  const config = object(text);
  if (!config) return stack;
  stack.files.push(base);
  if (config.dependencies || config.devDependencies || config.optionalDependencies) dependenciesInto(stack, config);
  stack.servers = serversFromConfig(config);
  return stack;
}

/** MCP configs outside the project: Claude Code, Cursor, Claude Desktop. Only read when asked for (--global). */
export function globalConfigFiles(home: string, appData: string | undefined): string[] {
  return [
    join(home, ".claude.json"),
    join(home, ".cursor", "mcp.json"),
    join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    join(home, ".config", "Claude", "claude_desktop_config.json"),
    ...(appData ? [join(appData, "Claude", "claude_desktop_config.json")] : []),
  ];
}

export function mergeStacks(stacks: LocalStack[]): LocalStack {
  const out: LocalStack = { packages: [], servers: [], files: [] };
  for (const s of stacks) {
    out.files.push(...s.files);
    out.packages.push(...s.packages);
    if (s.notes?.length) (out.notes ??= []).push(...s.notes);
    for (const server of s.servers) if (!out.servers.some((x) => x.label === server.label && x.package === server.package)) out.servers.push(server);
  }
  out.packages = [...new Set(out.packages)].slice(0, 400);
  out.servers = out.servers.slice(0, 60);
  return out;
}

/** Name of a "npm:name@spec" / "pypi:name==1" / "name@1" entry, without ecosystem prefix and version. */
export function specName(spec: string): string {
  const body = spec.replace(/^(npm|pypi|pip):/i, "").replace(/\[[^\]]*\]/, "");
  const py = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(===|==|~=|!=|>=|<=|>|<)/.exec(body);
  if (py) return py[1].toLowerCase().replace(/[._]+/g, "-");
  const at = body.lastIndexOf("@");
  return at > 0 ? body.slice(0, at) : body.trim();
}
