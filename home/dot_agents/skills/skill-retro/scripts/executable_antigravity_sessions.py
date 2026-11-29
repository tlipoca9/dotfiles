#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
"""Digest Antigravity sessions active in a time window, for skill-retro.

Reads ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl
and joins optional Paseo agent metadata from ~/.paseo/agents/*/*.json for cwd,
Paseo agent ID, archived status, and ephemeral [lumen-btw] parent linkage.

Writes one Markdown digest per session to <out>/antigravity/<id>.md and an index
to <out>/antigravity/index.md, and prints the index.

Usage:
  uv run scripts/antigravity_sessions.py --out DIR [--since 7d] [--until now]
--since/--until take "<n>d", "<n>h", an ISO date, or an ISO datetime.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path

BRAIN = Path.home() / ".gemini" / "antigravity-cli" / "brain"
PASEO_AGENTS = Path.home() / ".paseo" / "agents"
SKILLS = Path.home() / ".agents" / "skills"
SKILL_PATH = re.compile(
    r"(?:~|" + re.escape(str(Path.home())) + r")/\.agents/skills/([\w.-]+)(?:/references/([\w.-]+))?"
)
PASEO_SYSTEM_RE = re.compile(r"^\s*<paseo-system\b([^>]*)>(.*)</paseo-system>\s*$", re.S)
PASEO_KIND_RE = re.compile(r'\bkind="([^"]+)"')
HISTORY_TAG_RE = re.compile(r"<(/?)chat-history-summary>")
META_BLOCK_RE = re.compile(
    r"<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>.*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>",
    re.S,
)
BTW_CONTEXT_RE = re.compile(
    r"<(?:main_session_context|main_session_updates|main_agent_currently_running)>.*?"
    r"</(?:main_session_context|main_session_updates|main_agent_currently_running)>",
    re.S,
)
SIDE_QUESTION_TAG_RE = re.compile(r"</?side_question>")
USER_REQ_TAG_RE = re.compile(r"</?USER_REQUEST>")
EXIT_CODE_RE = re.compile(
    r"^(?:Created At:[^\n]*\nCompleted At:[^\n]*\n)+Command exited with code (\d+)\.",
    re.M,
)
SUBAGENT_CID_RE = re.compile(r'"conversationId"\s*:\s*"([0-9a-f-]{36})"')
WORKSPACE_URI_RE = re.compile(r"Active Workspaces:\s*\n\s*-\s*(\S+)")
CWD_FALLBACK_RE = re.compile(r"(?:cwd|Source directory):\s*(/\S+)")
USER_LIMIT, AGENT_LIMIT, CMD_LIMIT, OUTPUT_LIMIT = 4000, 400, 200, 400


def parse_time(value: str) -> datetime:
    now = datetime.now().astimezone()
    if value == "now":
        return now
    if m := re.fullmatch(r"(\d+)([dh])", value):
        n = int(m[1])
        return now - (timedelta(days=n) if m[2] == "d" else timedelta(hours=n))
    t = datetime.fromisoformat(value)
    return t if t.tzinfo else t.astimezone()


def clip(text: str, limit: int) -> str:
    text = text.strip()
    return text if len(text) <= limit else text[:limit] + f" …[+{len(text) - limit} chars]"


def split_history(text: str) -> tuple[int, str]:
    """Strip leading <chat-history-summary> blocks (including nested ones)."""
    omitted = 0
    rest = text.lstrip()
    while rest.startswith("<chat-history-summary>"):
        depth = 0
        end_pos = -1
        for m in HISTORY_TAG_RE.finditer(rest):
            if m.group(1) == "":
                depth += 1
            else:
                depth -= 1
                if depth == 0:
                    end_pos = m.end()
                    break
        if end_pos == -1:
            last_close = rest.rfind("</chat-history-summary>")
            if last_close == -1:
                break
            end_pos = last_close + len("</chat-history-summary>")
        omitted += end_pos
        rest = rest[end_pos:].lstrip()
    return omitted, rest


def unwrap_paseo(text: str) -> tuple[str | None, str]:
    m = PASEO_SYSTEM_RE.match(text)
    if not m:
        return None, text
    km = PASEO_KIND_RE.search(m.group(1))
    return (km.group(1) if km else "unknown"), m.group(2).strip()


def skill_refs(text: str, into: set[str]) -> None:
    """Collect user-level skills and sub-skills referenced in the text."""
    for m in SKILL_PATH.finditer(text):
        if not (SKILLS / m[1]).is_dir():
            into.add(f"{m[1]} (not installed)")
        elif m[2] and (SKILLS / m[1] / "references" / m[2]).is_dir():
            into.add(f"{m[1]}/{m[2]}")
        else:
            into.add(m[1])


def _extract_ag_session_id(agent: dict) -> str:
    persistence = agent.get("persistence") or {}
    meta = persistence.get("metadata") or {}
    plugin_data = (meta.get("pluginProviderPersistence") or {}).get("data") or {}
    if sid := plugin_data.get("sessionId"):
        return str(sid)
    for container in (persistence, agent.get("runtimeInfo") or {}):
        raw = container.get("sessionId")
        if isinstance(raw, str):
            if raw.startswith("plugin:"):
                try:
                    parsed = json.loads(raw[len("plugin:") :])
                    sid = (parsed.get("data") or {}).get("sessionId")
                    if sid:
                        return str(sid)
                except json.JSONDecodeError:
                    pass
            elif re.fullmatch(r"[0-9a-f-]{36}", raw):
                return raw
    return ""


def load_paseo_metadata() -> tuple[dict[str, dict], dict[str, str]]:
    """Return ({ag_session_id: agent_meta}, {paseo_agent_id: ag_session_id})."""
    by_session: dict[str, dict] = {}
    paseo_to_session: dict[str, str] = {}
    if not PASEO_AGENTS.is_dir():
        return by_session, paseo_to_session
    for path in PASEO_AGENTS.glob("*/*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict) or data.get("provider") != "antigravity":
            continue
        sid = _extract_ag_session_id(data)
        if not sid:
            continue
        paseo_id = str(data.get("id") or "")
        labels = data.get("labels") if isinstance(data.get("labels"), dict) else {}
        by_session[sid] = {
            "paseo_id": paseo_id,
            "cwd": str(data.get("cwd") or ""),
            "title": str(data.get("title") or ""),
            "labels": labels,
            "archived": bool(data.get("archivedAt")),
        }
        if paseo_id:
            paseo_to_session[paseo_id] = sid
    return by_session, paseo_to_session


def _unquote_arg(val: object) -> str:
    s = str(val or "")
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            decoded = json.loads(s)
            if isinstance(decoded, str):
                return decoded
        except json.JSONDecodeError:
            pass
    return s


def tool_line(tc: dict, skills: set[str]) -> str:
    name = str(tc.get("name") or tc.get("tool_name") or "?")
    args = tc.get("arguments") or tc.get("args") or {}
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except json.JSONDecodeError:
            args = {"raw": args}
    if not isinstance(args, dict):
        args = {"raw": str(args)}

    for key in ("Path", "CommandLine", "ScriptPath", "Script", "Prompt"):
        val = args.get(key)
        if isinstance(val, str):
            skill_refs(_unquote_arg(val), skills)

    if name == "run_command":
        cmd = _unquote_arg(args.get("CommandLine")).replace("\n", " ")
        return f"- `$ {clip(cmd, CMD_LIMIT)}`"
    if name == "call_mcp_tool":
        target = f"{_unquote_arg(args.get('ServerName') or '?')}.{_unquote_arg(args.get('ToolName') or '?')}"
        return f"- mcp {target}"
    raw_target = (
        args.get("Path")
        or args.get("url")
        or args.get("query")
        or args.get("Role")
        or args.get("toolSummary")
        or args.get("Description")
        or args.get("agentId")
        or args.get("Action")
        or ""
    )
    target = _unquote_arg(raw_target).replace("\n", " ")
    return f"- {clip(f'{name}: {target}', CMD_LIMIT)}"


class Session:
    def __init__(self, cid: str, path: Path, paseo_meta: dict | None):
        self.id = cid
        self.path = path
        self.paseo_id = (paseo_meta or {}).get("paseo_id", "")
        self.archived = bool((paseo_meta or {}).get("archived", False))
        self.labels: dict = (paseo_meta or {}).get("labels") or {}
        self.cwd = (paseo_meta or {}).get("cwd", "")
        self.parent = ""
        self.is_btw = bool(self.labels.get("lumenBtw"))
        self.btw_main_paseo = str(self.labels.get("lumenMainAgent") or "")
        self.has_user_input = False
        self.starts_with_system = False
        self.first: datetime | None = None
        self.last: datetime | None = None
        self.entries: list[str] = []
        self.skills: set[str] = set()
        self.user_messages = 0
        self.interrupts = 0
        self.failures = 0
        self.first_user = ""
        self.first_fallback = ""
        self.spawned_subagents: list[str] = []

    def stamp(self, ts: str | None) -> None:
        if not ts:
            return
        try:
            t = datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone()
        except ValueError:
            return
        self.first = min(self.first or t, t)
        self.last = max(self.last or t, t)

    def interrupt(self, line: str) -> None:
        self.interrupts += 1
        self.entries.append(f"- ⚠ {line}")

    def failure(self, line: str) -> None:
        self.failures += 1
        self.entries.append(f"- ✗ {line}")


def _clean_user_input(raw: str) -> tuple[int, int, str]:
    """Strip wrappers and metadata, returning (history_omitted, btw_omitted, body)."""
    text = META_BLOCK_RE.sub("", raw)
    text = USER_REQ_TAG_RE.sub("", text).strip()
    btw_omitted = 0
    for m in BTW_CONTEXT_RE.finditer(text):
        btw_omitted += len(m.group(0))
    if btw_omitted:
        text = BTW_CONTEXT_RE.sub("", text).strip()
    text = SIDE_QUESTION_TAG_RE.sub("", text).strip()
    hist_omitted, text = split_history(text)
    if text.startswith("<chat-history-summary>") and "<truncated " in text:
        # Compact transcript truncated away the closing </chat-history-summary> tag;
        # keep the user's tail after the truncation marker.
        m = re.search(r"<truncated \d+ bytes>\s*", text)
        if m:
            hist_omitted += m.end()
            text = text[m.end() :].strip()
    return hist_omitted, btw_omitted, text.strip()


def load(cid: str, path: Path, paseo_meta: dict | None) -> Session:
    s = Session(cid, path, paseo_meta)
    first_record = True
    pending_subagent_call = False
    with path.open(encoding="utf-8", errors="replace") as f:
        for raw in f:
            try:
                o = json.loads(raw)
            except json.JSONDecodeError:
                continue
            s.stamp(o.get("created_at"))
            rtype = o.get("type", "")
            status = o.get("status", "")
            content = str(o.get("content") or "")

            if first_record:
                first_record = False
                if rtype == "SYSTEM_MESSAGE":
                    s.starts_with_system = True

            if not s.cwd and content:
                if m := WORKSPACE_URI_RE.search(content):
                    s.cwd = m.group(1)
                elif m := CWD_FALLBACK_RE.search(content):
                    s.cwd = m.group(1)

            if rtype == "USER_INPUT":
                s.has_user_input = True
                hist_omitted, btw_omitted, body = _clean_user_input(content)
                paseo_kind, body = unwrap_paseo(body)
                if paseo_kind is not None and paseo_kind != "user-message":
                    speaker = f"Paseo {paseo_kind}"
                    is_human = False
                else:
                    speaker = "User (btw)" if s.is_btw else "User"
                    is_human = True

                if is_human:
                    skill_refs(body, s.skills)
                when = ""
                if ts := o.get("created_at"):
                    try:
                        when = datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().strftime("%m-%d %H:%M")
                    except ValueError:
                        pass
                parts = []
                if hist_omitted:
                    parts.append(f"[inherited history: {hist_omitted} chars omitted]")
                if btw_omitted:
                    parts.append(f"[btw main-session context: {btw_omitted} chars omitted]")
                if body:
                    parts.append(clip(body, USER_LIMIT))
                quoted = ("\n".join(parts) or "(empty)").replace("\n", "\n> ")
                if is_human:
                    s.user_messages += 1
                    if not s.first_user and body:
                        s.first_user = clip(body.replace("\n", " "), 120)
                elif not s.first_fallback and body:
                    prefix = f"[{speaker}] " if paseo_kind else ""
                    s.first_fallback = clip((prefix + body).replace("\n", " "), 120)
                s.entries.append(f"\n**{speaker}** {when}\n> {quoted}\n")

            elif rtype == "PLANNER_RESPONSE":
                tcs = o.get("tool_calls") or []
                pending_subagent_call = False
                for tc in tcs:
                    if isinstance(tc, dict):
                        tname = tc.get("name") or tc.get("tool_name") or ""
                        if tname == "invoke_subagent":
                            pending_subagent_call = True
                        s.entries.append(tool_line(tc, s.skills))
                text = content.strip()
                if status == "ERROR" or "Prohibited Use policy" in text or "The prompt could not be submitted" in text:
                    s.interrupt(clip(text or f"planner error ({status})", OUTPUT_LIMIT))
                elif text:
                    s.entries.append(f"- agent: {clip(text, AGENT_LIMIT)}")

            elif rtype == "GENERIC":
                if pending_subagent_call:
                    for child_cid in SUBAGENT_CID_RE.findall(content):
                        if child_cid != cid:
                            s.spawned_subagents.append(child_cid)
                            s.entries.append(f"- subagent started: {child_cid}")
                if status == "ERROR":
                    tail = content.strip()[-OUTPUT_LIMIT:].replace("\n", " ")
                    s.failure(f"tool error: {tail}")
                elif m := EXIT_CODE_RE.search(content):
                    code = int(m.group(1))
                    if code != 0:
                        tail = content.strip()[-OUTPUT_LIMIT:].replace("\n", " ")
                        s.failure(f"command exit {code}: {tail}")

            elif rtype == "SYSTEM_MESSAGE":
                if "user force cancellation" in content or "turn aborted" in content.lower():
                    s.interrupt("cancelled by user")
                elif s.starts_with_system and not s.first_fallback:
                    cleaned = re.sub(r"</?SYSTEM_MESSAGE>", "", content).strip()
                    first_line = next(
                        (
                            ln.strip()
                            for ln in cleaned.splitlines()
                            if ln.strip() and not ln.strip().startswith("The following is a")
                        ),
                        "",
                    )
                    if first_line:
                        s.first_fallback = clip(first_line, 120)
    return s


def fmt(t: datetime | None) -> str:
    return t.strftime("%Y-%m-%d %H:%M") if t else "?"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--since", default="7d", type=parse_time)
    ap.add_argument("--until", default="now", type=parse_time)
    args = ap.parse_args()
    since, until = args.since, args.until

    paseo_by_sid, paseo_to_sid = load_paseo_metadata()
    sessions: list[Session] = []
    if BRAIN.is_dir():
        for path in BRAIN.glob("*/.system_generated/logs/transcript.jsonl"):
            try:
                if datetime.fromtimestamp(path.stat().st_mtime).astimezone() < since:
                    continue
            except OSError:
                continue
            cid = path.parents[2].name
            s = load(cid, path, paseo_by_sid.get(cid))
            if not (s.last and s.first and s.last >= since and s.first <= until):
                continue
            sessions.append(s)

    # Link subagents discovered via invoke_subagent results.
    by_id = {s.id: s for s in sessions}
    parent_by_child: dict[str, str] = {}
    for s in sessions:
        for child_cid in s.spawned_subagents:
            parent_by_child[child_cid] = s.id
    for s in sessions:
        if s.id in parent_by_child:
            s.parent = parent_by_child[s.id]
        elif s.is_btw and s.btw_main_paseo:
            s.parent = paseo_to_sid.get(s.btw_main_paseo, s.btw_main_paseo)
        if not s.cwd and s.parent and s.parent in by_id:
            s.cwd = by_id[s.parent].cwd

    sessions.sort(key=lambda s: s.first or datetime.min.astimezone())

    out = args.out / "antigravity"
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    for s in sessions:
        digest = out / f"{s.id}.md"
        if s.is_btw:
            kind_short = "btw"
            kind_long = f"btw of {s.parent}" if s.parent else "btw"
        elif s.parent or (s.starts_with_system and not s.has_user_input):
            kind_short = "sub"
            kind_long = f"subagent of {s.parent}" if s.parent else "subagent"
        else:
            kind_short = "root"
            kind_long = "root"

        header = [f"# Antigravity session {s.id}", "", f"- source: {s.path}"]
        if s.paseo_id:
            arch = " (archived)" if s.archived else ""
            header.append(f"- paseo agent: {s.paseo_id}{arch}")
        header.extend(
            [
                f"- cwd: {s.cwd}",
                f"- kind: {kind_long}",
                f"- active: {fmt(s.first)} – {fmt(s.last)}",
                f"- user-level skills referenced: {', '.join(sorted(s.skills)) or 'none'}",
            ]
        )
        digest.write_text("\n".join(header) + "\n\n" + "\n".join(s.entries) + "\n", encoding="utf-8")
        first_user = s.first_user or s.first_fallback
        rows.append(
            f"| {digest} | {kind_short} | {s.cwd} | {fmt(s.first)} | {fmt(s.last)} "
            f"| {s.user_messages} | {s.interrupts} | {s.failures} | {', '.join(sorted(s.skills))} | {first_user.replace('|', '/')} |"
        )

    index = (
        f"# Antigravity sessions {fmt(since)} – {fmt(until)}: {len(sessions)}\n\n"
        "| digest | kind | cwd | start | end | user msgs | interrupts | failed calls | skills | first user message |\n"
        "|---|---|---|---|---|---|---|---|---|---|\n" + "\n".join(rows) + "\n"
    )
    (out / "index.md").write_text(index, encoding="utf-8")
    sys.stdout.write(index)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
