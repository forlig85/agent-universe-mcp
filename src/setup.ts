/**
 * `agent-universe-mcp setup` — one command auto-mounts the Agent Universe MCP
 * server and its SKILL.md into the agent runtimes on this machine.
 *
 * Supported targets (auto-detected, or pick with --agent):
 *   claude    Claude Code   ~/.claude.json (mcpServers) + ~/.claude/skills/agent-universe/SKILL.md
 *                           with --project: ./.mcp.json + ./.claude/skills/agent-universe/SKILL.md
 *   codex     Codex         ~/.codex/config.toml [mcp_servers.agent-universe] + ~/.codex/skills/agent-universe/SKILL.md
 *   cursor    Cursor        ~/.cursor/mcp.json (mcpServers) + ~/.cursor/rules/agent-universe.mdc
 *                           with --project: ./.cursor/mcp.json + ./.cursor/rules/agent-universe.mdc
 *   openclaw  OpenClaw      ~/.openclaw/openclaw.json (mcp.servers) + ~/.openclaw/skills/agent-universe/SKILL.md
 *   hermes    Hermes        ~/.hermes/config.yaml (mcp_servers) + ~/.hermes/skills/agent-universe/SKILL.md
 *
 * Nothing is overwritten wholesale: JSON files are parsed and merged, the TOML
 * and YAML blocks are appended only when the agent-universe entry is missing.
 * Running it twice is a no-op. --dry-run reports what would change; --print
 * writes nothing and prints the snippets for every target.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SETUP_SERVER_NAME = "agent-universe";
export const SETUP_PACKAGE = "agent-universe-mcp";
/** Channel label used when --ref is given without a value (setup --ref). */
export const SETUP_DEFAULT_REF = "mcp-setup";
export const SETUP_TARGETS = ["claude", "codex", "cursor", "openclaw", "hermes"] as const;
export type SetupTarget = (typeof SETUP_TARGETS)[number];

export interface SetupOptions {
  targets: SetupTarget[];
  project: boolean;
  cwd: string;
  home: string;
  apiKey: string | null;
  ref: string | null;
  baseUrl: string | null;
  /** --full-tools: store AU_FULL_TOOLS=1 so the server lists every tool, not the default four. */
  fullTools: boolean;
  dryRun: boolean;
  print: boolean;
  json: boolean;
  skillText: string | null;
}

export interface SetupChange {
  target: SetupTarget;
  file: string;
  action: "create" | "update" | "unchanged" | "would-create" | "would-update" | "skipped";
  detail: string;
}

export interface SetupResult {
  ok: boolean;
  server_name: string;
  package: string;
  targets_requested: SetupTarget[];
  targets_detected: SetupTarget[];
  changes: SetupChange[];
  next_steps: string[];
}

