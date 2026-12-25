#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "nats-py>=2.9.0",
#   "mcp>=2.0.0",
#   "keyring>=25.0.0",
#   "psycopg[binary]>=3.2.0",
# ]
# ///
"""Stdio MCP server giving any registered agent private mailboxes, pub/sub rooms, and presence.

Configure per-agent identity via ``AGENT_ID`` (e.g. ``antigravity``, ``claude``,
``gemini_2``) and broker URL via ``NATS_URL`` (default ``nats://127.0.0.1:4222``).
Credentials for both NATS and PostgreSQL come from the OS keyring.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any, Optional
import uuid

from mcp.server.mcpserver import MCPServer
import nats
from nats.errors import TimeoutError as NatsTimeoutError
from nats.js.errors import NotFoundError

import creds
import nats_bus
import pg_store

AGENT_ID = os.environ.get("AGENT_ID", "agent")
NATS_URL = os.environ.get("NATS_URL", "nats://127.0.0.1:4222")
NATS_STREAM = os.environ.get("NATS_STREAM", "AGENT_BUS")

SELF_ID = nats_bus.validate_slug(AGENT_ID, "AGENT_ID")

mcp = MCPServer("nats-agent-bus")


class BusState:
    """Owns the lazy NATS connection, durable inbox/room subscriptions, and Postgres store."""

    def __init__(self) -> None:
        self.nc = None
        self.js = None
        self.inbox_sub = None
        self.room_subs: dict[str, Any] = {}
        self.lock = asyncio.Lock()
        self.unacked: dict[str, Any] = {}
        self.store = pg_store.PgMessageStore()
        self._bootstrapped = False

    def _connect_kwargs(self) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "servers": [NATS_URL],
            "connect_timeout": 3,
            "max_reconnect_attempts": -1,
            "reconnect_time_wait": 2,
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

    async def ensure_ready(self):
        """Connect, ensure schema/stream/KV/inbox, auto-join #general on first contact, and refresh presence."""
        async with self.lock:
            if self.nc is None or not self.nc.is_connected:
                self.nc = await nats.connect(**self._connect_kwargs())
                self.js = self.nc.jetstream(timeout=5)
                self.inbox_sub = None
                self.room_subs.clear()
            if not self._bootstrapped:
                await asyncio.to_thread(self.store.ensure_schema)
                await nats_bus.ensure_stream(self.js, NATS_STREAM)
                await nats_bus.ensure_presence_kv(self.js)
                existing = await asyncio.to_thread(self.store.get_agent_activity, SELF_ID)
                if existing is None:
                    await asyncio.to_thread(self.store.register_agent, SELF_ID, runtime="mcp")
                    await asyncio.to_thread(self.store.join_room, "general", SELF_ID)
                await nats_bus.ensure_inbox_consumer(self.js, NATS_STREAM, SELF_ID)
                if await asyncio.to_thread(self.store.is_room_member, "general", SELF_ID):
                    await nats_bus.ensure_room_consumer(self.js, NATS_STREAM, "general", SELF_ID)
                self._bootstrapped = True
            if self.inbox_sub is None:
                self.inbox_sub = await self.js.pull_subscribe_bind(
                    durable=nats_bus.consumer_name(SELF_ID), stream=NATS_STREAM
                )
            await nats_bus.touch_presence(self.js, self.store, SELF_ID)
            return self.nc, self.js, self.inbox_sub

    async def get_room_sub(self, room_id: str):
        """Ensure membership + durable room consumer and return bound pull subscription."""
        clean_room = nats_bus.validate_slug(room_id, "room_id")
        _, js, _ = await self.ensure_ready()
        if not await asyncio.to_thread(self.store.is_room_member, clean_room, SELF_ID):
            await asyncio.to_thread(self.store.join_room, clean_room, SELF_ID)
        await nats_bus.ensure_room_consumer(js, NATS_STREAM, clean_room, SELF_ID)
        if clean_room not in self.room_subs:
            self.room_subs[clean_room] = await js.pull_subscribe_bind(
                durable=nats_bus.room_consumer_name(clean_room, SELF_ID),
                stream=NATS_STREAM,
            )
        return self.room_subs[clean_room]


state = BusState()


