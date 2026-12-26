#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "nats-py>=2.9.0",
#   "pg8000>=1.31.0",
# ]
# ///
"""Multi-agent NATS JetStream + PostgreSQL CLI (private mailboxes, rooms, presence).

Features:
- Private mailboxes (DMs): ``agents.<id>.inbox`` with durable consumer ``inbox_<id>``
- Pub/sub rooms (e.g. ``#general``): ``rooms.<room>.msg`` with per-member durable cursors
- Auto-expiring active/inactive board: Postgres ``last_seen_at`` + NATS KV
  ``AGENT_PRESENCE`` (15-minute TTL)
- Live observer feed: ``watch`` command for real-time terminal monitoring

Run with:
    uv run scripts/nats/nats_bus.py <command> [options]
"""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Optional
import uuid

import nats
from nats.errors import TimeoutError as NatsTimeoutError
from nats.js.api import (
    AckPolicy,
    ConsumerConfig,
    DeliverPolicy,
    DiscardPolicy,
    KeyValueConfig,
    RetentionPolicy,
    StorageType,
    StreamConfig,
)
from nats.js.errors import BucketNotFoundError, NoKeysError, NotFoundError

import creds
import pg_store

SCHEMA = "agent-bus.v2"
STREAM_SUBJECTS = ["agents.>", "rooms.>"]
PRESENCE_BUCKET = "AGENT_PRESENCE"
PRESENCE_TTL_SECONDS = 900  # 15 minutes
SLUG_RE = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")
TOPIC_RE = re.compile(r"^[a-z0-9_-]+(\.[a-z0-9_-]+)*$")
MENTION_RE = re.compile(r"(?<![A-Za-z0-9_])@([a-z][a-z0-9_-]{1,31})\b")
DEFAULT_AGENTS = ("antigravity", "claude")
INLINE_BODY_LIMIT = 48_000


def validate_slug(value: str, label: str) -> str:
    """Validate an agent or room identifier slug; pure, raises ValueError if invalid."""
    if not isinstance(value, str) or not SLUG_RE.fullmatch(value):
        raise ValueError(
            f"{label} must match ^[a-z][a-z0-9_-]{{1,31}}$ (got {value!r})"
        )
    return value


def validate_topic(value: str) -> str:
    """Validate a dot-separated lowercase event topic; pure."""
    if not isinstance(value, str) or not TOPIC_RE.fullmatch(value):
        raise ValueError(
            f"topic must be lowercase dot-separated tokens without wildcards (got {value!r})"
        )
    return value


def extract_mentions(body: str) -> list[str]:
    """Extract unique valid ``@agent_id`` mentions from text; pure."""
    return list(dict.fromkeys(MENTION_RE.findall(body)))


def inbox_subject(agent: str) -> str:
    """Return ``agents.<agent>.inbox``."""
    return f"agents.{validate_slug(agent, 'agent')}.inbox"


def room_subject(room_id: str) -> str:
    """Return ``rooms.<room_id>.msg``."""
    return f"rooms.{validate_slug(room_id, 'room')}.msg"


def event_subject(agent: str, topic: str) -> str:
    """Return ``agents.<agent>.events.<topic>``."""
    return f"agents.{validate_slug(agent, 'agent')}.events.{validate_topic(topic)}"


def consumer_name(agent: str) -> str:
    """Return durable private mailbox consumer name ``inbox_<agent>``."""
    return f"inbox_{validate_slug(agent, 'agent')}"


def room_consumer_name(room_id: str, agent: str) -> str:
    """Return per-member durable room consumer name ``room_<room>__<agent>``."""
    return f"room_{validate_slug(room_id, 'room')}__{validate_slug(agent, 'agent')}"


def _connection_kwargs(url: str) -> dict[str, Any]:
    """Build NATS connect kwargs using env override or OS keyring token."""
    kwargs: dict[str, Any] = {
        "servers": [url],
        "connect_timeout": 3,
        "allow_reconnect": False,
    }
    user = os.environ.get("NATS_USER")
    password = os.environ.get("NATS_PASSWORD")
    pw_file = os.environ.get("NATS_PASSWORD_FILE")
    if pw_file and not password:
        password = Path(pw_file).read_text(encoding="utf-8").strip()
    if user and password:
        kwargs["user"] = user
        kwargs["password"] = password
    else:
        kwargs["token"] = creds.get_nats_token()
    return kwargs


async def connect_bus(url: str):
    """Connect to NATS and return ``(client, jetstream_context)``."""
    nc = await nats.connect(**_connection_kwargs(url))
    js = nc.jetstream(timeout=5)
    return nc, js


async def ensure_stream(js, stream_name: str) -> Any:
    """Idempotently create/upgrade ``AGENT_BUS`` to capture both ``agents.>`` and ``rooms.>``."""
    try:
        info = await js.stream_info(stream_name)
        current = list(info.config.subjects or [])
        missing = [s for s in STREAM_SUBJECTS if s not in current]
        if missing:
            info.config.subjects = current + missing
            return await js.update_stream(config=info.config)
        return info
    except NotFoundError:
        cfg = StreamConfig(
            name=stream_name,
            subjects=list(STREAM_SUBJECTS),
            storage=StorageType.FILE,
            retention=RetentionPolicy.LIMITS,
            discard=DiscardPolicy.NEW,
            max_age=7 * 24 * 3600,
            max_msgs=20000,
            max_bytes=128 * 1024 * 1024,
            max_msg_size=65536,
            num_replicas=1,
            duplicate_window=120,
        )
        return await js.add_stream(config=cfg)


