#!/usr/bin/env python3
"""Unit tests for backend connection pooling and O(1) caches."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "nats"))

import discover_sessions  # noqa: E402
import pg_store  # noqa: E402


class _FakeRawCursor:
    def __init__(self, rows: list[tuple[object, ...]]) -> None:
        self._rows = rows
        self.description = [("val",)]
        self.rowcount = len(rows)

    def execute(self, query: str, params: object = None) -> None:
        pass

    def fetchone(self) -> tuple[object, ...] | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[tuple[object, ...]]:
        return list(self._rows)

    def close(self) -> None:
        pass


class _FakeRawConn:
    def __init__(self) -> None:
        self.commits = 0
        self.rollbacks = 0
        self.closed = False

    def cursor(self) -> _FakeRawCursor:
        return _FakeRawCursor([(1,)])

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1

    def close(self) -> None:
        self.closed = True


class TestPerfOptimizations(unittest.TestCase):
    """Verify connection pool reuse, deterministic cleanup, and O(1) caches."""

    def test_pg_store_pool_reuses_warm_connections_and_closes_cleanly(self) -> None:
        created: list[_FakeRawConn] = []

        def _fake_open() -> _FakeRawConn:
            c = _FakeRawConn()
            created.append(c)
            return c

        store = pg_store.PgMessageStore(pool_size=4)
        with mock.patch.object(store, "_open_raw_connection", side_effect=_fake_open):
            with store._connect() as c1:
                c1.execute("SELECT 1")
            with store._connect() as c2:
                c2.execute("SELECT 1")
            # Second sequential checkout must reuse the exact same warm connection
            self.assertEqual(len(created), 1)
            self.assertEqual(created[0].commits, 2)
            self.assertFalse(created[0].closed)

            # Error path discards broken connection instead of pooling it
            try:
                with store._connect():
                    raise OSError("broken socket")
            except OSError:
                pass
            self.assertTrue(created[0].closed)

            with store._connect() as c3:
                c3.execute("SELECT 1")
            self.assertEqual(len(created), 2)
            self.assertFalse(created[1].closed)

            # Deterministic idempotent close() releases pooled sockets
            store.close()
            store.close()
            self.assertTrue(created[1].closed)

    def test_claude_path_and_context_cache_hit_o1(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td)
            proj = fake_home / ".claude" / "projects" / "demo-proj"
            proj.mkdir(parents=True)
            sid = "33333333-4444-5555-6666-777777777777"
            tfile = proj / f"{sid}.jsonl"
            tfile.write_text(
                json.dumps(
                    {
                        "type": "assistant",
                        "timestamp": "2026-12-26T00:00:00Z",
                        "cwd": "C:\\repo",
                        "message": {
                            "model": "claude-opus-5-6",
                            "usage": {
                                "input_tokens": 1000,
                                "cache_read_input_tokens": 9000,
                                "output_tokens": 500,
                            },
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            with mock.patch.object(Path, "home", return_value=fake_home):
                p1 = discover_sessions._find_claude_transcript_path(sid)
                self.assertEqual(p1, tfile)
                # Second lookup hits _CLAUDE_PATH_CACHE without globbing
                with mock.patch.object(Path, "glob", side_effect=AssertionError("should use O(1) cache")):
                    p2 = discover_sessions._find_claude_transcript_path(sid)
                self.assertEqual(p2, tfile)

                ctx1 = discover_sessions.read_session_context("claude", sid)
                self.assertTrue(ctx1["available"])
                self.assertEqual(ctx1["context_used"], 10000)

                # Second context read hits _CONTEXT_CACHE without reading disk again
                with mock.patch.object(
                    discover_sessions,
                    "_read_matching_tail_lines",
                    side_effect=AssertionError("should hit O(1) context cache"),
                ):
                    ctx2 = discover_sessions.read_session_context("claude", sid)
                self.assertEqual(ctx2["context_used"], 10000)

                # O(1) transcript file signature matches stat without reading file
                mtime_ns, size = discover_sessions.get_transcript_file_sig("claude", sid)
                st = tfile.stat()
                self.assertEqual((mtime_ns, size), (st.st_mtime_ns, st.st_size))

    def test_list_live_kv_agents_fast_paths_empty_bucket(self) -> None:
        import asyncio
        import types

        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "nats"))
        try:
            import nats_bus
        except ImportError:
            self.skipTest("nats-py not installed in stdlib unittest env")
            return

        class _EmptyKv:
            async def status(self) -> object:
                return types.SimpleNamespace(values=0)

            async def keys(self) -> list[str]:
                raise AssertionError("Should fast-path empty KV bucket without calling keys()")

        agents = asyncio.run(nats_bus.list_live_kv_agents(None, kv=_EmptyKv()))
        self.assertEqual(agents, [])

    def test_list_ui_turns_passes_created_after_filter(self) -> None:
        from datetime import datetime, timezone

        executed: list[tuple[str, object]] = []

        class _CaptureCursor(_FakeRawCursor):
            def execute(self, query: str, params: object = None) -> None:
                executed.append((query, params))

        class _CaptureConn(_FakeRawConn):
            def cursor(self) -> _CaptureCursor:
                return _CaptureCursor([])

        store = pg_store.PgMessageStore(pool_size=2)
        cutoff = datetime(2026, 12, 26, 9, 0, 0, tzinfo=timezone.utc)
        with mock.patch.object(store, "_open_raw_connection", return_value=_CaptureConn()):
            rows = store.list_ui_turns("sid-1", limit=50, created_after=cutoff)
            self.assertEqual(rows, [])
            store.close()
        self.assertEqual(len(executed), 1)
        sql, params = executed[0]
        self.assertIn("created_at > %s", sql)
        self.assertEqual(params, ("sid-1", cutoff, 50))

    def test_internet_connectivity_probe_online_and_offline(self) -> None:
        try:
            import ui_server
        except ImportError:
            self.skipTest("fastapi/nats-py not installed in stdlib unittest env")
            return

        class _FakeSock:
            def __enter__(self) -> _FakeSock:
                return self

            def __exit__(self, *args: object) -> None:
                pass

        with (
            mock.patch.object(ui_server.socket, "create_connection", return_value=_FakeSock()),
            mock.patch.object(ui_server.socket, "getaddrinfo", return_value=[(2, 1, 6, "", ("1.1.1.1", 443))]),
        ):
            online = ui_server._probe_internet_sync()
        self.assertTrue(online["connected"])
        self.assertTrue(online["dns_ok"])
        self.assertIsInstance(online["latency_ms"], int)
        self.assertEqual(online["error"], "")

        with mock.patch.object(ui_server.socket, "create_connection", side_effect=OSError("unreachable")):
            offline = ui_server._probe_internet_sync()
        self.assertFalse(offline["connected"])
        self.assertFalse(offline["dns_ok"])
        self.assertIsNone(offline["latency_ms"])
        self.assertIn("unreachable", offline["error"])


if __name__ == "__main__":
    unittest.main()
