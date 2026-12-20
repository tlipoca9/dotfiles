# Local HTTP Bridge & In-Page Worker Pattern

Reference skeleton for Workflow B. Write runtime instances to `/tmp/<job>/` or the conversation scratch directory, never inside a git repository.

## 1. Local `127.0.0.1` HTTP Bridge (Python stdlib)

Key requirements:
- Bind `("127.0.0.1", 0)` (ephemeral port) and write `{port, token_path}` or `{port, token}` to a `0600` local metadata file (never echo the token to chat).
- Return `Access-Control-Allow-Private-Network: true` on `OPTIONS` and data responses (Chrome Private Network Access blocks HTTPS → `127.0.0.1` without it).
- Echo only the exact expected `ORIGIN` (never `*` when credentials/custom headers are involved).
- Append deduplicated NDJSON lines and flush on each batch so crashes resume cleanly.

```python
import http.server
import json
import os
import secrets
import threading
from pathlib import Path

ORIGIN = "https://console.cloud.tencent.com"  # replace with exact console origin
BASE_DIR = Path("/tmp/console_extract")
BASE_DIR.mkdir(parents=True, exist_ok=True)
TOKEN = secrets.token_hex(16)
OUT_PATH = BASE_DIR / "recovered.ndjson"
PROG_PATH = BASE_DIR / "progress.json"
LOCK = threading.Lock()
SEEN: set[str] = set()


class BridgeHandler(http.server.BaseHTTPRequestHandler):
    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _reply(self, code: int, body: dict) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _authed(self) -> bool:
        return self.headers.get("X-Bridge-Token") == TOKEN

    def do_GET(self) -> None:
        if self.path == "/health":
            return self._reply(200, {"ok": True})
        if not self._authed():
            return self._reply(401, {"error": "unauthorized"})
        if self.path == "/targets":
            # Serve target ID list from disk so large ID lists need not be embedded in evaluate()
            targets = json.loads((BASE_DIR / "targets.json").read_text())
            return self._reply(200, {"targets": targets, "seen": len(SEEN)})
        return self._reply(404, {"error": "not_found"})

    def do_POST(self) -> None:
        if not self._authed():
            return self._reply(401, {"error": "unauthorized"})
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length) or b"{}")
        if self.path == "/records":
            added = 0
            with LOCK, OUT_PATH.open("a", encoding="utf-8") as fh:
                for rec in payload.get("records", []):
                    key = str(rec.get("id") or "")
                    if key and key not in SEEN:
                        SEEN.add(key)
                        fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
                        added += 1
                fh.flush()
            return self._reply(200, {"added": added, "total": len(SEEN)})
        if self.path == "/progress":
            tmp = PROG_PATH.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, PROG_PATH)
            return self._reply(200, {"ok": True})
        if self.path == "/shutdown":
            self._reply(200, {"shutdown": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        return self._reply(404, {"error": "not_found"})

    def log_message(self, fmt: str, *args: object) -> None:
        return  # stay quiet


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), BridgeHandler)
port = server.server_address[1]
info = BASE_DIR / "bridge_info.json"
info.write_text(json.dumps({"port": port, "token": TOKEN}), encoding="utf-8")
os.chmod(info, 0o600)
server.serve_forever()
```

## 2. In-Page Contract Capture & CSP Check

Capture one live request without leaving permanent hooks:

```javascript
() => {
  window.__captured = [];
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const [input, init] = args;
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("/cgi/cls") || url.includes("SearchLog")) {
      window.__captured.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    }
    return origFetch.apply(this, args);
  };
  return "hooked";
}
```

Probe CSP before starting the worker:

```javascript
async () => {
  let cspBlocked = null;
  const onCsp = (e) => { cspBlocked = { directive: e.violatedDirective, uri: e.blockedURI }; };
  window.addEventListener("securitypolicyviolation", onCsp, { once: true });
  try {
    const res = await fetch("http://127.0.0.1:<PORT>/health");
    return { ok: res.ok, status: res.status, cspBlocked };
  } catch (err) {
    return { ok: false, error: String(err), cspBlocked };
  }
}
```

## 3. Multi-Pass In-Page Funnel & CLS Tips

- **Pass 1 (batched OR queries)**: group target IDs (e.g. 10 per query) with bounded concurrency (4–6) and exponential backoff on rate limits. Enforce strict membership filtering (`id in current_batch`) so opportunistic cross-batch hits never shadow newer snapshots out of order, and prefer a structural health invariant (presence of a required post-ready key, sorted descending) over a brittle fixed cutoff timestamp.
- **Pass 2 (single-ID retry)**: query remaining misses individually with broader filters, sorted descending.
- **Pass 3 (deep scan against crowding)**: on full-text-only indexes (`KeyValueKeys: null`), child/forked records mentioning a parent ID (e.g. `SANDBOX_FORKED_FROM`) can crowd out the parent's own logs under small `Limit=10` queries; run a deeper page scan (`Limit=500`) for stragglers.
- Tencent Cloud CLS `SearchLog` console endpoint pattern: `https://capi.cloud.tencent.com/cgi/cls?i=cls/SearchLog&uin=<uin>` with `X-CsrfCode`, `SyntaxRule: 1`, `Sort: "desc"`, `TopicId`, `From`, `To`, `Limit`.
- When `DescribeIndex` reports `KeyValueKeys: null`, use exact quoted phrase matching (`"id1" OR "id2"`) and exclude summarized payloads (`AND NOT "response_body_summarized"`).
- Start the worker inside `browser_evaluate` as a fire-and-forget async IIFE (stored on `window.__extractJob`) that returns immediately after the `/targets` handshake, then monitor `progress.json` with `schedule` rather than blocking `browser_evaluate` until timeout.
- Reading API JSON via `JSON.parse` automatically decodes Go `encoding/json` HTML escapes (`\u0026`, `\u003c`, `\u003e`), unlike copy-pasting from the browser UI which can introduce double escaping (`\\u0026`).
