---
name: tool-session-query
description: Inspect AI coding sessions across Paseo, Antigravity, Codex, and Cursor transcripts or paseo.db read-only.
---

# `tool-session-query` — Read-Only Session & Transcript Inspection

Use the local `session-query` CLI (`~/.local/bin/session-query`) to inspect past agent sessions, transcripts, or Paseo's SQLite timeline database without writing ad-hoc parsers.

## Commands

- `session-query list` — list recent sessions across Antigravity, Codex, and Cursor
- `session-query show <id>` — show a session overview and turn skeleton
- `session-query search <query>` — search within a session or time window
- `session-query turns <id>` — read full turn or line ranges with pagination
- `session-query db <agent-id>` — query Paseo's SQLite timeline database read-only by agent ID, session ID, or unique prefix
- `session-query digest` — export retro Markdown indexes and digests

Run `session-query <command> --help` for exact flags before invoking unfamiliar options.
