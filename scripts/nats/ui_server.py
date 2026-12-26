#!/usr/bin/env python3
# /// script
# requires-python = ">=3.14,<3.15"
# dependencies = [
#   "fastapi>=0.115.0",
#   "uvicorn>=0.32.0",
#   "nats-py>=2.9.0",
#   "pg8000>=1.31.0",
# ]
# ///
"""FastAPI + SSE backend for SynapticCommand (AgentWatch + MessageHub).

Runs natively on free-threaded Python 3.14.11t (``GIL_ENABLED=False``) using
pure-Python ``pg8000`` and stdlib ``ctypes`` Windows Credential Manager access.

Serves:
- AgentWatch API: groups, known session binding/discovery, Start/Stop, live SSE turns
- MessageHub API: NATS JetStream + Postgres rooms, 15-min active/inactive board, DMs
- Provider Settings & Usage API: Antigravity, Claude Code, OpenCode, Unsloth Studio, Codex
- Built React TypeScript SPA from ``ui/dist/`` on http://127.0.0.1:8765

Run with:
    uv run --python cpython-3.14.11+freethreaded-windows-x86_64-none scripts/nats/ui_server.py
"""

from __future__ import annotations

import argparse
import asyncio
import base64
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import threading
import time
from typing import Any, Optional
import uuid

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
import uvicorn

import discover_sessions
import file_viewer
import nats_bus
import pg_store
import provider_intel
import session_bridge

REPO_ROOT = Path(__file__).resolve().parents[2]
UI_DIST_DIR = REPO_ROOT / "ui" / "dist"
UPLOADS_DIR = (
    Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "agent-bus" / "uploads"
)
AGY_BRAIN_DIR = Path.home() / ".gemini" / "antigravity-cli" / "brain"
ALLOWED_IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
MAX_UPLOAD_BYTES = 12 * 1024 * 1024
NATS_URL = os.environ.get("NATS_URL", "nats://127.0.0.1:4222")
NATS_STREAM = os.environ.get("NATS_STREAM", "AGENT_BUS")

GROUP_SLUG_RE = re.compile(r"[^a-z0-9_-]+")


def _slugify_group(name: str) -> str:
    base = GROUP_SLUG_RE.sub("-", name.strip().lower()).strip("-")
    return base[:32] or f"group-{uuid.uuid4().hex[:6]}"


store = pg_store.PgMessageStore()
bridge = session_bridge.SessionBridge()
_SERVER_STARTED_AT = datetime.now(timezone.utc).isoformat()
_cache_lock = threading.Lock()
_discover_cache: dict[str, Any] = {"ts": 0.0, "data": None, "refreshing": False}
_models_cache: dict[str, Any] = {"ts": 0.0, "data": None}
_claude_auth_cache: dict[str, Any] = {"ts": 0.0, "data": None}
_file_roots_cache: dict[str, Any] = {"ts": 0.0, "data": None}
_internet_cache: dict[str, Any] = {"ts": 0.0, "data": None, "refreshing": False}
_hub_overview_cache: dict[int, tuple[float, dict[str, Any]]] = {}
_nats_lock: Optional[asyncio.Lock] = None
_shared_nats: dict[str, Any] = {"nc": None, "js": None, "kv": None, "stream_ready": False}


def _probe_internet_sync(timeout: float = 1.2) -> dict[str, Any]:
    """Check WAN TCP reachability and DNS resolution without external dependencies.

    Tests TCP/443 reachability to well-known public anycast endpoints
    (``1.1.1.1``, ``8.8.8.8``) and DNS lookup for ``cloudflare.com``. Never
    touches user credentials or local services.
    """
    connected = False
    latency_ms: Optional[int] = None
    last_err = ""

    for host, port in (("1.1.1.1", 443), ("8.8.8.8", 443)):
        t0 = time.perf_counter()
        try:
            with socket.create_connection((host, port), timeout=timeout):
                latency_ms = max(1, int(round((time.perf_counter() - t0) * 1000.0)))
                connected = True
                last_err = ""
                break
        except OSError as exc:
            last_err = str(exc)

    dns_ok = False
    if connected:
        try:
            socket.getaddrinfo("cloudflare.com", 443, type=socket.SOCK_STREAM)
            dns_ok = True
        except OSError:
            dns_ok = False

    return {
        "connected": connected,
        "dns_ok": dns_ok,
        "latency_ms": latency_ms,
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "error": "" if connected else (last_err or "No internet route"),
    }


def _refresh_internet_background() -> None:
    """Refresh internet connectivity probe on a daemon thread (stale-while-revalidate)."""
    with _cache_lock:
        if _internet_cache["refreshing"]:
            return
        _internet_cache["refreshing"] = True

    def _worker() -> None:
        try:
            snap = _probe_internet_sync()
            with _cache_lock:
                _internet_cache["ts"] = time.monotonic()
                _internet_cache["data"] = snap
        except Exception:
            pass
        finally:
            with _cache_lock:
                _internet_cache["refreshing"] = False

    threading.Thread(target=_worker, name="internet-connectivity-probe", daemon=True).start()


def _get_internet_status(max_age_seconds: float = 20.0, *, force: bool = False) -> dict[str, Any]:
    """Return cached internet connectivity snapshot; never blocks steady-state health calls."""
    if force:
        snap = _probe_internet_sync()
        with _cache_lock:
            _internet_cache["ts"] = time.monotonic()
            _internet_cache["data"] = snap
        return dict(snap)

    now = time.monotonic()
    with _cache_lock:
        cached = _internet_cache["data"]
        age = now - float(_internet_cache["ts"])
    if cached is not None:
        if age >= max_age_seconds:
            _refresh_internet_background()
        return dict(cached)
    snap = _probe_internet_sync()
    with _cache_lock:
        _internet_cache["ts"] = time.monotonic()
        _internet_cache["data"] = snap
    return dict(snap)


def _invalidate_hub_overview_cache() -> None:
    with _cache_lock:
        _hub_overview_cache.clear()


def _get_nats_lock() -> asyncio.Lock:
    global _nats_lock
    if _nats_lock is None:
        _nats_lock = asyncio.Lock()
    return _nats_lock


async def _get_shared_nats() -> tuple[Any, Any]:
    """Return a shared persistent NATS client + JetStream context, reconnecting if closed."""
    nc = _shared_nats["nc"]
    js = _shared_nats["js"]
    if nc is not None and js is not None and nc.is_connected:
        return nc, js
    async with _get_nats_lock():
        nc = _shared_nats["nc"]
        js = _shared_nats["js"]
        if nc is not None and js is not None and nc.is_connected:
            return nc, js
        if nc is not None:
            try:
                await nc.close()
            except Exception:
                pass
        nc, js = await nats_bus.connect_bus(NATS_URL)
        await nats_bus.ensure_stream(js, NATS_STREAM)
        kv = await nats_bus.ensure_presence_kv(js)
        _shared_nats["nc"] = nc
        _shared_nats["js"] = js
        _shared_nats["kv"] = kv
        _shared_nats["stream_ready"] = True
        return nc, js


