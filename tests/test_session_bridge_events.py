"""Unit tests for session_bridge stream-json parsing and 1M model enforcement."""

from __future__ import annotations

import json
import pytest

import session_bridge

pytestmark = pytest.mark.unit


def test_claude_stream_events_delta_tool_rate_limit_and_result() -> None:
    delta_line = json.dumps(
        {
            "type": "stream_event",
            "session_id": "s-1",
            "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "hello "}},
        }
    )
    evs = session_bridge._extract_stream_events("claude", delta_line)
    assert any(e["type"] == "session" and e["session_id"] == "s-1" for e in evs)
    assert any(e["type"] == "delta" and e["text"] == "hello " for e in evs)

    tool_line = json.dumps(
        {
            "type": "stream_event",
            "event": {"type": "content_block_start", "content_block": {"type": "tool_use", "name": "Read"}},
        }
    )
    t_evs = session_bridge._extract_stream_events("claude", tool_line)
    assert t_evs == [{"type": "tool", "name": "Read", "status": "start"}]

    rl_line = json.dumps({"type": "rate_limit_event", "rate_limit_info": {"utilization": 0.4}})
    rl_evs = session_bridge._extract_stream_events("claude", rl_line)
    assert rl_evs[0]["type"] == "rate_limit"

    res_line = json.dumps(
        {
            "type": "result",
            "session_id": "s-1",
            "is_error": False,
            "result": "done",
            "duration_ms": 1500,
            "total_cost_usd": 0.012,
            "usage": {"input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 50},
        }
    )
    r_evs = session_bridge._extract_stream_events("claude", res_line)
    res_ev = [e for e in r_evs if e["type"] == "result"][0]
    assert res_ev["stats"]["context_used"] == 1000
    assert res_ev["stats"]["total_tokens"] == 1050
    assert res_ev["stats"]["duration_seconds"] == 1.5


def test_agy_stream_events_preserve_cumulative_totals_separately() -> None:
    step_line = json.dumps(
        {
            "event": "step_update",
            "step_update": {
                "conversation_id": "cid-42",
                "step_type": "agent_response",
                "text_delta": "chunk",
            },
        }
    )
    evs = session_bridge._extract_stream_events("agy", step_line)
    assert {"type": "session", "session_id": "cid-42"} in evs
    assert {"type": "delta", "text": "chunk"} in evs

    res_line = json.dumps(
        {
            "event": "result",
            "result": {
                "conversation_id": "cid-42",
                "status": "SUCCESS",
                "response": "final text",
                "duration_seconds": 999.5,
                "usage": {"input_tokens": 5000, "output_tokens": 1000, "total_tokens": 6000},
            },
        }
    )
    r_evs = session_bridge._extract_stream_events("agy", res_line)
    res_ev = [e for e in r_evs if e["type"] == "result"][0]
    assert res_ev["text"] == "final text"
    assert res_ev["stats"]["session_cumulative_tokens"] == 6000
    assert res_ev["stats"]["session_cumulative_seconds"] == 999.5
    assert "duration_seconds" not in res_ev["stats"]


@pytest.mark.parametrize(
    ("runtime", "model", "effort", "expected_model"),
    [
        ("claude", "opus", "high", "opus[1m]"),
        ("claude", "sonnet", "medium", "sonnet[1m]"),
        ("claude", "claude-opus-5-6", "xhigh", "claude-opus-5-6"),
        ("agy", "gemini-4-neon", "xhigh", "gemini-4-neon-xhigh"),
        ("agy", "gemini-4-carbon-low", "xhigh", "gemini-4-carbon-high"),
        ("agy", "gemini-pro-orchestrator-neon", "high", "gemini-pro-orchestrator-neon"),
    ],
)
def test_ensure_max_context_model_policies(
    runtime: str, model: str, effort: str, expected_model: str
) -> None:
    resolved_model, _ = session_bridge.SessionBridge._ensure_max_context_model(runtime, model, effort)
    assert resolved_model == expected_model
