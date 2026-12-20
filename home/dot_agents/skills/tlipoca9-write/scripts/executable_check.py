#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
"""Hard structural checks for Markdown deliverables (zero prose heuristics).

Checks:
  1. unclosed-fence          Unclosed fenced code blocks (``` or ~~~)
  2. malformed-table         Markdown table rows with mismatched column counts
  3. broken-link / anchor    Missing local files, images, or #heading anchors
  4. unresolved-placeholder  Unfinished TODO/TBD/FIXME/XXX/[PLACEHOLDER] markers

Usage:
  uv run check.py FILE...    check files (pass - for stdin)
  uv run check.py < doc.md   check stdin

Exit codes: 0 clean, 1 hard error(s) found, 2 usage/IO error.
"""

from __future__ import annotations

import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import unquote

FENCE_OPEN = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
HEADING = re.compile(r"^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$")
HTML_ANCHOR = re.compile(r"""<(?:a|h[1-6]|div|span|section)\b[^>]*\b(?:id|name)=["']([^"']+)["']""", re.I)
INLINE_CODE = re.compile(r"(`+)([^`\n]+?)\1")
MD_LINK = re.compile(r"!?\[(?:[^\]\\]|\\.)*\]\((<[^>\n]+>|[^)\s]+)(?:\s+[\"'][^\"']*[\"'])?\)")
SCHEME = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$")
PLACEHOLDER = re.compile(
    r"(?i:\[(?:TODO|TBD|FIXME|XXX|PLACEHOLDER|WIP)\b[^\]]*\])(?!\()"
    r"|\b(?:TBD|FIXME|XXX)\b"
    r"|(?:^|[\s|(\[-])TODO(?=\s*[:)\]|-]|$)"
    r"|^\s*(?:[-*+>]\s+)?TODO\b"
)


def strip_inline_code(line: str) -> str:
    return INLINE_CODE.sub(lambda m: " " * len(m.group(0)), line)


def github_slug(title: str) -> str:
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", title)
    text = re.sub(r"[`*_~]", "", text).strip().lower()
    out: list[str] = []
    for ch in text:
        if ch == " ":
            out.append("-")
        elif ch in ("-", "_") or unicodedata.category(ch)[0] in ("L", "N"):
            out.append(ch)
    return "".join(out)


def collect_anchors(text: str) -> set[str]:
    anchors: set[str] = set()
    counts: dict[str, int] = {}
    fence: tuple[str, int] | None = None
    for line in text.splitlines():
        if fence is None:
            if m := FENCE_OPEN.match(line):
                marker = m.group(1)
                if not (marker[0] == "`" and "`" in m.group(2)):
                    fence = (marker[0], len(marker))
                    continue
        else:
            if re.match(rf"^ {{0,3}}{re.escape(fence[0])}{{{fence[1]},}}\s*$", line):
                fence = None
            continue
        if hm := HEADING.match(line):
            base = github_slug(hm.group(2))
            if base:
                n = counts.get(base, 0)
                anchors.add(base if n == 0 else f"{base}-{n}")
                counts[base] = n + 1
        for am in HTML_ANCHOR.finditer(line):
            anchors.add(am.group(1).lower())
    return anchors


def count_table_cols(line: str) -> int:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith("\\|"):
        s = s[:-1]
    cols = 1
    i = 0
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s):
            i += 2
            continue
        if s[i] == "|":
            cols += 1
        i += 1
    return cols


def is_table_sep(line: str) -> bool:
    s = line.strip()
    if "|" not in s:
        return False
    return bool(TABLE_SEP.match(s))


def has_unescaped_pipe(line: str) -> bool:
    return bool(re.search(r"(?<!\\)\|", line))


