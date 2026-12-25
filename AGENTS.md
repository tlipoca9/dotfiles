# dotfiles

Chezmoi-managed macOS home-directory configuration (`home/` is `.chezmoiroot`; `lib/`, `scripts/`, and `tests/` stay repo-only).

Read the `guide-dotfiles` skill before editing managed targets, encrypted `.age` files, skills, hooks, or MCP configs.

## Verification

Run the 5-gate repository check suite (`tsc --noEmit`, `node --test`, Markdown structural gate, Public Leak Gate, and Offline Cold-Start & 3-Profile Matrix Gate):

```sh
node scripts/check.ts
```
