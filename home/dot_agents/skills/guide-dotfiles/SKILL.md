---
name: guide-dotfiles
description: Maintain macOS chezmoi-managed dotfiles. Read before editing AGENTS.md, ~/.agents/skills, MCP servers, hooks, Antigravity/Codex/Cursor/Pi config, or other targets; covers profiles, edit/diff/apply/verify, age secrets, and check.ts.
---

# Dotfiles

Home-directory configuration on macOS is deployed by chezmoi from a local
checkout of the public GitHub repository `tlipoca9/dotfiles`. Its `.chezmoiroot`
makes `home/` the source state; repo-only TypeScript control-plane code
(`lib/projector/`, `lib/lifecycle/`), gates (`scripts/`), tests (`tests/`), and
`README.md` sit beside it.

The repository is the source of truth. A deployed file edited in place is
overwritten by the next `chezmoi apply`.

## Locating the repository

Use the first location that applies:

1. A path the user names.
2. The configured checkout, if `chezmoi git -- remote -v` identifies it as
   `tlipoca9/dotfiles`.
3. The default checkout at `~/code/github.com/tlipoca9/dotfiles`.
4. `~/.local/share/chezmoi`, chezmoi's default source directory.

`chezmoi source-path` reports the source state chezmoi is configured to use.
When it does not point into the chosen repository, pass
`--source <repository>` to every chezmoi command instead of editing the other
checkout.

## Profiles and rules

- **macOS-only, 3-profile model**: `home/.chezmoi.toml.tmpl` fails closed on
  non-macOS hosts and persists `[data].work` (`DOTFILES_WORK=1` or `0`, or
  interactive prompt when `~/.config/chezmoi/age.txt` exists). Age key presence
  is checked dynamically at apply time (never cached). Work mode without
  `age.txt`, invalid `DOTFILES_WORK`, or a `chezmoi.toml` missing `[data].work`
  all fail closed.
- **Change the source, never the deployed target**. Locate it with
  `chezmoi source-path <target>`. If the target is not managed, it is outside
  the dotfiles; ask before bringing it under management.
- **Port live drift first**. `chezmoi diff <target>` shows what an apply would
  discard. Never `--force` a target whose diff you have not inspected.
- **Scope applies and verifications** to the targets you changed. Report
  unrelated drift instead of applying it.
- **Keep private content encrypted**. Add encrypted files with
  `chezmoi add --encrypt` and edit them with `chezmoi edit <target>`. Never
  write plaintext secrets or corporate identifiers into tracked non-`.age`
  files; Gate 4 (`node scripts/check.ts`) enforces this fail-closed.

## Where agent configuration lives

| Target | Source under `home/` (or repo root) |
| --- | --- |
| `~/.agents/AGENTS.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`, `~/.gemini/config/rules/AGENTS.md`, `~/.config/pi/AGENTS.md` | `.chezmoitemplates/agents-md`, included by `dot_agents/AGENTS.md.tmpl`, `dot_codex/AGENTS.md.tmpl`, `dot_pi/private_agent/AGENTS.md.tmpl`, `dot_gemini/config/rules/AGENTS.md.tmpl`, and `dot_config/pi/AGENTS.md.tmpl` |
| `~/.agents/skills/`, shared across all 5 harnesses | `dot_agents/skills/` (Antigravity loads it via `dot_gemini/config/skills.json.tmpl`) |
| Shared standards (`~/.agents/standards/`) and locked upstream packs (`~/.agents/vendor/`) | `dot_agents/standards/` and `dot_agents/vendor/` (synced via `vendor/sync.ts` on apply by `.chezmoiscripts/run_onchange_after_50-sync-agent-vendor.sh.tmpl`) |
| `PreToolUse` command guard (`~/.agents/scripts/command-guard.ts`) for Antigravity, Codex, Cursor, and Pi | `dot_agents/exact_scripts/executable_command-guard.ts`, wired in `dot_gemini/config/hooks.json.tmpl`, `dot_codex/hooks.json.tmpl`, `dot_cursor/hooks.json.tmpl`, and `dot_pi/private_agent/extensions/command-guard.ts` |
| MCP servers for Antigravity, Cursor, Codex, Pi CLI, and Pi Roam (`~/.config/pi/server/default/mcp.json`) | Personal catalog in `.chezmoidata/mcp.toml` + encrypted work overlay in `.work/mcp.toml.age`, merged via `.chezmoitemplates/mcp-projector-payload` and `lib/projector/` through each client's `modify_*` trampoline |
| Personal and work encrypted secrets | `private_dot_ssh/encrypted_private_id_ed25519.age`, `dot_config/private_firecrawl/encrypted_private_api-key.age`, plus work overlay `.age` files gated under `home/.chezmoiignore` and `.work/mcp.toml.age` |
| Local TypeScript MCP/CLI tools (`~/.local/bin/*`, `~/.local/lib/*`) | `dot_local/bin/` launchers + `dot_local/lib/exact_toolbox-mcp/`, `exact_session-query/`, and `exact_mcp-gateway/` |
| Pi CLI settings and extensions | `dot_pi/private_agent/modify_settings.json.tmpl` (`lib/projector/src/pi-settings.ts`), synced by `.chezmoiscripts/run_onchange_after_40-install-pi-extensions.sh.tmpl` (`lib/lifecycle/src/pi-extensions.ts`) |
| Homebrew packages and VS Code extensions | `.chezmoidata/packages.toml` and `.chezmoidata/vscode.toml` |

