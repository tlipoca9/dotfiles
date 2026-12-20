#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> Running dotfiles test suite (including contract and Markdown gates)"
node --test tests/*.test.ts

echo "==> All dotfiles checks passed"
