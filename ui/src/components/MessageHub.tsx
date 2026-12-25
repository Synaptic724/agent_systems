import { useCallback, useEffect, useRef, useState } from "react";
import {
  CornerUpRight,
  Hash,
  Inbox,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import { sendDesktopNotification } from "../notify";
import { MacroBar } from "./MacroBar";
import { MarkdownBody } from "./MarkdownBody";
import type { FocusDmPayload } from "../App";
import type { BoundSession, HubMessage, HubOverview } from "../types";

interface Props {
  refreshTick: number;
  focusDm?: FocusDmPayload | null;
  onFocusDmHandled?: () => void;
  onLiveEvent?: () => void;
  onRelayToSession?: (sessionId: string, prompt: string) => void;
}

type FeedTarget =
  | { scope: "room"; roomId: string }
  | { scope: "dm"; agentId: string }
  | { scope: "all" };

export function MessageHub({
  refreshTick,
  focusDm,
  onFocusDmHandled,
  onLiveEvent,
  onRelayToSession,
}: Props) {
  const [overview, setOverview] = useState<HubOverview | null>(null);
  const [target, setTarget] = useState<FeedTarget>({ scope: "room", roomId: "general" });
  const [messages, setMessages] = useState<HubMessage[]>([]);
  const [showInactive, setShowInactive] = useState(true);
  const [liveConnected, setLiveConnected] = useState(false);
  const [sender, setSender] = useState("mark");
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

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
  const liveReloadTimer = useRef<number | null>(null);
  const lastFocusDmIdRef = useRef<number>(0);

  useEffect(() => {
    if (!focusDm || focusDm.id === lastFocusDmIdRef.current) return;
    lastFocusDmIdRef.current = focusDm.id;
    setTarget({ scope: "dm", agentId: focusDm.agentId });
    onFocusDmHandled?.();
  }, [focusDm, onFocusDmHandled]);

  const loadAll = useCallback(async () => {
    setError("");
    try {
      const [ov, msgs] = await Promise.all([
        api.hubOverview(15),
        api.hubMessages({
          scope: target.scope,
          room_id: target.scope === "room" ? target.roomId : undefined,
          agent: target.scope === "dm" ? target.agentId : undefined,
          limit: 80,
        }),
      ]);
      setOverview(ov);
      setMessages(msgs.messages);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [target]);

  useEffect(() => {
    loadAll();
  }, [loadAll, refreshTick]);

  // Real-time NATS -> SSE push stream
  const loadAllRef = useRef(loadAll);
  useEffect(() => {
    loadAllRef.current = loadAll;
  }, [loadAll]);

  const onLiveEventRef = useRef(onLiveEvent);
  useEffect(() => {
    onLiveEventRef.current = onLiveEvent;
  }, [onLiveEvent]);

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
            const rawPrefs = window.localStorage.getItem("agentcommand.chat_settings");
            const notifOn = Boolean(rawPrefs && JSON.parse(rawPrefs).notificationsEnabled);
            const env = data.envelope || {};
            if (notifOn && env.body && env.from !== "mark") {
              const label = env.scope === "room" ? `#${env.room_id || "general"}` : `DM from ${env.from || "agent"}`;
              sendDesktopNotification(`MessageHub · ${label}`, `${env.from || "agent"}: ${env.body}`, true);
            }
          } catch {
            // ignore
          }
          if (liveReloadTimer.current !== null) {
            window.clearTimeout(liveReloadTimer.current);
          }
          liveReloadTimer.current = window.setTimeout(() => {
            liveReloadTimer.current = null;
            void loadAllRef.current();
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

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages]);

  const sendHubText = async (textToSend: string) => {
    if (!textToSend.trim() || sending) return;
    setSending(true);
    setError("");
    try {
      if (target.scope === "dm") {
        await api.hubSend({
          scope: "dm",
          sender: sender.trim() || "mark",
          to: target.agentId,
          kind: "note",
          body: textToSend.trim(),
        });
      } else {
        await api.hubSend({
          scope: "room",
          sender: sender.trim() || "mark",
          room_id: target.scope === "room" ? target.roomId : "general",
          kind: "note",
          body: textToSend.trim(),
        });
      }
      setBody("");
      await loadAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const handleSend = () => void sendHubText(body);

  const handleCreateRoom = async () => {
    if (!newRoomId.trim()) return;
    try {
      const slug = newRoomId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
      await api.hubCreateRoom(slug, newRoomDesc.trim());
      setShowRoomModal(false);
      setNewRoomId("");
      setNewRoomDesc("");
      setTarget({ scope: "room", roomId: slug });
      await loadAll();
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
      // Prefer a session whose linked agent_id matches recipient, else first running session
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

  const activeAgents = overview?.board.active || [];
  const inactiveAgents = overview?.board.inactive || [];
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
      {/* Left Sidebar: Rooms + Active/Inactive Agents */}
      <aside className="sidebar">
        <div className="sidebar-header">
          <span className="sidebar-title">NATS MessageHub</span>
          <button className="btn btn-sm" onClick={loadAll} title="Refresh MessageHub">
            <RefreshCw size={12} />
            Refresh
          </button>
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

      {/* Main MessageHub Feed */}
      <main className="main-pane">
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
              <span>· {messages.length} messages shown</span>
            </div>
          </div>

          <div className="pane-actions">
            <button className="btn btn-sm" onClick={loadAll}>
              <RefreshCw size={13} />
              Refresh
            </button>
          </div>
        </div>

        <div className="messages-scroll" ref={scrollRef}>
          {error && <div className="inline-error">{error}</div>}
          {messages.length === 0 && (
            <div className="empty-state">
              <h3>No messages in {targetTitle} yet</h3>
              <p>Send a message below — use @claude or @antigravity in a room to ping their inbox.</p>
            </div>
          )}
          {messages.map((m) => (
            <div className="hub-msg-card" key={m.message_id}>
              <div className="turn-header">
                <div className="turn-role">
                  <span>{m.sender}</span>
                  {m.scope === "room" ? (
                    <span className="badge badge-room">#{m.room_id}</span>
                  ) : m.scope === "dm" ? (
                    <span className="badge badge-dm">→ {m.recipient}</span>
                  ) : (
                    <span className="badge badge-dm">event:{m.topic}</span>
                  )}
                  {m.kind && m.kind !== "note" && (
                    <span className="tool-pill">{m.kind}</span>
                  )}
                </div>
                <div className="hub-msg-actions">
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ padding: "2px 6px", fontSize: 11 }}
                    onClick={() => openRelayModal(m)}
                    title="Relay this message straight into an AgentWatch session"
                  >
                    <CornerUpRight size={12} />
                    Relay
                  </button>
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: 11 }}>
                    {m.stream_seq != null ? `seq #${m.stream_seq} · ` : ""}
                    {m.created_at.slice(11, 19)}
                  </span>
                </div>
              </div>
              <MarkdownBody text={m.body} />
            </div>
          ))}
        </div>

        <div className="composer-wrap">
          <MacroBar
            refreshTick={refreshTick}
            disabled={sending}
            currentDraft={body}
            onInsert={(txt) => setBody((prev) => (prev.trim() ? `${prev.trim()}\n\n${txt}` : txt))}
            onSendNow={(txt) => void sendHubText(txt)}
          />
          <div className="composer-box">
            <textarea
              className="composer-textarea"
              placeholder={
                target.scope === "dm"
                  ? `Send private DM to ${target.agentId}...`
                  : `Post to #${target.scope === "room" ? target.roomId : "general"} (use @agent to ping)...`
              }
              value={body}
              disabled={sending}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
            />
            <div className="composer-footer">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="composer-hint">Send as:</span>
                <input
                  className="input"
                  style={{ width: 130, padding: "3px 7px", fontSize: 12, fontFamily: "var(--font-mono)" }}
                  value={sender}
                  onChange={(e) => setSender(e.target.value)}
                />
                <span className="composer-hint">
                  → {target.scope === "dm" ? `DM ${target.agentId}` : `#${target.scope === "room" ? target.roomId : "general"}`}
                </span>
              </div>
              <button
                className="btn btn-sm btn-primary"
                onClick={handleSend}
                disabled={!body.trim() || sending}
              >
                <Send size={12} />
                {sending ? "Sending..." : "Send"}
              </button>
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
