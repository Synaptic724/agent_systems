import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent } from "react";
import {
  ArrowDown,
  AtSign,
  Bell,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerUpRight,
  Eye,
  Hash,
  History,
  ImagePlus,
  Inbox,
  MoveHorizontal,
  Plus,
  Quote,
  Radio,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Star,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import {
  formatHistoryThreshold,
  getCollapseThresholdMinutes,
  getHideThresholdMinutes,
  getIgnoreThresholdMinutes,
} from "../historyTime";
import { requestNotificationPermission, sendDesktopNotification } from "../notify";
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
import type { FocusDmPayload } from "../App";
import type {
  AttachmentItem,
  BoundSession,
  ChatFontFamily,
  ChatFontSize,
  ChatSettings,
  HubMessage,
  HubOverview,
  PinnedMessage,
} from "../types";

interface Props {
  refreshTick: number;
  isActive?: boolean;
  chatSettings: ChatSettings;
  onChatSettingsChange: (patch: Partial<ChatSettings>) => void;
  focusDm?: FocusDmPayload | null;
  onFocusDmHandled?: () => void;
  onLiveEvent?: () => void;
  onRelayToSession?: (sessionId: string, prompt: string) => void;
}

type FeedTarget =
  | { scope: "room"; roomId: string }
  | { scope: "dm"; agentId: string }
  | { scope: "all" };

const HUB_KINDS = ["note", "request", "handoff", "status", "alert"] as const;
type HistoryFilterMode = "filtered" | "recent" | "all";
const RECENT_MESSAGES_COUNT = 5;
const UPLOAD_URL_RE = /\/api\/uploads\/[A-Za-z0-9._-]+/g;
const ATTACH_BLOCK_RE = /\n*\[Attached screenshot\(s\)[^\]]*\]/g;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed reading image file"));
    reader.readAsDataURL(file);
  });
}

function parseTimestampMs(ts?: string): number | null {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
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

function extractInlineImageUrls(text: string): { cleanText: string; imageUrls: string[] } {
  const matches = text.match(UPLOAD_URL_RE);
  if (!matches || matches.length === 0) {
    return { cleanText: text, imageUrls: [] };
  }
  const unique = Array.from(new Set(matches));
  const cleanText = text.replace(ATTACH_BLOCK_RE, "").trim();
  return { cleanText, imageUrls: unique };
}

function targetChannelKey(t: FeedTarget): string {
  if (t.scope === "room") return `hub:room:${t.roomId}`;
  if (t.scope === "dm") return `hub:dm:${t.agentId}`;
  return "hub:all";
}

function senderAccentClass(sender: string): string {
  const s = sender.toLowerCase();
  if (s === "mark" || s === "user") return "hub-sender-user";
  if (s.includes("claude")) return "hub-sender-claude";
  if (s.includes("gemini") || s.includes("antigravity") || s.includes("agy")) {
    return "hub-sender-agy";
  }
  return "";
}

interface HubMessageCardProps {
  msg: HubMessage;
  msgKey: string;
  isCollapsed: boolean;
  isPinned: boolean;
  isCopied: boolean;
  searchMatch: boolean;
  relTime: string;
  onExpand: (key: string) => void;
  onToggleCollapse: (key: string, currentCollapsed: boolean) => void;
  onTogglePin: (msg: HubMessage) => void;
  onCopy: (key: string, text: string) => void;
  onQuote: (msg: HubMessage) => void;
  onRelay: (msg: HubMessage) => void;
}

const HubMessageCard = React.memo(function HubMessageCard({
  msg: m,
  msgKey,
  isCollapsed,
  isPinned,
  isCopied,
  searchMatch,
  relTime,
  onExpand,
  onToggleCollapse,
  onTogglePin,
  onCopy,
  onQuote,
  onRelay,
}: HubMessageCardProps) {
  const { cleanText, imageUrls } = useMemo(() => extractInlineImageUrls(m.body), [m.body]);
  const previewLine = isCollapsed ? (cleanText || "(screenshot)").replace(/\s+/g, " ").trim() : "";
  const accentCls = senderAccentClass(m.sender);

  return (
    <div
      className={`hub-msg-card turn-card ${accentCls} ${isCollapsed ? "collapsed" : ""} ${
        searchMatch ? "search-match" : ""
      }`}
      onClick={isCollapsed ? () => onExpand(msgKey) : undefined}
    >
      <div className="turn-header">
        <div className="turn-role">
          <button
            className="turn-action-btn"
            style={{ padding: "1px 3px" }}
            title={isCollapsed ? "Expand message" : "Collapse message"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(msgKey, isCollapsed);
            }}
          >
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
          <span>{m.sender}</span>
          {m.scope === "room" ? (
            <span className="badge badge-room">#{m.room_id}</span>
          ) : m.scope === "dm" ? (
            <span className="badge badge-dm">→ {m.recipient}</span>
          ) : (
            <span className="badge badge-dm">event:{m.topic}</span>
          )}
          {m.kind && m.kind !== "note" && <span className="tool-pill">{m.kind}</span>}
        </div>

        <div className="turn-meta-right">
          <div className="turn-actions">
            <button
              className={`turn-action-btn ${isPinned ? "pinned" : ""}`}
              title={isPinned ? "Unpin message" : "Star / Pin message"}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(m);
              }}
            >
              <Star size={11} fill={isPinned ? "currentColor" : "none"} />
            </button>
            <button
              className="turn-action-btn"
              title="Copy message"
              onClick={(e) => {
                e.stopPropagation();
                onCopy(msgKey, m.body);
              }}
            >
              {isCopied ? <Check size={11} /> : <Copy size={11} />}
              <span>{isCopied ? "Copied" : "Copy"}</span>
            </button>
            <button
              className="turn-action-btn"
              title="Quote & @mention into composer"
              onClick={(e) => {
                e.stopPropagation();
                onQuote(m);
              }}
            >
              <Quote size={11} />
              <span>Quote</span>
            </button>
            <button
              className="turn-action-btn"
              title="Relay this message straight into an AgentWatch session"
              onClick={(e) => {
                e.stopPropagation();
                onRelay(m);
              }}
            >
              <CornerUpRight size={11} />
              <span>Relay</span>
            </button>
          </div>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11 }} title={m.created_at}>
            {m.stream_seq != null ? `#${m.stream_seq} · ` : ""}
            {relTime}
          </span>
        </div>
      </div>

      {isCollapsed ? (
        <div className="turn-collapsed-preview">{previewLine}</div>
      ) : (
        <>
          {imageUrls.length > 0 && (
            <div className="turn-attachments">
              {imageUrls.map((url, idx) => (
                <a key={url + idx} href={url} target="_blank" rel="noreferrer">
                  <img className="turn-attachment-img" src={url} alt="screenshot" />
                </a>
              ))}
            </div>
          )}
          {cleanText && <MarkdownBody text={cleanText} />}
        </>
      )}
    </div>
  );
});

