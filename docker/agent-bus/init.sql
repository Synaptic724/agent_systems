-- Agent Systems v2 schema: registry, active/inactive board, pub/sub rooms, and private DMs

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
VALUES ('default', 'Workspace', '#d97757', 0)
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