async def _reset_shared_nats() -> None:
    """Close and clear the shared NATS connection after a transport error or shutdown."""
    async with _get_nats_lock():
        nc = _shared_nats["nc"]
        _shared_nats["nc"] = None
        _shared_nats["js"] = None
        _shared_nats["kv"] = None
        _shared_nats["stream_ready"] = False
        if nc is not None:
            try:
                await nc.close()
            except Exception:
                pass


def _get_cached_models(max_age_seconds: float = 300.0) -> dict[str, Any]:
    now = time.monotonic()
    with _cache_lock:
        if _models_cache["data"] is not None and (now - float(_models_cache["ts"])) < max_age_seconds:
            return _models_cache["data"]
    data = discover_sessions.list_available_models()
    # Only cache when agy models populated (avoid caching a transient cold-start CLI timeout)
    if (data.get("agy") or {}).get("raw") or not discover_sessions.find_agy_exe():
        with _cache_lock:
            _models_cache["ts"] = now
            _models_cache["data"] = data
    return data


def _refresh_discovery_background(limit: int = 60) -> None:
    """Refresh session discovery off the request path (stale-while-revalidate)."""
    with _cache_lock:
        if _discover_cache["refreshing"]:
            return
        _discover_cache["refreshing"] = True

    def _worker() -> None:
        try:
            data = discover_sessions.discover_all(limit)
            with _cache_lock:
                _discover_cache["ts"] = time.monotonic()
                _discover_cache["data"] = data
        except Exception:
            pass
        finally:
            with _cache_lock:
                _discover_cache["refreshing"] = False

    threading.Thread(target=_worker, name="session-discovery-refresh", daemon=True).start()


def _get_cached_discovery(max_age_seconds: float = 20.0) -> dict[str, Any]:
    now = time.monotonic()
    with _cache_lock:
        cached = _discover_cache["data"]
        age = now - float(_discover_cache["ts"])
    if cached is not None:
        if age >= max_age_seconds:
            _refresh_discovery_background(60)
        return cached
    data = discover_sessions.discover_all(60)
    with _cache_lock:
        _discover_cache["ts"] = time.monotonic()
        _discover_cache["data"] = data
    return data


app = FastAPI(title="SynapticCommand", version="1.0.0")
app.add_middleware(GZipMiddleware, minimum_size=1024)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:8765",
        "http://localhost:8765",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def _startup() -> None:
    await asyncio.to_thread(store.ensure_schema)
    provider_intel._trigger_claude_scan_background(force=False)
    # Pre-warm models catalog, discovery, and internet probe on daemon threads so first UI requests are instant
    threading.Thread(target=_get_cached_models, name="models-warmup", daemon=True).start()
    _refresh_discovery_background(60)
    _refresh_internet_background()


@app.on_event("shutdown")
async def _shutdown() -> None:
    await _reset_shared_nats()
    await asyncio.to_thread(store.close)


# --- Request Models ---


class GroupCreate(BaseModel):
    group_id: str = ""
    name: str = Field(min_length=1, max_length=64)
    color: str = "#d97757"


class SessionBindRequest(BaseModel):
    session_id: str = ""
    runtime: str = Field(pattern="^(claude|agy)$")
    group_id: Optional[str] = "default"
    label: str = ""
    cwd: str = ""
    agent_id: str = ""
    model: str = ""
    effort: str = ""
    spawn_new: bool = False


class SessionPatchRequest(BaseModel):
    group_id: Optional[str] = None
    label: Optional[str] = None
    cwd: Optional[str] = None
    agent_id: Optional[str] = None
    model: Optional[str] = None
    effort: Optional[str] = None


class OpenNativeRequest(BaseModel):
    mode: str = Field(default="terminal", pattern="^(terminal|desktop)$")


class OpenExternalFileRequest(BaseModel):
    path: str = Field(min_length=1)
    cwd: str = ""
    mode: str = Field(default="default", pattern="^(default|reveal)$")


class PinCreateRequest(BaseModel):
    turn_key: str = Field(min_length=1)
    role: str = "assistant"
    excerpt: str = ""
    full_text: str = Field(min_length=1)


class GroupNotesUpdateRequest(BaseModel):
    content: str = ""
    updated_by: str = "mark"
    append: bool = False


class AttachmentItem(BaseModel):
    name: str = ""
    path: str = ""
    url: str = ""


class UploadImageRequest(BaseModel):
    filename: str = "screenshot.png"
    content_type: str = "image/png"
    data_base64: str = Field(min_length=1)


class TurnRequest(BaseModel):
    prompt: str = ""
    attachments: list[AttachmentItem] = Field(default_factory=list)
    is_new: bool = False


class ProviderSettingsPatch(BaseModel):
    settings: dict[str, Any] = Field(default_factory=dict)


class StatusLineHookToggle(BaseModel):
    enabled: bool = True


class ProviderEndpointsPatch(BaseModel):
    opencode_url: Optional[str] = None
    unsloth_url: Optional[str] = None


class PreferenceUpdate(BaseModel):
    value: Any


class MacroUpsertRequest(BaseModel):
    macro_id: str = ""
    name: str = Field(min_length=1, max_length=80)
    category: str = "general"
    prompt: str = Field(min_length=1)
    send_immediately: bool = False
    created_by: str = "mark"
    sort_order: int = 50


class RoomCreateRequest(BaseModel):
    room_id: str = Field(min_length=2, max_length=32)
    description: str = ""
    is_private: bool = False
    created_by: str = "mark"


class HubSendRequest(BaseModel):
    scope: str = Field(pattern="^(room|dm)$")
    sender: str = "mark"
    to: str = ""
    room_id: str = "general"
    kind: str = "note"
    thread_id: str = ""
    body: str = Field(min_length=1)


# --- Health & Preferences ---


@app.get("/api/health")
async def api_health(refresh: bool = Query(default=False)) -> dict[str, Any]:
    async def _check_pg() -> dict[str, Any]:
        try:
            return await asyncio.to_thread(store.health)
        except Exception as exc:
            return {"connected": False, "error": str(exc)}

    async def _check_nats() -> tuple[bool, str]:
        try:
            nc, js = await _get_shared_nats()
            await js.stream_info(NATS_STREAM)
            return bool(nc.is_connected), ""
        except Exception as exc:
            await _reset_shared_nats()
            return False, str(exc)

    pg_health, (nats_ok, nats_err), internet = await asyncio.gather(
        _check_pg(),
        _check_nats(),
        asyncio.to_thread(_get_internet_status, 20.0, force=refresh),
    )

    gil_fn = getattr(sys, "_is_gil_enabled", None)
    return {
        "ok": bool(pg_health.get("connected")) and nats_ok,
        "pid": os.getpid(),
        "started_at": _SERVER_STARTED_AT,
        "python": {
            "version": sys.version.split()[0],
            "free_threaded": bool(callable(gil_fn) and not gil_fn()),
            "gil_enabled": bool(gil_fn()) if callable(gil_fn) else True,
        },
        "internet": internet,
        "nats": {"connected": nats_ok, "url": NATS_URL, "error": nats_err},
        "postgres": pg_health,
        "binaries": {
            "agy": discover_sessions.find_agy_exe(),
            "claude": discover_sessions.find_claude_exe(),
        },
        "active_turns": bridge.active_session_ids(),
    }