def check(name: str, text: str, base_dir: Path | None, anchor_cache: dict[Path, set[str]]) -> int:
    errors = 0
    lines = text.splitlines()
    own_anchors = collect_anchors(text)

    fence: tuple[str, int, int] | None = None  # (char, len, start_line)
    in_table_cols: int | None = None

    for idx, line in enumerate(lines):
        lineno = idx + 1

        # 1. Fenced code block tracking
        if fence is None:
            if m := FENCE_OPEN.match(line):
                marker = m.group(1)
                if not (marker[0] == "`" and "`" in m.group(2)):
                    fence = (marker[0], len(marker), lineno)
                    in_table_cols = None
                    continue
        else:
            if re.match(rf"^ {{0,3}}{re.escape(fence[0])}{{{fence[1]},}}\s*$", line):
                fence = None
            continue

        stripped = line.strip()
        clean = strip_inline_code(line)

        # 2. Markdown table column consistency
        if in_table_cols is not None:
            if not stripped or HEADING.match(line) or not has_unescaped_pipe(clean):
                in_table_cols = None
            else:
                cols = count_table_cols(clean)
                if cols != in_table_cols:
                    print(f"{name}:{lineno}: malformed-table: expected {in_table_cols} columns, got {cols}")
                    errors += 1
        elif idx + 1 < len(lines) and has_unescaped_pipe(clean) and is_table_sep(lines[idx + 1]):
            sep_cols = count_table_cols(lines[idx + 1])
            hdr_cols = count_table_cols(clean)
            if hdr_cols != sep_cols:
                print(f"{name}:{lineno}: malformed-table: header has {hdr_cols} columns, separator has {sep_cols}")
                errors += 1
            in_table_cols = sep_cols

        # Skip separator row itself from further checks
        if in_table_cols is not None and is_table_sep(line):
            continue

        # 3. Local links, images, and heading anchors
        for lm in MD_LINK.finditer(clean):
            raw = lm.group(1).strip()
            if raw.startswith("<") and raw.endswith(">"):
                raw = raw[1:-1].strip()
            if not raw or SCHEME.match(raw):
                continue

            if raw.startswith("#"):
                frag = unquote(raw[1:]).lower()
                if frag and frag not in own_anchors:
                    print(f"{name}:{lineno}: broken-anchor: #{frag}")
                    errors += 1
                continue

            if base_dir is None:
                continue

            path_part, _, frag_part = raw.partition("#")
            path_part = path_part.split("?", 1)[0]
            rel = unquote(path_part)
            if not rel or rel.startswith("/"):
                continue
            target = (base_dir / rel).resolve()
            if not target.exists():
                print(f"{name}:{lineno}: broken-link: {raw}")
                errors += 1
            elif frag_part and target.is_file() and target.suffix.lower() in (".md", ".markdown"):
                frag = unquote(frag_part).lower()
                if target not in anchor_cache:
                    anchor_cache[target] = collect_anchors(target.read_text(errors="replace"))
                if frag not in anchor_cache[target]:
                    print(f"{name}:{lineno}: broken-anchor: {raw}")
                    errors += 1

        # 4. Unresolved placeholders
        for pm in PLACEHOLDER.finditer(clean):
            print(f"{name}:{lineno}: unresolved-placeholder: {pm.group(0).strip()}")
            errors += 1

    if fence is not None:
        print(f"{name}:{fence[2]}: unclosed-fence: code fence opened here is never closed")
        errors += 1

    return errors


def main() -> int:
    args = sys.argv[1:]
    if any(a in ("-h", "--help") for a in args):
        print(__doc__.strip())
        return 0

    anchor_cache: dict[Path, set[str]] = {}
    total_errors = 0
    try:
        if not args:
            total_errors += check("<stdin>", sys.stdin.read(), None, anchor_cache)
        else:
            stdin_text: str | None = None
            for arg in args:
                if arg == "-":
                    if stdin_text is None:
                        stdin_text = sys.stdin.read()
                    total_errors += check("<stdin>", stdin_text, None, anchor_cache)
                else:
                    p = Path(arg)
                    total_errors += check(arg, p.read_text(), p.resolve().parent, anchor_cache)
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 1 if total_errors else 0


if __name__ == "__main__":
    sys.exit(main())
