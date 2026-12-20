#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# ///
"""Sync vendored upstream skill packs listed in sources.json into ~/.agents/vendor/.

Tracked in dotfiles: sources.json, upstream.lock.json, sync.py.
Generated locally (not committed to dotfiles): <pack>/references/<skill>/,
<pack>/.synced-commit.

Each upstream skill's SKILL.md is copied as INSTRUCTIONS.md under
<pack>/references/<skill>/ so harnesses never auto-register vendored packs as
top-level skills. Add a new author/pack by appending one entry to sources.json.

Discovery modes per pack entry (set exactly one):
  - "manifest": path to JSON with a "skills" array (e.g. .claude-plugin/plugin.json)
  - "skillsDir": directory whose immediate child folders containing SKILL.md are synced
  - "skills": explicit list of skill folder paths in the repo

Usage:
  uv run sync.py                sync all packs to latest upstream and update upstream.lock.json
  uv run sync.py --locked       sync local packs to exact commits pinned in upstream.lock.json
  uv run sync.py --check        exit 1 if any pack's upstream moved past upstream.lock.json

Exit codes: 0 ok, 1 upstream ahead (--check), 3 error.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SOURCES = ROOT / "sources.json"
LOCK = ROOT / "upstream.lock.json"
ENTRY = "INSTRUCTIONS.md"
SYNCED_MARKER = ".synced-commit"
SKIP_FILES = {"AGENTS.md", "CLAUDE.md", ".DS_Store"}
LICENSE_NAMES = ("LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING")


class SyncError(Exception):
    pass


def git(*args: str, cwd: Path | None = None) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, check=True, capture_output=True, text=True
    ).stdout.strip()


def read_json(path: Path) -> dict:
    return json.loads(path.read_text()) if path.exists() else {}


def remote_commit(repo: str, ref: str) -> str:
    out = git("ls-remote", repo, ref)
    if not out:
        raise SyncError(f"cannot resolve {ref!r} in {repo}")
    return out.splitlines()[0].split()[0]


def discover_skills(repo_dir: Path, pack: dict) -> list[tuple[str, Path]]:
    mode_keys = [k for k in ("manifest", "skillsDir", "skills") if k in pack]
    if len(mode_keys) != 1:
        raise SyncError(f"pack {pack['name']!r} must set exactly one of manifest/skillsDir/skills")

    folders: list[Path] = []
    if "manifest" in pack:
        manifest_path = repo_dir / pack["manifest"]
        if not manifest_path.is_file():
            raise SyncError(f"manifest not found: {pack['manifest']}")
        data = json.loads(manifest_path.read_text())
        for rel in data.get("skills", []):
            folders.append((repo_dir / rel).resolve())
    elif "skillsDir" in pack:
        base = (repo_dir / pack["skillsDir"]).resolve()
        if not base.is_dir():
            raise SyncError(f"skillsDir not found: {pack['skillsDir']}")
        for child in sorted(base.iterdir()):
            if child.is_dir() and not child.name.startswith(".") and (child / "SKILL.md").is_file():
                folders.append(child)
    else:
        for rel in pack["skills"]:
            folders.append((repo_dir / rel).resolve())

    result: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for folder in folders:
        if not (folder / "SKILL.md").is_file():
            raise SyncError(f"missing SKILL.md in {folder}")
        name = folder.name
        if name in seen:
            raise SyncError(f"duplicate skill name {name!r} in pack {pack['name']!r}")
        seen.add(name)
        result.append((name, folder))
    return result


def copy_skill(src: Path, dst: Path, repo_root: Path) -> None:
    dst.mkdir(parents=True, exist_ok=True)
    for root, dirs, files in os.walk(src):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "__pycache__")
        rel_root = Path(root).relative_to(src)
        for fname in sorted(files):
            if fname.startswith(".") or fname in SKIP_FILES:
                continue
            src_file = Path(root) / fname
            out_name = ENTRY if (rel_root == Path(".") and fname == "SKILL.md") else fname
            out_file = dst / rel_root / out_name
            out_file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_file, out_file)

    if not any((dst / lic).exists() for lic in LICENSE_NAMES):
        cur = src
        while True:
            found = next((cur / lic for lic in LICENSE_NAMES if (cur / lic).is_file()), None)
            if found:
                shutil.copy2(found, dst / "LICENSE")
                break
            if cur == repo_root or cur.parent == cur:
                break
            cur = cur.parent


def clone_at(repo: str, target_ref: str, repo_dir: Path, is_commit: bool = False) -> None:
    if is_commit:
        repo_dir.mkdir(parents=True, exist_ok=True)
        git("init", "-q", cwd=repo_dir)
        git("remote", "add", "origin", repo, cwd=repo_dir)
        git("fetch", "--depth", "1", "origin", target_ref, cwd=repo_dir)
        git("checkout", "-q", "FETCH_HEAD", cwd=repo_dir)
        return

    git("clone", "--depth", "1", repo, str(repo_dir))
    if target_ref != "HEAD":
        git("fetch", "--depth", "1", "origin", target_ref, cwd=repo_dir)
        git("checkout", "-q", "FETCH_HEAD", cwd=repo_dir)


def sync_pack(pack: dict, prev_lock: dict | None, locked: bool = False) -> dict:
    name = pack["name"]
    repo = pack["repo"]
    ref = pack.get("ref", "HEAD")
    pack_dir = ROOT / name
    refs_dir = pack_dir / "references"
    marker = pack_dir / SYNCED_MARKER

    target_commit = (prev_lock or {}).get("commit") if locked else None
    if locked:
        if not target_commit:
            raise SyncError(f"pack {name!r} has no pinned commit in {LOCK}")
        if marker.is_file() and marker.read_text().strip() == target_commit and refs_dir.is_dir():
            print(f"[{name}] locked commit already synced ({target_commit[:10]})")
            return prev_lock  # type: ignore[return-value]

    with tempfile.TemporaryDirectory(prefix=f"vendor-{name}-") as tmp:
        repo_dir = (Path(tmp) / "repo").resolve()
        if target_commit:
            clone_at(repo, target_commit, repo_dir, is_commit=True)
        else:
            clone_at(repo, ref, repo_dir, is_commit=False)

        commit = git("rev-parse", "HEAD", cwd=repo_dir)
        committed_at = git("show", "-s", "--format=%cI", "HEAD", cwd=repo_dir)
        skills = discover_skills(repo_dir, pack)

        if refs_dir.exists():
            shutil.rmtree(refs_dir)
        refs_dir.mkdir(parents=True, exist_ok=True)

        skill_entries = []
        for skill_name, skill_src in skills:
            copy_skill(skill_src, refs_dir / skill_name, repo_dir)
            rel = skill_src.relative_to(repo_dir).as_posix()
            skill_entries.append({"name": skill_name, "path": rel})

        marker.write_text(commit + "\n")

        prev_commit = (prev_lock or {}).get("commit", "<none>")
        prev_names = {s["name"] for s in (prev_lock or {}).get("skills", [])}
        curr_names = {s["name"] for s in skill_entries}
        added = sorted(curr_names - prev_names)
        removed = sorted(prev_names - curr_names)

        mode_tag = "locked " if locked else ""
        print(f"[{name}] {mode_tag}{prev_commit[:10]} -> {commit[:10]} ({len(skill_entries)} skills)")
        if added:
            print(f"  + added ({len(added)}): {', '.join(added[:10])}{' ...' if len(added) > 10 else ''}")
        if removed:
            print(f"  - removed ({len(removed)}): {', '.join(removed[:10])}{' ...' if len(removed) > 10 else ''}")

        return {
            "name": name,
            "repo": repo,
            "ref": ref,
            "commit": commit,
            "committed_at": committed_at,
            "skills": skill_entries,
        }


def check_packs(packs: list[dict], lock_by_name: dict[str, dict]) -> int:
    ahead = False
    for pack in packs:
        name = pack["name"]
        ref = pack.get("ref", "HEAD")
        locked = (lock_by_name.get(name) or {}).get("commit")
        latest = remote_commit(pack["repo"], ref)
        if locked != latest:
            print(f"[{name}] OUT OF DATE: locked={(locked or '<none>')[:10]} remote={latest[:10]}")
            ahead = True
        else:
            print(f"[{name}] up to date ({latest[:10]})")
    return 1 if ahead else 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync vendored upstream skill packs.")
    parser.add_argument("--check", action="store_true", help="Check if any upstream moved past lock.")
    parser.add_argument("--locked", action="store_true", help="Sync local directories to exact commits in upstream.lock.json.")
    parser.add_argument("--pack", help="Sync or check only the named pack.")
    args = parser.parse_args()

    if args.check and args.locked:
        raise SyncError("--check and --locked are mutually exclusive")
    if not SOURCES.is_file():
        raise SyncError(f"missing {SOURCES}")
    cfg = read_json(SOURCES)
    packs = cfg.get("packs", [])
    if args.pack:
        packs = [p for p in packs if p["name"] == args.pack]
        if not packs:
            raise SyncError(f"unknown pack: {args.pack}")

    lock_data = read_json(LOCK)
    lock_by_name = {p["name"]: p for p in lock_data.get("packs", [])}

    if args.check:
        return check_packs(packs, lock_by_name)

    for pack in packs:
        lock_by_name[pack["name"]] = sync_pack(pack, lock_by_name.get(pack["name"]), locked=args.locked)

    if not args.locked:
        ordered = [lock_by_name[p["name"]] for p in cfg.get("packs", []) if p["name"] in lock_by_name]
        LOCK.write_text(json.dumps({"packs": ordered}, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (SyncError, subprocess.CalledProcessError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(3)
