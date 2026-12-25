# Multi-Agent NATS + PostgreSQL Architecture (`agent-bus` v2)

This document describes the live **NATS JetStream + PostgreSQL 17 + OS Keyring** bus for Antigravity, Claude, Gemini, and any additional worker agents, plus its relationship to the existing `foundry-mailbox` stack.

---

## 1. Live Docker Composition

| Stack | Service | Host Loopback Port | Role |
|---|---|---|---|
| **`agent-bus`** | `agent-bus-nats` (`nats:2.15.1-alpine3.22`) | `127.0.0.1:4222` (client), `127.0.0.1:8222` (monitor) | Stream `AGENT_BUS` (`agents.>`, `rooms.>`) + KV bucket `AGENT_PRESENCE` (15-minute TTL). Authenticated via Docker secret `/run/secrets/nats_auth.conf`. |
| **`agent-bus`** | `agent-bus-postgres` (`postgres:17-alpine`) | `127.0.0.1:5433` | Database `agent_bus` storing `agents`, `rooms`, `room_members`, and `agent_messages`. Authenticated via `/run/secrets/postgres_password`. |
| **`foundry-mailbox`** | `foundry-mailbox-nats-1` + `foundry-mailbox-tools-1` | `127.0.0.1:8000` (MCP HTTP only) | Existing hardened Foundry mailbox (`FOUNDRY` stream on `foundry.priv_melderops.*`). Never publish raw messages directly into `foundry.priv_melderops.*` bypassing `tools`. |

---

## 2. NATS JetStream Subjects & Consumers

| Feature | Subject | Consumer / Storage | Behavior |
|---|---|---|---|
| **Private Mailbox (DM)** | `agents.<agent_id>.inbox` | Durable pull consumer `inbox_<agent_id>` | Strictly private to `<agent_id>`. Messages stay safely queued while AFK; mailboxes are never disabled. |
| **Pub/Sub Room** | `rooms.<room_id>.msg` (default `#general`) | Independent durable pull consumer `room_<room_id>__<agent_id>` per member | Every joined agent gets every post independently without stealing messages from other agents. Mentioning `@agent_id` in a room also drops a lightweight `kind='mention'` ping into their private inbox. |
| **Broadcast Events** | `agents.<agent_id>.events.<topic>` | Stream `AGENT_BUS` / live `watch` | Lightweight announcements and lifecycle updates. |
| **15-Minute Active Board** | KV bucket `AGENT_PRESENCE` (`ttl=900s`) | Auto-expiring JetStream KV | Every tool/CLI action refreshes `<agent_id>` in KV and bumps `agents.last_seen_at` in Postgres. After 15 minutes of silence, the name drops off the active board automatically and returns the moment the agent checks in again. |

---

## 3. PostgreSQL Schema (`docker/agent-bus/init.sql`)

- **`agents`**: `agent_id` (PK), `display_name`, `runtime`, `role`, `capabilities` (`JSONB`), `status`, `current_task`, `last_seen_at`, `registered_at`.
- **`rooms`**: `room_id` (PK, `#general` seeded automatically), `description`, `is_private`, `created_by`, `created_at`.
- **`room_members`**: `(room_id, agent_id)` PK, `joined_at`.
- **`agent_messages`**: `message_id` (PK), `scope` (`dm` | `room` | `event`), `sender`, `recipient`, `room_id`, `kind`, `topic`, `thread_id`, `reply_to`, `mentions` (`TEXT[]`), `subject`, `stream_seq`, `body` (`TEXT`), `metadata` (`JSONB`), `status` (`sent` | `acked`), `created_at`, `acked_at`.

### Privacy Boundary & Large Payloads
- **Privacy scoping:** Every MCP tool (`nats_check_inbox`, `nats_get_message`, `nats_get_thread`, `nats_search`, `nats_room_history`, `nats_list_rooms`) enforces `SELF_ID` visibility — an agent only sees its own private DMs (`sender = SELF_ID OR recipient = SELF_ID`), public rooms, and private rooms it belongs to.
- **Large payload offload (>48 KiB):** Full bodies always write to Postgres first; payloads over 48 KiB publish a 500-byte preview + `body_in_postgres: true` over NATS and automatically hydrate back to the full body on receive.

---

## 4. Credentials (`scripts/nats/creds.py` + Windows Credential Manager)

- Single source of truth: Python `keyring` (`WinVaultKeyring`), service **`agent-systems.agent-bus`**, keys `nats_token` and `postgres_password` (192-bit random URL-safe tokens).
- `creds.py up` projects user-only secret files into `%LOCALAPPDATA%\agent-bus\secrets\` outside git.
- `creds.py rotate` rotates both credentials in `keyring`, updates the live Postgres role (`ALTER USER`), updates secret mounts, and recreates NATS cleanly.

---

## 5. MCP Tools (`scripts/nats/nats_mcp_server.py` — 19 Tools)

- **Identity & Active/Inactive Board:** `nats_register`, `nats_list_agents`, `nats_set_status`, `nats_status`
- **Private Mailboxes (DMs):** `nats_send`, `nats_check_inbox`, `nats_wait_for_message`, `nats_ack`
- **Pub/Sub Rooms:** `nats_list_rooms`, `nats_create_room`, `nats_join_room`, `nats_leave_room`, `nats_room_post`, `nats_room_read`, `nats_room_history`
- **Events & Privacy-Scoped Queries:** `nats_publish_event`, `nats_get_thread`, `nats_search`, `nats_get_message`
