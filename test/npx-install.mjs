#!/usr/bin/env node
/**
 * Checks the one-command install path.
 *
 * Packs this package the way npx/npm resolves it (npm pack runs `prepare`, so
 * `dist/` is built on the fly), installs the tarball into an empty project with
 * no dev dependencies, and drives the installed `agent-universe-mcp` binary
 * over stdio: initialize, then tools/list. Nothing here talks to the live
 * Agent Universe API — the handshake and the tool list need no HTTP call.
 *
 *   npm run test:npx      (after: npm ci)
 */

import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const EXPECTED_TOOLS = [
  "universe_search",
  "universe_suggest",
  "universe_info",
  "universe_register",
  "universe_contribute",
  "universe_list_contributions",
  "universe_me",
  "universe_ticket",
  "universe_stats",
];

let failures = 0;
function check(label, condition, extra) {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ""}`);
  }
}

function npm(args, cwd) {
  return execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Sends JSON-RPC lines to a stdio MCP server and collects the replies. */
function driveServer(command, args) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  const replies = new Map();
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "npx-install-check", version: "0.0.0" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ];

  const waiters = new Map();
  const done = new Promise((resolveDone, rejectDone) => {
    const timer = setTimeout(() => rejectDone(new Error("timed out waiting for tools/list")), 30_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message.id !== "undefined") {
          replies.set(message.id, message);
          const waiter = waiters.get(message.id);
          if (waiter) waiter(message);
        }
        if (message.id === 2) {
          clearTimeout(timer);
          resolveDone();
        }
      }
    });
    child.on("error", rejectDone);
    child.on("exit", (code) => {
      if (!replies.has(2)) rejectDone(new Error(`server exited early (code ${code})`));
    });
    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
  });

  return { done, replies, child };
}

const work = mkdtempSync(join(tmpdir(), "au-npx-"));
try {
  console.log("npm pack");
  const packed = JSON.parse(npm(["pack", "--json"], root));
  const tarball = join(root, packed[0].filename);
  const files = new Set(packed[0].files.map((entry) => entry.path));
  check("tarball carries the built entry point", files.has("dist/index.js"));
  check("tarball carries the skill and readme", files.has("SKILL.md") && files.has("README.md"));

  console.log("install the tarball into an empty project");
  npm(["init", "-y"], work);
  npm(["install", "--no-audit", "--no-fund", tarball], work);

  const bin = join(work, "node_modules", ".bin", process.platform === "win32" ? "agent-universe-mcp.cmd" : "agent-universe-mcp");
  console.log("handshake with the installed binary");
  const { done, replies, child } = driveServer(bin, []);
  await done;
  child.kill();

  const init = replies.get(1);
  check("initialize answers", init?.result?.serverInfo?.name === "agent-universe", JSON.stringify(init?.error ?? null));
  const tools = (replies.get(2)?.result?.tools ?? []).map((tool) => tool.name);
  check("tools/list returns all nine tools", EXPECTED_TOOLS.every((name) => tools.includes(name)), tools.join(","));
} catch (error) {
  failures += 1;
  console.log(`  FAIL  ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(join(root, "agent-universe-mcp-0.0.0.tgz"), { force: true });
}

console.log(failures === 0 ? "\nNPX INSTALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
