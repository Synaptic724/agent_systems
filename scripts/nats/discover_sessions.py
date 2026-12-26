#!/usr/bin/env python3
"""Fast local session discovery and transcript reader for Antigravity (agy) and Claude Code.

Pure standard-library module. Uses bounded tail-reads on large Claude JSONL files
so discovery across dozens of multi-hundred-MB sessions stays sub-second.
"""

from __future__ import annotations

import argparse
import concurrent.futures
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
from typing import Any, Optional

_TRANSCRIPT_CACHE_LOCK = threading.Lock()
_TRANSCRIPT_CACHE: dict[tuple[str, int, int, int], list[dict[str, Any]]] = {}
_CONTEXT_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}
_CLAUDE_PATH_CACHE: dict[str, Path] = {}
_CLAUDE_META_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}
_EXE_CACHE_LOCK = threading.Lock()
_EXE_CACHE: dict[str, tuple[float, Optional[str]]] = {}

VERSION_SPLIT_RE = re.compile(r"(\d+)")


def _version_sort_key(path: Path) -> tuple[object, ...]:
    parts = VERSION_SPLIT_RE.split(path.parent.parent.name)
    return tuple(int(p) if p.isdigit() else p for p in parts)


def find_agy_exe() -> Optional[str]:
    """Locate ``agy.exe`` from PATH or default LocalAppData installation (TTL-cached)."""
    now = time.monotonic()
    with _EXE_CACHE_LOCK:
        hit = _EXE_CACHE.get("agy")
        if hit is not None and (now - hit[0]) < (60.0 if hit[1] else 10.0):
            return hit[1]
    found = shutil.which("agy")
    if not found:
        candidate = Path(os.environ.get("LOCALAPPDATA", "")) / "agy" / "bin" / "agy.exe"
        found = str(candidate) if candidate.exists() else None
    with _EXE_CACHE_LOCK:
        _EXE_CACHE["agy"] = (now, found)
    return found


def find_claude_exe() -> Optional[str]:
    """Locate standalone ``claude`` or newest bundled Claude Desktop ``claude.exe`` (TTL-cached)."""
    now = time.monotonic()
    with _EXE_CACHE_LOCK:
        hit = _EXE_CACHE.get("claude")
        if hit is not None and (now - hit[0]) < (60.0 if hit[1] else 10.0):
            return hit[1]
    found = shutil.which("claude")
    if not found:
        base = Path(os.environ.get("APPDATA", "")) / "Claude" / "claude-code"
        if base.exists():
            candidates = list(base.glob("*/*/claude.exe"))
            if not candidates:
                candidates = list(base.glob("*/claude.exe"))
            if candidates:
                candidates.sort(key=_version_sort_key, reverse=True)
                found = str(candidates[0])
    with _EXE_CACHE_LOCK:
        _EXE_CACHE["claude"] = (now, found)
    return found


def _read_head_and_tail_lines(path: Path, head_bytes: int = 16384, tail_bytes: int = 98304) -> tuple[list[str], list[str]]:
    size = path.stat().st_size
    with path.open("rb") as fh:
        head_raw = fh.read(min(size, head_bytes))
        head_lines = head_raw.decode("utf-8", errors="replace").splitlines()
        if size <= tail_bytes:
            return head_lines, head_lines
        fh.seek(max(0, size - tail_bytes))
        tail_raw = fh.read(tail_bytes)
        tail_lines = tail_raw.decode("utf-8", errors="replace").splitlines()
        # First line after mid-file seek is usually partial
        if len(tail_lines) > 1:
            tail_lines = tail_lines[1:]
        return head_lines, tail_lines


def _read_matching_tail_lines(
    path: Path,
    markers: tuple[bytes, ...],
    *,
    exclude_markers: tuple[bytes, ...] = (),
    want_lines: int = 400,
    max_scan_bytes: int = 96 * 1024 * 1024,
    chunk_bytes: int = 4 * 1024 * 1024,
) -> list[str]:
    """Scan backwards from EOF in bounded chunks, keeping only lines matching ``markers``.

    Avoids losing conversation turns when large Claude/AGY transcripts contain
    multi-megabyte ``api-request-blob`` or tool-output records at the tail.
    Returns matching lines in chronological order (oldest -> newest).
    """
    size = path.stat().st_size
    if size <= 0:
        return []
    pos = size
    scanned = 0
    leftover = b""
    matched_rev: list[bytes] = []

    with path.open("rb") as fh:
        while pos > 0 and scanned < max_scan_bytes and len(matched_rev) < want_lines:
            read_sz = min(chunk_bytes, pos)
            pos -= read_sz
            scanned += read_sz
            fh.seek(pos)
            buf = fh.read(read_sz) + leftover
            lines = buf.split(b"\n")
            leftover = lines[0] if pos > 0 else b""
            segment = lines[1:] if pos > 0 else lines
            for raw in reversed(segment):
                if not raw:
                    continue
                if exclude_markers and any(ex in raw for ex in exclude_markers):
                    continue
                if any(m in raw for m in markers):
                    matched_rev.append(raw)
                    if len(matched_rev) >= want_lines:
                        break

    matched_rev.reverse()
    return [raw.decode("utf-8", errors="replace") for raw in matched_rev]


def _extract_claude_text(content: Any) -> tuple[str, list[str]]:
    if isinstance(content, str):
        return content.strip(), []
    if not isinstance(content, list):
        return "", []
    texts: list[str] = []
    tools: list[str] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype == "text" and isinstance(block.get("text"), str):
            texts.append(block["text"].strip())
        elif btype == "tool_use" and isinstance(block.get("name"), str):
            tools.append(block["name"])
    return "\n".join(t for t in texts if t), tools


