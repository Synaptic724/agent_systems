#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "pg8000>=1.31.0",
# ]
# ///
"""PostgreSQL backend for agent registry, presence board, pub/sub rooms, and DMs.

Reads credentials from the OS vault via ``creds.get_postgres_password`` and
opens short-lived connections cleanly with explicit context managers. Uses
pure-Python ``pg8000`` natively on free-threaded Python 3.14t (``GIL=0``).
Never logs or returns passwords.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import os
import queue
import threading
import time
from typing import Any, Callable, Optional

import pg8000.dbapi as _pg8000_dbapi

import creds


class Jsonb:
    """JSONB parameter wrapper for ``pg8000``."""

    __slots__ = ("obj",)

    def __init__(self, obj: Any) -> None:
        self.obj = obj


class _Pg8000DictCursor:
    """Thin dict-row cursor adapter over ``pg8000.dbapi`` matching ``psycopg`` dict_row semantics."""

    def __init__(self, raw_cursor: Any) -> None:
        self._cur = raw_cursor

    def __enter__(self) -> _Pg8000DictCursor:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        try:
            self._cur.close()
        except Exception:
            pass

    @property
    def rowcount(self) -> int:
        return int(self._cur.rowcount)

    def execute(self, query: str, params: Any = None) -> _Pg8000DictCursor:
        if params is None:
            self._cur.execute(query)
        else:
            adapted = tuple(
                json.dumps(p.obj, ensure_ascii=False) if isinstance(p, Jsonb) else p
                for p in params
            )
            self._cur.execute(query, adapted)
        return self

    def fetchone(self) -> Optional[dict[str, object]]:
        row = self._cur.fetchone()
        if row is None:
            return None
        cols = [d[0] for d in (self._cur.description or [])]
        return dict(zip(cols, row))

    def fetchall(self) -> list[dict[str, object]]:
        rows = self._cur.fetchall()
        if not rows:
            return []
        cols = [d[0] for d in (self._cur.description or [])]
        return [dict(zip(cols, r)) for r in rows]


class _Pg8000CompatConn:
    """Context-managed ``pg8000.dbapi`` connection with optional pool return on exit."""

    def __init__(
        self,
        raw_conn: Any,
        release_cb: Optional[Callable[[Any, bool], None]] = None,
    ) -> None:
        self._conn = raw_conn
        self._release_cb = release_cb
        self._broken = False

    def __enter__(self) -> _Pg8000CompatConn:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        healthy = not self._broken
        try:
            if exc_type is None:
                self._conn.commit()
            else:
                if isinstance(exc, (OSError, _pg8000_dbapi.InterfaceError)):
                    healthy = False
                try:
                    self._conn.rollback()
                except Exception:
                    healthy = False
        except Exception:
            healthy = False
        finally:
            if self._release_cb is not None:
                self._release_cb(self._conn, healthy)
            else:
                try:
                    self._conn.close()
                except Exception:
                    pass

    def cursor(self) -> _Pg8000DictCursor:
        return _Pg8000DictCursor(self._conn.cursor())

    def execute(self, query: str, params: Any = None) -> _Pg8000DictCursor:
        cur = self.cursor()
        return cur.execute(query, params)

    def commit(self) -> None:
        self._conn.commit()

    def close(self) -> None:
        if self._release_cb is not None:
            cb = self._release_cb
            self._release_cb = None
            cb(self._conn, False)
        else:
            self._conn.close()

DEFAULT_ACTIVE_MINUTES = 15

SCHEMA_SQL = r"""
CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    runtime TEXT NOT NULL DEFAULT 'custom',
    role TEXT NOT NULL DEFAULT 'general',
    capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'online',
    current_task TEXT NOT NULL DEFAULT '',
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    is_private BOOLEAN NOT NULL DEFAULT FALSE,
    created_by TEXT NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, agent_id)
);

CREATE TABLE IF NOT EXISTS agent_messages (
    message_id TEXT PRIMARY KEY,
    schema_version TEXT NOT NULL DEFAULT 'agent-bus.v2',
    scope TEXT NOT NULL DEFAULT 'dm',
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL DEFAULT '',
    room_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT '',
    thread_id TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '',
    mentions TEXT[] NOT NULL DEFAULT '{}'::text[],
    subject TEXT NOT NULL,
    stream_seq BIGINT,
    body TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'sent',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    acked_at TIMESTAMPTZ
);

ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'dm';
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS room_id TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS mentions TEXT[] NOT NULL DEFAULT '{}'::text[];

