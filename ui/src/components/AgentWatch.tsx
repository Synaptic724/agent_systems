import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent } from "react";
import {
  ArrowDown,
  Bell,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  FolderPlus,
  Gauge,
  ImagePlus,
  Inbox,
  KeyRound,
  Link2,
  ListEnd,
  Megaphone,
  MoreHorizontal,
  Navigation,
  NotebookPen,
  Pencil,
  Play,
  Plus,
  Quote,
  RefreshCw,
  Search,
  Send,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import { requestNotificationPermission, sendDesktopNotification } from "../notify";
import { GroupScratchpad } from "./GroupScratchpad";
import { MacroBar } from "./MacroBar";
import { MarkdownBody } from "./MarkdownBody";
import type { MenuCommand, RelayPayload } from "../App";
import type {
  AttachmentItem,
  BoundSession,
  ChatFontFamily,
  ChatFontSize,
  ChatSettings,
  ClaudeAuthStatus,
  DiscoveredSession,
  ModelsCatalog,
  PinnedMessage,
  RuntimeKind,
  SessionContextInfo,
  TranscriptTurn,
  TurnStats,
  UiGroup,
} from "../types";

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatBytes(b: number): string {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}

function formatTurnStats(stats?: TurnStats): string {
  if (!stats) return "";
  const parts: string[] = [];
  if (typeof stats.total_tokens === "number" && stats.total_tokens > 0) {
    parts.push(
      stats.total_tokens >= 1000
        ? `${(stats.total_tokens / 1000).toFixed(1)}k tok`
        : `${stats.total_tokens} tok`
    );
  }
  if (typeof stats.duration_seconds === "number" && stats.duration_seconds > 0) {
    parts.push(`${stats.duration_seconds.toFixed(1)}s`);
  }
  if (typeof stats.cost_usd === "number" && stats.cost_usd > 0) {
    parts.push(`$${stats.cost_usd.toFixed(stats.cost_usd < 0.01 ? 4 : 2)}`);
  }
  return parts.join(" · ");
}

function formatRelativeAge(ts?: string, nowMs = Date.now()): string {
  if (!ts) return "";
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return ts.slice(11, 19);
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function turnAgeMinutes(ts?: string, nowMs = Date.now()): number | null {
  if (!ts) return null;
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, (nowMs - ms) / 60000);
}

interface QueuedTurn {
  text: string;
  attachments: AttachmentItem[];
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read image file."));
    reader.readAsDataURL(file);
  });
}

const GROUP_COLORS = ["#d97757", "#4f86f7", "#38a169", "#b7791f", "#9b6dff", "#d53f8c"];

interface Props {
  refreshTick: number;
  chatSettings: ChatSettings;
  onChatSettingsChange: (patch: Partial<ChatSettings>) => void;
  pendingRelay?: RelayPayload | null;
  onRelayHandled?: () => void;
  menuCommand?: MenuCommand | null;
  onMenuCommandHandled?: () => void;
}

type SessionSortMode = "recent" | "alpha" | "runtime";

