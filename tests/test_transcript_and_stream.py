#!/usr/bin/env python3
"""Unit tests for untruncated AGY transcript reads and stream bridge safety."""

from __future__ import annotations

import asyncio
import asyncio
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "nats"))

import discover_sessions  # noqa: E402
import session_bridge  # noqa: E402


class TestTranscriptAndStream(unittest.TestCase):
    """Verify full AGY transcript preference, fallback, and child env hygiene."""

    def test_read_agy_transcript_prefers_full_over_compact(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td)
            sid = "11111111-2222-3333-4444-555555555555"
            logs_dir = fake_home / ".gemini" / "antigravity-cli" / "brain" / sid / ".system_generated" / "logs"
            logs_dir.mkdir(parents=True)

            compact_entry = {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "content": "Start\n<truncated 1757 bytes>\nEnd",
                "truncated_fields": ["content"],
                "created_at": "2026-12-25T21:43:51Z",
            }
            full_entry = {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "content": "Start\nFull middle content with zero truncation\nEnd",
                "created_at": "2026-12-25T21:43:51Z",
            }
            (logs_dir / "transcript.jsonl").write_text(
                json.dumps(compact_entry) + "\n", encoding="utf-8"
            )
            (logs_dir / "transcript_full.jsonl").write_text(
                json.dumps(full_entry) + "\n", encoding="utf-8"
            )

            with mock.patch.object(Path, "home", return_value=fake_home):
                turns = discover_sessions.read_agy_transcript(sid, limit=10)
            self.assertEqual(len(turns), 1)
            self.assertIn("Full middle content with zero truncation", turns[0]["text"])
            self.assertNotIn("<truncated", turns[0]["text"])

    def test_read_agy_transcript_falls_back_to_compact_when_full_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td)
            sid = "22222222-3333-4444-5555-666666666666"
            logs_dir = fake_home / ".gemini" / "antigravity-cli" / "brain" / sid / ".system_generated" / "logs"
            logs_dir.mkdir(parents=True)
            entry = {
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "content": "Compact only reply",
                "created_at": "2026-12-25T21:44:00Z",
            }
            (logs_dir / "transcript.jsonl").write_text(
                json.dumps(entry) + "\n", encoding="utf-8"
            )
            with mock.patch.object(Path, "home", return_value=fake_home):
                turns = discover_sessions.read_agy_transcript(sid, limit=10)
            self.assertEqual(len(turns), 1)
            self.assertEqual(turns[0]["text"], "Compact only reply")

    def test_child_env_strips_python_gil_and_sets_agent_id(self) -> None:
        with mock.patch.dict(os.environ, {"PYTHON_GIL": "0", "PATH": "C:\\Windows"}, clear=False):
            env = session_bridge._build_child_env("gemini_1")
        self.assertNotIn("PYTHON_GIL", env)
        self.assertEqual(env["AGENT_ID"], "gemini_1")

    def test_build_command_pipes_long_prompts_over_stdin(self) -> None:
        bridge = session_bridge.SessionBridge()
        short_prompt = "hello"
        long_prompt = "x" * (session_bridge._ARGV_PROMPT_MAX_CHARS + 500)

        with mock.patch.object(discover_sessions, "find_claude_exe", return_value="claude.exe"):
            cmd_s, stdin_s = bridge._build_command("claude", "sid-1", short_prompt)
            self.assertIsNone(stdin_s)
            self.assertEqual(cmd_s[-1], short_prompt)

            cmd_l, stdin_l = bridge._build_command("claude", "sid-1", long_prompt)
            self.assertIsNotNone(stdin_l)
            assert stdin_l is not None
            self.assertEqual(stdin_l.decode("utf-8"), long_prompt)
            self.assertNotIn(long_prompt, cmd_l)

        with mock.patch.object(discover_sessions, "find_agy_exe", return_value="agy.exe"):
            cmd_as, stdin_as = bridge._build_command("agy", "sid-2", short_prompt)
            self.assertIsNone(stdin_as)
            self.assertIn(f"--print={short_prompt}", cmd_as)

            cmd_al, stdin_al = bridge._build_command("agy", "sid-2", long_prompt)
            self.assertIsNotNone(stdin_al)
            assert stdin_al is not None
            self.assertIn("--input-format", cmd_al)
            self.assertIn("stream-json", cmd_al)
            frame = json.loads(stdin_al.decode("utf-8"))
            self.assertEqual(frame["event"], "user")
            self.assertEqual(frame["message"]["content"], long_prompt)

    def test_iter_stream_lines_handles_lines_larger_than_64kib(self) -> None:
        async def _collect() -> list[bytes]:
            reader = asyncio.StreamReader(limit=1024)
            big_line = b"x" * (128 * 1024) + b"\n"
            tail_line = b"tail-no-newline"
            reader.feed_data(big_line + tail_line)
            reader.feed_eof()
            return [item async for item in session_bridge._iter_stream_lines(reader)]

        lines = asyncio.run(_collect())
        self.assertEqual(len(lines), 2)
        self.assertEqual(len(lines[0]), 128 * 1024 + 1)
        self.assertEqual(lines[1], b"tail-no-newline")

    def test_iter_stream_lines_handles_large_128kb_json_line(self) -> None:
        async def _run() -> list[bytes]:
            reader = asyncio.StreamReader(limit=1024)
            big_line = (b'{"text":"' + b"x" * (128 * 1024) + b'"}\n')
            reader.feed_data(big_line)
            reader.feed_data(b'{"done":true}')
            reader.feed_eof()
            return [ln async for ln in session_bridge._iter_stream_lines(reader)]

        lines = asyncio.run(_run())
        self.assertEqual(len(lines), 2)
        self.assertGreater(len(lines[0]), 128 * 1024)
        self.assertEqual(lines[1], b'{"done":true}')

    def test_filter_items_since_minutes_minutes_hours_days(self) -> None:
        ref_now = datetime(2026, 12, 25, 22, 0, 0, tzinfo=timezone.utc)
        items = [
            {"id": "2d_ago", "timestamp": "2026-12-23T21:00:00Z"},
            {"id": "3h_ago", "timestamp": "2026-12-25T19:00:00Z"},
            {"id": "10m_ago", "timestamp": "2026-12-25T21:50:00Z"},
            {"id": "no_ts", "timestamp": ""},
        ]
        # 60 minutes (1 hour): keeps 10m_ago + no_ts, drops 2 older
        kept_1h, ign_1h = discover_sessions.filter_items_since_minutes(
            items, "timestamp", 60, now=ref_now
        )
        self.assertEqual([x["id"] for x in kept_1h], ["10m_ago", "no_ts"])
        self.assertEqual(ign_1h, 2)

        # 1440 minutes (1 day): keeps 3h_ago + 10m_ago + no_ts, drops 2d_ago
        kept_1d, ign_1d = discover_sessions.filter_items_since_minutes(
            items, "timestamp", 1440, now=ref_now
        )
        self.assertEqual([x["id"] for x in kept_1d], ["3h_ago", "10m_ago", "no_ts"])
        self.assertEqual(ign_1d, 1)

        # Disabled (None): keeps all
        kept_all, ign_all = discover_sessions.filter_items_since_minutes(
            items, "timestamp", None, now=ref_now
        )
        self.assertEqual(len(kept_all), 4)
        self.assertEqual(ign_all, 0)


if __name__ == "__main__":
    unittest.main()
