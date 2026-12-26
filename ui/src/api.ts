import type {
  AttachmentItem,
  BoundSession,
  ChatSettings,
  ClaudeAuthStatus,
  ClaudeLiveQuota,
  DiscoveredSession,
  FileReadResponse,
  GroupNotes,
  HealthResponse,
  HubMessage,
  HubOverview,
  MacroRecord,
  ModelsCatalog,
  PinnedMessage,
  ProviderBillingConfig,
  ProviderOverview,
  RailConfig,
  RuntimeKind,
  SessionContextInfo,
  StreamTurnEvent,
  ThemeMode,
  TranscriptTurn,
  TurnStats,
  UiGroup,
} from "./types";

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || data.error || `HTTP ${res.status}`);
  }
  return data as T;
}

type MacrosListResult = { ok: boolean; count: number; macros: MacroRecord[] };
type GroupsListResult = { ok: boolean; groups: UiGroup[] };
type SessionsListResult = { ok: boolean; sessions: BoundSession[] };

const _macrosCache = new Map<string, { ts: number; data: MacrosListResult }>();
const _macrosInflight = new Map<string, Promise<MacrosListResult>>();
const _transcriptEtags = new Map<string, string>();

let _groupsCache: { ts: number; data: GroupsListResult } | null = null;
let _groupsInflight: Promise<GroupsListResult> | null = null;
let _sessionsCache: { ts: number; data: SessionsListResult } | null = null;
let _sessionsInflight: Promise<SessionsListResult> | null = null;
const _hubOverviewCache = new Map<number, { ts: number; data: HubOverview }>();
const _hubOverviewInflight = new Map<number, Promise<HubOverview>>();

function invalidateMacrosCache(): void {
  _macrosCache.clear();
  _macrosInflight.clear();
}

function invalidateGroupsCache(): void {
  _groupsCache = null;
  _groupsInflight = null;
}

function invalidateSessionsCache(): void {
  _sessionsCache = null;
  _sessionsInflight = null;
}

function invalidateHubOverviewCache(): void {
  _hubOverviewCache.clear();
  _hubOverviewInflight.clear();
}

