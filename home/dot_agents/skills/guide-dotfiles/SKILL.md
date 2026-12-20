---
name: guide-dotfiles
description: Maintain chezmoi-managed dotfiles on macOS or Linux. Read before editing AGENTS.md, ~/.agents/skills, MCP servers, hooks, Codex/Cursor/Pi config, or other chezmoi targets; covers edit/diff/apply/verify and age secrets.
---

# Dotfiles

Home-directory configuration is deployed by chezmoi from a local checkout of
the public GitHub repository `tlipoca9/dotfiles`. Its `.chezmoiroot` makes
`home/` the source state; repository-only files such as `README.md` and
`tests/` sit beside it.

The repository is the source of truth. A deployed file edited in place is
overwritten by the next `chezmoi apply`.

## Locating the repository

Use the first location that applies:

1. A path the user names.
2. The configured checkout, if `chezmoi git -- remote -v` identifies it as
   `tlipoca9/dotfiles`.
3. The macOS checkout under `~/code`, currently
   `~/code/github.com/tlipoca9/dotfiles`.
4. `~/.local/share/chezmoi`, chezmoi's default source directory.

`chezmoi source-path` reports the source state chezmoi is configured to use.
When it does not point into the chosen repository, pass
`--source <repository>` to every chezmoi command instead of editing the other
checkout.

## Rules

- Change the source, never the deployed target. Locate it with
  `chezmoi source-path <target>`. If the target is not managed, it is outside
  the dotfiles; ask before bringing it under management.
- When a target has already changed in place (by a tool, an installer, or an
  earlier edit), port that change into the source before applying.
  `chezmoi diff <target>` shows what an apply would discard. Never `--force` a
  target whose diff you have not inspected.
- Scope `chezmoi diff`, `apply`, and `verify` to the targets you changed.
  Report unrelated drift instead of applying it.
- Private content is age-encrypted as `encrypted_*.age`. Add it with
  `chezmoi add --encrypt` and edit it with `chezmoi edit <target>`. Never write
  its plaintext into the repository.

## Where agent configuration lives

| Target | Source under `home/` |
| --- | --- |
| `~/.agents/AGENTS.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`, `~/.gemini/config/rules/AGENTS.md` | `.chezmoitemplates/agents-md`, included by `dot_agents/AGENTS.md.tmpl`, `dot_codex/AGENTS.md.tmpl`, `dot_pi/private_agent/AGENTS.md.tmpl`, and `dot_gemini/config/rules/AGENTS.md.tmpl` |
| `~/.agents/skills/`, shared by Antigravity, Cursor, Codex, and Pi | `dot_agents/skills/` (Antigravity loads it via `dot_gemini/config/skills.json.tmpl`) |
| Shared agent standards (`~/.agents/standards/`) and locked upstream packs (`~/.agents/vendor/`) | `dot_agents/standards/` and `dot_agents/vendor/` (synced on apply by `.chezmoiscripts/run_onchange_after_50-sync-agent-vendor.sh.tmpl`) |
| `PreToolUse` command guard (`~/.agents/scripts/command-guard.mjs`) for Antigravity, Codex, Cursor, and Pi | `dot_agents/scripts/executable_command-guard.mjs`, wired in `dot_gemini/config/hooks.json.tmpl`, `dot_codex/hooks.json.tmpl`, `dot_cursor/hooks.json.tmpl`, and `dot_pi/private_agent/extensions/command-guard.ts` |
| MCP servers for Antigravity, Cursor, Codex, and Pi | `.chezmoidata/mcp.toml`, merged into each client by `dot_gemini/config/modify_private_mcp_config.json.tmpl`, `dot_cursor/modify_private_mcp.json.tmpl`, `dot_codex/modify_private_config.toml.tmpl`, and `dot_pi/private_agent/modify_private_mcp.json.tmpl` |
| MCP credentials | `dot_config/encrypted_private_taihu.txt.age`, `dot_config/private_firecrawl/encrypted_private_api-key.age`, `dot_config/private_ags-data-query/encrypted_private_token.age`, `dot_config/private_ags-data-query/encrypted_private_url.age` |
| Pi settings, extensions, and themes | `dot_pi/private_agent/`; extension pins live in `modify_settings.json.tmpl` and are installed by `.chezmoiscripts/darwin/run_onchange_after_40-install-pi-extensions.sh.tmpl` |
| Agent CLIs and other packages | `.chezmoidata/darwin/packages.toml` |

`modify_` templates merge their entries into the live file and preserve
entries they do not own. Edit the template, not the merged output.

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

1. Run `chezmoi source-path <target>` and edit the source.
2. Run `chezmoi diff <targets>` and confirm it shows only the intended change.
3. Run `chezmoi apply <targets>`, then `chezmoi verify <targets>`.
4. Commit in the repository with the guide-git commit sub-skill, staging only
   the changed paths. Push only when asked.

## Skills

- Add a skill by writing it under `dot_agents/skills/<name>/`, or create it at
  `~/.agents/skills/<name>/` and `chezmoi add` the directory, with `--encrypt`
  for private content. Leave caches such as `__pycache__` out of the source.
- Router skills ship a `scripts/update.py` that rewrites its own skill
  directory. Run it in the deployed `~/.agents/skills/<router>/`, then mirror
  the result back: delete `dot_agents/skills/<router>/` and
  `chezmoi add ~/.agents/skills/<router>`, so files removed upstream leave the
  source too.
- Encrypted skills with local helper scripts (such as `context-agentruntime`,
  whose `scripts/sync.sh` is stored in source as
  `scripts/encrypted_executable_sync.sh.age`) must run those scripts from the
  deployed `~/.agents/skills/<name>/` directory, never from the chezmoi source
  directory where encrypted filenames do not match deployed names. Edit
  encrypted skill files via `chezmoi edit <target>` (or `chezmoi add --encrypt`
  after editing the deployed file) and never leave plaintext copies in source.
- Remove a skill by deleting both its source directory and its deployed
  directory. Chezmoi does not delete a target whose source has disappeared.
