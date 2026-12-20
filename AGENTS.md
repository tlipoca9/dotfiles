# dotfiles

Chezmoi-managed home-directory configuration (`home/` is `.chezmoiroot`; `tests/` and `scripts/` stay repo-only).

Read the `guide-dotfiles` skill before editing managed targets, encrypted `.age` files, skills, hooks, or MCP configs.

## Verification

Run the repository check suite (all `tests/*.test.ts` + Markdown gate on skills/standards):

```sh
./scripts/check.sh
```