`modify_` templates stream existing file content on stdin and projector JSON on
fd 3 to `lib/projector/src/cli.ts`, preserving unrelated settings and custom
servers. Edit the catalog or `lib/projector/`, not the merged output.

The `PreToolUse` command guard blocks repo-wide destructive git operations and
blanket staging (`git add .`/`-A`/`-u`) in Antigravity (`run_command`,
`mcp_toolbox_shell_batch`), Codex (`Bash`), Cursor (`Shell`/`Bash`), and Pi
(`bash`), and handles `git push --force`/`-f` via interactive confirmation on
Antigravity, Cursor, and interactive Pi, or `deny` (advising
`--force-with-lease`) on Codex and headless Pi.

Cursor has no global AGENTS.md loader. A Cursor User Rule, stored in the
Cursor account rather than in the dotfiles, tells its agent to read
`~/.agents/AGENTS.md`. Keep that path stable.

## Workflow

1. Run `chezmoi source-path <target>` and edit the source (or repo-only `lib/`).
2. Run `node scripts/check.ts` in the repository root and confirm all 5 gates
   pass (typecheck, tests, Markdown, public leak, and offline cold-start matrix).
3. Run `chezmoi diff <targets>` and confirm it shows only the intended change.
4. Run `chezmoi apply <targets>`, then `chezmoi verify <targets>`.
5. Commit in the repository with the guide-git commit sub-skill, staging only
   the changed paths. Push only when asked.

## Skills

- Add a skill by writing it under `dot_agents/skills/<name>/`, or create it at
  `~/.agents/skills/<name>/` and `chezmoi add` the directory, with `--encrypt`
  for private content. When adding an encrypted work skill, list both its
  directory and `<dir>/**` inside the `{{- if not .work }}` block of
  `home/.chezmoiignore` and keep 100% of its files encrypted as
  `encrypted_*.age`. Leave caches such as `__pycache__` out of the source.
- Router skills are synced by the shared
  `node ~/.agents/scripts/sync-router-skill.ts <skill-dir>` script
  (`dot_agents/exact_scripts/executable_sync-router-skill.ts`), which rewrites
  the target router skill directory. Run it against the deployed
  `~/.agents/skills/<router>/`, then mirror the result back: delete
  `dot_agents/skills/<router>/` and `chezmoi add ~/.agents/skills/<router>`,
  so files removed upstream leave the source too.
- Encrypted skills with local helper scripts (stored in source as
  `scripts/encrypted_executable_*.age`) must run those scripts from the
  deployed `~/.agents/skills/<name>/` directory, never from the chezmoi source
  directory where encrypted filenames do not match deployed names. Edit
  encrypted skill files via `chezmoi edit <target>` (or `chezmoi add --encrypt`
  after editing the deployed file) and never leave plaintext copies in source.
- Remove a skill by deleting both its source directory and its deployed
  directory. Chezmoi does not delete a target whose source has disappeared.
