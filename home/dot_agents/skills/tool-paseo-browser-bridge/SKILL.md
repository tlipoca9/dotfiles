---
name: tool-paseo-browser-bridge
description: Inspect undocumented internal Web UI APIs (Zhiyan, Yundun, Tencent Cloud) or bulk-extract console data via Paseo browser + local 127.0.0.1 HTTP bridge when curl hits SSO/iOA or browser_evaluate truncates large JSON.
---

# Paseo Browser Inspection & Local HTTP Bridge

Two read-only workflows using Paseo's built-in browser tools. Under compact Paseo MCP exposure, inspect schemas via `list_tools(group="browser")` and invoke every `browser_*` tool through `call_tool(name="browser_*", arguments={...})` (never call `browser_*` as a direct MCP tool).

## Guardrails

- **Read-only scope**: inspect live frontend contracts and extract read-only data; console mutations require explicit user direction.
- **Human authentication**: when a console requires iOA/SSO login, MFA, or CAPTCHA, open the page and have the user authenticate in the visible Paseo browser tab.
- **Zero credential echo**: keep captured cookies, `X-CsrfCode`, session headers, and `X-Bridge-Token` out of replies and committed files.
- **Browser constraints**: pass `text` or `url` to `call_tool(name="browser_wait")`; use the local HTTP bridge (Workflow B) whenever return payloads approach ~100 KB+, since `call_tool(name="browser_evaluate")` truncates large outputs.
- **Clean teardown**: call `/shutdown` on the local bridge and close temporary tabs via `call_tool(name="browser_close_tab")` when finished.

## Workflow A: Undocumented Web UI protocol inspection

Use when `curl` redirects to SSO or OpenAPI docs omit fields, enums, or live endpoints:

1. Open the target page with `call_tool(name="browser_new_tab")` (check `call_tool(name="browser_list_hosts")` if multiple hosts exist) and wait for a UI marker with `call_tool(name="browser_wait", arguments={"text": ...})`.
2. In `call_tool(name="browser_evaluate")`, list loaded `.js` chunks via `performance.getEntriesByType('resource')`.
3. `fetch()` the relevant same-origin chunk inside `call_tool(name="browser_evaluate")` and extract only compact regex slices for endpoint paths, enums, or validation rules.
4. Close the tab with `call_tool(name="browser_close_tab")`.

Done when the exact HTTP method, path, enum values, and payload schema are verified from the live bundle and the temporary tab is closed.

## Workflow B: Bulk read-only extraction via local `127.0.0.1` HTTP bridge

Use when permanent API keys are unavailable (for example `cam:QueryCollApiKey` blocks or iOA-only consoles) and bulk records must be extracted from an authenticated console. Read [references/bridge-pattern.md](references/bridge-pattern.md) for the bridge server, CSP probe, and multi-pass worker templates before writing code.

1. **Human login**: open the console with `call_tool(name="browser_new_tab")` and wait for the user to complete iOA/SSO login.
2. **Capture live contract**: temporarily wrap `fetch`/`XHR` in `call_tool(name="browser_evaluate")`, trigger one search in the UI to capture URL, headers, and request shape, then restore the original function.
3. **Probe CSP**: verify loopback egress (`http://127.0.0.1:<port>/health`) without CSP violations.
4. **Run the local `127.0.0.1` bridge** (in `/tmp` or scratch, never in git) with `Access-Control-Allow-Private-Network: true`, `X-Bridge-Token`, deduplicated NDJSON output, atomic `progress.json`, and `/shutdown`.
5. **Run the multi-pass in-page worker** per [references/bridge-pattern.md](references/bridge-pattern.md), monitor `progress.json` via `schedule` (no polling loop), validate outputs on disk, call `/shutdown`, and close the tab.

Done when recall and output validation pass on disk, the bridge process has exited, and the temporary tab is closed.
