---
name: context-paseo-workspace
description: Maintain local Paseo workspace, custom plugins, and personal tlipoca9/paseo fork. Read before developing/verifying local plugins, comparing upstream vs fork Paseo behavior, or building/signing the local macOS Paseo desktop app.
---

# Paseo Workspace

Local Paseo plugins live in `~/code/workspace/paseo-workspace/plugins/`.
The self-maintained Paseo fork lives on the `personal` branch at
`~/code/github.com/tlipoca9/paseo`, with an upstream reference checkout at
`~/code/workspace/paseo-workspace/.local/github.com/getpaseo/paseo`.

For general Paseo plugin API contracts and contribution signatures, read
`~/code/github.com/tlipoca9/paseo/skills/paseo-plugin/SKILL.md` and verify
against `@getpaseo/plugin` in the target Paseo source.

## Source & Fork Policy

When checking Paseo features, configuration, or plugin APIs, inspect both:

- Latest upstream `getpaseo/paseo` at
  `~/code/workspace/paseo-workspace/.local/github.com/getpaseo/paseo`.
- Local fork `personal` branch at `~/code/github.com/tlipoca9/paseo` (including
  relevant uncommitted changes).

Confirm each source's revision before concluding whether a feature is
supported, and report upstream vs local support separately. `paseo --version`
alone does not identify fork changes; verify the running client and daemon
build when making claims about installed behavior.

Implementation path:

- Upstream lacks it -> implement on the fork's `personal` branch.
- Upstream supports it, fork lacks it -> update the fork from upstream while
  preserving `personal` customizations.
- Fork already supports it -> use the existing implementation.

Always inspect `~/code/github.com/tlipoca9/paseo` in place and preserve its
branch and working-tree changes.

## Plugin Verification Checklist

Every local plugin under `~/code/workspace/paseo-workspace/plugins/<id>` is
verified only when checked against the running daemon:

```text
- [ ] npm run typecheck passes (and unit tests pass, if present)
- [ ] ~/.paseo/config.json has "pluginsEnabled": true
- [ ] paseo plugin install <abs-dir> succeeds (or paseo plugin reload <id> after edits)
- [ ] paseo plugin ls shows it running and enabled
- [ ] paseo plugin logs <id> shows no load or runtime failure
- [ ] Each contribution is exercised for real (hook fires, UI renders, RPC/tool works)
```

Use `paseo plugin` subcommands rather than hand-editing plugin entries in
`~/.paseo/config.json`.

## Local macOS Desktop Build & Signing

Build unpacked without DMG packaging or Apple notarization, then sign with the
persistent local `Paseo Local Dev` certificate in the `login` keychain (never
ad-hoc `--sign -`, so macOS TCC permissions persist across replacements):

```bash
cd ~/code/github.com/tlipoca9/paseo && \
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
PATH="/Applications/Xcode.app/Contents/Developer/usr/bin:$PATH" \
CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:desktop -- --dir && \
APP=packages/desktop/release/mac-arm64/Paseo.app && \
codesign --force --deep --sign "Paseo Local Dev" "$APP" && \
codesign --verify --deep --strict "$APP" && \
codesign -d -r - "$APP"
```

Do not quit `/Applications/Paseo.app`, stop the Paseo daemon, or overwrite
`/Applications/Paseo.app` from inside an active Paseo session. Leave the signed
app at `packages/desktop/release/mac-arm64/Paseo.app` and hand off this
external-terminal swap command:

```bash
osascript -e 'quit app "Paseo"' && sleep 2 && rm -rf /Applications/Paseo.app && cp -R ~/code/github.com/tlipoca9/paseo/packages/desktop/release/mac-arm64/Paseo.app /Applications/Paseo.app && open -a Paseo
```
