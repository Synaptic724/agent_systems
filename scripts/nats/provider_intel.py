#!/usr/bin/env python3
"""Provider usage telemetry and safe settings management for Antigravity and Claude Code.

Uses strictly documented CLI commands (``agy usage --json``, ``agy --version``,
``agy mcp list``, ``agy server status``, ``claude auth status``, ``claude --version``)
and user-owned local settings/transcript files under ``~/.gemini/`` and ``~/.claude/``.
Never reads credential/secret files or contacts undocumented endpoints.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import threading
import time
from typing import Any, Optional

import discover_sessions

AGY_SETTINGS_PATH = Path.home() / ".gemini" / "antigravity-cli" / "settings.json"
CLAUDE_SETTINGS_PATH = Path.home() / ".claude" / "settings.json"
CLAUDE_STATE_JSON_PATH = Path.home() / ".claude.json"
USAGE_CACHE_PATH = (
    Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    / "agent-bus"
    / "provider_usage_cache.json"
)

# Protected keys in settings files that are safely editable from Provider Settings
AGY_EDITABLE_KEYS = (
    "model",
    "toolPermission",
    "artifactReviewPolicy",
    "queuedMessages",
    "runningLightSpeed",
    "allowNonWorkspaceAccess",
    "agentMode",
    "trustedWorkspaces",
)
CLAUDE_EDITABLE_KEYS = (
    "autoCompactWindow",
    "idleCompaction",
    "skipWorkflowUsageWarning",
)

# Per-process cache & background scan synchronization for multi-GB Claude JSONL scans
_scan_lock = threading.Lock()
_claude_scan_state: dict[str, Any] = {
    "running": False,
    "last_completed": 0.0,
    "last_error": "",
    "summary": None,
}
_agy_quota_cache: dict[str, Any] = {"ts": 0.0, "data": None}


def _safe_run(cmd: list[str], timeout: float = 10.0) -> Optional[subprocess.CompletedProcess[str]]:
    """Run a read-only CLI command with strict timeout and error capture."""
    try:
        return subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (subprocess.TimeoutExpired, OSError):
        return None


def _parse_iso_utc(raw: Any) -> Optional[datetime]:
    """Parse an ISO-8601 timestamp into an aware UTC ``datetime``."""
    if not isinstance(raw, str) or not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _read_json_file(path: Path) -> dict[str, Any]:
    """Read a JSON object from ``path``, returning an empty dict on absence or error."""
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    """Atomically write ``payload`` as pretty UTF-8 JSON to ``path``."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _format_reset_countdown(reset_iso: str, now_utc: datetime) -> str:
    """Format a human countdown until ``reset_iso`` (e.g. ``'4h 51m'`` or ``'6d 18h'``)."""
    dt = _parse_iso_utc(reset_iso)
    if dt is None:
        return ""
    secs = int((dt - now_utc).total_seconds())
    if secs <= 0:
        return "refreshing now"
    days, rem = divmod(secs, 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days > 0:
        return f"{days}d {hours}h"
    if hours > 0:
        return f"{hours}h {mins}m"
    return f"{max(1, mins)}m"


def get_agy_quota(force_refresh: bool = False) -> dict[str, Any]:
    """Fetch official Antigravity weekly & 5-hour quota via ``agy usage --json``."""
    now_mono = time.monotonic()
    if (
        not force_refresh
        and _agy_quota_cache["data"] is not None
        and (now_mono - float(_agy_quota_cache["ts"])) < 30.0
    ):
        return _agy_quota_cache["data"]

    exe = discover_sessions.find_agy_exe()
    if not exe:
        return {"available": False, "error": "agy.exe not found", "groups": [], "description": ""}

    proc = _safe_run([exe, "usage", "--json"], timeout=12.0)
    if proc is None:
        return {"available": False, "error": "agy usage timed out", "groups": [], "description": ""}

    raw_out = proc.stdout.strip()
    try:
        parsed = json.loads(raw_out) if raw_out else {}
    except json.JSONDecodeError:
        return {
            "available": False,
            "error": proc.stderr.strip() or raw_out[:200] or "Failed parsing agy usage JSON",
            "groups": [],
            "description": "",
        }

    cmd_data = (parsed.get("command") or {}).get("data") or {}
    raw_groups = cmd_data.get("groups") or []
    now_utc = datetime.now(timezone.utc)
    groups: list[dict[str, Any]] = []

    for grp in raw_groups:
        if not isinstance(grp, dict):
            continue
        buckets_out: list[dict[str, Any]] = []
        for b in grp.get("buckets") or []:
            if not isinstance(b, dict):
                continue
            rem_frac = float(b.get("remaining_fraction") if b.get("remaining_fraction") is not None else 1.0)
            rem_frac = max(0.0, min(1.0, rem_frac))
            rem_pct = round(rem_frac * 100.0, 1)
            used_pct = round(max(0.0, 100.0 - rem_pct), 1)
            reset_iso = str(b.get("reset_time") or "")
            buckets_out.append(
                {
                    "id": str(b.get("id") or ""),
                    "name": str(b.get("name") or ""),
                    "window": str(b.get("window") or ""),
                    "description": str(b.get("description") or ""),
                    "remaining_percent": rem_pct,
                    "used_percent": used_pct,
                    "reset_time": reset_iso,
                    "reset_in": _format_reset_countdown(reset_iso, now_utc),
                }
            )
        groups.append(
            {
                "name": str(grp.get("name") or ""),
                "description": str(grp.get("description") or ""),
                "buckets": buckets_out,
            }
        )

    result = {
        "available": bool(groups),
        "description": str(cmd_data.get("description") or ""),
        "groups": groups,
        "fetched_at": now_utc.isoformat(),
        "error": "" if groups else str(parsed.get("error") or proc.stderr.strip() or ""),
    }
    if result["available"]:
        _agy_quota_cache["ts"] = now_mono
        _agy_quota_cache["data"] = result
    return result


def get_agy_local_usage() -> dict[str, Any]:
    """Aggregate rolling 5-hour and 7-day Antigravity local transcript usage."""
    now_utc = datetime.now(timezone.utc)
    cut_5h = now_utc - timedelta(hours=5)
    cut_7d = now_utc - timedelta(days=7)
    cut_7d_ts = cut_7d.timestamp()

    def _empty_bucket() -> dict[str, Any]:
        return {
            "turns": 0,
            "sessions": set(),
            "input_tokens": 0,
            "cache_read_tokens": 0,
            "output_tokens": 0,
            "total_tokens": 0,
            "models": {},
        }

    b5 = _empty_bucket()
    b7 = _empty_bucket()
    brain_root = Path.home() / ".gemini" / "antigravity-cli" / "brain"

    if brain_root.exists():
        for tpath in brain_root.glob("*/.system_generated/logs/transcript.jsonl"):
            try:
                if tpath.stat().st_mtime < cut_7d_ts:
                    continue
            except OSError:
                continue
            cid = tpath.parent.parent.parent.name
            try:
                with tpath.open("r", encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        if "PLANNER_RESPONSE" not in line:
                            continue
                        try:
                            obj = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if obj.get("type") != "PLANNER_RESPONSE":
                            continue
                        ts = _parse_iso_utc(obj.get("created_at"))
                        if ts is None or ts < cut_7d:
                            continue
                        in_t = int(obj.get("input_tokens") or 0)
                        cr_t = int(obj.get("cache_read_tokens") or 0)
                        out_t = int(obj.get("output_tokens") or 0)
                        if in_t == 0 and cr_t == 0 and out_t == 0:
                            continue
                        mdl = str(obj.get("model") or "unknown")
                        tot = in_t + cr_t + out_t
                        targets = (b7, b5) if ts >= cut_5h else (b7,)
                        for bucket in targets:
                            bucket["turns"] += 1
                            bucket["sessions"].add(cid)
                            bucket["input_tokens"] += in_t
                            bucket["cache_read_tokens"] += cr_t
                            bucket["output_tokens"] += out_t
                            bucket["total_tokens"] += tot
                            bucket["models"][mdl] = bucket["models"].get(mdl, 0) + tot
            except OSError:
                continue

    def _finalize(b: dict[str, Any]) -> dict[str, Any]:
        ctx_tot = b["input_tokens"] + b["cache_read_tokens"]
        cache_pct = round((b["cache_read_tokens"] / ctx_tot) * 100.0, 1) if ctx_tot > 0 else 0.0
        models_sorted = sorted(
            [{"model": k, "tokens": v} for k, v in b["models"].items()],
            key=lambda x: x["tokens"],
            reverse=True,
        )
        return {
            "turns": b["turns"],
            "sessions": len(b["sessions"]),
            "input_tokens": b["input_tokens"],
            "cache_read_tokens": b["cache_read_tokens"],
            "output_tokens": b["output_tokens"],
            "total_tokens": b["total_tokens"],
            "cache_hit_percent": cache_pct,
            "models": models_sorted[:8],
        }

    return {"window_5h": _finalize(b5), "window_7d": _finalize(b7)}


def _load_claude_cost_rates() -> dict[str, dict[str, float]]:
    """Read non-secret per-million-token model pricing cache from ``~/.claude.json``."""
    data = _read_json_file(CLAUDE_STATE_JSON_PATH)
    raw = data.get("additionalModelCostsCache")
    if not isinstance(raw, dict):
        return {}
    rates: dict[str, dict[str, float]] = {}
    for model_id, entry in raw.items():
        if not isinstance(entry, dict):
            continue
        rates[str(model_id)] = {
            "input": float(entry.get("inputTokens") or 0.0),
            "output": float(entry.get("outputTokens") or 0.0),
            "cache_write": float(entry.get("promptCacheWriteTokens") or 0.0),
            "cache_read": float(entry.get("promptCacheReadTokens") or 0.0),
        }
    return rates


def _estimate_cost_usd(
    model_id: str,
    in_tok: int,
    cc_tok: int,
    cr_tok: int,
    out_tok: int,
    rates: dict[str, dict[str, float]],
) -> float:
    """Estimate API-equivalent USD value from model token rates (per 1M tokens)."""
    rate = rates.get(model_id)
    if rate is None:
        # Fallback match on stripped prefix (e.g. claude-opus-5-6[1m])
        clean = model_id.split("[")[0]
        rate = rates.get(clean)
    if rate is None:
        return 0.0
    return (
        (in_tok * rate["input"])
        + (cc_tok * rate["cache_write"])
        + (cr_tok * rate["cache_read"])
        + (out_tok * rate["output"])
    ) / 1_000_000.0


def _load_usage_disk_cache() -> dict[str, Any]:
    """Load incremental per-file Claude transcript usage index from disk."""
    data = _read_json_file(USAGE_CACHE_PATH)
    files = data.get("files")
    return files if isinstance(files, dict) else {}


def _save_usage_disk_cache(files: dict[str, Any]) -> None:
    """Persist incremental per-file Claude transcript usage index safely."""
    try:
        _atomic_write_json(
            USAGE_CACHE_PATH,
            {"version": 1, "updated_at": datetime.now(timezone.utc).isoformat(), "files": files},
        )
    except OSError:
        pass


def _scan_claude_local_usage_sync() -> dict[str, Any]:
    """Incrementally scan ~/.claude/projects/*/*.jsonl for deduplicated 5h & 7d usage.

    Deduplicates streaming assistant chunks by ``message.id`` so each API call
    is counted exactly once, and persists per-file byte offsets in
    ``USAGE_CACHE_PATH`` so refreshes across multi-GB transcripts stay sub-second.
    """
    t0 = time.monotonic()
    now_utc = datetime.now(timezone.utc)
    cut_5h_ts = (now_utc - timedelta(hours=5)).timestamp()
    cut_7d_ts = (now_utc - timedelta(days=7)).timestamp()
    rates = _load_claude_cost_rates()
    disk_cache = _load_usage_disk_cache()
    next_cache: dict[str, Any] = {}

    projects_dir = Path.home() / ".claude" / "projects"
    files_7d: list[Path] = []
    if projects_dir.exists():
        for p in projects_dir.glob("*/*.jsonl"):
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_mtime >= cut_7d_ts:
                files_7d.append(p)

    for p in files_7d:
        key = str(p)
        try:
            st = p.stat()
        except OSError:
            continue
        size = st.st_size
        cached = disk_cache.get(key)
        if (
            isinstance(cached, dict)
            and isinstance(cached.get("offset"), int)
            and cached["offset"] <= size
            and isinstance(cached.get("records"), dict)
        ):
            offset = int(cached["offset"])
            records: dict[str, list[Any]] = dict(cached["records"])
        else:
            offset = 0
            records = {}

        if size > offset:
            try:
                with p.open("rb") as fh:
                    fh.seek(offset)
                    for raw_line in fh:
                        if b'"usage"' not in raw_line:
                            continue
                        try:
                            obj = json.loads(raw_line.decode("utf-8", errors="replace"))
                        except json.JSONDecodeError:
                            continue
                        if obj.get("type") != "assistant":
                            continue
                        ts = _parse_iso_utc(obj.get("timestamp"))
                        if ts is None:
                            continue
                        ts_epoch = ts.timestamp()
                        if ts_epoch < cut_7d_ts:
                            continue
                        msg = obj.get("message")
                        if not isinstance(msg, dict):
                            continue
                        usage = msg.get("usage")
                        if not isinstance(usage, dict):
                            continue
                        mdl = str(msg.get("model") or "unknown")
                        if mdl == "<synthetic>":
                            continue
                        in_t = int(usage.get("input_tokens") or 0)
                        cc_t = int(usage.get("cache_creation_input_tokens") or 0)
                        cr_t = int(usage.get("cache_read_input_tokens") or 0)
                        out_t = int(usage.get("output_tokens") or 0)
                        if in_t == 0 and cc_t == 0 and cr_t == 0 and out_t == 0:
                            continue
                        # Deduplicate streaming chunks by message.id (or requestId fallback)
                        msg_id = str(msg.get("id") or obj.get("requestId") or obj.get("uuid") or "")
                        if not msg_id:
                            msg_id = f"ts_{ts_epoch:.3f}_{out_t}"
                        prev = records.get(msg_id)
                        if prev is None or out_t >= int(prev[5]):
                            records[msg_id] = [ts_epoch, mdl, in_t, cc_t, cr_t, out_t]
                    offset = fh.tell()
            except OSError:
                pass

        # Prune records older than 7d to keep the cache tiny
        pruned = {mid: rec for mid, rec in records.items() if float(rec[0]) >= cut_7d_ts}
        next_cache[key] = {"offset": offset, "size": size, "records": pruned}

    _save_usage_disk_cache(next_cache)

    def _empty_bucket() -> dict[str, Any]:
        return {
            "api_calls": 0,
            "sessions": set(),
            "input_tokens": 0,
            "cache_creation_tokens": 0,
            "cache_read_tokens": 0,
            "output_tokens": 0,
            "total_tokens": 0,
            "estimated_cost_usd": 0.0,
            "models": {},
        }

    b5 = _empty_bucket()
    b7 = _empty_bucket()
    oldest_5h_ts: Optional[float] = None

    for key, entry in next_cache.items():
        sid = Path(key).stem
        for rec in entry["records"].values():
            ts_ep = float(rec[0])
            mdl = str(rec[1])
            in_t, cc_t, cr_t, out_t = int(rec[2]), int(rec[3]), int(rec[4]), int(rec[5])
            tot = in_t + cc_t + cr_t + out_t
            cost = _estimate_cost_usd(mdl, in_t, cc_t, cr_t, out_t, rates)
            is_5h = ts_ep >= cut_5h_ts
            if is_5h and (oldest_5h_ts is None or ts_ep < oldest_5h_ts):
                oldest_5h_ts = ts_ep
            for bucket in ((b7, b5) if is_5h else (b7,)):
                bucket["api_calls"] += 1
                bucket["sessions"].add(sid)
                bucket["input_tokens"] += in_t
                bucket["cache_creation_tokens"] += cc_t
                bucket["cache_read_tokens"] += cr_t
                bucket["output_tokens"] += out_t
                bucket["total_tokens"] += tot
                bucket["estimated_cost_usd"] += cost
                m_entry = bucket["models"].setdefault(
                    mdl, {"model": mdl, "tokens": 0, "calls": 0, "cost_usd": 0.0}
                )
                m_entry["tokens"] += tot
                m_entry["calls"] += 1
                m_entry["cost_usd"] += cost

    def _finalize(b: dict[str, Any]) -> dict[str, Any]:
        prompt_tot = b["input_tokens"] + b["cache_creation_tokens"] + b["cache_read_tokens"]
        cache_pct = round((b["cache_read_tokens"] / prompt_tot) * 100.0, 1) if prompt_tot > 0 else 0.0
        models_sorted = sorted(
            [
                {
                    "model": m["model"],
                    "tokens": m["tokens"],
                    "calls": m["calls"],
                    "cost_usd": round(float(m["cost_usd"]), 2),
                }
                for m in b["models"].values()
            ],
            key=lambda x: x["tokens"],
            reverse=True,
        )
        return {
            "api_calls": b["api_calls"],
            "sessions": len(b["sessions"]),
            "input_tokens": b["input_tokens"],
            "cache_creation_tokens": b["cache_creation_tokens"],
            "cache_read_tokens": b["cache_read_tokens"],
            "output_tokens": b["output_tokens"],
            "total_tokens": b["total_tokens"],
            "cache_hit_percent": cache_pct,
            "estimated_cost_usd": round(float(b["estimated_cost_usd"]), 2),
            "models": models_sorted[:8],
        }

    reset_5h_iso = ""
    reset_5h_in = ""
    if oldest_5h_ts is not None:
        r_dt = datetime.fromtimestamp(oldest_5h_ts, tz=timezone.utc) + timedelta(hours=5)
        reset_5h_iso = r_dt.isoformat()
        reset_5h_in = _format_reset_countdown(reset_5h_iso, now_utc)

    return {
        "window_5h": _finalize(b5),
        "window_7d": _finalize(b7),
        "rolling_5h_next_expiry": reset_5h_iso,
        "rolling_5h_next_expiry_in": reset_5h_in,
        "files_scanned": len(files_7d),
        "scan_ms": round((time.monotonic() - t0) * 1000.0, 1),
        "updated_at": now_utc.isoformat(),
    }


def _trigger_claude_scan_background(force: bool = False) -> None:
    """Kick off an incremental Claude local transcript usage scan on a daemon thread."""
    now_mono = time.monotonic()
    with _scan_lock:
        if _claude_scan_state["running"]:
            return
        if (
            not force
            and _claude_scan_state["summary"] is not None
            and (now_mono - float(_claude_scan_state["last_completed"])) < 30.0
        ):
            return
        _claude_scan_state["running"] = True
        _claude_scan_state["last_error"] = ""

    def _worker() -> None:
        try:
            summary = _scan_claude_local_usage_sync()
            with _scan_lock:
                _claude_scan_state["summary"] = summary
                _claude_scan_state["last_completed"] = time.monotonic()
                _claude_scan_state["last_error"] = ""
        except Exception as exc:
            with _scan_lock:
                _claude_scan_state["last_error"] = str(exc)
        finally:
            with _scan_lock:
                _claude_scan_state["running"] = False

    threading.Thread(target=_worker, name="claude-usage-scan", daemon=True).start()


def get_claude_account_status() -> dict[str, Any]:
    """Return safe account/plan status from ``claude auth status`` and CLI version."""
    exe = discover_sessions.find_claude_exe()
    if not exe:
        return {"installed": False, "loggedIn": False, "exe": None, "version": ""}
    proc = _safe_run([exe, "auth", "status"], timeout=8.0)
    auth: dict[str, Any] = {}
    if proc is not None and proc.stdout.strip():
        try:
            parsed = json.loads(proc.stdout.strip())
            if isinstance(parsed, dict):
                auth = parsed
        except json.JSONDecodeError:
            pass
    ver_proc = _safe_run([exe, "--version"], timeout=5.0)
    version = ver_proc.stdout.strip() if ver_proc and ver_proc.returncode == 0 else ""
    return {
        "installed": True,
        "exe": exe,
        "version": version,
        "loggedIn": bool(auth.get("loggedIn")),
        "authMethod": str(auth.get("authMethod") or ""),
        "apiProvider": str(auth.get("apiProvider") or ""),
        "email": str(auth.get("email") or ""),
        "orgName": str(auth.get("orgName") or ""),
        "subscriptionType": str(auth.get("subscriptionType") or ""),
        "planTier": str(auth.get("planTier") or ""),
        "loginExpiresAt": str(auth.get("loginExpiresAt") or ""),
        "configDirectory": str(auth.get("configDirectory") or ""),
        "projectsDirectory": str(auth.get("projectsDirectory") or ""),
    }


def _parse_agy_mcp_list(raw: str) -> list[dict[str, str]]:
    """Parse ``agy mcp list`` tabular output into structured server entries."""
    out: list[dict[str, str]] = []
    for line in raw.splitlines():
        clean = line.strip()
        if not clean or clean.startswith("NAME"):
            continue
        parts = clean.split(None, 3)
        if len(parts) >= 3:
            out.append(
                {
                    "name": parts[0],
                    "type": parts[1],
                    "status": parts[2],
                    "target": parts[3] if len(parts) > 3 else "",
                }
            )
    return out


def get_provider_overview(force_refresh: bool = False) -> dict[str, Any]:
    """Return unified Usage, Account, Runtime, and Settings snapshot for both providers."""
    # Trigger non-blocking incremental Claude scan (returns cached immediately if warm)
    _trigger_claude_scan_background(force=force_refresh)

    agy_exe = discover_sessions.find_agy_exe()
    agy_ver_proc = _safe_run([agy_exe, "--version"], timeout=5.0) if agy_exe else None
    agy_version = agy_ver_proc.stdout.strip() if agy_ver_proc and agy_ver_proc.returncode == 0 else ""

    agy_srv_proc = _safe_run([agy_exe, "server", "status"], timeout=5.0) if agy_exe else None
    agy_server_status = (
        agy_srv_proc.stdout.strip().replace("Status:", "").strip()
        if agy_srv_proc and agy_srv_proc.stdout.strip()
        else "unknown"
    )

    agy_mcp_proc = _safe_run([agy_exe, "mcp", "list"], timeout=6.0) if agy_exe else None
    agy_mcps = (
        _parse_agy_mcp_list(agy_mcp_proc.stdout)
        if agy_mcp_proc and agy_mcp_proc.returncode == 0
        else []
    )

    agy_quota = get_agy_quota(force_refresh=force_refresh)
    agy_local = get_agy_local_usage()
    agy_settings = _read_json_file(AGY_SETTINGS_PATH)

    claude_account = get_claude_account_status()
    claude_settings = _read_json_file(CLAUDE_SETTINGS_PATH)

    # Read configured Claude MCP server names safely (no secret env values)
    claude_json = _read_json_file(CLAUDE_STATE_JSON_PATH)
    claude_mcps: list[dict[str, str]] = []
    for name, cfg in (claude_json.get("mcpServers") or {}).items():
        if isinstance(cfg, dict):
            claude_mcps.append(
                {
                    "name": str(name),
                    "type": str(cfg.get("type") or "stdio"),
                    "target": str(cfg.get("command") or cfg.get("url") or ""),
                }
            )

    with _scan_lock:
        claude_usage = _claude_scan_state["summary"]
        claude_scanning = bool(_claude_scan_state["running"])
        claude_scan_err = str(_claude_scan_state["last_error"] or "")

    return {
        "ok": True,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "antigravity": {
            "installed": bool(agy_exe),
            "exe": agy_exe,
            "version": agy_version,
            "server_status": agy_server_status,
            "settings_path": str(AGY_SETTINGS_PATH),
            "settings": {k: agy_settings.get(k) for k in AGY_EDITABLE_KEYS if k in agy_settings},
            "mcp_servers": agy_mcps,
            "quota": agy_quota,
            "local_usage": agy_local,
        },
        "claude": {
            "account": claude_account,
            "settings_path": str(CLAUDE_SETTINGS_PATH),
            "settings": {
                "autoCompactWindow": claude_settings.get("autoCompactWindow", 1_000_000),
                "idleCompaction": bool(claude_settings.get("idleCompaction", False)),
                "skipWorkflowUsageWarning": bool(claude_settings.get("skipWorkflowUsageWarning", False)),
                "model_compact_count": len(claude_settings.get("modelSettings") or {}),
            },
            "mcp_servers": claude_mcps,
            "local_usage": claude_usage,
            "scanning": claude_scanning,
            "scan_error": claude_scan_err,
            "official_usage_url": "https://claude.ai/settings/usage",
        },
    }


def update_agy_settings(patch: dict[str, Any]) -> dict[str, Any]:
    """Safely update allowlisted keys in ``~/.gemini/antigravity-cli/settings.json``."""
    existing = _read_json_file(AGY_SETTINGS_PATH)
    for key, val in patch.items():
        if key not in AGY_EDITABLE_KEYS:
            continue
        if key == "allowNonWorkspaceAccess":
            existing[key] = bool(val)
        elif key == "trustedWorkspaces":
            if isinstance(val, list):
                existing[key] = [str(item).strip() for item in val if str(item).strip()]
        else:
            existing[key] = str(val)
    _atomic_write_json(AGY_SETTINGS_PATH, existing)
    return {k: existing.get(k) for k in AGY_EDITABLE_KEYS if k in existing}


def update_claude_settings(patch: dict[str, Any]) -> dict[str, Any]:
    """Safely update allowlisted keys in ``~/.claude/settings.json`` without disturbing other sections."""
    existing = _read_json_file(CLAUDE_SETTINGS_PATH)
    for key, val in patch.items():
        if key not in CLAUDE_EDITABLE_KEYS:
            continue
        if key == "autoCompactWindow":
            # Enforce at least 1M max context per user policy
            num = int(val)
            existing[key] = max(1_000_000, num)
        elif key in ("idleCompaction", "skipWorkflowUsageWarning"):
            existing[key] = bool(val)
    _atomic_write_json(CLAUDE_SETTINGS_PATH, existing)
    return {
        "autoCompactWindow": existing.get("autoCompactWindow", 1_000_000),
        "idleCompaction": bool(existing.get("idleCompaction", False)),
        "skipWorkflowUsageWarning": bool(existing.get("skipWorkflowUsageWarning", False)),
        "model_compact_count": len(existing.get("modelSettings") or {}),
    }
