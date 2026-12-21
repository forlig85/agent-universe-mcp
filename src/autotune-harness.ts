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