export function MessageHub({
  refreshTick,
  isActive = true,
  chatSettings,
  onChatSettingsChange,
  focusDm,
  onFocusDmHandled,
  onLiveEvent,
  onRelayToSession,
}: Props) {
  const [overview, setOverview] = useState<HubOverview | null>(null);
  const [target, setTarget] = useState<FeedTarget>({ scope: "room", roomId: "general" });
  const [messages, setMessages] = useState<HubMessage[]>([]);
  const [ignoredOlderCount, setIgnoredOlderCount] = useState(0);
  const [showInactive, setShowInactive] = useState(true);
  const [liveConnected, setLiveConnected] = useState(false);
  const [sender, setSender] = useState("mark");
  const [msgKind, setMsgKind] = useState<string>("note");
  const [body, setBody] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentItem[]>([]);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  // Inner sidebar collapse & resizable width (mirrors AgentWatch)
  const [innerSidebarOpen, setInnerSidebarOpen] = useState<boolean>(() => {
    const raw = window.localStorage.getItem("agentcommand.mh_sidebar_open");
    return raw === "false" ? false : true;
  });
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const raw = Number(window.localStorage.getItem("agentcommand.mh_sidebar_width") || "295");
    return Number.isFinite(raw) && raw >= 200 && raw <= 480 ? raw : 295;
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.mh_sidebar_open", String(innerSidebarOpen));
  }, [innerSidebarOpen]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.mh_sidebar_width", String(sidebarWidth));
  }, [sidebarWidth]);

  const startResizeSidebar = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    setResizingSidebar(true);
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(200, Math.min(480, Math.round(startW + (ev.clientX - startX))));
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

  // Search, Pins, Collapse/Hide age filters, Copy, Scroll/Latest, Popovers
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pins, setPins] = useState<PinnedMessage[]>([]);
  const [pinsExpanded, setPinsExpanded] = useState(true);
  const [historyMode, setHistoryMode] = useState<HistoryFilterMode>("filtered");
  const [collapsedMsgs, setCollapsedMsgs] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState("");
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [composerPopover, setComposerPopover] = useState<"none" | "options" | "mentions">("none");

  // Create room modal
  const [showRoomModal, setShowRoomModal] = useState(false);
  const [newRoomId, setNewRoomId] = useState("");
  const [newRoomDesc, setNewRoomDesc] = useState("");

  // Relay-to-session modal
  const [relayMsg, setRelayMsg] = useState<HubMessage | null>(null);
  const [boundSessions, setBoundSessions] = useState<BoundSession[]>([]);
  const [relaySessionId, setRelaySessionId] = useState("");
  const [relayPrompt, setRelayPrompt] = useState("");

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const feedInnerRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerControlsRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const liveReloadTimer = useRef<number | null>(null);
  const lastFocusDmIdRef = useRef<number>(0);

  const channelKey = targetChannelKey(target);

  useEffect(() => {
    if (!focusDm || focusDm.id === lastFocusDmIdRef.current) return;
    lastFocusDmIdRef.current = focusDm.id;
    setTarget({ scope: "dm", agentId: focusDm.agentId });
    onFocusDmHandled?.();
  }, [focusDm, onFocusDmHandled]);

  // Reset scroll tracking & history filter override when switching room/DM channel
  useEffect(() => {
    setHistoryMode("filtered");
    setCollapsedMsgs({});
    nearBottomRef.current = true;
    setShowJumpLatest(false);
  }, [channelKey]);

  // Age ticker every 30s
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);

  // Ctrl+F opens in-feed search when MessageHub is active
  useEffect(() => {
    if (!isActive) return;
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
  }, [isActive, showSearch]);

  // Close composer popovers on outside click or Escape
  useEffect(() => {
    if (composerPopover === "none") return;
    const onDown = (e: MouseEvent) => {
      if (composerControlsRef.current && !composerControlsRef.current.contains(e.target as Node)) {
        setComposerPopover("none");
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setComposerPopover("none");
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [composerPopover]);

  const updateChatSettings = useCallback(
    (patch: Partial<ChatSettings>) => {
      onChatSettingsChange(patch);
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
    },
    [onChatSettingsChange]
  );

  const loadPins = useCallback(async (key: string) => {
    try {
      const res = await api.listPins(key);
      setPins(res.pins);
    } catch {
      // ignore if transient
    }
  }, []);

  const loadAll = useCallback(
    async (retryAttempt = 0) => {
      try {
        const sinceMin = getIgnoreThresholdMinutes(chatSettingsRef.current);
        const [ov, msgs] = await Promise.all([
          api.hubOverview(15),
          api.hubMessages({
            scope: target.scope,
            room_id: target.scope === "room" ? target.roomId : undefined,
            agent: target.scope === "dm" ? target.agentId : undefined,
            limit: 120,
            since_minutes: sinceMin,
          }),
        ]);
        setError("");
        setOverview(ov);
        setMessages(msgs.messages);
        setIgnoredOlderCount(msgs.ignored_older_count || 0);
      } catch (e) {
        if (retryAttempt < 2) {
          window.setTimeout(() => void loadAll(retryAttempt + 1), 1200);
          return;
        }
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [target]
  );

  useEffect(() => {
    void loadAll(0);
    void loadPins(channelKey);
  }, [loadAll, loadPins, channelKey, refreshTick]);

  // Reload feed when ignore-cutoff setting changes so newly in-range messages populate
  useEffect(() => {
    const id = window.setTimeout(() => {
      void loadAll(0);
    }, 220);
    return () => window.clearTimeout(id);
  }, [
    chatSettings.ignoreEnabled,
    chatSettings.ignoreOlderValue,
    chatSettings.ignoreOlderUnit,
    loadAll,
  ]);

  // Real-time NATS -> SSE push stream
  const loadAllRef = useRef(loadAll);
  useEffect(() => {
    loadAllRef.current = loadAll;
  }, [loadAll]);

  const onLiveEventRef = useRef(onLiveEvent);
  useEffect(() => {
    onLiveEventRef.current = onLiveEvent;
  }, [onLiveEvent]);

  const chatSettingsRef = useRef(chatSettings);
  useEffect(() => {
    chatSettingsRef.current = chatSettings;
  }, [chatSettings]);

  useEffect(() => {
    const es = new EventSource("/api/hub/stream");
    es.onopen = () => setLiveConnected(true);
    es.onerror = () => setLiveConnected(false);
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.type === "connected") {
          setLiveConnected(true);
          return;
        }
        if (data.type === "message") {
          setLiveConnected(true);
          onLiveEventRef.current?.();
          try {
            const env = data.envelope || {};
            if (chatSettingsRef.current.notificationsEnabled && env.body && env.from !== "mark") {
              const label =
                env.scope === "room"
                  ? `#${env.room_id || "general"}`
                  : `DM from ${env.from || "agent"}`;
              sendDesktopNotification(
                `MessageHub · ${label}`,
                `${env.from || "agent"}: ${env.body}`,
                true
              );
            }
          } catch {
            // ignore
          }
          if (liveReloadTimer.current !== null) {
            window.clearTimeout(liveReloadTimer.current);
          }
          liveReloadTimer.current = window.setTimeout(() => {
            liveReloadTimer.current = null;
            void loadAllRef.current(0);
          }, 220);
        }
      } catch {
        // ignore keepalive/malformed
      }
    };
    return () => {
      es.close();
      if (liveReloadTimer.current !== null) {
        window.clearTimeout(liveReloadTimer.current);
      }
    };
  }, []);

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
  }, [messages, channelKey, historyMode, pinScrollToBottom]);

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
  }, [pinScrollToBottom, channelKey]);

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

  // Screenshot upload / paste / drag-and-drop
  const uploadFiles = async (files: FileList | File[]) => {
    const imgFiles = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (imgFiles.length === 0) return;
    setUploadingImage(true);
    setError("");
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
      setPendingAttachments((prev) => [...prev, ...uploaded]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
    setPendingAttachments((prev) => prev.filter((_, i) => i !== idx));
  };

  const sendHubText = async (textToSend: string, atts: AttachmentItem[] = []) => {
    const trimmed = textToSend.trim();
    if ((!trimmed && atts.length === 0) || sending) return;
    let payloadBody = trimmed || "Attached screenshot(s):";
    if (atts.length > 0) {
      const lines = atts.map((a) => `- ${a.url}${a.path ? ` (${a.path})` : ""}`).join("\n");
      payloadBody = `${payloadBody}\n\n[Attached screenshot(s):\n${lines}\n]`;
    }
    setSending(true);
    setError("");
    try {
      if (target.scope === "dm") {
        await api.hubSend({
          scope: "dm",
          sender: sender.trim() || "mark",
          to: target.agentId,
          kind: msgKind || "note",
          body: payloadBody,
        });
      } else {
        await api.hubSend({
          scope: "room",
          sender: sender.trim() || "mark",
          room_id: target.scope === "room" ? target.roomId : "general",
          kind: msgKind || "note",
          body: payloadBody,
        });
      }
      setBody("");
      setPendingAttachments([]);
      await loadAll(0);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const handleSend = () => {
    nearBottomRef.current = true;
    setShowJumpLatest(false);
    void sendHubText(body, pendingAttachments);
  };

  const handleCreateRoom = async () => {
    if (!newRoomId.trim()) return;
    try {
      const slug = newRoomId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      await api.hubCreateRoom(slug, newRoomDesc.trim());
      setShowRoomModal(false);
      setNewRoomId("");
      setNewRoomDesc("");
      setTarget({ scope: "room", roomId: slug });
      await loadAll(0);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openRelayModal = async (m: HubMessage) => {
    setRelayMsg(m);
    const origin =
      m.scope === "room" ? `#${m.room_id}` : m.scope === "dm" ? `DM to ${m.recipient}` : m.topic;
    setRelayPrompt(
      `[Relayed from NATS ${origin} — from ${m.sender}]:\n${m.body}\n\nPlease review and respond.`
    );
    try {
      const res = await api.listSessions();
      setBoundSessions(res.sessions);
      const matched =
        res.sessions.find((s) => s.agent_id && s.agent_id === m.recipient) ||
        res.sessions.find((s) => s.desired_state === "running") ||
        res.sessions[0];
      setRelaySessionId(matched?.session_id || "");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const confirmRelay = () => {
    if (!relaySessionId || !relayPrompt.trim()) return;
    const sid = relaySessionId;
    const text = relayPrompt.trim();
    setRelayMsg(null);
    onRelayToSession?.(sid, text);
  };

  const copyText = useCallback((key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1300);
  }, []);

  const quoteMessage = useCallback((m: HubMessage) => {
    const excerpt = m.body
      .trim()
      .split("\n")
      .slice(0, 4)
      .map((l) => `> ${l}`)
      .join("\n");
    const prefix = `@${m.sender}\n${excerpt}\n\n`;
    setBody((prev) => (prev.trim() ? `${prev.trim()}\n\n${prefix}` : prefix));
    window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
  }, []);

  const handleExpandMsg = useCallback((key: string) => {
    setCollapsedMsgs((prev) => ({ ...prev, [key]: false }));
  }, []);

  const handleToggleCollapseMsg = useCallback((key: string, currentCollapsed: boolean) => {
    setCollapsedMsgs((prev) => ({ ...prev, [key]: !currentCollapsed }));
  }, []);

  const togglePinMsgRef = useRef<(m: HubMessage) => Promise<void>>(async () => {});
  const openRelayRef = useRef<(m: HubMessage) => Promise<void>>(async () => {});

  const handleTogglePinStable = useCallback((m: HubMessage) => {
    void togglePinMsgRef.current(m);
  }, []);

  const handleRelayStable = useCallback((m: HubMessage) => {
    void openRelayRef.current(m);
  }, []);

  const insertMention = (agentId: string) => {
    setComposerPopover("none");
    setBody((prev) => {
      const trimmedEnd = prev.trimEnd();
      return trimmedEnd ? `${trimmedEnd} @${agentId} ` : `@${agentId} `;
    });
    window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
  };

  const pinMapByKey = useMemo(() => {
    const m: Record<string, PinnedMessage> = {};
    for (const p of pins) m[p.turn_key] = p;
    return m;
  }, [pins]);

  const togglePinMessage = async (m: HubMessage) => {
    const key = m.message_id;
    const existing = pinMapByKey[key];
    try {
      if (existing) {
        await api.deletePin(channelKey, existing.pin_id);
      } else {
        await api.createPin(channelKey, {
          turn_key: key,
          role: m.sender,
          excerpt: m.body.replace(/\s+/g, " ").trim().slice(0, 180),
          full_text: m.body,
        });
      }
      await loadPins(channelKey);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  togglePinMsgRef.current = togglePinMessage;
  openRelayRef.current = openRelayModal;

  // Pre-parse ISO timestamps once per messages update (O(1) subtraction on 30s ticks)
  const parsedMsgTimes = useMemo(() => messages.map((m) => parseTimestampMs(m.created_at)), [messages]);

  const { visibleMessages, hiddenCount, autoCollapsedCount, clientIgnoredCount, inScopeTotal } =
    useMemo(() => {
      let hidden = 0;
      let collapsedCnt = 0;
      let ignoredCnt = 0;
      const ignoreMin = getIgnoreThresholdMinutes(chatSettings);
      const hideMin = getHideThresholdMinutes(chatSettings);
      const collapseMin = getCollapseThresholdMinutes(chatSettings);

      const inScope: Array<{ msg: HubMessage; tsMs: number | null }> = [];
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const tsMs = parsedMsgTimes[i];
        const ageMin = tsMs !== null ? Math.max(0, (nowMs - tsMs) / 60000) : null;
        if (ignoreMin !== undefined && ageMin !== null && ageMin > ignoreMin) {
          ignoredCnt++;
          continue;
        }
        inScope.push({ msg: m, tsMs });
      }

      const recentStartIdx = Math.max(0, inScope.length - RECENT_MESSAGES_COUNT);
      const items: Array<{ msg: HubMessage; key: string; tsMs: number | null; isCollapsed: boolean }> =
        [];

      inScope.forEach(({ msg: m, tsMs }, idx) => {
        const key = m.message_id;
        const ageMin = tsMs !== null ? Math.max(0, (nowMs - tsMs) / 60000) : null;

        if (historyMode === "recent") {
          if (idx < recentStartIdx) {
            hidden++;
            return;
          }
          const isCollapsed = key in collapsedMsgs ? Boolean(collapsedMsgs[key]) : false;
          items.push({ msg: m, key, tsMs, isCollapsed });
          return;
        }

        if (
          historyMode === "filtered" &&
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
          chatSettings.collapseEnabled &&
          collapseMin > 0 &&
          ageMin !== null &&
          ageMin > collapseMin;

        const isCollapsed =
          key in collapsedMsgs ? Boolean(collapsedMsgs[key]) : defaultCollapsed;
        if (defaultCollapsed && isCollapsed) collapsedCnt++;
        items.push({ msg: m, key, tsMs, isCollapsed });
      });

      return {
        visibleMessages: items,
        hiddenCount: hidden,
        autoCollapsedCount: collapsedCnt,
        clientIgnoredCount: ignoredCnt,
        inScopeTotal: inScope.length,
      };
    }, [messages, parsedMsgTimes, nowMs, historyMode, chatSettings, collapsedMsgs]);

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
  const displayedMessages = useMemo(() => {
    if (!searchLower) return visibleMessages;
    return visibleMessages.filter(
      ({ msg }) =>
        msg.body.toLowerCase().includes(searchLower) ||
        msg.sender.toLowerCase().includes(searchLower) ||
        msg.recipient.toLowerCase().includes(searchLower) ||
        msg.room_id.toLowerCase().includes(searchLower) ||
        msg.kind.toLowerCase().includes(searchLower)
    );
  }, [visibleMessages, searchLower]);

  const recentDisplayCount = Math.min(RECENT_MESSAGES_COUNT, inScopeTotal);

  const handleShowRecentMessages = () => {
    nearBottomRef.current = true;
    setHistoryMode("recent");
    setCollapsedMsgs({});
  };

  const handleShowAllMessages = () => {
    nearBottomRef.current = true;
    setHistoryMode("all");
    setCollapsedMsgs({});
  };

  const handleReapplyHistoryFilter = () => {
    setHistoryMode("filtered");
    setCollapsedMsgs({});
  };

  const activeAgents = overview?.board.active || [];
  const inactiveAgents = overview?.board.inactive || [];
  const allKnownAgents = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ agent_id: string; active: boolean }> = [];
    for (const a of activeAgents) {
      if (!seen.has(a.agent_id)) {
        seen.add(a.agent_id);
        list.push({ agent_id: a.agent_id, active: true });
      }
    }
    for (const a of inactiveAgents) {
      if (!seen.has(a.agent_id)) {
        seen.add(a.agent_id);
        list.push({ agent_id: a.agent_id, active: false });
      }
    }
    return list;
  }, [activeAgents, inactiveAgents]);

  const rooms = overview?.rooms || [];
  const pendingMap = overview?.nats.inbox_pending || {};

  const targetTitle =
    target.scope === "room"
      ? `#${target.roomId}`
      : target.scope === "dm"
      ? `DM · ${target.agentId}`
      : "All NATS Bus Activity";

  return (
    <div className="workspace">
      {/* Inner Left Sidebar: Collapsible Rooms & 15m Active Agents (mirrors AgentWatch) */}
      {innerSidebarOpen ? (
        <aside
          className={`sidebar ${resizingSidebar ? "resizing" : ""}`}
          style={{ width: sidebarWidth }}
        >
          <div
            className="sidebar-resize-handle"
            onMouseDown={startResizeSidebar}
            title="Drag to resize sidebar"
          />
          <div className="sidebar-header">
            <span className="sidebar-title">NATS MessageHub</span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => setShowRoomModal(true)}
                title="Create Pub/Sub Room"
              >
                <Plus size={14} />
              </button>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => void loadAll(0)}
                title="Refresh MessageHub"
              >
                <RefreshCw size={13} />
              </button>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => setInnerSidebarOpen(false)}
                title="Collapse rooms & agents sidebar"
              >
                <ChevronLeft size={14} />
              </button>
            </div>
          </div>

          <div className="sidebar-body">
            <div
              className={`hub-nav-item ${target.scope === "all" ? "active" : ""}`}
              onClick={() => setTarget({ scope: "all" })}
            >
              <span className="hub-nav-left">
                <Radio size={14} />
                <span>All Bus Activity</span>
              </span>
              <span className="group-count">{overview?.nats.messages ?? 0}</span>
            </div>

            <div className="hub-section-label">
              <span>Pub/Sub Rooms</span>
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setShowRoomModal(true)}
                title="Create Room"
              >
                <Plus size={12} />
              </button>
            </div>
            {rooms.map((r) => (
              <div
                key={r.room_id}
                className={`hub-nav-item ${
                  target.scope === "room" && target.roomId === r.room_id ? "active" : ""
                }`}
                onClick={() => setTarget({ scope: "room", roomId: r.room_id })}
              >
                <span className="hub-nav-left">
                  <Hash size={14} />
                  <span>{r.room_id}</span>
                </span>
                <span className="group-count">{r.message_count}</span>
              </div>
            ))}

            <div className="hub-section-label">
              <span>Active Agents (15m · {activeAgents.length})</span>
              <Users size={12} />
            </div>
            {activeAgents.map((a) => (
              <div
                key={a.agent_id}
                className={`hub-nav-item ${
                  target.scope === "dm" && target.agentId === a.agent_id ? "active" : ""
                }`}
                onClick={() => setTarget({ scope: "dm", agentId: a.agent_id })}
              >
                <span className="hub-nav-left">
                  <span className="dot ok" />
                  <span>{a.agent_id}</span>
                </span>
                {(pendingMap[a.agent_id] ?? 0) > 0 && (
                  <span className="badge badge-room" title="Unread inbox messages">
                    {pendingMap[a.agent_id]}
                  </span>
                )}
              </div>
            ))}
            {activeAgents.length === 0 && (
              <div style={{ padding: "4px 10px", fontSize: 12, color: "var(--text-faint)" }}>
                No agents active in the last 15m
              </div>
            )}

            {inactiveAgents.length > 0 && (
              <>
                <div
                  className="hub-section-label"
                  style={{ cursor: "pointer" }}
                  onClick={() => setShowInactive((v) => !v)}
                >
                  <span>Inactive ({inactiveAgents.length})</span>
                  <span>{showInactive ? "hide" : "show"}</span>
                </div>
                {showInactive &&
                  inactiveAgents.map((a) => (
                    <div
                      key={a.agent_id}
                      className={`hub-nav-item ${
                        target.scope === "dm" && target.agentId === a.agent_id ? "active" : ""
                      }`}
                      style={{ opacity: 0.72 }}
                      onClick={() => setTarget({ scope: "dm", agentId: a.agent_id })}
                    >
                      <span className="hub-nav-left">
                        <span className="dot" />
                        <span>{a.agent_id}</span>
                      </span>
                      <Inbox size={12} />
                    </div>
                  ))}
              </>
            )}
          </div>
        </aside>
      ) : (
        <aside className="inner-rail-collapsed" aria-label="MessageHub channels (collapsed)">
          <button
            className="rail-icon-btn"
            onClick={() => setInnerSidebarOpen(true)}
            title="Expand Rooms & Agents"
          >
            <ChevronRight size={15} />
          </button>
          <button
            className={`rail-icon-btn ${target.scope === "all" ? "active" : ""}`}
            onClick={() => setTarget({ scope: "all" })}
            title="All Bus Activity"
          >
            <Radio size={14} />
          </button>
          <button
            className="rail-icon-btn"
            onClick={() => setShowRoomModal(true)}
            title="Create Pub/Sub Room"
          >
            <Plus size={15} />
          </button>

          <div className="rail-sep" />

          <div className="rail-icons-stack">
            {rooms.map((r) => (
              <button
                key={`room:${r.room_id}`}
                className={`rail-icon-btn ${
                  target.scope === "room" && target.roomId === r.room_id ? "active" : ""
                }`}
                onClick={() => setTarget({ scope: "room", roomId: r.room_id })}
                title={`#${r.room_id} (${r.message_count} msgs)`}
              >
                <Hash size={14} />
              </button>
            ))}

            {activeAgents.length > 0 && <div className="rail-sep" />}

            {activeAgents.map((a) => {
              const unread = pendingMap[a.agent_id] ?? 0;
              const initial = a.agent_id[0]?.toUpperCase() || "A";
              const isClaude = a.agent_id.toLowerCase().includes("claude");
              return (
                <button
                  key={`agent:${a.agent_id}`}
                  className={`rail-icon-btn inner-session-chip ${
                    isClaude ? "rt-claude" : "rt-agy"
                  } ${target.scope === "dm" && target.agentId === a.agent_id ? "active" : ""}`}
                  onClick={() => setTarget({ scope: "dm", agentId: a.agent_id })}
                  title={`DM ${a.agent_id} (active)`}
                >
                  <span style={{ fontWeight: 700, fontSize: 12 }}>{initial}</span>
                  {unread > 0 ? (
                    <span className="rail-mini-badge">{unread > 9 ? "9+" : unread}</span>
                  ) : (
                    <span className="rail-mini-dot ok" />
                  )}
                </button>
              );
            })}
          </div>
        </aside>
      )}

      {/* Main MessageHub Feed */}
      <main className="main-pane" style={getChatLayoutStyle(chatSettings)}>
        <div className="pane-header">
          <div className="pane-header-info">
            <div className="pane-title-row">
              <span className="pane-title">{targetTitle}</span>
              <span className="badge badge-room">
                {overview?.nats.stream || "AGENT_BUS"}
              </span>
              {liveConnected && (
                <span className="live-badge" title="Live NATS SSE push active">
                  <span className="dot ok" />
                  LIVE
                </span>
              )}
            </div>
            <div className="pane-sub">
              <span>{overview?.nats.url || "nats://127.0.0.1:4222"}</span>
              <span>· {messages.length} messages</span>
              {activeAgents.length > 0 && <span>· {activeAgents.length} active</span>}
            </div>
          </div>

          <div className="pane-actions pane-actions-lg">
            <button
              className={`btn hdr-btn hdr-btn-icon ${
                resolveChatWidthMode(chatSettings) === "full" || chatSettings.chatHorizontalScroll
                  ? "btn-primary"
                  : ""
              }`}
              onClick={() => {
                const cur = resolveChatWidthMode(chatSettings);
                const next = nextChatWidthMode(cur);
                updateChatSettings({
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
              title="Search messages in this feed (Ctrl+F)"
            >
              <Search size={15} />
            </button>
            <button
              className="btn hdr-btn"
              onClick={() => {
                void loadAll(0);
                void loadPins(channelKey);
              }}
              title="Refresh MessageHub feed"
            >
              <RefreshCw size={14} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {showSearch && (
          <div className="search-bar-strip">
            <Search size={13} style={{ color: "var(--text-muted)" }} />
            <input
              ref={searchInputRef}
              className="input"
              style={{ flex: 1, padding: "4px 8px", fontSize: 12.5 }}
              placeholder="Search messages, senders, recipients, or kinds..."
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
                ? `${displayedMessages.length} match${displayedMessages.length === 1 ? "" : "es"}`
                : `${visibleMessages.length} msgs`}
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
                    onClick={() => copyText(p.pin_id, p.full_text)}
                  >
                    <strong>{p.role}:</strong> {p.excerpt}
                  </span>
                  <button
                    className="btn btn-ghost btn-icon"
                    style={{ padding: 2 }}
                    title="Unpin"
                    onClick={async () => {
                      await api.deletePin(channelKey, p.pin_id).catch(() => {});
                      await loadPins(channelKey);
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
          <div
            className={`messages-scroll ${chatSettings.chatHorizontalScroll ? "hscroll-enabled" : ""}`}
            ref={scrollRef}
            onScroll={handleScrollMessages}
          >
            <div className="messages-feed-inner" ref={feedInnerRef}>
            {error && <div className="inline-error">{error}</div>}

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

            {visibleMessages.length === 0 && hiddenCount === 0 && totalIgnoredOlder > 0 && (
              <div className="empty-state">
                <h3>No messages in the last {ignoreLabel}</h3>
                <p>
                  {totalIgnoredOlder} older message{totalIgnoredOlder === 1 ? "" : "s"} skipped
                  from rendering by your <strong>Don&apos;t render older than</strong> filter.
                  Adjust it in Chat Options and click Refresh to populate them.
                </p>
                <button className="btn btn-sm" onClick={() => void loadAll(0)}>
                  <RefreshCw size={12} />
                  Refresh
                </button>
              </div>
            )}

            {visibleMessages.length === 0 && hiddenCount === 0 && totalIgnoredOlder === 0 && (
              <div className="empty-state">
                <h3>No messages in {targetTitle} yet</h3>
                <p>
                  Send a message below — use <code>@gemini_1</code>, <code>@gemini_2</code>, or{" "}
                  <code>@claude</code> in a room to ping their inbox.
                </p>
              </div>
            )}

            {displayedMessages.map(({ msg: m, key, tsMs, isCollapsed }) => (
              <HubMessageCard
                key={key}
                msg={m}
                msgKey={key}
                isCollapsed={isCollapsed}
                isPinned={Boolean(pinMapByKey[key])}
                isCopied={copiedKey === key}
                searchMatch={Boolean(searchLower)}
                relTime={formatRelativeAgeFromMs(tsMs, m.created_at, nowMs)}
                onExpand={handleExpandMsg}
                onToggleCollapse={handleToggleCollapseMsg}
                onTogglePin={handleTogglePinStable}
                onCopy={copyText}
                onQuote={quoteMessage}
                onRelay={handleRelayStable}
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

        <div className="composer-wrap">
          <MacroBar
            refreshTick={refreshTick}
            disabled={sending}
            currentDraft={body}
            onInsert={(txt) => setBody((prev) => (prev.trim() ? `${prev.trim()}\n\n${txt}` : txt))}
            onSendNow={(txt) => void sendHubText(txt)}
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
                target.scope === "dm"
                  ? `Send private DM to ${target.agentId}... (Ctrl+V or drop screenshots, Enter to send)`
                  : `Post to #${target.scope === "room" ? target.roomId : "general"} (use @agent to ping, Ctrl+V screenshots, Enter to send)...`
              }
              value={body}
              disabled={sending}
              onChange={(e) => setBody(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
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
                  disabled={sending || uploadingImage}
                  title="Attach screenshot (or Ctrl+V / drag-and-drop)"
                >
                  <ImagePlus size={13} />
                  <span>{uploadingImage ? "..." : "Image"}</span>
                </button>

                <div className="hub-sender-pill" title="Sender identity slug on NATS">
                  <span className="composer-chip-provider">AS</span>
                  <input
                    className="hub-sender-input"
                    value={sender}
                    onChange={(e) => setSender(e.target.value)}
                    aria-label="Sender slug"
                  />
                </div>

                <select
                  className="composer-chip-btn hub-kind-select"
                  value={msgKind}
                  onChange={(e) => setMsgKind(e.target.value)}
                  title="NATS message kind"
                  aria-label="Message kind"
                >
                  {HUB_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>

                {/* Quick @Mention Picker */}
                <div className="chat-options-anchor">
                  <button
                    className={`composer-chip-btn ${composerPopover === "mentions" ? "open" : ""}`}
                    onClick={() =>
                      setComposerPopover((p) => (p === "mentions" ? "none" : "mentions"))
                    }
                    title="Insert @mention to ping an agent's private inbox"
                  >
                    <AtSign size={12} />
                    <span>Mention</span>
                  </button>

                  {composerPopover === "mentions" && (
                    <div className="composer-popover composer-popover-left reasoning-popover">
                      <div className="chat-options-header">
                        <span>Ping Agent (@mention)</span>
                      </div>
                      {allKnownAgents.map((a) => (
                        <button
                          key={a.agent_id}
                          className="model-opt-btn"
                          onClick={() => insertMention(a.agent_id)}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                            <span className={`dot ${a.active ? "ok" : ""}`} />
                            <span style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>
                              @{a.agent_id}
                            </span>
                          </span>
                          <span style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                            {a.active ? "active" : "idle"}
                          </span>
                        </button>
                      ))}
                      {allKnownAgents.length === 0 && (
                        <div style={{ fontSize: 12, color: "var(--text-faint)" }}>
                          No registered agents yet.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="composer-footer-right">
                {/* Chat Options Popover (shared settings with AgentWatch) */}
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
                    title="Chat display options (collapse/hide older messages, font style & size)"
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
                            title="Show and expand all messages in this feed"
                          >
                            <Eye size={11} />
                            Show All
                          </button>
                        </div>
                      </div>

                      <HistoryFilterControls
                        chatSettings={chatSettings}
                        onChange={updateChatSettings}
                        onApplyRefresh={() => void loadAll(0)}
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

                      <ChatWidthControls
                        chatSettings={chatSettings}
                        onChange={updateChatSettings}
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
                              updateChatSettings({ notificationsEnabled: on });
                            }}
                          />
                        </label>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  className="btn btn-sm btn-primary composer-send-btn"
                  onClick={handleSend}
                  disabled={(!body.trim() && pendingAttachments.length === 0) || sending}
                >
                  <Send size={12} />
                  {sending ? "..." : "Send"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Create Room Modal */}
      {showRoomModal && (
        <div className="modal-backdrop" onClick={() => setShowRoomModal(false)}>
          <div className="modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Create Pub/Sub Room</h3>
              <button className="btn btn-ghost btn-icon" onClick={() => setShowRoomModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label>Room Slug</label>
                <input
                  className="input"
                  autoFocus
                  placeholder="e.g. architecture, alerts, standup"
                  value={newRoomId}
                  onChange={(e) => setNewRoomId(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Description</label>
                <input
                  className="input"
                  placeholder="Optional room purpose"
                  value={newRoomDesc}
                  onChange={(e) => setNewRoomDesc(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleCreateRoom()}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setShowRoomModal(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={handleCreateRoom}>
                Create Room
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Relay Message to AgentWatch Session Modal */}
      {relayMsg && (
        <div className="modal-backdrop" onClick={() => setRelayMsg(null)}>
          <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <CornerUpRight size={15} />
                <h3>Relay Message to Session</h3>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={() => setRelayMsg(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label>Target Bound Session (AgentWatch)</label>
                <select
                  className="select"
                  value={relaySessionId}
                  onChange={(e) => setRelaySessionId(e.target.value)}
                >
                  {boundSessions.map((s) => (
                    <option key={s.session_id} value={s.session_id}>
                      [{s.runtime.toUpperCase()}] {s.label || s.session_id.slice(0, 12)}
                      {s.agent_id ? ` (@${s.agent_id})` : ""}
                      {s.desired_state === "stopped" ? " (stopped)" : ""}
                    </option>
                  ))}
                </select>
                {boundSessions.length === 0 && (
                  <span className="composer-hint">
                    No sessions bound in AgentWatch yet — bind a session first.
                  </span>
                )}
              </div>
              <div className="field">
                <label>Prompt to Send</label>
                <textarea
                  className="input"
                  rows={5}
                  style={{ resize: "vertical", lineHeight: 1.45 }}
                  value={relayPrompt}
                  onChange={(e) => setRelayPrompt(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setRelayMsg(null)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={confirmRelay}
                disabled={!relaySessionId || !relayPrompt.trim()}
              >
                <Send size={12} />
                Relay &amp; Run Turn
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
