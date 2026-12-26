import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent } from "react";
import {
  ArrowDown,
  Bell,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  FolderMinus,
  Gauge,
  History,
  ImagePlus,
  KeyRound,
  ListEnd,
  MoreHorizontal,
  MoveHorizontal,
  Navigation,
  NotebookPen,
  Pause,
  Pencil,
  Play,
  Quote,
  RefreshCw,
  Search,
  Send,
  Settings2,
  SlidersHorizontal,
  Square,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import {
  formatHistoryThreshold,
  getCollapseThresholdMinutes,
  getHideThresholdMinutes,
  getIgnoreThresholdMinutes,
} from "../historyTime";
import { requestNotificationPermission } from "../notify";
import { HistoryFilterControls } from "./HistoryFilterControls";
import {
  ChatWidthControls,
  formatChatWidthLabel,
  getChatLayoutStyle,
  nextChatWidthMode,
  resolveChatWidthMode,
} from "./ChatWidthControls";
import { MacroBar } from "./MacroBar";
import { MarkdownBody } from "./MarkdownBody";
import type {
  AttachmentItem,
  BoundSession,
  ChatFontFamily,
  ChatFontSize,
  ChatSettings,
  ClaudeAuthStatus,
  ModelsCatalog,
  PinnedMessage,
  ProviderBillingMode,
  SessionContextInfo,
  TranscriptTurn,
  TurnStats,
  UiGroup,
} from "../types";

export interface QueuedTurn {
  text: string;
  attachments: AttachmentItem[];
}

type HistoryFilterMode = "filtered" | "recent" | "all";
const RECENT_MESSAGES_COUNT = 5;

interface Props {
  session: BoundSession;
  isSplitPane?: boolean;
  allSessions: BoundSession[];
  orderedGroups: UiGroup[];
  otherSessionId?: string;
  splitOpen: boolean;
  notesGroupId: string;
  turns: TranscriptTurn[];
  ignoredOlderCount?: number;
  isStreaming: boolean;
  isLoading: boolean;
  error: string;
  queuedMessages: QueuedTurn[];
  draft: string;
  pendingAttachments: AttachmentItem[];
  pins: PinnedMessage[];
  contextInfo?: SessionContextInfo;
  modelsCatalog: ModelsCatalog | null;
  claudeAuth: ClaudeAuthStatus | null;
  claudeLoginMsg: string;
  chatSettings: ChatSettings;
  billingMode?: ProviderBillingMode;
  refreshTick: number;
  nowMs: number;
  onDraftChange: (val: string) => void;
  onAttachmentsChange: (updater: (prev: AttachmentItem[]) => AttachmentItem[]) => void;
  onSubmitOrQueue: () => void;
  onSendMacroNow: (text: string) => void;
  onSteer: () => void;
  onSteerQueuedItem: (index: number) => void;
  onSteerAllQueued: () => void;
  onCancelQueuedItem: (index: number) => void;
  onCancelAllQueued: () => void;
  onStart: () => void;
  onStop: () => void;
  onInterrupt: () => void;
  onMoveGroup: (groupId: string) => void;
  onRename: (nextLabel: string) => Promise<void>;
  onUnbind: () => void;
  onOpenSettings: () => void;
  onOpenNative: (mode: "terminal" | "desktop") => void;
  onReloadTranscript: () => void;
  onRefreshContext: () => void;
  onQuickModelSelect: (modelId: string) => Promise<void>;
  onQuickEffortSelect: (effortLevel: string) => Promise<void>;
  onTogglePin: (turnKey: string, turn: TranscriptTurn) => Promise<void>;
  onDeletePin: (pinId: string) => Promise<void>;
  onToggleSplit?: () => void;
  onChangeSplitSession?: (sessionId: string) => void;
  onCloseSplit?: () => void;
  onToggleNotes: () => void;
  onUpdateChatSettings: (patch: Partial<ChatSettings>) => void;
  onClaudeLogin: () => void;
  onRecheckClaudeAuth: () => void;
  onSetError: (msg: string) => void;
}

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

function formatTurnStats(stats?: TurnStats, showDollarCost = false): string {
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
  if (showDollarCost && typeof stats.cost_usd === "number" && stats.cost_usd > 0) {
    parts.push(`$${stats.cost_usd.toFixed(stats.cost_usd < 0.01 ? 4 : 2)}`);
  }
  return parts.join(" · ");
}

function formatRelativeAgeFromMs(tsMs: number | null, rawTs?: string, nowMs = Date.now()): string {
  if (tsMs === null) return rawTs ? rawTs.slice(11, 19) : "";
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 45) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function parseTimestampMs(ts?: string): number | null {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed reading image file"));
    reader.readAsDataURL(file);
  });
}

interface TurnCardProps {
  turn: TranscriptTurn;
  turnKey: string;
  runtime: BoundSession["runtime"];
  cwd: string;
  isCollapsed: boolean;
  isPinned: boolean;
  isCopied: boolean;
  searchMatch: boolean;
  showDollarCost: boolean;
  relTime: string;
  onExpand: (key: string) => void;
  onToggleCollapse: (key: string, currentCollapsed: boolean) => void;
  onTogglePin: (key: string, turn: TranscriptTurn) => void;
  onCopy: (key: string, text: string) => void;
  onQuote: (text: string) => void;
}