def _infer_cwd_from_claude_slug(slug: str) -> str:
    # e.g. C--Users-Mark-Desktop-MyRepos-agent-systems -> best-effort display fallback
    if len(slug) >= 3 and slug[1:3] == "--":
        return f"{slug[0]}:\\{slug[3:].replace('-', '\\')}"
    return slug


def _parse_claude_session_meta(path: Path) -> dict[str, Any]:
    stat = path.stat()
    head_lines, tail_lines = _read_head_and_tail_lines(path)
    session_id = path.stem
    cwd = ""
    title = ""
    last_prompt = ""
    first_user_text = ""
    git_branch = ""
    preview = ""

    for line in head_lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not cwd and isinstance(obj.get("cwd"), str):
            cwd = obj["cwd"]
        if not git_branch and isinstance(obj.get("gitBranch"), str):
            git_branch = obj["gitBranch"]
        if obj.get("type") == "user" and not first_user_text:
            msg = obj.get("message")
            if isinstance(msg, dict):
                txt, _ = _extract_claude_text(msg.get("content"))
                if txt and not txt.startswith("<"):
                    first_user_text = txt[:140]

    for line in tail_lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        otype = obj.get("type")
        if isinstance(obj.get("relocatedCwd"), str):
            cwd = obj["relocatedCwd"]
        elif isinstance(obj.get("cwd"), str):
            cwd = obj["cwd"]
        if isinstance(obj.get("gitBranch"), str) and obj["gitBranch"]:
            git_branch = obj["gitBranch"]
        if otype == "custom-title" and isinstance(obj.get("customTitle"), str):
            title = obj["customTitle"].strip()
        elif otype == "agent-name" and isinstance(obj.get("agentName"), str) and not title:
            title = obj["agentName"].strip()
        elif otype == "last-prompt" and isinstance(obj.get("lastPrompt"), str):
            last_prompt = obj["lastPrompt"].strip()
        elif otype in ("user", "assistant"):
            msg = obj.get("message")
            if isinstance(msg, dict):
                txt, _ = _extract_claude_text(msg.get("content"))
                if txt and not txt.startswith("<"):
                    preview = txt[:180]

    display_title = title or (last_prompt[:80] if last_prompt else "") or (first_user_text[:80] if first_user_text else "") or session_id[:12]
    return {
        "runtime": "claude",
        "session_id": session_id,
        "title": display_title,
        "cwd": cwd or _infer_cwd_from_claude_slug(path.parent.name),
        "git_branch": git_branch,
        "status": "idle",
        "modified_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
        "size_bytes": stat.st_size,
        "transcript_path": str(path),
        "preview": preview or last_prompt[:180],
    }


def discover_claude_sessions(limit: int = 50) -> list[dict[str, Any]]:
    """Discover local Claude Code sessions sorted newest-first using stat-keyed O(1) meta cache."""
    projects_dir = Path.home() / ".claude" / "projects"
    if not projects_dir.exists():
        return []
    scored: list[tuple[float, int, int, Path]] = []
    for p in projects_dir.glob("*/*.jsonl"):
        if p.stem.startswith("agent-"):
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        scored.append((st.st_mtime, st.st_mtime_ns, st.st_size, p))
    scored.sort(key=lambda item: item[0], reverse=True)
    results: list[dict[str, Any]] = []
    for _mtime, mtime_ns, size, p in scored[: max(1, limit)]:
        sid = p.stem
        ckey = (str(p), mtime_ns, size)
        with _TRANSCRIPT_CACHE_LOCK:
            _CLAUDE_PATH_CACHE[sid] = p
            cached_meta = _CLAUDE_META_CACHE.get(ckey)
        if cached_meta is not None:
            results.append(dict(cached_meta))
            continue
        try:
            meta = _parse_claude_session_meta(p)
        except OSError:
            continue
        with _TRANSCRIPT_CACHE_LOCK:
            if len(_CLAUDE_META_CACHE) >= 256:
                _CLAUDE_META_CACHE.pop(next(iter(_CLAUDE_META_CACHE)))
            _CLAUDE_META_CACHE[ckey] = meta
        results.append(dict(meta))
    return results