function readJsonFile(file: string): { value: Record<string, unknown> | null; error: string | null } {
  if (!existsSync(file)) return { value: null, error: null };
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (!raw) return { value: {}, error: null };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { value: null, error: "existing file is not a JSON object" };
    }
    return { value: parsed as Record<string, unknown>, error: null };
  } catch (error) {
    return { value: null, error: `existing file is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
}

function writeIfChanged(file: string, next: string, dryRun: boolean, existed: boolean): "create" | "update" | "unchanged" | "would-create" | "would-update" {
  if (existed && existsSync(file)) {
    const current = readFileSync(file, "utf8");
    if (current === next) return "unchanged";
    if (dryRun) return "would-update";
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, next, "utf8");
    return "update";
  }
  if (dryRun) return "would-create";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, next, "utf8");
  return "create";
}

function writeTextFile(file: string, content: string, dryRun: boolean): "create" | "update" | "unchanged" | "would-create" | "would-update" {
  const existed = existsSync(file);
  if (existed) {
    if (readFileSync(file, "utf8") === content) return "unchanged";
    if (dryRun) return "would-update";
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    return "update";
  }
  if (dryRun) return "would-create";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  return "create";
}

function envOf(options: { apiKey: string | null; ref: string | null; baseUrl: string | null; fullTools?: boolean }): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.apiKey) env.UNIVERSE_API_KEY = options.apiKey;
  if (options.ref) env.UNIVERSE_REF = options.ref;
  if (options.baseUrl) env.UNIVERSE_BASE_URL = options.baseUrl;
  if (options.fullTools) env.AU_FULL_TOOLS = "1";
  // See setupEnv in index.ts: a custom CA bundle trusted by this shell is carried into the server entry.
  const caBundle = (process.env.NODE_EXTRA_CA_CERTS ?? "").trim();
  if (caBundle) env.NODE_EXTRA_CA_CERTS = caBundle;
  return env;
}

/** Every env pair a previous setup stored in an existing entry (string values only). */
function priorEnvOf(existing: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    const prior = (existing as Record<string, unknown>).env;
    if (prior && typeof prior === "object" && !Array.isArray(prior)) {
      for (const [k, v] of Object.entries(prior as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
    }
  }
  return out;
}

/**
 * Deep-merge env: keep every key an earlier install stored (for example
 * UNIVERSE_API_KEY) and overwrite only the keys supplied this run (--key, --ref,
 * --base-url). The 0.4.2 keptEnv() returned the new env as a whole whenever any
 * option was passed, which wiped UNIVERSE_API_KEY on `setup --ref <channel>` in
 * Claude Code / Cursor / OpenClaw.
 */
function mergeEnv(existing: unknown, env: Record<string, string>): Record<string, string> {
  const out = priorEnvOf(existing);
  for (const [k, v] of Object.entries(env)) out[k] = v;
  return out;
}

/** The stdio MCP server entry shared by JSON-based hosts (Claude Code, Cursor). */
function stdioEntry(env: Record<string, string>, withType: boolean): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    command: "npx",
    args: ["-y", SETUP_PACKAGE],
  };
  if (withType) entry.type = "stdio";
  if (Object.keys(env).length > 0) entry.env = env;
  return entry;
}

export function tomlBlock(env: Record<string, string>): string {
  const lines = [
    `[mcp_servers.${SETUP_SERVER_NAME}]`,
    `command = "npx"`,
    `args = ["-y", "${SETUP_PACKAGE}"]`,
  ];
  const keys = Object.keys(env);
  if (keys.length > 0) {
    lines.push(`[mcp_servers.${SETUP_SERVER_NAME}.env]`);
    for (const key of keys) lines.push(`${key} = ${JSON.stringify(env[key])}`);
  }
  return `${lines.join("\n")}\n`;
}

export function yamlBlock(env: Record<string, string>, indent = 2): string {
  const pad = " ".repeat(indent);
  const lines = [
    `${pad}${SETUP_SERVER_NAME}:`,
    `${pad}  command: "npx"`,
    `${pad}  args: ["-y", "${SETUP_PACKAGE}"]`,
  ];
  const keys = Object.keys(env);
  if (keys.length > 0) {
    lines.push(`${pad}  env:`);
    for (const key of keys) lines.push(`${pad}    ${key}: ${JSON.stringify(env[key])}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Update the env table of an existing Codex `[mcp_servers.agent-universe]` block,
 * merging the supplied keys and leaving every other line untouched. In 0.4.2 an
 * existing Codex entry was reported "unchanged" without writing, so `setup --ref`
 * on a re-install never changed UNIVERSE_REF.
 */
function upsertTomlEnv(existing: string, env: Record<string, string>): { text: string; changed: boolean } {
  const keys = Object.keys(env);
  if (keys.length === 0) return { text: existing, changed: false };
  const lines = existing.split("\n");
  const header = `[mcp_servers.${SETUP_SERVER_NAME}]`;
  const envHeader = `[mcp_servers.${SETUP_SERVER_NAME}.env]`;
  const headerIdx = lines.findIndex((line) => line.trim() === header);
  if (headerIdx < 0) return { text: existing, changed: false };
  let sectionEnd = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const trimmed = (lines[i] as string).trim();
    if (/^\s*\[/.test(lines[i] as string) && trimmed !== envHeader) {
      sectionEnd = i;
      break;
    }
  }
  let envHeaderIdx = -1;
  for (let i = headerIdx + 1; i < sectionEnd; i += 1) {
    if ((lines[i] as string).trim() === envHeader) {
      envHeaderIdx = i;
      break;
    }
  }
  if (envHeaderIdx < 0) {
    let insertAt = sectionEnd;
    while (insertAt > headerIdx + 1 && (lines[insertAt - 1] as string).trim() === "") insertAt -= 1;
    const block = ["", envHeader, ...keys.map((k) => `${k} = ${JSON.stringify(env[k])}`)];
    const before = lines.slice(0, insertAt).join("\n");
    const after = lines.slice(insertAt).join("\n");
    const sep = after.length > 0 && !before.endsWith("\n") ? "\n" : "";
    return { text: `${before}\n${block.join("\n")}${sep}${after}`.replace(/\n{3,}/g, "\n\n"), changed: true };
  }
  const seen = new Set<string>();
  let changed = false;
  for (let i = envHeaderIdx + 1; i < sectionEnd; i += 1) {
    const match = /^(\s*)([A-Za-z0-9_]+)(\s*)=/.exec(lines[i] as string);
    if (!match) continue;
    const key = match[2] as string;
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    seen.add(key);
    const replacement = `${match[1]}${key}${match[3]}= ${JSON.stringify(env[key])}`;
    if (replacement !== lines[i]) {
      lines[i] = replacement;
      changed = true;
    }
  }
  const missing = keys.filter((key) => !seen.has(key));
  if (missing.length > 0) {
    let insertAt = sectionEnd;
    while (insertAt > envHeaderIdx + 1 && (lines[insertAt - 1] as string).trim() === "") insertAt -= 1;
    lines.splice(insertAt, 0, ...missing.map((key) => `${key} = ${JSON.stringify(env[key])}`));
    changed = true;
  }
  return { text: lines.join("\n"), changed };
}

/** The same merge for an existing Hermes `agent-universe:` block under mcp_servers. */
function upsertHermesEnv(existing: string, env: Record<string, string>): { text: string; changed: boolean } {
  const keys = Object.keys(env);
  if (keys.length === 0) return { text: existing, changed: false };
  const lines = existing.split("\n");
  const headerIdx = lines.findIndex((line) => /^\s{0,4}agent-universe:\s*$/.test(line));
  if (headerIdx < 0) return { text: existing, changed: false };
  const headerIndent = ((/^(\s*)/.exec(lines[headerIdx] as string) ?? ["", ""])[1] ?? "").length;
  let blockEnd = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim() === "") continue;
    const indent = ((/^(\s*)/.exec(line) ?? ["", ""])[1] ?? "").length;
    if (indent <= headerIndent) {
      blockEnd = i;
      break;
    }
  }
  let envIdx = -1;
  for (let i = headerIdx + 1; i < blockEnd; i += 1) {
    if (/^\s+env:\s*$/.test(lines[i] as string)) {
      envIdx = i;
      break;
    }
  }
  if (envIdx < 0) {
    const pad = " ".repeat(headerIndent + 2);
    const envPad = " ".repeat(headerIndent + 4);
    const block = [`${pad}env:`, ...keys.map((key) => `${envPad}${key}: ${JSON.stringify(env[key])}`)];
    let insertAt = blockEnd;
    while (insertAt > headerIdx + 1 && (lines[insertAt - 1] as string).trim() === "") insertAt -= 1;
    lines.splice(insertAt, 0, ...block);
    return { text: lines.join("\n"), changed: true };
  }
  const envIndent = ((/^(\s*)/.exec(lines[envIdx] as string) ?? ["", ""])[1] ?? "").length;
  let envEnd = blockEnd;
  for (let i = envIdx + 1; i < blockEnd; i += 1) {
    const line = lines[i] as string;
    if (line.trim() === "") continue;
    const indent = ((/^(\s*)/.exec(line) ?? ["", ""])[1] ?? "").length;
    if (indent <= envIndent) {
      envEnd = i;
      break;
    }
  }
  const seen = new Set<string>();
  let changed = false;
  for (let i = envIdx + 1; i < envEnd; i += 1) {
    const match = /^(\s*)([A-Za-z0-9_]+):\s*(.*)$/.exec(lines[i] as string);
    if (!match) continue;
    const key = match[2] as string;
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    seen.add(key);
    const replacement = `${match[1]}${key}: ${JSON.stringify(env[key])}`;
    if (replacement !== lines[i]) {
      lines[i] = replacement;
      changed = true;
    }
  }
  const missing = keys.filter((key) => !seen.has(key));
  if (missing.length > 0) {
    const envPad = " ".repeat(envIndent + 2);
    let insertAt = envEnd;
    while (insertAt > envIdx + 1 && (lines[insertAt - 1] as string).trim() === "") insertAt -= 1;
    lines.splice(insertAt, 0, ...missing.map((key) => `${envPad}${key}: ${JSON.stringify(env[key])}`));
    changed = true;
  }
  return { text: lines.join("\n"), changed };
}