@app.post("/api/system/restart-backend")
async def api_restart_backend() -> dict[str, Any]:
    """Launch detached ``restart_backend.ps1`` to replace this backend cleanly on port 8765."""
    if os.name != "nt":
        raise HTTPException(status_code=501, detail="Auto-restart helper is Windows-only.")
    script = REPO_ROOT / "scripts" / "nats" / "restart_backend.ps1"
    if not script.is_file():
        raise HTTPException(status_code=404, detail="restart_backend.ps1 not found.")
    # NOTE: Do NOT use DETACHED_PROCESS with Windows PowerShell 5.1 — it silently
    # exits 0 without executing -File. CREATE_NO_WINDOW keeps it hidden and working.
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
        subprocess, "CREATE_NEW_PROCESS_GROUP", 0
    )
    subprocess.Popen(
        [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            str(script),
            "-DelayMs",
            "600",
        ],
        cwd=str(REPO_ROOT),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
    )
    return {"ok": True, "restarting": True, "old_pid": os.getpid()}


@app.get("/api/preferences")
async def api_get_preferences() -> dict[str, Any]:
    prefs = await asyncio.to_thread(store.get_preferences)
    return {"ok": True, "preferences": prefs}


@app.get("/api/models")
async def api_list_models(refresh: bool = False) -> dict[str, Any]:
    if refresh:
        _models_cache["data"] = None
    return await asyncio.to_thread(_get_cached_models, 300.0)


# --- Provider Settings & Usage Telemetry (Antigravity + Claude Code) ---


@app.get("/api/providers/overview")
async def api_provider_overview(refresh: bool = False) -> dict[str, Any]:
    prefs = await asyncio.to_thread(store.get_preferences)
    ep = prefs.get("provider_endpoints") if isinstance(prefs.get("provider_endpoints"), dict) else {}
    opencode_url = str(ep.get("opencode_url") or "http://127.0.0.1:4096")
    unsloth_url = str(ep.get("unsloth_url") or "http://127.0.0.1:8888")
    return await asyncio.to_thread(
        provider_intel.get_provider_overview,
        refresh,
        opencode_url=opencode_url,
        unsloth_url=unsloth_url,
    )


@app.patch("/api/providers/endpoints")
async def api_patch_provider_endpoints(req: ProviderEndpointsPatch) -> dict[str, Any]:
    prefs = await asyncio.to_thread(store.get_preferences)
    cur = dict(prefs.get("provider_endpoints") or {}) if isinstance(prefs.get("provider_endpoints"), dict) else {}
    if req.opencode_url is not None:
        cur["opencode_url"] = req.opencode_url.strip() or "http://127.0.0.1:4096"
    if req.unsloth_url is not None:
        cur["unsloth_url"] = req.unsloth_url.strip() or "http://127.0.0.1:8888"
    await asyncio.to_thread(store.set_preference, "provider_endpoints", cur)
    return {"ok": True, "endpoints": cur}


@app.patch("/api/providers/antigravity/settings")
async def api_patch_agy_settings(req: ProviderSettingsPatch) -> dict[str, Any]:
    saved = await asyncio.to_thread(provider_intel.update_agy_settings, req.settings)
    return {"ok": True, "settings": saved}


@app.patch("/api/providers/claude/settings")
async def api_patch_claude_settings(req: ProviderSettingsPatch) -> dict[str, Any]:
    saved = await asyncio.to_thread(provider_intel.update_claude_settings, req.settings)
    return {"ok": True, "settings": saved}


@app.post("/api/providers/claude/probe-quota")
async def api_probe_claude_quota() -> dict[str, Any]:
    return await asyncio.to_thread(provider_intel.probe_claude_live_quota)


@app.post("/api/providers/claude/statusline-hook")
async def api_toggle_claude_statusline_hook(req: StatusLineHookToggle) -> dict[str, Any]:
    res = await asyncio.to_thread(provider_intel.set_claude_statusline_hook, req.enabled)
    return {"ok": True, **res}


@app.get("/api/sessions/{session_id}/context")
async def api_session_context(session_id: str) -> dict[str, Any]:
    binding = await asyncio.to_thread(store.get_ui_session, session_id)
    if binding is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    runtime = str(binding["runtime"])
    ctx = await asyncio.to_thread(discover_sessions.read_session_context, runtime, session_id)
    override_model = str(binding.get("model") or "")
    override_effort = str(binding.get("effort") or "")
    effective_model = override_model or str(ctx.get("model") or "")
    effective_effort = override_effort or str(ctx.get("inferred_effort") or "")
    provider, model_display, _ = discover_sessions.infer_model_display(effective_model, runtime)
    return {
        "ok": True,
        "context": {
            **ctx,
            "override_model": override_model,
            "override_effort": override_effort,
            "effective_model": effective_model,
            "effective_effort": effective_effort,
            "provider": provider,
            "model_display": model_display,
            "cwd": str(binding.get("cwd") or ctx.get("cwd") or ""),
        },
    }


@app.put("/api/preferences/{key}")
async def api_set_preference(key: str, req: PreferenceUpdate) -> dict[str, Any]:
    saved = await asyncio.to_thread(store.set_preference, key, req.value)
    return {"ok": True, **saved}


# --- Prepacked Macros (AgentCommand Menu) ---


@app.get("/api/macros")
async def api_list_macros(category: str = Query(default="")) -> dict[str, Any]:
    macros = await asyncio.to_thread(store.list_macros, category)
    return {"ok": True, "count": len(macros), "macros": macros}


@app.post("/api/macros")
async def api_upsert_macro(req: MacroUpsertRequest) -> dict[str, Any]:
    mid = req.macro_id.strip() or _slugify_group(req.name)
    macro = await asyncio.to_thread(
        store.upsert_macro,
        macro_id=mid,
        name=req.name,
        prompt=req.prompt,
        category=req.category,
        send_immediately=req.send_immediately,
        created_by=req.created_by,
        sort_order=req.sort_order,
    )
    return {"ok": True, "macro": macro}


@app.delete("/api/macros/{macro_id}")
async def api_delete_macro(macro_id: str) -> dict[str, Any]:
    deleted = await asyncio.to_thread(store.delete_macro, macro_id)
    return {"ok": True, "deleted": deleted, "macro_id": macro_id}


