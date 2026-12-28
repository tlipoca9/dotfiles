# dotfiles

Deterministic macOS workstation and multi-agent development foundation managed
by chezmoi.

This repository is public and macOS-only (`darwin`). It rebuilds workstation
**capabilities** rather than frozen version snapshots: Homebrew formulae/casks
and VS Code extensions install when missing and follow upstream releases, while
Zsh plugins, agent standards, shared skills, MCP projections, and local
TypeScript tools are declared in one place and verified by automated gates.

## Core Architecture

- **TypeScript-first control plane & tools**: Strict TypeScript executed
  natively by Node v26 (`tsc --noEmit` with `strict`, `erasableSyntaxOnly`, and
  `verbatimModuleSyntax`, zero runtime npm dependencies), paired with Homebrew
  `bun` (`Bun.TOML`) for strict TOML 1.0 validation. All self-authored control
  plane, sync, and verification code runs with zero Python runtime calls. Shell
  is limited to bare-Mac Homebrew bootstrap, interactive `~/.zshrc`, and thin
  `PATH`-safe trampolines.
- **Strict 3-profile cold start**: One public repository supports machines with
  no age key, personal Macs with an age key, and work Macs with an encrypted
  work overlay, enforced by automated leak and offline cold-start gates.
- **Unified 5-harness AI projection**: One pure TypeScript engine
  (`lib/projector/`) projects shared instructions, hooks, and MCP servers across
  **Antigravity**, **Codex**, **Cursor**, **Pi CLI**, and **Pi Roam**.
- **Native `exact_` tool deployment**: Standalone local TypeScript tools under
  `home/dot_local/lib/exact_*/` and hooks under `home/dot_agents/exact_scripts/`
  deploy directly through chezmoi with `chezmoi diff`/`verify` observability and
  automatic stale-file pruning.

## Profiles and Encryption

`home/.chezmoi.toml.tmpl` fails closed on non-macOS hosts and configures
`encryption = "age"` with a portable `sourceDir`. Age key presence
(`~/.config/chezmoi/age.txt`) is detected dynamically at template-evaluation
time and is never cached in `chezmoi.toml`. The `[data].work` boolean is
persisted during `chezmoi init` (from `DOTFILES_WORK`, interactive TTY prompt
when `age.txt` is present, or existing config; otherwise `false`).

| Profile | `~/.config/chezmoi/age.txt` | `[data].work` | Deployed Scope |
| --- | --- | --- | --- |
| Fresh / Public Mac | Absent | `false` | Personal base, `exact_*` tools, 5-harness base MCP/hooks; skips all `encrypted_*.age` targets, `firecrawl` MCP, `90-verify-ssh.sh`, and work overlay |
| Personal Mac | Present | `false` | Personal base + personal secrets (`~/.ssh/id_ed25519`, `~/.config/firecrawl/api-key`, `firecrawl` MCP); zero work overlay |
| Work Mac | Present | `true` | Full personal base + personal secrets + age-encrypted work overlay (`home/.work/mcp.toml.age`, private skills, work shell env) |

Invalid states fail closed at both `chezmoi init` and `chezmoi apply`:
`work=true` without `~/.config/chezmoi/age.txt`, invalid `DOTFILES_WORK` values
(anything other than `1`, `true`, `0`, `false`), or an existing `chezmoi.toml`
missing `[data].work`.

> Keep a separate backup of `~/.config/chezmoi/age.txt`. Losing every copy makes
> encrypted secrets unrecoverable. Never commit the identity to a repository.
> Switching an already-provisioned Work Mac back to `work=false` stops managing
> work targets without automatically deleting previously deployed work files or
> client MCP entries.

## Initialize a New Mac

### 1. Public / Fresh Mac (no age key)

```sh
sh -c "$(curl -fsLS get.chezmoi.io)" -- \
  -b "$HOME/.local/bin" init --apply --use-builtin-git=true \
  https://github.com/tlipoca9/dotfiles.git
```

### 2. Personal Mac (with age identity)

Restore your backed-up age identity first, then initialize:

```sh
mkdir -p "$HOME/.config/chezmoi"
cp /secure/backup/age.txt "$HOME/.config/chezmoi/age.txt"
chmod 700 "$HOME/.config/chezmoi"
chmod 600 "$HOME/.config/chezmoi/age.txt"

sh -c "$(curl -fsLS get.chezmoi.io)" -- \
  -b "$HOME/.local/bin" init --apply --use-builtin-git=true \
  https://github.com/tlipoca9/dotfiles.git
```

