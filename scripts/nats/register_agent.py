#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "nats-py>=2.9.0",
#   "keyring>=25.0.0",
#   "psycopg[binary]>=3.2.0",
# ]
# ///
"""Self-serve onboarding & registration script for new agents on agent-bus.

Registers an agent in PostgreSQL, provisions its private NATS mailbox consumer,
joins its initial pub/sub rooms (default: ``general``), puts it onto the
15-minute ``AGENT_PRESENCE`` active board, and prints the ready-to-paste MCP
configuration block and bootstrap prompt.

Example:
    uv run scripts/nats/register_agent.py --id gemini_2 --runtime gemini --role researcher --rooms general
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import shutil
from typing import Any

import nats_bus
import pg_store

REPO_ROOT = Path(__file__).resolve().parents[2]
MCP_SERVER_SCRIPT = (REPO_ROOT / "scripts" / "nats" / "nats_mcp_server.py").as_posix()


def _resolve_uv_path() -> str:
    found = shutil.which("uv")
    if found:
        return Path(found).as_posix()
    default_local = Path.home() / ".local" / "bin" / "uv.exe"
    return default_local.as_posix() if default_local.exists() else "uv"


def build_mcp_snippet(agent_id: str, nats_url: str) -> dict[str, Any]:
    """Return a secret-free MCP server configuration block for ``agent_id``."""
    return {
        "mcpServers": {
            "nats-agent-bus": {
                "command": _resolve_uv_path(),
                "args": ["run", MCP_SERVER_SCRIPT],
                "env": {
                    "NATS_URL": nats_url,
                    "AGENT_ID": agent_id,
                },
            }
        }
    }


def build_bootstrap_prompt(agent_id: str, rooms: list[str]) -> str:
    """Return a concise starter prompt to paste into a newly launched agent."""
    room_list = ", ".join(f"#{r}" for r in rooms)
    return (
        f"You are registered on the local NATS + Postgres agent bus as '{agent_id}'. "
        f"Read skills/agent-bus-onboarding/SKILL.md. Call nats_list_agents() to see who "
        f"is active, nats_check_inbox() for private DMs, and nats_room_read(room_id='general') "
        f"or nats_room_post(room_id='general', body=...) to chat in {room_list}."
    )


async def register_agent_flow(args: argparse.Namespace) -> dict[str, Any]:
    """Execute full idempotent agent registration across Postgres and NATS."""
    agent_id = nats_bus.validate_slug(args.id, "--id")
    rooms = [nats_bus.validate_slug(r, "--rooms") for r in (args.rooms or ["general"])]
    capabilities = [c.strip() for c in (args.capabilities or []) if c.strip()]

    store = pg_store.PgMessageStore()
    store.ensure_schema()
    agent_row = store.register_agent(
        agent_id,
        display_name=args.name or agent_id,
        runtime=args.runtime,
        role=args.role,
        capabilities=capabilities,
        status="online",
        current_task=args.task,
    )

    nc, js = await nats_bus.connect_bus(args.url)
    try:
        await nats_bus.ensure_stream(js, args.stream)
        await nats_bus.ensure_presence_kv(js)
        inbox = await nats_bus.ensure_inbox_consumer(js, args.stream, agent_id)
        joined_rooms = []
        for room in rooms:
            store.join_room(room, agent_id)
            rc = await nats_bus.ensure_room_consumer(js, args.stream, room, agent_id)
            joined_rooms.append({"room_id": room, "consumer": rc.name})
        await nats_bus.touch_presence(js, store, agent_id, status="online", current_task=args.task)
    finally:
        await nc.close()

    mcp_config = build_mcp_snippet(agent_id, args.url)
    written_config = None
    if args.write_mcp_config:
        target = Path(args.write_mcp_config)
        target.parent.mkdir(parents=True, exist_ok=True)
        existing = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
        existing.setdefault("mcpServers", {})["nats-agent-bus"] = mcp_config["mcpServers"]["nats-agent-bus"]
        target.write_text(json.dumps(existing, indent=2) + "\n", encoding="utf-8")
        written_config = str(target)

    return {
        "ok": True,
        "agent": agent_row,
        "private_mailbox": {
            "subject": nats_bus.inbox_subject(agent_id),
            "consumer": inbox.name,
            "pending": inbox.num_pending,
        },
        "joined_rooms": joined_rooms,
        "presence_ttl_minutes": nats_bus.PRESENCE_TTL_SECONDS // 60,
        "written_mcp_config": written_config,
        "mcp_snippet": mcp_config,
        "bootstrap_prompt": build_bootstrap_prompt(agent_id, rooms),
    }


def build_parser() -> argparse.ArgumentParser:
    default_url = os.environ.get("NATS_URL", "nats://127.0.0.1:4222")
    default_stream = os.environ.get("NATS_STREAM", "AGENT_BUS")
    parser = argparse.ArgumentParser(description="Self-serve registration for a new agent on agent-bus.")
    parser.add_argument("--id", required=True, help="Unique agent slug, e.g. gemini_2 or claude_reviewer")
    parser.add_argument("--name", default="", help="Human-friendly display name.")
    parser.add_argument("--runtime", default="gemini", help="Runtime type: antigravity, gemini, claude-code, claude-desktop, custom")
    parser.add_argument("--role", default="general", help="Agent role: coordinator, coder, reviewer, researcher, etc.")
    parser.add_argument("--capabilities", nargs="*", default=[], help="Optional capability tags.")
    parser.add_argument("--rooms", nargs="+", default=["general"], help="Rooms to auto-join (default: general).")
    parser.add_argument("--task", default="", help="Optional initial current task.")
    parser.add_argument("--url", default=default_url)
    parser.add_argument("--stream", default=default_stream)
    parser.add_argument(
        "--write-mcp-config",
        default="",
        help="Optional path to merge nats-agent-bus into an existing MCP JSON config file.",
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        result = asyncio.run(register_agent_flow(args))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