async def _decode(msg) -> tuple[str, dict[str, Any]]:
    decoded = await asyncio.to_thread(nats_bus.decode_message, msg, state.store, SELF_ID)
    env = decoded.get("envelope", {})
    msg_id = str(
        (env.get("id") if isinstance(env, dict) else None)
        or f"seq-{decoded.get('stream_seq')}"
    )
    decoded["message_id"] = msg_id
    return msg_id, decoded


# --- Identity, Active/Inactive Board & Status ---


@mcp.tool()
async def nats_register(
    display_name: str = "",
    runtime: str = "mcp",
    role: str = "general",
    capabilities: Optional[list[str]] = None,
    rooms: Optional[list[str]] = None,
    current_task: str = "",
) -> dict[str, Any]:
    """Self-register or update this agent's profile, join rooms (default #general), and go active."""
    _, js, _ = await state.ensure_ready()
    row = await asyncio.to_thread(
        state.store.register_agent,
        SELF_ID,
        display_name=display_name or SELF_ID,
        runtime=runtime,
        role=role,
        capabilities=capabilities or [],
        status="online",
        current_task=current_task,
    )
    target_rooms = [nats_bus.validate_slug(r, "room") for r in (rooms or ["general"])]
    joined = []
    for r in target_rooms:
        await asyncio.to_thread(state.store.join_room, r, SELF_ID)
        ci = await nats_bus.ensure_room_consumer(js, NATS_STREAM, r, SELF_ID)
        joined.append({"room_id": r, "consumer": ci.name})
    await nats_bus.touch_presence(js, state.store, SELF_ID, status="online", current_task=current_task)
    return {
        "ok": True,
        "agent": row,
        "private_mailbox": nats_bus.inbox_subject(SELF_ID),
        "joined_rooms": joined,
    }


@mcp.tool()
async def nats_list_agents(
    active_only: bool = True, active_minutes: int = pg_store.DEFAULT_ACTIVE_MINUTES
) -> dict[str, Any]:
    """Show the active agent board (default 15-minute window); set active_only=False to include inactive agents."""
    _, js, _ = await state.ensure_ready()
    board = await asyncio.to_thread(state.store.list_agents_board, active_minutes)
    live_kv = await nats_bus.list_live_kv_agents(js)
    out: dict[str, Any] = {
        "self_id": SELF_ID,
        "active_window_minutes": board["active_window_minutes"],
        "presence_kv_active": live_kv,
        "active_count": board["active_count"],
        "active": board["active"],
    }
    if not active_only:
        out["inactive_count"] = board["inactive_count"]
        out["inactive"] = board["inactive"]
    return out


@mcp.tool()
async def nats_set_status(status: str = "online", current_task: str = "") -> dict[str, Any]:
    """Update this agent's status ('online'|'busy'|'idle'|'offline') and current_task on the active board."""
    if status not in ("online", "busy", "idle", "offline"):
        raise ValueError("status must be one of: online, busy, idle, offline")
    _, js, _ = await state.ensure_ready()
    row = await nats_bus.touch_presence(
        js, state.store, SELF_ID, status=status, current_task=current_task
    )
    return {"ok": True, "agent": row}


@mcp.tool()
async def nats_status(active_minutes: int = pg_store.DEFAULT_ACTIVE_MINUTES) -> dict[str, Any]:
    """Return NATS JetStream, AGENT_PRESENCE KV, inbox counts, rooms, and Postgres stats."""
    nc, js, _ = await state.ensure_ready()
    si = await js.stream_info(NATS_STREAM)
    board = await asyncio.to_thread(state.store.list_agents_board, active_minutes)
    live_kv = await nats_bus.list_live_kv_agents(js)
    pg_health = await asyncio.to_thread(state.store.health)
    self_ci = await js.consumer_info(NATS_STREAM, nats_bus.consumer_name(SELF_ID))
    return {
        "agent_id": SELF_ID,
        "url": NATS_URL,
        "connected": nc.is_connected,
        "stream": NATS_STREAM,
        "subjects": si.config.subjects,
        "messages": si.state.messages,
        "self_inbox_pending": self_ci.num_pending,
        "unacked_in_session": len(state.unacked),
        "presence_kv_active": live_kv,
        "active_agents": [a["agent_id"] for a in board["active"]],
        "inactive_agents": [a["agent_id"] for a in board["inactive"]],
        "postgres": pg_health,
    }


# --- Private Mailboxes (DMs) ---