async def ensure_presence_kv(js):
    """Idempotently create the 15-minute TTL ``AGENT_PRESENCE`` JetStream KV bucket."""
    try:
        return await js.key_value(PRESENCE_BUCKET)
    except (BucketNotFoundError, NotFoundError):
        return await js.create_key_value(
            config=KeyValueConfig(
                bucket=PRESENCE_BUCKET,
                description="Live active agents (auto-expires after 15m idle).",
                ttl=PRESENCE_TTL_SECONDS,
                history=1,
                max_bytes=8 * 1024 * 1024,
                storage=StorageType.FILE,
            )
        )


async def touch_presence(
    js,
    store: pg_store.PgMessageStore,
    agent_id: str,
    *,
    status: Optional[str] = None,
    current_task: Optional[str] = None,
) -> dict[str, object]:
    """Bump ``last_seen_at`` in Postgres and refresh 15-min TTL in ``AGENT_PRESENCE`` KV."""
    clean_id = validate_slug(agent_id, "agent")
    row = store.touch_agent(clean_id, status=status, current_task=current_task)
    kv = await ensure_presence_kv(js)
    payload = {
        "agent_id": clean_id,
        "status": row.get("status", "online"),
        "role": row.get("role", "general"),
        "current_task": row.get("current_task", ""),
        "last_seen_at": row.get("last_seen_at", ""),
    }
    await kv.put(clean_id, json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    return row


async def list_live_kv_agents(js, *, kv: Any = None) -> list[str]:
    """Return sorted agent IDs currently unexpired in ``AGENT_PRESENCE`` KV.

    Fast-paths empty KV buckets via ``kv.status()`` (~1 ms) to avoid spawning
    and tearing down an ephemeral JetStream consumer (~50 ms) when 0 keys exist.
    """
    bucket = kv if kv is not None else await ensure_presence_kv(js)
    try:
        st = await bucket.status()
        if int(getattr(st, "values", 0) or 0) == 0:
            return []
    except Exception:
        pass
    try:
        keys = await bucket.keys()
    except NoKeysError:
        return []
    return sorted(keys)


async def ensure_inbox_consumer(js, stream_name: str, agent: str) -> Any:
    """Idempotently create an explicit-ACK pull consumer for ``agent``'s private inbox."""
    durable = consumer_name(agent)
    subj = inbox_subject(agent)
    try:
        return await js.consumer_info(stream_name, durable)
    except NotFoundError:
        cfg = ConsumerConfig(
            durable_name=durable,
            ack_policy=AckPolicy.EXPLICIT,
            ack_wait=120,
            max_ack_pending=50,
            max_deliver=-1,
            filter_subject=subj,
        )
        return await js.add_consumer(stream_name, config=cfg)


async def ensure_room_consumer(
    js, stream_name: str, room_id: str, agent: str, *, deliver_all: bool = False
) -> Any:
    """Idempotently create a per-member durable pull consumer for a pub/sub room."""
    durable = room_consumer_name(room_id, agent)
    subj = room_subject(room_id)
    try:
        return await js.consumer_info(stream_name, durable)
    except NotFoundError:
        cfg = ConsumerConfig(
            durable_name=durable,
            ack_policy=AckPolicy.EXPLICIT,
            ack_wait=120,
            max_ack_pending=50,
            max_deliver=-1,
            deliver_policy=DeliverPolicy.ALL if deliver_all else DeliverPolicy.NEW,
            filter_subject=subj,
        )
        return await js.add_consumer(stream_name, config=cfg)


async def delete_room_consumer(js, stream_name: str, room_id: str, agent: str) -> bool:
    """Delete a member's durable room consumer when leaving a room."""
    durable = room_consumer_name(room_id, agent)
    try:
        await js.delete_consumer(stream_name, durable)
        return True
    except NotFoundError:
        return False


def decode_message(
    msg, store: pg_store.PgMessageStore, viewer: Optional[str] = None
) -> dict[str, Any]:
    """Decode a NATS message and hydrate offloaded bodies from PostgreSQL."""
    raw = msg.data.decode("utf-8", errors="replace")
    try:
        envelope = json.loads(raw)
    except json.JSONDecodeError:
        envelope = {"raw": raw}
    if isinstance(envelope, dict) and envelope.get("body_in_postgres"):
        msg_id = str(envelope.get("id", ""))
        if msg_id:
            row = store.get_message(msg_id, viewer=viewer)
            if row is not None:
                envelope["body"] = row["body"]
                envelope["hydrated_from_postgres"] = True
    meta = msg.metadata
    return {
        "stream_seq": meta.sequence.stream if meta else None,
        "consumer_seq": meta.sequence.consumer if meta else None,
        "delivered_count": meta.num_delivered if meta else None,
        "subject": msg.subject,
        "envelope": envelope,
    }


def build_nats_envelope(
    *,
    msg_id: str,
    scope: str,
    sender: str,
    kind: str,
    body: str,
    recipient: str = "",
    room_id: str = "",
    thread_id: str = "",
    reply_to: str = "",
    topic: str = "",
    mentions: Optional[list[str]] = None,
) -> dict[str, Any]:
    """Construct compact wire envelope, offloading oversized bodies to Postgres."""
    encoded_len = len(body.encode("utf-8"))
    offloaded = encoded_len > INLINE_BODY_LIMIT
    envelope: dict[str, Any] = {
        "schema": SCHEMA,
        "scope": scope,
        "id": msg_id,
        "from": sender,
        "to": recipient,
        "room_id": room_id,
        "kind": kind,
        "thread_id": thread_id,
        "reply_to": reply_to,
        "mentions": mentions or [],
        "ts": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "body": body[:500] if offloaded else body,
        "body_in_postgres": offloaded,
        "body_bytes": encoded_len,
    }
    if topic:
        envelope["topic"] = topic
    return envelope


def _resolve_body(args: argparse.Namespace) -> str:
    if args.body_file:
        return Path(args.body_file).read_text(encoding="utf-8")
    if args.body == "-":
        return sys.stdin.read()
    if args.body is None:
        raise ValueError("Provide --body <text>, --body -, or --body-file <path>.")
    return args.body


# --- Commands ---


async def cmd_init(args: argparse.Namespace) -> dict[str, Any]:
    """Initialize/upgrade JetStream stream, KV presence bucket, Postgres schema, and default agents."""
    store = pg_store.PgMessageStore()
    store.ensure_schema()

    nc, js = await connect_bus(args.url)
    try:
        si = await ensure_stream(js, args.stream)
        await ensure_presence_kv(js)
        consumers = []
        for agent in args.agents:
            clean = validate_slug(agent, "agent")
            store.register_agent(clean, runtime=clean)
            store.join_room("general", clean)
            ci = await ensure_inbox_consumer(js, args.stream, clean)
            await ensure_room_consumer(js, args.stream, "general", clean)
            await touch_presence(js, store, clean)
            consumers.append(
                {
                    "agent": clean,
                    "inbox": ci.name,
                    "room_general": room_consumer_name("general", clean),
                    "pending": ci.num_pending,
                }
            )
        return {
            "ok": True,
            "url": args.url,
            "stream": si.config.name,
            "subjects": si.config.subjects,
            "presence_kv_ttl_seconds": PRESENCE_TTL_SECONDS,
            "agents": consumers,
            "postgres": store.health(),
        }
    finally:
        await nc.close()


async def cmd_status(args: argparse.Namespace) -> dict[str, Any]:
    """Report live status across NATS JetStream, AGENT_PRESENCE KV, and Postgres."""
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    pg_status = store.health()
    board = store.list_agents_board(active_minutes=args.window)

    nc, js = await connect_bus(args.url)
    try:
        server_info = getattr(nc, "_server_info", {}) or {}
        si = await ensure_stream(js, args.stream)
        live_kv = await list_live_kv_agents(js)
        all_agents = list(
            dict.fromkeys(
                [*(args.agents or []), *(a["agent_id"] for a in board["active"]), *(a["agent_id"] for a in board["inactive"])]
            )
        )
        inboxes = []
        for agent in all_agents:
            durable = consumer_name(agent)
            try:
                ci = await js.consumer_info(args.stream, durable)
                inboxes.append(
                    {
                        "agent": agent,
                        "consumer": durable,
                        "pending": ci.num_pending,
                        "ack_pending": ci.num_ack_pending,
                    }
                )
            except NotFoundError:
                inboxes.append({"agent": agent, "consumer": durable, "exists": False})

        return {
            "ok": True,
            "connected": nc.is_connected,
            "url": args.url,
            "server_name": server_info.get("server_name"),
            "server_version": str(nc.connected_server_version),
            "stream": {
                "name": si.config.name,
                "subjects": si.config.subjects,
                "messages": si.state.messages,
                "bytes": si.state.bytes,
                "consumer_count": si.state.consumer_count,
            },
            "presence_kv_active": live_kv,
            "active_agents": [a["agent_id"] for a in board["active"]],
            "inactive_agents": [a["agent_id"] for a in board["inactive"]],
            "inboxes": inboxes,
            "postgres": pg_status,
        }
    finally:
        await nc.close()


async def cmd_agents(args: argparse.Namespace) -> dict[str, Any]:
    """Show active (and optionally inactive) agents board."""
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    board = store.list_agents_board(active_minutes=args.window)
    nc, js = await connect_bus(args.url)
    try:
        live_kv = await list_live_kv_agents(js)
    finally:
        await nc.close()
    result: dict[str, Any] = {
        "ok": True,
        "active_window_minutes": board["active_window_minutes"],
        "presence_kv_active": live_kv,
        "active_count": board["active_count"],
        "active": board["active"],
    }
    if args.all:
        result["inactive_count"] = board["inactive_count"]
        result["inactive"] = board["inactive"]
    return result


async def cmd_heartbeat(args: argparse.Namespace) -> dict[str, Any]:
    """Update an agent's presence status and current task (resets 15-min window)."""
    agent = validate_slug(args.agent, "--agent / AGENT_ID")
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    nc, js = await connect_bus(args.url)
    try:
        row = await touch_presence(
            js, store, agent, status=args.status, current_task=args.task
        )
        return {"ok": True, "agent": row}
    finally:
        await nc.close()


async def cmd_send(args: argparse.Namespace) -> dict[str, Any]:
    """Send a private DM to another agent's mailbox."""
    sender = validate_slug(args.sender, "--from / AGENT_ID")
    recipient = validate_slug(args.to, "--to")
    body = _resolve_body(args)
    msg_id = args.idempotency_key or str(uuid.uuid4())
    subject = inbox_subject(recipient)
    envelope = build_nats_envelope(
        msg_id=msg_id,
        scope="dm",
        sender=sender,
        recipient=recipient,
        kind=args.kind,
        body=body,
        thread_id=args.thread or "",
        reply_to=args.reply_to or "",
    )

    store = pg_store.PgMessageStore()
    store.ensure_schema()
    recipient_info = store.get_agent_activity(recipient, active_minutes=args.window)

    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, sender)
        await ensure_inbox_consumer(js, args.stream, recipient)

        store.save_message(
            message_id=msg_id,
            scope="dm",
            sender=sender,
            recipient=recipient,
            kind=args.kind,
            subject=subject,
            body=body,
            thread_id=args.thread or "",
            reply_to=args.reply_to or "",
            metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
        )
        ack = await js.publish(
            subject,
            json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
            headers={"Nats-Msg-Id": msg_id},
        )
        store.save_message(
            message_id=msg_id,
            scope="dm",
            sender=sender,
            recipient=recipient,
            kind=args.kind,
            subject=subject,
            body=body,
            thread_id=args.thread or "",
            reply_to=args.reply_to or "",
            stream_seq=ack.seq,
            metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
        )
        return {
            "ok": True,
            "scope": "dm",
            "stream": ack.stream,
            "seq": ack.seq,
            "duplicate": bool(ack.duplicate),
            "stored_in_postgres": True,
            "body_offloaded": envelope["body_in_postgres"],
            "subject": subject,
            "id": msg_id,
            "from": sender,
            "to": recipient,
            "recipient_registered": recipient_info is not None,
            "recipient_active": bool(recipient_info["active"]) if recipient_info else False,
            "kind": args.kind,
            "thread_id": envelope["thread_id"],
        }
    finally:
        await nc.close()