def discover_agy_sessions(limit: int = 40) -> list[dict[str, Any]]:
    """Discover local Antigravity conversations via ``agy conversations list``."""
    agy_exe = find_agy_exe()
    sessions: dict[str, dict[str, Any]] = {}
    brain_root = Path.home() / ".gemini" / "antigravity-cli" / "brain"

    if agy_exe:
        try:
            proc = subprocess.run(
                [agy_exe, "conversations", "list", "--limit", str(max(1, limit)), "--sort", "age"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=8,
                check=False,
            )
        except (subprocess.TimeoutExpired, OSError):
            proc = None
        if proc is not None and proc.returncode == 0:
            # Lines look like:
            # bd8c0f3b-...  6.8 MB    2026-12-25 08:07  active  Configure agy remote
            row_re = re.compile(
                r"^([0-9a-fA-F-]{36})\s+([0-9.]+\s+[KMG]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$"
            )
            for line in proc.stdout.splitlines():
                m = row_re.match(line.strip())
                if not m:
                    continue
                cid, _size_str, mod_str, status, title = m.groups()
                transcript = brain_root / cid / ".system_generated" / "logs" / "transcript.jsonl"
                try:
                    mod_iso = datetime.strptime(mod_str, "%Y-%m-%d %H:%M").astimezone(timezone.utc).isoformat()
                except ValueError:
                    mod_iso = mod_str
                try:
                    t_size = transcript.stat().st_size if transcript.exists() else 0
                except OSError:
                    t_size = 0
                sessions[cid] = {
                    "runtime": "agy",
                    "session_id": cid,
                    "title": title.strip() or cid[:12],
                    "cwd": "",
                    "git_branch": "",
                    "status": status.strip(),
                    "modified_at": mod_iso,
                    "size_bytes": t_size,
                    "transcript_path": str(transcript) if transcript.exists() else "",
                    "preview": "",
                }

    # Supplement with any brain transcript directories not returned above
    if brain_root.exists():
        candidates: list[tuple[float, Path]] = []
        for tpath in brain_root.glob("*/.system_generated/logs/transcript.jsonl"):
            try:
                candidates.append((tpath.stat().st_mtime, tpath))
            except OSError:
                continue
        candidates.sort(key=lambda item: item[0], reverse=True)
        for _mtime, tpath in candidates[:limit]:
            cid = tpath.parent.parent.parent.name
            if cid not in sessions:
                try:
                    stat = tpath.stat()
                except OSError:
                    continue
                sessions[cid] = {
                    "runtime": "agy",
                    "session_id": cid,
                    "title": cid[:12],
                    "cwd": "",
                    "git_branch": "",
                    "status": "idle",
                    "modified_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
                    "size_bytes": stat.st_size,
                    "transcript_path": str(tpath),
                    "preview": "",
                }
            # Extract a quick preview from tail of compact transcript (avoids reading multi-MB full log for 180-char snippet)
            if not sessions[cid]["preview"]:
                try:
                    turns = read_agy_transcript(cid, limit=4, prefer_compact=True)
                    if turns:
                        sessions[cid]["preview"] = turns[-1]["text"][:180]
                except OSError:
                    pass

    ordered = sorted(sessions.values(), key=lambda x: str(x.get("modified_at", "")), reverse=True)
    return ordered[:limit]


_USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
_UPLOADED_IMG_RE = re.compile(r"^-\s+(.+?\.(?:png|jpe?g|webp|gif|bmp))\s*$", re.IGNORECASE | re.MULTILINE)
_LOCAL_ATTACH_RE = re.compile(r"\n*\[Attached screenshot\(s\)[^\]]*\]\s*$", re.DOTALL)
_CLAUDE_NOISE_PREFIXES = (
    "<local-command-caveat>",
    "<command-name>",
    "<local-command-stdout>",
    "<system-reminder>",
    "<task-notification>",
)


def _clean_agy_user_text(raw: str) -> tuple[str, list[str]]:
    """Strip <USER_REQUEST>/<ADDITIONAL_METADATA> wrappers and extract uploaded image paths."""
    images = [m.group(1).strip() for m in _UPLOADED_IMG_RE.finditer(raw)]
    blocks = [m.group(1).strip() for m in _USER_REQ_RE.finditer(raw)]
    if blocks:
        text = "\n\n".join(b for b in blocks if b)
    else:
        # Remove trailing <ADDITIONAL_METADATA> or <USER_SETTINGS_CHANGE> blocks if present
        text = re.sub(r"<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>", "", raw, flags=re.DOTALL)
        text = re.sub(r"<USER_SETTINGS_CHANGE>.*?</USER_SETTINGS_CHANGE>", "", text, flags=re.DOTALL)
        text = text.strip()
    text = _LOCAL_ATTACH_RE.sub("", text).strip()
    return text, images


def _format_tool_counts(tools: list[str]) -> list[str]:
    """Collapse repeated tool names into clean counts (e.g. ``Bash ×3``)."""
    counts: dict[str, int] = {}
    order: list[str] = []
    for name in tools:
        if not name:
            continue
        if name not in counts:
            order.append(name)
            counts[name] = 0
        counts[name] += 1
    return [f"{n} ×{counts[n]}" if counts[n] > 1 else n for n in order]


def _coalesce_turns(raw_turns: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge consecutive assistant steps (tool calls + text) into single clean bubbles."""
    merged: list[dict[str, Any]] = []
    for item in raw_turns:
        role = item.get("role")
        text = str(item.get("text") or "").strip()
        tools = list(item.get("tools") or [])
        attachments = list(item.get("attachments") or [])
        if not text and not tools and not attachments:
            continue
        if role == "assistant" and merged and merged[-1]["role"] == "assistant":
            prev = merged[-1]
            if text:
                prev["text"] = f"{prev['text']}\n\n{text}".strip() if prev["text"] else text
            prev["_raw_tools"].extend(tools)
            if item.get("timestamp"):
                prev["timestamp"] = item["timestamp"]
            if item.get("model") and not prev.get("model"):
                prev["model"] = item["model"]
            # Merge token/duration stats across coalesced steps
            st_in = item.get("stats") or {}
            if isinstance(st_in, dict) and st_in:
                p_st = prev.setdefault("stats", {})
                for k in ("input_tokens", "output_tokens", "total_tokens"):
                    if isinstance(st_in.get(k), (int, float)):
                        p_st[k] = int(p_st.get(k, 0)) + int(st_in[k])
                if isinstance(st_in.get("duration_seconds"), (int, float)):
                    p_st["duration_seconds"] = round(
                        float(p_st.get("duration_seconds", 0.0)) + float(st_in["duration_seconds"]), 2
                    )
                if isinstance(st_in.get("cost_usd"), (int, float)):
                    p_st["cost_usd"] = round(
                        float(p_st.get("cost_usd", 0.0)) + float(st_in["cost_usd"]), 5
                    )
        else:
            entry = dict(item)
            entry["text"] = text
            entry["_raw_tools"] = list(tools)
            entry["attachments"] = attachments
            if isinstance(item.get("stats"), dict) and item["stats"]:
                entry["stats"] = dict(item["stats"])
            merged.append(entry)

    out: list[dict[str, Any]] = []
    for entry in merged:
        raw_t = entry.pop("_raw_tools", [])
        entry["tools"] = _format_tool_counts(raw_t)
        out.append(entry)
    return out


def _find_agy_transcript_path(session_id: str, *, prefer_compact: bool = False) -> Optional[Path]:
    """Return ``transcript_full.jsonl`` when present, falling back to ``transcript.jsonl``."""
    logs_dir = (
        Path.home()
        / ".gemini"
        / "antigravity-cli"
        / "brain"
        / session_id
        / ".system_generated"
        / "logs"
    )
    compact_path = logs_dir / "transcript.jsonl"
    full_path = logs_dir / "transcript_full.jsonl"
    if prefer_compact:
        if compact_path.is_file():
            return compact_path
        if full_path.is_file():
            return full_path
        return None
    if full_path.is_file():
        return full_path
    if compact_path.is_file():
        return compact_path
    return None


def read_agy_transcript(
    session_id: str, limit: int = 50, *, prefer_compact: bool = False
) -> list[dict[str, Any]]:
    """Read recent user/assistant turns from Antigravity's untruncated transcript.

    Prefers ``transcript_full.jsonl`` so long responses do not show compact
    ``<truncated N bytes>`` placeholders, falling back to ``transcript.jsonl``
    if the full log is unavailable. Pass ``prefer_compact=True`` only for short
    discovery preview snippets. Results are cached by ``(path, mtime_ns, size, limit)``.
    """
    tpath = _find_agy_transcript_path(session_id, prefer_compact=prefer_compact)
    if tpath is None:
        return []
    try:
        st = tpath.stat()
    except OSError:
        return []
    safe_limit = max(1, limit)
    cache_key = (str(tpath), st.st_mtime_ns, st.st_size, safe_limit)
    with _TRANSCRIPT_CACHE_LOCK:
        cached = _TRANSCRIPT_CACHE.get(cache_key)
        if cached is not None:
            return cached

    tail_lines = _read_matching_tail_lines(
        tpath,
        (
            b'"type":"USER_INPUT"',
            b'"type":"PLANNER_RESPONSE"',
            b'"type": "USER_INPUT"',
            b'"type": "PLANNER_RESPONSE"',
        ),
        want_lines=max(160, safe_limit * 8),
        max_scan_bytes=96 * 1024 * 1024,
    )
    turns: list[dict[str, Any]] = []
    for line in tail_lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        otype = obj.get("type")
        ts = obj.get("created_at") or ""
        if otype == "USER_INPUT":
            content = obj.get("content")
            raw_text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
            text, img_paths = _clean_agy_user_text(raw_text)
            attachments = [
                {"name": Path(p).name, "path": p, "url": f"/api/local-image?path={p}"}
                for p in img_paths
                if Path(p).exists()
            ]
            if text or attachments:
                turns.append(
                    {
                        "role": "user",
                        "text": text,
                        "tools": [],
                        "attachments": attachments,
                        "timestamp": ts,
                    }
                )
        elif otype == "PLANNER_RESPONSE":
            content = obj.get("content") or obj.get("response") or ""
            text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
            raw_tools = obj.get("tool_calls") or []
            tools = []
            if isinstance(raw_tools, list):
                for tc in raw_tools:
                    if isinstance(tc, dict) and tc.get("name"):
                        tools.append(str(tc["name"]))
            if text.strip() or tools:
                stats: dict[str, Any] = {}
                in_tok = obj.get("input_tokens")
                cache_tok = obj.get("cache_read_tokens")
                out_tok = obj.get("output_tokens")
                if isinstance(in_tok, int):
                    stats["input_tokens"] = in_tok
                if isinstance(cache_tok, int):
                    stats["cache_read_tokens"] = cache_tok
                if isinstance(out_tok, int):
                    stats["output_tokens"] = out_tok
                if isinstance(in_tok, int) or isinstance(cache_tok, int):
                    stats["context_used"] = int(in_tok or 0) + int(cache_tok or 0)
                if isinstance(in_tok, int) or isinstance(out_tok, int) or isinstance(cache_tok, int):
                    stats["total_tokens"] = int(in_tok or 0) + int(cache_tok or 0) + int(out_tok or 0)
                turns.append(
                    {
                        "role": "assistant",
                        "text": text.strip(),
                        "tools": tools,
                        "attachments": [],
                        "model": obj.get("model") or "",
                        "stats": stats,
                        "timestamp": ts,
                    }
                )
    result_turns = _coalesce_turns(turns)[-safe_limit:]
    with _TRANSCRIPT_CACHE_LOCK:
        if len(_TRANSCRIPT_CACHE) >= 32:
            _TRANSCRIPT_CACHE.pop(next(iter(_TRANSCRIPT_CACHE)))
        _TRANSCRIPT_CACHE[cache_key] = result_turns
    return result_turns


def _find_claude_transcript_path(session_id: str) -> Optional[Path]:
    """Locate a Claude session transcript in O(1) via cache, falling back to project glob."""
    with _TRANSCRIPT_CACHE_LOCK:
        cached = _CLAUDE_PATH_CACHE.get(session_id)
    if cached is not None and cached.is_file():
        return cached
    projects_dir = Path.home() / ".claude" / "projects"
    if not projects_dir.exists():
        return None
    for match in projects_dir.glob(f"*/{session_id}.jsonl"):
        if match.is_file():
            with _TRANSCRIPT_CACHE_LOCK:
                if len(_CLAUDE_PATH_CACHE) >= 512:
                    _CLAUDE_PATH_CACHE.pop(next(iter(_CLAUDE_PATH_CACHE)))
                _CLAUDE_PATH_CACHE[session_id] = match
            return match
    return None


def read_claude_transcript(session_id: str, limit: int = 50) -> list[dict[str, Any]]:
    """Read recent user/assistant turns from a Claude Code session ``.jsonl``."""
    tpath = _find_claude_transcript_path(session_id)
    if tpath is None or not tpath.exists():
        return []
    try:
        st = tpath.stat()
    except OSError:
        return []
    cache_key = (str(tpath), st.st_mtime_ns, st.st_size, max(1, limit))
    with _TRANSCRIPT_CACHE_LOCK:
        cached = _TRANSCRIPT_CACHE.get(cache_key)
        if cached is not None:
            return cached

    # Scan backwards past multi-MB api-request-blob and tool_result lines so even 1.4 GB sessions return rich history
    tail_lines = _read_matching_tail_lines(
        tpath,
        (b'"type":"user"', b'"type":"assistant"', b'"type": "user"', b'"type": "assistant"'),
        exclude_markers=(b'"tool_result"',),
        want_lines=max(3500, limit * 35),
        max_scan_bytes=256 * 1024 * 1024,
    )
    turns: list[dict[str, Any]] = []
    for line in tail_lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("isMeta") is True:
            continue
        otype = obj.get("type")
        if otype not in ("user", "assistant"):
            continue
        msg = obj.get("message")
        if not isinstance(msg, dict):
            continue
        text, tools = _extract_claude_text(msg.get("content"))
        if otype == "user":
            if not text or any(text.lstrip().startswith(p) for p in _CLAUDE_NOISE_PREFIXES):
                continue
            text = _LOCAL_ATTACH_RE.sub("", text).strip()
            if not text:
                continue
        if not text and not tools:
            continue
        stats: dict[str, Any] = {}
        usage = msg.get("usage")
        if otype == "assistant" and isinstance(usage, dict):
            in_tok = int(usage.get("input_tokens") or 0) + int(usage.get("cache_read_input_tokens") or 0)
            out_tok = int(usage.get("output_tokens") or 0)
            if in_tok or out_tok:
                stats["input_tokens"] = in_tok
                stats["output_tokens"] = out_tok
                stats["total_tokens"] = in_tok + out_tok
        turns.append(
            {
                "role": otype,
                "text": text,
                "tools": tools,
                "attachments": [],
                "model": str(msg.get("model") or ""),
                "stats": stats,
                "timestamp": str(obj.get("timestamp") or ""),
            }
        )
    result_turns = _coalesce_turns(turns)[-max(1, limit) :]
    with _TRANSCRIPT_CACHE_LOCK:
        if len(_TRANSCRIPT_CACHE) >= 24:
            _TRANSCRIPT_CACHE.pop(next(iter(_TRANSCRIPT_CACHE)))
        _TRANSCRIPT_CACHE[cache_key] = result_turns
    return result_turns


def filter_items_since_minutes(
    items: list[dict[str, Any]],
    ts_key: str,
    since_minutes: Optional[int],
    *,
    now: Optional[datetime] = None,
) -> tuple[list[dict[str, Any]], int]:
    """Keep only items whose ISO-8601 timestamp is within ``since_minutes`` of ``now``.

    Pure helper; does not mutate inputs. Items with missing or unparseable
    timestamps are retained rather than silently dropped.
    """
    if since_minutes is None or since_minutes <= 0:
        return items, 0
    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(minutes=since_minutes)
    kept: list[dict[str, Any]] = []
    ignored = 0
    for item in items:
        raw_ts = str(item.get(ts_key) or "").strip()
        if not raw_ts:
            kept.append(item)
            continue
        try:
            parsed = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
        except ValueError:
            kept.append(item)
            continue
        if parsed >= cutoff:
            kept.append(item)
        else:
            ignored += 1
    return kept, ignored


def get_transcript_file_sig(runtime: str, session_id: str) -> tuple[int, int]:
    """Return ``(mtime_ns, size_bytes)`` for the session's disk transcript in O(1) without reading it."""
    if runtime == "agy":
        tpath = _find_agy_transcript_path(session_id)
    elif runtime == "claude":
        tpath = _find_claude_transcript_path(session_id)
    else:
        return (0, 0)
    if tpath is None:
        return (0, 0)
    try:
        st = tpath.stat()
        return (int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return (0, 0)


def read_transcript(runtime: str, session_id: str, limit: int = 50) -> list[dict[str, Any]]:
    """Read normalized transcript turns for either ``agy`` or ``claude``."""
    if runtime == "agy":
        return read_agy_transcript(session_id, limit=limit)
    if runtime == "claude":
        return read_claude_transcript(session_id, limit=limit)
    return []


MAX_CONTEXT_TOKENS = 1_000_000
_AGY_LEVEL_SUFFIX_RE = re.compile(r"^(.*?)-(low|medium|high|xhigh|max)$")


def infer_model_display(model_id: str, runtime: str) -> tuple[str, str, str]:
    """Return ``(provider_type, display_name, inferred_effort)`` for a model slug."""
    raw = (model_id or "").strip()
    if not raw:
        return ("Claude" if runtime == "claude" else "Gemini", "Default", "")
    low = raw.lower()
    inferred_effort = ""
    base = raw
    m = _AGY_LEVEL_SUFFIX_RE.match(low)
    if m:
        base = raw[: len(m.group(1))]
        inferred_effort = m.group(2)

    clean_base = re.sub(r"\[1m\]$", "", base, flags=re.IGNORECASE)
    low_base = clean_base.lower()

    if "orchestrator" in low_base:
        provider = "Orchestrator"
        name = "Orchestrator (Neon)" if "neon" in low_base else "Orchestrator (Carbon)"
    elif "claude" in low_base or low_base in ("opus", "sonnet", "haiku", "fable"):
        provider = "Claude"
        pretty = re.sub(r"(\d+)-(\d+)", r"\1.\2", clean_base.replace("claude-", "")).replace("-", " ").title()
        name = f"Claude {pretty}" if not pretty.lower().startswith("claude") else pretty
    elif "gemini" in low_base:
        provider = "Gemini"
        pretty = (
            clean_base.replace("gemini-4-", "Gemini ")
            .replace("gemini-", "Gemini ")
            .replace("-", " ")
            .title()
        )
        name = pretty
    else:
        provider = "Claude" if runtime == "claude" else "Gemini"
        name = clean_base
    return provider, name, inferred_effort


def _load_claude_catalog_models() -> tuple[list[dict[str, Any]], str]:
    """Load live 1M-context Claude Code models from ``~/.claude/cache/model-catalog/``.

    Reads Claude Code's own server-synced ``*-cc.json`` (or ``*-ccd.json``) catalog
    so new model releases (e.g. Opus 5.6, Sonnet 5.6, Fable 5.2, Haiku 5.5, 5.5,
    5.x, 4.x) appear dynamically without hardcoding. Excludes deprecated models and
    models below 1,000,000 context tokens.
    """
    catalog_dir = Path.home() / ".claude" / "cache" / "model-catalog"
    candidates: list[Path] = []
    if catalog_dir.is_dir():
        cc_files = sorted(
            catalog_dir.glob("*-cc.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        ccd_files = sorted(
            catalog_dir.glob("*-ccd.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        candidates = [*cc_files, *ccd_files]

    for cpath in candidates:
        try:
            raw = json.loads(cpath.read_text(encoding="utf-8", errors="replace"))
        except (OSError, json.JSONDecodeError):
            continue
        models_raw = ((raw.get("catalog") or {}).get("config") or {}).get("models")
        if not isinstance(models_raw, list) or not models_raw:
            continue

        entries: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in models_raw:
            if not isinstance(item, dict):
                continue
            mid = str(item.get("id") or "").strip()
            if not mid or mid in seen:
                continue
            section = str(item.get("section") or "overflow").strip().lower()
            if section == "deprecated":
                continue
            rt = item.get("runtime") if isinstance(item.get("runtime"), dict) else {}
            ctx_limit = int(rt.get("max_input_tokens") or 0)
            if ctx_limit < MAX_CONTEXT_TOKENS:
                continue
            efforts_raw = rt.get("effort_levels")
            efforts = (
                [str(e).lower() for e in efforts_raw if isinstance(e, str)]
                if isinstance(efforts_raw, list) and efforts_raw
                else ["low", "medium", "high", "xhigh", "max"]
            )
            name = str(item.get("name") or "").strip()
            pretty_label = f"Claude {name}" if name and not name.lower().startswith("claude") else (name or mid)
            entries.append(
                {
                    "id": mid,
                    "label": pretty_label,
                    "provider": "Claude",
                    "section": "main" if section == "main" else "overflow",
                    "description": str(item.get("description") or "").strip(),
                    "efforts": efforts,
                    "default_effort": str(rt.get("default_effort") or ""),
                    "context_limit": ctx_limit,
                    "max_output_tokens": int(rt.get("max_output_tokens") or 0),
                }
            )
            seen.add(mid)

        if entries:
            # Keep main/core models first, then overflow models in catalog order
            entries.sort(key=lambda e: 0 if e["section"] == "main" else 1)
            return entries, f"claude-cache:{cpath.name}"

    # Fallback only when Claude Code has never populated ~/.claude/cache/model-catalog/
    fallback = [
        {
            "id": "opus[1m]",
            "label": "Claude Opus (1M Max)",
            "provider": "Claude",
            "section": "main",
            "description": "Latest Opus alias (1M context)",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "medium",
            "context_limit": MAX_CONTEXT_TOKENS,
        },
        {
            "id": "sonnet[1m]",
            "label": "Claude Sonnet (1M Max)",
            "provider": "Claude",
            "section": "main",
            "description": "Latest Sonnet alias (1M context)",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "medium",
            "context_limit": MAX_CONTEXT_TOKENS,
        },
        {
            "id": "fable[1m]",
            "label": "Claude Fable (1M Max)",
            "provider": "Claude",
            "section": "main",
            "description": "Latest Fable alias (1M context)",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "medium",
            "context_limit": MAX_CONTEXT_TOKENS,
        },
        {
            "id": "claude-haiku-5-5",
            "label": "Claude Haiku 5.5",
            "provider": "Claude",
            "section": "main",
            "description": "Fast 1M Haiku model",
            "efforts": ["low", "medium", "high", "xhigh", "max"],
            "default_effort": "medium",
            "context_limit": MAX_CONTEXT_TOKENS,
        },
    ]
    return fallback, "fallback"


def list_available_models() -> dict[str, Any]:
    """Discover real models from ``agy models`` and Claude Code's live model-catalog cache."""
    agy_entries: list[dict[str, Any]] = []
    agy_families: dict[str, dict[str, Any]] = {}
    agy_exe = find_agy_exe()
    if agy_exe:
        try:
            proc = subprocess.run(
                [agy_exe, "models"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=10,
                check=False,
            )
        except (subprocess.TimeoutExpired, OSError):
            proc = None
        if proc is not None and proc.returncode == 0:
            for line in proc.stdout.splitlines():
                if "\t" not in line:
                    continue
                mid, label = [p.strip() for p in line.split("\t", 1)]
                if not mid or mid.startswith("Fetching"):
                    continue
                provider, pretty_base, lvl = infer_model_display(mid, "agy")
                agy_entries.append(
                    {
                        "id": mid,
                        "label": label,
                        "provider": provider,
                        "family": pretty_base,
                        "effort": lvl,
                        "context_limit": MAX_CONTEXT_TOKENS,
                    }
                )
                fam_key = re.sub(r"-(low|medium|high|xhigh|max)$", "", mid)
                fam = agy_families.setdefault(
                    fam_key,
                    {
                        "id": fam_key,
                        "label": pretty_base,
                        "provider": provider,
                        "section": "main",
                        "efforts": [],
                        "variants": {},
                        "context_limit": MAX_CONTEXT_TOKENS,
                    },
                )
                if lvl:
                    if lvl not in fam["efforts"]:
                        fam["efforts"].append(lvl)
                    fam["variants"][lvl] = mid
                else:
                    fam["variants"]["default"] = mid

    # Order efforts cleanly
    effort_order = {"low": 0, "medium": 1, "high": 2, "xhigh": 3, "max": 4}
    for fam in agy_families.values():
        fam["efforts"].sort(key=lambda x: effort_order.get(x, 99))

    claude_models, claude_source = _load_claude_catalog_models()

    return {
        "ok": True,
        "max_context_tokens": MAX_CONTEXT_TOKENS,
        "agy": {
            "source": "agy-cli" if agy_entries else "unavailable",
            "families": list(agy_families.values()),
            "raw": agy_entries,
            "efforts": ["low", "medium", "high", "xhigh", "max"],
        },
        "claude": {
            "source": claude_source,
            "families": claude_models,
            "efforts": ["low", "medium", "high", "xhigh", "max"],
        },
    }


def read_session_context(runtime: str, session_id: str) -> dict[str, Any]:
    """Extract live context window usage, token breakdown, and model info from disk."""
    result: dict[str, Any] = {
        "runtime": runtime,
        "session_id": session_id,
        "available": False,
        "model": "",
        "provider": "Claude" if runtime == "claude" else "Gemini",
        "model_display": "Default",
        "inferred_effort": "",
        "context_used": 0,
        "context_limit": MAX_CONTEXT_TOKENS,
        "max_context_enforced": True,
        "context_percent": 0.0,
        "remaining_tokens": MAX_CONTEXT_TOKENS,
        "input_tokens": 0,
        "cache_read_tokens": 0,
        "cache_creation_tokens": 0,
        "output_tokens": 0,
        "thinking_tokens": 0,
        "cache_hit_percent": 0.0,
        "steps_count": 0,
        "transcript_bytes": 0,
        "cwd": "",
        "git_branch": "",
        "service_tier": "",
        "stop_reason": "",
        "last_updated": "",
    }

    if runtime == "agy":
        tpath = (
            Path.home()
            / ".gemini"
            / "antigravity-cli"
            / "brain"
            / session_id
            / ".system_generated"
            / "logs"
            / "transcript.jsonl"
        )
        if not tpath.exists():
            return result
        try:
            stat = tpath.stat()
        except OSError:
            return result
        ckey = (str(tpath), stat.st_mtime_ns, stat.st_size)
        with _TRANSCRIPT_CACHE_LOCK:
            cached_ctx = _CONTEXT_CACHE.get(ckey)
        if cached_ctx is not None:
            return dict(cached_ctx)
        result["transcript_bytes"] = stat.st_size
        result["last_updated"] = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
        tail_lines = _read_matching_tail_lines(
            tpath,
            (b"PLANNER_RESPONSE",),
            want_lines=20,
            max_scan_bytes=32 * 1024 * 1024,
        )
        for line in reversed(tail_lines):
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if obj.get("type") == "PLANNER_RESPONSE" and (
                obj.get("input_tokens") is not None or obj.get("cache_read_tokens") is not None
            ):
                in_tok = int(obj.get("input_tokens") or 0)
                cache_tok = int(obj.get("cache_read_tokens") or 0)
                out_tok = int(obj.get("output_tokens") or 0)
                used = in_tok + cache_tok
                model = str(obj.get("model") or "")
                prov, disp, eff = infer_model_display(model, "agy")
                result.update(
                    {
                        "available": True,
                        "model": model,
                        "provider": prov,
                        "model_display": disp,
                        "inferred_effort": eff,
                        "context_used": used,
                        "context_percent": round(min(100.0, (used / MAX_CONTEXT_TOKENS) * 100.0), 1),
                        "remaining_tokens": max(0, MAX_CONTEXT_TOKENS - used),
                        "input_tokens": in_tok,
                        "cache_read_tokens": cache_tok,
                        "output_tokens": out_tok,
                        "cache_hit_percent": round((cache_tok / used) * 100.0, 1) if used > 0 else 0.0,
                        "steps_count": int(obj.get("step_index") or 0) + 1,
                        "last_updated": str(obj.get("created_at") or result["last_updated"]),
                    }
                )
                break
        with _TRANSCRIPT_CACHE_LOCK:
            if len(_CONTEXT_CACHE) >= 64:
                _CONTEXT_CACHE.pop(next(iter(_CONTEXT_CACHE)))
            _CONTEXT_CACHE[ckey] = dict(result)
        return result

    if runtime == "claude":
        tpath = _find_claude_transcript_path(session_id)
        if tpath is None or not tpath.exists():
            return result
        try:
            stat = tpath.stat()
        except OSError:
            return result
        ckey = (str(tpath), stat.st_mtime_ns, stat.st_size)
        with _TRANSCRIPT_CACHE_LOCK:
            cached_ctx = _CONTEXT_CACHE.get(ckey)
        if cached_ctx is not None:
            return dict(cached_ctx)
        result["transcript_bytes"] = stat.st_size
        result["last_updated"] = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
        tail_lines = _read_matching_tail_lines(
            tpath,
            (b'"type":"assistant"', b'"type": "assistant"'),
            want_lines=25,
            max_scan_bytes=48 * 1024 * 1024,
        )
        for line in reversed(tail_lines):
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not result["cwd"] and isinstance(obj.get("cwd"), str):
                result["cwd"] = obj["cwd"]
            if not result["git_branch"] and isinstance(obj.get("gitBranch"), str):
                result["git_branch"] = obj["gitBranch"]
            if obj.get("type") == "assistant" and isinstance(obj.get("message"), dict):
                msg = obj["message"]
                usage = msg.get("usage")
                if not isinstance(usage, dict):
                    continue
                in_tok = int(usage.get("input_tokens") or 0)
                cc_tok = int(usage.get("cache_creation_input_tokens") or 0)
                cr_tok = int(usage.get("cache_read_input_tokens") or 0)
                out_tok = int(usage.get("output_tokens") or 0)
                out_det = usage.get("output_tokens_details") or {}
                think_tok = int(out_det.get("thinking_tokens") or 0) if isinstance(out_det, dict) else 0
                used = in_tok + cc_tok + cr_tok
                model = str(msg.get("model") or "")
                prov, disp, eff = infer_model_display(model, "claude")
                result.update(
                    {
                        "available": True,
                        "model": model,
                        "provider": prov,
                        "model_display": disp,
                        "inferred_effort": eff,
                        "context_used": used,
                        "context_percent": round(min(100.0, (used / MAX_CONTEXT_TOKENS) * 100.0), 1),
                        "remaining_tokens": max(0, MAX_CONTEXT_TOKENS - used),
                        "input_tokens": in_tok,
                        "cache_creation_tokens": cc_tok,
                        "cache_read_tokens": cr_tok,
                        "output_tokens": out_tok,
                        "thinking_tokens": think_tok,
                        "cache_hit_percent": round((cr_tok / used) * 100.0, 1) if used > 0 else 0.0,
                        "service_tier": str(usage.get("service_tier") or ""),
                        "stop_reason": str(msg.get("stop_reason") or ""),
                        "last_updated": str(obj.get("timestamp") or result["last_updated"]),
                    }
                )
                break
        with _TRANSCRIPT_CACHE_LOCK:
            if len(_CONTEXT_CACHE) >= 64:
                _CONTEXT_CACHE.pop(next(iter(_CONTEXT_CACHE)))
            _CONTEXT_CACHE[ckey] = dict(result)
        return result

    return result


def discover_all(limit_per_runtime: int = 40) -> dict[str, Any]:
    """Return discovered binaries and sessions across both runtimes in parallel."""
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        f_agy = ex.submit(discover_agy_sessions, limit_per_runtime)
        f_claude = ex.submit(discover_claude_sessions, limit_per_runtime)
        agy_sessions = f_agy.result()
        claude_sessions = f_claude.result()
    combined = sorted(
        [*agy_sessions, *claude_sessions],
        key=lambda x: str(x.get("modified_at", "")),
        reverse=True,
    )
    return {
        "ok": True,
        "binaries": {
            "agy": find_agy_exe(),
            "claude": find_claude_exe(),
        },
        "counts": {
            "agy": len(agy_sessions),
            "claude": len(claude_sessions),
            "total": len(combined),
        },
        "sessions": combined,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Discover local Antigravity and Claude sessions.")
    parser.add_argument("--limit", type=int, default=30)
    parser.add_argument("--transcript", nargs=2, metavar=("RUNTIME", "SESSION_ID"), default=None)
    args = parser.parse_args()
    if args.transcript:
        runtime, sid = args.transcript
        print(json.dumps({"ok": True, "runtime": runtime, "session_id": sid, "turns": read_transcript(runtime, sid, limit=args.limit)}, indent=2, ensure_ascii=False))
        return 0
    print(json.dumps(discover_all(limit_per_runtime=args.limit), indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