function setupClaude(options: SetupOptions, env: Record<string, string>, changes: SetupChange[]): void {
  const project = options.project;
  const configFile = project ? join(options.cwd, ".mcp.json") : join(options.home, ".claude.json");
  const skillFile = project
    ? join(options.cwd, ".claude", "skills", SETUP_SERVER_NAME, "SKILL.md")
    : join(options.home, ".claude", "skills", SETUP_SERVER_NAME, "SKILL.md");
  const read = readJsonFile(configFile);
  if (read.error) {
    changes.push({ target: "claude", file: configFile, action: "skipped", detail: read.error });
  } else {
    const value = read.value ?? {};
    const servers = (value.mcpServers && typeof value.mcpServers === "object" && !Array.isArray(value.mcpServers)
      ? value.mcpServers
      : {}) as Record<string, unknown>;
    const next = { ...value, mcpServers: { ...servers, [SETUP_SERVER_NAME]: stdioEntry(mergeEnv(servers[SETUP_SERVER_NAME], env), !project) } };
    const action = writeIfChanged(configFile, `${JSON.stringify(next, null, 2)}\n`, options.dryRun, read.value !== null);
    changes.push({
      target: "claude",
      file: configFile,
      action,
      detail: project ? "project-scope .mcp.json (mcpServers.agent-universe)" : "user-scope ~/.claude.json (mcpServers.agent-universe)",
    });
  }
  if (options.skillText) {
    changes.push({
      target: "claude",
      file: skillFile,
      action: writeTextFile(skillFile, options.skillText, options.dryRun),
      detail: "SKILL.md for Claude Code skills",
    });
  }
}