async def cmd_event(args: argparse.Namespace) -> dict[str, Any]:
    """Publish a durable broadcast event under ``agents.<sender>.events.<topic>``."""
    sender = validate_slug(args.sender, "--from / AGENT_ID")
    topic = validate_topic(args.topic)
    body = _resolve_body(args)
    msg_id = args.idempotency_key or str(uuid.uuid4())
    subject = event_subject(sender, topic)
    envelope = build_nats_envelope(
        msg_id=msg_id,
        scope="event",
        sender=sender,
        recipient="*",
        kind="event",
        body=body,
        thread_id=args.thread or "",
        topic=topic,
    )

    store = pg_store.PgMessageStore()
    store.ensure_schema()

    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, sender)
        store.save_message(
            message_id=msg_id,
            scope="event",
            sender=sender,
            recipient="*",
            kind="event",
            topic=topic,
            subject=subject,
            body=body,
            thread_id=args.thread or "",
        )
        ack = await js.publish(
            subject,
            json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
            headers={"Nats-Msg-Id": msg_id},
        )
        store.save_message(
            message_id=msg_id,
            scope="event",
            sender=sender,
            recipient="*",
            kind="event",
            topic=topic,
            subject=subject,
            body=body,
            thread_id=args.thread or "",
            stream_seq=ack.seq,
        )
        return {
            "ok": True,
            "scope": "event",
            "stream": ack.stream,
            "seq": ack.seq,
            "stored_in_postgres": True,
            "subject": subject,
            "id": msg_id,
        }
    finally:
        await nc.close()


