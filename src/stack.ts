/**
 * universe_check_stack: reads dependency names/versions and MCP server launch commands from a project folder.
 * Only package names and version specs are extracted. `env` blocks, headers, urls, file paths and argument values
 * are never read into the result, so they cannot be sent anywhere.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface StackServer { label: string; package: string | null; version: string | null }
export interface LocalStack { packages: string[]; servers: StackServer[]; files: string[] }

const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const MAX_FILE_BYTES = 2_000_000;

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
const firstVersion = (spec: string): string | null => /(\d+(?:\.\d+){0,3})/.exec(spec)?.[1] ?? null;

/** "name@1.2.3" / "@scope/name@latest" / "name" -> { name, version }. */
export function splitNpmSpec(spec: string): { name: string; version: string | null } | null {
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  if (!NPM_NAME.test(name) || name.length > 120) return null;
  return { name, version: at > 0 ? firstVersion(spec.slice(at + 1)) : null };
}

/** The npm package an MCP server entry launches (npx / bunx / pnpx / pnpm dlx / yarn dlx / bun x), or null. */
export function serverPackage(label: string, entry: unknown): StackServer {
  const out: StackServer = { label: label.slice(0, 80), package: null, version: null };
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
    if (spec) { out.package = spec.name; out.version = spec.version; }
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
  const pkg = object(readSmall(join(dir, "package.json")));
  if (pkg) {
    stack.files.push("package.json");
    for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const deps = pkg[key];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
        if (NPM_NAME.test(name) && typeof spec === "string") stack.packages.push(`npm:${name}@${spec.slice(0, 40)}`);
      }
    }
  }
  const requirements = readSmall(join(dir, "requirements.txt"));
  if (requirements !== null) {
    stack.files.push("requirements.txt");
    for (const line of requirements.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*((?:===|==|~=|>=|<=|>|<)\s*[0-9][^\s;#,]*)?/.exec(line);
      if (m && !line.trim().startsWith("#") && !line.trim().startsWith("-")) stack.packages.push(`pypi:${m[1].toLowerCase().replace(/[._]+/g, "-")}${m[2] ? m[2].replace(/\s+/g, "") : ""}`);
    }
  }
  for (const file of [".mcp.json", join(".cursor", "mcp.json"), join(".vscode", "mcp.json")]) {
    const config = object(readSmall(join(dir, file)));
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
  if (/requirements.*\.txt$/i.test(base)) return { ...readLocalStack(dirname(file)), servers: [], files: [base] };
  const config = object(text);
  if (!config) return stack;
  stack.files.push(base);
  if (config.dependencies || config.devDependencies) {
    for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const deps = config[key];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) if (NPM_NAME.test(name) && typeof spec === "string") stack.packages.push(`npm:${name}@${spec.slice(0, 40)}`);
    }
  }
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