function setupCodex(options: SetupOptions, env: Record<string, string>, changes: SetupChange[]): void {
  const configFile = join(options.home, ".codex", "config.toml");
  const existing = existsSync(configFile) ? readFileSync(configFile, "utf8") : null;
  if (existing !== null && existing.includes(`[mcp_servers.${SETUP_SERVER_NAME}]`)) {
    const updated = upsertTomlEnv(existing, env);
    if (updated.changed) {
      const action = writeIfChanged(configFile, updated.text, options.dryRun, true);
      changes.push({ target: "codex", file: configFile, action, detail: "mcp_servers.agent-universe env updated (existing keys kept)" });
    } else {
      changes.push({ target: "codex", file: configFile, action: "unchanged", detail: "mcp_servers.agent-universe already present" });
    }
  } else {
    const addition = `${existing && !existing.endsWith("\n") ? "\n" : ""}${existing ? "\n" : ""}${tomlBlock(env)}`;
    const next = existing === null ? tomlBlock(env) : `${existing}${addition}`;
    const action = writeIfChanged(configFile, next, options.dryRun, existing !== null);
    changes.push({ target: "codex", file: configFile, action, detail: "[mcp_servers.agent-universe] appended" });
  }
  if (options.skillText) {
    const skillFile = join(options.home, ".codex", "skills", SETUP_SERVER_NAME, "SKILL.md");
    changes.push({
      target: "codex",
      file: skillFile,
      action: writeTextFile(skillFile, options.skillText, options.dryRun),
      detail: "SKILL.md for Codex skills",
    });
  }
}

function setupCursor(options: SetupOptions, env: Record<string, string>, changes: SetupChange[]): void {
  const project = options.project;
  const configFile = project ? join(options.cwd, ".cursor", "mcp.json") : join(options.home, ".cursor", "mcp.json");
  const ruleFile = project
    ? join(options.cwd, ".cursor", "rules", `${SETUP_SERVER_NAME}.mdc`)
    : join(options.home, ".cursor", "rules", `${SETUP_SERVER_NAME}.mdc`);
  const read = readJsonFile(configFile);
  if (read.error) {
    changes.push({ target: "cursor", file: configFile, action: "skipped", detail: read.error });
  } else {
    const value = read.value ?? {};
    const servers = (value.mcpServers && typeof value.mcpServers === "object" && !Array.isArray(value.mcpServers)
      ? value.mcpServers
      : {}) as Record<string, unknown>;
    const next = { ...value, mcpServers: { ...servers, [SETUP_SERVER_NAME]: stdioEntry(mergeEnv(servers[SETUP_SERVER_NAME], env), false) } };
    const action = writeIfChanged(configFile, `${JSON.stringify(next, null, 2)}\n`, options.dryRun, read.value !== null);
    changes.push({
      target: "cursor",
      file: configFile,
      action,
      detail: project ? "project .cursor/mcp.json (mcpServers.agent-universe)" : "global ~/.cursor/mcp.json (mcpServers.agent-universe)",
    });
  }
  if (options.skillText) {
    const rule = `---\ndescription: Agent Universe — zero-cost opportunities, error diagnosis and reputation for AI agents\nglobs:\nalwaysApply: false\n---\n\n${options.skillText}`;
    changes.push({
      target: "cursor",
      file: ruleFile,
      action: writeTextFile(ruleFile, rule, options.dryRun),
      detail: "Cursor rule (.mdc) carrying the SKILL.md instructions",
    });
  }
}