# --- Room Commands ---


async def cmd_room_create(args: argparse.Namespace) -> dict[str, Any]:
    """Create a pub/sub room and optionally join it."""
    room = validate_slug(args.room, "--room")
    creator = validate_slug(args.agent, "--agent / AGENT_ID")
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, creator)
        record = store.create_room(
            room,
            description=args.description,
            is_private=args.private,
            created_by=creator,
        )
        membership = store.join_room(room, creator)
        await ensure_room_consumer(js, args.stream, room, creator)
        return {"ok": True, "room": record, "membership": membership}
    finally:
        await nc.close()


async def cmd_room_join(args: argparse.Namespace) -> dict[str, Any]:
    """Join a pub/sub room and create an independent durable consumer."""
    room = validate_slug(args.room, "--room")
    agent = validate_slug(args.agent, "--agent / AGENT_ID")
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, agent)
        membership = store.join_room(room, agent)
        ci = await ensure_room_consumer(js, args.stream, room, agent)
        return {
            "ok": True,
            "room_id": room,
            "agent_id": agent,
            "consumer": ci.name,
            "members": membership["members"],
        }
    finally:
        await nc.close()


async def cmd_room_leave(args: argparse.Namespace) -> dict[str, Any]:
    """Leave a pub/sub room and remove the agent's room consumer."""
    room = validate_slug(args.room, "--room")
    agent = validate_slug(args.agent, "--agent / AGENT_ID")
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    nc, js = await connect_bus(args.url)
    try:
        await touch_presence(js, store, agent)
        removed = store.leave_room(room, agent)
        consumer_deleted = await delete_room_consumer(js, args.stream, room, agent)
        return {
            "ok": True,
            "room_id": room,
            "agent_id": agent,
            "left_room": removed,
            "consumer_deleted": consumer_deleted,
        }
    finally:
        await nc.close()


