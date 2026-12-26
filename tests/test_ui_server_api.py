"""FastAPI TestClient HTTP contract tests for scripts/nats/ui_server.py."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from unittest import mock

import pytest

import discover_sessions
import ui_server

pytestmark = pytest.mark.api


def test_health_includes_internet_nats_pg_and_binaries(api_client) -> None:
    client, _store, _tmp = api_client
    resp = client.get("/api/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["internet"]["connected"] is True
    assert data["internet"]["dns_ok"] is True
    assert data["internet"]["latency_ms"] == 9
    assert data["nats"]["connected"] is True
    assert data["postgres"]["connected"] is True
    assert data["binaries"]["agy"] == "agy.exe"
    assert data["binaries"]["claude"] == "claude.exe"


def test_groups_crud_and_builtin_protection(api_client) -> None:
    client, _store, _tmp = api_client

    r_list = client.get("/api/groups")
    assert r_list.status_code == 200
    ids = [g["group_id"] for g in r_list.json()["groups"]]
    assert "default" in ids and "unsorted" in ids

    r_create = client.post("/api/groups", json={"name": "MelderOps", "color": "#4f86f7"})
    assert r_create.status_code == 200
    gid = r_create.json()["group"]["group_id"]
    assert gid == "melderops"

    r_del_builtin = client.delete("/api/groups/unsorted")
    assert r_del_builtin.status_code == 400

    r_del = client.delete(f"/api/groups/{gid}")
    assert r_del.status_code == 200
    assert r_del.json()["deleted"] is True


def test_session_lifecycle_bind_patch_pause_resume_interrupt_unbind(api_client) -> None:
    client, _store, _tmp = api_client

    r_bind = client.post(
        "/api/sessions/bind",
        json={
            "runtime": "claude",
            "group_id": "unsorted",
            "label": "Test Worker",
            "model": "opus",
            "effort": "high",
            "spawn_new": True,
        },
    )
    assert r_bind.status_code == 200
    sess = r_bind.json()["session"]
    sid = sess["session_id"]
    assert sess["model"] == "opus[1m]"  # 1M max context enforced on bare alias
    assert sess["group_id"] == "unsorted"

    r_patch = client.patch(f"/api/sessions/{sid}", json={"label": "Renamed Worker", "group_id": "default"})
    assert r_patch.status_code == 200
    assert r_patch.json()["session"]["label"] == "Renamed Worker"
    assert r_patch.json()["session"]["group_id"] == "default"

    r_stop = client.post(f"/api/sessions/{sid}/stop")
    assert r_stop.status_code == 200
    assert r_stop.json()["session"]["desired_state"] == "stopped"

    r_start = client.post(f"/api/sessions/{sid}/start")
    assert r_start.status_code == 200
    assert r_start.json()["session"]["desired_state"] == "running"

    r_int = client.post(f"/api/sessions/{sid}/interrupt")
    assert r_int.status_code == 200
    assert r_int.json()["busy"] is False

    r_del = client.delete(f"/api/sessions/{sid}")
    assert r_del.status_code == 200
    assert r_del.json()["unbound"] is True

    r_missing = client.get(f"/api/sessions/{sid}/transcript")
    assert r_missing.status_code == 404


def test_transcript_etag_304_since_minutes_and_created_after_optimization(api_client) -> None:
    client, store, _tmp = api_client
    now = datetime.now(timezone.utc)
    old_ts = (now - timedelta(hours=3)).isoformat()
    recent_ts = (now - timedelta(minutes=5)).isoformat()
    sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

    store.bind_ui_session(session_id=sid, runtime="agy", label="Perf Session")
    store.turns[sid] = [
        {"turn_id": "t1", "prompt": "old", "response_text": "old resp", "tools_used": [], "created_at": old_ts, "status": "done"},
        {"turn_id": "t2", "prompt": "recent", "response_text": "recent resp", "tools_used": [], "created_at": recent_ts, "status": "done"},
    ]

    disk_turns = [
        {"role": "user", "text": "old", "tools": [], "timestamp": old_ts},
        {"role": "assistant", "text": "old resp", "tools": [], "timestamp": old_ts},
        {"role": "user", "text": "recent", "tools": [], "timestamp": recent_ts},
        {"role": "assistant", "text": "recent resp", "tools": [], "timestamp": recent_ts},
    ]

    with (
        mock.patch.object(discover_sessions, "get_transcript_file_sig", return_value=(123456789, 4096)),
        mock.patch.object(discover_sessions, "read_transcript", return_value=disk_turns),
    ):
        # 1. Full 200 response emits ETag and passes created_after so duplicate app_turns are skipped
        r1 = client.get(f"/api/sessions/{sid}/transcript?limit=120")
        assert r1.status_code == 200
        etag = r1.headers.get("etag")
        assert etag
        body1 = r1.json()
        assert len(body1["disk_turns"]) == 4
        assert body1["app_turns"] == []  # skipped via created_after > last_disk_ts
        assert store.list_ui_turns_calls[-1]["created_after"] is not None

        # 2. Matching If-None-Match short-circuits with 304 Not Modified and 0 bytes
        r2 = client.get(f"/api/sessions/{sid}/transcript?limit=120", headers={"If-None-Match": etag})
        assert r2.status_code == 304
        assert r2.content == b""

        # 3. since_minutes=60 filters out 3h-old turns and reports ignored_older_count
        r3 = client.get(f"/api/sessions/{sid}/transcript?limit=120&since_minutes=60")
        assert r3.status_code == 200
        body3 = r3.json()
        assert len(body3["disk_turns"]) == 2
        assert body3["ignored_older_count"] == 2


def test_file_viewer_api_allows_set_types_and_blocks_secrets_and_non_set_types(api_client) -> None:
    client, _store, tmp_path = api_client
    doc = tmp_path / "spec.md"
    doc.write_text("# Spec\nLine 2\nLine 3\n", encoding="utf-8")
    zipf = tmp_path / "bundle.zip"
    zipf.write_bytes(b"PK\x03\x04fake")
    secret = tmp_path / ".env"
    secret.write_text("TOKEN=secret\n", encoding="utf-8")
    opencode_dir = tmp_path / "opencode"
    opencode_dir.mkdir()
    (opencode_dir / "service.json").write_text('{"password":"x"}', encoding="utf-8")

    # Allowed markdown with line range anchor
    r_ok = client.get("/api/files/read", params={"path": f"{doc}#L2-L3"})
    assert r_ok.status_code == 200
    d = r_ok.json()
    assert d["kind"] == "markdown"
    assert d["line_start"] == 2 and d["line_end"] == 3
    assert "# Spec" in d["content"]

    # Non-set file type rejected with HTTP 415 without reading bytes
    r_415 = client.get("/api/files/read", params={"path": str(zipf)})
    assert r_415.status_code == 415

    # Secret files rejected with HTTP 403
    assert client.get("/api/files/read", params={"path": str(secret)}).status_code == 403
    assert client.get("/api/files/read", params={"path": str(opencode_dir / "service.json")}).status_code == 403

    # Missing file rejected with HTTP 404
    assert client.get("/api/files/read", params={"path": str(tmp_path / "missing.md")}).status_code == 404


def test_hub_overview_micro_cache_and_messages_since_minutes(api_client) -> None:
    client, store, _tmp = api_client
    now = datetime.now(timezone.utc)
    store.messages = [
        {"message_id": "m1", "scope": "room", "room_id": "general", "sender": "mark", "body": "old", "created_at": (now - timedelta(days=2)).isoformat()},
        {"message_id": "m2", "scope": "room", "room_id": "general", "sender": "mark", "body": "fresh", "created_at": (now - timedelta(minutes=3)).isoformat()},
    ]

    r_ov1 = client.get("/api/hub/overview?window=15")
    assert r_ov1.status_code == 200
    assert r_ov1.json()["nats"]["inbox_pending"]["gemini_2"] == 2
    assert r_ov1.json()["nats"]["presence_kv_active"] == []

    # Second hit within 2s uses micro-cache
    r_ov2 = client.get("/api/hub/overview?window=15")
    assert r_ov2.status_code == 200

    # Messages filtered by since_minutes=60 keep only fresh msg
    r_msg = client.get("/api/hub/messages?scope=room&room_id=general&since_minutes=60")
    assert r_msg.status_code == 200
    data = r_msg.json()
    assert data["count"] == 1
    assert data["messages"][0]["message_id"] == "m2"
    assert data["ignored_older_count"] == 1


def test_macros_and_preferences_roundtrip(api_client) -> None:
    client, _store, _tmp = api_client

    r_save = client.post(
        "/api/macros",
        json={"name": "Quick Check", "category": "ops", "prompt": "Check status", "send_immediately": True},
    )
    assert r_save.status_code == 200
    mid = r_save.json()["macro"]["macro_id"]

    r_list = client.get("/api/macros?category=ops")
    assert r_list.status_code == 200
    assert r_list.json()["count"] == 1

    r_del = client.delete(f"/api/macros/{mid}")
    assert r_del.status_code == 200 and r_del.json()["deleted"] is True

    r_put = client.put("/api/preferences/theme", json={"value": "dark"})
    assert r_put.status_code == 200
    r_prefs = client.get("/api/preferences")
    assert r_prefs.json()["preferences"]["theme"] == "dark"


def test_claude_auth_status_caches_60s_and_honors_refresh_flag(api_client) -> None:
    client, _store, _tmp = api_client
    fake_proc = mock.MagicMock(returncode=0, stdout=json.dumps({"loggedIn": True, "authMethod": "oauth"}), stderr="")
    with mock.patch.object(ui_server.subprocess, "run", return_value=fake_proc) as run_mock:
        r1 = client.get("/api/auth/claude/status")
        r2 = client.get("/api/auth/claude/status")
        assert r1.status_code == 200 and r1.json()["loggedIn"] is True
        assert r2.status_code == 200 and r2.json()["loggedIn"] is True
        assert run_mock.call_count == 1  # second call served from 60s cache

        r3 = client.get("/api/auth/claude/status?refresh=true")
        assert r3.status_code == 200
        assert run_mock.call_count == 2  # explicit refresh bypasses cache
