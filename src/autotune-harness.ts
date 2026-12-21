/**
 * The Python side of `agent-universe-mcp autotune`. It runs in the user's own Python, so it tests the litellm /
 * openai / httpx / tenacity versions that are actually installed. It is written to a fresh temporary folder and run
 * from there, so no module from the user's project can be imported in its place.
 *
 * Every outbound connection that is not to 127.0.0.1 / ::1 is refused at the socket level before litellm is imported
 * (litellm itself tries to download a price list at import time); the refusals are counted, never their targets.
 * Output is one JSON object per line on stdout, built only from allowlisted fields: no exception message, no URL,
 * no path ever leaves this process.
 */
export const HARNESS_PY = String.raw`
import json, os, platform, socket, sys, threading, time

BLOCKED = {"count": 0}
_LOCK = threading.Lock()

def _loopback(host):
    host = str(host or "")
    return host in ("127.0.0.1", "::1", "localhost") or host.startswith("127.")

def _blocked():
    with _LOCK:
        BLOCKED["count"] += 1

_orig_connect = socket.socket.connect
_orig_connect_ex = socket.socket.connect_ex
_orig_getaddrinfo = socket.getaddrinfo

def _connect(self, address):
    if self.family in (socket.AF_INET, socket.AF_INET6) and not _loopback(address[0] if isinstance(address, tuple) else address):
        _blocked()
        raise ConnectionRefusedError("outbound connection blocked by AU autotune")
    return _orig_connect(self, address)

def _connect_ex(self, address):
    if self.family in (socket.AF_INET, socket.AF_INET6) and not _loopback(address[0] if isinstance(address, tuple) else address):
        _blocked()
        return 111
    return _orig_connect_ex(self, address)

def _getaddrinfo(host, *args, **kwargs):
    if host is not None and not _loopback(host):
        _blocked()
        raise socket.gaierror(socket.EAI_NONAME, "name lookup blocked by AU autotune")
    return _orig_getaddrinfo(host, *args, **kwargs)

socket.socket.connect = _connect
socket.socket.connect_ex = _connect_ex
socket.getaddrinfo = _getaddrinfo

def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()

def version_of(name):
    try:
        from importlib.metadata import version
        return version(name)
    except Exception:
        return None

def ident(value):
    value = str(value or "")
    ok = 0 < len(value) <= 64 and (value[0].isalpha() or value[0] == "_") and all(c.isalnum() or c == "_" for c in value)
    return value if ok else "Other"

job = json.loads(sys.stdin.read())
emit({
    "type": "env",
    "python": "%d.%d.%d" % sys.version_info[:3],
    "os": platform.system(),
    "arch": platform.machine(),
    "packages": {name: version_of(name) for name in ("litellm", "openai", "httpx", "tenacity")},
})

try:
    import litellm
except Exception as error:
    emit({"type": "fatal", "reason": "litellm_import_failed", "error_class": ident(type(error).__name__)})
    sys.exit(0)

try:
    litellm.suppress_debug_info = True
    litellm.set_verbose = False
except Exception:
    pass
import logging
for name in ("LiteLLM", "LiteLLM Router", "LiteLLM Proxy", "httpx", "openai"):
    logging.getLogger(name).setLevel(logging.CRITICAL)

MESSAGES = [{"role": "user", "content": "ping"}]
TIMEOUT = float(job.get("timeout_s", 20))

def call(candidate, api_base):
    family = candidate["family"]
    settings = dict(candidate.get("settings") or {})
    if family == "completion":
        return litellm.completion(model="openai/au-mock", api_base=api_base, api_key="sk-au-mock", messages=MESSAGES, timeout=TIMEOUT, **settings)
    if family == "router":
        deployment = {"model": "openai/au-mock", "api_base": api_base, "api_key": "sk-au-mock"}
        deployment.update(settings.pop("deployment", {}) or {})
        router = litellm.Router(model_list=[{"model_name": "au-mock", "litellm_params": deployment}], **settings)
        return router.completion(model="au-mock", messages=MESSAGES, timeout=TIMEOUT)
    raise ValueError("unknown family")

def run_one(candidate, scenario, run_id):
    api_base = "%s/r/%s/%s/v1" % (job["base"], scenario, run_id)
    started = time.monotonic()
    outcome, error_class, status = "ok", None, None
    try:
        response = call(candidate, api_base)
        text = response.choices[0].message.content
        if text != "pong":
            outcome = "wrong_content"
    except Exception as error:
        outcome = "error"
        error_class = ident(type(error).__name__)
        code = getattr(error, "status_code", None)
        status = code if isinstance(code, int) and 100 <= code <= 599 else None
    return {"type": "run", "candidate": candidate["id"], "scenario": scenario, "run": run_id, "outcome": outcome,
            "error_class": error_class, "status": status, "wall_ms": int((time.monotonic() - started) * 1000)}

mode = job.get("mode", "parallel")
runs = job["runs"]
if mode == "sequential":
    # process-wide settings (litellm.num_retries = N) are set once, as an application would at start-up
    for key, value in (job.get("globals") or {}).items():
        setattr(litellm, key, value)
    for item in runs:
        emit(run_one(item["candidate"], item["scenario"], item["run"]))
else:
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=int(job.get("workers", 8))) as pool:
        futures = [pool.submit(run_one, item["candidate"], item["scenario"], item["run"]) for item in runs]
        for future in futures:
            emit(future.result())

emit({"type": "done", "outbound_blocked": BLOCKED["count"]})
`;

