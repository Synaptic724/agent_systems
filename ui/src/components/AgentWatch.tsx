import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  FolderMinus,
  FolderPlus,
  Inbox,
  Link2,
  Megaphone,
  NotebookPen,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import { getIgnoreThresholdMinutes } from "../historyTime";
import { sendDesktopNotification } from "../notify";
import { GroupScratchpad } from "./GroupScratchpad";
import { MacroBar } from "./MacroBar";
import { SessionChatPane } from "./SessionChatPane";
import type { QueuedTurn } from "./SessionChatPane";
import type { MenuCommand, RelayPayload } from "../App";
import type {
  AttachmentItem,
  BoundSession,
  ChatSettings,
  ClaudeAuthStatus,
  DiscoveredSession,
  ModelsCatalog,
  PinnedMessage,
  ProviderBillingConfig,
  RuntimeKind,
  SessionContextInfo,
  TranscriptTurn,
  UiGroup,
} from "../types";

interface Props {
  refreshTick: number;
  isActive?: boolean;
  chatSettings: ChatSettings;
  providerBilling: ProviderBillingConfig;
  onChatSettingsChange: (patch: Partial<ChatSettings>) => void;
  pendingRelay?: RelayPayload | null;
  onRelayHandled?: () => void;
  menuCommand?: MenuCommand | null;
  onMenuCommandHandled?: () => void;
}

type SessionSortMode = "recent" | "alpha" | "runtime";

const GROUP_COLORS = ["#d97757", "#4f86f7", "#3aa86b", "#9b6dff", "#e59a2d", "#d53f8c"];
const EMPTY_TURNS: TranscriptTurn[] = [];
const EMPTY_QUEUE: QueuedTurn[] = [];
const EMPTY_ATTACHMENTS: AttachmentItem[] = [];
const EMPTY_PINS: PinnedMessage[] = [];

