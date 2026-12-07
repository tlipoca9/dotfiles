# agy-fast Tool Routing & Latency Hygiene

Exposes 3 read-only/check tools (`batch_search`, `quick_outline`, `run_checks`);
edits stay on native `edit_file`/`write_file` and range reads stay on parallel
`read_file` (46 KB / 800 lines).

| Task | Preferred Tool |
| :--- | :--- |
| `1-2` unknown files `<=800` lines or any known ranges | Parallel `read_file` (`StartLine`/`EndLine` `<=200` lines) |
| Single file `>800` lines or `>=3` unknown `>300`-line files (max 40) | `quick_outline`, then ranged `read_file` |
| `>=2` `text`/`regex`/`glob`/`fuzzy`/read-only `git` queries | `batch_search` (1 call/turn; `<=8.8 KB`) |
| `>=2` hunks in one file or multi-file edits | Native `edit_file` (`Edits` list) / `write_file` |
| `>=2` fast (`<=45s`) short non-interactive shell commands | `run_checks` (`"compact"` default) |

## Rules

1. **Call shape**: Call `mcp_agy-fast_fast_*` directly when eager (`call_mcp_tool` with `ServerName: "agy-fast_fast"` when lazy; never read schema files). Pass concise plain `toolSummary`, explicit `cwd`, and avoid 2 parallel calls to the same tool in one turn.
2. **Avoid `batch=1` & spills**: Read `SessionStart` before `ls`/`git status`. Keep single files `<=800` lines on `read_file`, and single commands, inline `python3`/`node` scripts, and `>45s` suites on `run_command` (with `NotificationTimeoutSeconds`; set `WaitMsBeforeAsync` `5000-10000` for `<=10s` commands). On `>=4`-query or broad `batch_search`, use `files_with_matches`/`count`, cap `maxResults` (`10-15`), and scope `git` with `--stat`/paths. Inspect plain-text spills via ranged `read_file`/`batch_search`; batch `>=2` short `dataq` calls via `run_checks` (`outputMode: "full"`).
3. **Image hygiene**: Direct reads are fine in `<150k`-token sessions for `1-2` UI/spec screenshots; in `>150k` sessions or bulk screenshot/QA/OCR audits, delegate `.png`/`.jpg`/`.webp` reads to a subagent returning text-only findings.
4. **Context & SSE hygiene**: Never run write-side `run_checks` in read-only Plan Mode; use `"full"` only for exit-0 warnings or small short-command probes. Avoid mid-session model/effort/Plan-Mode toggling and solo `update_steps` turns. Split large writes (`~3-5` large files / `~4k-6k` tokens/turn). Past `~150k-250k` tokens, suggest `/compact` or a fresh session.
5. **Swarm workers**: When running `/swarm`, read `~/.gemini/config/plugins/agy-fast/references/swarm-workers.md` before briefing codebase/QA workers.