async def cmd_rooms(args: argparse.Namespace) -> dict[str, Any]:
    """List available pub/sub rooms."""
    viewer = validate_slug(args.agent, "--agent") if args.agent else None
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    rooms = store.list_rooms(viewer=viewer)
    return {"ok": True, "count": len(rooms), "rooms": rooms}


async def cmd_room_post(args: argparse.Namespace) -> dict[str, Any]:
    """Post a message to a pub/sub room and ping any ``@mentioned`` agents."""
    sender = validate_slug(args.sender, "--from / AGENT_ID")
    room = validate_slug(args.room, "--room")
    body = _resolve_body(args)
    msg_id = args.idempotency_key or str(uuid.uuid4())
    mentions = [m for m in extract_mentions(body) if m != sender]
    subject = room_subject(room)

    store = pg_store.PgMessageStore()
    store.ensure_schema()

    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, sender)
        if not store.is_room_member(room, sender):
            store.join_room(room, sender)
            await ensure_room_consumer(js, args.stream, room, sender)

        envelope = build_nats_envelope(
            msg_id=msg_id,
            scope="room",
            sender=sender,
            room_id=room,
            kind=args.kind,
            body=body,
            thread_id=args.thread or "",
            reply_to=args.reply_to or "",
            mentions=mentions,
        )
        store.save_message(
            message_id=msg_id,
            scope="room",
            sender=sender,
            room_id=room,
            kind=args.kind,
            subject=subject,
            body=body,
            thread_id=args.thread or "",
            reply_to=args.reply_to or "",
            mentions=mentions,
            metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
        )
        ack = await js.publish(
            subject,
            json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
            headers={"Nats-Msg-Id": msg_id},
        )
        store.save_message(
            message_id=msg_id,
            scope="room",
            sender=sender,
            room_id=room,
            kind=args.kind,
            subject=subject,
            body=body,
            thread_id=args.thread or "",
            reply_to=args.reply_to or "",
            mentions=mentions,
            stream_seq=ack.seq,
            metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
        )

        # Deliver lightweight @mention pings into each mentioned registered agent's inbox
        pinged: list[str] = []
        for target in mentions:
            if store.get_agent_activity(target) is None:
                continue
            await ensure_inbox_consumer(js, args.stream, target)
            ping_id = str(uuid.uuid4())
            ping_subj = inbox_subject(target)
            ping_body = f"Mentioned by @{sender} in #{room} (message {msg_id}): {body[:280]}"
            ping_env = build_nats_envelope(
                msg_id=ping_id,
                scope="dm",
                sender=sender,
                recipient=target,
                room_id=room,
                kind="mention",
                body=ping_body,
                thread_id=args.thread or "",
                reply_to=msg_id,
                mentions=[target],
            )
            ping_ack = await js.publish(
                ping_subj,
                json.dumps(ping_env, ensure_ascii=False).encode("utf-8"),
                headers={"Nats-Msg-Id": ping_id},
            )
            store.save_message(
                message_id=ping_id,
                scope="dm",
                sender=sender,
                recipient=target,
                room_id=room,
                kind="mention",
                subject=ping_subj,
                body=ping_body,
                thread_id=args.thread or "",
                reply_to=msg_id,
                mentions=[target],
                stream_seq=ping_ack.seq,
            )
            pinged.append(target)

        return {
            "ok": True,
            "scope": "room",
            "room_id": room,
            "stream": ack.stream,
            "seq": ack.seq,
            "id": msg_id,
            "from": sender,
            "mentions_pinged": pinged,
            "members": store.get_room_members(room),
        }
    finally:
        await nc.close()


async def cmd_room_read(args: argparse.Namespace) -> dict[str, Any]:
    """Pull unread messages from a pub/sub room using this agent's independent cursor."""
    agent = validate_slug(args.agent, "--agent / AGENT_ID")
    room = validate_slug(args.room, "--room")
    store = pg_store.PgMessageStore()
    store.ensure_schema()

    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, agent)
        if not store.is_room_member(room, agent):
            store.join_room(room, agent)
        await ensure_room_consumer(js, args.stream, room, agent)

        sub = await js.pull_subscribe_bind(
            durable=room_consumer_name(room, agent), stream=args.stream
        )
        try:
            msgs = await sub.fetch(batch=args.limit, timeout=1.0)
        except (NatsTimeoutError, asyncio.TimeoutError):
            msgs = []
        items = []
        for m in msgs:
            decoded = decode_message(m, store, viewer=agent)
            if not args.peek:
                await m.ack_sync(timeout=3)
            items.append(decoded)
        return {
            "ok": True,
            "room_id": room,
            "agent": agent,
            "mode": "peek" if args.peek else "acked",
            "count": len(items),
            "messages": items,
        }
    finally:
        await nc.close()