# --- Screenshot Uploads & Local Image Serving ---


def _ext_for_upload(filename: str, content_type: str) -> str:
    ext = Path(filename).suffix.lower()
    if ext in ALLOWED_IMG_EXTS:
        return ext
    ct_map = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/webp": ".webp",
        "image/gif": ".gif",
    }
    return ct_map.get(content_type.lower().split(";")[0].strip(), ".png")


@app.post("/api/uploads")
async def api_upload_image(req: UploadImageRequest) -> dict[str, Any]:
    raw_b64 = req.data_base64.strip()
    if "," in raw_b64 and raw_b64.startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]
    try:
        blob = base64.b64decode(raw_b64, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid base64 image data.") from exc
    if len(blob) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds 12 MiB limit.")
    ext = _ext_for_upload(req.filename, req.content_type)
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    file_id = f"shot_{uuid.uuid4().hex[:14]}{ext}"
    dest = UPLOADS_DIR / file_id
    await asyncio.to_thread(dest.write_bytes, blob)
    return {
        "ok": True,
        "id": file_id,
        "name": req.filename or file_id,
        "path": str(dest),
        "url": f"/api/uploads/{file_id}",
        "bytes": len(blob),
    }


@app.get("/api/uploads/{filename}")
async def api_get_upload(filename: str):
    if not SAFE_FILENAME_RE.fullmatch(filename):
        raise HTTPException(status_code=400, detail="Invalid filename.")
    root = UPLOADS_DIR.resolve()
    target = (root / filename).resolve()
    if target.parent != root or not target.is_file():
        raise HTTPException(status_code=404, detail="Upload not found.")
    return FileResponse(str(target))


@app.get("/api/local-image")
async def api_get_local_image(path: str = Query(min_length=1)):
    target = Path(path).resolve()
    if target.suffix.lower() not in ALLOWED_IMG_EXTS or not target.is_file():
        raise HTTPException(status_code=404, detail="Image not found.")
    allowed_roots = (UPLOADS_DIR.resolve(), AGY_BRAIN_DIR.resolve())
    if not any(target.is_relative_to(r) for r in allowed_roots):
        raise HTTPException(status_code=403, detail="Image path outside allowed upload directories.")
    return FileResponse(str(target))


def _collect_allowed_file_roots(max_age_seconds: float = 15.0) -> list[Path]:
    """Build the current list of allowed workspace roots for the local file viewer (cached)."""
    now = time.monotonic()
    with _cache_lock:
        cached = _file_roots_cache["data"]
        if cached is not None and (now - float(_file_roots_cache["ts"])) < max_age_seconds:
            return list(cached)
    home = Path.home()
    roots: list[Path] = [
        REPO_ROOT,
        UPLOADS_DIR,
        AGY_BRAIN_DIR,
        home / "Desktop",
        home / "PycharmProjects",
        home / "Documents",
        home / "Projects",
        home / "repos",
        home / "src",
    ]
    try:
        for sess in store.list_ui_sessions():
            cwd_str = str(sess.get("cwd") or "").strip()
            if cwd_str:
                roots.append(Path(cwd_str))
    except Exception:
        # Preserve core roots if Postgres is temporarily unreachable.
        pass
    seen: set[Path] = set()
    unique: list[Path] = []
    for root in roots:
        try:
            resolved = root.resolve()
        except OSError:
            continue
        if resolved not in seen:
            seen.add(resolved)
            unique.append(resolved)
    with _cache_lock:
        _file_roots_cache["ts"] = now
        _file_roots_cache["data"] = unique
    return list(unique)


@app.get("/api/files/read")
async def api_read_local_file(
    path: str = Query(min_length=1),
    cwd: str = Query(default=""),
) -> dict[str, Any]:
    """Read an authorized local document for the SynapticCommand side viewer."""
    def _load() -> dict[str, Any]:
        roots = _collect_allowed_file_roots()
        target, line_start, line_end = file_viewer.resolve_and_authorize_file(
            path,
            allowed_roots=roots,
            base_cwd=cwd,
            default_root=REPO_ROOT,
            require_viewable=True,
        )
        return file_viewer.read_document_payload(
            target,
            line_start=line_start,
            line_end=line_end,
        )

    try:
        return await asyncio.to_thread(_load)
    except file_viewer.FileViewerError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to read file: {exc}") from exc


@app.get("/api/files/raw")
async def api_get_raw_local_image(
    path: str = Query(min_length=1),
    cwd: str = Query(default=""),
):
    """Serve an authorized local image file for the SynapticCommand side viewer."""
    def _resolve() -> Path:
        roots = _collect_allowed_file_roots()
        target, _, _ = file_viewer.resolve_and_authorize_file(
            path,
            allowed_roots=roots,
            base_cwd=cwd,
            default_root=REPO_ROOT,
        )
        return target

    try:
        target = await asyncio.to_thread(_resolve)
    except file_viewer.FileViewerError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if target.suffix.lower() not in file_viewer.IMAGE_EXTS:
        raise HTTPException(status_code=400, detail="Raw streaming is limited to image files.")
    return FileResponse(str(target))


@app.post("/api/files/open-external")
async def api_open_external_file(body: OpenExternalFileRequest) -> dict[str, Any]:
    """Open an authorized file in the OS default app or reveal it in Explorer."""
    def _resolve() -> Path:
        roots = _collect_allowed_file_roots()
        target, _, _ = file_viewer.resolve_and_authorize_file(
            body.path,
            allowed_roots=roots,
            base_cwd=body.cwd,
            default_root=REPO_ROOT,
        )
        return target

    try:
        target = await asyncio.to_thread(_resolve)
    except file_viewer.FileViewerError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    try:
        if os.name == "nt":
            if body.mode == "reveal":
                subprocess.Popen(
                    ["explorer.exe", f"/select,{target}"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                os.startfile(str(target))  # type: ignore[attr-defined]
        else:
            opener = "open" if sys.platform == "darwin" else "xdg-open"
            arg = str(target.parent if body.mode == "reveal" else target)
            subprocess.Popen(
                [opener, arg],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to launch external app: {exc}") from exc

    return {"ok": True, "path": str(target), "mode": body.mode}


# --- Claude Code CLI Auth Status & 1-Click Login ---


@app.get("/api/auth/claude/status")
async def api_claude_auth_status(refresh: bool = Query(default=False)) -> dict[str, Any]:
    now = time.monotonic()
    if not refresh:
        with _cache_lock:
            cached = _claude_auth_cache["data"]
            if cached is not None and (now - float(_claude_auth_cache["ts"])) < 60.0:
                return dict(cached)

    exe = discover_sessions.find_claude_exe()
    if not exe:
        return {"ok": False, "loggedIn": False, "error": "claude.exe not found", "claude_exe": None}

    def _check() -> dict[str, Any]:
        try:
            proc = subprocess.run(
                [exe, "auth", "status"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=8,
                check=False,
            )
        except (subprocess.TimeoutExpired, OSError) as exc:
            return {"ok": False, "loggedIn": False, "claude_exe": exe, "error": str(exc)}
        try:
            data = json.loads(proc.stdout.strip() or "{}")
        except json.JSONDecodeError:
            data = {"loggedIn": False, "raw": proc.stdout.strip()[:200]}
        res = {"ok": True, "claude_exe": exe, **data}
        with _cache_lock:
            _claude_auth_cache["ts"] = time.monotonic()
            _claude_auth_cache["data"] = res
        return res

    return await asyncio.to_thread(_check)


@app.post("/api/auth/claude/login")
async def api_claude_auth_login() -> dict[str, Any]:
    exe = discover_sessions.find_claude_exe()
    if not exe:
        raise HTTPException(status_code=404, detail="claude.exe not found on this machine.")
    with _cache_lock:
        _claude_auth_cache["ts"] = 0.0
        _claude_auth_cache["data"] = None
    provider_intel.invalidate_provider_caches()
    if os.name == "nt":
        subprocess.Popen(
            ["powershell.exe", "-NoExit", "-Command", f'& "{exe}" auth login'],
            creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
        )
        return {
            "ok": True,
            "launched": True,
            "message": "Opened a PowerShell window running `claude auth login`. Complete sign-in in your browser, then click Recheck.",
        }
    raise HTTPException(status_code=501, detail="Interactive login launcher is Windows-only; run `claude auth login` in terminal.")


@app.post("/api/providers/claude/logout")
async def api_claude_auth_logout() -> dict[str, Any]:
    with _cache_lock:
        _claude_auth_cache["ts"] = 0.0
        _claude_auth_cache["data"] = None
    return await asyncio.to_thread(provider_intel.logout_claude)


@app.post("/api/providers/antigravity/login")
async def api_agy_auth_login() -> dict[str, Any]:
    exe = discover_sessions.find_agy_exe()
    if not exe:
        raise HTTPException(status_code=404, detail="agy.exe not found on this machine.")
    provider_intel.invalidate_provider_caches()
    if os.name == "nt":
        subprocess.Popen(
            ["powershell.exe", "-NoExit", "-Command", f'& "{exe}" login'],
            creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
        )
        return {
            "ok": True,
            "launched": True,
            "message": "Opened a PowerShell window running `agy login`. Complete sign-in in your browser, then click Recheck.",
        }
    raise HTTPException(status_code=501, detail="Interactive login launcher is Windows-only; run `agy login` in terminal.")


@app.post("/api/providers/antigravity/logout")
async def api_agy_auth_logout() -> dict[str, Any]:
    return await asyncio.to_thread(provider_intel.logout_agy)


# --- AgentWatch: Groups ---


@app.get("/api/groups")
async def api_list_groups() -> dict[str, Any]:
    groups = await asyncio.to_thread(store.list_ui_groups)
    return {"ok": True, "groups": groups}


@app.post("/api/groups")
async def api_create_group(req: GroupCreate) -> dict[str, Any]:
    gid = req.group_id.strip() or _slugify_group(req.name)
    group = await asyncio.to_thread(store.upsert_ui_group, gid, req.name.strip(), req.color)
    return {"ok": True, "group": group}


@app.delete("/api/groups/{group_id}")
async def api_delete_group(group_id: str) -> dict[str, Any]:
    try:
        deleted = await asyncio.to_thread(store.delete_ui_group, group_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "deleted": deleted, "group_id": group_id}


@app.get("/api/groups/{group_id}/notes")
async def api_get_group_notes(group_id: str) -> dict[str, Any]:
    notes = await asyncio.to_thread(store.get_group_notes, group_id)
    return {"ok": True, "notes": notes}


@app.put("/api/groups/{group_id}/notes")
async def api_save_group_notes(group_id: str, req: GroupNotesUpdateRequest) -> dict[str, Any]:
    notes = await asyncio.to_thread(
        store.save_group_notes, group_id, req.content, req.updated_by, append=req.append
    )
    return {"ok": True, "notes": notes}


# --- AgentWatch: Pinned / Starred Messages ---


@app.get("/api/sessions/{session_id}/pins")
async def api_list_pins(session_id: str) -> dict[str, Any]:
    pins = await asyncio.to_thread(store.list_pins, session_id)
    return {"ok": True, "pins": pins}


@app.post("/api/sessions/{session_id}/pins")
async def api_create_pin(session_id: str, req: PinCreateRequest) -> dict[str, Any]:
    excerpt = req.excerpt.strip() or req.full_text.strip().replace("\n", " ")[:180]
    pin = await asyncio.to_thread(
        store.upsert_pin,
        pin_id=f"pin_{uuid.uuid4().hex[:12]}",
        session_id=session_id,
        turn_key=req.turn_key,
        role=req.role,
        excerpt=excerpt,
        full_text=req.full_text,
    )
    return {"ok": True, "pin": pin}


@app.delete("/api/sessions/{session_id}/pins/{pin_id}")
async def api_delete_pin(session_id: str, pin_id: str) -> dict[str, Any]:
    deleted = await asyncio.to_thread(store.delete_pin, pin_id)
    return {"ok": True, "deleted": deleted, "pin_id": pin_id}


# --- AgentWatch: Discovery & Session Bindings ---


@app.get("/api/sessions/discover")
async def api_discover_sessions(limit: int = Query(default=60, ge=1, le=150)) -> dict[str, Any]:
    import time

    data = await asyncio.to_thread(discover_sessions.discover_all, limit)
    _discover_cache["ts"] = time.monotonic()
    _discover_cache["data"] = data
    return data


@app.get("/api/sessions")
async def api_list_sessions() -> dict[str, Any]:
    bound = await asyncio.to_thread(store.list_ui_sessions)
    # Never block or fail /api/sessions if external CLI discovery is slow or times out
    try:
        discovered = (
            _discover_cache["data"]
            if (_discover_cache["data"] is not None and bridge.active_session_ids())
            else await asyncio.to_thread(_get_cached_discovery, 20.0)
        ) or {"sessions": []}
    except Exception:
        discovered = _discover_cache["data"] or {"sessions": []}
    disc_map = {str(s["session_id"]): s for s in discovered.get("sessions", [])}
    active_ids = set(bridge.active_session_ids())

    enriched = []
    for item in bound:
        sid = str(item["session_id"])
        meta = disc_map.get(sid, {})
        enriched.append(
            {
                **item,
                "busy": sid in active_ids,
                "discovered_title": meta.get("title", ""),
                "preview": meta.get("preview", ""),
                "modified_at": meta.get("modified_at") or item.get("updated_at"),
                "git_branch": meta.get("git_branch", ""),
                "cwd": item.get("cwd") or meta.get("cwd") or "",
                "has_disk_transcript": bool(meta.get("transcript_path")),
            }
        )
    return {"ok": True, "sessions": enriched}


def _is_placeholder_label(label: str, runtime: str, session_id: str) -> bool:
    """Return True when ``label`` is blank or an auto-generated placeholder."""
    clean = label.strip().lower()
    if not clean:
        return True
    if clean in ("new antigravity chat", "new claude chat", "new chat", "untitled chat"):
        return True
    return clean == f"{runtime}-{session_id[:8]}".lower()


@app.post("/api/sessions/bind")
async def api_bind_session(req: SessionBindRequest) -> dict[str, Any]:
    sid = req.session_id.strip()
    if req.spawn_new or not sid:
        sid = str(uuid.uuid4())
    resolved_model, resolved_effort = bridge._ensure_max_context_model(
        req.runtime, req.model, req.effort
    )
    target_group = (req.group_id or "").strip() or ("unsorted" if req.spawn_new else "default")
    default_label = (
        f"New {'Claude' if req.runtime == 'claude' else 'Antigravity'} Chat"
        if req.spawn_new
        else f"{req.runtime}-{sid[:8]}"
    )
    clean_label = req.label.strip() or default_label
    clean_agent_id = req.agent_id.strip()
    row = await asyncio.to_thread(
        store.bind_ui_session,
        session_id=sid,
        runtime=req.runtime,
        group_id=target_group,
        label=clean_label,
        cwd=req.cwd.strip(),
        agent_id=clean_agent_id,
        model=resolved_model,
        effort=resolved_effort,
        desired_state="running",
    )
    if req.spawn_new and clean_agent_id:
        try:
            await asyncio.to_thread(
                store.register_agent,
                agent_id=clean_agent_id,
                display_name=clean_label,
                runtime=req.runtime,
                role="session-worker",
            )
            await asyncio.to_thread(store.join_room, "general", clean_agent_id)
        except Exception:
            pass
    return {"ok": True, "session": row, "is_new": req.spawn_new}


@app.patch("/api/sessions/{session_id}")
async def api_patch_session(session_id: str, req: SessionPatchRequest) -> dict[str, Any]:
    existing = await asyncio.to_thread(store.get_ui_session, session_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    updated = await asyncio.to_thread(
        store.bind_ui_session,
        session_id=session_id,
        runtime=str(existing["runtime"]),
        group_id=req.group_id if req.group_id is not None else (str(existing["group_id"]) if existing.get("group_id") else None),
        label=req.label if req.label is not None else str(existing.get("label", "")),
        cwd=req.cwd if req.cwd is not None else str(existing.get("cwd", "")),
        agent_id=req.agent_id if req.agent_id is not None else str(existing.get("agent_id", "")),
        model=req.model if req.model is not None else str(existing.get("model", "")),
        effort=req.effort if req.effort is not None else str(existing.get("effort", "")),
        desired_state=str(existing.get("desired_state", "running")),
    )
    return {"ok": True, "session": updated}


@app.post("/api/sessions/{session_id}/open-native")
async def api_open_native_session(session_id: str, req: OpenNativeRequest) -> dict[str, Any]:
    existing = await asyncio.to_thread(store.get_ui_session, session_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    runtime = str(existing["runtime"])
    cwd = str(existing.get("cwd") or "")
    work_dir = cwd if cwd and Path(cwd).exists() else str(REPO_ROOT)

    if os.name != "nt":
        raise HTTPException(status_code=501, detail="Native launcher is Windows-only.")

    if runtime == "claude":
        exe = discover_sessions.find_claude_exe()
        if not exe:
            raise HTTPException(status_code=404, detail="claude.exe not found.")
        if req.mode == "desktop":
            subprocess.Popen([exe, "--desktop", "--resume", session_id], cwd=work_dir)
            return {"ok": True, "mode": "desktop", "runtime": "claude"}
        ps_cmd = f'Set-Location -LiteralPath "{work_dir}"; & "{exe}" --resume "{session_id}"'
        subprocess.Popen(
            ["powershell.exe", "-NoExit", "-Command", ps_cmd],
            creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
        )
        return {"ok": True, "mode": "terminal", "runtime": "claude"}

    exe = discover_sessions.find_agy_exe()
    if not exe:
        raise HTTPException(status_code=404, detail="agy.exe not found.")
    ps_cmd = f'Set-Location -LiteralPath "{work_dir}"; & "{exe}" --conversation "{session_id}"'
    subprocess.Popen(
        ["powershell.exe", "-NoExit", "-Command", ps_cmd],
        creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
    )
    return {"ok": True, "mode": "terminal", "runtime": "agy"}


@app.delete("/api/sessions/{session_id}")
async def api_unbind_session(session_id: str) -> dict[str, Any]:
    await bridge.stop_session(session_id)
    removed = await asyncio.to_thread(store.unbind_ui_session, session_id)
    return {"ok": True, "unbound": removed, "session_id": session_id}


@app.post("/api/sessions/{session_id}/start")
async def api_start_session(session_id: str) -> dict[str, Any]:
    updated = await asyncio.to_thread(store.set_ui_session_state, session_id, "running")
    if updated is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    return {"ok": True, "session": updated, "busy": bridge.is_busy(session_id)}


@app.post("/api/sessions/{session_id}/interrupt")
async def api_interrupt_session(session_id: str) -> dict[str, Any]:
    """Cancel ONLY the active turn subprocess while keeping the session running/ready."""
    existing = await asyncio.to_thread(store.get_ui_session, session_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    stop_res = await bridge.stop_session(session_id)
    return {"ok": True, "session": existing, "stop_result": stop_res, "busy": bridge.is_busy(session_id)}


@app.post("/api/sessions/{session_id}/stop")
async def api_stop_session(session_id: str) -> dict[str, Any]:
    """Pause the session (cancels any active turn and blocks sends until resumed)."""
    stop_res = await bridge.stop_session(session_id)
    updated = await asyncio.to_thread(store.set_ui_session_state, session_id, "stopped")
    if updated is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    return {"ok": True, "session": updated, "stop_result": stop_res}


@app.get("/api/sessions/{session_id}/transcript")
async def api_session_transcript(
    session_id: str,
    request: Request,
    limit: int = Query(default=120, ge=1, le=400),
    since_minutes: Optional[int] = Query(default=None, ge=1, le=525600),
) -> Response:
    meta = await asyncio.to_thread(store.get_ui_session_transcript_meta, session_id)
    if meta is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    runtime = str(meta["runtime"])
    disk_mtime_ns, disk_size = await asyncio.to_thread(
        discover_sessions.get_transcript_file_sig, runtime, session_id
    )
    active_turn = bridge.get_active_snapshot(session_id)
    is_busy = bridge.is_busy(session_id)
    active_sig = (
        f"{len(str(active_turn.get('text') or ''))}:{len(active_turn.get('tools') or [])}"
        if active_turn
        else "idle"
    )
    # When time-window filtering is enabled, rotate the ETag bucket every 30s so aging turns expire
    time_bucket = int(time.time() // 30) if (since_minutes and since_minutes > 0) else 0
    etag = (
        f'W/"{session_id}:{disk_mtime_ns}:{disk_size}:{meta.get("turn_count", 0)}:'
        f'{meta.get("latest_turn_at", "")}:{meta.get("desired_state", "running")}:'
        f'{int(is_busy)}:{active_sig}:{limit}:{since_minutes or 0}:{time_bucket}"'
    )
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "no-cache"})

    try:
        disk_turns = await asyncio.to_thread(
            discover_sessions.read_transcript, runtime, session_id, limit
        )
    except OSError:
        disk_turns = []

    # Only query Postgres app_turns strictly newer than the last disk turn so we never
    # ship hundreds of KB of duplicate historical turns that the UI would discard anyway.
    created_after: Optional[datetime] = None
    if disk_turns:
        last_ts = str(disk_turns[-1].get("timestamp") or "").strip()
        if last_ts:
            try:
                parsed_last = datetime.fromisoformat(last_ts.replace("Z", "+00:00"))
                if parsed_last.tzinfo is None:
                    parsed_last = parsed_last.replace(tzinfo=timezone.utc)
                created_after = parsed_last + timedelta(milliseconds=1500)
            except ValueError:
                created_after = None

    app_turns = await asyncio.to_thread(
        store.list_ui_turns, session_id, limit, created_after=created_after
    )
    now_utc = datetime.now(timezone.utc)
    disk_turns, ignored_disk = discover_sessions.filter_items_since_minutes(
        disk_turns, "timestamp", since_minutes, now=now_utc
    )
    app_turns, ignored_app = discover_sessions.filter_items_since_minutes(
        app_turns, "created_at", since_minutes, now=now_utc
    )
    payload = {
        "ok": True,
        "session_id": session_id,
        "runtime": runtime,
        "busy": is_busy,
        "active_turn": active_turn,
        "desired_state": meta.get("desired_state", "running"),
        "disk_turns": disk_turns,
        "app_turns": app_turns,
        "ignored_older_count": ignored_disk if ignored_disk > 0 else ignored_app,
    }
    return JSONResponse(content=payload, headers={"ETag": etag, "Cache-Control": "no-cache"})


async def _publish_session_event_best_effort(session_id: str, payload: dict[str, Any]) -> None:
    try:
        nc, _ = await _get_shared_nats()
        await nc.publish(
            f"sessions.{session_id}.out",
            json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        )
    except Exception:
        await _reset_shared_nats()


@app.post("/api/sessions/{session_id}/turn")
async def api_session_turn(session_id: str, req: TurnRequest) -> StreamingResponse:
    binding = await asyncio.to_thread(store.get_ui_session, session_id)
    if binding is None:
        raise HTTPException(status_code=404, detail="Session binding not found.")
    if binding.get("desired_state") == "stopped":
        raise HTTPException(
            status_code=409,
            detail="Session is stopped. Click Start before sending a message.",
        )

    clean_prompt = req.prompt.strip()
    attachments = [a.model_dump() for a in req.attachments if a.path or a.url]
    if not clean_prompt and not attachments:
        raise HTTPException(status_code=400, detail="Provide a message or attach at least one screenshot.")

    effective_prompt = clean_prompt or "Please inspect the attached screenshot(s)."
    valid_paths = [str(a["path"]) for a in attachments if a.get("path")]
    if valid_paths:
        listing = "\n".join(f"- {p}" for p in valid_paths)
        effective_prompt = (
            f"{effective_prompt}\n\n"
            f"[Attached screenshot(s) saved locally — inspect using your file/image reading tool:\n{listing}\n]"
        )

    runtime = str(binding["runtime"])
    cwd = str(binding.get("cwd") or "")
    label = str(binding.get("label") or "")
    agent_id = str(binding.get("agent_id") or "")
    model = str(binding.get("model") or "")
    effort = str(binding.get("effort") or "")
    turn_id = str(uuid.uuid4())

    # If the bound session does not yet exist on disk, auto-switch to spawn/new mode for both runtimes
    has_disk = bool(await asyncio.to_thread(discover_sessions.read_transcript, runtime, session_id, 1))
    is_new = req.is_new or (not has_disk)

    # Auto-title unnamed newly created chats cleanly from the first prompt
    if is_new and clean_prompt and _is_placeholder_label(label, runtime, session_id):
        auto_title = " ".join(clean_prompt.splitlines()[0].split())[:52]
        if auto_title:
            label = auto_title
            await asyncio.to_thread(
                store.bind_ui_session,
                session_id=session_id,
                runtime=runtime,
                group_id=str(binding["group_id"]) if binding.get("group_id") else None,
                label=auto_title,
                cwd=cwd,
                agent_id=agent_id,
                model=model,
                effort=effort,
                desired_state=str(binding.get("desired_state", "running")),
            )

    await asyncio.to_thread(
        store.record_ui_turn,
        turn_id=turn_id,
        session_id=session_id,
        runtime=runtime,
        prompt=clean_prompt or "(screenshot)",
        attachments=attachments,
        status="running",
    )

    async def event_stream():
        tools_used: list[str] = []
        text_parts: list[str] = []
        turn_stats: dict[str, Any] = {}
        error_text = ""
        final_status = "done"
        resolved_sid = session_id

        yield f"data: {json.dumps({'type': 'turn_created', 'turn_id': turn_id, 'session_id': session_id})}\n\n"
        async for ev in bridge.stream_turn(
            runtime=runtime,
            session_id=session_id,
            prompt=effective_prompt,
            cwd=cwd,
            is_new=is_new,
            label=label,
            agent_id=agent_id,
            model=model,
            effort=effort,
        ):
            etype = ev.get("type")
            if isinstance(ev.get("stats"), dict) and ev["stats"]:
                turn_stats.update(ev["stats"])
            if etype == "delta" and isinstance(ev.get("text"), str):
                text_parts.append(ev["text"])
            elif etype == "tool" and ev.get("name"):
                tname = str(ev["name"])
                if tname not in tools_used:
                    tools_used.append(tname)
            elif etype in ("session", "result") and isinstance(ev.get("session_id"), str) and ev["session_id"]:
                candidate_sid = str(ev["session_id"]).strip()
                if candidate_sid and candidate_sid != resolved_sid:
                    prev_sid = resolved_sid
                    await asyncio.to_thread(store.rekey_ui_session, prev_sid, candidate_sid)
                    resolved_sid = candidate_sid
                    yield f"data: {json.dumps({'type': 'session_rebound', 'old_session_id': prev_sid, 'session_id': resolved_sid})}\n\n"
            elif etype == "error":
                final_status = "error"
                error_text = str(ev.get("error") or error_text)
            elif etype == "done" and ev.get("stopped"):
                final_status = "stopped"

            yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
            if etype in ("started", "result", "error", "done"):
                asyncio.create_task(_publish_session_event_best_effort(resolved_sid, ev))

        await asyncio.to_thread(
            store.record_ui_turn,
            turn_id=turn_id,
            session_id=resolved_sid,
            runtime=runtime,
            prompt=clean_prompt or "(screenshot)",
            response_text="".join(text_parts) or error_text,
            tools_used=tools_used,
            attachments=attachments,
            stats=turn_stats,
            status=final_status,
        )

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# --- MessageHub (NATS + Postgres Bus View, Live SSE Stream & Send) ---


@app.get("/api/hub/stream")
async def api_hub_stream(request: Request) -> StreamingResponse:
    """Push real-time NATS rooms.> and agents.> events to MessageHub & unread badge."""

    async def event_gen():
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=200)
        nc = None
        subs = []
        try:
            nc, _ = await nats_bus.connect_bus(NATS_URL)

            async def on_msg(msg) -> None:
                raw = msg.data.decode("utf-8", errors="replace")
                try:
                    env = json.loads(raw)
                except json.JSONDecodeError:
                    env = {"raw": raw}
                item = {"type": "message", "subject": msg.subject, "envelope": env}
                if not queue.full():
                    queue.put_nowait(item)

            subs.append(await nc.subscribe("rooms.>", cb=on_msg))
            subs.append(await nc.subscribe("agents.>", cb=on_msg))
            yield f"data: {json.dumps({'type': 'connected'})}\n\n"

            while not await request.is_disconnected():
                try:
                    ev = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        except Exception as exc:
            yield f"data: {json.dumps({'type': 'error', 'error': str(exc)})}\n\n"
        finally:
            for s in subs:
                try:
                    await s.unsubscribe()
                except Exception:
                    pass
            if nc is not None:
                try:
                    await nc.close()
                except Exception:
                    pass

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/hub/overview")
async def api_hub_overview(
    window: int = Query(default=15, ge=1, le=1440),
    refresh: bool = Query(default=False),
) -> dict[str, Any]:
    now_mono = time.monotonic()
    if not refresh:
        with _cache_lock:
            hit = _hub_overview_cache.get(window)
            if hit is not None and (now_mono - hit[0]) < 2.0:
                return hit[1]

    board, rooms, pg_health = await asyncio.to_thread(store.get_hub_overview_snapshot, window)

    nats_summary: dict[str, Any] = {"connected": False}
    try:
        nc, js = await _get_shared_nats()
        all_agents = [
            *(str(a["agent_id"]) for a in board["active"]),
            *(str(a["agent_id"]) for a in board["inactive"]),
        ]

        async def _inbox_pending(aid: str) -> tuple[str, int]:
            try:
                ci = await js.consumer_info(NATS_STREAM, nats_bus.consumer_name(aid))
                return aid, int(ci.num_pending)
            except Exception:
                return aid, 0

        si, kv_live, inbox_pairs = await asyncio.gather(
            js.stream_info(NATS_STREAM),
            nats_bus.list_live_kv_agents(js, kv=_shared_nats["kv"]),
            asyncio.gather(*(_inbox_pending(aid) for aid in all_agents)),
        )
        nats_summary = {
            "connected": nc.is_connected,
            "url": NATS_URL,
            "stream": si.config.name,
            "subjects": si.config.subjects,
            "messages": si.state.messages,
            "consumer_count": si.state.consumer_count,
            "presence_kv_active": kv_live,
            "inbox_pending": dict(inbox_pairs),
        }
    except Exception as exc:
        await _reset_shared_nats()
        nats_summary = {"connected": False, "error": str(exc)}

    result = {
        "ok": True,
        "board": board,
        "rooms": rooms,
        "nats": nats_summary,
        "postgres": pg_health,
    }
    with _cache_lock:
        _hub_overview_cache[window] = (time.monotonic(), result)
    return result


@app.get("/api/hub/messages")
async def api_hub_messages(
    scope: str = Query(default="room", pattern="^(room|dm|all)$"),
    room_id: str = Query(default="general"),
    agent: str = Query(default=""),
    query: str = Query(default=""),
    limit: int = Query(default=60, ge=1, le=200),
    since_minutes: Optional[int] = Query(default=None, ge=1, le=525600),
) -> dict[str, Any]:
    if scope == "room":
        rows = await asyncio.to_thread(store.list_room_history, room_id, limit, None)
    elif scope == "dm":
        rows = await asyncio.to_thread(
            store.search_messages, query=query, agent=agent, room_id="", viewer=None, limit=limit
        )
        rows = [r for r in reversed(rows) if r.get("scope") == "dm"]
    else:
        rows = await asyncio.to_thread(
            store.search_messages, query=query, agent=agent, room_id="", viewer=None, limit=limit
        )
        rows = list(reversed(rows))
    rows, ignored_older = discover_sessions.filter_items_since_minutes(
        rows, "created_at", since_minutes
    )
    return {
        "ok": True,
        "scope": scope,
        "count": len(rows),
        "messages": rows,
        "ignored_older_count": ignored_older,
    }


@app.post("/api/hub/rooms")
async def api_hub_create_room(req: RoomCreateRequest) -> dict[str, Any]:
    try:
        clean_room = nats_bus.validate_slug(req.room_id, "room_id")
        creator = nats_bus.validate_slug(req.created_by, "created_by")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    record = await asyncio.to_thread(
        store.create_room,
        clean_room,
        description=req.description,
        is_private=req.is_private,
        created_by=creator,
    )
    _invalidate_hub_overview_cache()
    return {"ok": True, "room": record}


@app.post("/api/hub/send")
async def api_hub_send(req: HubSendRequest) -> dict[str, Any]:
    try:
        sender = nats_bus.validate_slug(req.sender, "sender")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    ns = argparse.Namespace(
        url=NATS_URL,
        stream=NATS_STREAM,
        sender=sender,
        to=req.to,
        room=req.room_id,
        kind=req.kind,
        thread=req.thread_id,
        reply_to="",
        idempotency_key="",
        window=15,
        body=req.body,
        body_file=None,
    )
    try:
        if req.scope == "room":
            res = await nats_bus.cmd_room_post(ns)
        else:
            res = await nats_bus.cmd_send(ns)
        _invalidate_hub_overview_cache()
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# --- Static React SPA Hosting ---

if UI_DIST_DIR.exists():
    assets_dir = UI_DIST_DIR / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail=f"API route not found: /{full_path}")
        candidate = UI_DIST_DIR / full_path
        if full_path and candidate.is_file():
            return FileResponse(str(candidate))
        return FileResponse(str(UI_DIST_DIR / "index.html"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Run SynapticCommand backend + UI server.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