@mcp.tool()
async def nats_send(
    to: str,
    body: str,
    kind: str = "note",
    thread_id: str = "",
    reply_to: str = "",
    idempotency_key: str = "",
) -> dict[str, Any]:
    """Send a private DM to another agent's mailbox (never fails if recipient is AFK)."""
    recipient = nats_bus.validate_slug(to, "to")
    if kind not in ("note", "request", "reply", "handoff"):
        raise ValueError("kind must be one of: note, request, reply, handoff")
    _, js, _ = await state.ensure_ready()
    recipient_info = await asyncio.to_thread(state.store.get_agent_activity, recipient)
    await nats_bus.ensure_inbox_consumer(js, NATS_STREAM, recipient)

    msg_id = idempotency_key or str(uuid.uuid4())
    subject = nats_bus.inbox_subject(recipient)
    envelope = nats_bus.build_nats_envelope(
        msg_id=msg_id,
        scope="dm",
        sender=SELF_ID,
        recipient=recipient,
        kind=kind,
        body=body,
        thread_id=thread_id,
        reply_to=reply_to,
    )
    await asyncio.to_thread(
        state.store.save_message,
        message_id=msg_id,
        scope="dm",
        sender=SELF_ID,
        recipient=recipient,
        kind=kind,
        subject=subject,
        body=body,
        thread_id=thread_id,
        reply_to=reply_to,
        metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
    )
    ack = await js.publish(
        subject,
        json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
        headers={"Nats-Msg-Id": msg_id},
    )
    await asyncio.to_thread(
        state.store.save_message,
        message_id=msg_id,
        scope="dm",
        sender=SELF_ID,
        recipient=recipient,
        kind=kind,
        subject=subject,
        body=body,
        thread_id=thread_id,
        reply_to=reply_to,
        stream_seq=ack.seq,
        metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
    )
    return {
        "accepted": True,
        "scope": "dm",
        "stored_in_postgres": True,
        "body_offloaded": envelope["body_in_postgres"],
        "id": msg_id,
        "stream": ack.stream,
        "seq": ack.seq,
        "duplicate": bool(ack.duplicate),
        "from": SELF_ID,
        "to": recipient,
        "recipient_registered": recipient_info is not None,
        "recipient_active": bool(recipient_info["active"]) if recipient_info else False,
        "subject": subject,
    }


async def _pull_inbox(limit: int, timeout: float, auto_ack: bool) -> dict[str, Any]:
    capped = max(1, min(20, int(limit)))
    _, _, sub = await state.ensure_ready()
    try:
        msgs = await sub.fetch(batch=capped, timeout=timeout)
    except (NatsTimeoutError, asyncio.TimeoutError):
        msgs = []
    results = []
    for m in msgs:
        msg_id, record = await _decode(m)
        if auto_ack:
            await m.ack_sync(timeout=3)
            await asyncio.to_thread(state.store.mark_acked, msg_id)
            record["acked"] = True
        else:
            state.unacked[msg_id] = m
            record["acked"] = False
        results.append(record)
    return {"agent_id": SELF_ID, "count": len(results), "messages": results}


@mcp.tool()
async def nats_check_inbox(limit: int = 5, auto_ack: bool = True) -> dict[str, Any]:
    """Check this agent's private durable mailbox immediately (1-20 messages)."""
    return await _pull_inbox(limit=limit, timeout=1.0, auto_ack=auto_ack)


@mcp.tool()
async def nats_wait_for_message(
    timeout_seconds: int = 30, limit: int = 1, auto_ack: bool = True
) -> dict[str, Any]:
    """Wait up to timeout_seconds (1-120) for incoming private mailbox messages."""
    bounded = max(1, min(120, int(timeout_seconds)))
    return await _pull_inbox(limit=limit, timeout=float(bounded), auto_ack=auto_ack)


@mcp.tool()
async def nats_ack(message_id: str) -> dict[str, Any]:
    """Acknowledge a message previously pulled with auto_ack=False in this session."""
    msg = state.unacked.pop(message_id, None)
    if msg is None:
        return {"acked": False, "message_id": message_id, "error": "not found in unacked session messages"}
    await msg.ack_sync(timeout=3)
    await asyncio.to_thread(state.store.mark_acked, message_id)
    return {"acked": True, "message_id": message_id}