export function AgentWatch({
  refreshTick,
  isActive = true,
  chatSettings,
  providerBilling,
  onChatSettingsChange,
  pendingRelay,
  onRelayHandled,
  menuCommand,
  onMenuCommandHandled,
}: Props) {
  const [groups, setGroups] = useState<UiGroup[]>([]);
  const [sessions, setSessions] = useState<BoundSession[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // Per-session state (shared symmetrically across primary & split panes)
  const [turnsBySession, setTurnsBySession] = useState<Record<string, TranscriptTurn[]>>({});
  const [ignoredOlderBySession, setIgnoredOlderBySession] = useState<Record<string, number>>({});
  const [streamingBySession, setStreamingBySession] = useState<Record<string, boolean>>({});
  const [queuesBySession, setQueuesBySession] = useState<Record<string, QueuedTurn[]>>({});
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [attachmentsBySession, setAttachmentsBySession] = useState<Record<string, AttachmentItem[]>>({});
  const [pinsBySession, setPinsBySession] = useState<Record<string, PinnedMessage[]>>({});
  const [contextBySession, setContextBySession] = useState<Record<string, SessionContextInfo>>({});
  const [loadingBySession, setLoadingBySession] = useState<Record<string, boolean>>({});
  const [errorsBySession, setErrorsBySession] = useState<Record<string, string>>({});
  const [globalError, setGlobalError] = useState("");
  const [claudeAuth, setClaudeAuth] = useState<ClaudeAuthStatus | null>(null);
  const [claudeLoginMsg, setClaudeLoginMsg] = useState("");
  const [modelsCatalog, setModelsCatalog] = useState<ModelsCatalog | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Modals
  const [showGroupModal, setShowGroupModal] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupColor, setNewGroupColor] = useState(GROUP_COLORS[0]);

  // Create New Session modal
  const [showNewSessionModal, setShowNewSessionModal] = useState(false);
  const [newSessRuntime, setNewSessRuntime] = useState<RuntimeKind>("agy");
  const [newSessLabel, setNewSessLabel] = useState("");
  const [newSessGroupId, setNewSessGroupId] = useState("unsorted");
  const [newSessModel, setNewSessModel] = useState("");
  const [newSessEffort, setNewSessEffort] = useState("");
  const [newSessCwd, setNewSessCwd] = useState("C:\\Users\\Mark\\Desktop\\MyRepos\\agent_systems");
  const [newSessAgentId, setNewSessAgentId] = useState("");
  const [newSessFirstPrompt, setNewSessFirstPrompt] = useState("");
  const [newSessCreating, setNewSessCreating] = useState(false);

  // Bind Session modal (supports multi-select bulk bind + hide-already-bound filter)
  const [showBindModal, setShowBindModal] = useState(false);
  const [bindTab, setBindTab] = useState<"discover" | "manual">("discover");
  const [discovered, setDiscovered] = useState<DiscoveredSession[]>([]);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [discoverRuntimeFilter, setDiscoverRuntimeFilter] = useState<"all" | RuntimeKind>("all");
  const [hideBoundDiscovered, setHideBoundDiscovered] = useState<boolean>(() => {
    const raw = window.localStorage.getItem("agentcommand.bind_hide_bound");
    return raw === "false" ? false : true;
  });
  const [bindSelectedKeys, setBindSelectedKeys] = useState<string[]>([]);
  const [bindSubmitting, setBindSubmitting] = useState(false);
  const [bindSessionId, setBindSessionId] = useState("");
  const [bindRuntime, setBindRuntime] = useState<RuntimeKind>("claude");
  const [bindGroupId, setBindGroupId] = useState("default");
  const [bindLabel, setBindLabel] = useState("");
  const [bindCwd, setBindCwd] = useState("");
  const [bindAgentId, setBindAgentId] = useState("");
  const [bindSpawnNew, setBindSpawnNew] = useState(false);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.bind_hide_bound", String(hideBoundDiscovered));
  }, [hideBoundDiscovered]);

  // Group Broadcast modal
  const [broadcastGroup, setBroadcastGroup] = useState<UiGroup | null>(null);
  const [broadcastPrompt, setBroadcastPrompt] = useState("");

  // Per-session Settings modal
  const [editingSession, setEditingSession] = useState<BoundSession | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editCwd, setEditCwd] = useState("");
  const [editAgentId, setEditAgentId] = useState("");
  const [editModel, setEditModel] = useState("");
  const [editEffort, setEditEffort] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  // Inner sidebar, sorting, split view, group notes, drag-and-drop & resizable dividers
  const [innerSidebarOpen, setInnerSidebarOpen] = useState<boolean>(() => {
    const raw = window.localStorage.getItem("agentcommand.aw_sidebar_open");
    return raw === "false" ? false : true;
  });
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const raw = Number(window.localStorage.getItem("agentcommand.aw_sidebar_width") || "295");
    return Number.isFinite(raw) && raw >= 200 && raw <= 500 ? raw : 295;
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [splitLeftPct, setSplitLeftPct] = useState<number>(() => {
    const raw = Number(window.localStorage.getItem("agentcommand.aw_split_pct") || "50");
    return Number.isFinite(raw) && raw >= 25 && raw <= 75 ? raw : 50;
  });
  const [resizingSplit, setResizingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const [sessionSort, setSessionSort] = useState<SessionSortMode>(() => {
    const raw = window.localStorage.getItem("agentcommand.aw_session_sort");
    return raw === "alpha" || raw === "runtime" ? raw : "recent";
  });
  const [groupOrderIds, setGroupOrderIds] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem("agentcommand.aw_group_order");
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [draggingGroupId, setDraggingGroupId] = useState("");
  const [draggingSessionId, setDraggingSessionId] = useState("");
  const [dropGroupId, setDropGroupId] = useState("");
  const [notesGroupId, setNotesGroupId] = useState("");
  const [splitSessionId, setSplitSessionId] = useState("");

  const abortsRef = useRef<Record<string, AbortController>>({});
  const streamingRef = useRef<Record<string, boolean>>({});
  const queuesRef = useRef<Record<string, QueuedTurn[]>>({});
  const stoppedManuallyRef = useRef<Record<string, boolean>>({});
  const chatSettingsRef = useRef<ChatSettings>(chatSettings);
  const sessionsRef = useRef<BoundSession[]>(sessions);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_sidebar_open", String(innerSidebarOpen));
  }, [innerSidebarOpen]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_sidebar_width", String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_split_pct", String(splitLeftPct));
  }, [splitLeftPct]);

  const startResizeSidebar = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    setResizingSidebar(true);
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(200, Math.min(500, Math.round(startW + (ev.clientX - startX))));
      setSidebarWidth(next);
    };
    const onUp = () => {
      setResizingSidebar(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startResizeSplit = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    setResizingSplit(true);
    const rect = container.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const pct = Math.max(25, Math.min(75, ((ev.clientX - rect.left) / rect.width) * 100));
      setSplitLeftPct(Math.round(pct * 10) / 10);
    };
    const onUp = () => {
      setResizingSplit(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_session_sort", sessionSort);
  }, [sessionSort]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_group_order", JSON.stringify(groupOrderIds));
  }, [groupOrderIds]);

  useEffect(() => {
    chatSettingsRef.current = chatSettings;
  }, [chatSettings]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    queuesRef.current = queuesBySession;
  }, [queuesBySession]);

  // Age ticker every 30s
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);

  // Fetch available models catalog on mount (with transient cold-boot retry)
  useEffect(() => {
    let cancelled = false;
    const fetchModels = (attempt = 0) => {
      api
        .listModels()
        .then((res) => {
          if (cancelled) return;
          setModelsCatalog(res);
          if (res.agy.families.length === 0 && attempt < 2) {
            window.setTimeout(() => fetchModels(attempt + 1), 2000);
          }
        })
        .catch(() => {
          if (!cancelled && attempt < 3) {
            window.setTimeout(() => fetchModels(attempt + 1), 1500);
          }
        });
    };
    fetchModels(0);
    return () => {
      cancelled = true;
    };
  }, []);

  const setSessionError = useCallback((sid: string, msg: string) => {
    setErrorsBySession((prev) => ({ ...prev, [sid]: msg }));
  }, []);

  const loadSessionContext = useCallback(async (sid: string) => {
    if (!sid) return;
    try {
      const res = await api.getSessionContext(sid);
      setContextBySession((prev) => ({ ...prev, [sid]: res.context }));
    } catch {
      // ignore transient error
    }
  }, []);

  const loadPins = useCallback(async (sid: string) => {
    if (!sid) return;
    try {
      const res = await api.listPins(sid);
      setPinsBySession((prev) => ({ ...prev, [sid]: res.pins }));
    } catch {
      // ignore transient error
    }
  }, []);

  const checkClaudeAuth = useCallback(async (forceRefresh = false) => {
    try {
      const res = await api.claudeAuthStatus(forceRefresh);
      setClaudeAuth(res);
      if (res.loggedIn) setClaudeLoginMsg("");
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void checkClaudeAuth();
  }, [checkClaudeAuth, refreshTick]);

  const loadSidebar = useCallback(async (retryAttempt = 0) => {
    try {
      const [gRes, sRes] = await Promise.all([api.listGroups(), api.listSessions()]);
      setGlobalError("");
      setGroups(gRes.groups);
      setSessions(sRes.sessions);
      setSelectedId((prev) => {
        if (prev && sRes.sessions.some((s) => s.session_id === prev)) return prev;
        return sRes.sessions[0]?.session_id || "";
      });
    } catch (e) {
      if (retryAttempt < 2) {
        window.setTimeout(() => void loadSidebar(retryAttempt + 1), 1200);
        return;
      }
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadSidebar();
  }, [loadSidebar, refreshTick]);

  const boundSessionById = useMemo(() => {
    const m = new Map<string, BoundSession>();
    for (const s of sessions) m.set(s.session_id, s);
    return m;
  }, [sessions]);

  const groupById = useMemo(() => {
    const m = new Map<string, UiGroup>();
    for (const g of groups) m.set(g.group_id, g);
    return m;
  }, [groups]);

  const boundSessionByIdRef = useRef<Map<string, BoundSession>>(boundSessionById);
  useEffect(() => {
    boundSessionByIdRef.current = boundSessionById;
  }, [boundSessionById]);

  const selectedSession = useMemo(
    () => (selectedId ? boundSessionById.get(selectedId) || null : null),
    [boundSessionById, selectedId]
  );

  const splitSession = useMemo(
    () =>
      splitSessionId && splitSessionId !== selectedId
        ? boundSessionById.get(splitSessionId) || null
        : null,
    [boundSessionById, splitSessionId, selectedId]
  );

  const orderedGroups = useMemo(() => {
    if (groupOrderIds.length === 0) return groups;
    const rank = new Map(groupOrderIds.map((id, idx) => [id, idx]));
    return [...groups].sort((a, b) => {
      const ra = rank.has(a.group_id) ? rank.get(a.group_id)! : 9999;
      const rb = rank.has(b.group_id) ? rank.get(b.group_id)! : 9999;
      return ra - rb;
    });
  }, [groups, groupOrderIds]);

  const sortSessionList = useCallback(
    (list: BoundSession[]) => {
      const copy = [...list];
      if (sessionSort === "alpha") {
        copy.sort((a, b) =>
          (a.label || a.discovered_title || a.session_id).localeCompare(
            b.label || b.discovered_title || b.session_id
          )
        );
      } else if (sessionSort === "runtime") {
        copy.sort((a, b) => {
          if (a.runtime !== b.runtime) return a.runtime.localeCompare(b.runtime);
          return (a.label || a.session_id).localeCompare(b.label || b.session_id);
        });
      } else {
        copy.sort((a, b) => String(b.modified_at || "").localeCompare(String(a.modified_at || "")));
      }
      return copy;
    },
    [sessionSort]
  );

  // Pre-sort & pre-bucket sessions into O(1) Map<group_id, BoundSession[]> (eliminates O(G*S) per render)
  const { sessionsByGroup, ungrouped, sortedAllSessions } = useMemo(() => {
    const sorted = sortSessionList(sessions);
    const byGroup = new Map<string, BoundSession[]>();
    const orphan: BoundSession[] = [];
    for (const s of sorted) {
      if (s.group_id && groupById.has(s.group_id)) {
        let bucket = byGroup.get(s.group_id);
        if (!bucket) {
          bucket = [];
          byGroup.set(s.group_id, bucket);
        }
        bucket.push(s);
      } else {
        orphan.push(s);
      }
    }
    return { sessionsByGroup: byGroup, ungrouped: orphan, sortedAllSessions: sorted };
  }, [sessions, groupById, sortSessionList]);

  const notesGroup = useMemo(
    () => (notesGroupId ? groupById.get(notesGroupId) || null : null),
    [groupById, notesGroupId]
  );

  // Load pins & live context symmetrically for BOTH primary AND split panes
  useEffect(() => {
    if (selectedId) {
      void loadPins(selectedId);
      void loadSessionContext(selectedId);
    }
  }, [selectedId, refreshTick, loadPins, loadSessionContext]);

  useEffect(() => {
    if (splitSessionId && splitSessionId !== selectedId) {
      void loadPins(splitSessionId);
      void loadSessionContext(splitSessionId);
    }
  }, [splitSessionId, selectedId, refreshTick, loadPins, loadSessionContext]);

  const loadTranscript = useCallback(
    async (sid: string, retryAttempt = 0, silent = false) => {
      if (!sid) return;
      if (streamingRef.current[sid]) return;
      if (!silent) {
        setLoadingBySession((prev) => ({ ...prev, [sid]: true }));
        setSessionError(sid, "");
      }
      try {
        const sinceMin = getIgnoreThresholdMinutes(chatSettingsRef.current);
        const res = await api.getTranscript(sid, 120, sinceMin, silent);
        if (streamingRef.current[sid] || res.notModified) return;
        setIgnoredOlderBySession((prev) => {
          const nextCnt = res.ignored_older_count || 0;
          return prev[sid] === nextCnt ? prev : { ...prev, [sid]: nextCnt };
        });

        const loaded: TranscriptTurn[] = [...res.disk_turns];
        const lastDiskTs =
          loaded.length > 0 ? Date.parse(loaded[loaded.length - 1].timestamp || "") || 0 : 0;

        for (const t of res.app_turns) {
          const tMs = Date.parse(t.created_at || "") || 0;
          const isNewerThanDisk = lastDiskTs === 0 || tMs > lastDiskTs + 1500;
          if (!isNewerThanDisk) continue;

          const duplicatePrompt =
            loaded.length >= 2 &&
            loaded[loaded.length - 2]?.role === "user" &&
            loaded[loaded.length - 2]?.text.trim() === t.prompt.trim();
          if (duplicatePrompt) continue;

          loaded.push({
            role: "user",
            text: t.prompt,
            tools: [],
            attachments: t.attachments || [],
            timestamp: t.created_at,
          });
          if (t.response_text || (t.tools_used && t.tools_used.length > 0)) {
            loaded.push({
              role: "assistant",
              text: t.response_text,
              tools: t.tools_used || [],
              stats: t.stats,
              timestamp: t.created_at,
              error: t.status === "error",
            });
          }
        }

        if (res.active_turn) {
          const alreadyHasPrompt =
            loaded.length > 0 &&
            loaded[loaded.length - 1].role === "user" &&
            loaded[loaded.length - 1].text === res.active_turn.prompt;
          if (!alreadyHasPrompt && res.active_turn.prompt) {
            loaded.push({ role: "user", text: res.active_turn.prompt, tools: [] });
          }
          loaded.push({
            role: "assistant",
            text: res.active_turn.text || "(running...)",
            tools: res.active_turn.tools || [],
            streaming: true,
          });
        }
        setTurnsBySession((prev) => {
          const existing = prev[sid];
          if (
            silent &&
            existing &&
            existing.length === loaded.length &&
            existing.length > 0 &&
            existing[existing.length - 1].text === loaded[loaded.length - 1].text &&
            existing[existing.length - 1].timestamp === loaded[loaded.length - 1].timestamp &&
            Boolean(existing[existing.length - 1].streaming) ===
              Boolean(loaded[loaded.length - 1].streaming)
          ) {
            return prev;
          }
          return { ...prev, [sid]: loaded };
        });
      } catch (e) {
        if (!silent && retryAttempt < 2) {
          window.setTimeout(() => void loadTranscript(sid, retryAttempt + 1, false), 1200);
          return;
        }
        if (!silent) {
          setSessionError(sid, e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (!silent) {
          setLoadingBySession((prev) => ({ ...prev, [sid]: false }));
        }
      }
    },
    [setSessionError]
  );

  useEffect(() => {
    if (selectedId && !streamingRef.current[selectedId]) {
      void loadTranscript(selectedId);
    }
  }, [selectedId, refreshTick, loadTranscript]);

  useEffect(() => {
    if (splitSessionId && splitSessionId !== selectedId && !streamingRef.current[splitSessionId]) {
      void loadTranscript(splitSessionId);
    }
  }, [splitSessionId, selectedId, refreshTick, loadTranscript]);

  // Reload visible sessions when the "Don't render older than" cutoff changes
  useEffect(() => {
    const id = window.setTimeout(() => {
      if (selectedId && !streamingRef.current[selectedId]) {
        void loadTranscript(selectedId, 0, false);
      }
      if (splitSessionId && splitSessionId !== selectedId && !streamingRef.current[splitSessionId]) {
        void loadTranscript(splitSessionId, 0, false);
      }
    }, 250);
    return () => window.clearTimeout(id);
  }, [
    chatSettings.ignoreEnabled,
    chatSettings.ignoreOlderValue,
    chatSettings.ignoreOlderUnit,
    selectedId,
    splitSessionId,
    loadTranscript,
  ]);

  // Auto-refresh visible transcripts & context when switching back to AgentWatch, refocusing the window,
  // or gently every 8s while visible so sessions driven in Claude Desktop / by other agents stay fresh live
  useEffect(() => {
    if (!isActive) return;
    const refreshVisible = () => {
      if (document.visibilityState === "hidden") return;
      if (selectedId && !streamingRef.current[selectedId]) {
        void loadTranscript(selectedId, 0, true);
        void loadSessionContext(selectedId);
      }
      if (splitSessionId && splitSessionId !== selectedId && !streamingRef.current[splitSessionId]) {
        void loadTranscript(splitSessionId, 0, true);
        void loadSessionContext(splitSessionId);
      }
    };
    refreshVisible();
    const onFocus = () => refreshVisible();
    const onVis = () => {
      if (document.visibilityState === "visible") refreshVisible();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    const pollId = window.setInterval(refreshVisible, 8000);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
      window.clearInterval(pollId);
    };
  }, [isActive, selectedId, splitSessionId, loadTranscript, loadSessionContext]);

  const runTurnForSession = useCallback(
    async (sid: string, text: string, attachments: AttachmentItem[] = []) => {
      let currentSid = sid;
      streamingRef.current[currentSid] = true;
      stoppedManuallyRef.current[currentSid] = false;
      setStreamingBySession((prev) => ({ ...prev, [currentSid]: true }));
      setSessionError(currentSid, "");

      const nowIso = new Date().toISOString();
      setTurnsBySession((prev) => ({
        ...prev,
        [currentSid]: [
          ...(prev[currentSid] || []),
          { role: "user", text: text || "(screenshot)", tools: [], attachments, timestamp: nowIso },
          { role: "assistant", text: "", tools: [], timestamp: nowIso, streaming: true },
        ],
      }));

      const controller = new AbortController();
      abortsRef.current[currentSid] = controller;

      const migrateSessionKey = (oldId: string, newId: string) => {
        if (!oldId || !newId || oldId === newId) return;
        currentSid = newId;
        streamingRef.current[newId] = streamingRef.current[oldId];
        delete streamingRef.current[oldId];
        stoppedManuallyRef.current[newId] = stoppedManuallyRef.current[oldId];
        delete stoppedManuallyRef.current[oldId];
        abortsRef.current[newId] = controller;
        if (abortsRef.current[oldId] === controller) {
          delete abortsRef.current[oldId];
        }
        if (queuesRef.current[oldId]) {
          queuesRef.current[newId] = [
            ...(queuesRef.current[oldId] || []),
            ...(queuesRef.current[newId] || []),
          ];
          delete queuesRef.current[oldId];
        }
        const rekeyMap = <T,>(prev: Record<string, T>): Record<string, T> => {
          if (!(oldId in prev)) return prev;
          const next = { ...prev, [newId]: prev[oldId] };
          delete next[oldId];
          return next;
        };
        setTurnsBySession(rekeyMap);
        setStreamingBySession(rekeyMap);
        setQueuesBySession(rekeyMap);
        setDraftsBySession(rekeyMap);
        setAttachmentsBySession(rekeyMap);
        setErrorsBySession(rekeyMap);
        setContextBySession(rekeyMap);
        setPinsBySession(rekeyMap);
        setSelectedId((cur) => (cur === oldId ? newId : cur));
        setSplitSessionId((cur) => (cur === oldId ? newId : cur));
        setSessions((prev) =>
          prev.map((s) => (s.session_id === oldId ? { ...s, session_id: newId } : s))
        );
      };

      // Coalesce high-frequency streaming text deltas (~20fps) so huge replies stay smooth
      let pendingDelta = "";
      let flushTimer: number | null = null;
      const flushPendingDelta = (targetSid: string) => {
        if (flushTimer !== null) {
          window.clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (!pendingDelta) return;
        const chunk = pendingDelta;
        pendingDelta = "";
        setTurnsBySession((prev) => {
          const list = [...(prev[targetSid] || [])];
          const last = list[list.length - 1];
          if (last && last.role === "assistant") {
            list[list.length - 1] = { ...last, text: last.text + chunk };
          }
          return { ...prev, [targetSid]: list };
        });
      };

      try {
        await api.streamTurn(
          sid,
          text,
          (ev) => {
            if (ev.type === "session_rebound" && ev.old_session_id && ev.session_id) {
              flushPendingDelta(currentSid);
              migrateSessionKey(ev.old_session_id, ev.session_id);
              void loadSidebar();
              return;
            }
            const activeSid = currentSid;
            if (ev.type === "delta" && ev.text) {
              pendingDelta += ev.text;
              if (flushTimer === null) {
                flushTimer = window.setTimeout(() => {
                  flushTimer = null;
                  flushPendingDelta(currentSid);
                }, 48);
              }
            } else if (ev.type === "tool" && ev.name) {
              flushPendingDelta(activeSid);
              setTurnsBySession((prev) => {
                const list = [...(prev[activeSid] || [])];
                const last = list[list.length - 1];
                if (last && last.role === "assistant" && !last.tools.includes(ev.name!)) {
                  list[list.length - 1] = { ...last, tools: [...last.tools, ev.name!] };
                }
                return { ...prev, [activeSid]: list };
              });
            } else if (ev.type === "error" || ev.type === "busy") {
              flushPendingDelta(activeSid);
              const msg = ev.error || "Turn failed";
              setSessionError(activeSid, msg);
              setTurnsBySession((prev) => {
                const list = [...(prev[activeSid] || [])];
                const last = list[list.length - 1];
                if (last && last.role === "assistant") {
                  list[list.length - 1] = {
                    ...last,
                    text: last.text || msg,
                    streaming: false,
                    error: true,
                  };
                }
                return { ...prev, [activeSid]: list };
              });
            } else if (ev.type === "done") {
              flushPendingDelta(activeSid);
              setTurnsBySession((prev) => {
                const list = [...(prev[activeSid] || [])];
                const last = list[list.length - 1];
                if (last && last.role === "assistant") {
                  list[list.length - 1] = {
                    ...last,
                    text: last.text || (ev.stopped ? "(stopped)" : "(no text response)"),
                    stats: ev.stats || last.stats,
                    streaming: false,
                  };
                }
                return { ...prev, [activeSid]: list };
              });
              if (!ev.stopped && chatSettingsRef.current.notificationsEnabled) {
                const meta = boundSessionByIdRef.current.get(activeSid);
                const title = `${meta?.runtime === "claude" ? "Claude" : "Antigravity"} (${meta?.label || activeSid.slice(0, 8)}) finished`;
                sendDesktopNotification(title, ev.text || "Turn completed.", true);
              }
            }
          },
          controller.signal,
          attachments
        );
      } catch (e) {
        flushPendingDelta(currentSid);
        if ((e as Error).name !== "AbortError") {
          setSessionError(currentSid, e instanceof Error ? e.message : String(e));
        }
      } finally {
        flushPendingDelta(currentSid);
        const activeSid = currentSid;
        const isCurrentRun = abortsRef.current[activeSid] === controller;
        if (isCurrentRun) {
          streamingRef.current[activeSid] = false;
          delete abortsRef.current[activeSid];
          setStreamingBySession((prev) => ({ ...prev, [activeSid]: false }));
        }
        void loadSidebar();
        void loadSessionContext(activeSid);

        if (isCurrentRun && !stoppedManuallyRef.current[activeSid]) {
          const pending = queuesRef.current[activeSid] || [];
          if (pending.length > 0) {
            const [nextItem, ...rest] = pending;
            queuesRef.current[activeSid] = rest;
            setQueuesBySession((prev) => ({ ...prev, [activeSid]: rest }));
            void runTurnForSession(activeSid, nextItem.text, nextItem.attachments);
          }
        }
      }
    },
    [loadSidebar, loadSessionContext, setSessionError]
  );

  // Per-session action handlers (identical for primary & split panes)
  const handleStartFor = async (sid: string) => {
    try {
      await api.startSession(sid);
      await loadSidebar();
      await loadTranscript(sid);
      const pending = queuesRef.current[sid] || [];
      if (!streamingRef.current[sid] && pending.length > 0) {
        const [nextItem, ...rest] = pending;
        queuesRef.current[sid] = rest;
        setQueuesBySession((prev) => ({ ...prev, [sid]: rest }));
        void runTurnForSession(sid, nextItem.text, nextItem.attachments);
      }
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleInterruptFor = async (sid: string) => {
    stoppedManuallyRef.current[sid] = true;
    abortsRef.current[sid]?.abort();
    setTurnsBySession((prev) => {
      const list = [...(prev[sid] || [])];
      const last = list[list.length - 1];
      if (last && last.role === "assistant" && last.streaming) {
        list[list.length - 1] = {
          ...last,
          text: last.text ? `${last.text}\n\n_(interrupted)_` : "_(interrupted)_",
          streaming: false,
        };
      }
      return { ...prev, [sid]: list };
    });
    try {
      await api.interruptSession(sid);
      streamingRef.current[sid] = false;
      setStreamingBySession((prev) => ({ ...prev, [sid]: false }));
      await loadSidebar();
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleStopFor = async (sid: string) => {
    stoppedManuallyRef.current[sid] = true;
    abortsRef.current[sid]?.abort();
    try {
      await api.stopSession(sid);
      streamingRef.current[sid] = false;
      setStreamingBySession((prev) => ({ ...prev, [sid]: false }));
      await loadSidebar();
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleMoveGroupFor = async (sid: string, groupId: string) => {
    try {
      await api.patchSession(sid, { group_id: groupId });
      await loadSidebar();
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleRenameFor = async (sid: string, nextName: string) => {
    try {
      await api.patchSession(sid, { label: nextName });
      await loadSidebar();
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleUnbindFor = async (sid: string) => {
    stoppedManuallyRef.current[sid] = true;
    abortsRef.current[sid]?.abort();
    try {
      await api.unbindSession(sid);
      if (selectedId === sid) setSelectedId("");
      if (splitSessionId === sid) setSplitSessionId("");
      setTurnsBySession((prev) => {
        const next = { ...prev };
        delete next[sid];
        return next;
      });
      setQueuesBySession((prev) => {
        const next = { ...prev };
        delete next[sid];
        return next;
      });
      await loadSidebar();
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleOpenNativeFor = async (sid: string, mode: "terminal" | "desktop") => {
    try {
      await api.openNativeSession(sid, mode);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleQuickModelSelectFor = async (sid: string, modelId: string) => {
    try {
      await api.patchSession(sid, { model: modelId });
      await loadSidebar();
      await loadSessionContext(sid);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleQuickEffortSelectFor = async (sid: string, effortLevel: string) => {
    try {
      await api.patchSession(sid, { effort: effortLevel });
      await loadSidebar();
      await loadSessionContext(sid);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleSubmitOrQueueFor = (sid: string) => {
    const meta = boundSessionByIdRef.current.get(sid);
    if (!meta) return;
    const text = (draftsBySession[sid] || "").trim();
    const atts = attachmentsBySession[sid] || [];
    if (!text && atts.length === 0) return;
    if (meta.desired_state === "stopped") {
      setSessionError(sid, "Session is paused. Click Resume first.");
      return;
    }
    setDraftsBySession((prev) => ({ ...prev, [sid]: "" }));
    setAttachmentsBySession((prev) => ({ ...prev, [sid]: [] }));
    if (streamingRef.current[sid]) {
      const updated = [...(queuesRef.current[sid] || []), { text, attachments: atts }];
      queuesRef.current[sid] = updated;
      setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
      return;
    }
    void runTurnForSession(sid, text, atts);
  };

  const handleSendMacroNowFor = (sid: string, macroText: string) => {
    const meta = boundSessionByIdRef.current.get(sid);
    const text = macroText.trim();
    if (!meta || !text) return;
    if (meta.desired_state === "stopped") {
      setSessionError(sid, "Session is paused. Click Resume first.");
      return;
    }
    if (streamingRef.current[sid]) {
      const updated = [...(queuesRef.current[sid] || []), { text, attachments: [] }];
      queuesRef.current[sid] = updated;
      setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
      return;
    }
    void runTurnForSession(sid, text, []);
  };

  const restoreItemsToComposer = (sid: string, items: QueuedTurn[]) => {
    const texts = items.map((it) => it.text.trim()).filter(Boolean);
    const mergedText = texts.join("\n\n");
    const mergedAtts = items.flatMap((it) => it.attachments || []);
    if (mergedText) {
      setDraftsBySession((prev) => {
        const existing = (prev[sid] || "").trim();
        const combined = existing ? `${existing}\n\n${mergedText}` : mergedText;
        return { ...prev, [sid]: combined };
      });
    }
    if (mergedAtts.length > 0) {
      setAttachmentsBySession((prev) => ({
        ...prev,
        [sid]: [...(prev[sid] || []), ...mergedAtts],
      }));
    }
  };

  const cancelQueuedItemFor = (sid: string, index: number) => {
    const current = queuesRef.current[sid] || [];
    const target = current[index];
    const updated = current.filter((_, i) => i !== index);
    queuesRef.current[sid] = updated;
    setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
    if (target) restoreItemsToComposer(sid, [target]);
  };

  const cancelAllQueuedFor = (sid: string) => {
    const current = queuesRef.current[sid] || [];
    if (current.length === 0) return;
    queuesRef.current[sid] = [];
    setQueuesBySession((prev) => ({ ...prev, [sid]: [] }));
    restoreItemsToComposer(sid, current);
  };

  const executeSteer = async (sid: string, text: string, atts: AttachmentItem[]) => {
    if (!text && atts.length === 0) return;
    const sessionMeta = boundSessionByIdRef.current.get(sid);
    if (sessionMeta?.desired_state === "stopped") {
      setSessionError(sid, "Session is paused. Click Resume first.");
      return;
    }
    if (!streamingRef.current[sid]) {
      void runTurnForSession(sid, text, atts);
      return;
    }
    stoppedManuallyRef.current[sid] = true;
    abortsRef.current[sid]?.abort();
    setTurnsBySession((prev) => {
      const list = [...(prev[sid] || [])];
      const last = list[list.length - 1];
      if (last && last.role === "assistant" && last.streaming) {
        list[list.length - 1] = {
          ...last,
          text: last.text ? `${last.text}\n\n_(steered)_` : "_(interrupted by steer)_",
          streaming: false,
        };
      }
      return { ...prev, [sid]: list };
    });
    try {
      await api.interruptSession(sid);
      streamingRef.current[sid] = false;
      setStreamingBySession((prev) => ({ ...prev, [sid]: false }));
      void runTurnForSession(sid, text, atts);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleSteerAllQueuedFor = async (sid: string) => {
    const current = queuesRef.current[sid] || [];
    if (current.length === 0) return;
    queuesRef.current[sid] = [];
    setQueuesBySession((prev) => ({ ...prev, [sid]: [] }));
    const mergedText = current
      .map((it) => it.text.trim())
      .filter(Boolean)
      .join("\n\n");
    const mergedAtts = current.flatMap((it) => it.attachments || []);
    await executeSteer(sid, mergedText, mergedAtts);
  };

  const handleSteerFor = async (sid: string) => {
    const text = (draftsBySession[sid] || "").trim();
    const atts = attachmentsBySession[sid] || [];
    if (!text && atts.length === 0) {
      if ((queuesRef.current[sid] || []).length > 0) {
        await handleSteerAllQueuedFor(sid);
      }
      return;
    }
    setDraftsBySession((prev) => ({ ...prev, [sid]: "" }));
    setAttachmentsBySession((prev) => ({ ...prev, [sid]: [] }));
    await executeSteer(sid, text, atts);
  };

  const handleSteerQueuedItemFor = async (sid: string, index: number) => {
    const current = queuesRef.current[sid] || [];
    const target = current[index];
    if (!target) return;
    const updated = current.filter((_, i) => i !== index);
    queuesRef.current[sid] = updated;
    setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
    await executeSteer(sid, target.text, target.attachments);
  };

  const togglePinTurnFor = async (sid: string, key: string, turn: TranscriptTurn) => {
    if (!turn.text) return;
    const existing = (pinsBySession[sid] || []).find((p) => p.turn_key === key);
    try {
      if (existing) {
        await api.deletePin(sid, existing.pin_id);
      } else {
        await api.createPin(sid, {
          turn_key: key,
          role: turn.role,
          excerpt: turn.text.replace(/\s+/g, " ").trim().slice(0, 180),
          full_text: turn.text,
        });
      }
      await loadPins(sid);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const deletePinFor = async (sid: string, pinId: string) => {
    await api.deletePin(sid, pinId).catch(() => {});
    await loadPins(sid);
  };

  const handleClaudeLogin = async () => {
    try {
      const res = await api.claudeAuthLogin();
      setClaudeLoginMsg(
        res.message || "Opened PowerShell to run `claude auth login`. Complete sign-in, then click Recheck."
      );
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  };

  // Relay & Right-sidebar jump commands
  const lastRelayIdRef = useRef<number>(0);
  useEffect(() => {
    if (!pendingRelay || pendingRelay.id === lastRelayIdRef.current) return;
    lastRelayIdRef.current = pendingRelay.id;
    const { sessionId, prompt: relayText } = pendingRelay;
    setSelectedId(sessionId);
    onRelayHandled?.();
    if (streamingRef.current[sessionId]) {
      const updated = [...(queuesRef.current[sessionId] || []), { text: relayText, attachments: [] }];
      queuesRef.current[sessionId] = updated;
      setQueuesBySession((prev) => ({ ...prev, [sessionId]: updated }));
    } else {
      void runTurnForSession(sessionId, relayText, []);
    }
  }, [pendingRelay, onRelayHandled, runTurnForSession]);

  const lastMenuCmdIdRef = useRef<number>(0);
  useEffect(() => {
    if (!menuCommand || menuCommand.id === lastMenuCmdIdRef.current) return;
    lastMenuCmdIdRef.current = menuCommand.id;
    onMenuCommandHandled?.();
    if (menuCommand.type === "focus-session" && menuCommand.sessionId) {
      setSelectedId(menuCommand.sessionId);
    }
  }, [menuCommand, onMenuCommandHandled]);

  // Modal helpers
  const openNewSessionModal = (defaultRuntime: RuntimeKind = "agy") => {
    setNewSessRuntime(defaultRuntime);
    setNewSessLabel("");
    const hasUnsorted = groups.some((g) => g.group_id === "unsorted");
    setNewSessGroupId(hasUnsorted ? "unsorted" : groups[0]?.group_id || "default");
    setNewSessModel(
      defaultRuntime === "claude" ? modelsCatalog?.claude.families?.[0]?.id || "claude-opus-5-6" : ""
    );
    setNewSessEffort("");
    setNewSessCwd(selectedSession?.cwd || "C:\\Users\\Mark\\Desktop\\MyRepos\\agent_systems");
    setNewSessAgentId("");
    setNewSessFirstPrompt("");
    setShowNewSessionModal(true);
  };

  const handleCreateNewSession = async () => {
    if (newSessCreating) return;
    setNewSessCreating(true);
    try {
      const res = await api.bindSession({
        runtime: newSessRuntime,
        group_id: newSessGroupId || "unsorted",
        label: newSessLabel.trim(),
        cwd: newSessCwd.trim(),
        agent_id: newSessAgentId.trim(),
        model: newSessModel.trim(),
        effort: newSessEffort.trim(),
        spawn_new: true,
      });
      const createdId = res.session.session_id;
      const firstPrompt = newSessFirstPrompt.trim();
      setShowNewSessionModal(false);
      await loadSidebar();
      setSelectedId(createdId);
      setTurnsBySession((prev) => ({ ...prev, [createdId]: [] }));
      if (firstPrompt) {
        void runTurnForSession(createdId, firstPrompt, []);
      }
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewSessCreating(false);
    }
  };

  const openBindModal = async () => {
    setShowBindModal(true);
    setBindSessionId("");
    setBindSelectedKeys([]);
    setBindLabel("");
    setBindCwd("");
    setBindAgentId("");
    setBindSpawnNew(false);
    setDiscoverRuntimeFilter("all");
    setDiscoverFilter("");
    const hasUnsorted = groups.some((g) => g.group_id === "unsorted");
    setBindGroupId(hasUnsorted ? "unsorted" : groups[0]?.group_id || "default");
    try {
      const res = await api.discoverSessions(100);
      setDiscovered(res.sessions);
    } catch {
      setDiscovered([]);
    }
  };

  const bindSelectedSet = useMemo(() => new Set(bindSelectedKeys), [bindSelectedKeys]);

  const discoveredByKey = useMemo(() => {
    const m = new Map<string, DiscoveredSession>();
    for (const item of discovered) {
      m.set(`${item.runtime}:${item.session_id}`, item);
    }
    return m;
  }, [discovered]);

  const toggleDiscoverSelection = (d: DiscoveredSession) => {
    const key = `${d.runtime}:${d.session_id}`;
    setBindSelectedKeys((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      if (next.length === 1) {
        const only = discoveredByKey.get(next[0]);
        if (only) {
          setBindSessionId(only.session_id);
          setBindRuntime(only.runtime);
          setBindLabel(only.title.slice(0, 48));
          setBindCwd(only.cwd);
          setBindSpawnNew(false);
        }
      } else if (next.length === 0) {
        setBindSessionId("");
        setBindLabel("");
        setBindCwd("");
      }
      return next;
    });
  };

  const handleBindSubmit = async () => {
    if (bindSubmitting) return;
    if (bindTab === "discover") {
      const picked = discovered.filter((d) =>
        bindSelectedSet.has(`${d.runtime}:${d.session_id}`)
      );
      if (picked.length === 0) {
        setGlobalError("Select at least one discovered session to bind.");
        return;
      }
      setBindSubmitting(true);
      try {
        const targetGroup = bindGroupId || "default";
        const results = await Promise.all(
          picked.map((d) =>
            api.bindSession({
              session_id: d.session_id,
              runtime: d.runtime,
              group_id: targetGroup,
              label: picked.length === 1 ? bindLabel.trim() || d.title.slice(0, 48) : d.title.slice(0, 48),
              cwd: picked.length === 1 ? bindCwd.trim() || d.cwd : d.cwd,
              agent_id: picked.length === 1 ? bindAgentId.trim() : "",
              spawn_new: false,
            })
          )
        );
        setShowBindModal(false);
        setBindSelectedKeys([]);
        await loadSidebar();
        if (results[0]?.session?.session_id) {
          setSelectedId(results[0].session.session_id);
        }
      } catch (e) {
        setGlobalError(e instanceof Error ? e.message : String(e));
      } finally {
        setBindSubmitting(false);
      }
      return;
    }

    if (!bindSpawnNew && !bindSessionId.trim()) {
      setGlobalError("Paste a known session ID or select Spawn new.");
      return;
    }
    setBindSubmitting(true);
    try {
      const res = await api.bindSession({
        session_id: bindSpawnNew ? "" : bindSessionId.trim(),
        runtime: bindRuntime,
        group_id: bindGroupId || "default",
        label: bindLabel.trim(),
        cwd: bindCwd.trim(),
        agent_id: bindAgentId.trim(),
        spawn_new: bindSpawnNew,
      });
      setShowBindModal(false);
      await loadSidebar();
      setSelectedId(res.session.session_id);
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBindSubmitting(false);
    }
  };

  const handleCreateGroup = async () => {
    if (!newGroupName.trim()) return;
    try {
      await api.createGroup(newGroupName.trim(), newGroupColor);
      setNewGroupName("");
      setShowGroupModal(false);
      await loadSidebar();
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteGroup = async (groupId: string) => {
    try {
      await api.deleteGroup(groupId);
      await loadSidebar();
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSendBroadcast = () => {
    if (!broadcastGroup || !broadcastPrompt.trim()) return;
    const text = broadcastPrompt.trim();
    const targets = sessions.filter(
      (s) => s.group_id === broadcastGroup.group_id && s.desired_state !== "stopped"
    );
    setBroadcastGroup(null);
    setBroadcastPrompt("");
    if (targets.length === 0) {
      setGlobalError(`No running sessions in group "${broadcastGroup.name}".`);
      return;
    }
    setSelectedId(targets[0].session_id);
    for (const s of targets) {
      const sid = s.session_id;
      if (streamingRef.current[sid]) {
        const updated = [...(queuesRef.current[sid] || []), { text, attachments: [] }];
        queuesRef.current[sid] = updated;
        setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
      } else {
        void runTurnForSession(sid, text, []);
      }
    }
  };

  const openSessionSettings = (s: BoundSession) => {
    setEditingSession(s);
    setEditLabel(s.label || "");
    setEditCwd(s.cwd || "");
    setEditAgentId(s.agent_id || "");
    setEditModel(s.model || "");
    setEditEffort(s.effort || "");
  };

  const handleSaveSessionSettings = async () => {
    if (!editingSession || editSaving) return;
    setEditSaving(true);
    try {
      await api.patchSession(editingSession.session_id, {
        label: editLabel.trim(),
        cwd: editCwd.trim(),
        agent_id: editAgentId.trim(),
        model: editModel.trim(),
        effort: editEffort.trim(),
      });
      setEditingSession(null);
      await loadSidebar();
      await loadSessionContext(editingSession.session_id);
    } catch (e) {
      setSessionError(editingSession.session_id, e instanceof Error ? e.message : String(e));
    } finally {
      setEditSaving(false);
    }
  };

  const handleDropOnGroup = async (targetGroupId: string) => {
    if (draggingGroupId) {
      const fromId = draggingGroupId;
      setDraggingGroupId("");
      setDropGroupId("");
      if (fromId === targetGroupId) return;
      const base = orderedGroups.map((g) => g.group_id);
      const fromIdx = base.indexOf(fromId);
      const toIdx = base.indexOf(targetGroupId);
      if (fromIdx >= 0 && toIdx >= 0) {
        base.splice(fromIdx, 1);
        base.splice(toIdx, 0, fromId);
        setGroupOrderIds(base);
      }
      return;
    }

    const sid = draggingSessionId;
    setDraggingSessionId("");
    setDropGroupId("");
    if (!sid) return;
    const targetSession = boundSessionById.get(sid);
    if (!targetSession || targetSession.group_id === targetGroupId) return;
    try {
      await api.patchSession(sid, { group_id: targetGroupId });
      await loadSidebar();
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSplitGroup = (groupId: string) => {
    const members = sessionsByGroup.get(groupId) || [];
    if (members.length < 2) return;
    setSelectedId(members[0].session_id);
    setSplitSessionId(members[1].session_id);
  };

  const groupNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of groups) m.set(g.group_id, g.name);
    return m;
  }, [groups]);

  const discoveredCounts = useMemo(() => {
    let claude = 0;
    let agy = 0;
    let bound = 0;
    for (const d of discovered) {
      const isBound = boundSessionById.has(d.session_id);
      if (isBound) bound++;
      if (hideBoundDiscovered && isBound) continue;
      if (d.runtime === "claude") claude++;
      else if (d.runtime === "agy") agy++;
    }
    return { all: claude + agy, claude, agy, bound };
  }, [discovered, boundSessionById, hideBoundDiscovered]);

  const filteredDiscovered = useMemo(() => {
    const q = discoverFilter.trim().toLowerCase();
    return discovered.filter((d) => {
      if (hideBoundDiscovered && boundSessionById.has(d.session_id)) {
        return false;
      }
      if (discoverRuntimeFilter !== "all" && d.runtime !== discoverRuntimeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        d.session_id.toLowerCase().includes(q) ||
        d.title.toLowerCase().includes(q) ||
        d.cwd.toLowerCase().includes(q) ||
        d.runtime.includes(q)
      );
    });
  }, [discovered, discoverFilter, discoverRuntimeFilter, hideBoundDiscovered, boundSessionById]);

  const renderChatPane = (session: BoundSession, isSplitPane: boolean) => {
    const sid = session.session_id;
    return (
      <SessionChatPane
        key={isSplitPane ? `split:${sid}` : `primary:${sid}`}
        session={session}
        isSplitPane={isSplitPane}
        allSessions={sessions}
        orderedGroups={orderedGroups}
        otherSessionId={isSplitPane ? selectedId : splitSessionId}
        splitOpen={Boolean(splitSession)}
        notesGroupId={notesGroupId}
        turns={turnsBySession[sid] || EMPTY_TURNS}
        ignoredOlderCount={ignoredOlderBySession[sid] || 0}
        isStreaming={Boolean(streamingBySession[sid])}
        isLoading={Boolean(loadingBySession[sid])}
        error={(errorsBySession[sid] || "") || (!isSplitPane ? globalError : "")}
        queuedMessages={queuesBySession[sid] || EMPTY_QUEUE}
        draft={draftsBySession[sid] || ""}
        pendingAttachments={attachmentsBySession[sid] || EMPTY_ATTACHMENTS}
        pins={pinsBySession[sid] || EMPTY_PINS}
        contextInfo={contextBySession[sid]}
        modelsCatalog={modelsCatalog}
        claudeAuth={claudeAuth}
        claudeLoginMsg={claudeLoginMsg}
        chatSettings={chatSettings}
        billingMode={providerBilling[session.runtime]}
        refreshTick={refreshTick}
        nowMs={nowMs}
        onDraftChange={(val) => setDraftsBySession((prev) => ({ ...prev, [sid]: val }))}
        onAttachmentsChange={(updater) =>
          setAttachmentsBySession((prev) => ({ ...prev, [sid]: updater(prev[sid] || []) }))
        }
        onSubmitOrQueue={() => handleSubmitOrQueueFor(sid)}
        onSendMacroNow={(txt) => handleSendMacroNowFor(sid, txt)}
        onSteer={() => void handleSteerFor(sid)}
        onSteerQueuedItem={(idx) => void handleSteerQueuedItemFor(sid, idx)}
        onSteerAllQueued={() => void handleSteerAllQueuedFor(sid)}
        onCancelQueuedItem={(idx) => cancelQueuedItemFor(sid, idx)}
        onCancelAllQueued={() => cancelAllQueuedFor(sid)}
        onStart={() => void handleStartFor(sid)}
        onStop={() => void handleStopFor(sid)}
        onInterrupt={() => void handleInterruptFor(sid)}
        onMoveGroup={(gid) => void handleMoveGroupFor(sid, gid)}
        onRename={(next) => handleRenameFor(sid, next)}
        onUnbind={() => void handleUnbindFor(sid)}
        onOpenSettings={() => openSessionSettings(session)}
        onOpenNative={(mode) => void handleOpenNativeFor(sid, mode)}
        onReloadTranscript={() => void loadTranscript(sid)}
        onRefreshContext={() => void loadSessionContext(sid)}
        onQuickModelSelect={(m) => handleQuickModelSelectFor(sid, m)}
        onQuickEffortSelect={(eff) => handleQuickEffortSelectFor(sid, eff)}
        onTogglePin={(k, t) => togglePinTurnFor(sid, k, t)}
        onDeletePin={(pid) => deletePinFor(sid, pid)}
        onToggleSplit={
          !isSplitPane
            ? () => {
                if (splitSession) {
                  setSplitSessionId("");
                } else {
                  const other = sessions.find((s) => s.session_id !== sid);
                  if (other) setSplitSessionId(other.session_id);
                }
              }
            : undefined
        }
        onChangeSplitSession={isSplitPane ? (nextId) => setSplitSessionId(nextId) : undefined}
        onCloseSplit={isSplitPane ? () => setSplitSessionId("") : undefined}
        onToggleNotes={() => {
          const targetGid = session.group_id || "default";
          setNotesGroupId((cur) => (cur === targetGid ? "" : targetGid));
        }}
        onUpdateChatSettings={onChatSettingsChange}
        onClaudeLogin={() => void handleClaudeLogin()}
        onRecheckClaudeAuth={() => void checkClaudeAuth(true)}
        onSetError={(msg) => setSessionError(sid, msg)}
      />
    );
  };

  return (
    <div className="workspace">
      {/* Inner Left Sidebar: Collapsible & Sortable Session Groups */}
      {innerSidebarOpen ? (
        <aside
          className={`sidebar ${resizingSidebar ? "resizing" : ""}`}
          style={{ width: sidebarWidth }}
        >
          <div
            className="sidebar-resize-handle"
            onMouseDown={startResizeSidebar}
            title="Drag to resize session sidebar"
          />
          <div className="sidebar-header">
            <span className="sidebar-title">Session Groups</span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => setShowGroupModal(true)}
                title="New Group"
              >
                <FolderPlus size={14} />
              </button>
              <button
                className="btn btn-sm"
                onClick={openBindModal}
                title="Bind an existing local Claude or Antigravity session ID"
              >
                <Link2 size={12} />
                Bind
              </button>
              <button
                className="btn btn-sm btn-primary"
                onClick={() => openNewSessionModal("agy")}
                title="Create a brand-new named Antigravity or Claude Code session (1M max)"
              >
                <Plus size={13} />
                New
              </button>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => setInnerSidebarOpen(false)}
                title="Collapse session list"
              >
                <ChevronLeft size={14} />
              </button>
            </div>
          </div>

          <div className="inner-sort-bar">
            <span className="inner-sort-label">Sort</span>
            <div className="inner-sort-pills">
              {(
                [
                  ["recent", "Recent"],
                  ["alpha", "A–Z"],
                  ["runtime", "Runtime"],
                ] as Array<[SessionSortMode, string]>
              ).map(([mode, lbl]) => (
                <button
                  key={mode}
                  className={`inner-sort-pill ${sessionSort === mode ? "active" : ""}`}
                  onClick={() => setSessionSort(mode)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="sidebar-body">
            {orderedGroups.map((g) => {
              const members = sessionsByGroup.get(g.group_id) || [];
              const isCollapsed = Boolean(collapsed[g.group_id]);
              const isDropTarget = dropGroupId === g.group_id;
              return (
                <div
                  className={`group-section ${isDropTarget ? "drop-target" : ""}`}
                  key={g.group_id}
                  onDragOver={(e) => {
                    if (!draggingSessionId && !draggingGroupId) return;
                    e.preventDefault();
                    setDropGroupId(g.group_id);
                  }}
                  onDragLeave={() => {
                    if (dropGroupId === g.group_id) setDropGroupId("");
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    void handleDropOnGroup(g.group_id);
                  }}
                >
                  <div
                    className="group-header"
                    draggable
                    onDragStart={() => setDraggingGroupId(g.group_id)}
                    onDragEnd={() => {
                      setDraggingGroupId("");
                      setDropGroupId("");
                    }}
                    title="Click to fold · drag to reorder groups"
                    onClick={() =>
                      setCollapsed((prev) => ({ ...prev, [g.group_id]: !prev[g.group_id] }))
                    }
                  >
                    <div className="group-header-left">
                      {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                      {g.group_id === "unsorted" ? (
                        <Inbox size={12} style={{ color: g.color, flexShrink: 0 }} />
                      ) : (
                        <span className="group-color" style={{ background: g.color }} />
                      )}
                      <span>{g.name}</span>
                      <span className="group-count">{members.length}</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                      <button
                        className={`btn btn-ghost btn-icon ${notesGroupId === g.group_id ? "active" : ""}`}
                        title={`Open Group Notes for ${g.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setNotesGroupId((cur) => (cur === g.group_id ? "" : g.group_id));
                        }}
                      >
                        <NotebookPen size={12} />
                      </button>
                      {members.length >= 2 && (
                        <button
                          className="btn btn-ghost btn-icon"
                          title={`Open first 2 sessions in ${g.name} side-by-side`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSplitGroup(g.group_id);
                          }}
                        >
                          <Columns2 size={12} />
                        </button>
                      )}
                      {members.length > 0 && (
                        <button
                          className="btn btn-ghost btn-icon"
                          title={`Broadcast prompt to all ${members.length} session(s) in ${g.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setBroadcastGroup(g);
                            setBroadcastPrompt("");
                          }}
                        >
                          <Megaphone size={12} />
                        </button>
                      )}
                      {g.group_id !== "default" && g.group_id !== "unsorted" && (
                        <button
                          className="btn btn-ghost btn-icon"
                          title="Delete group"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteGroup(g.group_id);
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {!isCollapsed &&
                    members.map((s) => {
                      const sBusy = Boolean(streamingBySession[s.session_id] || s.busy);
                      const qLen = (queuesBySession[s.session_id] || []).length;
                      const isInSplit = splitSessionId === s.session_id;
                      return (
                        <div
                          key={s.session_id}
                          draggable
                          onDragStart={(e) => {
                            e.stopPropagation();
                            setDraggingSessionId(s.session_id);
                          }}
                          onDragEnd={() => {
                            setDraggingSessionId("");
                            setDropGroupId("");
                          }}
                          className={`session-item ${s.session_id === selectedId ? "selected" : ""}`}
                          onClick={() => setSelectedId(s.session_id)}
                        >
                          <div className="session-item-top">
                            <span className="session-name">
                              {s.label || s.discovered_title || s.session_id.slice(0, 12)}
                            </span>
                            <div className="session-hover-actions">
                              {s.session_id !== selectedId && (
                                <button
                                  className="btn btn-ghost btn-icon session-hover-btn"
                                  style={{ padding: 2 }}
                                  title={
                                    isInSplit
                                      ? "Close split pane"
                                      : "Open side-by-side in Split View"
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSplitSessionId(isInSplit ? "" : s.session_id);
                                  }}
                                >
                                  <Columns2 size={11} />
                                </button>
                              )}
                              {g.group_id !== "unsorted" && (
                                <button
                                  className="btn btn-ghost btn-icon session-hover-btn"
                                  style={{ padding: 2 }}
                                  title={`Remove from "${g.name}" (move to Unsorted Chats)`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleMoveGroupFor(s.session_id, "unsorted");
                                  }}
                                >
                                  <FolderMinus size={11} />
                                </button>
                              )}
                              <button
                                className="btn btn-ghost btn-icon session-hover-btn session-unbind-btn"
                                style={{ padding: 2 }}
                                title="Unbind / remove chat from AgentWatch (keeps disk transcript)"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleUnbindFor(s.session_id);
                                }}
                              >
                                <X size={11} />
                              </button>
                              <span
                                className={`dot ${
                                  sBusy ? "pulse" : s.desired_state === "stopped" ? "err" : "ok"
                                }`}
                                title={sBusy ? "Running turn" : s.desired_state === "stopped" ? "Paused" : "Active"}
                              />
                            </div>
                          </div>
                          <div className="session-meta">
                            <span className={`badge badge-${s.runtime}`}>{s.runtime}</span>
                            <span>{s.session_id.slice(0, 8)}</span>
                            {isInSplit && <span className="badge badge-room">split</span>}
                            {qLen > 0 && <span className="badge badge-state-busy">+{qLen} q</span>}
                          </div>
                        </div>
                      );
                    })}
                </div>
              );
            })}

            {ungrouped.length > 0 && (
              <div className="group-section">
                <div className="group-header">
                  <div className="group-header-left">
                    <span>Ungrouped</span>
                    <span className="group-count">{ungrouped.length}</span>
                  </div>
                </div>
                {ungrouped.map((s) => {
                  const sBusy = Boolean(streamingBySession[s.session_id] || s.busy);
                  return (
                    <div
                      key={s.session_id}
                      draggable
                      onDragStart={() => setDraggingSessionId(s.session_id)}
                      onDragEnd={() => {
                        setDraggingSessionId("");
                        setDropGroupId("");
                      }}
                      className={`session-item ${s.session_id === selectedId ? "selected" : ""}`}
                      onClick={() => setSelectedId(s.session_id)}
                    >
                      <div className="session-item-top">
                        <span className="session-name">{s.label || s.session_id.slice(0, 12)}</span>
                        <div className="session-hover-actions">
                          <button
                            className="btn btn-ghost btn-icon session-hover-btn session-unbind-btn"
                            style={{ padding: 2 }}
                            title="Unbind / remove chat from AgentWatch (keeps disk transcript)"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleUnbindFor(s.session_id);
                            }}
                          >
                            <X size={11} />
                          </button>
                          <span
                            className={`dot ${
                              sBusy ? "pulse" : s.desired_state === "stopped" ? "err" : "ok"
                            }`}
                          />
                        </div>
                      </div>
                      <div className="session-meta">
                        <span className={`badge badge-${s.runtime}`}>{s.runtime}</span>
                        <span>{s.session_id.slice(0, 8)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {sessions.length === 0 && (
              <div style={{ padding: "18px 10px", fontSize: 12.5, color: "var(--text-muted)" }}>
                No sessions bound yet. Click <strong>New</strong> or <strong>Bind</strong> to get
                started.
              </div>
            )}
          </div>
        </aside>
      ) : (
        <aside className="inner-rail-collapsed" aria-label="Session groups (collapsed)">
          <button
            className="rail-icon-btn"
            onClick={() => setInnerSidebarOpen(true)}
            title="Expand Session Groups"
          >
            <ChevronRight size={15} />
          </button>
          <button
            className="rail-icon-btn"
            onClick={() => openNewSessionModal("agy")}
            title="New Session (Antigravity or Claude Code)"
          >
            <Plus size={15} />
          </button>
          <button
            className="rail-icon-btn"
            onClick={openBindModal}
            title="Bind Existing Session ID"
          >
            <Link2 size={14} />
          </button>
          <button
            className="rail-icon-btn"
            onClick={() => setShowGroupModal(true)}
            title="New Group"
          >
            <FolderPlus size={14} />
          </button>
          <button
            className={`rail-icon-btn ${notesGroupId ? "active" : ""}`}
            onClick={() =>
              setNotesGroupId((cur) =>
                cur ? "" : selectedSession?.group_id || orderedGroups[0]?.group_id || "default"
              )
            }
            title="Toggle Group Notes"
          >
            <NotebookPen size={14} />
          </button>

          <div className="rail-sep" />

          <div className="rail-icons-stack">
            {sortedAllSessions.map((s) => {
              const sBusy = Boolean(streamingBySession[s.session_id] || s.busy);
              const initial =
                (s.label || s.discovered_title || s.runtime).trim()[0]?.toUpperCase() || "S";
              return (
                <button
                  key={s.session_id}
                  className={`rail-icon-btn inner-session-chip rt-${s.runtime} ${
                    s.session_id === selectedId ? "active" : ""
                  }`}
                  onClick={() => setSelectedId(s.session_id)}
                  title={`${s.label || s.session_id} (${s.runtime})`}
                >
                  <span style={{ fontWeight: 700, fontSize: 12 }}>{initial}</span>
                  <span
                    className={`rail-mini-dot ${
                      sBusy ? "warn" : s.desired_state === "stopped" ? "err" : "ok"
                    }`}
                  />
                </button>
              );
            })}
          </div>
        </aside>
      )}

      {/* Main Chat Pane + Optional Equal-Feature Split View + Group Scratchpad */}
      <div className="workspace-panes">
        {splitSession ? (
          <div
            ref={splitContainerRef}
            className={`split-panes-grid ${resizingSplit ? "resizing" : ""}`}
          >
            <div className="split-pane-slot" style={{ flex: `0 0 ${splitLeftPct}%` }}>
              {selectedSession ? (
                renderChatPane(selectedSession, false)
              ) : (
                <main className="main-pane" />
              )}
            </div>
            <div
              className="split-pane-divider"
              onMouseDown={startResizeSplit}
              onDoubleClick={() => setSplitLeftPct(50)}
              title="Drag to resize split panes (double-click to reset 50/50)"
            />
            <div className="split-pane-slot" style={{ flex: "1 1 0%" }}>
              {renderChatPane(splitSession, true)}
            </div>
          </div>
        ) : (
          <div className="workspace-panes">
            {selectedSession ? (
              renderChatPane(selectedSession, false)
            ) : (
              <main className="main-pane">
                <div className="empty-state">
                  <h3>AgentWatch</h3>
                  <p>
                    Start a brand-new Antigravity or Claude Code chat (lands in Unsorted Chats ready
                    to drag into any group), or bind an existing session ID.
                  </p>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="btn btn-primary" onClick={() => openNewSessionModal("agy")}>
                      <Plus size={14} />
                      New Session
                    </button>
                    <button className="btn" onClick={openBindModal}>
                      <Link2 size={14} />
                      Bind Existing ID
                    </button>
                  </div>
                </div>
              </main>
            )}
          </div>
        )}

        {notesGroup && (
          <GroupScratchpad
            group={notesGroup}
            refreshTick={refreshTick}
            onClose={() => setNotesGroupId("")}
          />
        )}
      </div>

      {/* Create New Session Modal */}
      {showNewSessionModal &&
        (() => {
          const runtimeCatalog =
            newSessRuntime === "claude" ? modelsCatalog?.claude : modelsCatalog?.agy;
          const familyList = runtimeCatalog?.families || [];
          const selectedFamily = familyList.find(
            (f) => f.id === newSessModel || newSessModel.startsWith(`${f.id}-`)
          );
          const effortList =
            selectedFamily && selectedFamily.efforts.length > 0
              ? selectedFamily.efforts
              : runtimeCatalog?.efforts || ["low", "medium", "high", "xhigh", "max"];
          return (
            <div className="modal-backdrop" onClick={() => setShowNewSessionModal(false)}>
              <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Sparkles size={15} style={{ color: "var(--accent)" }} />
                    <h3>Create New Session</h3>
                    <span className="badge badge-state-running">1M MAX</span>
                  </div>
                  <button
                    className="btn btn-ghost btn-icon"
                    onClick={() => setShowNewSessionModal(false)}
                  >
                    <X size={16} />
                  </button>
                </div>
                <div className="modal-body">
                  <div className="field">
                    <label>Target Agent Type</label>
                    <div className="runtime-picker-grid">
                      <button
                        type="button"
                        className={`runtime-pick-card ${newSessRuntime === "agy" ? "active" : ""}`}
                        onClick={() => {
                          setNewSessRuntime("agy");
                          setNewSessModel("");
                          setNewSessEffort("");
                        }}
                      >
                        <div className="runtime-pick-top">
                          <span className="badge badge-agy">AGY</span>
                          <strong>Antigravity</strong>
                        </div>
                        <span className="runtime-pick-sub">
                          Gemini Neon / Helium / Carbon / Claude · 1M context
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`runtime-pick-card ${newSessRuntime === "claude" ? "active" : ""}`}
                        onClick={() => {
                          setNewSessRuntime("claude");
                          setNewSessModel(modelsCatalog?.claude.families?.[0]?.id || "claude-opus-5-6");
                          setNewSessEffort("");
                        }}
                      >
                        <div className="runtime-pick-top">
                          <span className="badge badge-claude">CLAUDE</span>
                          <strong>Claude Code</strong>
                        </div>
                        <span className="runtime-pick-sub">
                          Opus 5.6 / Fable 5.2 / Sonnet 5.6 / 5.5 · 1M max context
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="field-row">
                    <div className="field">
                      <label>Session Name (optional — auto-names from 1st prompt)</label>
                      <input
                        className="input"
                        autoFocus
                        placeholder="e.g. Podman Migration, Reflex Lab"
                        value={newSessLabel}
                        onChange={(e) => setNewSessLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !newSessFirstPrompt.trim()) {
                            e.preventDefault();
                            void handleCreateNewSession();
                          }
                        }}
                      />
                    </div>
                    <div className="field">
                      <label>Starting Group (drag anywhere later)</label>
                      <select
                        className="select"
                        value={newSessGroupId}
                        onChange={(e) => setNewSessGroupId(e.target.value)}
                      >
                        {orderedGroups.map((g) => (
                          <option key={g.group_id} value={g.group_id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="field-row">
                    <div className="field">
                      <label>Model (1M Max Context Enforced)</label>
                      <select
                        className="select"
                        value={newSessModel}
                        onChange={(e) => setNewSessModel(e.target.value)}
                      >
                        <option value="">
                          {newSessRuntime === "claude"
                            ? "Claude Default (1M Max)"
                            : "Antigravity Default (1M Max)"}
                        </option>
                        {(() => {
                          const mainF = familyList.filter((f) => (f.section || "main") === "main");
                          const moreF = familyList.filter((f) => f.section === "overflow");
                          if (moreF.length === 0) {
                            return mainF.map((f) => (
                              <option key={f.id} value={f.id}>
                                {f.provider} · {f.label}
                              </option>
                            ));
                          }
                          return (
                            <>
                              <optgroup label="Core Models">
                                {mainF.map((f) => (
                                  <option key={f.id} value={f.id}>
                                    {f.label} ({f.id})
                                  </option>
                                ))}
                              </optgroup>
                              <optgroup label="More Models (5.5 / 5 / 4.x)">
                                {moreF.map((f) => (
                                  <option key={f.id} value={f.id}>
                                    {f.label} ({f.id})
                                  </option>
                                ))}
                              </optgroup>
                            </>
                          );
                        })()}
                      </select>
                    </div>
                    <div className="field">
                      <label>Reasoning Mode</label>
                      <select
                        className="select"
                        value={newSessEffort}
                        onChange={(e) => setNewSessEffort(e.target.value)}
                      >
                        <option value="">Default</option>
                        {effortList.map((lvl) => (
                          <option key={lvl} value={lvl}>
                            {lvl.charAt(0).toUpperCase() + lvl.slice(1)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="field-row">
                    <div className="field">
                      <label>Working Directory (cwd)</label>
                      <input
                        className="input"
                        style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                        value={newSessCwd}
                        onChange={(e) => setNewSessCwd(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>NATS Agent ID (optional — auto-joins #general)</label>
                      <input
                        className="input"
                        style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                        placeholder="e.g. gemini_2, claude_infra"
                        value={newSessAgentId}
                        onChange={(e) => setNewSessAgentId(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="field">
                    <label>Opening Prompt (optional — leave blank to open empty chat)</label>
                    <textarea
                      className="input"
                      rows={3}
                      style={{ resize: "vertical", lineHeight: 1.45 }}
                      placeholder="Optional first message to send immediately upon creating..."
                      value={newSessFirstPrompt}
                      onChange={(e) => setNewSessFirstPrompt(e.target.value)}
                    />
                  </div>
                </div>
                <div className="modal-footer">
                  <button className="btn" onClick={() => setShowNewSessionModal(false)}>
                    Cancel
                  </button>
                  <button
                    className="btn btn-primary"
                    disabled={newSessCreating}
                    onClick={() => void handleCreateNewSession()}
                  >
                    <Plus size={13} />
                    {newSessCreating
                      ? "Creating..."
                      : newSessFirstPrompt.trim()
                      ? "Create & Send"
                      : "Create Session"}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

      {/* New Group Modal */}
      {showGroupModal && (
        <div className="modal-backdrop" onClick={() => setShowGroupModal(false)}>
          <div className="modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Create Session Group</h3>
              <button className="btn btn-ghost btn-icon" onClick={() => setShowGroupModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label>Group Name</label>
                <input
                  className="input"
                  autoFocus
                  placeholder="e.g. Backend Team, Research, Infra"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void handleCreateGroup()}
                />
              </div>
              <div className="field">
                <label>Accent Color</label>
                <div style={{ display: "flex", gap: 8 }}>
                  {GROUP_COLORS.map((c) => (
                    <button
                      key={c}
                      onClick={() => setNewGroupColor(c)}
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 6,
                        background: c,
                        border:
                          newGroupColor === c ? "2px solid var(--text)" : "2px solid transparent",
                        cursor: "pointer",
                      }}
                    />
                  ))}
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setShowGroupModal(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={() => void handleCreateGroup()}>
                Create Group
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bind Session Modal */}
      {showBindModal && (
        <div className="modal-backdrop" onClick={() => setShowBindModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Bind Session to Group</h3>
              <button className="btn btn-ghost btn-icon" onClick={() => setShowBindModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="mode-tabs" style={{ alignSelf: "flex-start" }}>
                <button
                  className={`mode-tab ${bindTab === "discover" ? "active" : ""}`}
                  onClick={() => {
                    setBindTab("discover");
                    setBindSpawnNew(false);
                  }}
                >
                  Discovered ({discovered.length})
                </button>
                <button
                  className={`mode-tab ${bindTab === "manual" ? "active" : ""}`}
                  onClick={() => setBindTab("manual")}
                >
                  Paste Session ID / Spawn New
                </button>
              </div>

              {bindTab === "discover" && (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div className="mode-tabs">
                      <button
                        className={`mode-tab ${discoverRuntimeFilter === "all" ? "active" : ""}`}
                        onClick={() => setDiscoverRuntimeFilter("all")}
                      >
                        All ({discoveredCounts.all})
                      </button>
                      <button
                        className={`mode-tab ${discoverRuntimeFilter === "claude" ? "active" : ""}`}
                        onClick={() => setDiscoverRuntimeFilter("claude")}
                      >
                        Claude ({discoveredCounts.claude})
                      </button>
                      <button
                        className={`mode-tab ${discoverRuntimeFilter === "agy" ? "active" : ""}`}
                        onClick={() => setDiscoverRuntimeFilter("agy")}
                      >
                        Agy ({discoveredCounts.agy})
                      </button>
                    </div>
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 180 }}
                      placeholder="Filter by session ID, title, or cwd..."
                      value={discoverFilter}
                      onChange={(e) => setDiscoverFilter(e.target.value)}
                    />
                  </div>

                  <div className="bind-toolbar-row">
                    <label className="bind-hide-toggle">
                      <input
                        type="checkbox"
                        checked={hideBoundDiscovered}
                        onChange={(e) => setHideBoundDiscovered(e.target.checked)}
                      />
                      <span>Hide already bound ({discoveredCounts.bound})</span>
                    </label>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      {filteredDiscovered.length > 0 && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() =>
                            setBindSelectedKeys(
                              filteredDiscovered.map((d) => `${d.runtime}:${d.session_id}`)
                            )
                          }
                        >
                          Select All ({filteredDiscovered.length})
                        </button>
                      )}
                      {bindSelectedKeys.length > 0 && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            setBindSelectedKeys([]);
                            setBindSessionId("");
                            setBindLabel("");
                            setBindCwd("");
                          }}
                        >
                          Clear ({bindSelectedKeys.length})
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="discovered-list">
                    {filteredDiscovered.map((d) => {
                      const key = `${d.runtime}:${d.session_id}`;
                      const isChecked = bindSelectedSet.has(key);
                      const existingBound = boundSessionById.get(d.session_id);
                      const boundGroupLabel = existingBound?.group_id
                        ? groupNameById.get(existingBound.group_id) || existingBound.group_id
                        : "Bound";
                      return (
                        <div
                          key={key}
                          className={`discovered-row discovered-row-check ${
                            isChecked ? "selected" : ""
                          }`}
                          onClick={() => toggleDiscoverSelection(d)}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => {}}
                            style={{ marginTop: 2, flexShrink: 0, pointerEvents: "none" }}
                          />
                          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                              <strong style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {d.title}
                              </strong>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                                {existingBound && (
                                  <span className="badge badge-state-running" title={`Already bound in ${boundGroupLabel}`}>
                                    Bound · {boundGroupLabel}
                                  </span>
                                )}
                                <span className={`badge badge-${d.runtime}`}>{d.runtime}</span>
                              </div>
                            </div>
                            <div
                              style={{
                                fontSize: 11,
                                fontFamily: "var(--font-mono)",
                                color: "var(--text-muted)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {d.session_id} {d.cwd ? `· ${d.cwd}` : ""}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    {filteredDiscovered.length === 0 && (
                      <div style={{ padding: 14, color: "var(--text-muted)", fontSize: 12.5 }}>
                        {hideBoundDiscovered && discoveredCounts.bound > 0
                          ? `No unbound sessions match. Uncheck "Hide already bound (${discoveredCounts.bound})" to view already-bound chats.`
                          : "No matching local sessions found."}
                      </div>
                    )}
                  </div>
                </>
              )}

              {bindTab === "manual" && (
                <>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={bindSpawnNew}
                      onChange={(e) => setBindSpawnNew(e.target.checked)}
                    />
                    Spawn a brand-new session UUID instead of binding an existing ID
                  </label>
                  {!bindSpawnNew && (
                    <div className="field">
                      <label>Known Session / Conversation ID</label>
                      <input
                        className="input"
                        style={{ fontFamily: "var(--font-mono)" }}
                        placeholder="e.g. bd8c0f3b-a9d1-4179-b100-79753bf6ec51"
                        value={bindSessionId}
                        onChange={(e) => setBindSessionId(e.target.value)}
                      />
                    </div>
                  )}
                </>
              )}

              {bindTab === "discover" && bindSelectedKeys.length > 1 ? (
                <div className="field">
                  <label>
                    Target Group for {bindSelectedKeys.length} Selected Sessions (each keeps its
                    discovered title &amp; cwd)
                  </label>
                  <select
                    className="select"
                    value={bindGroupId}
                    onChange={(e) => setBindGroupId(e.target.value)}
                  >
                    {orderedGroups.map((g) => (
                      <option key={g.group_id} value={g.group_id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <>
                  <div className="field-row">
                    <div className="field">
                      <label>Runtime</label>
                      <select
                        className="select"
                        value={bindRuntime}
                        onChange={(e) => setBindRuntime(e.target.value as RuntimeKind)}
                      >
                        <option value="claude">Claude Code (claude)</option>
                        <option value="agy">Antigravity (agy)</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>Group</label>
                      <select
                        className="select"
                        value={bindGroupId}
                        onChange={(e) => setBindGroupId(e.target.value)}
                      >
                        {orderedGroups.map((g) => (
                          <option key={g.group_id} value={g.group_id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="field-row">
                    <div className="field">
                      <label>Label</label>
                      <input
                        className="input"
                        placeholder="Friendly display name"
                        value={bindLabel}
                        onChange={(e) => setBindLabel(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>Working Directory (cwd)</label>
                      <input
                        className="input"
                        placeholder="C:\Users\Mark\Desktop\MyRepos\agent_systems"
                        value={bindCwd}
                        onChange={(e) => setBindCwd(e.target.value)}
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setShowBindModal(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                disabled={
                  bindSubmitting ||
                  (bindTab === "discover" && bindSelectedKeys.length === 0)
                }
                onClick={() => void handleBindSubmit()}
              >
                {bindSubmitting
                  ? "Binding..."
                  : bindTab === "discover" && bindSelectedKeys.length > 1
                  ? `Bind ${bindSelectedKeys.length} Sessions`
                  : "Bind Session"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Group Broadcast Modal */}
      {broadcastGroup && (
        <div className="modal-backdrop" onClick={() => setBroadcastGroup(null)}>
          <div className="modal" style={{ maxWidth: 600 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Megaphone size={15} />
                <h3>Broadcast to Group: {broadcastGroup.name}</h3>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={() => setBroadcastGroup(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                Sends in parallel to all running sessions in <strong>{broadcastGroup.name}</strong>{" "}
                (
                {
                  sessions.filter(
                    (s) => s.group_id === broadcastGroup.group_id && s.desired_state !== "stopped"
                  ).length
                }{" "}
                active):{" "}
                {sessions
                  .filter(
                    (s) => s.group_id === broadcastGroup.group_id && s.desired_state !== "stopped"
                  )
                  .map((s) => s.label || s.session_id.slice(0, 8))
                  .join(", ") || "none"}
              </div>
              <MacroBar
                refreshTick={refreshTick}
                currentDraft={broadcastPrompt}
                onInsert={(txt) =>
                  setBroadcastPrompt((prev) => (prev.trim() ? `${prev.trim()}\n\n${txt}` : txt))
                }
                onSendNow={(txt) => setBroadcastPrompt(txt)}
              />
              <div className="field">
                <label>Broadcast Prompt</label>
                <textarea
                  className="input"
                  rows={5}
                  autoFocus
                  style={{ resize: "vertical", lineHeight: 1.45 }}
                  placeholder="Type a prompt or pick a macro above to fire to every active session in this group..."
                  value={broadcastPrompt}
                  onChange={(e) => setBroadcastPrompt(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setBroadcastGroup(null)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={handleSendBroadcast}
                disabled={!broadcastPrompt.trim()}
              >
                <Megaphone size={13} />
                Broadcast Now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Per-Session Settings Modal */}
      {editingSession && (
        <div className="modal-backdrop" onClick={() => setEditingSession(null)}>
          <div className="modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <SlidersHorizontal size={15} />
                <h3>Session Settings ({editingSession.runtime})</h3>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={() => setEditingSession(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field-row">
                <div className="field">
                  <label>Display Label</label>
                  <input
                    className="input"
                    value={editLabel}
                    onChange={(e) => setEditLabel(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Linked NATS Agent Slug (optional)</label>
                  <input
                    className="input"
                    style={{ fontFamily: "var(--font-mono)" }}
                    placeholder="e.g. gemini_1, gemini_2, claude"
                    value={editAgentId}
                    onChange={(e) => setEditAgentId(e.target.value)}
                  />
                </div>
              </div>
              <div className="field">
                <label>Working Directory (cwd)</label>
                <input
                  className="input"
                  style={{ fontFamily: "var(--font-mono)" }}
                  value={editCwd}
                  onChange={(e) => setEditCwd(e.target.value)}
                />
              </div>
              <div className="field-row">
                <div className="field">
                  <label>Model Override (blank = session default)</label>
                  <input
                    className="input"
                    placeholder={
                      editingSession.runtime === "claude"
                        ? "opus[1m], sonnet[1m], haiku..."
                        : "gemini-4-neon, gemini-helium..."
                    }
                    value={editModel}
                    onChange={(e) => setEditModel(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Effort Level (blank = default)</label>
                  <select
                    className="select"
                    value={editEffort}
                    onChange={(e) => setEditEffort(e.target.value)}
                  >
                    <option value="">Default</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                    <option value="max">max</option>
                  </select>
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, paddingTop: 4 }}>
                <button
                  className="btn btn-sm"
                  onClick={() => void handleOpenNativeFor(editingSession.session_id, "terminal")}
                >
                  <ExternalLink size={12} />
                  Open in Terminal
                </button>
                {editingSession.runtime === "claude" && (
                  <button
                    className="btn btn-sm"
                    onClick={() => void handleOpenNativeFor(editingSession.session_id, "desktop")}
                  >
                    <ExternalLink size={12} />
                    Open in Claude Desktop
                  </button>
                )}
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setEditingSession(null)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void handleSaveSessionSettings()}
                disabled={editSaving}
              >
                {editSaving ? "Saving..." : "Save Settings"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