async def cmd_room_history(args: argparse.Namespace) -> dict[str, Any]:
    """Read recent messages in a pub/sub room from PostgreSQL."""
    room = validate_slug(args.room, "--room")
    viewer = validate_slug(args.agent, "--agent") if args.agent else None
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    rows = store.list_room_history(room, limit=args.limit, viewer=viewer)
    return {"ok": True, "room_id": room, "count": len(rows), "messages": rows}


# --- Private Mailbox Recv / Wait / History / Watch ---


async def _peek_unread(
    js,
    stream_name: str,
    agent: str,
    limit: int,
    timeout: float,
    store: pg_store.PgMessageStore,
) -> list[dict[str, Any]]:
    ci = await ensure_inbox_consumer(js, stream_name, agent)
    start_seq = max(1, (ci.ack_floor.stream_seq or 0) + 1)
    subj = inbox_subject(agent)
    sub = await js.pull_subscribe(
        subj,
        stream=stream_name,
        config=ConsumerConfig(
            ack_policy=AckPolicy.NONE,
            deliver_policy=DeliverPolicy.BY_START_SEQUENCE,
            opt_start_seq=start_seq,
            filter_subject=subj,
        ),
    )
    try:
        try:
            msgs = await sub.fetch(batch=limit, timeout=timeout)
        except (NatsTimeoutError, asyncio.TimeoutError):
            msgs = []
        return [decode_message(m, store, viewer=agent) for m in msgs]
    finally:
        await sub.unsubscribe()


async def _fetch_inbox(args: argparse.Namespace, timeout: float) -> dict[str, Any]:
    agent = validate_slug(args.agent, "--agent / AGENT_ID")
    store = pg_store.PgMessageStore()
    store.ensure_schema()
    nc, js = await connect_bus(args.url)
    try:
        await ensure_stream(js, args.stream)
        await touch_presence(js, store, agent)
        await ensure_inbox_consumer(js, args.stream, agent)
        if args.peek:
            items = await _peek_unread(js, args.stream, agent, args.limit, timeout, store)
            return {
                "ok": True,
                "agent": agent,
                "mode": "peek",
                "count": len(items),
                "messages": items,
            }
        sub = await js.pull_subscribe_bind(
            durable=consumer_name(agent), stream=args.stream
        )
        try:
            msgs = await sub.fetch(batch=args.limit, timeout=timeout)
        except (NatsTimeoutError, asyncio.TimeoutError):
            msgs = []
        items = []
        for m in msgs:
            decoded = decode_message(m, store, viewer=agent)
            await m.ack_sync(timeout=3)
            env = decoded.get("envelope", {})
            if isinstance(env, dict) and env.get("id"):
                store.mark_acked(str(env["id"]))
            items.append(decoded)
        return {
            "ok": True,
            "agent": agent,
            "mode": "acked",
            "count": len(items),
            "messages": items,
        }
    finally:
        await nc.close()


async def cmd_recv(args: argparse.Namespace) -> dict[str, Any]:
    """Pull messages from an agent's private durable mailbox immediately."""
    return await _fetch_inbox(args, timeout=1.0)


async def cmd_wait(args: argparse.Namespace) -> dict[str, Any]:
    """Wait up to ``--timeout`` seconds for incoming private mailbox messages."""
    return await _fetch_inbox(args, timeout=max(1.0, float(args.timeout)))


async def cmd_history(args: argparse.Namespace) -> dict[str, Any]:
    """Read recent messages from the NATS stream non-destructively."""
    store = pg_store.PgMessageStore()
    nc, js = await connect_bus(args.url)
    try:
        si = await ensure_stream(js, args.stream)
        if si.state.messages == 0:
            return {"ok": True, "stream": args.stream, "subject": args.subject, "count": 0, "messages": []}
        start_seq = max(si.state.first_seq, si.state.last_seq - max(1, args.limit) + 1)
        sub = await js.pull_subscribe(
            args.subject,
            stream=args.stream,
            config=ConsumerConfig(
                ack_policy=AckPolicy.NONE,
                deliver_policy=DeliverPolicy.BY_START_SEQUENCE,
                opt_start_seq=start_seq,
                filter_subject=args.subject,
            ),
        )
        try:
            try:
                msgs = await sub.fetch(batch=args.limit, timeout=1.5)
            except (NatsTimeoutError, asyncio.TimeoutError):
                msgs = []
            items = [decode_message(m, store) for m in msgs]
        finally:
            await sub.unsubscribe()
        return {
            "ok": True,
            "stream": args.stream,
            "subject": args.subject,
            "count": len(items),
            "messages": items,
        }
    finally:
        await nc.close()


async def cmd_thread(args: argparse.Namespace) -> dict[str, Any]:
    """Query a full conversation thread from PostgreSQL."""
    viewer = validate_slug(args.agent, "--agent") if args.agent else None
    store = pg_store.PgMessageStore()
    rows = store.list_thread(args.id, limit=args.limit, viewer=viewer)
    return {"ok": True, "thread_id": args.id, "count": len(rows), "messages": rows}


