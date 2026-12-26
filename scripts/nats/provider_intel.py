#!/usr/bin/env python3
"""Provider usage telemetry and safe settings management for Antigravity and Claude Code.

Uses strictly documented CLI commands (``agy usage --json``, ``agy --version``,
``agy mcp list``, ``agy server status``, ``claude auth status``, ``claude --version``)
and user-owned local settings/transcript files under ``~/.gemini/`` and ``~/.claude/``.
Never reads credential/secret files or contacts undocumented endpoints.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import concurrent.futures
import json
import os
from pathlib import Path
import socket
import subprocess
import threading
import time
from typing import Any, Optional
import urllib.error
import urllib.parse
import urllib.request

import discover_sessions

AGY_SETTINGS_PATH = Path.home() / ".gemini" / "antigravity-cli" / "settings.json"
CLAUDE_SETTINGS_PATH = Path.home() / ".claude" / "settings.json"
CLAUDE_STATE_JSON_PATH = Path.home() / ".claude.json"
USAGE_CACHE_PATH = (
    Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    / "agent-bus"
    / "provider_usage_cache.json"
)
CLAUDE_RATE_LIMITS_PATH = (
    Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    / "agent-bus"
    / "claude_rate_limits.json"
)
CLAUDE_STATUSLINE_SCRIPT = Path(__file__).resolve().parent / "claude_statusline_hook.py"
OPENCODE_CONFIG_DIR = Path.home() / ".config" / "opencode"
UNSLOTH_HOME_DIR = Path.home() / ".unsloth"
CODEX_HOME_DIR = Path.home() / ".codex"


def _probe_loopback_http(url: str, timeout: float = 1.0) -> dict[str, Any]:
    """Perform a safe loopback-only HTTP GET health probe (never follows external hosts)."""
    clean = url.strip()
    if not clean.startswith(("http://127.0.0.1", "http://localhost")):
        return {"reachable": False, "status_code": 0, "error": "Only loopback URLs (127.0.0.1 / localhost) are probed."}
    if not _is_loopback_port_open(clean, timeout=0.18):
        return {"reachable": False, "status_code": 0, "data": None, "error": "Port not listening"}
    try:
        req = urllib.request.Request(clean, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(32768).decode("utf-8", errors="replace")
            parsed: Any = None
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = raw[:300]
            return {"reachable": True, "status_code": int(resp.status), "data": parsed, "error": ""}
    except urllib.error.HTTPError as exc:
        return {"reachable": True, "status_code": int(exc.code), "data": None, "error": f"HTTP {exc.code}"}
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        return {"reachable": False, "status_code": 0, "data": None, "error": str(exc)}


def _find_opencode_exe() -> Optional[str]:
    """Locate ``opencode`` CLI executable without inspecting credentials."""
    import shutil

    found = shutil.which("opencode")
    if found:
        return found
    for cand in (
        Path.home() / ".opencode" / "bin" / "opencode.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "opencode" / "opencode.exe",
    ):
        if cand.is_file():
            return str(cand)
    return None


def _find_unsloth_exe() -> Optional[str]:
    """Locate ``unsloth`` Studio CLI executable."""
    import shutil

    found = shutil.which("unsloth")
    if found:
        return found
    cand = UNSLOTH_HOME_DIR / "studio" / "bin" / "unsloth.exe"
    return str(cand) if cand.is_file() else None


def _find_codex_exe() -> Optional[str]:
    """Locate ``codex`` CLI executable if installed on PATH."""
    import shutil

    return shutil.which("codex")


def get_opencode_status(server_url: str = "http://127.0.0.1:4096") -> dict[str, Any]:
    """Inspect OpenCode binary, config presence, and optional headless server health.

    Never reads ``service.json`` or any credential/auth files.
    """
    exe = _find_opencode_exe()
    version = ""
    if exe:
        version = str(
            _cached_cli_value(
                f"ver:{exe}",
                lambda: (p.stdout.strip() if (p := _safe_run([exe, "--version"], 5.0)) and p.returncode == 0 else ""),
            )
            or ""
        )

    base = server_url.rstrip("/") or "http://127.0.0.1:4096"
    if _is_loopback_port_open(base, timeout=0.18):
        probe = _probe_loopback_http(f"{base}/global/health", timeout=1.0)
        if not probe["reachable"]:
            probe = _probe_loopback_http(f"{base}/session", timeout=1.0)
    else:
        probe = {"reachable": False, "status_code": 0, "error": "Headless server not running on configured port"}

    return {
        "installed": bool(exe),
        "exe": exe,
        "version": version,
        "config_dir": str(OPENCODE_CONFIG_DIR),
        "config_exists": (OPENCODE_CONFIG_DIR / "opencode.json").is_file(),
        "server_url": base,
        "server_online": bool(probe["reachable"]),
        "server_status_code": probe["status_code"],
        "server_error": "" if probe["reachable"] else "Headless server not running on configured port",
        "start_command": f"opencode serve --hostname 127.0.0.1 --port {base.rsplit(':', 1)[-1] if ':' in base else '4096'}",
    }


def get_unsloth_status(server_url: str = "http://127.0.0.1:8888") -> dict[str, Any]:
    """Inspect Unsloth Studio CLI, local inference runtimes, and live Studio API models."""
    exe = _find_unsloth_exe()
    version = ""
    if exe:
        version = str(
            _cached_cli_value(
                f"ver:{exe}",
                lambda: (p.stdout.strip() if (p := _safe_run([exe, "--version"], 6.0)) and p.returncode == 0 else ""),
            )
            or ""
        )

    engines = [
        name
        for name in ("llama.cpp", "whisper.cpp", "audio.cpp")
        if (UNSLOTH_HOME_DIR / name).exists()
    ]

    base = server_url.rstrip("/") or "http://127.0.0.1:8888"
    online = False
    loaded_models: list[str] = []
    if _is_loopback_port_open(base, timeout=0.18):
        models_probe = _probe_loopback_http(f"{base}/v1/models", timeout=1.0)
        online = bool(models_probe["reachable"])
        if online and isinstance(models_probe.get("data"), dict):
            for item in models_probe["data"].get("data") or []:
                if isinstance(item, dict) and item.get("id"):
                    loaded_models.append(str(item["id"]))
        if not online:
            health_probe = _probe_loopback_http(f"{base}/health", timeout=1.0)
            online = bool(health_probe["reachable"])

    port_str = base.rsplit(":", 1)[-1] if ":" in base else "8888"
    return {
        "installed": bool(exe),
        "exe": exe,
        "version": version,
        "home_dir": str(UNSLOTH_HOME_DIR),
        "engines": engines,
        "server_url": base,
        "server_online": online,
        "loaded_models": loaded_models,
        "start_command": f"unsloth studio run --host 127.0.0.1 --port {port_str} --api-only",
    }


def get_codex_status() -> dict[str, Any]:
    """Return lightweight placeholder status for Codex without reading auth files."""
    exe = _find_codex_exe()
    version = ""
    if exe:
        version = str(
            _cached_cli_value(
                f"ver:{exe}",
                lambda: (p.stdout.strip() if (p := _safe_run([exe, "--version"], 5.0)) and p.returncode == 0 else ""),
            )
            or ""
        )
    return {
        "placeholder": True,
        "installed": bool(exe),
        "exe": exe,
        "version": version,
        "home_dir": str(CODEX_HOME_DIR),
        "home_exists": CODEX_HOME_DIR.exists(),
    }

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
_agy_usage_file_cache: dict[tuple[str, int, int], list[tuple[float, str, int, int, int]]] = {}
_static_cli_cache: dict[str, tuple[float, Any]] = {}
_overview_cache: dict[str, Any] = {"ts": 0.0, "key": "", "data": None}


def _cached_cli_value(key: str, fn: Any, ttl_seconds: float = 300.0, force: bool = False) -> Any:
    """Cache slow static CLI version/MCP metadata for ``ttl_seconds``."""
    now = time.monotonic()
    hit = _static_cli_cache.get(key)
    if not force and hit is not None and (now - hit[0]) < ttl_seconds:
        return hit[1]
    val = fn()
    _static_cli_cache[key] = (now, val)
    return val


def _is_loopback_port_open(base_url: str, timeout: float = 0.2) -> bool:
    """Fast TCP check on loopback so closed ports fail in <=200ms instead of multi-second retries."""
    parsed = urllib.parse.urlparse(base_url.strip())
    host = parsed.hostname or ""
    if host not in ("127.0.0.1", "localhost"):
        return False
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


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
    """Aggregate rolling 5-hour and 7-day Antigravity local transcript usage.

    Caches parsed per-file ``(timestamp_epoch, model, in, cache_read, out)`` rows
    by ``(path, mtime_ns, size)`` so unchanged transcripts resolve in O(1) I/O.
    """
    now_utc = datetime.now(timezone.utc)
    cut_5h_ts = (now_utc - timedelta(hours=5)).timestamp()
    cut_7d_ts = (now_utc - timedelta(days=7)).timestamp()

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
                st = tpath.stat()
            except OSError:
                continue
            if st.st_mtime < cut_7d_ts:
                continue
            cid = tpath.parent.parent.parent.name
            ckey = (str(tpath), st.st_mtime_ns, st.st_size)
            with _scan_lock:
                rows = _agy_usage_file_cache.get(ckey)
            if rows is None:
                parsed_rows: list[tuple[float, str, int, int, int]] = []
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
                            if ts is None:
                                continue
                            ts_ep = ts.timestamp()
                            if ts_ep < cut_7d_ts:
                                continue
                            in_t = int(obj.get("input_tokens") or 0)
                            cr_t = int(obj.get("cache_read_tokens") or 0)
                            out_t = int(obj.get("output_tokens") or 0)
                            if in_t == 0 and cr_t == 0 and out_t == 0:
                                continue
                            mdl = str(obj.get("model") or "unknown")
                            parsed_rows.append((ts_ep, mdl, in_t, cr_t, out_t))
                except OSError:
                    continue
                with _scan_lock:
                    if len(_agy_usage_file_cache) >= 256:
                        _agy_usage_file_cache.pop(next(iter(_agy_usage_file_cache)))
                    _agy_usage_file_cache[ckey] = parsed_rows
                rows = parsed_rows

            for ts_ep, mdl, in_t, cr_t, out_t in rows:
                if ts_ep < cut_7d_ts:
                    continue
                tot = in_t + cr_t + out_t
                targets = (b7, b5) if ts_ep >= cut_5h_ts else (b7,)
                for bucket in targets:
                    bucket["turns"] += 1
                    bucket["sessions"].add(cid)
                    bucket["input_tokens"] += in_t
                    bucket["cache_read_tokens"] += cr_t
                    bucket["output_tokens"] += out_t
                    bucket["total_tokens"] += tot
                    bucket["models"][mdl] = bucket["models"].get(mdl, 0) + tot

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

    def _scan_one_claude_file(p: Path) -> Optional[tuple[str, dict[str, Any]]]:
        key = str(p)
        try:
            st = p.stat()
        except OSError:
            return None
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
                        msg_id = str(msg.get("id") or obj.get("requestId") or obj.get("uuid") or "")
                        if not msg_id:
                            msg_id = f"ts_{ts_epoch:.3f}_{out_t}"
                        prev = records.get(msg_id)
                        if prev is None or out_t >= int(prev[5]):
                            records[msg_id] = [ts_epoch, mdl, in_t, cc_t, cr_t, out_t]
                    offset = fh.tell()
            except OSError:
                pass

        pruned = {mid: rec for mid, rec in records.items() if float(rec[0]) >= cut_7d_ts}
        return key, {"offset": offset, "size": size, "records": pruned}

    # Parallel multi-core scan (runs truly lock-free across CPU cores on Python 3.14t)
    workers = min(8, max(2, len(files_7d), os.cpu_count() or 4))
    if len(files_7d) > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
            for item in ex.map(_scan_one_claude_file, files_7d):
                if item is not None:
                    next_cache[item[0]] = item[1]
    elif len(files_7d) == 1:
        item = _scan_one_claude_file(files_7d[0])
        if item is not None:
            next_cache[item[0]] = item[1]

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


def _format_epoch_utc(epoch_sec: Any) -> str:
    """Convert Unix epoch seconds to ISO-8601 UTC string."""
    if not isinstance(epoch_sec, (int, float)) or epoch_sec <= 0:
        return ""
    try:
        return datetime.fromtimestamp(float(epoch_sec), tz=timezone.utc).isoformat()
    except (OSError, OverflowError, ValueError):
        return ""


def _normalize_utilization_pct(raw: Any) -> Optional[float]:
    """Normalize utilization (0..1 fraction or 0..100 percentage) to 0..100 percentage."""
    if not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    if 0.0 <= val <= 1.0:
        val *= 100.0
    return round(max(0.0, min(100.0, val)), 1)


def record_claude_rate_limit_event(event: dict[str, Any], source: str = "stream_json") -> dict[str, Any]:
    """Persist an official Claude Code ``rate_limit_event`` frame into ``CLAUDE_RATE_LIMITS_PATH``.

    Merges ``unifiedWindows`` and top-level ``rate_limit_info`` cleanly so both
    ``five_hour`` and ``seven_day`` windows accumulate without overwriting each other.
    """
    info = event.get("rate_limit_info") if isinstance(event.get("rate_limit_info"), dict) else event
    if not isinstance(info, dict):
        return {}

    now_iso = datetime.now(timezone.utc).isoformat()
    snap = _read_json_file(CLAUDE_RATE_LIMITS_PATH)
    windows: dict[str, Any] = dict(snap.get("windows") or {})

    # Parse unifiedWindows map if provided by Claude Code
    unified = info.get("unifiedWindows")
    if isinstance(unified, dict):
        for wkey, wval in unified.items():
            if not isinstance(wval, dict):
                continue
            used = _normalize_utilization_pct(wval.get("utilization"))
            resets_at = wval.get("resetsAt") or wval.get("resets_at")
            windows[str(wkey)] = {
                "used_percentage": used,
                "remaining_percentage": round(max(0.0, 100.0 - used), 1) if used is not None else None,
                "resets_at": int(resets_at) if isinstance(resets_at, (int, float)) else None,
                "status": str(wval.get("status") or info.get("status") or "allowed"),
                "surpassed_threshold": wval.get("surpassedThreshold"),
                "source": source,
                "updated_at": now_iso,
            }

    # Also capture primary rateLimitType entry
    rl_type = str(info.get("rateLimitType") or info.get("rate_limit_type") or "").strip()
    if rl_type:
        used = _normalize_utilization_pct(info.get("utilization"))
        resets_at = info.get("resetsAt") or info.get("resets_at")
        existing = windows.get(rl_type) if isinstance(windows.get(rl_type), dict) else {}
        windows[rl_type] = {
            "used_percentage": used if used is not None else existing.get("used_percentage"),
            "remaining_percentage": (
                round(max(0.0, 100.0 - used), 1)
                if used is not None
                else existing.get("remaining_percentage")
            ),
            "resets_at": int(resets_at) if isinstance(resets_at, (int, float)) else existing.get("resets_at"),
            "status": str(info.get("status") or existing.get("status") or "allowed"),
            "surpassed_threshold": info.get("surpassedThreshold", existing.get("surpassed_threshold")),
            "source": source,
            "updated_at": now_iso,
        }

    snap["windows"] = windows
    snap["status"] = str(info.get("status") or snap.get("status") or "allowed")
    if "overageEnabled" in info:
        snap["overage_enabled"] = bool(info.get("overageEnabled"))
    if info.get("overageDisabledReason"):
        snap["overage_disabled_reason"] = str(info.get("overageDisabledReason"))
    snap["source"] = source
    snap["updated_at"] = now_iso
    try:
        _atomic_write_json(CLAUDE_RATE_LIMITS_PATH, snap)
    except OSError:
        pass
    return snap


def get_claude_live_quota() -> dict[str, Any]:
    """Read the last captured official Claude 5h/7d rate-limit snapshot with live countdowns."""
    snap = _read_json_file(CLAUDE_RATE_LIMITS_PATH)
    raw_windows = snap.get("windows") if isinstance(snap.get("windows"), dict) else {}
    now_utc = datetime.now(timezone.utc)
    now_ts = now_utc.timestamp()
    buckets: list[dict[str, Any]] = []

    ordered_keys = [
        ("five_hour", "5-Hour Window"),
        ("seven_day", "Weekly Window"),
        ("seven_day_opus", "Weekly Opus"),
        ("seven_day_sonnet", "Weekly Sonnet"),
    ]
    seen: set[str] = set()
    for key, label in ordered_keys:
        entry = raw_windows.get(key)
        if not isinstance(entry, dict):
            continue
        seen.add(key)
        resets_at = entry.get("resets_at")
        reset_iso = _format_epoch_utc(resets_at)
        expired = isinstance(resets_at, (int, float)) and float(resets_at) <= now_ts
        used = entry.get("used_percentage")
        rem = entry.get("remaining_percentage")
        if expired:
            used = 0.0
            rem = 100.0
        buckets.append(
            {
                "id": key,
                "name": label,
                "window": "5h" if key == "five_hour" else "weekly",
                "used_percent": float(used) if isinstance(used, (int, float)) else None,
                "remaining_percent": float(rem) if isinstance(rem, (int, float)) else None,
                "status": "reset" if expired else str(entry.get("status") or "allowed"),
                "reset_time": reset_iso,
                "reset_in": "window reset" if expired else _format_reset_countdown(reset_iso, now_utc),
                "source": str(entry.get("source") or snap.get("source") or ""),
                "updated_at": str(entry.get("updated_at") or snap.get("updated_at") or ""),
            }
        )

    for key, entry in raw_windows.items():
        if key in seen or not isinstance(entry, dict):
            continue
        resets_at = entry.get("resets_at")
        reset_iso = _format_epoch_utc(resets_at)
        used = entry.get("used_percentage")
        rem = entry.get("remaining_percentage")
        buckets.append(
            {
                "id": str(key),
                "name": str(key).replace("_", " ").title(),
                "window": str(key),
                "used_percent": float(used) if isinstance(used, (int, float)) else None,
                "remaining_percent": float(rem) if isinstance(rem, (int, float)) else None,
                "status": str(entry.get("status") or "allowed"),
                "reset_time": reset_iso,
                "reset_in": _format_reset_countdown(reset_iso, now_utc),
                "source": str(entry.get("source") or snap.get("source") or ""),
                "updated_at": str(entry.get("updated_at") or snap.get("updated_at") or ""),
            }
        )

    return {
        "available": len(buckets) > 0,
        "buckets": buckets,
        "status": str(snap.get("status") or ""),
        "overage_enabled": snap.get("overage_enabled"),
        "overage_disabled_reason": str(snap.get("overage_disabled_reason") or ""),
        "source": str(snap.get("source") or ""),
        "updated_at": str(snap.get("updated_at") or ""),
    }


def is_claude_statusline_hook_enabled() -> bool:
    """Return True if ``~/.claude/settings.json`` points ``statusLine`` to our hook script."""
    cfg = _read_json_file(CLAUDE_SETTINGS_PATH)
    sl = cfg.get("statusLine")
    if not isinstance(sl, dict):
        return False
    cmd = str(sl.get("command") or "")
    return "claude_statusline_hook.py" in cmd


def set_claude_statusline_hook(enabled: bool) -> dict[str, Any]:
    """Enable or disable our official Claude Code ``statusLine`` quota hook in ``~/.claude/settings.json``."""
    cfg = _read_json_file(CLAUDE_SETTINGS_PATH)
    if enabled:
        import sys as _sys

        py_exe = _sys.executable or "python"
        cmd = f'"{py_exe}" "{CLAUDE_STATUSLINE_SCRIPT}"'
        cfg["statusLine"] = {"type": "command", "command": cmd}
    else:
        sl = cfg.get("statusLine")
        if isinstance(sl, dict) and "claude_statusline_hook.py" in str(sl.get("command") or ""):
            cfg.pop("statusLine", None)
    _atomic_write_json(CLAUDE_SETTINGS_PATH, cfg)
    return {"enabled": is_claude_statusline_hook_enabled(), "script": str(CLAUDE_STATUSLINE_SCRIPT)}


def probe_claude_live_quota() -> dict[str, Any]:
    """Run a minimal bare Haiku CLI turn on explicit user demand to fetch live ``rate_limit_event``.

    Uses ``--bare --model haiku --max-turns 1 --no-session-persistence`` so no plugins
    or persistent sessions are created, and works even when Claude Desktop is closed.
    """
    exe = discover_sessions.find_claude_exe()
    if not exe:
        return {"ok": False, "error": "claude.exe not found", "live_quota": get_claude_live_quota()}

    proc = _safe_run(
        [
            exe,
            "-p",
            "--model",
            "haiku",
            "--max-turns",
            "1",
            "--tools",
            "",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
            "Reply with: ok",
        ],
        timeout=25.0,
    )
    if proc is None:
        return {"ok": False, "error": "Claude probe timed out", "live_quota": get_claude_live_quota()}

    captured = 0
    err_msg = ""
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("type") == "rate_limit_event":
            record_claude_rate_limit_event(obj, source="live_probe")
            captured += 1
        elif obj.get("type") == "result" and obj.get("is_error"):
            err_msg = str(obj.get("result") or "Claude probe error")

    return {
        "ok": proc.returncode == 0 and not err_msg,
        "captured_events": captured,
        "error": err_msg or (proc.stderr.strip() if proc.returncode != 0 else ""),
        "live_quota": get_claude_live_quota(),
    }


def invalidate_provider_caches() -> None:
    """Clear in-memory provider overview and quota caches (e.g. after sign-in/out)."""
    _agy_quota_cache["ts"] = 0.0
    _agy_quota_cache["data"] = None
    _overview_cache["ts"] = 0.0
    _overview_cache["data"] = None


def get_agy_auth_status() -> dict[str, Any]:
    """Check official Antigravity CLI sign-in state via ``agy login --status``."""
    exe = discover_sessions.find_agy_exe()
    if not exe:
        return {"installed": False, "loggedIn": False, "summary": "", "email": ""}
    proc = _safe_run([exe, "login", "--status"], timeout=6.0)
    if proc is None:
        return {"installed": True, "loggedIn": False, "summary": "Status check timed out", "email": ""}
    text = (proc.stdout or proc.stderr or "").strip()
    logged_in = proc.returncode == 0
    email = ""
    if "Signed in as " in text:
        after = text.split("Signed in as ", 1)[1].strip()
        email = after.split(" ", 1)[0].strip()
    return {
        "installed": True,
        "loggedIn": logged_in,
        "summary": text or ("Signed in" if logged_in else "Not signed in"),
        "email": email,
    }


def logout_agy() -> dict[str, Any]:
    """Sign out of Antigravity CLI via ``agy logout`` and invalidate caches."""
    exe = discover_sessions.find_agy_exe()
    if not exe:
        return {"ok": False, "error": "agy.exe not found"}
    proc = _safe_run([exe, "logout"], timeout=10.0)
    invalidate_provider_caches()
    if proc is None:
        return {"ok": False, "error": "agy logout timed out"}
    out = (proc.stdout or proc.stderr or "").strip()
    return {"ok": proc.returncode == 0, "message": out or "Signed out of Antigravity CLI."}


def logout_claude() -> dict[str, Any]:
    """Sign out of Claude Code CLI via ``claude auth logout`` and invalidate caches."""
    exe = discover_sessions.find_claude_exe()
    if not exe:
        return {"ok": False, "error": "claude.exe not found"}
    proc = _safe_run([exe, "auth", "logout"], timeout=10.0)
    invalidate_provider_caches()
    if proc is None:
        return {"ok": False, "error": "claude auth logout timed out"}
    out = (proc.stdout or proc.stderr or "").strip()
    return {"ok": proc.returncode == 0, "message": out or "Signed out of Claude Code CLI."}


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


def get_provider_overview(
    force_refresh: bool = False,
    *,
    opencode_url: str = "http://127.0.0.1:4096",
    unsloth_url: str = "http://127.0.0.1:8888",
) -> dict[str, Any]:
    """Return unified Usage, Account, Runtime, and Settings snapshot for all providers.

    Runs independent CLI and loopback probes in parallel and caches static version/MCP
    metadata so cold loads stay ~1-2s and cached polls return in milliseconds.
    """
    _trigger_claude_scan_background(force=force_refresh)

    cache_key = f"{opencode_url}|{unsloth_url}"
    now_mono = time.monotonic()
    if (
        not force_refresh
        and _overview_cache["data"] is not None
        and _overview_cache["key"] == cache_key
        and (now_mono - float(_overview_cache["ts"])) < 15.0
    ):
        cached_copy = dict(_overview_cache["data"])
        with _scan_lock:
            claude_usage = _claude_scan_state["summary"]
            claude_scanning = bool(_claude_scan_state["running"])
            claude_scan_err = str(_claude_scan_state["last_error"] or "")
        cached_claude = dict(cached_copy["claude"])
        cached_claude["live_quota"] = get_claude_live_quota()
        cached_claude["local_usage"] = claude_usage
        cached_claude["scanning"] = claude_scanning
        cached_claude["scan_error"] = claude_scan_err
        cached_claude["settings"] = {
            **cached_claude["settings"],
            "statusline_hook_enabled": is_claude_statusline_hook_enabled(),
        }
        cached_copy["claude"] = cached_claude
        return cached_copy

    agy_exe = discover_sessions.find_agy_exe()

    def _get_agy_meta() -> tuple[str, str, list[dict[str, str]]]:
        if not agy_exe:
            return "", "missing", []
        ver = str(
            _cached_cli_value(
                f"ver:{agy_exe}",
                lambda: (p.stdout.strip() if (p := _safe_run([agy_exe, "--version"], 5.0)) and p.returncode == 0 else ""),
                force=force_refresh,
            )
            or ""
        )
        srv_p = _safe_run([agy_exe, "server", "status"], timeout=4.0)
        srv = srv_p.stdout.strip().replace("Status:", "").strip() if srv_p and srv_p.stdout.strip() else "unknown"
        mcps = _cached_cli_value(
            f"mcp:{agy_exe}",
            lambda: (
                _parse_agy_mcp_list(p.stdout)
                if (p := _safe_run([agy_exe, "mcp", "list"], 6.0)) and p.returncode == 0
                else []
            ),
            force=force_refresh,
        )
        return ver, srv, mcps

    with concurrent.futures.ThreadPoolExecutor(max_workers=7) as ex:
        f_agy_meta = ex.submit(_get_agy_meta)
        f_agy_auth = ex.submit(get_agy_auth_status)
        f_agy_quota = ex.submit(get_agy_quota, force_refresh)
        f_agy_local = ex.submit(get_agy_local_usage)
        f_claude_acct = ex.submit(get_claude_account_status)
        f_opencode = ex.submit(get_opencode_status, opencode_url)
        f_unsloth = ex.submit(get_unsloth_status, unsloth_url)
        f_codex = ex.submit(get_codex_status)

        agy_version, agy_server_status, agy_mcps = f_agy_meta.result()
        agy_auth = f_agy_auth.result()
        agy_quota = f_agy_quota.result()
        agy_local = f_agy_local.result()
        claude_account = f_claude_acct.result()
        opencode_info = f_opencode.result()
        unsloth_info = f_unsloth.result()
        codex_info = f_codex.result()

    agy_settings = _read_json_file(AGY_SETTINGS_PATH)
    claude_settings = _read_json_file(CLAUDE_SETTINGS_PATH)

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

    result = {
        "ok": True,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "antigravity": {
            "installed": bool(agy_exe),
            "exe": agy_exe,
            "version": agy_version,
            "server_status": agy_server_status,
            "account": agy_auth,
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
                "statusline_hook_enabled": is_claude_statusline_hook_enabled(),
            },
            "mcp_servers": claude_mcps,
            "live_quota": get_claude_live_quota(),
            "local_usage": claude_usage,
            "scanning": claude_scanning,
            "scan_error": claude_scan_err,
            "official_usage_url": "https://claude.ai/settings/usage",
        },
        "opencode": opencode_info,
        "unsloth": unsloth_info,
        "codex": codex_info,
    }
    _overview_cache["ts"] = time.monotonic()
    _overview_cache["key"] = cache_key
    _overview_cache["data"] = result
    return result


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
