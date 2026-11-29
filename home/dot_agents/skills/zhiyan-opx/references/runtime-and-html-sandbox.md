# Execution Media Runtime and HTML `iframe` Sandbox

## Execution media differences

| Medium type | Network & Python runtime | `PythonExecSpec.Requirements` | Key gotchas |
| --- | --- | --- | --- |
| DevCloud public test container (`opcem-devtest`) | Public DevCloud container, **no IDC intranet access**; Python 3.12.16 | Auto-installed per run | Outbound requests to IDC SandHub/MySQL hit egress proxy `HTTP/1.1 403`. `PyMySQL` reads byte 4 (`'P'` = ASCII `80`) of `HTTP/1.1 403` and raises a misleading `InternalError: Packet sequence number wrong - got 80 expected 0`. Do not use for IDC targets. |
| Project custom host medium (e.g. `opcem-JufhKta2hn`) | IDC-reachable Linux host; invokes host `/usr/bin/python3` | **Ignored by 运维X** | Direct `ModuleNotFoundError` unless the repo bootstraps its own dependencies. Old host `pip < 23` fails to select modern `manylinux` wheels and hangs compiling `cryptography` or optional C extensions from source. |
| Production container (`opcem-idcprod`) | Ephemeral K8s Job with IDC access; Python 3.12.16 | Auto-installed per run | Image pre-installs `chardet==7.7.0`, triggering `RequestsDependencyWarning` to `stderr` with `requests==2.32.3`; pin `requests>=2.34.2`. Cold start + pip install takes ~90–110 s per task. |

### Idempotent cached venv bootstrap for custom host media

When scripts must run identically on both container media and custom host media:

1. Take a zero-overhead fast path when required imports already succeed (containers and local `.venv`).
2. On custom hosts, hash `(python_executable, requirements_content)` into a shared cache path and guard venv creation with an exclusive file lock (`fcntl.flock`).
3. Upgrade old `pip` (`< 23`) inside the venv first, install required packages with `--prefer-binary` and bounded subprocess timeouts, and install optional native extensions (such as `polaris-cpp-py`) with `--only-binary :all:` so missing wheels degrade gracefully instead of hanging on source builds.
4. Re-exec the script via `os.execv(venv_python, [venv_python, *sys.argv])`.

## HTML log rendering (`LOG_OUTPUT_FMT_HTML`)

Inspected directly from 运维X's `flow-task-*.js` / `resources-*.js` viewer components:

```html
<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc="...">
```

1. **Zero JS execution**: `allow-scripts` is absent; every `<script>` tag is blocked by the browser.
   - Build all primary interactions (status filters, collapsible detail panels, end-of-stream state switches) in pure HTML + CSS (`<input type="radio">` + `<label>` + `:checked`, `<details>/<summary>`, trailing `<style>` overrides).
   - Hide JS-only progressive controls (search input, clipboard copy buttons) with `.js-only { display: none; }` and reveal them only when JS actually runs and adds `.has-js` to the root element (e.g. locally opened downloaded `report.html`).
2. **Full `iframe` reload to top on every flushed line**: 运维X joins all received `stdout` lines into `srcDoc` on each poll and caps `iframe` height at `1200px`. Changing `srcDoc` reloads the document and resets `scrollTop = 0`.
   - Render streaming live logs in reverse order (`flex-direction: column-reverse`, removing bottom border on `:first-child`) so the latest progress line stays pinned at the top after every reload.
   - Avoid inner `max-height` scrollable wrappers that clip rows or create double scrollbars.
3. **Merged `stdout` and `stderr`**: 运维X interleaves `stderr` straight into the HTML stream, breaking DOM structure if raw warnings or tracebacks leak.
   - Install a scoped `logging.Handler` during HTML streaming to capture and sanitize `WARNING+` records into structured HTML rows; pin dependency versions (`requests>=2.34.2`) to eliminate import-time warnings.
   - Watch CSS cascade order: rules hiding a badge (`.live-badge-done { display: none; }`) must appear after shared pill display rules (`.pill { display: inline-flex; }`).
   - Extract the **last** line of multi-line Python tracebacks for single-line summaries (not `Traceback (most recent call last):`), format timestamps in local `CST`, and verify both desktop (`1280px`) and narrow (`375px`) viewports in both sandboxed (no-JS) and direct (JS) modes.