const TurnCard = React.memo(function TurnCard({
  turn: t,
  turnKey,
  runtime,
  cwd,
  isCollapsed,
  isPinned,
  isCopied,
  searchMatch,
  showDollarCost,
  relTime,
  onExpand,
  onToggleCollapse,
  onTogglePin,
  onCopy,
  onQuote,
}: TurnCardProps) {
  const previewLine = isCollapsed
    ? (t.text || (t.tools.length > 0 ? t.tools.join(", ") : "(screenshot)"))
        .replace(/\s+/g, " ")
        .trim()
    : "";
  const statsText = t.role === "assistant" ? formatTurnStats(t.stats, showDollarCost) : "";

  return (
    <div
      className={`turn-card ${t.role} rt-${runtime} ${t.error ? "error" : ""} ${
        isCollapsed ? "collapsed" : ""
      } ${searchMatch ? "search-match" : ""}`}
      onClick={isCollapsed ? () => onExpand(turnKey) : undefined}
    >
      <div className="turn-header">
        <span className="turn-role">
          <button
            className="turn-action-btn"
            style={{ padding: "1px 3px" }}
            title={isCollapsed ? "Expand message" : "Collapse message"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(turnKey, isCollapsed);
            }}
          >
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
          {t.role === "user" ? "You" : runtime === "claude" ? "Claude" : "Antigravity"}
          {t.streaming && <span className="badge badge-state-busy">streaming</span>}
          {statsText && !t.streaming && <span className="stats-pill">{statsText}</span>}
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
                    onTogglePin(turnKey, t);
                  }}
                >
                  <Star size={11} fill={isPinned ? "currentColor" : "none"} />
                </button>
                <button
                  className="turn-action-btn"
                  title="Copy message"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCopy(turnKey, t.text);
                  }}
                >
                  {isCopied ? <Check size={11} /> : <Copy size={11} />}
                  <span>{isCopied ? "Copied" : "Copy"}</span>
                </button>
                <button
                  className="turn-action-btn"
                  title="Quote into composer"
                  onClick={(e) => {
                    e.stopPropagation();
                    onQuote(t.text);
                  }}
                >
                  <Quote size={11} />
                  <span>Quote</span>
                </button>
              </>
            )}
          </div>
          {t.timestamp && (
            <span style={{ fontFamily: "var(--font-mono)", fontSize: 11 }} title={t.timestamp}>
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
          {t.text && <MarkdownBody text={t.text} baseCwd={cwd} />}
        </>
      )}
    </div>
  );
});

function areSessionPanePropsEqual(prev: Props, next: Props): boolean {
  return (
    prev.session === next.session &&
    prev.isSplitPane === next.isSplitPane &&
    prev.allSessions === next.allSessions &&
    prev.orderedGroups === next.orderedGroups &&
    prev.otherSessionId === next.otherSessionId &&
    prev.splitOpen === next.splitOpen &&
    prev.notesGroupId === next.notesGroupId &&
    prev.turns === next.turns &&
    prev.ignoredOlderCount === next.ignoredOlderCount &&
    prev.isStreaming === next.isStreaming &&
    prev.isLoading === next.isLoading &&
    prev.error === next.error &&
    prev.queuedMessages === next.queuedMessages &&
    prev.draft === next.draft &&
    prev.pendingAttachments === next.pendingAttachments &&
    prev.pins === next.pins &&
    prev.contextInfo === next.contextInfo &&
    prev.modelsCatalog === next.modelsCatalog &&
    prev.claudeAuth === next.claudeAuth &&
    prev.claudeLoginMsg === next.claudeLoginMsg &&
    prev.chatSettings === next.chatSettings &&
    prev.billingMode === next.billingMode &&
    prev.refreshTick === next.refreshTick &&
    prev.nowMs === next.nowMs
  );
}