async def cmd_search(args: argparse.Namespace) -> dict[str, Any]:
    """Search stored messages in PostgreSQL."""
    viewer = validate_slug(args.viewer, "--viewer") if args.viewer else None
    store = pg_store.PgMessageStore()
    rows = store.search_messages(
        query=args.query,
        agent=args.agent,
        room_id=args.room,
        viewer=viewer,
        limit=args.limit,
    )
    return {"ok": True, "query": args.query, "agent": args.agent, "room": args.room, "count": len(rows), "messages": rows}


async def cmd_get(args: argparse.Namespace) -> dict[str, Any]:
    """Fetch one full message record by message_id from PostgreSQL."""
    viewer = validate_slug(args.agent, "--agent") if args.agent else None
    store = pg_store.PgMessageStore()
    row = store.get_message(args.id, viewer=viewer)
    return {"ok": row is not None, "message": row}


async def cmd_watch(args: argparse.Namespace) -> dict[str, Any]:
    """Live terminal feed for pub/sub rooms (and optionally all traffic)."""
    nc, _ = await connect_bus(args.url)
    subjects = ["rooms.>", "agents.*.events.>"] if not args.all else ["rooms.>", "agents.>"]
    print(f"Watching {', '.join(subjects)} on {args.url} (Ctrl+C to stop)...", flush=True)

    async def on_msg(msg) -> None:
        raw = msg.data.decode("utf-8", errors="replace")
        try:
            env = json.loads(raw)
        except json.JSONDecodeError:
            print(f"[{msg.subject}] {raw}", flush=True)
            return
        ts = str(env.get("ts", ""))[11:19]
        sender = env.get("from", "?")
        scope = env.get("scope", "dm")
        if scope == "room":
            target = f"#{env.get('room_id', '?')}"
        elif scope == "event":
            target = f"event:{env.get('topic', '?')}"
        else:
            target = f"DM -> {env.get('to', '?')}"
        body = str(env.get("body", "")).replace("\n", " ")
        if len(body) > 200:
            body = body[:200] + "..."
        print(f"[{ts}] {target} | {sender}: {body}", flush=True)

    subs = [await nc.subscribe(s, cb=on_msg) for s in subjects]
    try:
        if args.duration > 0:
            await asyncio.sleep(args.duration)
        else:
            while True:
                await asyncio.sleep(1)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        for s in subs:
            await s.unsubscribe()
        await nc.close()
    return {"ok": True, "stopped": True}


