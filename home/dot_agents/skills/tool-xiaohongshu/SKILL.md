---
name: tool-xiaohongshu
description: Read Xiaohongshu (小红书 / RedNote) bookmarks, notes, comments, search results, and download note images for UI/design reference via the xhs CLI. Excludes unapproved posting or social interactions.
---

# Xiaohongshu CLI (`xhs`)

Use the local `xhs` CLI (`xiaohongshu-cli`, installed via `uv tool install xiaohongshu-cli`) to inspect Xiaohongshu bookmarks, notes, search results, and reference images in structured JSON/YAML form.

## Safety and Auth Contract

1. **Check auth before querying.** Run `xhs status --json` first. If `xhs` is missing, offer `uv tool install xiaohongshu-cli` (and `uv tool upgrade xiaohongshu-cli` when stale API errors appear).
2. **Never bypass login or verification gates.** If `error.code` is `not_authenticated`, ask the user to log in from their terminal (`xhs login --qrcode` or `xhs login`). If `error.code` is `verification_required` or `ip_blocked`, stop immediately and report the block to the user.
3. **Single web session limit.** Xiaohongshu evicts concurrent web sessions for the same account; signing into xiaohongshu.com in a desktop browser logs out `xhs`, while the mobile app stays logged in.
4. **Read-only by default.** Never run mutating commands (`like`, `favorite`, `unfavorite`, `comment`, `reply`, `follow`, `unfollow`, `post`, `delete`, `delete-comment`) without explicit user approval for that exact action.
5. **Low-frequency personal use.** Avoid bulk crawling or tight loops; keep requests scoped to what the user asked to inspect.

## Common Commands

Prefer `--json` (or `--yaml`; non-TTY stdout defaults to YAML) so responses follow the `{ ok, schema_version, data, error }` envelope. Run `xhs <command> --help` before using unfamiliar flags.

- `xhs status --json`: verify authentication state and current user
- `xhs favorites --json` (optional `--cursor <cursor>`): list the current user's bookmarked notes
- `xhs likes --json`: list the current user's liked notes
- `xhs read "<url>" --json`: read a note's title, body, tags, and image URLs (preserve full share URLs containing `xsec_token`; also accepts a short index like `1` from the most recent listing or `<note_id> --xsec-token <token>`)
- `xhs search "<keyword>" --type image --sort popular --json`: search notes (`--sort general|popular|latest`, `--type all|video|image`, `--page <n>`)
- `xhs comments "<url>" --json`: read top-level comments (`--cursor` for paging; avoid `--all` on high-traffic posts)

## Design Reference Workflow

When inspecting Xiaohongshu posts for frontend or visual design inspiration:

1. Locate target notes via `xhs favorites --json`, a user-supplied URL, or `xhs search "<query>" --type image --json`.
2. Fetch full note details with `xhs read "<url-or-index>" --json` and extract image URLs from `data`.
3. Download only the needed images into `~/.local/state/agent-scratch/<repo-path>/<task-slug>/` (outside repositories) using `curl -fsSL`, then inspect them with image-capable file reading to analyze layout, typography, spacing, and palette.
4. Combine extracted design takeaways with the target project's existing design system and tokens rather than copying blindly.
