#!/usr/bin/env python3
"""Official Claude Code statusLine hook that snapshots live 5h/7d rate limits for AgentCommand.

Configured via ``statusLine`` in ``~/.claude/settings.json``. Reads Claude Code's
documented statusLine JSON from ``stdin``, atomically writes ``rate_limits`` to
``%LOCALAPPDATA%/agent-bus/claude_rate_limits.json``, and prints a compact single-line
status bar to ``stdout``. Pure standard library for minimal startup latency.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
from typing import Any


def _snapshot_path() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    return base / "agent-bus" / "claude_rate_limits.json"


def _load_existing(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _atomic_save(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _normalize_pct(raw: Any) -> float | None:
    if not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    # statusLine reports 0..100, stream-json reports 0..1
    if 0.0 < val <= 1.0:
        val *= 100.0
    return round(max(0.0, min(100.0, val)), 1)


def main() -> int:
    raw = sys.stdin.read()
    if not raw.strip():
        return 0
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return 0
    if not isinstance(payload, dict):
        return 0

    now_iso = datetime.now(timezone.utc).isoformat()
    rl = payload.get("rate_limits")
    path = _snapshot_path()
    snap = _load_existing(path)
    windows = dict(snap.get("windows") or {})

    if isinstance(rl, dict):
        for key in ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"):
            entry = rl.get(key)
            if not isinstance(entry, dict):
                continue
            used = _normalize_pct(entry.get("used_percentage"))
            resets_at = entry.get("resets_at")
            if used is None and resets_at is None:
                continue
            windows[key] = {
                "used_percentage": used,
                "remaining_percentage": round(max(0.0, 100.0 - used), 1) if used is not None else None,
                "resets_at": int(resets_at) if isinstance(resets_at, (int, float)) else None,
                "status": str(entry.get("status") or ("allowed_warning" if (used or 0) >= 75 else "allowed")),
                "source": "statusLine",
                "updated_at": now_iso,
            }
        snap["windows"] = windows
        snap["source"] = "statusLine"
        snap["updated_at"] = now_iso
        try:
            _atomic_save(path, snap)
        except OSError:
            pass

    # Print a concise terminal status line for interactive Claude Code sessions
    parts: list[str] = []
    model_info = payload.get("model")
    if isinstance(model_info, dict) and model_info.get("display_name"):
        parts.append(str(model_info["display_name"]))
    ctx = payload.get("context_window")
    if isinstance(ctx, dict) and isinstance(ctx.get("used_percentage"), (int, float)):
        parts.append(f"ctx {float(ctx['used_percentage']):.0f}%")
    if "five_hour" in windows and windows["five_hour"].get("used_percentage") is not None:
        parts.append(f"5h {windows['five_hour']['used_percentage']:.0f}%")
    if "seven_day" in windows and windows["seven_day"].get("used_percentage") is not None:
        parts.append(f"7d {windows['seven_day']['used_percentage']:.0f}%")
    if parts:
        sys.stdout.write(" · ".join(parts))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
