# agy-fast Swarm Worker Brief Reference

Antigravity does not mount MCP tools, global rules, or `SessionStart` hooks into
swarm workers. Include these three instructions when briefing codebase or QA
swarm workers:

1. **Image hygiene**: In `>150k`-token sessions or bulk screenshot/QA/OCR audits,
   delegate `.png`/`.jpg`/`.webp` reads to a subagent returning text-only
   findings.
2. **File reads**: Use parallel ranged `read_file` (`<=200` lines/call) for
   known ranges and `<=800`-line files.
3. **Direct `agy-fast` CLI** (`$HOME/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs --cli ...`; run `--cli --help` for all flags, modifiers precede their query):
   - Batched checks: `--cli check --compact "c1" "c2"`
   - Batched search: `--cli search --path src --text "foo" --git "status --short"`
   - Large-file outlines: `--cli outline a.ts b.ts`
