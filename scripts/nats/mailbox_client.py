#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "httpx>=0.27.0",
# ]
# ///
"""Lightweight client for the existing foundry-mailbox-tools-1 FastMCP HTTP endpoint.

Never logs or prints bearer tokens. Read FOUNDRY_MAILBOX_TOKEN from environment.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any

import httpx


def _base_url(raw: str) -> str:
    return raw.rstrip("/")


def _auth_headers() -> dict[str, str]:
    token = os.environ.get("FOUNDRY_MAILBOX_TOKEN", "").strip()
    if not token:
        raise RuntimeError(
            "FOUNDRY_MAILBOX_TOKEN env var is not set. Supply an active RS256 JWT via environment."
        )
    return {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }


def _mcp_post(base_url: str, payload: dict[str, Any]) -> dict[str, Any]:
    url = f"{_base_url(base_url)}/mcp"
    with httpx.Client(timeout=10.0) as client:
        resp = client.post(url, headers=_auth_headers(), json=payload)
    if resp.status_code >= 400:
        return {"ok": False, "http_status": resp.status_code, "detail": resp.text[:400]}
    ctype = resp.headers.get("content-type", "")
    if "application/json" in ctype:
        return {"ok": True, "http_status": resp.status_code, "body": resp.json()}
    # Streamable HTTP may wrap JSON-RPC payloads in SSE data: lines
    events = []
    for line in resp.text.splitlines():
        if line.startswith("data:"):
            chunk = line[5:].strip()
            if chunk:
                try:
                    events.append(json.loads(chunk))
                except json.JSONDecodeError:
                    events.append(chunk)
    return {"ok": True, "http_status": resp.status_code, "events": events}


def cmd_health(args) -> dict[str, Any]:
    url = f"{_base_url(args.url)}/healthz"
    try:
        with httpx.Client(timeout=4.0) as client:
            resp = client.get(url)
        try:
            body = resp.json()
        except ValueError:
            body = resp.text[:200]
        return {"ok": resp.status_code == 200, "url": url, "http_status": resp.status_code, "body": body}
    except httpx.HTTPError as exc:
        return {"ok": False, "url": url, "error": str(exc)}


def cmd_tools(args) -> dict[str, Any]:
    return _mcp_post(
        args.url,
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
    )


def cmd_call(args) -> dict[str, Any]:
    tool_args = json.loads(args.args_json)
    if not isinstance(tool_args, dict):
        raise ValueError("--args-json must decode to a JSON object.")
    return _mcp_post(
        args.url,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": args.tool, "arguments": tool_args},
        },
    )


def main() -> int:
    default_url = os.environ.get("FOUNDRY_MAILBOX_URL", "http://127.0.0.1:8000")
    parser = argparse.ArgumentParser(description="Client for foundry-mailbox-tools-1 HTTP MCP.")
    parser.add_argument("--url", default=default_url, help=f"Base URL (default: {default_url})")
    sub = parser.add_subparsers(dest="command", required=True)

    p_health = sub.add_parser("health", help="Check GET /healthz (no token needed).")
    p_health.set_defaults(func=cmd_health)

    p_tools = sub.add_parser("tools", help="List available MCP tools (requires FOUNDRY_MAILBOX_TOKEN).")
    p_tools.set_defaults(func=cmd_tools)

    p_call = sub.add_parser("call", help="Invoke a foundry-mailbox MCP tool.")
    p_call.add_argument("tool", help="Tool name, e.g. message_enqueue or inbox_receive")
    p_call.add_argument("--args-json", default="{}", help="JSON object of tool arguments.")
    p_call.set_defaults(func=cmd_call)

    args = parser.parse_args()
    try:
        out = args.func(args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1
    print(json.dumps(out, indent=2))
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