export function AgentWatch({
  refreshTick,
  chatSettings,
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

  // Per-session state so you can keep typing, attach screenshots, queue follow-ups, and run sessions in parallel
  const [turnsBySession, setTurnsBySession] = useState<Record<string, TranscriptTurn[]>>({});
  const [streamingBySession, setStreamingBySession] = useState<Record<string, boolean>>({});
  const [queuesBySession, setQueuesBySession] = useState<Record<string, QueuedTurn[]>>({});
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [attachmentsBySession, setAttachmentsBySession] = useState<Record<string, AttachmentItem[]>>({});
  const [uploadingImage, setUploadingImage] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [claudeAuth, setClaudeAuth] = useState<ClaudeAuthStatus | null>(null);
  const [claudeLoginMsg, setClaudeLoginMsg] = useState("");

  const [loadingBySession, setLoadingBySession] = useState<Record<string, boolean>>({});
  const [errorsBySession, setErrorsBySession] = useState<Record<string, string>>({});
  const [globalError, setGlobalError] = useState("");
  const [copiedId, setCopiedId] = useState(false);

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

  // Inline header title rename
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");

  // Group Broadcast modal
  const [broadcastGroup, setBroadcastGroup] = useState<UiGroup | null>(null);
  const [broadcastPrompt, setBroadcastPrompt] = useState("");

  // Per-session settings modal
  const [editingSession, setEditingSession] = useState<BoundSession | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editCwd, setEditCwd] = useState("");
  const [editAgentId, setEditAgentId] = useState("");
  const [editModel, setEditModel] = useState("");
  const [editEffort, setEditEffort] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  // Chat display options + bottom-bar Model / Reasoning / Context popovers
  const [composerPopover, setComposerPopover] = useState<
    "none" | "model" | "reasoning" | "context" | "options"
  >("none");
  const [modelsCatalog, setModelsCatalog] = useState<ModelsCatalog | null>(null);
  const [contextBySession, setContextBySession] = useState<Record<string, SessionContextInfo>>({});
  const [showAllOverride, setShowAllOverride] = useState(false);
  const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({});
  const [copiedTurnKey, setCopiedTurnKey] = useState<string>("");
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const nearBottomRef = useRef(true);
  const composerControlsRef = useRef<HTMLDivElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const chatSettingsRef = useRef<ChatSettings>(chatSettings);
  const sessionsRef = useRef<BoundSession[]>(sessions);

  // Inner left panel (collapsible + sortable), Split View (2-Up), Inner Group Notes, Search, Pins, Drag-and-Drop
  const [innerSidebarOpen, setInnerSidebarOpen] = useState<boolean>(() => {
    const raw = window.localStorage.getItem("agentcommand.aw_sidebar_open");
    return raw === "false" ? false : true;
  });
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
  const [draggingGroupId, setDraggingGroupId] = useState<string>("");
  const [notesGroupId, setNotesGroupId] = useState<string>("");
  const [splitSessionId, setSplitSessionId] = useState<string>("");
  const [showSearch, setShowSearch] = useState(false);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_sidebar_open", String(innerSidebarOpen));
  }, [innerSidebarOpen]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_session_sort", sessionSort);
  }, [sessionSort]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.aw_group_order", JSON.stringify(groupOrderIds));
  }, [groupOrderIds]);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [pinsBySession, setPinsBySession] = useState<Record<string, PinnedMessage[]>>({});
  const [pinsExpanded, setPinsExpanded] = useState(true);
  const [draggingSessionId, setDraggingSessionId] = useState<string>("");
  const [dropGroupId, setDropGroupId] = useState<string>("");

  useEffect(() => {
    chatSettingsRef.current = chatSettings;
  }, [chatSettings]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  // Ctrl+F opens in-chat search inside AgentWatch
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && selectedId) {
        e.preventDefault();
        setShowSearch(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 30);
      } else if (e.key === "Escape" && showSearch) {
        setShowSearch(false);
        setSearchQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId, showSearch]);

  // Refresh age ticker every 30s so relative times & age filters stay accurate
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);

  // Close header overflow menu and inline rename on outside click, Escape, or session change
  useEffect(() => {
    setShowHeaderMenu(false);
    setRenamingTitle(false);
  }, [selectedId]);

  useEffect(() => {
    if (!showHeaderMenu) return;
    const onDocClick = (e: MouseEvent) => {
      if (headerMenuRef.current && !headerMenuRef.current.contains(e.target as Node)) {
        setShowHeaderMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowHeaderMenu(false);
    };
    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [showHeaderMenu]);

  // Close any open composer popover on outside click or Escape
  useEffect(() => {
    if (composerPopover === "none") return;
    const onDocClick = (e: MouseEvent) => {
      if (composerControlsRef.current && !composerControlsRef.current.contains(e.target as Node)) {
        setComposerPopover("none");
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setComposerPopover("none");
    };
    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [composerPopover]);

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

  const loadSessionContext = useCallback(async (sid: string) => {
    if (!sid) return;
    try {
      const res = await api.getSessionContext(sid);
      setContextBySession((prev) => ({ ...prev, [sid]: res.context }));
    } catch {
      // ignore if backend hasn't reloaded yet
    }
  }, []);

  const updateChatSettings = useCallback(
    (patch: Partial<ChatSettings>) => {
      onChatSettingsChange(patch);
      if (
        patch.collapseEnabled ||
        patch.hideEnabled ||
        patch.collapseOlderMinutes !== undefined ||
        patch.hideOlderMinutes !== undefined
      ) {
        setShowAllOverride(false);
      }
    },
    [onChatSettingsChange]
  );

  const [showBindModal, setShowBindModal] = useState(false);
  const [bindTab, setBindTab] = useState<"discover" | "manual">("discover");
  const [discovered, setDiscovered] = useState<DiscoveredSession[]>([]);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [discoverRuntimeFilter, setDiscoverRuntimeFilter] = useState<"all" | RuntimeKind>("all");
  const [bindSessionId, setBindSessionId] = useState("");
  const [bindRuntime, setBindRuntime] = useState<RuntimeKind>("claude");
  const [bindGroupId, setBindGroupId] = useState("default");
  const [bindLabel, setBindLabel] = useState("");
  const [bindCwd, setBindCwd] = useState("");
  const [bindAgentId, setBindAgentId] = useState("");
  const [bindSpawnNew, setBindSpawnNew] = useState(false);

  const abortsRef = useRef<Record<string, AbortController>>({});
  const streamingRef = useRef<Record<string, boolean>>({});
  const queuesRef = useRef<Record<string, QueuedTurn[]>>({});
  const stoppedManuallyRef = useRef<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const checkClaudeAuth = useCallback(async () => {
    try {
      const res = await api.claudeAuthStatus();
      setClaudeAuth(res);
      if (res.loggedIn) setClaudeLoginMsg("");
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    checkClaudeAuth();
  }, [checkClaudeAuth, refreshTick]);

  useEffect(() => {
    queuesRef.current = queuesBySession;
  }, [queuesBySession]);

  const setSessionError = useCallback((sid: string, msg: string) => {
    setErrorsBySession((prev) => ({ ...prev, [sid]: msg }));
  }, []);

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
    loadSidebar();
  }, [loadSidebar, refreshTick]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.session_id === selectedId) || null,
    [sessions, selectedId]
  );

  const splitSession = useMemo(
    () =>
      splitSessionId && splitSessionId !== selectedId
        ? sessions.find((s) => s.session_id === splitSessionId) || null
        : null,
    [sessions, splitSessionId, selectedId]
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

  const notesGroup = useMemo(
    () => (notesGroupId ? groups.find((g) => g.group_id === notesGroupId) || null : null),
    [groups, notesGroupId]
  );

  const loadPins = useCallback(async (sid: string) => {
    if (!sid) return;
    try {
      const res = await api.listPins(sid);
      setPinsBySession((prev) => ({ ...prev, [sid]: res.pins }));
    } catch {
      // ignore if backend not restarted yet
    }
  }, []);

  useEffect(() => {
    if (selectedId) {
      void loadPins(selectedId);
      void loadSessionContext(selectedId);
    }
  }, [selectedId, refreshTick, loadPins, loadSessionContext]);

  const handleQuickModelSelect = async (modelId: string) => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
    setComposerPopover("none");
    try {
      await api.patchSession(sid, { model: modelId });
      await loadSidebar();
      await loadSessionContext(sid);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const handleQuickEffortSelect = async (effortLevel: string) => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
    setComposerPopover("none");
    try {
      await api.patchSession(sid, { effort: effortLevel });
      await loadSidebar();
      await loadSessionContext(sid);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  const turns = selectedId ? turnsBySession[selectedId] || [] : [];
  const isStreaming = selectedId ? Boolean(streamingBySession[selectedId]) : false;
  const isLoadingSelected = selectedId ? Boolean(loadingBySession[selectedId]) : false;
  const activeError = (selectedId ? errorsBySession[selectedId] : "") || globalError;
  const queuedMessages = selectedId ? queuesBySession[selectedId] || [] : [];
  const prompt = selectedId ? draftsBySession[selectedId] || "" : "";
  const pendingAttachments = selectedId ? attachmentsBySession[selectedId] || [] : [];

  const setPromptForSelected = (val: string) => {
    if (!selectedId) return;
    setDraftsBySession((prev) => ({ ...prev, [selectedId]: val }));
  };

  const uploadFilesForSelected = async (files: FileList | File[]) => {
    if (!selectedId) return;
    const sid = selectedId;
    const imgFiles = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (imgFiles.length === 0) return;
    setUploadingImage(true);
    setSessionError(sid, "");
    try {
      const uploaded: AttachmentItem[] = [];
      for (const file of imgFiles) {
        const dataUrl = await readFileAsDataUrl(file);
        const res = await api.uploadImage(file.name || "screenshot.png", file.type || "image/png", dataUrl);
        uploaded.push({ name: res.name, path: res.path, url: res.url });
      }
      setAttachmentsBySession((prev) => ({
        ...prev,
        [sid]: [...(prev[sid] || []), ...uploaded],
      }));
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    } finally {
      setUploadingImage(false);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgs: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) imgs.push(f);
      }
    }
    if (imgs.length > 0) {
      e.preventDefault();
      void uploadFilesForSelected(imgs);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) {
      void uploadFilesForSelected(e.dataTransfer.files);
    }
  };

  const removeAttachment = (idx: number) => {
    if (!selectedId) return;
    setAttachmentsBySession((prev) => ({
      ...prev,
      [selectedId]: (prev[selectedId] || []).filter((_, i) => i !== idx),
    }));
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

  const loadTranscript = useCallback(
    async (sid: string, retryAttempt = 0) => {
      if (!sid) return;
      if (streamingRef.current[sid]) return;
      setLoadingBySession((prev) => ({ ...prev, [sid]: true }));
      setSessionError(sid, "");
      try {
        const res = await api.getTranscript(sid, 80);
        // If this session started streaming while the fetch was in flight, keep the live stream state
        if (streamingRef.current[sid]) return;

        // Start with clean disk turns; only append app_turns strictly newer than the last disk entry
        const loaded: TranscriptTurn[] = [...res.disk_turns];
        const lastDiskTs =
          loaded.length > 0 ? Date.parse(loaded[loaded.length - 1].timestamp || "") || 0 : 0;

        for (const t of res.app_turns) {
          const tMs = Date.parse(t.created_at || "") || 0;
          const isNewerThanDisk = lastDiskTs === 0 || tMs > lastDiskTs + 1500;
          if (!isNewerThanDisk) continue;

          // Avoid duplicating a user prompt that is already the last disk turn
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

        // If backend has a live turn running (e.g. after a reload), surface it non-destructively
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
        setTurnsBySession((prev) => ({ ...prev, [sid]: loaded }));
      } catch (e) {
        if (retryAttempt < 2) {
          window.setTimeout(() => void loadTranscript(sid, retryAttempt + 1), 1200);
          return;
        }
        setSessionError(sid, e instanceof Error ? e.message : String(e));
      } finally {
        setLoadingBySession((prev) => ({ ...prev, [sid]: false }));
      }
    },
    [setSessionError]
  );

  useEffect(() => {
    if (selectedId && !streamingRef.current[selectedId]) {
      loadTranscript(selectedId);
    }
  }, [selectedId, refreshTick, loadTranscript]);

  useEffect(() => {
    if (splitSessionId && splitSessionId !== selectedId && !streamingRef.current[splitSessionId]) {
      loadTranscript(splitSessionId);
    }
  }, [splitSessionId, selectedId, refreshTick, loadTranscript]);

  useEffect(() => {
    if (scrollRef.current && nearBottomRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [turns, selectedId]);

  useEffect(() => {
    // Reset per-chat scroll tracking when switching chats
    nearBottomRef.current = true;
    setShowJumpLatest(false);
  }, [selectedId]);

  const handleScrollMessages = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < 110;
    nearBottomRef.current = near;
    setShowJumpLatest(!near);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    nearBottomRef.current = true;
    setShowJumpLatest(false);
  };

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
        setSelectedId((cur) => (cur === oldId ? newId : cur));
        setSplitSessionId((cur) => (cur === oldId ? newId : cur));
        setSessions((prev) =>
          prev.map((s) => (s.session_id === oldId ? { ...s, session_id: newId } : s))
        );
      };

      try {
        await api.streamTurn(
          sid,
          text,
          (ev) => {
            if (ev.type === "session_rebound" && ev.old_session_id && ev.session_id) {
              migrateSessionKey(ev.old_session_id, ev.session_id);
              void loadSidebar();
              return;
            }
            const activeSid = currentSid;
            if (ev.type === "delta" && ev.text) {
              setTurnsBySession((prev) => {
                const list = [...(prev[activeSid] || [])];
                const last = list[list.length - 1];
                if (last && last.role === "assistant") {
                  list[list.length - 1] = { ...last, text: last.text + ev.text };
                }
                return { ...prev, [activeSid]: list };
              });
            } else if (ev.type === "tool" && ev.name) {
              setTurnsBySession((prev) => {
                const list = [...(prev[activeSid] || [])];
                const last = list[list.length - 1];
                if (last && last.role === "assistant" && !last.tools.includes(ev.name!)) {
                  list[list.length - 1] = { ...last, tools: [...last.tools, ev.name!] };
                }
                return { ...prev, [activeSid]: list };
              });
            } else if (ev.type === "error" || ev.type === "busy") {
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
                const meta = sessionsRef.current.find((s) => s.session_id === activeSid);
                const title = `${meta?.runtime === "claude" ? "Claude" : "Antigravity"} (${meta?.label || activeSid.slice(0, 8)}) finished`;
                sendDesktopNotification(title, ev.text || "Turn completed.", true);
              }
            }
          },
          controller.signal,
          attachments
        );
      } catch (e) {
        if ((e as Error).name !== "AbortError") {
          setSessionError(currentSid, e instanceof Error ? e.message : String(e));
        }
      } finally {
        const activeSid = currentSid;
        const isCurrentRun = abortsRef.current[activeSid] === controller;
        if (isCurrentRun) {
          streamingRef.current[activeSid] = false;
          delete abortsRef.current[activeSid];
          setStreamingBySession((prev) => ({ ...prev, [activeSid]: false }));
        }
        loadSidebar();
        void loadSessionContext(activeSid);

        // Automatically dispatch the next queued message unless user manually clicked Stop or steered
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
    [loadSidebar, setSessionError]
  );

  const openNewSessionModal = (defaultRuntime: RuntimeKind = "agy") => {
    setNewSessRuntime(defaultRuntime);
    setNewSessLabel("");
    const hasUnsorted = groups.some((g) => g.group_id === "unsorted");
    setNewSessGroupId(hasUnsorted ? "unsorted" : groups[0]?.group_id || "default");
    setNewSessModel(defaultRuntime === "claude" ? "opus[1m]" : "");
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
      } else {
        window.setTimeout(() => composerTextareaRef.current?.focus(), 60);
      }
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    } finally {
      setNewSessCreating(false);
    }
  };

  const startInlineRename = () => {
    if (!selectedSession) return;
    setRenameDraft(selectedSession.label || selectedSession.discovered_title || "");
    setRenamingTitle(true);
  };

  const commitInlineRename = async () => {
    if (!selectedSession) {
      setRenamingTitle(false);
      return;
    }
    const nextName = renameDraft.trim();
    setRenamingTitle(false);
    if (!nextName || nextName === selectedSession.label) return;
    try {
      await api.patchSession(selectedSession.session_id, { label: nextName });
      await loadSidebar();
    } catch (e) {
      setSessionError(selectedSession.session_id, e instanceof Error ? e.message : String(e));
    }
  };

  const openBindModal = async () => {
    setShowBindModal(true);
    setBindSessionId("");
    setBindLabel("");
    setBindCwd("");
    setBindAgentId("");
    setBindSpawnNew(false);
    setDiscoverRuntimeFilter("all");
    setDiscoverFilter("");
    setBindGroupId(groups[0]?.group_id || "default");
    try {
      const res = await api.discoverSessions(100);
      setDiscovered(res.sessions);
    } catch {
      setDiscovered([]);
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

  const handleBindSubmit = async () => {
    if (!bindSpawnNew && !bindSessionId.trim()) {
      setGlobalError("Pick a discovered session, paste a known session ID, or select Spawn new.");
      return;
    }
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
    }
  };

  const handleStart = async () => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
    try {
      await api.startSession(sid);
      await loadSidebar();
      await loadTranscript(sid);
      // If queued messages were waiting while stopped, kick off the first one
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

  const handleStop = async () => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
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

  const handleMoveGroup = async (groupId: string) => {
    if (!selectedSession) return;
    try {
      await api.patchSession(selectedSession.session_id, { group_id: groupId });
      await loadSidebar();
    } catch (e) {
      setSessionError(selectedSession.session_id, e instanceof Error ? e.message : String(e));
    }
  };

  const handleUnbind = async () => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
    stoppedManuallyRef.current[sid] = true;
    abortsRef.current[sid]?.abort();
    try {
      await api.unbindSession(sid);
      setSelectedId("");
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

  const handleSubmitOrQueue = () => {
    if (!selectedSession) return;
    const text = prompt.trim();
    const sid = selectedSession.session_id;
    const atts = attachmentsBySession[sid] || [];
    if (!text && atts.length === 0) return;

    if (selectedSession.desired_state === "stopped") {
      setSessionError(sid, "Session is stopped. Click Start first.");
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

  const handleSendMacroNow = (macroText: string) => {
    if (!selectedSession) return;
    const text = macroText.trim();
    if (!text) return;
    const sid = selectedSession.session_id;
    if (selectedSession.desired_state === "stopped") {
      setSessionError(sid, "Session is stopped. Click Start first.");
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
    window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
  };

  const cancelQueuedItem = (index: number) => {
    if (!selectedId) return;
    const current = queuesRef.current[selectedId] || [];
    const target = current[index];
    const updated = current.filter((_, i) => i !== index);
    queuesRef.current[selectedId] = updated;
    setQueuesBySession((prev) => ({ ...prev, [selectedId]: updated }));
    if (target) {
      restoreItemsToComposer(selectedId, [target]);
    }
  };

  const cancelAllQueued = () => {
    if (!selectedId) return;
    const current = queuesRef.current[selectedId] || [];
    if (current.length === 0) return;
    queuesRef.current[selectedId] = [];
    setQueuesBySession((prev) => ({ ...prev, [selectedId]: [] }));
    restoreItemsToComposer(selectedId, current);
  };

  // Handle incoming MessageHub -> AgentWatch relay triggers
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

  // Handle jump-to-session commands from Right Status Sidebar
  const lastMenuCmdIdRef = useRef<number>(0);
  useEffect(() => {
    if (!menuCommand || menuCommand.id === lastMenuCmdIdRef.current) return;
    lastMenuCmdIdRef.current = menuCommand.id;
    onMenuCommandHandled?.();
    if (menuCommand.type === "focus-session" && menuCommand.sessionId) {
      setSelectedId(menuCommand.sessionId);
    }
  }, [menuCommand, onMenuCommandHandled]);

  // Broadcast one prompt to every running session in a group simultaneously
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
    } catch (e) {
      setSessionError(editingSession.session_id, e instanceof Error ? e.message : String(e));
    } finally {
      setEditSaving(false);
    }
  };

  const handleOpenNative = async (mode: "terminal" | "desktop" = "terminal") => {
    if (!selectedSession) return;
    try {
      await api.openNativeSession(selectedSession.session_id, mode);
    } catch (e) {
      setSessionError(selectedSession.session_id, e instanceof Error ? e.message : String(e));
    }
  };

  // Core steer runner: cleanly interrupts an active turn and immediately sends the steered payload
  const executeSteer = async (sid: string, text: string, atts: AttachmentItem[]) => {
    if (!text && atts.length === 0) return;
    const sessionMeta = sessionsRef.current.find((s) => s.session_id === sid);
    if (sessionMeta?.desired_state === "stopped") {
      setSessionError(sid, "Session is stopped. Click Start first.");
      return;
    }

    if (!streamingRef.current[sid]) {
      void runTurnForSession(sid, text, atts);
      return;
    }

    // Stop active turn without triggering queued auto-dispatch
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
      await api.stopSession(sid);
      await api.startSession(sid);
      streamingRef.current[sid] = false;
      setStreamingBySession((prev) => ({ ...prev, [sid]: false }));
      void runTurnForSession(sid, text, atts);
    } catch (e) {
      setSessionError(sid, e instanceof Error ? e.message : String(e));
    }
  };

  // Steer from composer (or steer all queued items as one message if composer is empty)
  const handleSteer = async () => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
    const text = prompt.trim();
    const atts = attachmentsBySession[sid] || [];

    if (!text && atts.length === 0) {
      if ((queuesRef.current[sid] || []).length > 0) {
        await handleSteerAllQueued();
      }
      return;
    }

    setDraftsBySession((prev) => ({ ...prev, [sid]: "" }));
    setAttachmentsBySession((prev) => ({ ...prev, [sid]: [] }));
    await executeSteer(sid, text, atts);
  };

  // Steer a single queued item immediately, leaving other queued items in place
  const handleSteerQueuedItem = async (index: number) => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
    const current = queuesRef.current[sid] || [];
    const target = current[index];
    if (!target) return;
    const updated = current.filter((_, i) => i !== index);
    queuesRef.current[sid] = updated;
    setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
    await executeSteer(sid, target.text, target.attachments);
  };

  // Combine ALL queued items into a single steered message and send immediately
  const handleSteerAllQueued = async () => {
    if (!selectedSession) return;
    const sid = selectedSession.session_id;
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

  const copyTurnText = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedTurnKey(key);
    window.setTimeout(() => setCopiedTurnKey((cur) => (cur === key ? "" : cur)), 1300);
  };

  const quoteTurnToComposer = (text: string) => {
    if (!selectedId) return;
    const excerpt = text
      .trim()
      .split("\n")
      .slice(0, 4)
      .map((l) => `> ${l}`)
      .join("\n");
    const next = prompt.trim() ? `${prompt.trim()}\n\n${excerpt}\n\n` : `${excerpt}\n\n`;
    setPromptForSelected(next);
  };

  const { visibleTurns, hiddenCount, autoCollapsedCount } = useMemo(() => {
    let hidden = 0;
    let collapsedCnt = 0;
    const items: Array<{ turn: TranscriptTurn; index: number; key: string; isCollapsed: boolean }> = [];

    turns.forEach((t, idx) => {
      const key = `${selectedId}:${idx}:${t.timestamp || ""}`;
      const ageMin = turnAgeMinutes(t.timestamp, nowMs);
      const isLive = Boolean(t.streaming);

      if (
        !showAllOverride &&
        !isLive &&
        chatSettings.hideEnabled &&
        chatSettings.hideOlderMinutes > 0 &&
        ageMin !== null &&
        ageMin > chatSettings.hideOlderMinutes
      ) {
        hidden++;
        return;
      }

      const defaultCollapsed =
        !showAllOverride &&
        !isLive &&
        chatSettings.collapseEnabled &&
        chatSettings.collapseOlderMinutes > 0 &&
        ageMin !== null &&
        ageMin > chatSettings.collapseOlderMinutes;

      const isCollapsed =
        key in collapsedTurns ? Boolean(collapsedTurns[key]) : defaultCollapsed;
      if (defaultCollapsed && isCollapsed) collapsedCnt++;
      items.push({ turn: t, index: idx, key, isCollapsed });
    });

    return { visibleTurns: items, hiddenCount: hidden, autoCollapsedCount: collapsedCnt };
  }, [turns, selectedId, nowMs, showAllOverride, chatSettings, collapsedTurns]);

  const handleShowAllMessages = () => {
    setShowAllOverride(true);
    setCollapsedTurns({});
  };

  const sessionPins = selectedId ? pinsBySession[selectedId] || [] : [];
  const pinMapByKey = useMemo(() => {
    const m: Record<string, PinnedMessage> = {};
    for (const p of sessionPins) m[p.turn_key] = p;
    return m;
  }, [sessionPins]);

  const togglePinTurn = async (key: string, turn: TranscriptTurn) => {
    if (!selectedId || !turn.text) return;
    const existing = pinMapByKey[key];
    try {
      if (existing) {
        await api.deletePin(selectedId, existing.pin_id);
      } else {
        await api.createPin(selectedId, {
          turn_key: key,
          role: turn.role,
          excerpt: turn.text.replace(/\s+/g, " ").trim().slice(0, 180),
          full_text: turn.text,
        });
      }
      await loadPins(selectedId);
    } catch (e) {
      setSessionError(selectedId, e instanceof Error ? e.message : String(e));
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
    const targetSession = sessions.find((s) => s.session_id === sid);
    if (!targetSession || targetSession.group_id === targetGroupId) return;
    try {
      await api.patchSession(sid, { group_id: targetGroupId });
      await loadSidebar();
    } catch (e) {
      setGlobalError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSplitGroup = (groupId: string) => {
    const members = sessions.filter((s) => s.group_id === groupId);
    if (members.length < 2) return;
    setSelectedId(members[0].session_id);
    setSplitSessionId(members[1].session_id);
  };

  const handleSendForSession = (sid: string) => {
    const meta = sessions.find((s) => s.session_id === sid);
    if (!meta) return;
    const txt = (draftsBySession[sid] || "").trim();
    const atts = attachmentsBySession[sid] || [];
    if (!txt && atts.length === 0) return;
    if (meta.desired_state === "stopped") {
      setSessionError(sid, "Session is stopped. Click Start first.");
      return;
    }
    setDraftsBySession((prev) => ({ ...prev, [sid]: "" }));
    setAttachmentsBySession((prev) => ({ ...prev, [sid]: [] }));
    if (streamingRef.current[sid]) {
      const updated = [...(queuesRef.current[sid] || []), { text: txt, attachments: atts }];
      queuesRef.current[sid] = updated;
      setQueuesBySession((prev) => ({ ...prev, [sid]: updated }));
      return;
    }
    void runTurnForSession(sid, txt, atts);
  };

  const handleStopSpecific = async (sid: string) => {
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

  const searchLower = showSearch ? searchQuery.trim().toLowerCase() : "";
  const displayedTurns = useMemo(() => {
    if (!searchLower) return visibleTurns;
    return visibleTurns.filter(
      ({ turn }) =>
        turn.text.toLowerCase().includes(searchLower) ||
        turn.tools.some((tool) => tool.toLowerCase().includes(searchLower))
    );
  }, [visibleTurns, searchLower]);

  const discoveredCounts = useMemo(() => {
    let claude = 0;
    let agy = 0;
    for (const d of discovered) {
      if (d.runtime === "claude") claude++;
      else if (d.runtime === "agy") agy++;
    }
    return { all: discovered.length, claude, agy };
  }, [discovered]);

  const filteredDiscovered = useMemo(() => {
    const q = discoverFilter.trim().toLowerCase();
    return discovered.filter((d) => {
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
  }, [discovered, discoverFilter, discoverRuntimeFilter]);

  const ungrouped = sessions.filter(
    (s) => !s.group_id || !groups.some((g) => g.group_id === s.group_id)
  );

  const copySessionId = () => {
    if (!selectedSession) return;
    navigator.clipboard?.writeText(selectedSession.session_id).catch(() => {});
    setCopiedId(true);
    setTimeout(() => setCopiedId(false), 1200);
  };

  return (
    <div className="workspace">
      {/* Inner Left Sidebar: Collapsible & Sortable Session Groups */}
      {innerSidebarOpen ? (
        <aside className="sidebar">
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
              const members = sortSessionList(sessions.filter((s) => s.group_id === g.group_id));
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
                            handleDeleteGroup(g.group_id);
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
                            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                              {s.session_id !== selectedId && (
                                <button
                                  className="btn btn-ghost btn-icon session-split-btn"
                                  style={{ padding: 2 }}
                                  title={isInSplit ? "Close split pane" : "Open side-by-side in Split View"}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSplitSessionId(isInSplit ? "" : s.session_id);
                                  }}
                                >
                                  <Columns2 size={11} />
                                </button>
                              )}
                              <span
                                className={`dot ${
                                  sBusy ? "pulse" : s.desired_state === "stopped" ? "err" : "ok"
                                }`}
                                title={sBusy ? "Running turn" : s.desired_state}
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
                {sortSessionList(ungrouped).map((s) => {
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
                        <span
                          className={`dot ${
                            sBusy ? "pulse" : s.desired_state === "stopped" ? "err" : "ok"
                          }`}
                        />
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
                No sessions bound yet. Click <strong>Bind</strong> to pick a local Claude/Agy session
                or paste a known session ID.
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
            {sortSessionList(sessions).map((s) => {
              const sBusy = Boolean(streamingBySession[s.session_id] || s.busy);
              const initial = (s.label || s.discovered_title || s.runtime).trim()[0]?.toUpperCase() || "S";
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

      {/* Main Chat Pane(s) + Optional Split View + Optional Group Scratchpad */}
      <div className="workspace-panes">
        <div className={splitSession ? "split-panes-grid" : "workspace-panes"}>
          <main className="main-pane">
        {selectedSession ? (
          <>
            <div className="pane-header">
              <div className="pane-header-info">
                <div className="pane-title-row">
                  <span className={`badge badge-${selectedSession.runtime}`}>
                    {selectedSession.runtime}
                  </span>
                  {renamingTitle ? (
                    <input
                      className="input pane-title-input"
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void commitInlineRename()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitInlineRename();
                        } else if (e.key === "Escape") {
                          setRenamingTitle(false);
                        }
                      }}
                    />
                  ) : (
                    <span
                      className="pane-title pane-title-editable"
                      onDoubleClick={startInlineRename}
                      title="Double-click to rename session"
                    >
                      {selectedSession.label || selectedSession.discovered_title || "Session"}
                    </span>
                  )}
                  <span
                    className={`badge pane-status-badge ${
                      isStreaming || selectedSession.busy
                        ? "badge-state-busy"
                        : selectedSession.desired_state === "stopped"
                        ? "badge-state-stopped"
                        : "badge-state-running"
                    }`}
                  >
                    {isStreaming || selectedSession.busy
                      ? "working"
                      : selectedSession.desired_state}
                  </span>
                </div>
                <div className="pane-sub">
                  <button
                    className="mono-chip"
                    onClick={copySessionId}
                    title={`Click to copy full session ID:\n${selectedSession.session_id}`}
                  >
                    <Copy size={10} style={{ marginRight: 4, flexShrink: 0 }} />
                    {copiedId ? "Copied!" : selectedSession.session_id.slice(0, 8)}
                  </button>
                  {selectedSession.agent_id && (
                    <span className="tool-pill" style={{ flexShrink: 0 }}>
                      @{selectedSession.agent_id}
                    </span>
                  )}
                  {selectedSession.cwd && (
                    <span className="pane-sub-cwd" title={selectedSession.cwd}>
                      {selectedSession.cwd}
                    </span>
                  )}
                </div>
              </div>

              <div className="pane-actions pane-actions-lg">
                {(() => {
                  const activeGrp = orderedGroups.find(
                    (g) => g.group_id === (selectedSession.group_id || "default")
                  );
                  const isStopped = selectedSession.desired_state === "stopped" && !isStreaming;
                  return (
                    <>
                      <div className="hdr-group-wrap" title="Assign session to group">
                        <span
                          className="group-color hdr-group-dot"
                          style={{ background: activeGrp?.color || "var(--accent)" }}
                        />
                        <select
                          className="select hdr-select hdr-group-select"
                          value={selectedSession.group_id || "default"}
                          onChange={(e) => handleMoveGroup(e.target.value)}
                          aria-label="Session group"
                        >
                          {orderedGroups.map((g) => (
                            <option key={g.group_id} value={g.group_id}>
                              {g.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <button
                        className={`btn hdr-btn ${splitSession ? "btn-primary" : ""}`}
                        onClick={() => {
                          if (splitSession) {
                            setSplitSessionId("");
                          } else {
                            const other = sessions.find(
                              (s) => s.session_id !== selectedSession.session_id
                            );
                            if (other) setSplitSessionId(other.session_id);
                          }
                        }}
                        disabled={sessions.length < 2}
                        title="Toggle 2-up Side-by-Side Split View"
                      >
                        <Columns2 size={15} />
                        <span className="hdr-btn-text">Split</span>
                      </button>

                      <button
                        className={`btn hdr-btn ${notesGroupId ? "btn-primary" : ""}`}
                        onClick={() => {
                          const targetGid = selectedSession.group_id || "default";
                          setNotesGroupId((cur) => (cur === targetGid ? "" : targetGid));
                        }}
                        title="Toggle Group Notes scratchpad inside AgentWatch"
                      >
                        <NotebookPen size={15} />
                        <span className="hdr-btn-text">Notes</span>
                      </button>

                      <button
                        className={`btn hdr-btn hdr-btn-icon ${showSearch ? "btn-primary" : ""}`}
                        onClick={() => {
                          setShowSearch((v) => !v);
                          if (!showSearch)
                            window.setTimeout(() => searchInputRef.current?.focus(), 30);
                          else setSearchQuery("");
                        }}
                        title="Search inside this chat (Ctrl+F)"
                      >
                        <Search size={15} />
                      </button>

                      <span className="pane-actions-sep" />

                      {isStopped ? (
                        <button
                          className="btn hdr-btn hdr-btn-lifecycle btn-start"
                          onClick={handleStart}
                          title="Mark session active / ready"
                        >
                          <Play size={15} />
                          <span>Start</span>
                        </button>
                      ) : (
                        <button
                          className="btn hdr-btn hdr-btn-lifecycle btn-stop"
                          onClick={handleStop}
                          title="Stop active turn & pause session"
                        >
                          <Square size={15} />
                          <span>Stop</span>
                        </button>
                      )}

                      <div className="hdr-more-anchor" ref={headerMenuRef}>
                        <button
                          className={`btn hdr-btn hdr-btn-icon ${showHeaderMenu ? "active" : ""}`}
                          onClick={() => setShowHeaderMenu((v) => !v)}
                          title="More session actions (Settings, Open Native, Reload, Unbind)"
                          aria-expanded={showHeaderMenu}
                        >
                          <MoreHorizontal size={16} />
                        </button>

                        {showHeaderMenu && (
                          <div className="hdr-more-menu" role="menu">
                            <button
                              className="hdr-more-item"
                              onClick={() => {
                                setShowHeaderMenu(false);
                                startInlineRename();
                              }}
                            >
                              <Pencil size={14} />
                              <span>Rename Session</span>
                            </button>
                            <button
                              className="hdr-more-item"
                              onClick={() => {
                                setShowHeaderMenu(false);
                                openSessionSettings(selectedSession);
                              }}
                            >
                              <SlidersHorizontal size={14} />
                              <span>Session Settings…</span>
                            </button>
                            <button
                              className="hdr-more-item"
                              onClick={() => {
                                setShowHeaderMenu(false);
                                void handleOpenNative(
                                  selectedSession.runtime === "claude" ? "desktop" : "terminal"
                                );
                              }}
                            >
                              <ExternalLink size={14} />
                              <span>
                                {selectedSession.runtime === "claude"
                                  ? "Open in Claude Desktop"
                                  : "Open in Native Terminal"}
                              </span>
                            </button>
                            {selectedSession.runtime === "claude" && (
                              <button
                                className="hdr-more-item"
                                onClick={() => {
                                  setShowHeaderMenu(false);
                                  void handleOpenNative("terminal");
                                }}
                              >
                                <ExternalLink size={14} />
                                <span>Open in Terminal</span>
                              </button>
                            )}
                            <button
                              className="hdr-more-item"
                              disabled={isStreaming}
                              onClick={() => {
                                setShowHeaderMenu(false);
                                void loadTranscript(selectedSession.session_id);
                              }}
                            >
                              <RefreshCw size={14} />
                              <span>Reload Transcript</span>
                            </button>
                            <button
                              className="hdr-more-item"
                              onClick={() => {
                                setShowHeaderMenu(false);
                                copySessionId();
                              }}
                            >
                              <Copy size={14} />
                              <span>Copy Full Session ID</span>
                            </button>
                            <div className="hdr-more-sep" />
                            <button
                              className="hdr-more-item danger"
                              onClick={() => {
                                setShowHeaderMenu(false);
                                void handleUnbind();
                              }}
                            >
                              <Trash2 size={14} />
                              <span>Unbind Session</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
              </div>
            </div>

            {showSearch && (
              <div className="search-bar-strip">
                <Search size={13} style={{ color: "var(--text-muted)" }} />
                <input
                  ref={searchInputRef}
                  className="input"
                  style={{ flex: 1, padding: "4px 8px", fontSize: 12.5 }}
                  placeholder="Search messages or tool calls in this chat..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                <span style={{ fontSize: 11.5, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                  {searchLower ? `${displayedTurns.length} match${displayedTurns.length === 1 ? "" : "es"}` : `${visibleTurns.length} msgs`}
                </span>
                <button
                  className="btn btn-ghost btn-icon"
                  onClick={() => {
                    setShowSearch(false);
                    setSearchQuery("");
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {sessionPins.length > 0 && (
              <div className="pinned-strip">
                <div
                  className="pinned-strip-header"
                  onClick={() => setPinsExpanded((v) => !v)}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Star size={12} fill="currentColor" />
                    Pinned ({sessionPins.length})
                  </span>
                  <span>{pinsExpanded ? "hide" : "show"}</span>
                </div>
                {pinsExpanded &&
                  sessionPins.map((p) => (
                    <div className="pinned-item" key={p.pin_id}>
                      <span
                        className="pinned-item-text"
                        title={p.full_text}
                        onClick={() => copyTurnText(p.pin_id, p.full_text)}
                      >
                        <strong>{p.role === "user" ? "You" : selectedSession.runtime}:</strong>{" "}
                        {p.excerpt}
                      </span>
                      <button
                        className="btn btn-ghost btn-icon"
                        style={{ padding: 2 }}
                        title="Unpin"
                        onClick={async () => {
                          await api.deletePin(selectedSession.session_id, p.pin_id).catch(() => {});
                          await loadPins(selectedSession.session_id);
                        }}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
              </div>
            )}

            <div
              className={`messages-container chat-font-${chatSettings.fontFamily} chat-size-${chatSettings.fontSize}`}
            >
              <div className="messages-scroll" ref={scrollRef} onScroll={handleScrollMessages}>
                {activeError && <div className="inline-error">{activeError}</div>}
                {isLoadingSelected && turns.length === 0 && (
                  <div style={{ textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
                    Loading session transcript...
                  </div>
                )}

                {(hiddenCount > 0 || autoCollapsedCount > 0 || showAllOverride) && turns.length > 0 && (
                  <div className="age-filter-banner">
                    <span>
                      {showAllOverride
                        ? `Showing all ${turns.length} messages (message history filter temporarily bypassed)`
                        : [
                            hiddenCount > 0
                              ? `${hiddenCount} message${hiddenCount === 1 ? "" : "s"} hidden (>${chatSettings.hideOlderMinutes}m old)`
                              : "",
                            autoCollapsedCount > 0
                              ? `${autoCollapsedCount} collapsed (>${chatSettings.collapseOlderMinutes}m old)`
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      {showAllOverride ? (
                        <button
                          className="btn btn-sm"
                          onClick={() => {
                            setShowAllOverride(false);
                            setCollapsedTurns({});
                          }}
                        >
                          Re-apply Filters
                        </button>
                      ) : (
                        <button className="btn btn-sm btn-primary" onClick={handleShowAllMessages}>
                          <Eye size={12} />
                          Show All ({turns.length})
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {!isLoadingSelected && visibleTurns.length === 0 && hiddenCount === 0 && (
                  <div className="empty-state">
                    <h3>
                      Ready to talk to {selectedSession.label || selectedSession.session_id.slice(0, 8)}
                    </h3>
                    <p>
                      Ask <em>"yo tell me what's going on in your chat"</em> or send any follow-up
                      prompt directly into this {selectedSession.runtime} session.
                    </p>
                  </div>
                )}

                {displayedTurns.map(({ turn: t, key, isCollapsed }) => {
                  const previewLine = (t.text || (t.tools.length > 0 ? t.tools.join(", ") : "(screenshot)"))
                    .replace(/\s+/g, " ")
                    .trim();
                  const relTime = formatRelativeAge(t.timestamp, nowMs);
                  const statsText = t.role === "assistant" ? formatTurnStats(t.stats) : "";
                  const isPinned = Boolean(pinMapByKey[key]);
                  return (
                    <div
                      key={key}
                      className={`turn-card ${t.role} rt-${selectedSession.runtime} ${t.error ? "error" : ""} ${
                        isCollapsed ? "collapsed" : ""
                      } ${searchLower ? "search-match" : ""}`}
                      onClick={
                        isCollapsed
                          ? () => setCollapsedTurns((prev) => ({ ...prev, [key]: false }))
                          : undefined
                      }
                    >
                      <div className="turn-header">
                        <span className="turn-role">
                          <button
                            className="turn-action-btn"
                            style={{ padding: "1px 3px" }}
                            title={isCollapsed ? "Expand message" : "Collapse message"}
                            onClick={(e) => {
                              e.stopPropagation();
                              setCollapsedTurns((prev) => ({ ...prev, [key]: !isCollapsed }));
                            }}
                          >
                            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                          </button>
                          {t.role === "user"
                            ? "You"
                            : selectedSession.runtime === "claude"
                            ? "Claude"
                            : "Antigravity"}
                          {t.streaming && <span className="badge badge-state-busy">streaming</span>}
                          {statsText && !t.streaming && (
                            <span className="stats-pill">{statsText}</span>
                          )}
                          {isCollapsed && t.tools.length > 0 && (
                            <span className="tool-pill">{t.tools.length} tools</span>
                          )}
                        </span>

                        <div className="turn-meta-right">
                          <div className="turn-actions">
                            {t.text && (
                              <>
                                <button
                                  className={`turn-action-btn ${isPinned ? "pinned" : ""}`}
                                  title={isPinned ? "Unpin message" : "Star / Pin message"}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void togglePinTurn(key, t);
                                  }}
                                >
                                  <Star size={11} fill={isPinned ? "currentColor" : "none"} />
                                </button>
                                <button
                                  className="turn-action-btn"
                                  title="Copy message"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    copyTurnText(key, t.text);
                                  }}
                                >
                                  {copiedTurnKey === key ? <Check size={11} /> : <Copy size={11} />}
                                  <span>{copiedTurnKey === key ? "Copied" : "Copy"}</span>
                                </button>
                                <button
                                  className="turn-action-btn"
                                  title="Quote into composer"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    quoteTurnToComposer(t.text);
                                  }}
                                >
                                  <Quote size={11} />
                                  <span>Quote</span>
                                </button>
                              </>
                            )}
                          </div>
                          {t.timestamp && (
                            <span
                              style={{ fontFamily: "var(--font-mono)", fontSize: 11 }}
                              title={t.timestamp}
                            >
                              {relTime}
                            </span>
                          )}
                        </div>
                      </div>

                      {isCollapsed ? (
                        <div className="turn-collapsed-preview">{previewLine}</div>
                      ) : (
                        <>
                          {t.tools.length > 0 && (
                            <div className="tool-pills">
                              {t.tools.map((tool) => (
                                <span key={tool} className="tool-pill">
                                  {tool}
                                </span>
                              ))}
                            </div>
                          )}
                          {t.attachments && t.attachments.length > 0 && (
                            <div className="turn-attachments">
                              {t.attachments.map((att, aIdx) => (
                                <a key={aIdx} href={att.url} target="_blank" rel="noreferrer">
                                  <img
                                    className="turn-attachment-img"
                                    src={att.url}
                                    alt={att.name || "screenshot"}
                                  />
                                </a>
                              ))}
                            </div>
                          )}
                          {t.text && <MarkdownBody text={t.text} />}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>

              {showJumpLatest && (
                <button className="btn btn-sm btn-primary jump-latest-btn" onClick={jumpToLatest}>
                  <ArrowDown size={13} />
                  Latest
                </button>
              )}
            </div>

            <div className="composer-wrap">
              {selectedSession.runtime === "claude" && claudeAuth && !claudeAuth.loggedIn && (
                <div className="auth-banner">
                  <span>
                    {claudeLoginMsg ||
                      "Claude Code CLI isn't logged in yet (separate from Claude Desktop). Sign in once to enable Claude turns."}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="btn btn-sm btn-primary" onClick={handleClaudeLogin}>
                      <KeyRound size={12} />
                      Login to Claude CLI
                    </button>
                    <button className="btn btn-sm" onClick={checkClaudeAuth}>
                      <RefreshCw size={12} />
                      Recheck
                    </button>
                  </div>
                </div>
              )}

              {selectedSession.desired_state === "stopped" && (
                <div className="stopped-banner">
                  <span>This session is stopped. Click Start to resume sending turns.</span>
                  <button className="btn btn-sm btn-start" onClick={handleStart}>
                    <Play size={12} />
                    Start
                  </button>
                </div>
              )}

              {queuedMessages.length > 0 && (
                <div className="queue-strip">
                  <div className="queue-strip-header">
                    <div className="queue-strip-title">
                      <ListEnd size={12} />
                      <span>
                        Queued ({queuedMessages.length}) — sends automatically after current turn
                      </span>
                    </div>
                    <div className="queue-strip-actions">
                      <button
                        className="btn btn-sm btn-steer queue-action-btn"
                        disabled={selectedSession.desired_state === "stopped"}
                        onClick={() => void handleSteerAllQueued()}
                        title={
                          queuedMessages.length > 1
                            ? `Interrupt current turn and combine all ${queuedMessages.length} queued items into a single steered message`
                            : "Interrupt current turn and send this queued item now as a steered message"
                        }
                      >
                        <Navigation size={11} />
                        <span>
                          {queuedMessages.length > 1
                            ? `Steer All (${queuedMessages.length})`
                            : "Steer Now"}
                        </span>
                      </button>
                      {queuedMessages.length > 1 && (
                        <button
                          className="btn btn-sm btn-ghost queue-action-btn"
                          onClick={cancelAllQueued}
                          title="Cancel all queued items and restore them into the chat input"
                        >
                          <X size={11} />
                          <span>Cancel All</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {queuedMessages.map((qItem, i) => (
                    <div className="queue-item" key={i}>
                      <span className="queue-item-num">#{i + 1}</span>
                      <span className="queue-item-text" title={qItem.text}>
                        {qItem.text || "(screenshot)"}
                        {qItem.attachments.length > 0 ? ` [+${qItem.attachments.length} img]` : ""}
                      </span>
                      <div className="queue-item-actions">
                        <button
                          className="btn btn-sm btn-steer queue-item-steer-btn"
                          disabled={selectedSession.desired_state === "stopped"}
                          onClick={() => void handleSteerQueuedItem(i)}
                          title="Interrupt current turn and steer immediately with this message"
                        >
                          <Navigation size={11} />
                          <span>Steer</span>
                        </button>
                        <button
                          className="btn btn-ghost btn-icon"
                          onClick={() => cancelQueuedItem(i)}
                          title="Cancel queued message and load it back into the chat input"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <MacroBar
                refreshTick={refreshTick}
                disabled={selectedSession.desired_state === "stopped"}
                currentDraft={prompt}
                contextVars={{
                  session_id: selectedSession.session_id,
                  label: selectedSession.label || selectedSession.discovered_title,
                  runtime: selectedSession.runtime,
                  cwd: selectedSession.cwd,
                }}
                onInsert={(txt) =>
                  setPromptForSelected(prompt.trim() ? `${prompt.trim()}\n\n${txt}` : txt)
                }
                onSendNow={handleSendMacroNow}
              />

              <div
                className={`composer-box ${dragOver ? "drag-over" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
              >
                {pendingAttachments.length > 0 && (
                  <div className="attachments-strip">
                    {pendingAttachments.map((att, idx) => (
                      <div className="attachment-chip" key={att.url + idx}>
                        <img className="attachment-thumb" src={att.url} alt={att.name} />
                        <button
                          className="attachment-remove"
                          onClick={() => removeAttachment(idx)}
                          title="Remove image"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <textarea
                  ref={composerTextareaRef}
                  className="composer-textarea"
                  placeholder={
                    isStreaming
                      ? "Streaming response... keep typing or paste a screenshot (Ctrl+V) and press Enter to queue"
                      : `Message ${selectedSession.label || selectedSession.runtime} session... (Ctrl+V or drop screenshots, Enter to send)`
                  }
                  value={prompt}
                  disabled={selectedSession.desired_state === "stopped"}
                  onChange={(e) => setPromptForSelected(e.target.value)}
                  onPaste={handlePaste}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && isStreaming) {
                      e.preventDefault();
                      void handleSteer();
                    } else if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleSubmitOrQueue();
                    }
                  }}
                />
                <div className="composer-footer" ref={composerControlsRef}>
                  {(() => {
                    const ctx = contextBySession[selectedSession.session_id];
                    const providerLabel =
                      ctx?.provider || (selectedSession.runtime === "claude" ? "Claude" : "Gemini");
                    const modelLabel =
                      ctx?.model_display && ctx.model_display !== "Default"
                        ? ctx.model_display
                        : selectedSession.model || "Default";
                    const activeEffort =
                      selectedSession.effort || ctx?.effective_effort || ctx?.inferred_effort || "";
                    const ctxPct = ctx?.available ? ctx.context_percent : 0;
                    const ctxFillPct = ctxPct > 0 ? Math.max(3, Math.min(100, ctxPct)) : 0;
                    const ctxColorClass = ctxPct >= 90 ? "err" : ctxPct >= 70 ? "warn" : "ok";
                    const catalogForRuntime =
                      selectedSession.runtime === "claude"
                        ? modelsCatalog?.claude
                        : modelsCatalog?.agy;
                    const families = catalogForRuntime?.families || [];
                    const effortChoices = catalogForRuntime?.efforts || [
                      "low",
                      "medium",
                      "high",
                      "xhigh",
                      "max",
                    ];

                    return (
                      <>
                        <div className="composer-footer-left">
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept="image/*"
                            multiple
                            style={{ display: "none" }}
                            onChange={(e) => {
                              if (e.target.files?.length) {
                                void uploadFilesForSelected(e.target.files);
                                e.target.value = "";
                              }
                            }}
                          />
                          <button
                            className="composer-chip-btn"
                            onClick={() => fileInputRef.current?.click()}
                            disabled={selectedSession.desired_state === "stopped" || uploadingImage}
                            title="Attach screenshot (or Ctrl+V / drag-and-drop)"
                          >
                            <ImagePlus size={13} />
                            <span>{uploadingImage ? "..." : "Image"}</span>
                          </button>

                          {/* Model Type + Name Picker */}
                          <div className="chat-options-anchor">
                            <button
                              className={`composer-chip-btn composer-chip-model ${
                                composerPopover === "model" ? "open" : ""
                              }`}
                              onClick={() =>
                                setComposerPopover((p) => (p === "model" ? "none" : "model"))
                              }
                              title={`Model (${providerLabel}): ${ctx?.effective_model || selectedSession.model || "Session Default"} · Max Context 1M`}
                            >
                              <Cpu size={12} style={{ flexShrink: 0 }} />
                              <span className="composer-chip-provider">{providerLabel}</span>
                              <span className="composer-chip-label">{modelLabel}</span>
                            </button>

                            {composerPopover === "model" && (
                              <div className="composer-popover composer-popover-left model-popover">
                                <div className="chat-options-header">
                                  <span>Model ({selectedSession.runtime})</span>
                                  <span className="badge badge-state-running">1M Max</span>
                                </div>
                                <button
                                  className={`model-opt-btn ${!selectedSession.model ? "active" : ""}`}
                                  onClick={() => void handleQuickModelSelect("")}
                                >
                                  <span>Session Default</span>
                                  {!selectedSession.model && <Check size={12} />}
                                </button>
                                {families.map((f) => {
                                  const isActive =
                                    selectedSession.model === f.id ||
                                    selectedSession.model.startsWith(`${f.id}-`);
                                  return (
                                    <button
                                      key={f.id}
                                      className={`model-opt-btn ${isActive ? "active" : ""}`}
                                      onClick={() => void handleQuickModelSelect(f.id)}
                                    >
                                      <span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                                        <span>{f.label}</span>
                                        <span
                                          style={{
                                            fontSize: 10.5,
                                            fontFamily: "var(--font-mono)",
                                            color: "var(--text-faint)",
                                          }}
                                        >
                                          {f.provider} · {f.id}
                                        </span>
                                      </span>
                                      {isActive && <Check size={12} />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          {/* Reasoning Mode Picker */}
                          <div className="chat-options-anchor">
                            <button
                              className={`composer-chip-btn ${
                                composerPopover === "reasoning" ? "open" : ""
                              }`}
                              onClick={() =>
                                setComposerPopover((p) => (p === "reasoning" ? "none" : "reasoning"))
                              }
                              title="Select reasoning effort for next turns"
                            >
                              <Brain size={12} style={{ flexShrink: 0 }} />
                              <span>
                                {activeEffort
                                  ? activeEffort.charAt(0).toUpperCase() + activeEffort.slice(1)
                                  : "Reasoning"}
                              </span>
                            </button>

                            {composerPopover === "reasoning" && (
                              <div className="composer-popover composer-popover-left reasoning-popover">
                                <div className="chat-options-header">
                                  <span>Reasoning Mode</span>
                                </div>
                                <button
                                  className={`model-opt-btn ${!selectedSession.effort ? "active" : ""}`}
                                  onClick={() => void handleQuickEffortSelect("")}
                                >
                                  <span>Default</span>
                                  {!selectedSession.effort && <Check size={12} />}
                                </button>
                                {effortChoices.map((lvl) => (
                                  <button
                                    key={lvl}
                                    className={`model-opt-btn ${
                                      selectedSession.effort === lvl ? "active" : ""
                                    }`}
                                    onClick={() => void handleQuickEffortSelect(lvl)}
                                  >
                                    <span>{lvl.charAt(0).toUpperCase() + lvl.slice(1)}</span>
                                    {selectedSession.effort === lvl && <Check size={12} />}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>

                          {/* Context Button + Pop-Out Context Inspector */}
                          <div className="chat-options-anchor">
                            <button
                              className={`composer-chip-btn ${
                                composerPopover === "context" ? "open" : ""
                              }`}
                              onClick={() => {
                                const next = composerPopover === "context" ? "none" : "context";
                                setComposerPopover(next);
                                if (next === "context") {
                                  void loadSessionContext(selectedSession.session_id);
                                }
                              }}
                              title="Inspect live context window details from this agent"
                            >
                              <Gauge size={12} style={{ flexShrink: 0 }} />
                              <span>Context</span>
                              {ctx?.available && (
                                <>
                                  <span className="ctx-mini-bar">
                                    <span
                                      className={`ctx-mini-fill ${ctxColorClass}`}
                                      style={{ width: `${ctxFillPct}%` }}
                                    />
                                  </span>
                                  <span className={`ctx-pct-label ${ctxColorClass}`}>
                                    {ctxPct.toFixed(0)}%
                                  </span>
                                </>
                              )}
                            </button>

                            {composerPopover === "context" && (
                              <div className="composer-popover composer-popover-left ctx-popover">
                                <div className="chat-options-header">
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                    <Gauge size={13} />
                                    Context Details
                                  </span>
                                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                    <span className="badge badge-state-running">1M MAX</span>
                                    <button
                                      className="btn btn-ghost btn-icon"
                                      style={{ padding: 2 }}
                                      onClick={() =>
                                        void loadSessionContext(selectedSession.session_id)
                                      }
                                      title="Refresh context telemetry"
                                    >
                                      <RefreshCw size={12} />
                                    </button>
                                  </div>
                                </div>

                                <div>
                                  <div
                                    style={{
                                      display: "flex",
                                      justifyContent: "space-between",
                                      fontSize: 12,
                                      fontFamily: "var(--font-mono)",
                                      marginBottom: 5,
                                    }}
                                  >
                                    <span>
                                      {ctx?.available
                                        ? `${ctx.context_used.toLocaleString()} / ${ctx.context_limit.toLocaleString()}`
                                        : `0 / ${(ctx?.context_limit || 1_000_000).toLocaleString()}`}
                                    </span>
                                    <strong className={`ctx-pct-label ${ctxColorClass}`}>
                                      {ctx?.available ? `${ctx.context_percent.toFixed(1)}%` : "—"}
                                    </strong>
                                  </div>
                                  <div className="ctx-bar-track">
                                    <div
                                      className={`ctx-bar-fill ${ctxColorClass}`}
                                      style={{ width: `${ctxFillPct}%` }}
                                    />
                                    <span className="ctx-bar-tick" style={{ left: "70%" }} title="70% yellow threshold" />
                                    <span className="ctx-bar-tick" style={{ left: "90%" }} title="90% red threshold" />
                                  </div>
                                </div>

                                <div className="ctx-grid">
                                  <div className="ctx-stat">
                                    <span className="ctx-stat-k">Context Used</span>
                                    <span className="ctx-stat-v">
                                      {ctx?.available ? formatCompactTokens(ctx.context_used) : "—"}
                                    </span>
                                  </div>
                                  <div className="ctx-stat">
                                    <span className="ctx-stat-k">Remaining</span>
                                    <span className="ctx-stat-v">
                                      {ctx?.available
                                        ? formatCompactTokens(ctx.remaining_tokens)
                                        : "1.00M"}
                                    </span>
                                  </div>
                                  <div className="ctx-stat">
                                    <span className="ctx-stat-k">Cache Read</span>
                                    <span className="ctx-stat-v">
                                      {ctx?.available
                                        ? `${formatCompactTokens(ctx.cache_read_tokens)} (${ctx.cache_hit_percent}%)`
                                        : "—"}
                                    </span>
                                  </div>
                                  <div className="ctx-stat">
                                    <span className="ctx-stat-k">Fresh Input</span>
                                    <span className="ctx-stat-v">
                                      {ctx?.available ? ctx.input_tokens.toLocaleString() : "—"}
                                    </span>
                                  </div>
                                  <div className="ctx-stat">
                                    <span className="ctx-stat-k">Last Output</span>
                                    <span className="ctx-stat-v">
                                      {ctx?.available ? ctx.output_tokens.toLocaleString() : "—"}
                                    </span>
                                  </div>
                                  <div className="ctx-stat">
                                    <span className="ctx-stat-k">
                                      {ctx?.cache_creation_tokens
                                        ? "Cache Created"
                                        : ctx?.thinking_tokens
                                        ? "Thinking Tok"
                                        : "Steps"}
                                    </span>
                                    <span className="ctx-stat-v">
                                      {ctx?.cache_creation_tokens
                                        ? ctx.cache_creation_tokens.toLocaleString()
                                        : ctx?.thinking_tokens
                                        ? ctx.thinking_tokens.toLocaleString()
                                        : ctx?.steps_count || "—"}
                                    </span>
                                  </div>
                                </div>

                                <div className="ctx-meta-list">
                                  <div className="ctx-meta-row">
                                    <span className="ctx-meta-k">Model Type</span>
                                    <span className="ctx-meta-v">{providerLabel}</span>
                                  </div>
                                  <div className="ctx-meta-row">
                                    <span className="ctx-meta-k">Model ID</span>
                                    <span className="ctx-meta-v" title={ctx?.effective_model || ""}>
                                      {ctx?.effective_model || selectedSession.model || "session default"}
                                    </span>
                                  </div>
                                  <div className="ctx-meta-row">
                                    <span className="ctx-meta-k">Reasoning</span>
                                    <span className="ctx-meta-v">{activeEffort || "default"}</span>
                                  </div>
                                  <div className="ctx-meta-row">
                                    <span className="ctx-meta-k">Context Policy</span>
                                    <span className="ctx-meta-v">1,000,000 (Max Enforced)</span>
                                  </div>
                                  {ctx && ctx.transcript_bytes > 0 && (
                                    <div className="ctx-meta-row">
                                      <span className="ctx-meta-k">Transcript</span>
                                      <span className="ctx-meta-v">
                                        {formatBytes(ctx.transcript_bytes)}
                                        {ctx.steps_count ? ` · ${ctx.steps_count} steps` : ""}
                                      </span>
                                    </div>
                                  )}
                                  {ctx?.git_branch && (
                                    <div className="ctx-meta-row">
                                      <span className="ctx-meta-k">Git Branch</span>
                                      <span className="ctx-meta-v">{ctx.git_branch}</span>
                                    </div>
                                  )}
                                  {ctx?.service_tier && (
                                    <div className="ctx-meta-row">
                                      <span className="ctx-meta-k">Tier / Stop</span>
                                      <span className="ctx-meta-v">
                                        {ctx.service_tier}
                                        {ctx.stop_reason ? ` · ${ctx.stop_reason}` : ""}
                                      </span>
                                    </div>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="composer-footer-right">
                          {/* Chat Options Popover Button */}
                          <div className="chat-options-anchor">
                            <button
                              className={`btn btn-sm ${
                                composerPopover === "options" ||
                                chatSettings.collapseEnabled ||
                                chatSettings.hideEnabled
                                  ? ""
                                  : "btn-ghost"
                              }`}
                              onClick={() =>
                                setComposerPopover((p) => (p === "options" ? "none" : "options"))
                              }
                              title="Chat display options (collapse/hide older messages, font style & size)"
                            >
                              <Settings2 size={13} />
                            </button>

                            {composerPopover === "options" && (
                              <div className="chat-options-popover">
                                <div className="chat-options-header">
                                  <span>Chat Options</span>
                                  <button
                                    className="btn btn-sm btn-ghost"
                                    style={{ padding: "2px 6px", fontSize: 11 }}
                                    onClick={handleShowAllMessages}
                                    title="Show and expand all messages in this chat"
                                  >
                                    <Eye size={11} />
                                    Show All
                                  </button>
                                </div>

                                <div className="chat-opt-row">
                                  <span className="chat-opt-label">Message History Filter</span>
                                  <div className="chat-opt-row-inline">
                                    <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                      <input
                                        type="checkbox"
                                        checked={chatSettings.collapseEnabled}
                                        onChange={(e) =>
                                          updateChatSettings({ collapseEnabled: e.target.checked })
                                        }
                                      />
                                      <span>Collapse older than</span>
                                    </label>
                                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                      <input
                                        type="number"
                                        min={1}
                                        max={10080}
                                        className="input chat-opt-num"
                                        value={chatSettings.collapseOlderMinutes}
                                        onChange={(e) =>
                                          updateChatSettings({
                                            collapseOlderMinutes: Math.max(1, Number(e.target.value) || 1),
                                          })
                                        }
                                      />
                                      <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>min</span>
                                    </div>
                                  </div>

                                  <div className="chat-opt-row-inline">
                                    <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                      <input
                                        type="checkbox"
                                        checked={chatSettings.hideEnabled}
                                        onChange={(e) =>
                                          updateChatSettings({ hideEnabled: e.target.checked })
                                        }
                                      />
                                      <span>Hide older than</span>
                                    </label>
                                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                      <input
                                        type="number"
                                        min={1}
                                        max={10080}
                                        className="input chat-opt-num"
                                        value={chatSettings.hideOlderMinutes}
                                        onChange={(e) =>
                                          updateChatSettings({
                                            hideOlderMinutes: Math.max(1, Number(e.target.value) || 1),
                                          })
                                        }
                                      />
                                      <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>min</span>
                                    </div>
                                  </div>
                                </div>

                                <div className="chat-opt-row">
                                  <span className="chat-opt-label">Font Style</span>
                                  <div className="chat-opt-segmented">
                                    {(["sans", "mono", "serif"] as ChatFontFamily[]).map((ff) => (
                                      <button
                                        key={ff}
                                        className={`chat-opt-seg-btn ${
                                          chatSettings.fontFamily === ff ? "active" : ""
                                        }`}
                                        onClick={() => updateChatSettings({ fontFamily: ff })}
                                      >
                                        {ff === "sans" ? "Sans" : ff === "mono" ? "Mono" : "Serif"}
                                      </button>
                                    ))}
                                  </div>
                                </div>

                                <div className="chat-opt-row">
                                  <span className="chat-opt-label">Font Size</span>
                                  <div className="chat-opt-segmented">
                                    {(
                                      [
                                        ["sm", "S"],
                                        ["md", "M"],
                                        ["lg", "L"],
                                        ["xl", "XL"],
                                      ] as Array<[ChatFontSize, string]>
                                    ).map(([sz, label]) => (
                                      <button
                                        key={sz}
                                        className={`chat-opt-seg-btn ${
                                          chatSettings.fontSize === sz ? "active" : ""
                                        }`}
                                        onClick={() => updateChatSettings({ fontSize: sz })}
                                      >
                                        {label}
                                      </button>
                                    ))}
                                  </div>
                                </div>

                                <div className="chat-opt-row">
                                  <span className="chat-opt-label">Desktop Alerts</span>
                                  <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
                                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                      <Bell size={12} />
                                      Notify on turn done &amp; NATS msgs
                                    </span>
                                    <input
                                      type="checkbox"
                                      checked={Boolean(chatSettings.notificationsEnabled)}
                                      onChange={async (e) => {
                                        const on = e.target.checked;
                                        if (on) {
                                          await requestNotificationPermission();
                                        }
                                        updateChatSettings({ notificationsEnabled: on });
                                      }}
                                    />
                                  </label>
                                </div>
                              </div>
                            )}
                          </div>

                          {isStreaming && (
                            <>
                              <button className="btn btn-sm btn-stop" onClick={handleStop} title="Stop active turn">
                                <Square size={12} />
                                Stop
                              </button>
                              <button
                                className="btn btn-sm btn-steer"
                                onClick={() => void handleSteer()}
                                disabled={
                                  (!prompt.trim() &&
                                    pendingAttachments.length === 0 &&
                                    queuedMessages.length === 0) ||
                                  selectedSession.desired_state === "stopped"
                                }
                                title={
                                  !prompt.trim() &&
                                  pendingAttachments.length === 0 &&
                                  queuedMessages.length > 0
                                    ? `Interrupt current turn and steer all ${queuedMessages.length} queued message(s) as one (Ctrl+Enter)`
                                    : "Interrupt current turn and redirect immediately (Ctrl+Enter)"
                                }
                              >
                                <Navigation size={12} />
                                Steer
                              </button>
                            </>
                          )}
                          <button
                            className="btn btn-sm btn-primary composer-send-btn"
                            onClick={handleSubmitOrQueue}
                            disabled={
                              (!prompt.trim() && pendingAttachments.length === 0) ||
                              selectedSession.desired_state === "stopped"
                            }
                            title={isStreaming ? "Queue message for next turn (Enter)" : "Send message (Enter)"}
                          >
                            {isStreaming ? <ListEnd size={12} /> : <Send size={12} />}
                            {isStreaming ? "Queue" : "Send"}
                          </button>
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="empty-state">
            <h3>AgentWatch</h3>
            <p>
              Start a brand-new Antigravity or Claude Code chat (lands in Unsorted Chats ready to
              drag into any group), or bind an existing session ID.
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
        )}
          </main>

          {/* Secondary Side-by-Side Split View Pane */}
          {splitSession && (() => {
            const spId = splitSession.session_id;
            const spTurns = turnsBySession[spId] || [];
            const spStreaming = Boolean(streamingBySession[spId]);
            const spDraft = draftsBySession[spId] || "";
            return (
              <main className="main-pane">
                <div className="pane-header">
                  <div className="pane-header-info">
                    <div className="pane-title-row">
                      <span className={`badge badge-${splitSession.runtime}`}>
                        {splitSession.runtime}
                      </span>
                      <span className="pane-title">
                        {splitSession.label || splitSession.discovered_title || "Split Session"}
                      </span>
                      <span
                        className={`badge ${
                          spStreaming || splitSession.busy
                            ? "badge-state-busy"
                            : splitSession.desired_state === "stopped"
                            ? "badge-state-stopped"
                            : "badge-state-running"
                        }`}
                      >
                        {spStreaming || splitSession.busy ? "running turn" : splitSession.desired_state}
                      </span>
                    </div>
                    <div className="pane-sub">
                      <span>{spId.slice(0, 12)}</span>
                      {splitSession.cwd && <span>· {splitSession.cwd}</span>}
                    </div>
                  </div>
                  <div className="pane-actions">
                    <select
                      className="select"
                      value={spId}
                      onChange={(e) => setSplitSessionId(e.target.value)}
                      title="Pick second session for Split View"
                    >
                      {sessions
                        .filter((s) => s.session_id !== selectedId)
                        .map((s) => (
                          <option key={s.session_id} value={s.session_id}>
                            [{s.runtime}] {s.label || s.session_id.slice(0, 10)}
                          </option>
                        ))}
                    </select>
                    <button
                      className="btn btn-sm"
                      onClick={() => loadTranscript(spId)}
                      disabled={spStreaming}
                      title="Reload split transcript"
                    >
                      <RefreshCw size={12} />
                    </button>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => setSplitSessionId("")}
                      title="Close Split View"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>

                <div
                  className={`messages-container chat-font-${chatSettings.fontFamily} chat-size-${chatSettings.fontSize}`}
                >
                  <div className="messages-scroll">
                    {errorsBySession[spId] && (
                      <div className="inline-error">{errorsBySession[spId]}</div>
                    )}
                    {spTurns.map((t, idx) => {
                      const statsText = t.role === "assistant" ? formatTurnStats(t.stats) : "";
                      return (
                        <div
                          key={idx}
                          className={`turn-card ${t.role} rt-${splitSession.runtime} ${t.error ? "error" : ""}`}
                        >
                          <div className="turn-header">
                            <span className="turn-role">
                              {t.role === "user"
                                ? "You"
                                : splitSession.runtime === "claude"
                                ? "Claude"
                                : "Antigravity"}
                              {t.streaming && <span className="badge badge-state-busy">streaming</span>}
                              {statsText && !t.streaming && (
                                <span className="stats-pill">{statsText}</span>
                              )}
                            </span>
                            {t.timestamp && (
                              <span style={{ fontFamily: "var(--font-mono)", fontSize: 11 }}>
                                {formatRelativeAge(t.timestamp, nowMs)}
                              </span>
                            )}
                          </div>
                          {t.tools.length > 0 && (
                            <div className="tool-pills">
                              {t.tools.map((tool) => (
                                <span key={tool} className="tool-pill">
                                  {tool}
                                </span>
                              ))}
                            </div>
                          )}
                          {t.text && <MarkdownBody text={t.text} />}
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="composer-wrap">
                  <div className="composer-box">
                    <textarea
                      className="composer-textarea"
                      placeholder={`Message ${splitSession.label || splitSession.runtime} (split pane)...`}
                      value={spDraft}
                      disabled={splitSession.desired_state === "stopped"}
                      onChange={(e) =>
                        setDraftsBySession((prev) => ({ ...prev, [spId]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          handleSendForSession(spId);
                        }
                      }}
                    />
                    <div className="composer-footer">
                      <span className="composer-hint">
                        Split: {splitSession.runtime} · {spId.slice(0, 8)}
                      </span>
                      <div style={{ display: "flex", gap: 6 }}>
                        {spStreaming && (
                          <button
                            className="btn btn-sm btn-stop"
                            onClick={() => void handleStopSpecific(spId)}
                          >
                            <Square size={12} />
                            Stop
                          </button>
                        )}
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => handleSendForSession(spId)}
                          disabled={!spDraft.trim() || splitSession.desired_state === "stopped"}
                        >
                          {spStreaming ? <ListEnd size={12} /> : <Send size={12} />}
                          {spStreaming ? "Queue" : "Send"}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </main>
            );
          })()}
        </div>

        {/* Inner Group Notes Drawer (lives cleanly inside AgentWatch!) */}
        {notesGroup && (
          <GroupScratchpad
            group={notesGroup}
            refreshTick={refreshTick}
            onClose={() => setNotesGroupId("")}
          />
        )}
      </div>

      {/* Create New Session Modal */}
      {showNewSessionModal && (() => {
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
                        setNewSessModel("opus[1m]");
                        setNewSessEffort("");
                      }}
                    >
                      <div className="runtime-pick-top">
                        <span className="badge badge-claude">CLAUDE</span>
                        <strong>Claude Code</strong>
                      </div>
                      <span className="runtime-pick-sub">
                        Opus / Sonnet / Fable · 1M max context enforced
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
                      {familyList.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.provider} · {f.label}
                        </option>
                      ))}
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
                  onKeyDown={(e) => e.key === "Enter" && handleCreateGroup()}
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
                        border: newGroupColor === c ? "2px solid var(--text)" : "2px solid transparent",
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
              <button className="btn btn-primary" onClick={handleCreateGroup}>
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
                  <div className="discovered-list">
                    {filteredDiscovered.map((d) => (
                      <div
                        key={`${d.runtime}:${d.session_id}`}
                        className={`discovered-row ${bindSessionId === d.session_id ? "selected" : ""}`}
                        onClick={() => {
                          setBindSessionId(d.session_id);
                          setBindRuntime(d.runtime);
                          setBindLabel(d.title.slice(0, 48));
                          setBindCwd(d.cwd);
                          setBindSpawnNew(false);
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                          <strong style={{ fontSize: 13 }}>{d.title}</strong>
                          <span className={`badge badge-${d.runtime}`}>{d.runtime}</span>
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            fontFamily: "var(--font-mono)",
                            color: "var(--text-muted)",
                          }}
                        >
                          {d.session_id} {d.cwd ? `· ${d.cwd}` : ""}
                        </div>
                      </div>
                    ))}
                    {filteredDiscovered.length === 0 && (
                      <div style={{ padding: 14, color: "var(--text-muted)", fontSize: 12.5 }}>
                        No matching local sessions found.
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
                    {groups.map((g) => (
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
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setShowBindModal(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={handleBindSubmit}>
                Bind Session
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
                Sends in parallel to all running sessions in <strong>{broadcastGroup.name}</strong> (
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
                    placeholder="e.g. antigravity, claude, gemini_2"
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
                        ? "opus, sonnet, haiku..."
                        : "flash_lite, flash, pro..."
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
                  onClick={() => handleOpenNative("terminal")}
                >
                  <ExternalLink size={12} />
                  Open in Terminal
                </button>
                {editingSession.runtime === "claude" && (
                  <button
                    className="btn btn-sm"
                    onClick={() => handleOpenNative("desktop")}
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
                onClick={handleSaveSessionSettings}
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