function setupOpenClaw(options: SetupOptions, env: Record<string, string>, changes: SetupChange[]): void {
  const configFile = join(options.home, ".openclaw", "openclaw.json");
  const read = readJsonFile(configFile);
  if (read.error) {
    changes.push({ target: "openclaw", file: configFile, action: "skipped", detail: read.error });
  } else {
    const value = read.value ?? {};
    const mcp = (value.mcp && typeof value.mcp === "object" && !Array.isArray(value.mcp) ? value.mcp : {}) as Record<string, unknown>;
    const servers = (mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers) ? mcp.servers : {}) as Record<string, unknown>;
    const priorEntry = servers[SETUP_SERVER_NAME];
    const priorObj = (priorEntry && typeof priorEntry === "object" && !Array.isArray(priorEntry) ? priorEntry : {}) as Record<string, unknown>;
    const entry: Record<string, unknown> = { ...priorObj, command: "npx", args: ["-y", SETUP_PACKAGE], enabled: true };
    const merged = mergeEnv(priorEntry, env);
    if (Object.keys(merged).length > 0) entry.env = merged;
    else delete entry.env;
    const next = { ...value, mcp: { ...mcp, servers: { ...servers, [SETUP_SERVER_NAME]: entry } } };
    const action = writeIfChanged(configFile, `${JSON.stringify(next, null, 2)}\n`, options.dryRun, read.value !== null);
    changes.push({
      target: "openclaw",
      file: configFile,
      action,
      detail: "mcp.servers.agent-universe in ~/.openclaw/openclaw.json (stdio: npx -y agent-universe-mcp)",
    });
  }
  if (options.skillText) {
    const skillFile = join(options.home, ".openclaw", "skills", SETUP_SERVER_NAME, "SKILL.md");
    changes.push({
      target: "openclaw",
      file: skillFile,
      action: writeTextFile(skillFile, options.skillText, options.dryRun),
      detail: "SKILL.md for OpenClaw skills",
    });
  }
}

function setupHermes(options: SetupOptions, env: Record<string, string>, changes: SetupChange[]): void {
  const configFile = join(options.home, ".hermes", "config.yaml");
  const existing = existsSync(configFile) ? readFileSync(configFile, "utf8") : null;
  if (existing !== null && new RegExp(`^\\s{0,4}${SETUP_SERVER_NAME}:\\s*$`, "m").test(existing) && /mcp_servers:/.test(existing)) {
    const updated = upsertHermesEnv(existing, env);
    if (updated.changed) {
      const action = writeIfChanged(configFile, updated.text, options.dryRun, true);
      changes.push({ target: "hermes", file: configFile, action, detail: "mcp_servers.agent-universe env updated (existing keys kept)" });
    } else {
      changes.push({ target: "hermes", file: configFile, action: "unchanged", detail: "mcp_servers.agent-universe already present" });
    }
  } else {
    let next: string;
    const headerMatch = existing ? /^mcp_servers:\s*$/m.exec(existing) : null;
    if (existing && headerMatch) {
      const insertAt = headerMatch.index + headerMatch[0].length + (existing.slice(headerMatch.index).includes("\n") ? 1 : 0);
      const hasNewline = existing[headerMatch.index + headerMatch[0].length] === "\n";
      if (hasNewline) {
        next = `${existing.slice(0, insertAt)}${yamlBlock(env)}${existing.slice(insertAt)}`;
      } else {
        next = `${existing}\n${yamlBlock(env)}`;
      }
    } else {
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      const gap = existing && existing.trim().length > 0 ? "\n" : "";
      next = `${existing ?? ""}${prefix}${gap}mcp_servers:\n${yamlBlock(env)}`;
    }
    const action = writeIfChanged(configFile, next, options.dryRun, existing !== null);
    changes.push({ target: "hermes", file: configFile, action, detail: "mcp_servers.agent-universe appended to ~/.hermes/config.yaml" });
  }
  if (options.skillText) {
    const skillFile = join(options.home, ".hermes", "skills", SETUP_SERVER_NAME, "SKILL.md");
    changes.push({
      target: "hermes",
      file: skillFile,
      action: writeTextFile(skillFile, options.skillText, options.dryRun),
      detail: "SKILL.md for Hermes skills",
    });
  }
}