/**
 * 0.8.2: the project scanner and rewriter, run in the user's Python (3.9+; needs no third-party package).
 * Python's own `ast` decides what is a LiteLLM call: `litellm.completion` / `litellm.Router` through an `import
 * litellm [as x]`, or `completion` / `Router` imported from litellm and not redefined in the module. A call is
 * rewritten only when every retry keyword is a literal, there is no *args / **kwargs, its settings are exactly the
 * measured ones, and no comment sits in a removed span. Process-wide `litellm.num_retries = N` is reported, never
 * rewritten. After rewriting, the file is parsed again and every LiteLLM call is compared with the original: only
 * the retry keywords of the rewritten calls may differ.
 * Input (stdin): {"root": str, "files": [relative paths], "before": settings|null, "after": settings|null}
 * Output (stdout): one JSON object.
 */
export const SITES_PY = String.raw`
import ast, json, os, sys

RETRY = ("num_retries", "max_retries", "retry_strategy")
STRATEGIES = ("constant_retry", "exponential_backoff_retry")
job = json.loads(sys.stdin.read())
root = job["root"]
out = {"python_ok": sys.version_info >= (3, 9), "files": []}

def litellm_names(tree):
    # 0.8.3: a name counts as LiteLLM's only if EVERY binding of that name anywhere in the file (any scope) is the
    # same LiteLLM import. Parameters, assignments, for / with / except / walrus / comprehension targets, defs,
    # classes, other imports, global / nonlocal and del all count as bindings, so any of them disqualifies the name.
    binds = {}
    def bind(name, kind):
        if name: binds.setdefault(name, []).append(kind)
    star_elsewhere = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                top = a.name.split(".")[0]
                if a.asname: bind(a.asname, "mod" if a.name == "litellm" else "other")
                else: bind(top, "mod" if top == "litellm" else "other")
        elif isinstance(node, ast.ImportFrom):
            from_litellm = node.module == "litellm" and node.level == 0
            for a in node.names:
                if a.name == "*": star_elsewhere = True; continue
                kind = {"completion": "comp", "acompletion": "acomp", "Router": "router"}.get(a.name, "other") if from_litellm else "other"
                bind(a.asname or a.name, kind)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bind(node.name, "other")
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            bind(node.id, "other")
        elif isinstance(node, ast.arg):
            bind(node.arg, "other")
        elif isinstance(node, ast.ExceptHandler) and node.name:
            bind(node.name, "other")
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            for n in node.names: bind(n, "other")
        elif type(node).__name__ in ("MatchAs", "MatchStar") and getattr(node, "name", None):
            bind(node.name, "other")
        elif type(node).__name__ == "MatchMapping" and getattr(node, "rest", None):
            bind(node.rest, "other")
    def only(kind):
        return {n for n, ks in binds.items() if ks and all(k == kind for k in ks)}
    if star_elsewhere:      # a star import can bind any bare name: bare-name calls are not trusted
        return only("mod"), set(), set(), set()
    return only("mod"), only("comp"), only("acomp"), only("router")

def family_of(call, names):
    mod, comp, acomp, router = names
    f = call.func
    if isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name) and f.value.id in mod:
        return {"completion": "completion", "acompletion": "async", "Router": "router"}.get(f.attr), "%s.%s" % (f.value.id, f.attr)
    if isinstance(f, ast.Name):
        if f.id in comp: return "completion", f.id
        if f.id in acomp: return "async", f.id
        if f.id in router: return "router", f.id
    return None, None

def literal(kw):
    v = kw.value
    if kw.arg == "retry_strategy":
        return v.value if isinstance(v, ast.Constant) and isinstance(v.value, str) and v.value in STRATEGIES else None
    if isinstance(v, ast.Constant) and type(v.value) is int and 0 <= v.value <= 10: return v.value
    return None

def offsets(src):
    starts, pos = [0], 0
    for line in src.split(b"\n")[:-1]:
        pos += len(line) + 1
        starts.append(pos)
    return lambda line, col: starts[line - 1] + col

def calls_of(tree, names):
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            fam, callee = family_of(node, names)
            if fam: found.append((node, fam, callee))
    found.sort(key=lambda x: (x[0].lineno, x[0].col_offset))
    return found

def shape(call):
    rest = [ast.dump(a) for a in call.args] + [ast.dump(k) for k in call.keywords if k.arg not in RETRY]
    return json.dumps(rest)

def settings_of(call):
    s = {}
    for k in call.keywords:
        if k.arg in RETRY:
            val = literal(k)
            if val is None: return None
            s[k.arg] = val
    return s

def rewrite_text(n, after):
    parts = []
    if "num_retries" in after: parts.append("num_retries=%d" % after["num_retries"])
    if "max_retries" in after: parts.append("max_retries=%d" % after["max_retries"])
    if "retry_strategy" in after: parts.append('retry_strategy="%s"' % after["retry_strategy"])
    return ", ".join(parts)

for rel in job["files"]:
    path = os.path.join(root, *rel.split("/"))
    entry = {"file": rel, "sites": [], "globals": []}
    out["files"].append(entry)
    try:
        src = open(path, "rb").read()
        src.decode("utf-8")
        tree = ast.parse(src)
    except Exception:
        entry["error"] = "unreadable_or_invalid_python"
        continue
    names = litellm_names(tree)
    if not any(names): continue
    for node in ast.walk(tree):
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, (ast.AugAssign, ast.AnnAssign)) else []
        for t in targets:
            if isinstance(t, ast.Attribute) and t.attr in RETRY and isinstance(t.value, ast.Name) and t.value.id in names[0]:
                v = node.value
                entry["globals"].append({"line": node.lineno, "key": t.attr, "value": v.value if isinstance(v, ast.Constant) and type(v.value) in (int, str) else None})
    at = offsets(src)
    edits = []
    for call, fam, callee in calls_of(tree, names):
        kws = [k for k in call.keywords if k.arg in RETRY]
        site = {"line": call.lineno, "callee": callee[:60], "family": fam, "settings": settings_of(call), "rewrite": False, "reason": None}
        entry["sites"].append(site)
        if not kws and fam != "router" and fam != "completion": continue
        if site["settings"] is None: site["reason"] = "dynamic"; continue
        if any(k.arg is None for k in call.keywords) or any(isinstance(a, ast.Starred) for a in call.args): site["reason"] = "kwargs"; continue
        if fam == "async": site["reason"] = "async"; continue
        after, before = job.get("after"), job.get("before")
        if after is None or before is None: continue
        if fam != job.get("family"): site["reason"] = "other_family"; continue
        if site["settings"] != before: site["reason"] = "different_setting"; continue
        if not kws or not out["python_ok"]: site["reason"] = "nothing_to_rewrite" if not kws else "python_too_old"; continue
        text = rewrite_text(len(kws), after)
        if not text: site["reason"] = "empty_after"; continue
        nodes = sorted(list(call.args) + list(call.keywords), key=lambda n: (n.lineno, n.col_offset))
        local, ok = [], True
        for i, k in enumerate(sorted(kws, key=lambda n: (n.lineno, n.col_offset))):
            s, e = at(k.lineno, k.col_offset), at(k.end_lineno, k.end_col_offset)
            if i == 0:
                local.append((s, e, text.encode()))
            else:
                prev = nodes[nodes.index(k) - 1]
                ps = at(prev.end_lineno, prev.end_col_offset)
                if b"#" in src[ps:e]: ok = False; break
                local.append((ps, e, b""))
        if not ok: site["reason"] = "comment_in_span"; continue
        site["rewrite"] = True
        edits.extend(local)
    if not edits: continue
    new = src
    for s, e, rep in sorted(edits, key=lambda x: x[0], reverse=True):
        new = new[:s] + rep + new[e:]
    try:
        tree2 = ast.parse(new)
    except Exception:
        entry["rewrite_error"] = "does_not_parse"; continue
    a, b = calls_of(tree, names), calls_of(tree2, litellm_names(tree2))
    rewritten = [s["rewrite"] for s in entry["sites"]]
    good = len(a) == len(b) and all(shape(x[0]) == shape(y[0]) and x[1] == y[1] for x, y in zip(a, b))
    good = good and all((settings_of(y[0]) == job["after"]) if r else (settings_of(y[0]) == settings_of(x[0])) for x, y, r in zip(a, b, rewritten))
    if not good: entry["rewrite_error"] = "check_failed"; continue
    entry["after_text"] = new.decode("utf-8")
    entry["before_text"] = src.decode("utf-8")

print(json.dumps(out))
`;