export const SessionChatPane = React.memo(function SessionChatPane({
  session,
  isSplitPane = false,
  allSessions,
  orderedGroups,
  otherSessionId,
  splitOpen,
  notesGroupId,
  turns,
  ignoredOlderCount = 0,
  isStreaming,
  isLoading,
  error,
  queuedMessages,
  draft,
  pendingAttachments,
  pins,
  contextInfo: ctx,
  modelsCatalog,
  claudeAuth,
  claudeLoginMsg,
  chatSettings,
  billingMode = "subscription",
  refreshTick,
  nowMs,
  onDraftChange,
  onAttachmentsChange,
  onSubmitOrQueue,
  onSendMacroNow,
  onSteer,
  onSteerQueuedItem,
  onSteerAllQueued,
  onCancelQueuedItem,
  onCancelAllQueued,
  onStart,
  onStop,
  onInterrupt,
  onMoveGroup,
  onRename,
  onUnbind,
  onOpenSettings,
  onOpenNative,
  onReloadTranscript,
  onRefreshContext,
  onQuickModelSelect,
  onQuickEffortSelect,
  onTogglePin,
  onDeletePin,
  onToggleSplit,
  onChangeSplitSession,
  onCloseSplit,
  onToggleNotes,
  onUpdateChatSettings,
  onClaudeLogin,
  onRecheckClaudeAuth,
  onSetError,
}: Props) {
  const sid = session.session_id;
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [composerPopover, setComposerPopover] = useState<
    "none" | "model" | "reasoning" | "context" | "options"
  >("none");
  const [renamingTitle, setRenamingTitle] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const [copiedTurnKey, setCopiedTurnKey] = useState("");
  const [historyMode, setHistoryMode] = useState<HistoryFilterMode>("filtered");
  const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({});
  const [pinsExpanded, setPinsExpanded] = useState(true);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  const nearBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const feedInnerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const composerControlsRef = useRef<HTMLDivElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setShowHeaderMenu(false);
    setRenamingTitle(false);
    setComposerPopover("none");
    setHistoryMode("filtered");
    setCollapsedTurns({});
    nearBottomRef.current = true;
    setShowJumpLatest(false);
  }, [sid]);

  // Ctrl+F opens search on primary pane
  useEffect(() => {
    if (isSplitPane) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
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
  }, [isSplitPane, showSearch]);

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

  const pinScrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !nearBottomRef.current) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    window.requestAnimationFrame(() => {
      if (scrollRef.current && nearBottomRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        lastScrollTopRef.current = scrollRef.current.scrollTop;
      }
      programmaticScrollRef.current = false;
    });
  }, []);

  useEffect(() => {
    pinScrollToBottom();
  }, [turns, sid, historyMode, pinScrollToBottom]);

  // Keep pinned to bottom whenever streamed content, images, or composer height changes resize the feed
  useEffect(() => {
    const inner = feedInnerRef.current;
    const scroller = scrollRef.current;
    if (!inner || !scroller || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (nearBottomRef.current) {
        pinScrollToBottom();
      } else {
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        setShowJumpLatest(dist >= 110);
      }
    });
    ro.observe(inner);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [pinScrollToBottom, sid]);

  const handleScrollMessages = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (programmaticScrollRef.current) {
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    const curTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = curTop;

    const dist = el.scrollHeight - curTop - el.clientHeight;
    // If already pinned to bottom, only unpin when the user genuinely scrolls UP —
    // never merely because a streaming response or composer resize increased scrollHeight.
    if (nearBottomRef.current) {
      if (curTop < prevTop - 4 && dist >= 80) {
        nearBottomRef.current = false;
        setShowJumpLatest(true);
      }
      return;
    }
    if (dist < 80) {
      nearBottomRef.current = true;
      setShowJumpLatest(false);
    } else {
      setShowJumpLatest(true);
    }
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    setShowJumpLatest(false);
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    window.setTimeout(() => {
      if (scrollRef.current) {
        lastScrollTopRef.current = scrollRef.current.scrollTop;
      }
      programmaticScrollRef.current = false;
    }, 350);
  };

  const submitAndPin = () => {
    nearBottomRef.current = true;
    setShowJumpLatest(false);
    onSubmitOrQueue();
  };

  const startInlineRename = () => {
    setRenameDraft(session.label || session.discovered_title || "");
    setRenamingTitle(true);
  };

  const commitInlineRename = async () => {
    const nextName = renameDraft.trim();
    setRenamingTitle(false);
    if (!nextName || nextName === session.label) return;
    await onRename(nextName);
  };

  const copySessionId = () => {
    navigator.clipboard?.writeText(sid).catch(() => {});
    setCopiedId(true);
    window.setTimeout(() => setCopiedId(false), 1200);
  };

  const copyTurnText = useCallback((key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedTurnKey(key);
    window.setTimeout(() => setCopiedTurnKey((cur) => (cur === key ? "" : cur)), 1300);
  }, []);

  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const onDraftChangeRef = useRef(onDraftChange);
  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  const onTogglePinRef = useRef(onTogglePin);
  useEffect(() => {
    onTogglePinRef.current = onTogglePin;
  }, [onTogglePin]);

  const quoteTurnToComposer = useCallback((text: string) => {
    const excerpt = text
      .trim()
      .split("\n")
      .slice(0, 4)
      .map((l) => `> ${l}`)
      .join("\n");
    const cur = draftRef.current;
    const next = cur.trim() ? `${cur.trim()}\n\n${excerpt}\n\n` : `${excerpt}\n\n`;
    onDraftChangeRef.current(next);
    window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
  }, []);

  const handleExpandTurn = useCallback((key: string) => {
    setCollapsedTurns((prev) => ({ ...prev, [key]: false }));
  }, []);

  const handleToggleCollapseTurn = useCallback((key: string, currentCollapsed: boolean) => {
    setCollapsedTurns((prev) => ({ ...prev, [key]: !currentCollapsed }));
  }, []);

  const handleTogglePinTurn = useCallback((key: string, turn: TranscriptTurn) => {
    void onTogglePinRef.current(key, turn);
  }, []);

  const uploadFiles = async (files: FileList | File[]) => {
    const imgFiles = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (imgFiles.length === 0) return;
    setUploadingImage(true);
    onSetError("");
    try {
      const uploaded: AttachmentItem[] = [];
      for (const file of imgFiles) {
        const dataUrl = await readFileAsDataUrl(file);
        const res = await api.uploadImage(
          file.name || "screenshot.png",
          file.type || "image/png",
          dataUrl
        );
        uploaded.push({ name: res.name, path: res.path, url: res.url });
      }
      onAttachmentsChange((prev) => [...prev, ...uploaded]);
    } catch (e) {
      onSetError(e instanceof Error ? e.message : String(e));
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
      void uploadFiles(imgs);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  };

  const removeAttachment = (idx: number) => {
    onAttachmentsChange((prev) => prev.filter((_, i) => i !== idx));
  };

  const pinMapByKey = useMemo(() => {
    const m: Record<string, PinnedMessage> = {};
    for (const p of pins) m[p.turn_key] = p;
    return m;
  }, [pins]);

  // Pre-parse ISO timestamps once per turns update so 30s age ticks do O(1) subtraction instead of 3x Date.parse
  const parsedTurnTimes = useMemo(() => turns.map((t) => parseTimestampMs(t.timestamp)), [turns]);

  const { visibleTurns, hiddenCount, autoCollapsedCount, clientIgnoredCount, inScopeTotal } =
    useMemo(() => {
      let hidden = 0;
      let collapsedCnt = 0;
      let ignoredCnt = 0;
      const ignoreMin = getIgnoreThresholdMinutes(chatSettings);
      const hideMin = getHideThresholdMinutes(chatSettings);
      const collapseMin = getCollapseThresholdMinutes(chatSettings);

      // Step 1: Hard-ignore turns older than ignoreMin (never rendered in UI frame)
      const inScope: Array<{ turn: TranscriptTurn; index: number; tsMs: number | null }> = [];
      turns.forEach((t, idx) => {
        const isLive = Boolean(t.streaming);
        const tsMs = parsedTurnTimes[idx];
        const ageMin = tsMs !== null ? Math.max(0, (nowMs - tsMs) / 60000) : null;
        if (ignoreMin !== undefined && !isLive && ageMin !== null && ageMin > ignoreMin) {
          ignoredCnt++;
          return;
        }
        inScope.push({ turn: t, index: idx, tsMs });
      });

      const recentStartPos = Math.max(0, inScope.length - RECENT_MESSAGES_COUNT);
      const items: Array<{
        turn: TranscriptTurn;
        index: number;
        key: string;
        tsMs: number | null;
        isCollapsed: boolean;
      }> = [];

      inScope.forEach(({ turn: t, index: idx, tsMs }, pos) => {
        const key = `${sid}:${idx}:${t.timestamp || ""}`;
        const ageMin = tsMs !== null ? Math.max(0, (nowMs - tsMs) / 60000) : null;
        const isLive = Boolean(t.streaming);

        if (historyMode === "recent") {
          if (!isLive && pos < recentStartPos) {
            hidden++;
            return;
          }
          const isCollapsed = key in collapsedTurns ? Boolean(collapsedTurns[key]) : false;
          items.push({ turn: t, index: idx, key, tsMs, isCollapsed });
          return;
        }

        if (
          historyMode === "filtered" &&
          !isLive &&
          chatSettings.hideEnabled &&
          hideMin > 0 &&
          ageMin !== null &&
          ageMin > hideMin
        ) {
          hidden++;
          return;
        }

        const defaultCollapsed =
          historyMode === "filtered" &&
          !isLive &&
          chatSettings.collapseEnabled &&
          collapseMin > 0 &&
          ageMin !== null &&
          ageMin > collapseMin;

        const isCollapsed =
          key in collapsedTurns ? Boolean(collapsedTurns[key]) : defaultCollapsed;
        if (defaultCollapsed && isCollapsed) collapsedCnt++;
        items.push({ turn: t, index: idx, key, tsMs, isCollapsed });
      });

      return {
        visibleTurns: items,
        hiddenCount: hidden,
        autoCollapsedCount: collapsedCnt,
        clientIgnoredCount: ignoredCnt,
        inScopeTotal: inScope.length,
      };
    }, [turns, parsedTurnTimes, sid, nowMs, historyMode, chatSettings, collapsedTurns]);

  const totalIgnoredOlder = Math.max(ignoredOlderCount, clientIgnoredCount);
  const hideLabel = formatHistoryThreshold(
    chatSettings.hideOlderMinutes,
    chatSettings.hideOlderUnit
  );
  const collapseLabel = formatHistoryThreshold(
    chatSettings.collapseOlderMinutes,
    chatSettings.collapseOlderUnit
  );
  const ignoreLabel = formatHistoryThreshold(
    chatSettings.ignoreOlderValue ?? 1,
    chatSettings.ignoreOlderUnit ?? "days"
  );

  const searchLower = showSearch ? searchQuery.trim().toLowerCase() : "";
  const displayedTurns = useMemo(() => {
    if (!searchLower) return visibleTurns;
    return visibleTurns.filter(
      ({ turn }) =>
        turn.text.toLowerCase().includes(searchLower) ||
        turn.tools.some((tool) => tool.toLowerCase().includes(searchLower))
    );
  }, [visibleTurns, searchLower]);

  const recentDisplayCount = Math.min(RECENT_MESSAGES_COUNT, inScopeTotal);

  const handleShowRecentMessages = () => {
    nearBottomRef.current = true;
    setHistoryMode("recent");
    setCollapsedTurns({});
  };

  const handleShowAllMessages = () => {
    nearBottomRef.current = true;
    setHistoryMode("all");
    setCollapsedTurns({});
  };

  const handleReapplyHistoryFilter = () => {
    setHistoryMode("filtered");
    setCollapsedTurns({});
  };

  const handleChatSettingsPatch = (patch: Partial<ChatSettings>) => {
    onUpdateChatSettings(patch);
    if (
      patch.collapseEnabled !== undefined ||
      patch.hideEnabled !== undefined ||
      patch.collapseOlderMinutes !== undefined ||
      patch.collapseOlderUnit !== undefined ||
      patch.hideOlderMinutes !== undefined ||
      patch.hideOlderUnit !== undefined
    ) {
      setHistoryMode("filtered");
    }
  };

  const groupById = useMemo(() => {
    const m = new Map<string, UiGroup>();
    for (const g of orderedGroups) m.set(g.group_id, g);
    return m;
  }, [orderedGroups]);

  const activeGrp = groupById.get(session.group_id || "default");
  const isPaused = session.desired_state === "stopped";

  const providerLabel = ctx?.provider || (session.runtime === "claude" ? "Claude" : "Gemini");
  const modelLabel =
    ctx?.model_display && ctx.model_display !== "Default"
      ? ctx.model_display
      : session.model || "Default";
  const activeEffort = session.effort || ctx?.effective_effort || ctx?.inferred_effort || "";
  const ctxPct = ctx?.available ? ctx.context_percent : 0;
  const ctxFillPct = ctxPct > 0 ? Math.max(3, Math.min(100, ctxPct)) : 0;
  const ctxColorClass = ctxPct >= 90 ? "err" : ctxPct >= 70 ? "warn" : "ok";
  const catalogForRuntime =
    session.runtime === "claude" ? modelsCatalog?.claude : modelsCatalog?.agy;
  const families = catalogForRuntime?.families || [];
  const effortChoices = catalogForRuntime?.efforts || [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];

  return (
    <main className="main-pane" style={getChatLayoutStyle(chatSettings)}>
      {/* Header */}
      <div className="pane-header">
        <div className="pane-header-info">
          <div className="pane-title-row">
            <span className={`badge badge-${session.runtime}`}>{session.runtime}</span>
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
                {session.label || session.discovered_title || "Session"}
              </span>
            )}
            <span
              className={`badge pane-status-badge ${
                isStreaming || session.busy
                  ? "badge-state-busy"
                  : isPaused
                  ? "badge-state-stopped"
                  : "badge-state-running"
              }`}
            >
              {isStreaming || session.busy ? "working" : isPaused ? "paused" : "running"}
            </span>
          </div>
          <div className="pane-sub">
            <button
              className="mono-chip"
              onClick={copySessionId}
              title={`Click to copy full session ID:\n${sid}`}
            >
              <Copy size={10} style={{ marginRight: 4, flexShrink: 0 }} />
              {copiedId ? "Copied!" : sid.slice(0, 8)}
            </button>
            {session.agent_id && (
              <span className="tool-pill" style={{ flexShrink: 0 }}>
                @{session.agent_id}
              </span>
            )}
            {session.cwd && (
              <span className="pane-sub-cwd" title={session.cwd}>
                {session.cwd}
              </span>
            )}
          </div>
        </div>

        <div className="pane-actions pane-actions-lg">
          {isSplitPane && onChangeSplitSession ? (
            <select
              className="select hdr-select split-session-select"
              value={sid}
              onChange={(e) => onChangeSplitSession(e.target.value)}
              title="Switch session in split pane"
            >
              {allSessions
                .filter((s) => s.session_id !== otherSessionId)
                .map((s) => (
                  <option key={s.session_id} value={s.session_id}>
                    [{s.runtime}] {s.label || s.session_id.slice(0, 10)}
                  </option>
                ))}
            </select>
          ) : (
            <div className="hdr-group-wrap" title="Assign session to group">
              <span
                className="group-color hdr-group-dot"
                style={{ background: activeGrp?.color || "var(--accent)" }}
              />
              <select
                className="select hdr-select hdr-group-select"
                value={session.group_id || "default"}
                onChange={(e) => onMoveGroup(e.target.value)}
                aria-label="Session group"
              >
                {orderedGroups.map((g) => (
                  <option key={g.group_id} value={g.group_id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {!isSplitPane && onToggleSplit && (
            <button
              className={`btn hdr-btn ${splitOpen ? "btn-primary" : ""}`}
              onClick={onToggleSplit}
              disabled={allSessions.length < 2}
              title="Toggle 2-up Side-by-Side Split View"
            >
              <Columns2 size={15} />
              <span className="hdr-btn-text">Split</span>
            </button>
          )}

          <button
            className={`btn hdr-btn ${
              notesGroupId && notesGroupId === (session.group_id || "default") ? "btn-primary" : ""
            }`}
            onClick={onToggleNotes}
            title="Toggle Group Notes scratchpad inside AgentWatch"
          >
            <NotebookPen size={15} />
            <span className="hdr-btn-text">Notes</span>
          </button>

          <button
            className={`btn hdr-btn hdr-btn-icon ${
              resolveChatWidthMode(chatSettings) === "full" || chatSettings.chatHorizontalScroll
                ? "btn-primary"
                : ""
            }`}
            onClick={() => {
              const cur = resolveChatWidthMode(chatSettings);
              const next = nextChatWidthMode(cur);
              handleChatSettingsPatch({
                chatWidthMode: next,
                ...(next === "standard"
                  ? { chatWidthPx: 880 }
                  : next === "wide"
                  ? { chatWidthPx: 1240 }
                  : {}),
              });
            }}
            title={`Chat width: ${formatChatWidthLabel(chatSettings)}${
              chatSettings.chatHorizontalScroll ? " (H-Scroll ON)" : ""
            } — click to cycle 880px / Wide / Full`}
          >
            <MoveHorizontal size={15} />
          </button>

          <button
            className={`btn hdr-btn hdr-btn-icon ${showSearch ? "btn-primary" : ""}`}
            onClick={() => {
              setShowSearch((v) => !v);
              if (!showSearch) window.setTimeout(() => searchInputRef.current?.focus(), 30);
              else setSearchQuery("");
            }}
            title="Search inside this chat"
          >
            <Search size={15} />
          </button>

          <span className="pane-actions-sep" />

          {isPaused ? (
            <button
              className="btn hdr-btn hdr-btn-lifecycle btn-start"
              onClick={onStart}
              title="Resume this paused session"
            >
              <Play size={15} />
              <span className="hdr-lifecycle-text">Resume</span>
            </button>
          ) : (
            <button
              className="btn hdr-btn hdr-btn-lifecycle btn-pause"
              onClick={onStop}
              title="Pause this session (benches it from broadcasts & sends until resumed)"
            >
              <Pause size={15} />
              <span className="hdr-lifecycle-text">Pause</span>
            </button>
          )}

          <div className="hdr-more-anchor" ref={headerMenuRef}>
            <button
              className={`btn hdr-btn hdr-btn-icon ${showHeaderMenu ? "active" : ""}`}
              onClick={() => setShowHeaderMenu((v) => !v)}
              title="More session actions (Rename, Settings, Open Native, Reload, Unbind)"
              aria-expanded={showHeaderMenu}
            >
              <MoreHorizontal size={16} />
            </button>

            {showHeaderMenu && (
              <div className="hdr-more-menu" role="menu">
                {isSplitPane && (
                  <>
                    <div className="hdr-more-group-row">
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Group</span>
                      <select
                        className="select"
                        style={{ flex: 1, padding: "3px 6px", fontSize: 12 }}
                        value={session.group_id || "default"}
                        onChange={(e) => {
                          onMoveGroup(e.target.value);
                          setShowHeaderMenu(false);
                        }}
                      >
                        {orderedGroups.map((g) => (
                          <option key={g.group_id} value={g.group_id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="hdr-more-sep" />
                  </>
                )}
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
                    onOpenSettings();
                  }}
                >
                  <SlidersHorizontal size={14} />
                  <span>Session Settings…</span>
                </button>
                <button
                  className="hdr-more-item"
                  onClick={() => {
                    setShowHeaderMenu(false);
                    onOpenNative(session.runtime === "claude" ? "desktop" : "terminal");
                  }}
                >
                  <ExternalLink size={14} />
                  <span>
                    {session.runtime === "claude"
                      ? "Open in Claude Desktop"
                      : "Open in Native Terminal"}
                  </span>
                </button>
                {session.runtime === "claude" && (
                  <button
                    className="hdr-more-item"
                    onClick={() => {
                      setShowHeaderMenu(false);
                      onOpenNative("terminal");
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
                    onReloadTranscript();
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
                {session.group_id && session.group_id !== "unsorted" && (
                  <button
                    className="hdr-more-item"
                    onClick={() => {
                      setShowHeaderMenu(false);
                      onMoveGroup("unsorted");
                    }}
                  >
                    <FolderMinus size={14} />
                    <span>Remove from Group (→ Unsorted)</span>
                  </button>
                )}
                <button
                  className="hdr-more-item danger"
                  onClick={() => {
                    setShowHeaderMenu(false);
                    onUnbind();
                  }}
                >
                  <Trash2 size={14} />
                  <span>Unbind Session</span>
                </button>
              </div>
            )}
          </div>

          {isSplitPane && onCloseSplit && (
            <button
              className="btn hdr-btn hdr-btn-icon btn-ghost"
              onClick={onCloseSplit}
              title="Close Split View"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Search Strip */}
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
          <span
            style={{
              fontSize: 11.5,
              fontFamily: "var(--font-mono)",
              color: "var(--text-muted)",
            }}
          >
            {searchLower
              ? `${displayedTurns.length} match${displayedTurns.length === 1 ? "" : "es"}`
              : `${visibleTurns.length} msgs`}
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

      {/* Pinned Strip */}
      {pins.length > 0 && (
        <div className="pinned-strip">
          <div className="pinned-strip-header" onClick={() => setPinsExpanded((v) => !v)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Star size={12} fill="currentColor" />
              Pinned ({pins.length})
            </span>
            <span>{pinsExpanded ? "hide" : "show"}</span>
          </div>
          {pinsExpanded &&
            pins.map((p) => (
              <div className="pinned-item" key={p.pin_id}>
                <span
                  className="pinned-item-text"
                  title={p.full_text}
                  onClick={() => copyTurnText(p.pin_id, p.full_text)}
                >
                  <strong>{p.role === "user" ? "You" : session.runtime}:</strong> {p.excerpt}
                </span>
                <button
                  className="btn btn-ghost btn-icon"
                  style={{ padding: 2 }}
                  title="Unpin"
                  onClick={() => void onDeletePin(p.pin_id)}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
        </div>
      )}

      {/* Messages Feed */}
      <div
        className={`messages-container chat-font-${chatSettings.fontFamily} chat-size-${chatSettings.fontSize}`}
      >
        <div
          className={`messages-scroll ${chatSettings.chatHorizontalScroll ? "hscroll-enabled" : ""}`}
          ref={scrollRef}
          onScroll={handleScrollMessages}
        >
          <div className="messages-feed-inner" ref={feedInnerRef}>
          {error && <div className="inline-error">{error}</div>}
          {isLoading && turns.length === 0 && (
            <div style={{ textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
              Loading session transcript...
            </div>
          )}

          {(hiddenCount > 0 || autoCollapsedCount > 0 || historyMode !== "filtered") &&
            inScopeTotal > 0 && (
              <div className="age-filter-banner">
                <span>
                  {historyMode === "all"
                    ? `Showing all ${inScopeTotal} loaded messages (hide/collapse filter bypassed)`
                    : historyMode === "recent"
                    ? hiddenCount > 0
                      ? `Showing last ${recentDisplayCount} of ${inScopeTotal} messages (${hiddenCount} older hidden)`
                      : `Showing last ${recentDisplayCount} message${recentDisplayCount === 1 ? "" : "s"}`
                    : [
                        hiddenCount > 0
                          ? `${hiddenCount} message${hiddenCount === 1 ? "" : "s"} hidden (>${hideLabel} old)`
                          : "",
                        autoCollapsedCount > 0
                          ? `${autoCollapsedCount} collapsed (>${collapseLabel} old)`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                </span>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {historyMode === "filtered" && (
                    <>
                      <button
                        className="btn btn-sm"
                        onClick={handleShowRecentMessages}
                        title={`Show the last ${RECENT_MESSAGES_COUNT} messages`}
                      >
                        <History size={12} />
                        Show Recent ({recentDisplayCount})
                      </button>
                      <button className="btn btn-sm btn-primary" onClick={handleShowAllMessages}>
                        <Eye size={12} />
                        Show All ({inScopeTotal})
                      </button>
                    </>
                  )}
                  {historyMode === "recent" && (
                    <>
                      {hiddenCount > 0 && (
                        <button className="btn btn-sm btn-primary" onClick={handleShowAllMessages}>
                          <Eye size={12} />
                          Show All ({inScopeTotal})
                        </button>
                      )}
                      <button className="btn btn-sm" onClick={handleReapplyHistoryFilter}>
                        Re-apply Filters
                      </button>
                    </>
                  )}
                  {historyMode === "all" && (
                    <>
                      {inScopeTotal > RECENT_MESSAGES_COUNT && (
                        <button
                          className="btn btn-sm"
                          onClick={handleShowRecentMessages}
                          title={`Trim back to the last ${RECENT_MESSAGES_COUNT} messages`}
                        >
                          <History size={12} />
                          Show Recent ({recentDisplayCount})
                        </button>
                      )}
                      <button className="btn btn-sm" onClick={handleReapplyHistoryFilter}>
                        Re-apply Filters
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

          {!isLoading && visibleTurns.length === 0 && hiddenCount === 0 && totalIgnoredOlder > 0 && (
            <div className="empty-state">
              <h3>No messages in the last {ignoreLabel}</h3>
              <p>
                {totalIgnoredOlder} older message{totalIgnoredOlder === 1 ? "" : "s"} skipped from
                rendering by your <strong>Don&apos;t render older than</strong> filter. Change the
                timeframe in Chat Options and refresh to populate them.
              </p>
              <button className="btn btn-sm" onClick={onReloadTranscript}>
                <RefreshCw size={12} />
                Refresh
              </button>
            </div>
          )}

          {!isLoading && visibleTurns.length === 0 && hiddenCount === 0 && totalIgnoredOlder === 0 && (
            <div className="empty-state">
              <h3>Ready to talk to {session.label || sid.slice(0, 8)}</h3>
              <p>
                Ask <em>"yo tell me what's going on in your chat"</em> or send any follow-up prompt
                directly into this {session.runtime} session.
              </p>
            </div>
          )}

          {displayedTurns.map(({ turn: t, key, tsMs, isCollapsed }) => (
            <TurnCard
              key={key}
              turn={t}
              turnKey={key}
              runtime={session.runtime}
              cwd={session.cwd}
              isCollapsed={isCollapsed}
              isPinned={Boolean(pinMapByKey[key])}
              isCopied={copiedTurnKey === key}
              searchMatch={Boolean(searchLower)}
              showDollarCost={billingMode === "api"}
              relTime={formatRelativeAgeFromMs(tsMs, t.timestamp, nowMs)}
              onExpand={handleExpandTurn}
              onToggleCollapse={handleToggleCollapseTurn}
              onTogglePin={handleTogglePinTurn}
              onCopy={copyTurnText}
              onQuote={quoteTurnToComposer}
            />
          ))}
          </div>
        </div>

        {showJumpLatest && (
          <button className="btn btn-sm btn-primary jump-latest-btn" onClick={jumpToLatest}>
            <ArrowDown size={13} />
            Latest
          </button>
        )}
      </div>

      {/* Composer */}
      <div className="composer-wrap">
        {session.runtime === "claude" && claudeAuth && !claudeAuth.loggedIn && (
          <div className="auth-banner">
            <span>
              {claudeLoginMsg ||
                "Claude Code CLI isn't logged in yet (separate from Claude Desktop). Sign in once to enable Claude turns."}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn btn-sm btn-primary" onClick={onClaudeLogin}>
                <KeyRound size={12} />
                Login to Claude CLI
              </button>
              <button className="btn btn-sm" onClick={onRecheckClaudeAuth}>
                <RefreshCw size={12} />
                Recheck
              </button>
            </div>
          </div>
        )}

        {isPaused && (
          <div className="stopped-banner">
            <span>This session is paused. Click Resume to send turns.</span>
            <button className="btn btn-sm btn-start" onClick={onStart}>
              <Play size={12} />
              Resume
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
                  disabled={session.desired_state === "stopped"}
                  onClick={onSteerAllQueued}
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
                    onClick={() => {
                      onCancelAllQueued();
                      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
                    }}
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
                    disabled={session.desired_state === "stopped"}
                    onClick={() => onSteerQueuedItem(i)}
                    title="Interrupt current turn and steer immediately with this message"
                  >
                    <Navigation size={11} />
                    <span>Steer</span>
                  </button>
                  <button
                    className="btn btn-ghost btn-icon"
                    onClick={() => {
                      onCancelQueuedItem(i);
                      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
                    }}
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
          disabled={session.desired_state === "stopped"}
          currentDraft={draft}
          contextVars={{
            session_id: sid,
            label: session.label || session.discovered_title,
            runtime: session.runtime,
            cwd: session.cwd,
          }}
          onInsert={(txt) => onDraftChange(draft.trim() ? `${draft.trim()}\n\n${txt}` : txt)}
          onSendNow={onSendMacroNow}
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
                : `Message ${session.label || session.runtime} session... (Ctrl+V or drop screenshots, Enter to send)`
            }
            value={draft}
            disabled={session.desired_state === "stopped"}
            onChange={(e) => onDraftChange(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && isStreaming) {
                e.preventDefault();
                onSteer();
              } else if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitAndPin();
              }
            }}
          />

          <div className="composer-footer" ref={composerControlsRef}>
            <div className="composer-footer-left">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void uploadFiles(e.target.files);
                    e.target.value = "";
                  }
                }}
              />
              <button
                className="composer-chip-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={session.desired_state === "stopped" || uploadingImage}
                title="Attach screenshot (or Ctrl+V / drag-and-drop)"
              >
                <ImagePlus size={13} />
                <span className="composer-chip-hide-split">{uploadingImage ? "..." : "Image"}</span>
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
                  title={`Model (${providerLabel}): ${ctx?.effective_model || session.model || "Session Default"} · Max Context 1M`}
                >
                  <Cpu size={12} style={{ flexShrink: 0 }} />
                  <span className="composer-chip-provider">{providerLabel}</span>
                  <span className="composer-chip-label">{modelLabel}</span>
                </button>

                {composerPopover === "model" && (
                  <div className="composer-popover composer-popover-left model-popover">
                    <div className="chat-options-header">
                      <span>Model ({session.runtime})</span>
                      <span className="badge badge-state-running">1M Max</span>
                    </div>
                    <button
                      className={`model-opt-btn ${!session.model ? "active" : ""}`}
                      onClick={() => {
                        setComposerPopover("none");
                        void onQuickModelSelect("");
                      }}
                    >
                      <span>Session Default</span>
                      {!session.model && <Check size={12} />}
                    </button>
                    {(() => {
                      const mainFams = families.filter((f) => (f.section || "main") === "main");
                      const moreFams = families.filter((f) => f.section === "overflow");
                      const renderModelOpt = (f: (typeof families)[number]) => {
                        const isActive =
                          session.model === f.id || session.model.startsWith(`${f.id}-`);
                        return (
                          <button
                            key={f.id}
                            className={`model-opt-btn ${isActive ? "active" : ""}`}
                            title={f.description || `${f.provider} · ${f.id}`}
                            onClick={() => {
                              setComposerPopover("none");
                              void onQuickModelSelect(f.id);
                            }}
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
                      };
                      return (
                        <>
                          {moreFams.length > 0 && (
                            <div className="model-section-label">Core Models</div>
                          )}
                          {mainFams.map(renderModelOpt)}
                          {moreFams.length > 0 && (
                            <>
                              <div className="model-section-label">More Models (5.5 / 5 / 4.x)</div>
                              {moreFams.map(renderModelOpt)}
                            </>
                          )}
                        </>
                      );
                    })()}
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
                      className={`model-opt-btn ${!session.effort ? "active" : ""}`}
                      onClick={() => {
                        setComposerPopover("none");
                        void onQuickEffortSelect("");
                      }}
                    >
                      <span>Default</span>
                      {!session.effort && <Check size={12} />}
                    </button>
                    {effortChoices.map((lvl) => (
                      <button
                        key={lvl}
                        className={`model-opt-btn ${session.effort === lvl ? "active" : ""}`}
                        onClick={() => {
                          setComposerPopover("none");
                          void onQuickEffortSelect(lvl);
                        }}
                      >
                        <span>{lvl.charAt(0).toUpperCase() + lvl.slice(1)}</span>
                        {session.effort === lvl && <Check size={12} />}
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
                      onRefreshContext();
                    }
                  }}
                  title="Inspect live context window details from this agent"
                >
                  <Gauge size={12} style={{ flexShrink: 0 }} />
                  <span className="composer-chip-hide-split">Context</span>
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
                  <div
                    className={`composer-popover ctx-popover ${
                      isSplitPane ? "" : "composer-popover-left"
                    }`}
                  >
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
                          onClick={onRefreshContext}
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
                          {ctx?.available ? formatCompactTokens(ctx.remaining_tokens) : "1.00M"}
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
                          {ctx?.effective_model || session.model || "session default"}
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
                    chatSettings.hideEnabled ||
                    chatSettings.ignoreEnabled
                      ? ""
                      : "btn-ghost"
                  }`}
                  onClick={() =>
                    setComposerPopover((p) => (p === "options" ? "none" : "options"))
                  }
                  title="Chat display options (message history filter, font style & size)"
                >
                  <Settings2 size={13} />
                </button>

                {composerPopover === "options" && (
                  <div className="chat-options-popover">
                    <div className="chat-options-header">
                      <span>Chat Options</span>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <button
                          className="btn btn-sm btn-ghost"
                          style={{ padding: "2px 6px", fontSize: 11 }}
                          onClick={handleShowRecentMessages}
                          title={`Show the last ${RECENT_MESSAGES_COUNT} messages`}
                        >
                          <History size={11} />
                          Recent ({recentDisplayCount})
                        </button>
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
                    </div>

                    <HistoryFilterControls
                      chatSettings={chatSettings}
                      onChange={handleChatSettingsPatch}
                      onApplyRefresh={onReloadTranscript}
                      compact
                    />

                    <div className="chat-opt-row">
                      <span className="chat-opt-label">Font Style</span>
                      <div className="chat-opt-segmented">
                        {(["sans", "mono", "serif"] as ChatFontFamily[]).map((ff) => (
                          <button
                            key={ff}
                            className={`chat-opt-seg-btn ${
                              chatSettings.fontFamily === ff ? "active" : ""
                            }`}
                            onClick={() => handleChatSettingsPatch({ fontFamily: ff })}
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
                            onClick={() => handleChatSettingsPatch({ fontSize: sz })}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <ChatWidthControls
                      chatSettings={chatSettings}
                      onChange={handleChatSettingsPatch}
                    />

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
                            handleChatSettingsPatch({ notificationsEnabled: on });
                          }}
                        />
                      </label>
                    </div>
                  </div>
                )}
              </div>

              {isStreaming && (
                <>
                  <button
                    className="btn btn-sm btn-stop"
                    onClick={onInterrupt}
                    title="Stop current turn only (keeps chat active and ready)"
                  >
                    <Square size={12} />
                    <span className="composer-chip-hide-split">Stop</span>
                  </button>
                  <button
                    className="btn btn-sm btn-steer"
                    onClick={onSteer}
                    disabled={
                      (!draft.trim() &&
                        pendingAttachments.length === 0 &&
                        queuedMessages.length === 0) ||
                      session.desired_state === "stopped"
                    }
                    title={
                      !draft.trim() &&
                      pendingAttachments.length === 0 &&
                      queuedMessages.length > 0
                        ? `Interrupt current turn and steer all ${queuedMessages.length} queued message(s) as one (Ctrl+Enter)`
                        : "Interrupt current turn and redirect immediately (Ctrl+Enter)"
                    }
                  >
                    <Navigation size={12} />
                    <span className="composer-chip-hide-split">Steer</span>
                  </button>
                </>
              )}
              <button
                className="btn btn-sm btn-primary composer-send-btn"
                onClick={submitAndPin}
                disabled={
                  (!draft.trim() && pendingAttachments.length === 0) ||
                  session.desired_state === "stopped"
                }
                title={isStreaming ? "Queue message for next turn (Enter)" : "Send message (Enter)"}
              >
                {isStreaming ? <ListEnd size={12} /> : <Send size={12} />}
                {isStreaming ? "Queue" : "Send"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}, areSessionPanePropsEqual);