### 3. Work Mac (personal + encrypted work overlay)

Restore `~/.config/chezmoi/age.txt` as above and enable the work profile
explicitly (or answer `y` at the interactive prompt):

```sh
DOTFILES_WORK=1 sh -c "$(curl -fsLS get.chezmoi.io)" -- \
  -b "$HOME/.local/bin" init --apply --use-builtin-git=true \
  https://github.com/tlipoca9/dotfiles.git
```

On a bare Mac, `home/.chezmoiscripts/run_onchange_before_10-install-packages.sh.tmpl`
starts Apple's Command Line Tools installer when needed, installs Homebrew
interactively if missing, caches `brew shellenv` with mode `0600`, and installs
missing packages declared in `home/.chezmoidata/packages.toml`.

## Repository Layout

```text
dotfiles/
├── package.json                  # "type": "module"; devDependencies only (typescript, @types/node)
├── tsconfig.json                 # strict, noEmit, erasableSyntaxOnly, allowImportingTsExtensions, verbatimModuleSyntax
├── lib/                          # Repo-only TypeScript control plane (never deployed)
│   ├── projector/                #   5-harness MCP projector + Pi CLI settings merger
│   └── lifecycle/                #   atomic Zsh plugins, VS Code/Pi extensions, SSH verification
├── scripts/
│   ├── check.ts                  # Single entry point for all 5 fail-closed gates
│   └── gates/                    #   Gate 4 (Public Leak) and Gate 5 (Cold-Start & 3-Profile Matrix)
├── home/                         # Pure macOS chezmoi source tree (.chezmoiroot)
│   ├── .chezmoi.toml.tmpl        #   macOS-only check, portable sourceDir, age config, work flag
│   ├── .chezmoiignore            #   dynamic hasAgeKey & fail-closed work gating
│   ├── .chezmoidata/             #   packages.toml, vscode.toml, mcp.toml (personal catalog)
│   ├── .chezmoitemplates/        #   agents-md, mcp-projector-payload, darwin-shell-helpers
│   ├── .work/                    #   never deployed directly; encrypted mcp.toml.age work catalog
│   ├── .chezmoiscripts/          #   bare-Mac bootstrap + run_onchange_after_* TS trampolines
│   ├── dot_agents/               #   AGENTS.md, standards/, vendor/ (sync.ts), exact_scripts/ (command-guard.ts, sync-router-skill.ts), skills/
│   ├── dot_config/               #   ghostty, starship, Pi Roam (AGENTS.md + MCP), paseo-mcp registry, encrypted secrets & work zsh
│   ├── dot_gemini/               #   Antigravity (AGENTS.md, hooks, skills.json, MCP)
│   ├── dot_codex/                #   Codex (AGENTS.md, hooks, config.toml MCP)
│   ├── dot_cursor/               #   Cursor (hooks, MCP)
│   ├── dot_pi/                   #   Pi CLI (AGENTS.md, settings, MCP, extensions)
│   └── dot_local/
│       ├── bin/                  #   PATH-safe launchers targeting ~/.local/lib/<tool>/main.ts
│       └── lib/
│           ├── exact_toolbox-mcp/#   fast_search, fast_outline, data_query, shell_batch
│           ├── exact_session-query/# cross-harness session inspection & digest CLI
│           └── exact_mcp-gateway/#   stdio HTTP Bearer passthrough + lazy catalog + SQL safety gate
└── tests/                        # Unit, behavior, lifecycle, projector, and contract tests
```

## Managed Scope

- **Shell & workstation**: System Zsh with atomic generation-swapped Antidote
  bundles (`lib/lifecycle/src/zsh-plugins.ts`), Ghostty, Starship, Homebrew
  packages (`home/.chezmoidata/packages.toml`), VS Code settings/extensions
  (`home/.chezmoidata/vscode.toml`), and `~/.ssh/id_ed25519` + `.pub` verified
  by `lib/lifecycle/src/verify-ssh.ts` when an age key is present. Work-only
  shell environment loads conditionally from `~/.config/zsh/work.zsh` only when
  readable.
- **5-harness agent instructions**: One shared template
  (`home/.chezmoitemplates/agents-md`) renders to `~/.agents/AGENTS.md`,
  `~/.gemini/config/rules/AGENTS.md`, `~/.codex/AGENTS.md`,
  `~/.pi/agent/AGENTS.md`, and `~/.config/pi/AGENTS.md` (Pi Roam). Cursor uses
  an account-level User Rule pointing to `~/.agents/AGENTS.md`.