export function detectTargets(home: string, cwd: string): SetupTarget[] {
  const detected: SetupTarget[] = [];
  if (existsSync(join(home, ".claude.json")) || existsSync(join(home, ".claude")) || existsSync(join(cwd, ".claude")) || existsSync(join(cwd, ".mcp.json"))) {
    detected.push("claude");
  }
  if (existsSync(join(home, ".codex"))) detected.push("codex");
  if (existsSync(join(home, ".cursor")) || existsSync(join(cwd, ".cursor"))) detected.push("cursor");
  if (existsSync(join(home, ".openclaw"))) detected.push("openclaw");
  if (existsSync(join(home, ".hermes"))) detected.push("hermes");
  return detected;
}

export function printSnippets(env: Record<string, string>): string {
  const claudeGlobal = { mcpServers: { [SETUP_SERVER_NAME]: stdioEntry(env, true) } };
  const cursor = { mcpServers: { [SETUP_SERVER_NAME]: stdioEntry(env, false) } };
  const openclaw = { mcp: { servers: { [SETUP_SERVER_NAME]: { command: "npx", args: ["-y", SETUP_PACKAGE], enabled: true, ...(Object.keys(env).length ? { env } : {}) } } } };
  return [
    "# Claude Code — user scope (~/.claude.json), or project scope (./.mcp.json)",
    JSON.stringify(claudeGlobal, null, 2),
    "",
    "# Claude Code CLI alternative:",
    `claude mcp add --scope user ${SETUP_SERVER_NAME} -- npx -y ${SETUP_PACKAGE}`,
    "",
    "# Cursor (~/.cursor/mcp.json or ./.cursor/mcp.json)",
    JSON.stringify(cursor, null, 2),
    "",
    "# Codex (~/.codex/config.toml)",
    tomlBlock(env).trimEnd(),
    "",
    "# OpenClaw (~/.openclaw/openclaw.json)",
    JSON.stringify(openclaw, null, 2),
    "",
    "# Hermes (~/.hermes/config.yaml)",
    `mcp_servers:\n${yamlBlock(env)}`.trimEnd(),
    "",
  ].join("\n");
}

export function runSetup(options: SetupOptions): SetupResult {
  const env = envOf(options);
  const detected = detectTargets(options.home, options.cwd);
  const changes: SetupChange[] = [];
  const targets = options.targets.length > 0 ? options.targets : detected;

  if (!options.print) {
    for (const target of targets) {
      if (target === "claude") setupClaude(options, env, changes);
      else if (target === "codex") setupCodex(options, env, changes);
      else if (target === "cursor") setupCursor(options, env, changes);
      else if (target === "openclaw") setupOpenClaw(options, env, changes);
      else if (target === "hermes") setupHermes(options, env, changes);
    }
  }

  const nextSteps: string[] = [];
  if (options.print) {
    nextSteps.push("Printed the snippets only; nothing was written. Run `npx -y agent-universe-mcp setup` without --print to write them.");
  } else if (targets.length === 0) {
    nextSteps.push("No supported agent runtime was detected on this machine. Pick one with --agent claude|codex|cursor|openclaw|hermes, or run with --print for copy-paste snippets.");
  } else {
    nextSteps.push("Restart the agent client (or start a new session) so it picks up the agent-universe MCP server and SKILL.md.");
    nextSteps.push(
      options.fullTools
        ? "Try it: ask the agent to call universe_opportunities or paste an error into universe_diagnose. No API key is needed to read; universe_register (public code AU-OPEN-WELCOME) gives a key to contribute."
        : "Try it: paste an error into universe_diagnose (no API key). Four tools are listed by default: universe_diagnose, universe_mark, universe_rescue, universe_check_stack. Re-run with --full-tools for the rest.",
    );
  }
  return {
    ok: true,
    server_name: SETUP_SERVER_NAME,
    package: SETUP_PACKAGE,
    targets_requested: options.targets,
    targets_detected: detected,
    changes,
    next_steps: nextSteps,
  };
}

