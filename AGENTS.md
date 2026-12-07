# AGENTS.md

## Agent skills

### Issue tracker

Issues and specs live as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage roles, each label string equal to its name. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Verification

Run the standalone test suite (zero external Pi runtime packages required):

```sh
node --test tests/agent-config-contracts.test.ts tests/command-guard.test.ts tests/mcp-modifiers.test.ts tests/ags-query-*.test.ts tests/dataq-*.test.ts tests/session-query-*.test.ts tests/dashboard-session-actions.test.ts tests/pi-subagents-config.test.ts tests/pi-theme-settings.test.ts tests/session-browser-core.test.ts tests/tlipoca9-goal-status.test.ts
```

The four Pi-extension tests (`dashboard-input`, `tlipoca9-context-hook`, `tlipoca9-pi-tools`, `tool-call-visibility`) require Pi's runtime packages on `NODE_PATH`.