CREATE INDEX IF NOT EXISTS idx_agents_last_seen
    ON agents (last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_messages_recipient_status
    ON agent_messages (recipient, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_messages_room_created
    ON agent_messages (room_id, created_at DESC)
    WHERE room_id <> '';

CREATE INDEX IF NOT EXISTS idx_agent_messages_thread
    ON agent_messages (thread_id, created_at ASC)
    WHERE thread_id <> '';

CREATE INDEX IF NOT EXISTS idx_agent_messages_created
    ON agent_messages (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_messages_sender_created
    ON agent_messages (sender, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_room_members_agent
    ON room_members (agent_id, room_id);

INSERT INTO rooms (room_id, description, is_private, created_by)
VALUES ('general', 'Default shared pub/sub room for all active agents.', FALSE, 'system')
ON CONFLICT (room_id) DO NOTHING;

CREATE SCHEMA IF NOT EXISTS agent_command;

CREATE TABLE IF NOT EXISTS agent_command.groups (
    group_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#d97757',
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_command.session_bindings (
    session_id TEXT PRIMARY KEY,
    runtime TEXT NOT NULL,
    group_id TEXT REFERENCES agent_command.groups(group_id) ON DELETE SET NULL,
    label TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    desired_state TEXT NOT NULL DEFAULT 'running',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE agent_command.session_bindings ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_command.session_bindings ADD COLUMN IF NOT EXISTS effort TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS agent_command.turns (
    turn_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    runtime TEXT NOT NULL,
    prompt TEXT NOT NULL,
    response_text TEXT NOT NULL DEFAULT '',
    tools_used JSONB NOT NULL DEFAULT '[]'::jsonb,
    attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'running',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

ALTER TABLE agent_command.turns ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE agent_command.turns ADD COLUMN IF NOT EXISTS stats JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS agent_command.pinned_messages (
    pin_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_key TEXT NOT NULL,
    role TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    full_text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (session_id, turn_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_command_pins_session
    ON agent_command.pinned_messages (session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_command.group_notes (
    group_id TEXT PRIMARY KEY REFERENCES agent_command.groups(group_id) ON DELETE CASCADE,
    content TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT 'mark',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_command_turns_session
    ON agent_command.turns (session_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_agent_command_turns_session_desc
    ON agent_command.turns (session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_command.preferences (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_command.macros (
    macro_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'general',
    prompt TEXT NOT NULL,
    send_immediately BOOLEAN NOT NULL DEFAULT FALSE,
    created_by TEXT NOT NULL DEFAULT 'mark',
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO agent_command.groups (group_id, name, color, sort_order)
VALUES
    ('unsorted', 'Unsorted Chats', '#7c8496', -10),
    ('default', 'Workspace', '#d97757', 0)
ON CONFLICT (group_id) DO NOTHING;

INSERT INTO agent_command.macros (macro_id, name, category, prompt, send_immediately, created_by, sort_order)
VALUES
    (
        'onboard-nats',
        'Onboard to NATS Bus',
        'nats',
        'Go to C:\Users\Mark\Desktop\MyRepos\agent_systems, read skills/agent-bus-onboarding/SKILL.md and skills/nats-agent-comms/SKILL.md, register yourself on the local NATS + Postgres agent bus using scripts/nats/register_agent.py (or nats_register), join #general, and announce yourself on the active board.',
        FALSE,
        'system',
        10
    ),
    (
        'check-nats',
        'Check NATS & #general',
        'nats',
        'Check your private NATS inbox and unread #general room messages, list who is currently active on the 15-minute board, and summarize anything waiting for you.',
        TRUE,
        'system',
        20
    ),
    (
        'status-check',
        'Status Check',
        'quick',
        'Give me a quick status update on what is going on in your chat right now — what you finished, what you are working on, and any blockers.',
        TRUE,
        'system',
        30
    ),
    (
        'handoff-general',
        'Wrap Up & Handoff',
        'quick',
        'Summarize your current state, changed files, test results, and next steps, then post a concise handoff update to #general on NATS.',
        FALSE,
        'system',
        40
    )
ON CONFLICT (macro_id) DO NOTHING;
"""


@dataclass(frozen=True)
class PgConfig:
    """Connection parameters for the local agent-bus PostgreSQL server."""

    host: str = "127.0.0.1"
    port: int = 5433
    dbname: str = "agent_bus"
    user: str = "agent_bus"
    connect_timeout: int = 5

    @classmethod
    def from_env(cls) -> PgConfig:
        """Build configuration from environment overrides or local defaults."""
        return cls(
            host=os.environ.get("AGENT_BUS_PG_HOST", cls.host),
            port=int(os.environ.get("AGENT_BUS_PG_PORT", str(cls.port))),
            dbname=os.environ.get("AGENT_BUS_PG_DB", cls.dbname),
            user=os.environ.get("AGENT_BUS_PG_USER", cls.user),
        )


def _format_row(row: dict[str, object]) -> dict[str, object]:
    """Convert Postgres timestamps to ISO-8601 UTC strings for JSON output."""
    formatted: dict[str, object] = {}
    for key, val in row.items():
        if isinstance(val, datetime):
            formatted[key] = val.isoformat()
        else:
            formatted[key] = val
    return formatted


class PgMessageStore:
    """Thread-safe pooled PostgreSQL repository for agents, rooms, and messages.

    Reuses warm ``pg8000`` TCP connections via a bounded LIFO pool so routine
    queries avoid repeating pure-Python SCRAM-SHA-256 authentication on every
    call. Safe across free-threaded Python 3.14t worker threads; call ``close()``
    on process shutdown to release pooled sockets deterministically.
    """

    _IDLE_PING_SECONDS = 45.0

    def __init__(self, config: Optional[PgConfig] = None, *, pool_size: int = 12) -> None:
        self.config = config or PgConfig.from_env()
        self._pool_size = max(1, int(pool_size))
        self._pool: queue.LifoQueue[tuple[Any, float]] = queue.LifoQueue(maxsize=self._pool_size)
        self._closed = False
        self._state_lock = threading.Lock()

    def _open_raw_connection(self) -> Any:
        password = creds.get_postgres_password()
        return _pg8000_dbapi.connect(
            host=self.config.host,
            port=self.config.port,
            database=self.config.dbname,
            user=self.config.user,
            password=password,
            timeout=self.config.connect_timeout,
        )

    @staticmethod
    def _close_raw_quietly(raw_conn: Any) -> None:
        try:
            raw_conn.close()
        except Exception:
            pass

    def _release_raw(self, raw_conn: Any, healthy: bool) -> None:
        if not healthy or self._closed:
            self._close_raw_quietly(raw_conn)
            return
        try:
            self._pool.put_nowait((raw_conn, time.monotonic()))
        except queue.Full:
            self._close_raw_quietly(raw_conn)

    def _connect(self) -> _Pg8000CompatConn:
        now = time.monotonic()
        while not self._closed:
            try:
                raw, last_used = self._pool.get_nowait()
            except queue.Empty:
                break
            if (now - last_used) >= self._IDLE_PING_SECONDS:
                try:
                    cur = raw.cursor()
                    cur.execute("SELECT 1")
                    cur.fetchone()
                    cur.close()
                    raw.commit()
                except Exception:
                    self._close_raw_quietly(raw)
                    continue
            return _Pg8000CompatConn(raw, release_cb=self._release_raw)
        raw = self._open_raw_connection()
        return _Pg8000CompatConn(raw, release_cb=None if self._closed else self._release_raw)

    def close(self) -> None:
        """Deterministically close all idle pooled connections (idempotent)."""
        with self._state_lock:
            self._closed = True
        while True:
            try:
                raw, _ = self._pool.get_nowait()
            except queue.Empty:
                break
            self._close_raw_quietly(raw)

    def ensure_schema(self) -> None:
        """Idempotently create/migrate all tables, indexes, and the #general room."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(SCHEMA_SQL)

    def get_hub_overview_snapshot(
        self, active_minutes: int = DEFAULT_ACTIVE_MINUTES
    ) -> tuple[dict[str, object], list[dict[str, object]], dict[str, object]]:
        """Fetch agent board, public rooms, and Postgres health on one pooled connection."""
        window = max(1, int(active_minutes))
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT
                        a.*,
                        EXTRACT(EPOCH FROM (now() - a.last_seen_at))::bigint AS idle_seconds,
                        (a.last_seen_at >= now() - make_interval(mins => %s)) AS active,
                        COALESCE(rm.rooms, '{}'::text[]) AS rooms
                    FROM agents a
                    LEFT JOIN (
                        SELECT agent_id, array_agg(room_id ORDER BY room_id) AS rooms
                        FROM room_members
                        GROUP BY agent_id
                    ) rm ON rm.agent_id = a.agent_id
                    ORDER BY a.last_seen_at DESC
                    """,
                    (window,),
                )
                agent_rows = [_format_row(r) for r in cur.fetchall()]

                cur.execute(
                    """
                    SELECT
                        r.*,
                        COALESCE(rm.members, '{}'::text[]) AS members,
                        COALESCE(mc.message_count, 0) AS message_count
                    FROM rooms r
                    LEFT JOIN (
                        SELECT room_id, array_agg(agent_id ORDER BY agent_id) AS members
                        FROM room_members
                        GROUP BY room_id
                    ) rm ON rm.room_id = r.room_id
                    LEFT JOIN (
                        SELECT room_id, count(*) AS message_count
                        FROM agent_messages
                        WHERE room_id <> ''
                        GROUP BY room_id
                    ) mc ON mc.room_id = r.room_id
                    WHERE NOT r.is_private
                    ORDER BY r.room_id
                    """
                )
                rooms = [_format_row(r) for r in cur.fetchall()]

                cur.execute(
                    """
                    SELECT
                        current_database() AS db,
                        (SELECT count(*) FROM agents) AS agents_total,
                        (SELECT count(*) FROM agents WHERE last_seen_at >= now() - interval '15 minutes') AS agents_active_15m,
                        (SELECT count(*) FROM rooms) AS rooms_total,
                        (SELECT count(*) FROM agent_messages) AS messages_total,
                        (SELECT count(*) FROM agent_messages WHERE status = 'sent') AS messages_unacked,
                        (SELECT count(*) FROM agent_messages WHERE status = 'acked') AS messages_acked
                    """
                )
                counts = cur.fetchone() or {}

        active = [r for r in agent_rows if r.get("active")]
        inactive = [r for r in agent_rows if not r.get("active")]
        board: dict[str, object] = {
            "active_window_minutes": window,
            "active_count": len(active),
            "inactive_count": len(inactive),
            "active": active,
            "inactive": inactive,
        }
        pg_health: dict[str, object] = {
            "connected": True,
            "host": self.config.host,
            "port": self.config.port,
            "database": counts.get("db"),
            "agents_total": counts.get("agents_total", 0),
            "agents_active_15m": counts.get("agents_active_15m", 0),
            "rooms_total": counts.get("rooms_total", 0),
            "messages_total": counts.get("messages_total", 0),
            "messages_unacked": counts.get("messages_unacked", 0),
            "messages_acked": counts.get("messages_acked", 0),
        }
        return board, rooms, pg_health

    def health(self) -> dict[str, object]:
        """Verify PostgreSQL connectivity and return summary counts in one round-trip."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT
                        current_database() AS db,
                        (SELECT count(*) FROM agents) AS agents_total,
                        (SELECT count(*) FROM agents WHERE last_seen_at >= now() - interval '15 minutes') AS agents_active_15m,
                        (SELECT count(*) FROM rooms) AS rooms_total,
                        (SELECT count(*) FROM agent_messages) AS messages_total,
                        (SELECT count(*) FROM agent_messages WHERE status = 'sent') AS messages_unacked,
                        (SELECT count(*) FROM agent_messages WHERE status = 'acked') AS messages_acked
                    """
                )
                counts = cur.fetchone() or {}
        return {
            "connected": True,
            "host": self.config.host,
            "port": self.config.port,
            "database": counts.get("db"),
            "agents_total": counts.get("agents_total", 0),
            "agents_active_15m": counts.get("agents_active_15m", 0),
            "rooms_total": counts.get("rooms_total", 0),
            "messages_total": counts.get("messages_total", 0),
            "messages_unacked": counts.get("messages_unacked", 0),
            "messages_acked": counts.get("messages_acked", 0),
        }

    # --- Agent Registry & Presence Board ---

    def register_agent(
        self,
        agent_id: str,
        *,
        display_name: str = "",
        runtime: str = "custom",
        role: str = "general",
        capabilities: Optional[list[str]] = None,
        status: str = "online",
        current_task: str = "",
    ) -> dict[str, object]:
        """Upsert an agent record and bump ``last_seen_at``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agents (
                        agent_id, display_name, runtime, role,
                        capabilities, status, current_task, last_seen_at
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, now())
                    ON CONFLICT (agent_id) DO UPDATE SET
                        display_name = CASE WHEN EXCLUDED.display_name <> '' THEN EXCLUDED.display_name ELSE agents.display_name END,
                        runtime = CASE WHEN EXCLUDED.runtime <> 'custom' THEN EXCLUDED.runtime ELSE agents.runtime END,
                        role = CASE WHEN EXCLUDED.role <> 'general' THEN EXCLUDED.role ELSE agents.role END,
                        capabilities = CASE WHEN jsonb_array_length(EXCLUDED.capabilities) > 0 THEN EXCLUDED.capabilities ELSE agents.capabilities END,
                        status = EXCLUDED.status,
                        current_task = CASE WHEN EXCLUDED.current_task <> '' THEN EXCLUDED.current_task ELSE agents.current_task END,
                        last_seen_at = now()
                    RETURNING *
                    """,
                    (
                        agent_id,
                        display_name or agent_id,
                        runtime,
                        role,
                        Jsonb(capabilities or []),
                        status,
                        current_task,
                    ),
                )
                row = cur.fetchone()
        return _format_row(row or {})

    def touch_agent(
        self,
        agent_id: str,
        *,
        status: Optional[str] = None,
        current_task: Optional[str] = None,
    ) -> dict[str, object]:
        """Auto-register if missing and bump ``last_seen_at = now()``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agents (agent_id, display_name, status, current_task, last_seen_at)
                    VALUES (%s, %s, COALESCE(%s, 'online'), COALESCE(%s, ''), now())
                    ON CONFLICT (agent_id) DO UPDATE SET
                        status = COALESCE(%s, CASE WHEN agents.status = 'offline' THEN 'online' ELSE agents.status END),
                        current_task = COALESCE(%s, agents.current_task),
                        last_seen_at = now()
                    RETURNING *
                    """,
                    (agent_id, agent_id, status, current_task, status, current_task),
                )
                row = cur.fetchone()
        return _format_row(row or {})

    def unregister_agent(self, agent_id: str) -> bool:
        """Delete an agent record and cascade its room memberships."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM agents WHERE agent_id = %s", (agent_id,))
                return cur.rowcount > 0

    def get_agent_activity(
        self, agent_id: str, active_minutes: int = DEFAULT_ACTIVE_MINUTES
    ) -> Optional[dict[str, object]]:
        """Return one agent record with computed ``active`` and ``idle_seconds``."""
        window = max(1, int(active_minutes))
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT
                        a.*,
                        EXTRACT(EPOCH FROM (now() - a.last_seen_at))::bigint AS idle_seconds,
                        (a.last_seen_at >= now() - make_interval(mins => %s)) AS active,
                        COALESCE(
                            (SELECT array_agg(rm.room_id ORDER BY rm.room_id)
                             FROM room_members rm WHERE rm.agent_id = a.agent_id),
                            '{}'::text[]
                        ) AS rooms
                    FROM agents a
                    WHERE a.agent_id = %s
                    """,
                    (window, agent_id),
                )
                row = cur.fetchone()
        return _format_row(row) if row is not None else None

    def list_agents_board(
        self, active_minutes: int = DEFAULT_ACTIVE_MINUTES
    ) -> dict[str, object]:
        """Return active and inactive agent boards split by ``active_minutes`` (single-pass JOIN)."""
        window = max(1, int(active_minutes))
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT
                        a.*,
                        EXTRACT(EPOCH FROM (now() - a.last_seen_at))::bigint AS idle_seconds,
                        (a.last_seen_at >= now() - make_interval(mins => %s)) AS active,
                        COALESCE(rm.rooms, '{}'::text[]) AS rooms
                    FROM agents a
                    LEFT JOIN (
                        SELECT agent_id, array_agg(room_id ORDER BY room_id) AS rooms
                        FROM room_members
                        GROUP BY agent_id
                    ) rm ON rm.agent_id = a.agent_id
                    ORDER BY a.last_seen_at DESC
                    """,
                    (window,),
                )
                rows = [_format_row(r) for r in cur.fetchall()]
        active = [r for r in rows if r.get("active")]
        inactive = [r for r in rows if not r.get("active")]
        return {
            "active_window_minutes": window,
            "active_count": len(active),
            "inactive_count": len(inactive),
            "active": active,
            "inactive": inactive,
        }

    # --- Pub/Sub Rooms ---

    def create_room(
        self,
        room_id: str,
        *,
        description: str = "",
        is_private: bool = False,
        created_by: str = "system",
    ) -> dict[str, object]:
        """Idempotently create a room and return its record."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO rooms (room_id, description, is_private, created_by)
                    VALUES (%s, %s, %s, %s)
                    ON CONFLICT (room_id) DO UPDATE SET
                        description = CASE WHEN EXCLUDED.description <> '' THEN EXCLUDED.description ELSE rooms.description END
                    RETURNING *
                    """,
                    (room_id, description, is_private, created_by),
                )
                row = cur.fetchone()
        return _format_row(row or {})

    def join_room(self, room_id: str, agent_id: str) -> dict[str, object]:
        """Ensure room + agent exist and add membership idempotently."""
        self.touch_agent(agent_id)
        self.create_room(room_id, created_by=agent_id)
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO room_members (room_id, agent_id)
                    VALUES (%s, %s)
                    ON CONFLICT (room_id, agent_id) DO NOTHING
                    """,
                    (room_id, agent_id),
                )
                cur.execute(
                    """
                    SELECT array_agg(agent_id ORDER BY agent_id) AS members
                    FROM room_members WHERE room_id = %s
                    """,
                    (room_id,),
                )
                members = (cur.fetchone() or {}).get("members") or []
        return {"room_id": room_id, "agent_id": agent_id, "members": members}

    def leave_room(self, room_id: str, agent_id: str) -> bool:
        """Remove an agent from a room."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM room_members WHERE room_id = %s AND agent_id = %s",
                    (room_id, agent_id),
                )
                return cur.rowcount > 0

    def is_room_member(self, room_id: str, agent_id: str) -> bool:
        """Return whether ``agent_id`` is currently a member of ``room_id``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT 1 FROM room_members WHERE room_id = %s AND agent_id = %s",
                    (room_id, agent_id),
                )
                return cur.fetchone() is not None

    def get_room_members(self, room_id: str) -> list[str]:
        """Return sorted list of member agent IDs for ``room_id``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT agent_id FROM room_members WHERE room_id = %s ORDER BY agent_id",
                    (room_id,),
                )
                return [str(r["agent_id"]) for r in cur.fetchall()]

    def list_rooms(self, viewer: Optional[str] = None) -> list[dict[str, object]]:
        """List all public rooms plus any private rooms ``viewer`` belongs to (single-pass JOIN)."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                if viewer:
                    cur.execute(
                        """
                        SELECT
                            r.*,
                            COALESCE(rm.members, '{}'::text[]) AS members,
                            COALESCE(mc.message_count, 0) AS message_count
                        FROM rooms r
                        LEFT JOIN (
                            SELECT room_id, array_agg(agent_id ORDER BY agent_id) AS members
                            FROM room_members
                            GROUP BY room_id
                        ) rm ON rm.room_id = r.room_id
                        LEFT JOIN (
                            SELECT room_id, count(*) AS message_count
                            FROM agent_messages
                            WHERE room_id <> ''
                            GROUP BY room_id
                        ) mc ON mc.room_id = r.room_id
                        WHERE (NOT r.is_private)
                           OR EXISTS (
                               SELECT 1 FROM room_members rmv
                               WHERE rmv.room_id = r.room_id AND rmv.agent_id = %s
                           )
                        ORDER BY r.room_id
                        """,
                        (viewer,),
                    )
                else:
                    cur.execute(
                        """
                        SELECT
                            r.*,
                            COALESCE(rm.members, '{}'::text[]) AS members,
                            COALESCE(mc.message_count, 0) AS message_count
                        FROM rooms r
                        LEFT JOIN (
                            SELECT room_id, array_agg(agent_id ORDER BY agent_id) AS members
                            FROM room_members
                            GROUP BY room_id
                        ) rm ON rm.room_id = r.room_id
                        LEFT JOIN (
                            SELECT room_id, count(*) AS message_count
                            FROM agent_messages
                            WHERE room_id <> ''
                            GROUP BY room_id
                        ) mc ON mc.room_id = r.room_id
                        WHERE NOT r.is_private
                        ORDER BY r.room_id
                        """
                    )
                return [_format_row(r) for r in cur.fetchall()]

    # --- Messages (Private DMs, Rooms, Events) ---

    def save_message(
        self,
        *,
        message_id: str,
        sender: str,
        recipient: str = "",
        room_id: str = "",
        scope: str = "dm",
        kind: str = "note",
        subject: str,
        body: str,
        topic: str = "",
        thread_id: str = "",
        reply_to: str = "",
        mentions: Optional[list[str]] = None,
        stream_seq: Optional[int] = None,
        metadata: Optional[dict[str, object]] = None,
    ) -> None:
        """Persist a message row idempotently (keyed by ``message_id``)."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_messages (
                        message_id, scope, sender, recipient, room_id, kind, topic,
                        thread_id, reply_to, mentions, subject, stream_seq, body, metadata
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (message_id) DO UPDATE
                    SET stream_seq = COALESCE(agent_messages.stream_seq, EXCLUDED.stream_seq)
                    """,
                    (
                        message_id,
                        scope,
                        sender,
                        recipient,
                        room_id,
                        kind,
                        topic,
                        thread_id,
                        reply_to,
                        mentions or [],
                        subject,
                        stream_seq,
                        body,
                        Jsonb(metadata or {}),
                    ),
                )

    def mark_acked(self, message_id: str) -> bool:
        """Mark a stored message as acknowledged and record ``acked_at``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE agent_messages
                    SET status = 'acked', acked_at = COALESCE(acked_at, now())
                    WHERE message_id = %s
                    """,
                    (message_id,),
                )
                return cur.rowcount > 0

    def get_message(
        self, message_id: str, viewer: Optional[str] = None
    ) -> Optional[dict[str, object]]:
        """Fetch one full message row enforcing private mailbox & room visibility."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                if viewer:
                    cur.execute(
                        """
                        SELECT m.* FROM agent_messages m
                        LEFT JOIN rooms r ON r.room_id = m.room_id AND m.scope = 'room'
                        WHERE m.message_id = %s
                          AND (
                              (m.scope = 'dm' AND (m.sender = %s OR m.recipient = %s))
                              OR (m.scope = 'event')
                              OR (m.scope = 'room' AND (
                                  COALESCE(r.is_private, FALSE) = FALSE
                                  OR EXISTS (
                                      SELECT 1 FROM room_members rm
                                      WHERE rm.room_id = m.room_id AND rm.agent_id = %s
                                  )
                              ))
                          )
                        """,
                        (message_id, viewer, viewer, viewer),
                    )
                else:
                    cur.execute(
                        "SELECT * FROM agent_messages WHERE message_id = %s",
                        (message_id,),
                    )
                row = cur.fetchone()
        return _format_row(row) if row is not None else None

    def list_room_history(
        self, room_id: str, limit: int = 30, viewer: Optional[str] = None
    ) -> list[dict[str, object]]:
        """Return recent messages in ``room_id`` in chronological order."""
        capped = max(1, min(200, int(limit)))
        with self._connect() as conn:
            with conn.cursor() as cur:
                if viewer:
                    cur.execute(
                        "SELECT is_private FROM rooms WHERE room_id = %s", (room_id,)
                    )
                    room = cur.fetchone()
                    if room and room["is_private"] and not self.is_room_member(room_id, viewer):
                        raise PermissionError(
                            f"Room '{room_id}' is private; agent '{viewer}' is not a member."
                        )
                cur.execute(
                    """
                    SELECT * FROM (
                        SELECT * FROM agent_messages
                        WHERE scope = 'room' AND room_id = %s
                        ORDER BY created_at DESC
                        LIMIT %s
                    ) sub
                    ORDER BY created_at ASC
                    """,
                    (room_id, capped),
                )
                return [_format_row(r) for r in cur.fetchall()]

    def list_thread(
        self, thread_id: str, limit: int = 50, viewer: Optional[str] = None
    ) -> list[dict[str, object]]:
        """Return chronological messages for ``thread_id`` visible to ``viewer``."""
        capped = max(1, min(200, int(limit)))
        with self._connect() as conn:
            with conn.cursor() as cur:
                if viewer:
                    cur.execute(
                        """
                        SELECT m.* FROM agent_messages m
                        LEFT JOIN rooms r ON r.room_id = m.room_id AND m.scope = 'room'
                        WHERE m.thread_id = %s
                          AND (
                              (m.scope = 'dm' AND (m.sender = %s OR m.recipient = %s))
                              OR (m.scope = 'event')
                              OR (m.scope = 'room' AND (
                                  COALESCE(r.is_private, FALSE) = FALSE
                                  OR EXISTS (
                                      SELECT 1 FROM room_members rm
                                      WHERE rm.room_id = m.room_id AND rm.agent_id = %s
                                  )
                              ))
                          )
                        ORDER BY m.created_at ASC
                        LIMIT %s
                        """,
                        (thread_id, viewer, viewer, viewer, capped),
                    )
                else:
                    cur.execute(
                        """
                        SELECT * FROM agent_messages
                        WHERE thread_id = %s
                        ORDER BY created_at ASC
                        LIMIT %s
                        """,
                        (thread_id, capped),
                    )
                return [_format_row(r) for r in cur.fetchall()]

    def search_messages(
        self,
        *,
        query: str = "",
        agent: str = "",
        room_id: str = "",
        viewer: Optional[str] = None,
        limit: int = 20,
    ) -> list[dict[str, object]]:
        """Search stored messages enforcing private DM & room visibility for ``viewer``."""
        capped = max(1, min(100, int(limit)))
        clauses: list[str] = []
        params: list[object] = []
        if query:
            clauses.append("(m.body ILIKE %s OR m.thread_id ILIKE %s OR m.topic ILIKE %s)")
            pattern = f"%{query}%"
            params.extend((pattern, pattern, pattern))
        if agent:
            clauses.append("(m.sender = %s OR m.recipient = %s)")
            params.extend((agent, agent))
        if room_id:
            clauses.append("(m.scope = 'room' AND m.room_id = %s)")
            params.append(room_id)
        if viewer:
            clauses.append(
                """(
                    (m.scope = 'dm' AND (m.sender = %s OR m.recipient = %s))
                    OR (m.scope = 'event')
                    OR (m.scope = 'room' AND (
                        COALESCE(r.is_private, FALSE) = FALSE
                        OR EXISTS (
                            SELECT 1 FROM room_members rm
                            WHERE rm.room_id = m.room_id AND rm.agent_id = %s
                        )
                    ))
                )"""
            )
            params.extend((viewer, viewer, viewer))
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(capped)
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    f"""
                    SELECT m.* FROM agent_messages m
                    LEFT JOIN rooms r ON r.room_id = m.room_id AND m.scope = 'room'
                    {where_sql}
                    ORDER BY m.created_at DESC
                    LIMIT %s
                    """,
                    params,
                )
                return [_format_row(r) for r in cur.fetchall()]

    # --- AgentCommand Schema (agent_command.*) ---

    def list_ui_groups(self) -> list[dict[str, object]]:
        """List all AgentCommand session groups ordered by sort_order."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM agent_command.groups ORDER BY sort_order ASC, created_at ASC"
                )
                return [_format_row(r) for r in cur.fetchall()]

    def upsert_ui_group(
        self, group_id: str, name: str, color: str = "#d97757"
    ) -> dict[str, object]:
        """Create or rename an AgentCommand session group."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.groups (group_id, name, color)
                    VALUES (%s, %s, %s)
                    ON CONFLICT (group_id) DO UPDATE SET
                        name = EXCLUDED.name,
                        color = EXCLUDED.color
                    RETURNING *
                    """,
                    (group_id, name, color),
                )
                return _format_row(cur.fetchone() or {})

    def delete_ui_group(self, group_id: str) -> bool:
        """Delete a group (sessions bound to it become ungrouped, never deleted)."""
        if group_id in ("default", "unsorted"):
            raise ValueError(f"Built-in group '{group_id}' cannot be deleted.")
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM agent_command.groups WHERE group_id = %s", (group_id,)
                )
                return cur.rowcount > 0

    def list_ui_sessions(self) -> list[dict[str, object]]:
        """List all bound sessions in AgentCommand."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM agent_command.session_bindings ORDER BY updated_at DESC"
                )
                return [_format_row(r) for r in cur.fetchall()]

    def get_ui_session(self, session_id: str) -> Optional[dict[str, object]]:
        """Fetch one bound session by session_id."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM agent_command.session_bindings WHERE session_id = %s",
                    (session_id,),
                )
                row = cur.fetchone()
                return _format_row(row) if row is not None else None

    def get_ui_session_transcript_meta(self, session_id: str) -> Optional[dict[str, object]]:
        """Fetch binding state plus O(1) indexed turn count/watermark for ETag validation."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT
                        s.session_id,
                        s.runtime,
                        s.desired_state,
                        s.updated_at,
                        (SELECT count(*) FROM agent_command.turns t WHERE t.session_id = s.session_id) AS turn_count,
                        (
                            SELECT COALESCE(t.completed_at, t.created_at)
                            FROM agent_command.turns t
                            WHERE t.session_id = s.session_id
                            ORDER BY t.created_at DESC
                            LIMIT 1
                        ) AS latest_turn_at
                    FROM agent_command.session_bindings s
                    WHERE s.session_id = %s
                    """,
                    (session_id,),
                )
                row = cur.fetchone()
                return _format_row(row) if row is not None else None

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
    ) -> dict[str, object]:
        """Bind or update a known ``agy`` or ``claude`` session ID in a group."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.session_bindings (
                        session_id, runtime, group_id, label, cwd, agent_id, model, effort, desired_state, updated_at
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, now())
                    ON CONFLICT (session_id) DO UPDATE SET
                        runtime = EXCLUDED.runtime,
                        group_id = EXCLUDED.group_id,
                        label = CASE WHEN EXCLUDED.label <> '' THEN EXCLUDED.label ELSE agent_command.session_bindings.label END,
                        cwd = EXCLUDED.cwd,
                        agent_id = EXCLUDED.agent_id,
                        model = EXCLUDED.model,
                        effort = EXCLUDED.effort,
                        desired_state = EXCLUDED.desired_state,
                        updated_at = now()
                    RETURNING *
                    """,
                    (session_id, runtime, group_id or None, label, cwd, agent_id, model, effort, desired_state),
                )
                return _format_row(cur.fetchone() or {})

    def rekey_ui_session(
        self, old_session_id: str, new_session_id: str
    ) -> Optional[dict[str, object]]:
        """Atomically migrate a placeholder session binding to its real runtime session ID.

        Updates ``session_bindings``, ``turns``, and ``pinned_messages`` in one
        transaction so newly spawned Antigravity conversations seamlessly keep
        their label, group, model, effort, and Turn-1 history once ``agy`` emits
        its real ``conversation_id``.

        Args:
            old_session_id: Existing placeholder or previous session ID.
            new_session_id: Real runtime-assigned session ID.

        Returns:
            Updated session binding row, or ``None`` if ``old_session_id`` was not found.
        """
        old_id = old_session_id.strip()
        new_id = new_session_id.strip()
        if not old_id or not new_id:
            return None
        if old_id == new_id:
            return self.get_ui_session(old_id)
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM agent_command.session_bindings WHERE session_id = %s",
                    (old_id,),
                )
                old_row = cur.fetchone()
                if old_row is None:
                    return self.get_ui_session(new_id)

                cur.execute(
                    "SELECT session_id FROM agent_command.session_bindings WHERE session_id = %s",
                    (new_id,),
                )
                target_exists = cur.fetchone() is not None

                if target_exists:
                    cur.execute(
                        """
                        UPDATE agent_command.session_bindings
                        SET
                            group_id = COALESCE(%s, group_id),
                            label = CASE WHEN %s <> '' THEN %s ELSE label END,
                            cwd = CASE WHEN %s <> '' THEN %s ELSE cwd END,
                            agent_id = CASE WHEN %s <> '' THEN %s ELSE agent_id END,
                            model = CASE WHEN %s <> '' THEN %s ELSE model END,
                            effort = CASE WHEN %s <> '' THEN %s ELSE effort END,
                            desired_state = %s,
                            updated_at = now()
                        WHERE session_id = %s
                        RETURNING *
                        """,
                        (
                            old_row.get("group_id"),
                            old_row.get("label", ""),
                            old_row.get("label", ""),
                            old_row.get("cwd", ""),
                            old_row.get("cwd", ""),
                            old_row.get("agent_id", ""),
                            old_row.get("agent_id", ""),
                            old_row.get("model", ""),
                            old_row.get("model", ""),
                            old_row.get("effort", ""),
                            old_row.get("effort", ""),
                            old_row.get("desired_state", "running"),
                            new_id,
                        ),
                    )
                    updated = cur.fetchone()
                    cur.execute(
                        "DELETE FROM agent_command.session_bindings WHERE session_id = %s",
                        (old_id,),
                    )
                else:
                    cur.execute(
                        """
                        UPDATE agent_command.session_bindings
                        SET session_id = %s, updated_at = now()
                        WHERE session_id = %s
                        RETURNING *
                        """,
                        (new_id, old_id),
                    )
                    updated = cur.fetchone()

                cur.execute(
                    "UPDATE agent_command.turns SET session_id = %s WHERE session_id = %s",
                    (new_id, old_id),
                )
                cur.execute(
                    """
                    UPDATE agent_command.pinned_messages
                    SET session_id = %s
                    WHERE session_id = %s
                      AND NOT EXISTS (
                          SELECT 1 FROM agent_command.pinned_messages p2
                          WHERE p2.session_id = %s AND p2.turn_key = agent_command.pinned_messages.turn_key
                      )
                    """,
                    (new_id, old_id, new_id),
                )
                cur.execute(
                    "DELETE FROM agent_command.pinned_messages WHERE session_id = %s",
                    (old_id,),
                )
                return _format_row(updated) if updated is not None else None

    def set_ui_session_state(self, session_id: str, desired_state: str) -> Optional[dict[str, object]]:
        """Update ``desired_state`` ('running' | 'stopped') for a bound session."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE agent_command.session_bindings
                    SET desired_state = %s, updated_at = now()
                    WHERE session_id = %s
                    RETURNING *
                    """,
                    (desired_state, session_id),
                )
                row = cur.fetchone()
                return _format_row(row) if row is not None else None

    def unbind_ui_session(self, session_id: str) -> bool:
        """Remove a session binding from AgentCommand (never deletes disk transcripts)."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM agent_command.session_bindings WHERE session_id = %s",
                    (session_id,),
                )
                return cur.rowcount > 0

    def record_ui_turn(
        self,
        *,
        turn_id: str,
        session_id: str,
        runtime: str,
        prompt: str,
        response_text: str = "",
        tools_used: Optional[list[str]] = None,
        attachments: Optional[list[dict[str, str]]] = None,
        stats: Optional[dict[str, object]] = None,
        status: str = "running",
    ) -> None:
        """Insert or update an AgentCommand-triggered turn record in Postgres."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.turns (
                        turn_id, session_id, runtime, prompt, response_text, tools_used, attachments, stats, status, completed_at
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, CASE WHEN %s IN ('done','stopped','error') THEN now() ELSE NULL END)
                    ON CONFLICT (turn_id) DO UPDATE SET
                        response_text = EXCLUDED.response_text,
                        tools_used = EXCLUDED.tools_used,
                        attachments = CASE WHEN jsonb_array_length(EXCLUDED.attachments) > 0 THEN EXCLUDED.attachments ELSE agent_command.turns.attachments END,
                        stats = CASE WHEN EXCLUDED.stats <> '{}'::jsonb THEN EXCLUDED.stats ELSE agent_command.turns.stats END,
                        status = EXCLUDED.status,
                        completed_at = CASE WHEN EXCLUDED.status IN ('done','stopped','error') THEN now() ELSE agent_command.turns.completed_at END
                    """,
                    (
                        turn_id,
                        session_id,
                        runtime,
                        prompt,
                        response_text,
                        Jsonb(tools_used or []),
                        Jsonb(attachments or []),
                        Jsonb(stats or {}),
                        status,
                        status,
                    ),
                )

    def list_ui_turns(
        self,
        session_id: str,
        limit: int = 50,
        *,
        created_after: Optional[datetime] = None,
    ) -> list[dict[str, object]]:
        """List AgentCommand-triggered turns for ``session_id``.

        When ``created_after`` is provided, only turns strictly newer than that
        timestamp are queried via the ``(session_id, created_at DESC)`` index,
        avoiding fetching duplicate response blobs already present in disk logs.
        """
        capped = max(1, min(200, int(limit)))
        with self._connect() as conn:
            with conn.cursor() as cur:
                if created_after is not None:
                    cur.execute(
                        """
                        SELECT * FROM (
                            SELECT * FROM agent_command.turns
                            WHERE session_id = %s AND created_at > %s
                            ORDER BY created_at DESC
                            LIMIT %s
                        ) sub
                        ORDER BY created_at ASC
                        """,
                        (session_id, created_after, capped),
                    )
                else:
                    cur.execute(
                        """
                        SELECT * FROM (
                            SELECT * FROM agent_command.turns
                            WHERE session_id = %s
                            ORDER BY created_at DESC
                            LIMIT %s
                        ) sub
                        ORDER BY created_at ASC
                        """,
                        (session_id, capped),
                    )
                return [_format_row(r) for r in cur.fetchall()]

    def get_preferences(self) -> dict[str, object]:
        """Return all saved AgentCommand UI preferences."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT key, value FROM agent_command.preferences")
                return {str(r["key"]): r["value"] for r in cur.fetchall()}

    def set_preference(self, key: str, value: object) -> dict[str, object]:
        """Persist one AgentCommand UI preference in Postgres."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.preferences (key, value, updated_at)
                    VALUES (%s, %s, now())
                    ON CONFLICT (key) DO UPDATE SET
                        value = EXCLUDED.value,
                        updated_at = now()
                    RETURNING key, value
                    """,
                    (key, Jsonb(value)),
                )
                row = cur.fetchone() or {}
                return {"key": row.get("key"), "value": row.get("value")}

    # --- Prepacked Macros (agent_command.macros) ---

    def list_macros(self, category: str = "") -> list[dict[str, object]]:
        """List stored AgentCommand macros ordered by sort_order then name."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                if category.strip():
                    cur.execute(
                        """
                        SELECT * FROM agent_command.macros
                        WHERE category = %s
                        ORDER BY sort_order ASC, name ASC
                        """,
                        (category.strip().lower(),),
                    )
                else:
                    cur.execute(
                        """
                        SELECT * FROM agent_command.macros
                        ORDER BY sort_order ASC, category ASC, name ASC
                        """
                    )
                return [_format_row(r) for r in cur.fetchall()]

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
    ) -> dict[str, object]:
        """Create or update a prepacked macro in ``agent_command.macros``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.macros (
                        macro_id, name, category, prompt, send_immediately, created_by, sort_order, updated_at
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, now())
                    ON CONFLICT (macro_id) DO UPDATE SET
                        name = EXCLUDED.name,
                        category = EXCLUDED.category,
                        prompt = EXCLUDED.prompt,
                        send_immediately = EXCLUDED.send_immediately,
                        sort_order = EXCLUDED.sort_order,
                        updated_at = now()
                    RETURNING *
                    """,
                    (
                        macro_id,
                        name.strip(),
                        (category or "general").strip().lower(),
                        prompt,
                        bool(send_immediately),
                        created_by.strip() or "mark",
                        int(sort_order),
                    ),
                )
                return _format_row(cur.fetchone() or {})

    def delete_macro(self, macro_id: str) -> bool:
        """Delete a macro by ``macro_id``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM agent_command.macros WHERE macro_id = %s", (macro_id,))
                return cur.rowcount > 0

    # --- Pinned Messages (agent_command.pinned_messages) ---

    def list_pins(self, session_id: str) -> list[dict[str, object]]:
        """List starred/pinned messages for ``session_id``, newest first."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT * FROM agent_command.pinned_messages
                    WHERE session_id = %s
                    ORDER BY created_at DESC
                    """,
                    (session_id,),
                )
                return [_format_row(r) for r in cur.fetchall()]

    def upsert_pin(
        self,
        *,
        pin_id: str,
        session_id: str,
        turn_key: str,
        role: str,
        excerpt: str,
        full_text: str,
    ) -> dict[str, object]:
        """Star/pin a message turn idempotently by ``(session_id, turn_key)``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.pinned_messages (
                        pin_id, session_id, turn_key, role, excerpt, full_text
                    )
                    VALUES (%s, %s, %s, %s, %s, %s)
                    ON CONFLICT (session_id, turn_key) DO UPDATE SET
                        excerpt = EXCLUDED.excerpt,
                        full_text = EXCLUDED.full_text
                    RETURNING *
                    """,
                    (pin_id, session_id, turn_key, role, excerpt[:240], full_text),
                )
                return _format_row(cur.fetchone() or {})

    def delete_pin(self, pin_id: str) -> bool:
        """Remove a pinned message by ``pin_id``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM agent_command.pinned_messages WHERE pin_id = %s",
                    (pin_id,),
                )
                return cur.rowcount > 0

    # --- Shared Group Scratchpad (agent_command.group_notes) ---

    def get_group_notes(self, group_id: str) -> dict[str, object]:
        """Return the shared Markdown scratchpad for ``group_id``."""
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM agent_command.group_notes WHERE group_id = %s",
                    (group_id,),
                )
                row = cur.fetchone()
        if row is not None:
            return _format_row(row)
        return {
            "group_id": group_id,
            "content": "",
            "updated_by": "",
            "updated_at": "",
        }

    def save_group_notes(
        self, group_id: str, content: str, updated_by: str = "mark", *, append: bool = False
    ) -> dict[str, object]:
        """Create or update the shared Markdown scratchpad for ``group_id``."""
        final_content = content
        if append:
            existing = str(self.get_group_notes(group_id).get("content") or "")
            final_content = f"{existing.rstrip()}\n\n{content.strip()}" if existing.strip() else content.strip()
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO agent_command.group_notes (group_id, content, updated_by, updated_at)
                    VALUES (%s, %s, %s, now())
                    ON CONFLICT (group_id) DO UPDATE SET
                        content = EXCLUDED.content,
                        updated_by = EXCLUDED.updated_by,
                        updated_at = now()
                    RETURNING *
                    """,
                    (group_id, final_content, updated_by.strip() or "mark"),
                )
                return _format_row(cur.fetchone() or {})


if __name__ == "__main__":
    store = PgMessageStore()
    store.ensure_schema()
    print(json.dumps({"ok": True, "postgres": store.health()}, indent=2))
