export type ThemeMode = "system" | "dark" | "light";
export type AppView = "agentwatch" | "messagehub";
export type RuntimeKind = "claude" | "agy";
export type ProviderBillingMode = "subscription" | "api" | "local";

export interface ProviderBillingConfig {
  agy: ProviderBillingMode;
  claude: ProviderBillingMode;
  opencode: ProviderBillingMode;
  unsloth: ProviderBillingMode;
  codex: ProviderBillingMode;
}

export const DEFAULT_PROVIDER_BILLING: ProviderBillingConfig = {
  agy: "subscription",
  claude: "subscription",
  opencode: "api",
  unsloth: "local",
  codex: "subscription",
};
export type ChatFontFamily = "sans" | "mono" | "serif";
export type ChatFontSize = "sm" | "md" | "lg" | "xl";
export type ChatWidthMode = "standard" | "wide" | "full" | "custom";
export type HistoryTimeUnit = "minutes" | "hours" | "days";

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
  collapseOlderUnit?: HistoryTimeUnit;
  hideEnabled: boolean;
  hideOlderMinutes: number;
  hideOlderUnit?: HistoryTimeUnit;
  ignoreEnabled?: boolean;
  ignoreOlderValue?: number;
  ignoreOlderUnit?: HistoryTimeUnit;
  fontFamily: ChatFontFamily;
  fontSize: ChatFontSize;
  chatWidthMode?: ChatWidthMode;
  chatWidthPx?: number;
  chatHorizontalScroll?: boolean;
  notificationsEnabled: boolean;
}

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  collapseEnabled: true,
  collapseOlderMinutes: 15,
  collapseOlderUnit: "minutes",
  hideEnabled: true,
  hideOlderMinutes: 15,
  hideOlderUnit: "minutes",
  ignoreEnabled: true,
  ignoreOlderValue: 12,
  ignoreOlderUnit: "hours",
  fontFamily: "sans",
  fontSize: "md",
  chatWidthMode: "wide",
  chatWidthPx: 1240,
  chatHorizontalScroll: false,
  notificationsEnabled: false,
};

export interface HealthResponse {
  ok: boolean;
  pid?: number;
  started_at?: string;
  internet?: {
    connected: boolean;
    dns_ok: boolean;
    latency_ms: number | null;
    checked_at: string;
    error?: string;
  };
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
  section?: string;
  description?: string;
  efforts: string[];
  default_effort?: string;
  variants?: Record<string, string>;
  context_limit: number;
  max_output_tokens?: number;
}

export interface ModelsCatalog {
  ok: boolean;
  max_context_tokens: number;
  agy: {
    source?: string;
    families: ModelFamily[];
    efforts: string[];
  };
  claude: {
    source?: string;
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

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: string;
  description: string;
  remaining_percent: number;
  used_percent: number;
  reset_time: string;
  reset_in: string;
}

export interface AgyQuotaGroup {
  name: string;
  description: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyLocalWindow {
  turns: number;
  sessions: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_percent: number;
  models: Array<{ model: string; tokens: number }>;
}

export interface ClaudeLocalWindow {
  api_calls: number;
  sessions: number;
  input_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_percent: number;
  estimated_cost_usd: number;
  models: Array<{ model: string; tokens: number; calls: number; cost_usd: number }>;
}

export interface ClaudeQuotaBucket {
  id: string;
  name: string;
  window: string;
  used_percent: number | null;
  remaining_percent: number | null;
  status: string;
  reset_time: string;
  reset_in: string;
  source: string;
  updated_at: string;
}

export interface ClaudeLiveQuota {
  available: boolean;
  buckets: ClaudeQuotaBucket[];
  status: string;
  overage_enabled?: boolean | null;
  overage_disabled_reason?: string;
  source: string;
  updated_at: string;
}

export interface ProviderOverview {
  ok: boolean;
  generated_at: string;
  antigravity: {
    installed: boolean;
    exe: string | null;
    version: string;
    server_status: string;
    account?: {
      installed: boolean;
      loggedIn: boolean;
      summary: string;
      email: string;
    };
    settings_path: string;
    settings: {
      model?: string;
      toolPermission?: string;
      artifactReviewPolicy?: string;
      queuedMessages?: string;
      runningLightSpeed?: string;
      allowNonWorkspaceAccess?: boolean;
      agentMode?: string;
      trustedWorkspaces?: string[];
    };
    mcp_servers: Array<{ name: string; type: string; status: string; target: string }>;
    quota: {
      available: boolean;
      description: string;
      groups: AgyQuotaGroup[];
      fetched_at?: string;
      error?: string;
    };
    local_usage: {
      window_5h: AgyLocalWindow;
      window_7d: AgyLocalWindow;
    };
  };
  claude: {
    account: {
      installed: boolean;
      exe: string | null;
      version: string;
      loggedIn: boolean;
      authMethod?: string;
      apiProvider?: string;
      email?: string;
      orgName?: string;
      subscriptionType?: string;
      planTier?: string;
      loginExpiresAt?: string;
      configDirectory?: string;
      projectsDirectory?: string;
    };
    settings_path: string;
    settings: {
      autoCompactWindow: number;
      idleCompaction: boolean;
      skipWorkflowUsageWarning: boolean;
      model_compact_count: number;
      statusline_hook_enabled?: boolean;
    };
    mcp_servers: Array<{ name: string; type: string; target: string }>;
    live_quota?: ClaudeLiveQuota;
    local_usage: {
      window_5h: ClaudeLocalWindow;
      window_7d: ClaudeLocalWindow;
      rolling_5h_next_expiry: string;
      rolling_5h_next_expiry_in: string;
      files_scanned: number;
      scan_ms: number;
      updated_at: string;
    } | null;
    scanning: boolean;
    scan_error: string;
    official_usage_url: string;
  };
  opencode?: {
    installed: boolean;
    exe: string | null;
    version: string;
    config_dir: string;
    config_exists: boolean;
    server_url: string;
    server_online: boolean;
    server_status_code: number;
    server_error: string;
    start_command: string;
  };
  unsloth?: {
    installed: boolean;
    exe: string | null;
    version: string;
    home_dir: string;
    engines: string[];
    server_url: string;
    server_online: boolean;
    loaded_models: string[];
    start_command: string;
  };
  codex?: {
    placeholder: boolean;
    installed: boolean;
    exe: string | null;
    version: string;
    home_dir: string;
    home_exists: boolean;
  };
}

export type DocumentKind = "markdown" | "json" | "html" | "code" | "text" | "image" | "binary";

export interface FileReadResponse {
  ok: boolean;
  path: string;
  parent_dir: string;
  name: string;
  ext: string;
  kind: DocumentKind;
  language: string;
  size_bytes: number;
  modified_at: string;
  line_count: number;
  truncated: boolean;
  max_bytes: number;
  content: string;
  image_url: string;
  line_start: number | null;
  line_end: number | null;
}
