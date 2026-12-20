# Terminal-State Convergence

## Invariant

Every deliverable, whether code (identifiers, types, APIs, configs, comments, commit/PR text) or documentation, must be **self-contained steady-state truth**: a cold reader with access only to the deliverable and the repository must be able to understand what every element is, why it exists, and how to act on it without prior conversation history.

A deliverable fails this invariant if it contains any of:

1. **Process or prototype residue**: iteration labels, ungrounded version suffixes, transitional compatibility shims, dead flags, or debug helpers that have no steady-state role.
2. **Context-dependent negations or echoes**: statements rebutting unmentioned alternatives, explaining why something absent was omitted, or referring back to prior discussion.
3. **Non-canonical or bloated interface**: domain-inconsistent names, redundant fields or parameters, or unfamiliar concepts used without stating their purpose and trigger condition.
4. **Partial sweeps**: naming or structural fixes applied locally while sibling code, tests, configs, diagrams, or docs retain stale equivalents.

## Mandatory Hard Gate

The main agent shares the session's conversation history and cannot reliably audit its own curse of knowledge.

- **Substantial code diffs or multi-screen docs**: before finishing, dispatch a **fresh read-only subagent with zero conversation history**. Provide *only* the final artifact (git diff or final files, never chat history, draft summaries, or rejected options) and require a binary verdict: **`PASS`** or **`FAIL`** (citing exact blocking locations against items 1 to 4).
  - `FAIL` blocks delivery. Fix every valid blocker (sweeping sibling assets together) and re-run the gate until `PASS` (cap at 2 rounds; if still failing, stop and escalate the remaining blockers to the user).
- **Trivial single-point edits**: verify items 1 to 4 directly before finishing without spawning a subagent.