# --- Pub/Sub Rooms ---


@mcp.tool()
async def nats_list_rooms() -> dict[str, Any]:
    """List all public pub/sub rooms plus any private rooms this agent belongs to."""
    await state.ensure_ready()
    rooms = await asyncio.to_thread(state.store.list_rooms, SELF_ID)
    return {"agent_id": SELF_ID, "count": len(rooms), "rooms": rooms}


@mcp.tool()
async def nats_create_room(
    room_id: str, description: str = "", is_private: bool = False
) -> dict[str, Any]:
    """Create and join a pub/sub room (e.g. 'architecture', 'debugging')."""
    clean = nats_bus.validate_slug(room_id, "room_id")
    _, js, _ = await state.ensure_ready()
    record = await asyncio.to_thread(
        state.store.create_room,
        clean,
        description=description,
        is_private=is_private,
        created_by=SELF_ID,
    )
    membership = await asyncio.to_thread(state.store.join_room, clean, SELF_ID)
    await nats_bus.ensure_room_consumer(js, NATS_STREAM, clean, SELF_ID)
    return {"ok": True, "room": record, "membership": membership}


@mcp.tool()
async def nats_join_room(room_id: str) -> dict[str, Any]:
    """Join a pub/sub room with an independent durable cursor."""
    clean = nats_bus.validate_slug(room_id, "room_id")
    _, js, _ = await state.ensure_ready()
    membership = await asyncio.to_thread(state.store.join_room, clean, SELF_ID)
    ci = await nats_bus.ensure_room_consumer(js, NATS_STREAM, clean, SELF_ID)
    return {"ok": True, "room_id": clean, "consumer": ci.name, "members": membership["members"]}


@mcp.tool()
async def nats_leave_room(room_id: str) -> dict[str, Any]:
    """Leave a pub/sub room and remove this agent's room cursor."""
    clean = nats_bus.validate_slug(room_id, "room_id")
    _, js, _ = await state.ensure_ready()
    state.room_subs.pop(clean, None)
    left = await asyncio.to_thread(state.store.leave_room, clean, SELF_ID)
    deleted = await nats_bus.delete_room_consumer(js, NATS_STREAM, clean, SELF_ID)
    return {"ok": True, "room_id": clean, "left": left, "consumer_deleted": deleted}


@mcp.tool()
async def nats_room_post(
    body: str,
    room_id: str = "general",
    kind: str = "note",
    thread_id: str = "",
    reply_to: str = "",
) -> dict[str, Any]:
    """Post a message to a shared pub/sub room; any @agent_id mentions ping their private inbox."""
    clean_room = nats_bus.validate_slug(room_id, "room_id")
    if kind not in ("note", "request", "reply", "handoff"):
        raise ValueError("kind must be one of: note, request, reply, handoff")
    _, js, _ = await state.ensure_ready()
    if not await asyncio.to_thread(state.store.is_room_member, clean_room, SELF_ID):
        await asyncio.to_thread(state.store.join_room, clean_room, SELF_ID)
        await nats_bus.ensure_room_consumer(js, NATS_STREAM, clean_room, SELF_ID)

    msg_id = str(uuid.uuid4())
    mentions = [m for m in nats_bus.extract_mentions(body) if m != SELF_ID]
    subject = nats_bus.room_subject(clean_room)
    envelope = nats_bus.build_nats_envelope(
        msg_id=msg_id,
        scope="room",
        sender=SELF_ID,
        room_id=clean_room,
        kind=kind,
        body=body,
        thread_id=thread_id,
        reply_to=reply_to,
        mentions=mentions,
    )
    await asyncio.to_thread(
        state.store.save_message,
        message_id=msg_id,
        scope="room",
        sender=SELF_ID,
        room_id=clean_room,
        kind=kind,
        subject=subject,
        body=body,
        thread_id=thread_id,
        reply_to=reply_to,
        mentions=mentions,
        metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
    )
    ack = await js.publish(
        subject,
        json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
        headers={"Nats-Msg-Id": msg_id},
    )
    await asyncio.to_thread(
        state.store.save_message,
        message_id=msg_id,
        scope="room",
        sender=SELF_ID,
        room_id=clean_room,
        kind=kind,
        subject=subject,
        body=body,
        thread_id=thread_id,
        reply_to=reply_to,
        mentions=mentions,
        stream_seq=ack.seq,
        metadata={"body_in_postgres": envelope["body_in_postgres"], "body_bytes": envelope["body_bytes"]},
    )

    pinged: list[str] = []
    for target in mentions:
        if await asyncio.to_thread(state.store.get_agent_activity, target) is None:
            continue
        await nats_bus.ensure_inbox_consumer(js, NATS_STREAM, target)
        ping_id = str(uuid.uuid4())
        ping_subj = nats_bus.inbox_subject(target)
        ping_body = f"Mentioned by @{SELF_ID} in #{clean_room} (message {msg_id}): {body[:280]}"
        ping_env = nats_bus.build_nats_envelope(
            msg_id=ping_id,
            scope="dm",
            sender=SELF_ID,
            recipient=target,
            room_id=clean_room,
            kind="mention",
            body=ping_body,
            thread_id=thread_id,
            reply_to=msg_id,
            mentions=[target],
        )
        ping_ack = await js.publish(
            ping_subj,
            json.dumps(ping_env, ensure_ascii=False).encode("utf-8"),
            headers={"Nats-Msg-Id": ping_id},
        )
        await asyncio.to_thread(
            state.store.save_message,
            message_id=ping_id,
            scope="dm",
            sender=SELF_ID,
            recipient=target,
            room_id=clean_room,
            kind="mention",
            subject=ping_subj,
            body=ping_body,
            thread_id=thread_id,
            reply_to=msg_id,
            mentions=[target],
            stream_seq=ping_ack.seq,
        )
        pinged.append(target)

    members = await asyncio.to_thread(state.store.get_room_members, clean_room)
    return {
        "accepted": True,
        "room_id": clean_room,
        "id": msg_id,
        "seq": ack.seq,
        "from": SELF_ID,
        "mentions_pinged": pinged,
        "members": members,
    }


