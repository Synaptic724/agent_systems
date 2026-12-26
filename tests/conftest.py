"""Shared pytest fixtures and deterministic in-memory test doubles for SynapticCommand."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import types
from typing import Any, Optional
from unittest import mock

from fastapi.testclient import TestClient
import pytest

import discover_sessions
import ui_server


class FakePgStore:
    """In-memory deterministic double for ``pg_store.PgMessageStore``."""

    def __init__(self) -> None:
        now = datetime.now(timezone.utc).isoformat()
        self.groups: dict[str, dict[str, Any]] = {
            "unsorted": {"group_id": "unsorted", "name": "Unsorted Chats", "color": "#7c8496", "sort_order": -10, "created_at": now},
            "default": {"group_id": "default", "name": "Workspace", "color": "#d97757", "sort_order": 0, "created_at": now},
        }
        self.sessions: dict[str, dict[str, Any]] = {}
        self.turns: dict[str, list[dict[str, Any]]] = {}
        self.pins: dict[str, list[dict[str, Any]]] = {}
        self.macros: dict[str, dict[str, Any]] = {}
        self.notes: dict[str, dict[str, Any]] = {}
        self.prefs: dict[str, Any] = {}
        self.rooms: dict[str, dict[str, Any]] = {
            "general": {
                "room_id": "general",
                "description": "Default room",
                "is_private": False,
                "created_by": "system",
                "members": ["gemini_1", "gemini_2"],
                "message_count": 0,
            }
        }
        self.messages: list[dict[str, Any]] = []
        self.list_ui_turns_calls: list[dict[str, Any]] = []

    def ensure_schema(self) -> None:
        pass

    def close(self) -> None:
        pass

    def health(self) -> dict[str, Any]:
        return {
            "connected": True,
            "host": "127.0.0.1",
            "port": 5433,
            "database": "agent_bus_test",
            "agents_total": 2,
            "agents_active_15m": 1,
            "rooms_total": len(self.rooms),
            "messages_total": len(self.messages),
            "messages_unacked": 0,
            "messages_acked": len(self.messages),
        }

    def get_hub_overview_snapshot(
        self, active_minutes: int = 15
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        board = {
            "active_window_minutes": active_minutes,
            "active_count": 1,
            "inactive_count": 1,
            "active": [{"agent_id": "gemini_2", "status": "online", "active": True, "rooms": ["general"]}],
            "inactive": [{"agent_id": "gemini_1", "status": "idle", "active": False, "rooms": ["general"]}],
        }
        return board, list(self.rooms.values()), self.health()

    def list_ui_groups(self) -> list[dict[str, Any]]:
        return sorted(self.groups.values(), key=lambda g: (int(g.get("sort_order", 0)), str(g["group_id"])))

    def upsert_ui_group(self, group_id: str, name: str, color: str = "#d97757") -> dict[str, Any]:
        row = {
            "group_id": group_id,
            "name": name,
            "color": color,
            "sort_order": 10,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        self.groups[group_id] = row
        return dict(row)

    def delete_ui_group(self, group_id: str) -> bool:
        if group_id in ("default", "unsorted"):
            raise ValueError(f"Built-in group '{group_id}' cannot be deleted.")
        return self.groups.pop(group_id, None) is not None

    def list_ui_sessions(self) -> list[dict[str, Any]]:
        return [dict(s) for s in self.sessions.values()]

    def get_ui_session(self, session_id: str) -> Optional[dict[str, Any]]:
        row = self.sessions.get(session_id)
        return dict(row) if row is not None else None

    def get_ui_session_transcript_meta(self, session_id: str) -> Optional[dict[str, Any]]:
        row = self.sessions.get(session_id)
        if row is None:
            return None
        sess_turns = self.turns.get(session_id, [])
        latest_at = sess_turns[-1]["created_at"] if sess_turns else ""
        return {
            "session_id": session_id,
            "runtime": row["runtime"],
            "desired_state": row.get("desired_state", "running"),
            "updated_at": row.get("updated_at", ""),
            "turn_count": len(sess_turns),
            "latest_turn_at": latest_at,
        }

    def bind_ui_session(
        self,
        *,
        session_id: str,
        runtime: str,
        group_id: Optional[str] = "default",
        label: str = "",
        cwd: str = "",
        agent_id: str = "",
        model: str = "",
        effort: str = "",
        desired_state: str = "running",
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        prev = self.sessions.get(session_id, {})
        row = {
            "session_id": session_id,
            "runtime": runtime,
            "group_id": group_id,
            "label": label or prev.get("label", ""),
            "cwd": cwd,
            "agent_id": agent_id,
            "model": model,
            "effort": effort,
            "desired_state": desired_state,
            "created_at": prev.get("created_at", now),
            "updated_at": now,
        }
        self.sessions[session_id] = row
        return dict(row)

    def set_ui_session_state(self, session_id: str, desired_state: str) -> Optional[dict[str, Any]]:
        row = self.sessions.get(session_id)
        if row is None:
            return None
        row["desired_state"] = desired_state
        row["updated_at"] = datetime.now(timezone.utc).isoformat()
        return dict(row)

    def unbind_ui_session(self, session_id: str) -> bool:
        return self.sessions.pop(session_id, None) is not None

    def register_agent(self, **kwargs: Any) -> dict[str, Any]:
        return dict(kwargs)

    def join_room(self, room_id: str, agent_id: str) -> dict[str, Any]:
        return {"room_id": room_id, "agent_id": agent_id}

    def list_ui_turns(
        self,
        session_id: str,
        limit: int = 50,
        *,
        created_after: Optional[datetime] = None,
    ) -> list[dict[str, Any]]:
        self.list_ui_turns_calls.append(
            {"session_id": session_id, "limit": limit, "created_after": created_after}
        )
        rows = list(self.turns.get(session_id, []))
        if created_after is not None:
            filtered: list[dict[str, Any]] = []
            for r in rows:
                ts = datetime.fromisoformat(str(r["created_at"]).replace("Z", "+00:00"))
                if ts > created_after:
                    filtered.append(r)
            rows = filtered
        return rows[-limit:]

    def list_macros(self, category: str = "") -> list[dict[str, Any]]:
        rows = list(self.macros.values())
        if category.strip():
            rows = [m for m in rows if m["category"] == category.strip().lower()]
        return sorted(rows, key=lambda m: (int(m["sort_order"]), str(m["name"])))

    def upsert_macro(
        self,
        *,
        macro_id: str,
        name: str,
        prompt: str,
        category: str = "general",
        send_immediately: bool = False,
        created_by: str = "mark",
        sort_order: int = 50,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        row = {
            "macro_id": macro_id,
            "name": name.strip(),
            "category": (category or "general").strip().lower(),
            "prompt": prompt,
            "send_immediately": bool(send_immediately),
            "created_by": created_by,
            "sort_order": int(sort_order),
            "created_at": now,
            "updated_at": now,
        }
        self.macros[macro_id] = row
        return dict(row)

    def delete_macro(self, macro_id: str) -> bool:
        return self.macros.pop(macro_id, None) is not None

    def get_preferences(self) -> dict[str, Any]:
        return dict(self.prefs)

    def set_preference(self, key: str, value: Any) -> dict[str, Any]:
        self.prefs[key] = value
        return {"key": key, "value": value}

    def list_room_history(
        self, room_id: str, limit: int = 30, viewer: Optional[str] = None
    ) -> list[dict[str, Any]]:
        rows = [m for m in self.messages if m.get("scope") == "room" and m.get("room_id") == room_id]
        return rows[-limit:]

    def search_messages(
        self,
        *,
        query: str = "",
        agent: str = "",
        room_id: str = "",
        viewer: Optional[str] = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        return list(reversed(self.messages[-limit:]))

    def create_room(
        self,
        room_id: str,
        *,
        description: str = "",
        is_private: bool = False,
        created_by: str = "system",
    ) -> dict[str, Any]:
        row = {
            "room_id": room_id,
            "description": description,
            "is_private": is_private,
            "created_by": created_by,
            "members": [],
            "message_count": 0,
        }
        self.rooms[room_id] = row
        return dict(row)


class FakeNatsClient:
    """Minimal async NATS client double."""

    is_connected = True

    async def publish(self, subject: str, payload: bytes) -> None:
        pass

    async def close(self) -> None:
        self.is_connected = False


class FakeJetStream:
    """Minimal async JetStream double."""

    async def stream_info(self, stream_name: str) -> Any:
        return types.SimpleNamespace(
            config=types.SimpleNamespace(name=stream_name, subjects=["agents.>", "rooms.>"]),
            state=types.SimpleNamespace(messages=42, consumer_count=4),
        )

    async def consumer_info(self, stream_name: str, consumer: str) -> Any:
        return types.SimpleNamespace(num_pending=2 if "gemini_2" in consumer else 0)


class FakePresenceKv:
    """Empty KV double exercising the fast-path status check."""

    async def status(self) -> Any:
        return types.SimpleNamespace(values=0)

    async def keys(self) -> list[str]:
        return []


@pytest.fixture(autouse=True)
def reset_module_caches() -> None:
    """Clear in-process caches between tests so runs are deterministic and order-independent."""
    with discover_sessions._TRANSCRIPT_CACHE_LOCK:
        discover_sessions._TRANSCRIPT_CACHE.clear()
        discover_sessions._CONTEXT_CACHE.clear()
        discover_sessions._CLAUDE_PATH_CACHE.clear()
        discover_sessions._CLAUDE_META_CACHE.clear()
    with discover_sessions._EXE_CACHE_LOCK:
        discover_sessions._EXE_CACHE.clear()
    with ui_server._cache_lock:
        ui_server._discover_cache.update({"ts": 0.0, "data": {"sessions": []}, "refreshing": False})
        ui_server._models_cache.update({"ts": 0.0, "data": None})
        ui_server._claude_auth_cache.update({"ts": 0.0, "data": None})
        ui_server._file_roots_cache.update({"ts": 0.0, "data": None})
        ui_server._internet_cache.update({"ts": 0.0, "data": None, "refreshing": False})
        ui_server._hub_overview_cache.clear()


@pytest.fixture
def fake_store() -> FakePgStore:
    return FakePgStore()


@pytest.fixture
def api_client(fake_store: FakePgStore, tmp_path: Path):
    """FastAPI TestClient backed by FakePgStore, FakeNatsClient, and isolated tmp workspace."""
    fake_nc = FakeNatsClient()
    fake_js = FakeJetStream()
    fake_kv = FakePresenceKv()

    async def _fake_shared_nats() -> tuple[Any, Any]:
        ui_server._shared_nats["kv"] = fake_kv
        return fake_nc, fake_js

    fake_internet = {
        "connected": True,
        "dns_ok": True,
        "latency_ms": 9,
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "error": "",
    }

    with (
        mock.patch.object(ui_server, "store", fake_store),
        mock.patch.object(ui_server, "_get_shared_nats", side_effect=_fake_shared_nats),
        mock.patch.object(ui_server, "_probe_internet_sync", return_value=fake_internet),
        mock.patch.object(ui_server, "_collect_allowed_file_roots", return_value=[tmp_path.resolve()]),
        mock.patch.object(ui_server, "REPO_ROOT", tmp_path.resolve()),
        mock.patch.object(discover_sessions, "find_agy_exe", return_value="agy.exe"),
        mock.patch.object(discover_sessions, "find_claude_exe", return_value="claude.exe"),
    ):
        client = TestClient(ui_server.app, raise_server_exceptions=True)
        yield client, fake_store, tmp_path