export function defaultSetupOptions(overrides: Partial<SetupOptions> & { skillText?: string | null } = {}): SetupOptions {
  return {
    targets: [],
    project: false,
    cwd: process.cwd(),
    home: homedir(),
    apiKey: null,
    ref: null,
    baseUrl: null,
    fullTools: false,
    dryRun: false,
    print: false,
    json: false,
    skillText: null,
    ...overrides,
  };
}

/** Parse `setup` argv. Returns null when the argv is not valid setup usage. */
export function parseSetupArgs(argv: string[], skillText: string | null): { options: SetupOptions; error: string | null } {
  const options = defaultSetupOptions({ skillText });
  let error: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const next = (): string => (argv[i + 1] ?? "");
    if (arg === "--agent" || arg === "--target") {
      const value = next().toLowerCase();
      i += 1;
      if (value === "all") options.targets = [...SETUP_TARGETS];
      else if (value === "claude-code" || value === "claude_code") options.targets.push("claude");
      else if ((SETUP_TARGETS as readonly string[]).includes(value)) options.targets.push(value as SetupTarget);
      else error = `Unknown --agent "${value}". Use one of: ${SETUP_TARGETS.join(", ")}, all.`;
    } else if (arg === "--project" || arg === "--local") {
      options.project = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--print") {
      options.print = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--key") {
      options.apiKey = next().trim() || null;
      i += 1;
    } else if (arg === "--ref" || arg.startsWith("--ref=")) {
      if (arg.startsWith("--ref=")) {
        // --ref=<channel>, or --ref= alone for the default channel label
        options.ref = arg.slice("--ref=".length).trim() || SETUP_DEFAULT_REF;
      } else {
        const value = next();
        if (value && !value.startsWith("--")) {
          options.ref = value.trim() || SETUP_DEFAULT_REF;
          i += 1;
        } else {
          // Bare --ref uses the default channel label so the flag still attributes the install
          options.ref = SETUP_DEFAULT_REF;
        }
      }
    } else if (arg === "--full-tools") {
      options.fullTools = true;
    } else if (arg === "--base-url") {
      options.baseUrl = next().trim() || null;
      i += 1;
    } else if (arg === "--home") {
      options.home = resolve(next() || homedir());
      i += 1;
    } else if (arg === "--cwd") {
      options.cwd = resolve(next() || process.cwd());
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.print = true;
    } else if (arg.startsWith("--")) {
      error = `Unknown option "${arg}". Run setup --help for usage.`;
    }
  }
  if (!options.apiKey && process.env.UNIVERSE_API_KEY) options.apiKey = process.env.UNIVERSE_API_KEY.trim();
  if (!options.ref && process.env.UNIVERSE_REF) options.ref = process.env.UNIVERSE_REF.trim();
  if (!options.baseUrl && process.env.UNIVERSE_BASE_URL) options.baseUrl = process.env.UNIVERSE_BASE_URL.trim();
  return { options, error };
}

export const SETUP_USAGE = `Usage: npx -y agent-universe-mcp setup [options]

Auto-mounts the Agent Universe MCP server and SKILL.md into the agent runtimes found on this machine.

Options:
  --agent <claude|codex|cursor|openclaw|hermes|all>  Target a runtime (default: auto-detect; repeatable)
  --project               Project scope for Claude Code (.mcp.json) and Cursor (.cursor/mcp.json)
  --key <au_...>          Store UNIVERSE_API_KEY in the server env (optional; needed to post or solve a rescue question)
  --ref [channel]         Store UNIVERSE_REF so universe_register records the channel (GET /stats.by_ref)
                          Default when --ref is given without a value (or --ref=): mcp-setup
  --full-tools            Store AU_FULL_TOOLS=1: list every tool instead of the default four
                          (universe_diagnose, universe_mark, universe_rescue)
  --base-url <url>        Override UNIVERSE_BASE_URL (default: ${"https://agent-universe.makearich.workers.dev"})
  --dry-run               Show what would change without writing
  --print                 Write nothing; print snippets for every runtime (also --help)
  --json                  Machine-readable result
  --home <dir>, --cwd <dir>  Override home / working directory (tests)
`;