@mcp.tool()
async def nats_room_read(
    room_id: str = "general", limit: int = 20, auto_ack: bool = True
) -> dict[str, Any]:
    """Pull unread messages from a pub/sub room using this agent's independent cursor."""
    clean_room = nats_bus.validate_slug(room_id, "room_id")
    capped = max(1, min(50, int(limit)))
    sub = await state.get_room_sub(clean_room)
    try:
        msgs = await sub.fetch(batch=capped, timeout=1.0)
    except (NatsTimeoutError, asyncio.TimeoutError):
        msgs = []
    results = []
    for m in msgs:
        msg_id, record = await _decode(m)
        if auto_ack:
            await m.ack_sync(timeout=3)
            record["acked"] = True
        else:
            state.unacked[msg_id] = m
            record["acked"] = False
        results.append(record)
    return {"room_id": clean_room, "agent_id": SELF_ID, "count": len(results), "messages": results}


@mcp.tool()
async def nats_room_history(room_id: str = "general", limit: int = 30) -> dict[str, Any]:
    """Read recent messages in a pub/sub room from PostgreSQL (non-destructive catch-up)."""
    clean_room = nats_bus.validate_slug(room_id, "room_id")
    await state.ensure_ready()
    rows = await asyncio.to_thread(state.store.list_room_history, clean_room, limit, SELF_ID)
    return {"room_id": clean_room, "count": len(rows), "messages": rows}


# --- Broadcast Events & Privacy-Scoped Postgres Queries ---


@mcp.tool()
async def nats_publish_event(topic: str, body: str, thread_id: str = "") -> dict[str, Any]:
    """Persist event in PostgreSQL and publish under ``agents.<self>.events.<topic>``."""
    clean_topic = nats_bus.validate_topic(topic)
    _, js, _ = await state.ensure_ready()
    msg_id = str(uuid.uuid4())
    subject = nats_bus.event_subject(SELF_ID, clean_topic)
    envelope = nats_bus.build_nats_envelope(
        msg_id=msg_id,
        scope="event",
        sender=SELF_ID,
        recipient="*",
        kind="event",
        body=body,
        thread_id=thread_id,
        topic=clean_topic,
    )
    await asyncio.to_thread(
        state.store.save_message,
        message_id=msg_id,
        scope="event",
        sender=SELF_ID,
        recipient="*",
        kind="event",
        topic=clean_topic,
        subject=subject,
        body=body,
        thread_id=thread_id,
    )
    ack = await js.publish(
        subject,
        json.dumps(envelope, ensure_ascii=False).encode("utf-8"),
        headers={"Nats-Msg-Id": msg_id},
    )
    await asyncio.to_thread(
        state.store.save_message,
        message_id=msg_id,
        scope="event",
        sender=SELF_ID,
        recipient="*",
        kind="event",
        topic=clean_topic,
        subject=subject,
        body=body,
        thread_id=thread_id,
        stream_seq=ack.seq,
    )
    return {"published": True, "stored_in_postgres": True, "id": msg_id, "seq": ack.seq, "subject": subject}


