export type ThemeMode = "system" | "dark" | "light";
export type AppView = "agentwatch" | "messagehub";
export type RuntimeKind = "claude" | "agy";
export type ChatFontFamily = "sans" | "mono" | "serif";
export type ChatFontSize = "sm" | "md" | "lg" | "xl";

export type LeftRailItemId = "agentwatch" | "messagehub" | "refresh";

export type RightRailItemId =
  | "infra"
  | "runtimes"
  | "turns"
  | "agents"
  | "workspace"
  | "refresh";

export interface RailConfig {
  leftOrder: LeftRailItemId[];
  leftHidden: LeftRailItemId[];
  rightOrder: RightRailItemId[];
  rightHidden: RightRailItemId[];
}

export const ALL_LEFT_RAIL_ITEMS: LeftRailItemId[] = [
  "agentwatch",
  "messagehub",
  "refresh",
];

export const ALL_RIGHT_RAIL_ITEMS: RightRailItemId[] = [
  "infra",
  "runtimes",
  "turns",
  "agents",
  "workspace",
  "refresh",
];

export const DEFAULT_RAIL_CONFIG: RailConfig = {
  leftOrder: [...ALL_LEFT_RAIL_ITEMS],
  leftHidden: [],
  rightOrder: [...ALL_RIGHT_RAIL_ITEMS],
  rightHidden: [],
};

export interface ChatSettings {
  collapseEnabled: boolean;
  collapseOlderMinutes: number;
  hideEnabled: boolean;
  hideOlderMinutes: number;
  fontFamily: ChatFontFamily;
  fontSize: ChatFontSize;
  notificationsEnabled: boolean;
}

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  collapseEnabled: false,
  collapseOlderMinutes: 30,
  hideEnabled: false,
  hideOlderMinutes: 120,
  fontFamily: "sans",
  fontSize: "md",
  notificationsEnabled: false,
};

export interface HealthResponse {
  ok: boolean;
  nats: { connected: boolean; url: string; error?: string };
  postgres: {
    connected: boolean;
    host?: string;
    port?: number;
    database?: string;
    agents_total?: number;
    agents_active_15m?: number;
    rooms_total?: number;
    messages_total?: number;
    error?: string;
  };
  binaries: { agy: string | null; claude: string | null };
  active_turns: string[];
}

export interface UiGroup {
  group_id: string;
  name: string;
  color: string;
  sort_order: number;
  created_at: string;
}

export interface BoundSession {
  session_id: string;
  runtime: RuntimeKind;
  group_id: string | null;
  label: string;
  cwd: string;
  agent_id: string;
  model: string;
  effort: string;
  desired_state: "running" | "stopped";
  busy: boolean;
  discovered_title: string;
  preview: string;
  modified_at: string;
  git_branch: string;
  has_disk_transcript: boolean;
}

export interface DiscoveredSession {
  runtime: RuntimeKind;
  session_id: string;
  title: string;
  cwd: string;
  git_branch: string;
  status: string;
  modified_at: string;
  size_bytes: number;
  transcript_path: string;
  preview: string;
}

export interface AttachmentItem {
  name: string;
  path: string;
  url: string;
}

export interface ModelFamily {
  id: string;
  label: string;
  provider: string;
  efforts: string[];
  variants?: Record<string, string>;
  context_limit: number;
}

export interface ModelsCatalog {
  ok: boolean;
  max_context_tokens: number;
  agy: {
    families: ModelFamily[];
    efforts: string[];
  };
  claude: {
    families: ModelFamily[];
    efforts: string[];
  };
}

export interface SessionContextInfo {
  runtime: RuntimeKind;
  session_id: string;
  available: boolean;
  model: string;
  override_model: string;
  override_effort: string;
  effective_model: string;
  effective_effort: string;
  provider: string;
  model_display: string;
  inferred_effort: string;
  context_used: number;
  context_limit: number;
  max_context_enforced: boolean;
  context_percent: number;
  remaining_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cache_hit_percent: number;
  steps_count: number;
  transcript_bytes: number;
  cwd: string;
  git_branch: string;
  service_tier: string;
  stop_reason: string;
  last_updated: string;
}

export interface TurnStats {
  input_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  context_used?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  total_tokens?: number;
  duration_seconds?: number;
  cost_usd?: number;
}

export interface PinnedMessage {
  pin_id: string;
  session_id: string;
  turn_key: string;
  role: string;
  excerpt: string;
  full_text: string;
  created_at: string;
}

export interface GroupNotes {
  group_id: string;
  content: string;
  updated_by: string;
  updated_at: string;
}

export interface TranscriptTurn {
  role: "user" | "assistant";
  text: string;
  tools: string[];
  attachments?: AttachmentItem[];
  model?: string;
  stats?: TurnStats;
  timestamp?: string;
  streaming?: boolean;
  error?: boolean;
}

export interface ClaudeAuthStatus {
  ok: boolean;
  loggedIn: boolean;
  authMethod?: string;
  claude_exe?: string | null;
  error?: string;
}

export interface MacroRecord {
  macro_id: string;
  name: string;
  category: string;
  prompt: string;
  send_immediately: boolean;
  created_by: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface AgentRecord {
  agent_id: string;
  display_name: string;
  runtime: string;
  role: string;
  status: string;
  current_task: string;
  last_seen_at: string;
  idle_seconds: number;
  active: boolean;
  rooms: string[];
}

export interface RoomRecord {
  room_id: string;
  description: string;
  is_private: boolean;
  created_by: string;
  members: string[];
  message_count: number;
}

export interface HubOverview {
  ok: boolean;
  board: {
    active_window_minutes: number;
    active_count: number;
    inactive_count: number;
    active: AgentRecord[];
    inactive: AgentRecord[];
  };
  rooms: RoomRecord[];
  nats: {
    connected: boolean;
    url?: string;
    stream?: string;
    messages?: number;
    presence_kv_active?: string[];
    inbox_pending?: Record<string, number>;
    error?: string;
  };
  postgres: HealthResponse["postgres"];
}

export interface HubMessage {
  message_id: string;
  scope: "dm" | "room" | "event";
  sender: string;
  recipient: string;
  room_id: string;
  kind: string;
  topic: string;
  thread_id: string;
  reply_to: string;
  mentions: string[];
  subject: string;
  stream_seq: number | null;
  body: string;
  status: string;
  created_at: string;
  acked_at: string | null;
}

export interface StreamTurnEvent {
  type:
    | "turn_created"
    | "started"
    | "session"
    | "session_rebound"
    | "delta"
    | "tool"
    | "result"
    | "error"
    | "busy"
    | "done";
  text?: string;
  name?: string;
  status?: string;
  session_id?: string;
  old_session_id?: string;
  turn_id?: string;
  stats?: TurnStats;
  error?: string;
  exit_code?: number;
  stopped?: boolean;
}
