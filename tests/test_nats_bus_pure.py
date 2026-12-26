"""Pure unit tests for nats_bus validation, mentions, and subject helpers."""

from __future__ import annotations

import pytest

import nats_bus

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("slug", ["gemini_1", "gemini_2", "claude", "mops-3", "a1"])
def test_validate_slug_accepts_valid_identifiers(slug: str) -> None:
    assert nats_bus.validate_slug(slug, "agent") == slug


@pytest.mark.parametrize("bad", ["", "a", "bad.dot", "bad space", "wild*", "gt>", "../etc", "UPPER"])
def test_validate_slug_rejects_invalid_or_wildcard_inputs(bad: str) -> None:
    with pytest.raises(ValueError):
        nats_bus.validate_slug(bad, "agent")


def test_extract_mentions_deduplicates_preserving_order() -> None:
    text = "Hey @gemini_1 and @claude, cc @gemini_1 and @mops_2!"
    assert nats_bus.extract_mentions(text) == ["gemini_1", "claude", "mops_2"]


def test_subject_and_consumer_builders() -> None:
    assert nats_bus.inbox_subject("gemini_2") == "agents.gemini_2.inbox"
    assert nats_bus.room_subject("general") == "rooms.general.msg"
    assert nats_bus.consumer_name("gemini_2") == "inbox_gemini_2"
    assert nats_bus.room_consumer_name("general", "gemini_2") == "room_general__gemini_2"