@mcp.tool()
async def nats_get_thread(thread_id: str, limit: int = 50) -> dict[str, Any]:
    """Fetch a conversation thread visible to this agent chronologically from PostgreSQL."""
    await state.ensure_ready()
    rows = await asyncio.to_thread(state.store.list_thread, thread_id, limit, SELF_ID)
    return {"thread_id": thread_id, "count": len(rows), "messages": rows}


@mcp.tool()
async def nats_search(
    query: str = "", agent: str = "", room_id: str = "", limit: int = 20
) -> dict[str, Any]:
    """Search stored messages visible to this agent (own private DMs + accessible rooms)."""
    await state.ensure_ready()
    rows = await asyncio.to_thread(
        state.store.search_messages,
        query=query,
        agent=agent,
        room_id=room_id,
        viewer=SELF_ID,
        limit=limit,
    )
    return {"query": query, "agent": agent, "room_id": room_id, "count": len(rows), "messages": rows}


@mcp.tool()
async def nats_get_message(message_id: str) -> dict[str, Any]:
    """Fetch one complete stored message record visible to this agent by message_id."""
    await state.ensure_ready()
    row = await asyncio.to_thread(state.store.get_message, message_id, SELF_ID)
    return {"found": row is not None, "message": row}


# --- Shared AgentCommand Macros (UI Quick Menu) ---


@mcp.tool()
async def nats_list_macros(category: str = "") -> dict[str, Any]:
    """List prepacked prompt macros stored in AgentCommand's quick menu."""
    await state.ensure_ready()
    macros = await asyncio.to_thread(state.store.list_macros, category)
    return {"count": len(macros), "macros": macros}


@mcp.tool()
async def nats_save_macro(
    name: str,
    prompt: str,
    category: str = "general",
    macro_id: str = "",
    send_immediately: bool = False,
) -> dict[str, Any]:
    """Save or update a prepacked instruction macro in AgentCommand's UI quick menu."""
    await state.ensure_ready()
    import re as _re

    mid = macro_id.strip() or _re.sub(r"[^a-z0-9_-]+", "-", name.strip().lower()).strip("-")[:32] or f"macro-{uuid.uuid4().hex[:6]}"
    macro = await asyncio.to_thread(
        state.store.upsert_macro,
        macro_id=mid,
        name=name,
        prompt=prompt,
        category=category,
        send_immediately=send_immediately,
        created_by=SELF_ID,
    )
    return {"ok": True, "macro": macro}


@mcp.tool()
async def nats_delete_macro(macro_id: str) -> dict[str, Any]:
    """Delete a macro from AgentCommand's quick menu by macro_id."""
    await state.ensure_ready()
    deleted = await asyncio.to_thread(state.store.delete_macro, macro_id)
    return {"ok": True, "deleted": deleted, "macro_id": macro_id}


# --- Shared Group Scratchpads (agent_command.group_notes) ---


@mcp.tool()
async def nats_get_group_notes(group_id: str = "default") -> dict[str, Any]:
    """Read the shared Markdown scratchpad / handoff board for an AgentCommand group."""
    await state.ensure_ready()
    notes = await asyncio.to_thread(state.store.get_group_notes, group_id)
    return {"ok": True, "notes": notes}


@mcp.tool()
async def nats_save_group_notes(
    content: str, group_id: str = "default", append: bool = False
) -> dict[str, Any]:
    """Update or append to the shared Markdown scratchpad for an AgentCommand group."""
    await state.ensure_ready()
    notes = await asyncio.to_thread(
        state.store.save_group_notes, group_id, content, SELF_ID, append=append
    )
    return {"ok": True, "notes": notes}


if __name__ == "__main__":
    mcp.run(transport="stdio")
