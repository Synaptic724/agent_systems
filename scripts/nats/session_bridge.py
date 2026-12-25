#!/usr/bin/env python3
"""Async turn runner & process controller for Antigravity (agy) and Claude Code sessions.

Tracks running turn subprocesses per session_id so the UI can cleanly Start,
Stream (NDJSON -> normalized events), and Stop any targeted session without
concurrent write collisions.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import subprocess
from typing import Any, AsyncIterator, Optional
import uuid

import discover_sessions
import provider_intel


_STREAM_READER_LIMIT = 16 * 1024 * 1024  # 16 MiB buffer limit for subprocess pipes
# Safely below Windows CreateProcessW's 32,767-char command-line ceiling.
_ARGV_PROMPT_MAX_CHARS = 8000


async def _iter_stream_lines(stream: asyncio.StreamReader) -> AsyncIterator[bytes]:
    """Yield newline-delimited frames from ``stream`` without failing on >64 KiB lines.

    Reads in 64 KiB chunks so arbitrarily large ``stream-json`` frames from ``agy``
    or ``claude`` never raise ``asyncio.LimitOverrunError`` or stall a turn.
    """
    buf = bytearray()
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            if buf:
                yield bytes(buf)
            break
        buf.extend(chunk)
        while True:
            nl = buf.find(b"\n")
            if nl < 0:
                break
            line = bytes(buf[: nl + 1])
            del buf[: nl + 1]
            yield line


def _build_child_env(agent_id: str = "") -> dict[str, str]:
    """Return a clean child-process environment without GIL-disabling leakage.

    Strips ``PYTHON_GIL`` so GIL-enabled child tools (e.g. Unsloth / MCP helpers)
    launched beneath ``agy`` or ``claude`` do not abort on startup.
    """
    env = dict(os.environ)
    env.pop("PYTHON_GIL", None)
    if agent_id:
        env["AGENT_ID"] = agent_id
    return env


@dataclass
class ActiveRun:
    """Tracks one active subprocess executing a turn for a session."""

    session_id: str
    runtime: str
    process: asyncio.subprocess.Process
    prompt: str = ""
    text_parts: list[str] = field(default_factory=list)
    tools: list[str] = field(default_factory=list)
    stopped: bool = False
    request_id: str = field(default_factory=lambda: str(uuid.uuid4()))


def _extract_stream_events(runtime: str, raw_line: str) -> list[dict[str, Any]]:
    """Normalize one ``stream-json`` line from ``claude`` or ``agy`` into UI events."""
    line = raw_line.strip()
    if not line:
        return []
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        return [{"type": "delta", "text": line + "\n"}]

    if not isinstance(obj, dict):
        return []

    events: list[dict[str, Any]] = []
    otype = str(obj.get("type") or "")

    # Capture session/conversation id announcements
    sid = obj.get("session_id") or obj.get("conversation_id") or obj.get("sessionId")
    if isinstance(sid, str) and sid:
        events.append({"type": "session", "session_id": sid})

    if runtime == "claude":
        if otype == "stream_event":
            ev = obj.get("event") or {}
            if isinstance(ev, dict):
                ev_type = ev.get("type")
                if ev_type == "content_block_delta":
                    delta = ev.get("delta") or {}
                    if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                        events.append({"type": "delta", "text": delta["text"]})
                elif ev_type == "content_block_start":
                    cb = ev.get("content_block") or {}
                    if cb.get("type") == "tool_use" and cb.get("name"):
                        events.append({"type": "tool", "name": str(cb["name"]), "status": "start"})
        elif otype == "assistant":
            msg = obj.get("message") or {}
            content = msg.get("content") if isinstance(msg, dict) else None
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") == "tool_use" and block.get("name"):
                        events.append({"type": "tool", "name": str(block["name"]), "status": "call"})
        elif otype == "rate_limit_event":
            events.append({"type": "rate_limit", "payload": obj})
        elif otype == "result":
            res_text = obj.get("result")
            text_str = res_text if isinstance(res_text, str) else ""
            stats: dict[str, Any] = {}
            usage = obj.get("usage")
            if isinstance(usage, dict):
                in_raw = int(usage.get("input_tokens") or 0)
                cc_tok = int(usage.get("cache_creation_input_tokens") or 0)
                cr_tok = int(usage.get("cache_read_input_tokens") or 0)
                out_tok = int(usage.get("output_tokens") or 0)
                ctx_used = in_raw + cc_tok + cr_tok
                if ctx_used or out_tok:
                    stats["input_tokens"] = in_raw
                    stats["cache_creation_tokens"] = cc_tok
                    stats["cache_read_tokens"] = cr_tok
                    stats["context_used"] = ctx_used
                    stats["output_tokens"] = out_tok
                    stats["total_tokens"] = ctx_used + out_tok
            dur_ms = obj.get("duration_ms")
            if isinstance(dur_ms, (int, float)) and dur_ms > 0:
                stats["duration_seconds"] = round(float(dur_ms) / 1000.0, 2)
            cost = obj.get("total_cost_usd")
            if isinstance(cost, (int, float)) and cost > 0:
                stats["cost_usd"] = round(float(cost), 5)
            if bool(obj.get("is_error")):
                if "not logged in" in text_str.lower() or "/login" in text_str.lower():
                    text_str = (
                        f"{text_str}\n\n"
                        "Claude Code CLI needs a one-time OAuth sign-in separate from Claude Desktop. "
                        "Click 'Login to Claude CLI' above (or run `claude.exe auth login` in PowerShell)."
                    )
                events.append({"type": "error", "error": text_str or "Claude returned an error.", "stats": stats})
            else:
                events.append(
                    {
                        "type": "result",
                        "text": text_str,
                        "is_error": False,
                        "session_id": sid or "",
                        "stats": stats,
                    }
                )
        return events

    # Antigravity (agy --output-format stream-json) normalization
    # Emits: {"event":"init"|"step_update"|"result", "<event>": {...}}
    ag_event = str(obj.get("event") or "")
    if ag_event == "init" and isinstance(obj.get("init"), dict):
        cid = obj["init"].get("conversation_id")
        if isinstance(cid, str) and cid:
            events.append({"type": "session", "session_id": cid})
        return events
    if ag_event == "step_update" and isinstance(obj.get("step_update"), dict):
        su = obj["step_update"]
        cid = su.get("conversation_id")
        if isinstance(cid, str) and cid:
            events.append({"type": "session", "session_id": cid})
        stype = str(su.get("step_type") or "")
        td = su.get("text_delta")
        if stype == "agent_response" and isinstance(td, str) and td:
            events.append({"type": "delta", "text": td})
        elif stype and stype not in ("user_input", "agent_response", "thinking"):
            tname = su.get("tool_name") or su.get("name") or stype
            events.append({"type": "tool", "name": str(tname), "status": str(su.get("state") or "call").lower()})
        return events
    if ag_event == "result" and isinstance(obj.get("result"), dict):
        res = obj["result"]
        cid = res.get("conversation_id") or ""
        resp_text = res.get("response") or ""
        status = str(res.get("status") or "")
        stats: dict[str, Any] = {}
        usage = res.get("usage")
        if isinstance(usage, dict):
            # agy result.usage reports cumulative session lifetime totals, not single-turn usage.
            # Preserve under explicit cumulative keys; per-turn stats are populated in stream_turn.
            in_tok = int(usage.get("input_tokens") or 0)
            cache_tok = int(usage.get("cache_read_tokens") or 0)
            out_tok = int(usage.get("output_tokens") or 0)
            think_tok = int(usage.get("thinking_tokens") or 0)
            tot_tok = int(usage.get("total_tokens") or (in_tok + cache_tok + out_tok))
            if tot_tok:
                stats["session_cumulative_tokens"] = tot_tok
            if think_tok:
                stats["thinking_tokens"] = think_tok
        dur = res.get("duration_seconds")
        if isinstance(dur, (int, float)) and dur > 0:
            stats["session_cumulative_seconds"] = round(float(dur), 2)
        if status and status.upper() not in ("SUCCESS", "OK"):
            err_txt = str(res.get("error") or resp_text or f"agy status: {status}")
            events.append({"type": "error", "error": err_txt, "stats": stats})
        else:
            events.append(
                {
                    "type": "result",
                    "text": resp_text if isinstance(resp_text, str) else "",
                    "session_id": str(cid),
                    "stats": stats,
                }
            )
        return events
    if ag_event == "error":
        err = obj.get("error")
        err_msg = err.get("message") if isinstance(err, dict) else str(err or obj)
        events.append({"type": "error", "error": str(err_msg)})
        return events

    # Generic fallback for any alternate JSON shapes
    if otype in ("delta", "text_delta", "content_delta", "message_delta"):
        txt = obj.get("text") or obj.get("delta") or obj.get("content") or ""
        if isinstance(txt, str) and txt:
            events.append({"type": "delta", "text": txt})
    elif otype in ("result", "done", "final", "turn_complete"):
        txt = obj.get("result") or obj.get("text") or obj.get("content") or ""
        events.append({"type": "result", "text": txt if isinstance(txt, str) else "", "session_id": sid or ""})
    return events


class SessionBridge:
    """Owns active session subprocesses and provides safe start/turn/stop operations."""

    def __init__(self) -> None:
        self._active: dict[str, ActiveRun] = {}
        self._lock = asyncio.Lock()

    def active_session_ids(self) -> list[str]:
        """Return session IDs currently executing an in-flight turn."""
        return [sid for sid, run in self._active.items() if run.process.returncode is None]

    def is_busy(self, session_id: str) -> bool:
        """Return whether ``session_id`` currently has a live subprocess."""
        run = self._active.get(session_id)
        return run is not None and run.process.returncode is None

    def get_active_snapshot(self, session_id: str) -> Optional[dict[str, Any]]:
        """Return live in-progress prompt/text/tools if ``session_id`` is mid-turn."""
        run = self._active.get(session_id)
        if run is None or run.process.returncode is not None:
            return None
        return {
            "session_id": run.session_id,
            "runtime": run.runtime,
            "prompt": run.prompt,
            "text": "".join(run.text_parts),
            "tools": list(run.tools),
            "request_id": run.request_id,
        }

    async def stop_session(self, session_id: str) -> dict[str, Any]:
        """Terminate any active turn subprocess for ``session_id`` cleanly."""
        async with self._lock:
            run = self._active.get(session_id)
            if run is None or run.process.returncode is not None:
                return {"stopped": False, "was_running": False, "session_id": session_id}
            run.stopped = True
            pid = run.process.pid
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
        else:
            try:
                run.process.terminate()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(run.process.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            try:
                run.process.kill()
            except ProcessLookupError:
                pass
        return {"stopped": True, "was_running": True, "session_id": session_id, "pid": pid}

    @staticmethod
    def _ensure_max_context_model(runtime: str, model: str, effort: str) -> tuple[str, str]:
        """Enforce max 1M context limit for Claude and align agy model/effort variants."""
        m = (model or "").strip()
        eff = (effort or "").strip().lower()
        if runtime == "claude":
            if m and not m.lower().endswith("[1m]"):
                ml = m.lower()
                # Bare aliases get explicit [1m]; full catalog IDs (e.g. claude-opus-5-6) are natively 1M
                if ml in ("opus", "sonnet", "fable"):
                    m = f"{m}[1m]"
            return m, eff

        if runtime == "agy":
            # Map family+effort to exact agy model ID when model is a family base or has a level suffix
            if m and eff in ("low", "medium", "high", "xhigh"):
                low_m = m.lower()
                if "orchestrator" not in low_m:
                    for suffix in ("-low", "-medium", "-high", "-xhigh", "-max"):
                        if low_m.endswith(suffix):
                            m = m[: -len(suffix)]
                            break
                    # Carbon / Claude on agy top out at high; clamp xhigh -> high cleanly
                    target_eff = "high" if eff == "xhigh" and any(k in m.lower() for k in ("carbon", "claude")) else eff
                    m = f"{m}-{target_eff}"
            return m, eff
        return m, eff

    def _build_command(
        self,
        runtime: str,
        session_id: str,
        prompt: str,
        *,
        is_new: bool = False,
        label: str = "",
        model: str = "",
        effort: str = "",
    ) -> tuple[list[str], Optional[bytes]]:
        """Build subprocess argv and optional UTF-8 stdin payload for ``prompt``.

        Short prompts (``<= _ARGV_PROMPT_MAX_CHARS``) use CLI args for minimal
        overhead; longer prompts automatically pipe over ``stdin`` (plain text
        for ``claude -p``; NDJSON ``--input-format stream-json`` for ``agy``)
        to completely avoid Windows' 32,767-character ``CreateProcessW`` limit.
        """
        resolved_model, resolved_effort = self._ensure_max_context_model(runtime, model, effort)
        use_stdin = len(prompt) > _ARGV_PROMPT_MAX_CHARS

        if runtime == "claude":
            exe = discover_sessions.find_claude_exe()
            if not exe:
                raise RuntimeError("Claude Code executable (claude.exe) not found on this machine.")
            cmd = [exe, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
            if resolved_model:
                cmd.extend(["--model", resolved_model])
            if resolved_effort:
                cmd.extend(["--effort", resolved_effort])
            if is_new:
                cmd.extend(["--session-id", session_id])
                if label:
                    cmd.extend(["--name", label])
            else:
                cmd.extend(["--resume", session_id])
            if use_stdin:
                return cmd, prompt.encode("utf-8")
            cmd.append(prompt)
            return cmd, None

        if runtime == "agy":
            exe = discover_sessions.find_agy_exe()
            if not exe:
                raise RuntimeError("Antigravity CLI executable (agy.exe) not found on this machine.")
            cmd = [exe, "--output-format", "stream-json"]
            if resolved_model:
                cmd.extend(["--model", resolved_model])
            if resolved_effort:
                cmd.extend(["--effort", resolved_effort])
            if not is_new and session_id:
                cmd.extend(["--conversation", session_id])
            if use_stdin:
                cmd.extend(["--input-format", "stream-json"])
                frame = json.dumps(
                    {"event": "user", "message": {"content": prompt}},
                    ensure_ascii=False,
                )
                return cmd, (frame + "\n").encode("utf-8")
            cmd.append(f"--print={prompt}")
            return cmd, None

        raise ValueError(f"Unsupported runtime: {runtime!r} (expected 'claude' or 'agy')")

    async def stream_turn(
        self,
        *,
        runtime: str,
        session_id: str,
        prompt: str,
        cwd: str = "",
        is_new: bool = False,
        label: str = "",
        agent_id: str = "",
        model: str = "",
        effort: str = "",
    ) -> AsyncIterator[dict[str, Any]]:
        """Execute one turn against ``session_id`` and yield normalized stream events."""
        if self.is_busy(session_id):
            yield {"type": "busy", "session_id": session_id, "error": "Session already has an active turn running."}
            return

        work_dir = cwd if cwd and Path(cwd).exists() else str(Path(__file__).resolve().parents[2])
        cmd, stdin_payload = self._build_command(
            runtime, session_id, prompt, is_new=is_new, label=label, model=model, effort=effort
        )
        env = _build_child_env(agent_id)

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=work_dir,
            env=env,
            stdin=asyncio.subprocess.PIPE if stdin_payload is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=_STREAM_READER_LIMIT,
        )
        if stdin_payload is not None and proc.stdin is not None:
            try:
                proc.stdin.write(stdin_payload)
                await proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
        run = ActiveRun(session_id=session_id, runtime=runtime, process=proc, prompt=prompt)
        async with self._lock:
            self._active[session_id] = run

        yield {
            "type": "started",
            "session_id": session_id,
            "runtime": runtime,
            "pid": proc.pid,
            "cwd": work_dir,
        }

        stderr_chunks: list[str] = []

        async def _drain_stderr() -> None:
            assert proc.stderr is not None
            async for line in _iter_stream_lines(proc.stderr):
                stderr_chunks.append(line.decode("utf-8", errors="replace").rstrip())

        stderr_task = asyncio.create_task(_drain_stderr())
        emitted_delta = False
        emitted_error = False
        final_text_parts: list[str] = []
        final_stats: dict[str, Any] = {}
        resolved_sid = session_id
        t_start = asyncio.get_running_loop().time()

        try:
            assert proc.stdout is not None
            async for raw in _iter_stream_lines(proc.stdout):
                decoded = raw.decode("utf-8", errors="replace")
                for ev in _extract_stream_events(runtime, decoded):
                    if isinstance(ev.get("stats"), dict) and ev["stats"]:
                        final_stats.update(ev["stats"])
                    if ev.get("type") in ("session", "result") and isinstance(ev.get("session_id"), str) and ev["session_id"]:
                        new_sid = str(ev["session_id"]).strip()
                        if new_sid and new_sid != resolved_sid:
                            old_sid = resolved_sid
                            resolved_sid = new_sid
                            run.session_id = new_sid
                            async with self._lock:
                                if self._active.get(old_sid) is run:
                                    del self._active[old_sid]
                                self._active[new_sid] = run
                    if ev.get("type") == "rate_limit" and isinstance(ev.get("payload"), dict):
                        await asyncio.to_thread(
                            provider_intel.record_claude_rate_limit_event,
                            ev["payload"],
                            "agentwatch_turn",
                        )
                        continue
                    if ev.get("type") == "error":
                        emitted_error = True
                    elif ev.get("type") == "delta" and ev.get("text"):
                        emitted_delta = True
                        chunk = str(ev["text"])
                        final_text_parts.append(chunk)
                        run.text_parts.append(chunk)
                    elif ev.get("type") == "tool" and ev.get("name"):
                        tname = str(ev["name"])
                        if tname not in run.tools:
                            run.tools.append(tname)
                    elif ev.get("type") == "result" and ev.get("text") and not emitted_delta:
                        # If runtime didn't emit deltas before final result, emit text once
                        chunk = str(ev["text"])
                        yield {"type": "delta", "text": chunk}
                        final_text_parts.append(chunk)
                        run.text_parts.append(chunk)
                    yield ev
            await proc.wait()
            await stderr_task
            turn_elapsed = round(max(0.0, asyncio.get_running_loop().time() - t_start), 2)
            if runtime == "agy":
                # Always report actual single-turn wall-clock duration and latest-step token telemetry
                final_stats["duration_seconds"] = turn_elapsed
                ctx = await asyncio.to_thread(
                    discover_sessions.read_session_context, "agy", resolved_sid
                )
                if ctx.get("available"):
                    in_tok = int(ctx.get("input_tokens") or 0)
                    cache_tok = int(ctx.get("cache_read_tokens") or 0)
                    out_tok = int(ctx.get("output_tokens") or 0)
                    ctx_used = in_tok + cache_tok
                    final_stats["input_tokens"] = in_tok
                    final_stats["cache_read_tokens"] = cache_tok
                    final_stats["context_used"] = ctx_used
                    final_stats["output_tokens"] = out_tok
                    final_stats["total_tokens"] = ctx_used + out_tok
            elif "duration_seconds" not in final_stats:
                final_stats["duration_seconds"] = turn_elapsed
            if proc.returncode != 0 and not run.stopped and not emitted_error:
                err_msg = "\n".join(stderr_chunks[-10:]).strip() or f"Process exited with code {proc.returncode}"
                yield {"type": "error", "error": err_msg, "exit_code": proc.returncode}
            yield {
                "type": "done",
                "session_id": resolved_sid,
                "exit_code": proc.returncode,
                "stopped": run.stopped,
                "text": "".join(final_text_parts),
                "stats": final_stats,
            }
        finally:
            if not stderr_task.done():
                stderr_task.cancel()
            async with self._lock:
                if self._active.get(session_id) is run:
                    del self._active[session_id]
                if self._active.get(resolved_sid) is run:
                    del self._active[resolved_sid]