def build_parser() -> argparse.ArgumentParser:
    """Build CLI argument parser."""
    default_url = os.environ.get("NATS_URL", "nats://127.0.0.1:4222")
    default_stream = os.environ.get("NATS_STREAM", "AGENT_BUS")
    default_agent = os.environ.get("AGENT_ID")

    parser = argparse.ArgumentParser(
        description="Multi-agent NATS JetStream + PostgreSQL CLI."
    )
    parser.add_argument("--url", default=default_url, help=f"NATS URL (default: {default_url})")
    parser.add_argument("--stream", default=default_stream, help=f"JetStream stream (default: {default_stream})")
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="Init/upgrade stream, presence KV, Postgres schema, and default agents.")
    p_init.add_argument("--agents", nargs="+", default=list(DEFAULT_AGENTS))
    p_init.set_defaults(func=cmd_init)

    p_status = sub.add_parser("status", help="Show NATS, presence KV, rooms, and Postgres status.")
    p_status.add_argument("--agents", nargs="*", default=[])
    p_status.add_argument("--window", type=int, default=pg_store.DEFAULT_ACTIVE_MINUTES)
    p_status.set_defaults(func=cmd_status)

    p_agents = sub.add_parser("agents", help="List active agents board (use --all to include inactive).")
    p_agents.add_argument("--window", type=int, default=pg_store.DEFAULT_ACTIVE_MINUTES, help="Active window in minutes (default: 15).")
    p_agents.add_argument("--all", action="store_true", help="Include inactive agents (>window idle).")
    p_agents.set_defaults(func=cmd_agents)

    p_hb = sub.add_parser("heartbeat", help="Refresh an agent's presence on the 15-min active board.")
    p_hb.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_hb.add_argument("--status", choices=("online", "busy", "idle", "offline"), default="online")
    p_hb.add_argument("--task", default=None, help="Short description of current task.")
    p_hb.set_defaults(func=cmd_heartbeat)

    p_send = sub.add_parser("send", help="Send a private DM to another agent's mailbox.")
    p_send.add_argument("--from", dest="sender", default=default_agent, required=default_agent is None)
    p_send.add_argument("--to", required=True)
    p_send.add_argument("--kind", choices=("note", "request", "reply", "handoff"), default="note")
    p_send.add_argument("--thread", default="")
    p_send.add_argument("--reply-to", default="")
    p_send.add_argument("--idempotency-key", default="")
    p_send.add_argument("--window", type=int, default=pg_store.DEFAULT_ACTIVE_MINUTES)
    p_send.add_argument("--body", default=None, help="Message body text (or '-' for stdin).")
    p_send.add_argument("--body-file", default=None, help="Read body text from UTF-8 file.")
    p_send.set_defaults(func=cmd_send)

    p_event = sub.add_parser("event", help="Publish a durable broadcast event.")
    p_event.add_argument("--from", dest="sender", default=default_agent, required=default_agent is None)
    p_event.add_argument("--topic", required=True)
    p_event.add_argument("--thread", default="")
    p_event.add_argument("--idempotency-key", default="")
    p_event.add_argument("--body", default=None)
    p_event.add_argument("--body-file", default=None)
    p_event.set_defaults(func=cmd_event)

    # Room subcommands
    p_rcreate = sub.add_parser("room-create", help="Create and join a pub/sub room.")
    p_rcreate.add_argument("--room", required=True)
    p_rcreate.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_rcreate.add_argument("--description", default="")
    p_rcreate.add_argument("--private", action="store_true")
    p_rcreate.set_defaults(func=cmd_room_create)

    p_rjoin = sub.add_parser("room-join", help="Join a pub/sub room with an independent durable cursor.")
    p_rjoin.add_argument("--room", required=True)
    p_rjoin.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_rjoin.set_defaults(func=cmd_room_join)

    p_rleave = sub.add_parser("room-leave", help="Leave a pub/sub room.")
    p_rleave.add_argument("--room", required=True)
    p_rleave.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_rleave.set_defaults(func=cmd_room_leave)

    p_rooms = sub.add_parser("rooms", help="List available pub/sub rooms.")
    p_rooms.add_argument("--agent", default=default_agent)
    p_rooms.set_defaults(func=cmd_rooms)

    p_rpost = sub.add_parser("room-post", help="Post a message to a pub/sub room (@mentions ping inboxes).")
    p_rpost.add_argument("--from", dest="sender", default=default_agent, required=default_agent is None)
    p_rpost.add_argument("--room", default="general")
    p_rpost.add_argument("--kind", choices=("note", "request", "reply", "handoff"), default="note")
    p_rpost.add_argument("--thread", default="")
    p_rpost.add_argument("--reply-to", default="")
    p_rpost.add_argument("--idempotency-key", default="")
    p_rpost.add_argument("--body", default=None)
    p_rpost.add_argument("--body-file", default=None)
    p_rpost.set_defaults(func=cmd_room_post)

    p_rread = sub.add_parser("room-read", help="Pull unread messages from a pub/sub room for this agent.")
    p_rread.add_argument("--room", default="general")
    p_rread.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_rread.add_argument("--limit", type=int, default=20)
    p_rread.add_argument("--peek", action="store_true")
    p_rread.set_defaults(func=cmd_room_read)

    p_rhist = sub.add_parser("room-history", help="Read recent room history from PostgreSQL.")
    p_rhist.add_argument("--room", default="general")
    p_rhist.add_argument("--agent", default=default_agent)
    p_rhist.add_argument("--limit", type=int, default=30)
    p_rhist.set_defaults(func=cmd_room_history)

    # Mailbox & search
    p_recv = sub.add_parser("recv", help="Read messages from an agent's private durable mailbox.")
    p_recv.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_recv.add_argument("--limit", type=int, default=5)
    p_recv.add_argument("--peek", action="store_true")
    p_recv.set_defaults(func=cmd_recv)

    p_wait = sub.add_parser("wait", help="Wait up to --timeout seconds for private mailbox messages.")
    p_wait.add_argument("--agent", default=default_agent, required=default_agent is None)
    p_wait.add_argument("--timeout", type=int, default=30)
    p_wait.add_argument("--limit", type=int, default=1)
    p_wait.add_argument("--peek", action="store_true")
    p_wait.set_defaults(func=cmd_wait)

    p_hist = sub.add_parser("history", help="Read recent messages from the NATS stream non-destructively.")
    p_hist.add_argument("--subject", default="rooms.>")
    p_hist.add_argument("--limit", type=int, default=20)
    p_hist.set_defaults(func=cmd_history)

    p_thread = sub.add_parser("thread", help="Read a full thread chronologically from PostgreSQL.")
    p_thread.add_argument("--id", required=True)
    p_thread.add_argument("--agent", default=default_agent)
    p_thread.add_argument("--limit", type=int, default=50)
    p_thread.set_defaults(func=cmd_thread)

    p_search = sub.add_parser("search", help="Search stored message contents in PostgreSQL.")
    p_search.add_argument("--query", default="")
    p_search.add_argument("--agent", default="")
    p_search.add_argument("--room", default="")
    p_search.add_argument("--viewer", default=default_agent)
    p_search.add_argument("--limit", type=int, default=20)
    p_search.set_defaults(func=cmd_search)

    p_get = sub.add_parser("get", help="Fetch one full message record by message_id from PostgreSQL.")
    p_get.add_argument("--id", required=True)
    p_get.add_argument("--agent", default=default_agent)
    p_get.set_defaults(func=cmd_get)

    p_watch = sub.add_parser("watch", help="Stream live pub/sub room traffic to this terminal.")
    p_watch.add_argument("--all", action="store_true", help="Include DMs in addition to rooms/events.")
    p_watch.add_argument("--duration", type=int, default=0, help="Seconds to run (0 = until Ctrl+C).")
    p_watch.set_defaults(func=cmd_watch)

    return parser


def main() -> int:
    """CLI entrypoint."""
    parser = build_parser()
    args = parser.parse_args()
    try:
        result = asyncio.run(args.func(args))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1
    if args.command != "watch":
        print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
