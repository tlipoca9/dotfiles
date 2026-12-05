#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
"""Flag defensive phrasing, AI tells, and structural readability defects in Chinese and English prose.

Usage:
  uv run lint.py FILE...      lint files (pass - for stdin; use ./- for a literal file named -)
  uv run lint.py < text       lint stdin

Prints one line per hit as path:line: rule: matched text. Fenced code blocks
are skipped; phrase rules also skip inline code spans. Exit codes: 0 no hits,
1 hits, 2 error. A hit is a signal to reread the passage, not a verdict.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

I = re.IGNORECASE

RULES: list[tuple[str, re.Pattern[str], str]] = [
    (
        "non-conclusion",
        re.compile(r"(不能|无法|不应|不宜)(据此|直接|简单地?|全部)?(当作|当成|视为|归为|归给|归因|说明|证明|宣称|描述为|得出|推断|认定)"),
        "state what the result is",
    ),
    (
        "non-conclusion",
        re.compile(r"(不能|无法|不应|不)(把|将)[^。！？\n]{1,30}?(当作|当成|当|视为|归为|归给|描述为)|[，,]不是[^，,。；\n]{1,25}[。；]"),
        "state what the result is",
    ),
    (
        "non-conclusion",
        re.compile(r"(没有|未|尚未|并未)(证明|证实|证据表明|进行)"),
        "state what was measured and found",
    ),
    (
        "untouched-list",
        re.compile(r"(未|没有|并未)(修改|删除|改动|变更|触碰)(任何|这些|其他|其它|既有|已有)"),
        "report what changed",
    ),
    (
        "not-x-but-y",
        re.compile(r"不是[^。！？；\n]{1,30}?[，,]?\s*而是|与其[^。！？\n]{1,30}不如"),
        "state the claim directly",
    ),
    (
        "signpost",
        re.compile(r"值得(注意|一提|关注)的是|需要(注意|指出|强调)的是|不难(发现|看出)|显而易见|综上所述|总而言之|总的来说|简而言之"),
        "start with the point",
    ),
    (
        "inflation",
        re.compile(r"至关重要|举足轻重|里程碑|深远(的)?影响|赋能|抓手|闭环|全方位|一站式|无缝|痛点|底层逻辑"),
        "use the plain fact",
    ),
    (
        "chat-residue",
        re.compile(r"希望(这|以上|本文)?(对你|能)有(所)?帮助|如上所述|如前所述|前面提到|上一轮|之前(讨论|提到|说过)|我们的对话|(根据|按照)你的要求"),
        "write for a reader without the conversation",
    ),
    (
        "vague-verb",
        re.compile(r"(进行|做出|加以|予以)了?(优化|调整|处理|分析|修改|操作|配置|改进|完善)"),
        "use the specific verb",
    ),
    (
        "hedge",
        re.compile(r"(在)?(一定|某种)程度上|视情况而定|在某些情况下|可能会?存在"),
        "qualify with a precise word, once",
    ),
    (
        "self-praise",
        re.compile(r"(确保|保证|提升)了?[^。\n]{0,8}(正确性|健壮性|稳定性|可靠性|鲁棒性)"),
        "state the behavior",
    ),
    (
        "en-hedge",
        re.compile(r"\b(it'?s worth (noting|mentioning)|it is (important|worth) (to note|noting)|note that|please note|keep in mind)\b", I),
        "start with the point",
    ),
    (
        "en-not-x-but-y",
        re.compile(r"\bnot (just|only|merely|simply)\b[^.\n]{1,60}\bbut\b|\bisn'?t (just |only )?[^.\n]{1,40}[;,—]\s*it'?s\b", I),
        "state the claim directly",
    ),
    (
        "en-inflation",
        re.compile(r"\b(robust(ly|ness)?|seamless(ly)?|comprehensive|cutting-edge|pivotal|crucial|leverag(e|es|ed|ing)|delve|empower(s|ing)?|holistic|streamline[sd]?|game-?changer)\b", I),
        "use the plain fact",
    ),
    (
        "en-chat-residue",
        re.compile(r"\b(as (mentioned|discussed|noted) (above|earlier|before|previously)|I hope this helps|let me know if|great question|as you requested)\b", I),
        "write for a reader without the conversation",
    ),
    (
        "en-self-praise",
        re.compile(r"\bensur(e|es|ing) (correctness|robustness|reliability|that everything)\b", I),
        "state the behavior",
    ),
    (
        "en-filler",
        re.compile(r"\b(in order to|due to the fact that|at this point in time|basically|essentially)\b", I),
        "cut it",
    ),
    (
        "restating-comment",
        re.compile(r"^\s*(//|#|\*)\s*(this|the following) (function|method|code|line|block|loop)\b", I),
        "comment on what the code cannot show",
    ),
    (
        "bold-density",
        re.compile(r"(?:\*\*[^*\n]+\*\*[^*\n]*){3,}"),
        "bold at most one thing",
    ),
]

FENCE = re.compile(r"^\s*(```|~~~)")
INLINE_CODE = re.compile(r"`[^`\n]*`")
MD_LINK = re.compile(r"\[([^\]]*)\]\([^)\n]+\)")
MD_LINK_URL = re.compile(r"\]\([^)\n]+\)")
MD_IMAGE_OR_DIAGRAM = re.compile(r"!\[[^\]]*\]\([^)\n]+\)|^@diagram\b")
HEADING = re.compile(r"^\s*(#{1,6})\s+(.+?)\s*$")
REF_HEADING = re.compile(
    r"^(?:§?\d+(?:\.\d+)*\.?\s+)?(?:(?:references|sources|appendix)\b|参考|出处|附录|数据出处)",
    I,
)
REVIEW_PATH_LINE = re.compile(r"^\s*-\s*代码路径[：:]")
INLINE_SOURCE_LINE = re.compile(
    r"(?<![/\w.-])[\w.-]+(?:/[\w.-]+)*\.(?:go|rs|py|ts|tsx|js|jsx|c|cc|cpp|h|hpp|java|kt|rb|sh|yaml|yml|toml|json|sql|proto):\d+(?:-\d+)?\b"
)
NESTED_PARENS = re.compile(r"[（(][^（）()\n]*[（(][^（）()\n]+[）)][^（）()\n]*[）)]")
FIGURE_CAPTION = re.compile(r"^\*图\s*\d+")
TABLE_SEP = re.compile(r"^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$")
CIRCLED_ENUM = re.compile(r"[①②③④⑤⑥⑦⑧⑨⑩]")
LIST_OR_STRUCT_START = re.compile(r"^\s*(?:[-*+]|\d+[.)]|#|\||<|!\[|@|\*图)")

OPENING_WALL_MAX_CHARS = 220
BACKTICK_SPANS_MAX = 10
TABLE_CELL_MAX_CHARS = 220
DENSE_SECTION_MIN_DOC_LINES = 120
DENSE_SECTION_MAX_LINES = 50
BACKTICK_PLAIN_NUM = re.compile(
    r"^`\s*\d+(?:[.,–-]\d+)*\s*"
    r"(?:%|ms|µs|us|ns|s|h|min|KiB|MiB|GiB|TiB|KB|MB|GB|TB|B|核|台|个|行|次/h|Gbps|Mbps|QPS|RPS|lps|lines/s|pps|×|x)"
    r"(?:\s*/\s*\d+(?:[.,–-]\d+)*\s*\S+)?\s*`$"
)
ENUM_ADJACENT_CODE = re.compile(r"`[^`\n]+`\s*[、,/]")


def visible_text(line: str) -> str:
    text = MD_LINK.sub(r"\1", line)
    text = text.replace("**", "").replace("`", "")
    return text.strip()


def split_table_cells(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    cells: list[str] = []
    buf: list[str] = []
    in_code = False
    i = 0
    while i < len(stripped):
        ch = stripped[i]
        if ch == "\\" and i + 1 < len(stripped) and stripped[i + 1] == "|":
            buf.append("|")
            i += 2
            continue
        if ch == "`":
            in_code = not in_code
            buf.append(ch)
        elif ch == "|" and not in_code:
            cells.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
        i += 1
    cells.append("".join(buf).strip())
    return cells


def lint(name: str, text: str) -> int:
    hits = 0
    lines = text.splitlines()
    has_visuals = any(MD_IMAGE_OR_DIAGRAM.search(ln) for ln in lines)
    check_section_density = has_visuals and len(lines) >= DENSE_SECTION_MIN_DOC_LINES

    in_fence = False
    in_details = False
    seen_h1 = False
    seen_h2 = False
    ref_heading_level: int | None = None

    # Track leaf sections for dense-section-no-diagram
    sec_title: str | None = None
    sec_start_line = 0
    sec_level = 0
    sec_nonempty_lines = 0
    sec_has_visual = False
    sec_has_child = False
    sec_in_ref = False

    def flush_section() -> None:
        nonlocal hits
        if (
            check_section_density
            and sec_title is not None
            and not sec_in_ref
            and not sec_has_child
            and not sec_has_visual
            and sec_nonempty_lines >= DENSE_SECTION_MAX_LINES
        ):
            print(
                f"{name}:{sec_start_line}: dense-section-no-diagram: "
                f"{sec_title[:50]} ({sec_nonempty_lines} non-empty lines, 0 diagrams; "
                "add a single-concept diagram or split/collapse detail)"
            )
            hits += 1

    for lineno, line in enumerate(lines, 1):
        if FENCE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue

        stripped = line.strip()
        if "<details" in stripped.lower():
            in_details = True
            continue
        if "</details>" in stripped.lower():
            in_details = False
            continue

        if hm := HEADING.match(line):
            level = len(hm.group(1))
            title = hm.group(2).strip()
            if level == 1:
                seen_h1 = True
            elif level >= 2:
                seen_h2 = True

            if level in (2, 3):
                if sec_title is not None:
                    if level > sec_level:
                        sec_has_child = True
                    flush_section()
                sec_title = title
                sec_start_line = lineno
                sec_level = level
                sec_nonempty_lines = 0
                sec_has_visual = False
                sec_has_child = False

            if REF_HEADING.match(title):
                ref_heading_level = level
            elif ref_heading_level is not None and level <= ref_heading_level:
                ref_heading_level = None

            if level in (2, 3):
                sec_in_ref = ref_heading_level is not None
            continue

        if MD_IMAGE_OR_DIAGRAM.search(stripped):
            sec_has_visual = True
        elif sec_title is not None and not in_details and stripped and stripped != "---":
            sec_nonempty_lines += 1

        prose = INLINE_CODE.sub(lambda m: " " * len(m.group()), line)
        for rule, pattern, hint in RULES:
            for m in pattern.finditer(prose):
                print(f"{name}:{lineno}: {rule}: {m.group().strip()[:60]} ({hint})")
                hits += 1

        if ref_heading_level is None and not REVIEW_PATH_LINE.match(line):
            cleaned = MD_LINK_URL.sub("]()", line)
            for m in INLINE_SOURCE_LINE.finditer(cleaned):
                print(
                    f"{name}:{lineno}: inline-source-line: {m.group()[:60]} "
                    "(move source line citations to References or appendix)"
                )
                hits += 1

        # Structural readability checks (outside references, code fences, and <details> drawers)
        if ref_heading_level is not None or in_details or not stripped:
            continue

        is_table_row = stripped.startswith("|") and "|" in stripped[1:]

        # 1. Opening conclusion wall (unbulleted dense paragraph before first ## heading; skip Archify explainers)
        if seen_h1 and not seen_h2 and not is_table_row and not name.endswith(".archify.md"):
            candidate = stripped.lstrip(">").strip()
            if candidate and not LIST_OR_STRUCT_START.match(candidate):
                vis = visible_text(candidate)
                if len(vis) > OPENING_WALL_MAX_CHARS:
                    print(
                        f"{name}:{lineno}: opening-wall: {vis[:60]}... "
                        f"({len(vis)} chars > {OPENING_WALL_MAX_CHARS}; break into 2-4 short bullets)"
                    )
                    hits += 1

        # 2. Nested parentheses in prose (skip tables and italic figure captions)
        if not is_table_row and not FIGURE_CAPTION.match(stripped) and not stripped.startswith("@"):
            no_links = MD_LINK.sub(r"\1", line)
            no_code = INLINE_CODE.sub("CODE", no_links)
            if m := NESTED_PARENS.search(no_code):
                print(
                    f"{name}:{lineno}: nested-parens: {m.group()[:60]} "
                    "(flatten nested parentheses into separate clauses or a glossary)"
                )
                hits += 1

        # 3. Backtick zebra-striping on ordinary prose lines
        if not is_table_row and not stripped.startswith("@"):
            spans = INLINE_CODE.findall(line)
            num_spans = [sp for sp in spans if BACKTICK_PLAIN_NUM.match(sp)]
            if len(num_spans) >= 2:
                print(
                    f"{name}:{lineno}: backtick-number-noise: {', '.join(num_spans[:4])} "
                    "(drop inline backticks on plain numbers and units)"
                )
                hits += 1
            elif len(spans) >= BACKTICK_SPANS_MAX:
                enum_count = len(ENUM_ADJACENT_CODE.findall(line))
                if enum_count < len(spans) // 2:
                    print(
                        f"{name}:{lineno}: backtick-density: {len(spans)} inline code spans on one line "
                        "(reserve backticks for literal paths, fields, APIs, and code)"
                    )
                    hits += 1

        # 4. Bloated table cells (skip separator rows and Archify directive rows)
        if is_table_row and not TABLE_SEP.match(stripped) and not stripped.startswith("| a"):
            for cell in split_table_cells(stripped):
                vis = visible_text(cell)
                if len(vis) > TABLE_CELL_MAX_CHARS:
                    print(
                        f"{name}:{lineno}: bloated-table-cell: {vis[:50]}... "
                        f"({len(vis)} chars > {TABLE_CELL_MAX_CHARS}; trim cell or move detail into sub-bullets)"
                    )
                    hits += 1
                elif len(CIRCLED_ENUM.findall(vis)) >= 3:
                    print(
                        f"{name}:{lineno}: bloated-table-cell: {vis[:50]}... "
                        "(3+ circled items jammed in one table cell; split into rows or bullets)"
                    )
                    hits += 1

    flush_section()
    return hits


def main() -> int:
    paths = sys.argv[1:]
    if any(p in ("-h", "--help") for p in paths):
        print(__doc__.strip())
        return 0
    try:
        if not paths:
            sources = [("<stdin>", sys.stdin.read())]
        else:
            stdin_text: str | None = None
            sources = []
            for p in paths:
                if p == "-":
                    if stdin_text is None:
                        stdin_text = sys.stdin.read()
                    sources.append(("<stdin>", stdin_text))
                else:
                    sources.append((p, Path(p).read_text()))
    except OSError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    return 1 if sum(lint(name, text) for name, text in sources) else 0


if __name__ == "__main__":
    sys.exit(main())
