#!/usr/bin/env python3
"""Read-only inspector for local Docker NATS stacks (foundry-mailbox, agent-bus, etc.).

Inspects container states, port bindings, host bind-mount existence, and NATS
HTTP monitor endpoints (healthz, jsz, connz). Never reads or outputs secret files.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys
from typing import Any


def _run(cmd: list[str], timeout: int = 10) -> tuple[int, str, str]:
    proc = subprocess.run(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        text=True,
        check=False,
    )
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


def _docker_json(cmd: list[str]) -> Any:
    code, out, err = _run(cmd)
    if code != 0:
        return {"error": err or f"exit {code}"}
    if not out:
        return []
    return json.loads(out)


def _list_nats_related_containers() -> list[dict[str, Any]]:
    code, out, err = _run(["docker", "ps", "-a", "--format", "{{json .}}"])
    if code != 0:
        raise RuntimeError(f"docker ps failed: {err}")
    matches: list[dict[str, Any]] = []
    for line in out.splitlines():
        if not line.strip():
            continue
        item = json.loads(line)
        haystack = " ".join(
            str(item.get(k, "")).lower() for k in ("Names", "Image")
        )
        if any(tok in haystack for tok in ("nats", "foundry-mailbox", "foundry-tools", "agent-bus")):
            matches.append(item)
    return matches


def _probe_nats_monitor(container: str) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, path in (
        ("healthz", "/healthz?js-enabled-only=true"),
        ("jsz", "/jsz?accounts=true&streams=true&consumers=true"),
        ("connz", "/connz"),
    ):
        code, out, err = _run(
            ["docker", "exec", container, "wget", "-qO-", f"http://127.0.0.1:8222{path}"],
            timeout=5,
        )
        if code != 0:
            result[key] = {"error": err or f"exit {code}"}
            continue
        try:
            data = json.loads(out)
        except json.JSONDecodeError:
            result[key] = {"raw": out[:200]}
            continue
        if key == "jsz":
            streams = []
            for acct in data.get("account_details", []):
                for st in acct.get("stream_detail", []):
                    streams.append(
                        {
                            "name": st.get("name"),
                            "messages": st.get("state", {}).get("messages"),
                            "bytes": st.get("state", {}).get("bytes"),
                            "consumers": [
                                {
                                    "name": c.get("name"),
                                    "pending": c.get("num_pending"),
                                    "ack_pending": c.get("num_ack_pending"),
                                }
                                for c in st.get("consumer_detail", [])
                            ],
                        }
                    )
            result[key] = {
                "streams_count": data.get("streams"),
                "consumers_count": data.get("consumers"),
                "messages": data.get("messages"),
                "streams": streams,
            }
        elif key == "connz":
            result[key] = {"num_connections": data.get("num_connections")}
        else:
            result[key] = data
    return result


def collect_report() -> dict[str, Any]:
    containers = _list_nats_related_containers()
    details: list[dict[str, Any]] = []
    for summary in containers:
        name = summary.get("Names", "")
        inspected = _docker_json(["docker", "inspect", name])
        if not isinstance(inspected, list) or not inspected:
            details.append({"name": name, "error": inspected})
            continue
        info = inspected[0]
        state = info.get("State", {})
        mounts = []
        missing_binds = []
        for m in info.get("Mounts", []):
            mtype = m.get("Type")
            src = m.get("Source", "")
            dst = m.get("Destination", "")
            exists = None
            if mtype == "bind" and src:
                host_src = src
                if host_src.startswith("/run/desktop/mnt/host/") and len(host_src) > 23:
                    drive = host_src[22].upper()
                    host_src = f"{drive}:{host_src[23:]}"
                exists = Path(host_src).exists()
                if not exists:
                    missing_binds.append({"source": src, "destination": dst})
            mounts.append(
                {
                    "type": mtype,
                    "source": src,
                    "destination": dst,
                    "rw": m.get("RW"),
                    "host_path_exists": exists,
                }
            )
        networks = list((info.get("NetworkSettings", {}).get("Networks") or {}).keys())
        ports = info.get("HostConfig", {}).get("PortBindings") or {}
        entry: dict[str, Any] = {
            "name": name,
            "image": summary.get("Image"),
            "status": state.get("Status"),
            "running": state.get("Running"),
            "health": (state.get("Health") or {}).get("Status"),
            "created": info.get("Created"),
            "restart_policy": (info.get("HostConfig", {}).get("RestartPolicy") or {}).get("Name"),
            "networks": networks,
            "port_bindings": ports,
            "mounts": mounts,
            "missing_host_binds": missing_binds,
        }
        if state.get("Running") and "nats" in name.lower():
            entry["monitor"] = _probe_nats_monitor(name)
        details.append(entry)

    code, images_out, _ = _run(
        ["docker", "images", "--format", "{{.Repository}}:{{.Tag}} ({{.ID}})"]
    )
    nats_images = (
        [
            line
            for line in images_out.splitlines()
            if any(tok in line.lower() for tok in ("nats", "foundry-"))
        ]
        if code == 0
        else []
    )
    return {"containers": details, "images": nats_images}


def print_human(report: dict[str, Any]) -> None:
    print("=== Docker NATS & Foundry Containers ===")
    if not report["containers"]:
        print("  (none found)")
    for c in report["containers"]:
        health = f" ({c['health']})" if c.get("health") else ""
        print(f"- {c['name']}: {c['status']}{health} | image={c['image']} | restart={c['restart_policy']}")
        print(f"    networks: {', '.join(c['networks']) or 'none'}")
        print(f"    host ports: {json.dumps(c['port_bindings']) if c['port_bindings'] else 'none (internal only)'}")
        if c["missing_host_binds"]:
            print("    WARNING — missing host bind paths (will fail on next recreate/restart):")
            for mb in c["missing_host_binds"]:
                print(f"      - {mb['source']} -> {mb['destination']}")
        mon = c.get("monitor")
        if mon:
            hz = mon.get("healthz", {})
            cz = mon.get("connz", {})
            jsz = mon.get("jsz", {})
            print(
                f"    monitor: healthz={hz.get('status', hz)} | conns={cz.get('num_connections')} | "
                f"streams={jsz.get('streams_count')} | msgs={jsz.get('messages')}"
            )
            for st in jsz.get("streams", []):
                consumers = ", ".join(
                    f"{con['name']}(pending={con['pending']},ack_pending={con['ack_pending']})"
                    for con in st.get("consumers", [])
                )
                print(f"      stream {st['name']}: msgs={st['messages']} | consumers=[{consumers}]")
    print("\n=== Local NATS/Foundry Images ===")
    for img in report["images"]:
        print(f"  - {img}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only Docker NATS inspector.")
    parser.add_argument("--json", action="store_true", help="Emit JSON instead of human summary.")
    args = parser.parse_args()
    report = collect_report()
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print_human(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