- **MCP projection**: `home/.chezmoidata/mcp.toml` declares personal
  servers (`toolbox`, `peekaboo`, and age-key-gated `firecrawl` for Antigravity,
  Pi Roam, and `paseo-mcp`). When `work=true`,
  `home/.chezmoitemplates/mcp-projector-payload` decrypts
  `home/.work/mcp.toml.age` and merges work servers into the same catalog. Each
  target `modify_*` trampoline (5 harnesses plus
  `~/.config/paseo-mcp/servers.json`) streams the JSON payload on fd 3 to
  `lib/projector/src/cli.ts`, preserving unrelated settings and custom servers
  while validating Codex TOML strictly via Homebrew `bun` (`Bun.TOML`).
- **Stateless command guard**: `home/dot_agents/exact_scripts/executable_command-guard.ts`
  deploys to `~/.agents/scripts/command-guard.ts` and runs in Antigravity
  (`run_command`, `mcp_toolbox_shell_batch`), Codex (`Bash`), Cursor
  (`Shell`/`Bash`), and Pi (`bash`). It blocks repo-wide destructive git
  commands and blanket staging (`git add .`/`-A`/`-u`), and requires
  confirmation (or denies in non-interactive Codex/Pi runs) on force-pushes.
- **Local TypeScript tools**:
  - `toolbox-mcp` (`~/.local/bin/toolbox-mcp`): stdio MCP server exposing
    `fast_search`, `fast_outline`, `data_query`, and `shell_batch`.
  - `session-query` (`~/.local/bin/session-query`): cross-harness session
    inspection and digest export CLI.
  - `mcp-gateway` (`~/.local/bin/mcp-gateway`): business-agnostic stdio MCP
    gateway supporting Streamable HTTP Bearer passthrough (`--passthrough`) and
    lazy tool discovery with a parameterized SQL safety gate (`--config`).
- **Skills, standards, and vendor packs**: Shared skills in
  `home/dot_agents/skills/` (plain or file-level `encrypted_*.age`), shared
  standards in `home/dot_agents/standards/`, and lock-pinned upstream packs
  synced into `~/.agents/vendor/` via `vendor/sync.ts` (invoked by
  `home/.chezmoiscripts/run_onchange_after_50-sync-agent-vendor.sh.tmpl`) with
  router skills synchronized through the shared
  `exact_scripts/sync-router-skill.ts`. Only the 3 immutable upstream-vendored
  files under
  `guide-frontend/scripts/edisonmbli-refactoring-ui-skill-refactoring-ui/`
  remain upstream Python. Removing a skill requires deleting both its source
  directory and its deployed `~/.agents/skills/<name>` directory.

Project runtimes, macOS system preferences, Git user config, and application
accounts remain outside this repository.

## Daily Use and Verification

```sh
chezmoi diff     # always preview changes before applying
chezmoi apply
chezmoi verify   # confirm target state matches source
chezmoi doctor   # upstream chezmoi diagnostics
```

`run_onchange` scripts re-run when their manifest or TypeScript source checksum
changes. To force a rebuild without editing manifests (for example after
deleting the Zsh plugin cache):

```sh
chezmoi state delete-bucket --bucket=scriptState
chezmoi apply
```

Run the 5-gate verification suite from the repository root (`npm install` is
only required once for the `tsc` devDependency):

```sh
node scripts/check.ts
```

1. **Gate 1 — Typecheck**: `tsc --noEmit` across all managed TypeScript files.
2. **Gate 2 — Unit & Behavior Tests**: `node --test tests/**/*.test.ts`.
3. **Gate 3 — Markdown Structural Gate**: `node` structural check (`check.ts`)
   over repo docs, standards, and self-authored skills.
4. **Gate 4 — Public Leak Gate**: Scans `git ls-files --cached --others --exclude-standard`
   (excluding `*.age` and the pattern registry) for internal domains, IPs,
   service identifiers, tokens, and private keys, and verifies that every
   `!work` path in `home/.chezmoiignore` maps exclusively to `encrypted_*.age`
   files.
5. **Gate 5 — Offline Cold-Start & 3-Profile Matrix Gate**: Runs an isolated
   offline Profile 1 `chezmoi init --apply --exclude=scripts,externals` in a
   temporary `$HOME`, verifies all 5 harness configs (including `Bun.TOML`
   strict TOML 1.0 validation), checks Profiles 1–3 managed target and script
   gating, verifies Profile 2 `firecrawl` projection, and confirms fail-closed
   diagnostics.
