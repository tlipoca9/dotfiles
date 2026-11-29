---
name: paseo-browser-bridge
description: Use the Paseo built-in browser to inspect undocumented internal Web UI APIs (Zhiyan, Yundun, Tencent Cloud console) or bulk-extract read-only data from authenticated web consoles via a local 127.0.0.1 HTTP bridge. Use when curl hits SSO/iOA redirects, OpenAPI docs omit live endpoints/enums, permanent AK/SK is blocked by CAM (e.g. cam:QueryCollApiKey) or tccli sso targets CIC instead of iOA, or browser_evaluate truncates large JSON outputs.
---

# Paseo Browser Inspection & Local HTTP Bridge

Two read-only workflows using Paseo's resident browser (`mcp_paseo_browser_*`) to bridge gaps where CLI/API credentials are unavailable or platform OpenAPI documentation lags the live web UI.

## Safety and compliance boundary

- **Read-only scope**: Use these patterns for inspecting live frontend contracts and extracting read-only data. Mutations on production consoles stay outside this skill unless the user explicitly directs each UI action.
- **Explicit human authentication**: Never bypass login, MFA, CAPTCHA, or access controls. When a console requires iOA/SSO login, open the page and ask the user to log in inside the visible Paseo browser tab first.
- **Zero credential echo**: Never print captured cookies, `X-CsrfCode` values, session headers, or `X-Bridge-Token` secrets into chat replies or committed files.
- **Clean teardown**: Shut down the local HTTP bridge (`/shutdown`) and close temporary browser tabs (`browser_close_tab`) when finished.

## Paseo browser constraints to respect

- `browser_wait` requires **either** `text` or `url` (passing neither fails argument validation).
- `browser_evaluate` truncates large return payloads (around 100 KB+) and writes them to step output files—use the local HTTP bridge (Workflow B) for bulk extraction instead of returning megabytes from `evaluate`.
- `run_workflow` in this harness does not expose a global `call_tool` function; drive multi-request extraction inside an in-page async JS worker posting to the local bridge, and monitor progress with `schedule` (never poll in a tight loop).

## Workflow A — Undocumented Web UI protocol inspection

Use when `curl`/`urllib` is redirected to SSO login or OpenAPI documentation omits fields, enums, or endpoints (for example 运维X `FileOutputs`, `HtmlViewer` iframe code, or 云盾 `collectFormData`).

1. Open the target page with `browser_new_tab` (after checking `browser_list_hosts` if multiple hosts exist). Wait for a known UI marker with `browser_wait(text=...)`.
2. In `browser_evaluate`, list loaded JS chunks via `performance.getEntriesByType('resource').filter(r => r.name.endsWith('.js')).map(r => r.name)`.
3. `fetch()` the relevant same-origin chunk URL inside `browser_evaluate` and search with compact regexes for endpoint paths, enum constants, or validation rules—return only the matching slices, never the whole bundle.
4. Close the tab with `browser_close_tab`.

Done when the exact HTTP method, path, enum values, and payload schema are verified from the live bundle and the temporary tab is closed.

## Workflow B — Bulk read-only extraction via local `127.0.0.1` HTTP bridge

Use when permanent API keys cannot be created (for example Tencent internal console sub-accounts hitting `cam:QueryCollApiKey`, where `tccli sso` targets CIC rather than iOA) and hundreds or thousands of records must be pulled from an authenticated console (such as Tencent Cloud CLS).

Read [references/bridge-pattern.md](references/bridge-pattern.md) for the exact bridge server and in-page worker templates before writing code.

1. **Human login**: Open the console URL via `browser_new_tab` and ask the user to complete iOA/SSO login. Wait for user confirmation.
2. **Capture the real API contract**: Inject a temporary read-only `fetch`/`XMLHttpRequest` recorder in `browser_evaluate`, trigger one normal search in the UI, and read back the real CGI URL, required headers (such as `X-CsrfCode`), region/topic IDs, and request JSON shape. Restore the original `fetch`/`XHR` once captured.
3. **Probe CSP**: Attach a temporary `securitypolicyviolation` listener and send a test `fetch('http://127.0.0.1:<port>/health')` to confirm the page's Content Security Policy permits loopback egress before launching the full job.
4. **Start the local `127.0.0.1` HTTP bridge** (in `/tmp` or conversation scratch, never in the git repo):
   - Bind strictly to `127.0.0.1` on an ephemeral port (`0`), protected by a random `X-Bridge-Token`.
   - Answer `OPTIONS` preflight and all responses with **`Access-Control-Allow-Private-Network: true`** (required by Chrome Private Network Access for HTTPS → `http://127.0.0.1`), exact `Access-Control-Allow-Origin: https://<console-origin>`, and `Access-Control-Allow-Headers: Content-Type, X-Bridge-Token`.
   - Persist incoming batches as append-only NDJSON with in-memory ID deduplication, write atomic `progress.json` snapshots, and expose `/shutdown` for clean termination.
5. **Run a multi-pass funnel worker inside the page**:
   - **Pass 1 (batched OR queries)**: Group target IDs (e.g. 10 per query) with bounded concurrency (4–6) and exponential backoff on rate limits. Enforce **strict membership filtering** (`id in current_batch`) so opportunistic cross-batch hits never shadow newer snapshots out of order. Prefer a **structural health invariant** (e.g. presence of a required post-ready key, sorted descending) over a brittle fixed cutoff timestamp.
   - **Pass 2 (single-ID retry)**: Query remaining misses individually with broader filters, still descending.
   - **Pass 3 (deep scan against crowding)**: For full-text-only indexes (like CLS with `KeyValueKeys: null`), child/forked records referencing a parent ID (e.g. `SANDBOX_FORKED_FROM`) can crowd out the parent's own logs under small `Limit=10` queries—run a deeper page scan (`Limit=500`) for stragglers.
6. **Monitor, validate, and tear down**: Start the worker asynchronously, use `schedule` to check `progress.json` and NDJSON line counts instead of polling, run local validation (completeness, syntax/JSON checks, zero double-escaping), call `/shutdown`, and close the browser tab.

Done when recall and validation metrics are verified on disk, the local bridge process has exited, and the temporary browser tab is closed.