export const api = {
  health: (refresh = false) =>
    jsonFetch<HealthResponse>(`/api/health${refresh ? "?refresh=true" : ""}`),

  restartBackend: () =>
    jsonFetch<{ ok: boolean; restarting?: boolean; old_pid?: number }>(
      "/api/system/restart-backend",
      { method: "POST" }
    ),

  listModels: (refresh = false) =>
    jsonFetch<ModelsCatalog>(`/api/models${refresh ? "?refresh=true" : ""}`),

  getProviderOverview: (refresh = false) =>
    jsonFetch<ProviderOverview>(`/api/providers/overview${refresh ? "?refresh=true" : ""}`),

  patchAgySettings: (settings: Record<string, unknown>) =>
    jsonFetch<{ ok: boolean; settings: Record<string, unknown> }>(
      "/api/providers/antigravity/settings",
      {
        method: "PATCH",
        body: JSON.stringify({ settings }),
      }
    ),

  patchClaudeSettings: (settings: Record<string, unknown>) =>
    jsonFetch<{ ok: boolean; settings: Record<string, unknown> }>(
      "/api/providers/claude/settings",
      {
        method: "PATCH",
        body: JSON.stringify({ settings }),
      }
    ),

  probeClaudeLiveQuota: () =>
    jsonFetch<{
      ok: boolean;
      captured_events: number;
      error?: string;
      live_quota: ClaudeLiveQuota;
    }>("/api/providers/claude/probe-quota", {
      method: "POST",
    }),

  toggleClaudeStatuslineHook: (enabled: boolean) =>
    jsonFetch<{ ok: boolean; enabled: boolean; script: string }>(
      "/api/providers/claude/statusline-hook",
      {
        method: "POST",
        body: JSON.stringify({ enabled }),
      }
    ),

  patchProviderEndpoints: (payload: { opencode_url?: string; unsloth_url?: string }) =>
    jsonFetch<{ ok: boolean; endpoints: { opencode_url?: string; unsloth_url?: string } }>(
      "/api/providers/endpoints",
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      }
    ),

  getSessionContext: (sessionId: string) =>
    jsonFetch<{ ok: boolean; context: SessionContextInfo }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/context`
    ),

  getPreferences: () =>
    jsonFetch<{ ok: boolean; preferences: Record<string, unknown> }>("/api/preferences"),

  setThemePreference: (theme: ThemeMode) =>
    jsonFetch<{ ok: boolean }>("/api/preferences/theme", {
      method: "PUT",
      body: JSON.stringify({ value: theme }),
    }),

  setChatSettingsPreference: (settings: ChatSettings) =>
    jsonFetch<{ ok: boolean }>("/api/preferences/chat_settings", {
      method: "PUT",
      body: JSON.stringify({ value: settings }),
    }),

  setRailConfigPreference: (config: RailConfig) =>
    jsonFetch<{ ok: boolean }>("/api/preferences/rail_config", {
      method: "PUT",
      body: JSON.stringify({ value: config }),
    }),

  setProviderBillingPreference: (billing: ProviderBillingConfig) =>
    jsonFetch<{ ok: boolean }>("/api/preferences/provider_billing", {
      method: "PUT",
      body: JSON.stringify({ value: billing }),
    }),

  uploadImage: (filename: string, contentType: string, dataBase64: string) =>
    jsonFetch<{ ok: boolean; id: string; name: string; path: string; url: string; bytes: number }>(
      "/api/uploads",
      {
        method: "POST",
        body: JSON.stringify({
          filename,
          content_type: contentType,
          data_base64: dataBase64,
        }),
      }
    ),

  claudeAuthStatus: (refresh = false) =>
    jsonFetch<ClaudeAuthStatus>(`/api/auth/claude/status${refresh ? "?refresh=true" : ""}`),

  claudeAuthLogin: () =>
    jsonFetch<{ ok: boolean; launched?: boolean; message?: string }>("/api/auth/claude/login", {
      method: "POST",
    }),

  claudeAuthLogout: () =>
    jsonFetch<{ ok: boolean; message?: string; error?: string }>("/api/providers/claude/logout", {
      method: "POST",
    }),

  agyAuthLogin: () =>
    jsonFetch<{ ok: boolean; launched?: boolean; message?: string }>(
      "/api/providers/antigravity/login",
      { method: "POST" }
    ),

  agyAuthLogout: () =>
    jsonFetch<{ ok: boolean; message?: string; error?: string }>(
      "/api/providers/antigravity/logout",
      { method: "POST" }
    ),

  listMacros: (category = "", force = false): Promise<MacrosListResult> => {
    const key = category || "";
    const now = Date.now();
    if (!force) {
      const hit = _macrosCache.get(key);
      if (hit && now - hit.ts < 5000) {
        return Promise.resolve(hit.data);
      }
      const pending = _macrosInflight.get(key);
      if (pending) return pending;
    }
    const url = `/api/macros${key ? `?category=${encodeURIComponent(key)}` : ""}`;
    const p = jsonFetch<MacrosListResult>(url)
      .then((data) => {
        _macrosCache.set(key, { ts: Date.now(), data });
        return data;
      })
      .finally(() => {
        _macrosInflight.delete(key);
      });
    _macrosInflight.set(key, p);
    return p;
  },

  saveMacro: async (payload: {
    macro_id?: string;
    name: string;
    category?: string;
    prompt: string;
    send_immediately?: boolean;
    created_by?: string;
    sort_order?: number;
  }) => {
    const res = await jsonFetch<{ ok: boolean; macro: MacroRecord }>("/api/macros", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    invalidateMacrosCache();
    return res;
  },

  deleteMacro: async (macroId: string) => {
    const res = await jsonFetch<{ ok: boolean; deleted: boolean }>(
      `/api/macros/${encodeURIComponent(macroId)}`,
      { method: "DELETE" }
    );
    invalidateMacrosCache();
    return res;
  },

  listGroups: (force = false): Promise<GroupsListResult> => {
    const now = Date.now();
    if (!force) {
      if (_groupsCache && now - _groupsCache.ts < 2000) {
        return Promise.resolve(_groupsCache.data);
      }
      if (_groupsInflight) return _groupsInflight;
    }
    const p = jsonFetch<GroupsListResult>("/api/groups")
      .then((data) => {
        _groupsCache = { ts: Date.now(), data };
        return data;
      })
      .finally(() => {
        _groupsInflight = null;
      });
    _groupsInflight = p;
    return p;
  },

  createGroup: async (name: string, color: string) => {
    const res = await jsonFetch<{ ok: boolean; group: UiGroup }>("/api/groups", {
      method: "POST",
      body: JSON.stringify({ name, color }),
    });
    invalidateGroupsCache();
    return res;
  },

  deleteGroup: async (groupId: string) => {
    const res = await jsonFetch<{ ok: boolean; deleted: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}`,
      { method: "DELETE" }
    );
    invalidateGroupsCache();
    invalidateSessionsCache();
    return res;
  },

  getGroupNotes: (groupId: string) =>
    jsonFetch<{ ok: boolean; notes: GroupNotes }>(
      `/api/groups/${encodeURIComponent(groupId)}/notes`
    ),

  saveGroupNotes: (groupId: string, content: string, updatedBy = "mark") =>
    jsonFetch<{ ok: boolean; notes: GroupNotes }>(
      `/api/groups/${encodeURIComponent(groupId)}/notes`,
      {
        method: "PUT",
        body: JSON.stringify({ content, updated_by: updatedBy }),
      }
    ),

  listPins: (sessionId: string) =>
    jsonFetch<{ ok: boolean; pins: PinnedMessage[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins`
    ),

  createPin: (
    sessionId: string,
    payload: { turn_key: string; role: string; excerpt: string; full_text: string }
  ) =>
    jsonFetch<{ ok: boolean; pin: PinnedMessage }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  deletePin: (sessionId: string, pinId: string) =>
    jsonFetch<{ ok: boolean; deleted: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(pinId)}`,
      { method: "DELETE" }
    ),

  discoverSessions: (limit = 50) =>
    jsonFetch<{
      ok: boolean;
      binaries: { agy: string | null; claude: string | null };
      sessions: DiscoveredSession[];
    }>(`/api/sessions/discover?limit=${limit}`),

  listSessions: (force = false): Promise<SessionsListResult> => {
    const now = Date.now();
    if (!force) {
      if (_sessionsCache && now - _sessionsCache.ts < 2000) {
        return Promise.resolve(_sessionsCache.data);
      }
      if (_sessionsInflight) return _sessionsInflight;
    }
    const p = jsonFetch<SessionsListResult>("/api/sessions")
      .then((data) => {
        _sessionsCache = { ts: Date.now(), data };
        return data;
      })
      .finally(() => {
        _sessionsInflight = null;
      });
    _sessionsInflight = p;
    return p;
  },

  bindSession: async (payload: {
    session_id?: string;
    runtime: RuntimeKind;
    group_id: string | null;
    label?: string;
    cwd?: string;
    agent_id?: string;
    model?: string;
    effort?: string;
    spawn_new?: boolean;
  }) => {
    const res = await jsonFetch<{ ok: boolean; session: BoundSession; is_new: boolean }>(
      "/api/sessions/bind",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
    invalidateSessionsCache();
    return res;
  },

  patchSession: async (
    sessionId: string,
    payload: {
      group_id?: string | null;
      label?: string;
      cwd?: string;
      agent_id?: string;
      model?: string;
      effort?: string;
    }
  ) => {
    const res = await jsonFetch<{ ok: boolean; session: BoundSession }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      }
    );
    invalidateSessionsCache();
    return res;
  },

  openNativeSession: (sessionId: string, mode: "terminal" | "desktop" = "terminal") =>
    jsonFetch<{ ok: boolean; mode: string; runtime: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/open-native`,
      {
        method: "POST",
        body: JSON.stringify({ mode }),
      }
    ),

  unbindSession: async (sessionId: string) => {
    const res = await jsonFetch<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" }
    );
    invalidateSessionsCache();
    return res;
  },

  startSession: async (sessionId: string) => {
    const res = await jsonFetch<{ ok: boolean; session: BoundSession }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/start`,
      { method: "POST" }
    );
    invalidateSessionsCache();
    return res;
  },

  interruptSession: async (sessionId: string) => {
    const res = await jsonFetch<{ ok: boolean; session: BoundSession; busy: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      { method: "POST" }
    );
    invalidateSessionsCache();
    return res;
  },

  stopSession: async (sessionId: string) => {
    const res = await jsonFetch<{ ok: boolean; session: BoundSession }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/stop`,
      { method: "POST" }
    );
    invalidateSessionsCache();
    return res;
  },

  getTranscript: async (
    sessionId: string,
    limit = 80,
    sinceMinutes?: number,
    allowNotModified = false
  ): Promise<{
    ok: boolean;
    notModified?: boolean;
    session_id: string;
    runtime: RuntimeKind;
    busy: boolean;
    active_turn?: {
      session_id: string;
      runtime: RuntimeKind;
      prompt: string;
      text: string;
      tools: string[];
      request_id: string;
    } | null;
    desired_state: "running" | "stopped";
    disk_turns: TranscriptTurn[];
    app_turns: Array<{
      turn_id: string;
      prompt: string;
      response_text: string;
      tools_used: string[];
      attachments?: AttachmentItem[];
      stats?: TurnStats;
      status: string;
      created_at: string;
    }>;
    ignored_older_count?: number;
  }> => {
    const qs = new URLSearchParams();
    qs.set("limit", String(limit));
    if (sinceMinutes && sinceMinutes > 0) {
      qs.set("since_minutes", String(Math.floor(sinceMinutes)));
    }
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/transcript?${qs.toString()}`;
    const headers: Record<string, string> = {};
    const prevEtag = allowNotModified ? _transcriptEtags.get(url) : undefined;
    if (prevEtag) {
      headers["If-None-Match"] = prevEtag;
    }
    const res = await fetch(url, { headers });
    if (res.status === 304) {
      return {
        ok: true,
        notModified: true,
        session_id: sessionId,
        runtime: "agy",
        busy: false,
        desired_state: "running",
        disk_turns: [],
        app_turns: [],
      };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || data.error || `HTTP ${res.status}`);
    }
    const nextEtag = res.headers.get("etag");
    if (nextEtag) {
      _transcriptEtags.set(url, nextEtag);
    }
    return data;
  },

  async streamTurn(
    sessionId: string,
    prompt: string,
    onEvent: (ev: StreamTurnEvent) => void,
    signal?: AbortSignal,
    attachments: AttachmentItem[] = []
  ): Promise<void> {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, attachments }),
      signal,
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.detail || `HTTP ${res.status}`);
    }
    if (!res.body) return;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";
      for (const part of parts) {
        for (const line of part.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            onEvent(JSON.parse(raw) as StreamTurnEvent);
          } catch {
            // ignore malformed event chunk
          }
        }
      }
    }
  },

  hubOverview: (windowMinutes = 15, force = false): Promise<HubOverview> => {
    const now = Date.now();
    if (!force) {
      const hit = _hubOverviewCache.get(windowMinutes);
      if (hit && now - hit.ts < 2000) {
        return Promise.resolve(hit.data);
      }
      const pending = _hubOverviewInflight.get(windowMinutes);
      if (pending) return pending;
    }
    const p = jsonFetch<HubOverview>(
      `/api/hub/overview?window=${windowMinutes}${force ? "&refresh=true" : ""}`
    )
      .then((data) => {
        _hubOverviewCache.set(windowMinutes, { ts: Date.now(), data });
        return data;
      })
      .finally(() => {
        _hubOverviewInflight.delete(windowMinutes);
      });
    _hubOverviewInflight.set(windowMinutes, p);
    return p;
  },

  hubMessages: (params: {
    scope: "room" | "dm" | "all";
    room_id?: string;
    agent?: string;
    query?: string;
    limit?: number;
    since_minutes?: number;
  }) => {
    const qs = new URLSearchParams();
    qs.set("scope", params.scope);
    if (params.room_id) qs.set("room_id", params.room_id);
    if (params.agent) qs.set("agent", params.agent);
    if (params.query) qs.set("query", params.query);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.since_minutes && params.since_minutes > 0) {
      qs.set("since_minutes", String(Math.floor(params.since_minutes)));
    }
    return jsonFetch<{
      ok: boolean;
      count: number;
      messages: HubMessage[];
      ignored_older_count?: number;
    }>(`/api/hub/messages?${qs.toString()}`);
  },

  hubCreateRoom: async (roomId: string, description: string) => {
    const res = await jsonFetch<{ ok: boolean }>("/api/hub/rooms", {
      method: "POST",
      body: JSON.stringify({ room_id: roomId, description }),
    });
    invalidateHubOverviewCache();
    return res;
  },

  hubSend: async (payload: {
    scope: "room" | "dm";
    sender: string;
    to?: string;
    room_id?: string;
    kind?: string;
    thread_id?: string;
    body: string;
  }) => {
    const res = await jsonFetch<{ ok: boolean; id?: string; seq?: number }>("/api/hub/send", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    invalidateHubOverviewCache();
    return res;
  },

  readLocalFile: (path: string, cwd = "") => {
    const qs = new URLSearchParams();
    qs.set("path", path);
    if (cwd) qs.set("cwd", cwd);
    return jsonFetch<FileReadResponse>(`/api/files/read?${qs.toString()}`);
  },

  openLocalFileExternal: (path: string, mode: "default" | "reveal" = "default", cwd = "") =>
    jsonFetch<{ ok: boolean; path: string; mode: string }>("/api/files/open-external", {
      method: "POST",
      body: JSON.stringify({ path, cwd, mode }),
    }),
};
