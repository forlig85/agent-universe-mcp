#!/usr/bin/env node
/**
 * 0.8.2: the autotune project scanner and au-fix.patch, after independent QA of 0.8.0 found that
 *  - patches marked applies/parses=true failed `git apply --check` in 10 of 10 ordinary projects
 *    (hunk at end of file, no final newline, CRLF; and inside a larger repository `git apply` skipped the file silently)
 *  - calls other than the measured ones were rewritten: another object's .completion, max_retries=0, computed values,
 *    **kwargs, and an independent assignment on the same line as the global setting
 *  - the scanner followed symbolic links out of the project
 * Needs python3 (3.9+, no packages) and git; prints SKIP for a part whose tool is missing.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as A from "../dist/autotune.js";

let failures = 0;
const check = (label, condition, extra) => { if (condition) console.log(`  PASS  ${label}`); else { failures += 1; console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${String(typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 600)}` : ""}`); } };
const scratch = mkdtempSync(join(tmpdir(), "au-patch-082-"));
const ok = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: "pipe", encoding: "utf8", ...opts });
const python = [process.env.AU_TEST_PYTHON, "python3", "python"].filter(Boolean).find((p) => ok(p, ["-c", "import sys; assert sys.version_info >= (3, 9)"]).status === 0);
const git = ok("git", ["--version"]).status === 0;

console.log("Agent Universe autotune patch test (0.8.2)\n\ndiff format (no tools needed)");
const d1 = A.unifiedDiff("a.py", "x\ny = f(num_retries=2)\n", "x\ny = f(max_retries=2)\n");
check("hunk at the end of a file has no phantom line", !/\n \n/.test(d1) && /@@ -1,2 \+1,2 @@/.test(d1), d1);
const d2 = A.unifiedDiff("a.py", "x\ny = f(num_retries=2)", "x\ny = f(max_retries=2)");
check("no final newline is marked on both sides", (d2.match(/\\ No newline at end of file/g) ?? []).length === 2, d2);
const d3 = A.unifiedDiff("a.py", "x\r\ny = f(num_retries=2)\r\n", "x\r\ny = f(max_retries=2)\r\n");
check("CRLF lines keep their \\r", d3.includes("-y = f(num_retries=2)\r\n") && d3.includes(" x\r\n"), JSON.stringify(d3));
check("no change, no diff", A.unifiedDiff("a.py", "x\n", "x\n") === "");
const far = Array.from({ length: 40 }, (_, i) => `l${i}`);
const d4 = A.unifiedDiff("a.py", far.join("\n") + "\n", far.map((l, i) => (i === 2 || i === 35 ? `${l}!` : l)).join("\n") + "\n");
check("changes far apart get separate hunks", (d4.match(/^@@ /gm) ?? []).length === 2, d4);

if (!python) console.log("\n  SKIP  python 3.9+ not found: scanner, rewrite and git apply parts");
else {
  console.log(`\nscanner (${python})`);
  const proj = join(scratch, "repo", "services", "llm"), outside = join(scratch, "outside");
  mkdirSync(join(proj, "app"), { recursive: true }); mkdirSync(outside, { recursive: true });
  if (git) ok("git", ["init", "-q"], { cwd: join(scratch, "repo") });
  const MAIN = [
    "import litellm",
    "from litellm import completion",
    "",
    "litellm.num_retries = 2; litellm.drop_params = True",
    "",
    "def ask(prompt):",
    '    r = litellm.completion(model="openai/x", messages=[{"role": "user", "content": prompt}], num_retries=2); num_retries = 5',
    "    return r",
    "",
    "def ask_multi(prompt):",
    "    return completion(",
    '        model="openai/x",',
    '        messages=[{"role": "user", "content": prompt}],',
    "        num_retries=2,",
    "    )",
    "",
    "def health():",
    '    return litellm.completion(model="openai/x", messages=[], max_retries=0)',
    "",
    "def dynamic(cfg, prod):",
    '    a = litellm.completion(model="openai/x", messages=[], num_retries=cfg.retries)',
    '    b = litellm.completion(model="openai/x", messages=[], num_retries=2 if prod else 0)',
    "    return a, b",
    "",
    "def passthrough(**opts):",
    '    return litellm.completion(model="openai/x", messages=[], num_retries=2, **opts)',
    "",
    "def other_client(client):",
    '    return client.completion(model="x", num_retries=2)',
    "",
    "def note():",
    '    s = "num_retries=2 in a string"  # num_retries=2 in a comment',
    '    return litellm.completion(model="openai/x", messages=[], num_retries=2,  # keep two',
    "                              max_retries=0)",
    "",
  ].join("\n");
  writeFileSync(join(proj, "app", "main.py"), MAIN);
  writeFileSync(join(proj, "app", "wrapper.py"), "from litellm import completion\n\ndef completion(**kw):\n    return kw\n\nx = completion(num_retries=2)\n");
  writeFileSync(join(proj, "app", "alias.py"), "import litellm as ll\nfrom litellm import completion as c, Router\n\nr1 = ll.completion(model='x', messages=[], num_retries=2)\nr2 = c(model='x', messages=[], num_retries=2)\nrt = Router(model_list=[], num_retries=3)\n");
  writeFileSync(join(outside, "secret_mod.py"), "import litellm\nSECRET_OUTSIDE = 1\nlitellm.completion(model='x', messages=[], num_retries=2)\n");
  let links = true;
  try { symlinkSync(outside, join(proj, "app", "linked_dir")); symlinkSync(join(outside, "secret_mod.py"), join(proj, "app", "linked_file.py")); } catch { links = false; }
  const files = A.pythonFiles(proj);
  if (links) check("symbolic links to a file or folder outside the project are not followed", !files.some((f) => f.includes("linked")) && files.length === 3, files);
  else console.log("  SKIP  cannot create symbolic links here");
  const scan = await A.scanProject(python, proj);
  const at = (file, line) => scan.sites.find((s) => s.file === file && s.line === line);
  check("scan runs", scan.ok && scan.unreadable === 0);
  check("process-wide line is a global site, never rewritten", at("app/main.py", 4)?.family === "global" && at("app/main.py", 4)?.reason === "process_wide");
  check("another object's .completion and a module's own completion are not LiteLLM calls", !scan.sites.some((s) => s.file === "app/wrapper.py") && !scan.sites.some((s) => s.line === 29));
  check("aliases resolve: import litellm as ll, completion as c, Router", at("app/alias.py", 4)?.family === "completion" && at("app/alias.py", 5)?.family === "completion" && at("app/alias.py", 6)?.family === "router");
  check("computed values are not literals", at("app/main.py", 21)?.settings === null && at("app/main.py", 22)?.settings === null && at("app/main.py", 21)?.reason === "dynamic");
  check("**kwargs is flagged", at("app/main.py", 26)?.reason === "kwargs");

  console.log("\nrewrite only the measured calls");
  const re = await A.scanProject(python, proj, { family: "completion", before: { num_retries: 2 }, after: { max_retries: 2 } });
  const main = re.rewrites.find((r) => r.file === "app/main.py");
  const rewritten = re.sites.filter((s) => s.rewrite).map((s) => `${s.file}:${s.line}`).sort();
  check("exactly the four calls with literal num_retries=2 and nothing else", JSON.stringify(rewritten) === JSON.stringify(["app/alias.py:4", "app/alias.py:5", "app/main.py:11", "app/main.py:7"]), rewritten);
  const reason = (line) => re.sites.find((s) => s.file === "app/main.py" && s.line === line)?.reason;
  check("max_retries=0 and the commented call are left as they are", reason(18) === "different_setting" && reason(33) === "different_setting");
  const after = main.after.split("\n"), orig = MAIN.split("\n");
  const changed = orig.map((l, i) => (l === after[i] ? null : i + 1)).filter(Boolean);
  check("only lines 7 and 14 change in main.py", JSON.stringify(changed) === "[7,14]" && after.length === orig.length, changed);
  check("the same-line global and independent assignments are untouched", after[3] === orig[3] && after[6].endsWith("max_retries=2); num_retries = 5"));
  check("Router call is untouched when tuning completion", !re.rewrites.find((r) => r.file === "app/alias.py").after.includes("Router(model_list=[], max_retries"));

  if (!git) console.log("\n  SKIP  git not found: git apply part");
  else {
    console.log("\ngit apply --check on ten ordinary projects");
    const CASES = {
      end_of_file: 'import litellm\nr = litellm.completion(model="x", messages=[], num_retries=2)\n',
      no_final_newline: 'import litellm\nr = litellm.completion(model="x", messages=[], num_retries=2)',
      crlf: 'import litellm\r\n\r\nr = litellm.completion(model="x", messages=[], num_retries=2)\r\nprint(r)\r\n',
      middle: 'import litellm\n\n\n\nr = litellm.completion(model="x", messages=[], num_retries=2)\n\n\n\nprint(r)\n',
      multi_line: 'import litellm\nr = litellm.completion(\n    model="x",\n    messages=[],\n    num_retries=2,\n)\n',
      two_calls_close: 'import litellm\na = litellm.completion(model="x", messages=[], num_retries=2)\nb = litellm.completion(model="y", messages=[], num_retries=2)\n',
      two_calls_far: 'import litellm\na = litellm.completion(model="x", messages=[], num_retries=2)\n' + "pass\n".repeat(20) + 'b = litellm.completion(model="y", messages=[], num_retries=2)\n',
      unicode_before: 'import litellm\nr = litellm.completion(model="x", messages=[{"role": "user", "content": "안녕하세요 🙂 é"}], num_retries=2)\n',
      tabs_and_trailing: 'import litellm\nif True:\n\tr = litellm.completion(model="x", messages=[], num_retries=2)   \n',
      with_max_and_strategy: 'import litellm\nr = litellm.completion(model="x", messages=[], num_retries=2, max_retries=0)\n',
    };
    let passed = 0;
    for (const [name, text] of Object.entries(CASES)) {
      for (const layout of ["root", "subfolder"]) {
        const repo = join(scratch, "cases", `${name}-${layout}`), dir = layout === "root" ? repo : join(repo, "pkg", "svc");
        mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "app.py"), text); ok("git", ["init", "-q"], { cwd: repo });
        const before = name === "with_max_and_strategy" ? { num_retries: 2, max_retries: 0 } : { num_retries: 2 };
        const r = await A.scanProject(python, dir, { family: "completion", before, after: { max_retries: 2 } });
        const patch = A.buildPatch(r.rewrites), chk = A.checkPatch(r.rewrites, patch);
        writeFileSync(join(dir, "fix.patch"), patch);
        // apply the way the report tells the user to
        const instruction = A.applyInstruction(dir, "fix.patch");
        const copy = join(scratch, "applied", `${name}-${layout}`); cpSync(repo, copy, { recursive: true });
        const copyDir = layout === "root" ? copy : join(copy, "pkg", "svc");
        const applied = layout === "root" ? ok("git", ["apply", "fix.patch"], { cwd: copyDir }).status === 0 : ok("git", ["apply", "--directory=pkg/svc", "pkg/svc/fix.patch"], { cwd: copy }).status === 0;
        const result = readFileSync(join(copyDir, "app.py"), "utf8");
        const expected = r.rewrites[0]?.after;
        const good = chk.applies && chk.checked_with === "git" && applied && result === expected && result !== text && !result.includes("num_retries=2") && (layout === "root" ? instruction.startsWith("git apply") : instruction.includes("--directory=pkg/svc"));
        if (good) passed++; else check(`${name} (${layout})`, false, { chk, applied, instruction, patch });
      }
    }
    check(`all ${Object.keys(CASES).length * 2} projects: checked with git, applied as instructed, byte-identical result`, passed === Object.keys(CASES).length * 2, `${passed} passed`);
    const crlfOut = readFileSync(join(scratch, "applied", "crlf-root", "app.py"), "utf8"), eofOut = readFileSync(join(scratch, "applied", "no_final_newline-root", "app.py"), "utf8");
    check("CRLF and the missing final newline survive", crlfOut.split("\r\n").length === 5 && !eofOut.endsWith("\n"));
    check("a broken patch is caught by the real tool", (() => { const r = [{ file: "app.py", before: "a\nb\n", after: "a\nc\n", sites: 1 }]; return A.checkPatch(r, A.unifiedDiff("app.py", "a\nX\n", "a\nc\n")).applies === false; })());
  }
}
rmSync(scratch, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed` : "\nAll autotune patch checks passed");
process.exit(failures ? 1 : 0);
