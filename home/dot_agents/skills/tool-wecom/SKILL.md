---
name: tool-wecom
description: Router over official wecom-cli skills for WeCom SmartPage (智能页面/智能文档), docs, sheets, smartsheets, slides, WeDrive, email, calendar, meetings, todos, and bot messages. Excludes chat history.
license: MIT
---

# WeCom CLI (`wecom-cli`) skills

Each **sub-skill** lives in `references/<name>/` with its entry point at `references/<name>/INSTRUCTIONS.md`, vendored from [`WecomTeam/wecom-cli`](https://github.com/WecomTeam/wecom-cli).

## Running a sub-skill

1. Always read [`wecomcli-shared`](references/wecomcli-shared/INSTRUCTIONS.md) first before running any `wecom-cli` command to verify CLI version (`>= 1.2.1`), auth status (`wecom-cli auth show --status`), and ID non-exposure rules.
2. Pick every domain sub-skill below whose trigger matches the task, read its `INSTRUCTIONS.md` in full, and follow any linked reference files under its folder.
3. For SmartPage (`doc.weixin.qq.com/smartpage/...`), only editable `a1_` documents are writable; published `b1_` / `page.weixin.qq.com` links are read-only. Re-authenticating with `wecom-cli auth init` must bind the existing bot rather than creating a new one to retain edit access to bot-created documents.

| Sub-skill | Kind | Reach for it when |
|---|---|---|
| [`wecomcli-shared`](references/wecomcli-shared/INSTRUCTIONS.md) | Vendored | Mandatory preflight before any `wecom-cli` call: version check, auth check, identity lookup, and ID-hiding output rules |
| [`wecomcli-smartpage`](references/wecomcli-smartpage/INSTRUCTIONS.md) | Vendored | Creating, importing Markdown/MDX into, reading, overwriting, appending, block-editing, or managing pages/layout/images of SmartPage (`智能页面`/`智能文档`, `doc.weixin.qq.com/smartpage/...`) |
| [`wecomcli-doc-manage`](references/wecomcli-doc-manage/INSTRUCTIONS.md) | Vendored | Searching WeCom documents, renaming documents, adding collaborators, or updating document join rules across all doc types |
| [`wecomcli-doc`](references/wecomcli-doc/INSTRUCTIONS.md) | Vendored | Working with classic WeCom online docs, flowcharts, or mind maps (`doc.weixin.qq.com/doc\|flowchart\|mind/...`) |
| [`wecomcli-sheet`](references/wecomcli-sheet/INSTRUCTIONS.md) | Vendored | Creating, importing, reading, or editing online spreadsheets (`doc.weixin.qq.com/sheet/...`) and local Excel/CSV files |
| [`wecomcli-smartsheet`](references/wecomcli-smartsheet/INSTRUCTIONS.md) | Vendored | Managing Smartsheet tables, fields, records, views, charts, styling, or SmartPage built-in databases (`doc.weixin.qq.com/smartsheet/...`) |
| [`wecomcli-pptx`](references/wecomcli-pptx/INSTRUCTIONS.md) | Vendored | Generating, editing, or importing WeCom online presentations (slides) |
| [`wecomcli-media`](references/wecomcli-media/INSTRUCTIONS.md) | Vendored | Uploading local files to obtain a `media_id` or downloading a `media_id` attachment to disk |
| [`wecomcli-disk`](references/wecomcli-disk/INSTRUCTIONS.md) | Vendored | Listing, searching, inspecting, uploading, downloading, renaming, or organizing files in WeDrive (`微盘`, `drive.weixin.qq.com/...`) |
| [`wecomcli-email`](references/wecomcli-email/INSTRUCTIONS.md) | Vendored | Sending, replying to, forwarding, searching, or reading WeCom emails |
| [`wecomcli-message`](references/wecomcli-message/INSTRUCTIONS.md) | Vendored | Listing reachable bot chats and pushing text, Markdown, image, file, audio, or video messages via the bound bot |
| [`wecomcli-calendar`](references/wecomcli-calendar/INSTRUCTIONS.md) | Vendored | Managing calendar events, room bookings, and free/busy queries without online meeting links |
| [`wecomcli-meeting`](references/wecomcli-meeting/INSTRUCTIONS.md) | Vendored | Creating, updating, canceling, searching, or reading summaries and transcripts of online WeCom meetings |
| [`wecomcli-todo`](references/wecomcli-todo/INSTRUCTIONS.md) | Vendored | Creating, querying, updating, completing, or deleting WeCom todos |
| [`wecomcli-contact`](references/wecomcli-contact/INSTRUCTIONS.md) | Vendored | Searching directory members by name, pinyin, alias, or English name |

## Updating

`sources.json` pins upstream skills from `WecomTeam/wecom-cli`; `upstream.lock.json` records the synced commit. Run from this skill's folder (or pass `<skill-dir>`):

1. `node ~/.agents/scripts/sync-router-skill.ts --check`: exit 0 means up to date; exit 1 means upstream moved.
2. `node ~/.agents/scripts/sync-router-skill.ts`: syncs all vendored sub-skills and updates `upstream.lock.json`.
3. `node ~/.agents/scripts/sync-router-skill.ts --lint`: verifies the routing table matches `upstream.lock.json`.
