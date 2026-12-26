import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Database,
  KeyRound,
  Radio,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Square,
  Terminal,
  Users,
} from "lucide-react";
import { api } from "../api";
import { ALL_RIGHT_RAIL_ITEMS } from "../types";
import type {
  BoundSession,
  ClaudeAuthStatus,
  HealthResponse,
  HubOverview,
  RailConfig,
  RightRailItemId,
  UiGroup,
} from "../types";

const RIGHT_META: Record<RightRailItemId, { label: string; desc: string }> = {
  infra: { label: "Infrastructure", desc: "NATS JetStream, Postgres & Internet health" },
  runtimes: { label: "Runtimes", desc: "Antigravity & Claude CLI auth" },
  turns: { label: "Active Turns", desc: "Currently streaming sessions" },
  agents: { label: "Active Agents", desc: "15-min presence board & DMs" },
  workspace: { label: "Workspace", desc: "Group, session & room counts" },
  refresh: { label: "Refresh", desc: "Reload status & NATS data" },
};

interface Props {
  open: boolean;
  onToggleOpen: () => void;
  railConfig: RailConfig;
  onRailConfigChange: (patch: Partial<RailConfig>) => void;
  onResetRightRail: () => void;
  health: HealthResponse | null;
  browserOnline?: boolean;
  refreshTick: number;
  onJumpToDm: (agentId: string) => void;
  onJumpToSession: (sessionId: string) => void;
  onRefreshAll: () => void;
}

export function RightStatusSidebar({
  open,
  onToggleOpen,
  railConfig,
  onRailConfigChange,
  onResetRightRail,
  health,
  browserOnline = true,
  refreshTick,
  onJumpToDm,
  onJumpToSession,
  onRefreshAll,
}: Props) {
  const [overview, setOverview] = useState<HubOverview | null>(null);
  const [claudeAuth, setClaudeAuth] = useState<ClaudeAuthStatus | null>(null);
  const [sessions, setSessions] = useState<BoundSession[]>([]);
  const [groups, setGroups] = useState<UiGroup[]>([]);
  const [loginHint, setLoginHint] = useState("");
  const [showCustomize, setShowCustomize] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const [dragItem, setDragItem] = useState<RightRailItemId | null>(null);
  const [dropItem, setDropItem] = useState<RightRailItemId | null>(null);
  const customizeBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverElRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showCustomize) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        popoverElRef.current?.contains(target) ||
        customizeBtnRef.current?.contains(target)
      ) {
        return;
      }
      setShowCustomize(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowCustomize(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [showCustomize]);

  const toggleCustomize = () => {
    if (showCustomize) {
      setShowCustomize(false);
      return;
    }
    const rect = customizeBtnRef.current?.getBoundingClientRect();
    const sidebarWidth = open ? 294 : 52;
    const clampedTop = rect
      ? Math.max(12, Math.min(rect.top, window.innerHeight - 280))
      : 14;
    setPopoverPos({
      right: sidebarWidth + 8,
      top: clampedTop,
    });
    setShowCustomize(true);
  };

  const loadStatusData = useCallback(async () => {
    try {
      const [ov, auth, sRes, gRes] = await Promise.all([
        api.hubOverview(15),
        api.claudeAuthStatus(),
        api.listSessions(),
        api.listGroups(),
      ]);
      setOverview(ov);
      setClaudeAuth(auth);
      setSessions(sRes.sessions);
      setGroups(gRes.groups);
      if (auth.loggedIn) setLoginHint("");
    } catch {
      // keep prior state on transient error
    }
  }, []);

  useEffect(() => {
    void loadStatusData();
    const id = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        void loadStatusData();
      }
    }, 12000);
    const onVis = () => {
      if (document.visibilityState === "visible") {
        void loadStatusData();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loadStatusData, refreshTick]);

  const handleClaudeLogin = async () => {
    try {
      const res = await api.claudeAuthLogin();
      setLoginHint(res.message || "Opened PowerShell to run `claude auth login`.");
    } catch {
      // ignore
    }
  };

  const handleStopTurn = async (sid: string) => {
    await api.interruptSession(sid).catch(() => {});
    onRefreshAll();
    void loadStatusData();
  };

  const { hiddenSet, orderedAll, visibleItems } = useMemo(() => {
    const hidden = new Set(railConfig.rightHidden);
    const validAll = new Set<RightRailItemId>(ALL_RIGHT_RAIL_ITEMS);
    const inOrder = new Set<RightRailItemId>(railConfig.rightOrder);
    const ordered: RightRailItemId[] = [
      ...railConfig.rightOrder.filter((id) => validAll.has(id)),
      ...ALL_RIGHT_RAIL_ITEMS.filter((id) => !inOrder.has(id)),
    ];
    return {
      hiddenSet: hidden,
      orderedAll: ordered,
      visibleItems: ordered.filter((id) => !hidden.has(id)),
    };
  }, [railConfig.rightHidden, railConfig.rightOrder]);

  const sessionById = useMemo(() => {
    const m = new Map<string, BoundSession>();
    for (const s of sessions) m.set(s.session_id, s);
    return m;
  }, [sessions]);

  const toggleItemVisible = (id: RightRailItemId) => {
    const nextHidden = hiddenSet.has(id)
      ? railConfig.rightHidden.filter((x) => x !== id)
      : [...railConfig.rightHidden, id];
    onRailConfigChange({ rightHidden: nextHidden });
  };

  const reorderItems = (fromId: RightRailItemId, toId: RightRailItemId) => {
    if (fromId === toId) return;
    const next = [...orderedAll];
    const fromIdx = next.indexOf(fromId);
    const toIdx = next.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0) return;
    next.splice(fromIdx, 1);
    next.splice(toIdx, 0, fromId);
    onRailConfigChange({ rightOrder: next });
  };

  const activeTurnIds = health?.active_turns || [];
  const activeAgents = overview?.board.active || [];
  const inactiveCount = overview?.board.inactive_count || 0;
  const pendingMap = overview?.nats.inbox_pending || {};
  const natsOk = Boolean(health?.nats?.connected);
  const pgOk = Boolean(health?.postgres?.connected);
  const netInfo = health?.internet;
  const internetOk = browserOnline && (netInfo ? Boolean(netInfo.connected) : true);
  const internetDnsOk = netInfo ? Boolean(netInfo.dns_ok) : true;
  const internetDotClass = !internetOk ? "err" : internetDnsOk ? "ok" : "warn";
  const internetStatusLabel = !internetOk
    ? "offline"
    : !internetDnsOk
    ? "no dns"
    : typeof netInfo?.latency_ms === "number"
    ? `online · ${netInfo.latency_ms}ms`
    : "online";
  const infraDotClass = !(natsOk && pgOk) ? "err" : internetOk && internetDnsOk ? "ok" : "warn";
  const runtimeWarn = Boolean(health?.binaries?.claude && claudeAuth && !claudeAuth.loggedIn);

  const renderCollapsedIcon = (id: RightRailItemId) => {
    if (id === "infra") return <Radio size={15} />;
    if (id === "runtimes") return <Terminal size={15} />;
    if (id === "turns") return <Activity size={15} />;
    if (id === "agents") return <Users size={15} />;
    if (id === "workspace") return <Database size={15} />;
    return <RefreshCw size={15} />;
  };

  const handleCollapsedItemClick = (id: RightRailItemId) => {
    if (id === "refresh") {
      void loadStatusData();
      onRefreshAll();
      return;
    }
    onToggleOpen();
  };

  const renderCustomizePopover = () =>
    showCustomize && popoverPos
      ? createPortal(
          <div
            ref={popoverElRef}
            className="rail-customize-popover rail-customize-floating"
            style={{
              right: popoverPos.right,
              ...(popoverPos.top !== undefined ? { top: popoverPos.top } : {}),
              ...(popoverPos.bottom !== undefined ? { bottom: popoverPos.bottom } : {}),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="chat-options-header">
              <span>Customize Status Rail</span>
              <button
                className="btn btn-sm btn-ghost"
                style={{ padding: "2px 6px", fontSize: 11 }}
                onClick={onResetRightRail}
              >
                <RotateCcw size={11} />
                Reset
              </button>
            </div>
            <div className="rail-customize-hint">Check widgets to show · drag icons or cards to reorder</div>
            {orderedAll.map((id) => (
              <label className="rail-customize-row" key={id}>
                <input
                  type="checkbox"
                  checked={!hiddenSet.has(id)}
                  onChange={() => toggleItemVisible(id)}
                />
                <span className="rail-customize-name">{RIGHT_META[id].label}</span>
              </label>
            ))}
          </div>,
          document.body
        )
      : null;

  if (!open) {
    return (
      <aside className="rail-collapsed rail-right" aria-label="Status rail (collapsed)">
        <button
          className="rail-icon-btn"
          onClick={onToggleOpen}
          title="Expand Status Sidebar (Ctrl+J)"
        >
          <ChevronLeft size={15} />
        </button>

        <div className="rail-sep" />

        <div className="rail-icons-stack">
          {visibleItems.map((id) => {
            const isDrop = dropItem === id && dragItem !== id;
            let indicator: React.ReactNode = null;
            if (id === "infra") {
              indicator = <span className={`rail-mini-dot ${infraDotClass}`} />;
            } else if (id === "runtimes") {
              indicator = <span className={`rail-mini-dot ${runtimeWarn ? "warn" : "ok"}`} />;
            } else if (id === "turns" && activeTurnIds.length > 0) {
              indicator = <span className="rail-mini-badge">{activeTurnIds.length}</span>;
            } else if (id === "agents" && activeAgents.length > 0) {
              indicator = <span className="rail-mini-dot ok" />;
            }

            return (
              <button
                key={id}
                draggable
                onDragStart={() => setDragItem(id)}
                onDragOver={(e) => {
                  if (!dragItem) return;
                  e.preventDefault();
                  setDropItem(id);
                }}
                onDragLeave={() => {
                  if (dropItem === id) setDropItem(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragItem) reorderItems(dragItem, id);
                  setDragItem(null);
                  setDropItem(null);
                }}
                onDragEnd={() => {
                  setDragItem(null);
                  setDropItem(null);
                }}
                className={`rail-icon-btn ${isDrop ? "rail-drop-target" : ""}`}
                onClick={() => handleCollapsedItemClick(id)}
                title={`${RIGHT_META[id].label} — ${RIGHT_META[id].desc} (drag to reorder)`}
              >
                {renderCollapsedIcon(id)}
                {indicator}
              </button>
            );
          })}
          <button
            ref={customizeBtnRef}
            className={`rail-icon-btn ${showCustomize ? "active" : ""}`}
            style={{ opacity: 0.82, marginTop: 2 }}
            onClick={toggleCustomize}
            title="Customize right status bar"
          >
            <SlidersHorizontal size={14} />
          </button>
          {renderCustomizePopover()}
        </div>
      </aside>
    );
  }

  const renderCard = (id: RightRailItemId) => {
    const isDrop = dropItem === id && dragItem !== id;
    const dragProps = {
      draggable: true,
      onDragStart: () => setDragItem(id),
      onDragOver: (e: React.DragEvent) => {
        if (!dragItem) return;
        e.preventDefault();
        setDropItem(id);
      },
      onDragLeave: () => {
        if (dropItem === id) setDropItem(null);
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        if (dragItem) reorderItems(dragItem, id);
        setDragItem(null);
        setDropItem(null);
      },
      onDragEnd: () => {
        setDragItem(null);
        setDropItem(null);
      },
    };

    if (id === "infra") {
      return (
        <div
          key={id}
          {...dragProps}
          className={`status-card draggable-card ${isDrop ? "rail-drop-target" : ""}`}
        >
          <div className="status-card-title">
            <Radio size={12} />
            <span>Infrastructure</span>
          </div>
          <div className="status-kv">
            <span className="status-kv-left">
              <span className={`dot ${natsOk ? "ok" : "err"}`} />
              NATS JetStream
            </span>
            <span className="status-kv-val">
              {natsOk ? `${overview?.nats.messages ?? 0} msgs` : "offline"}
            </span>
          </div>
          <div className="status-kv">
            <span className="status-kv-left">
              <span className={`dot ${pgOk ? "ok" : "err"}`} />
              PostgreSQL 17
            </span>
            <span className="status-kv-val">
              {pgOk
                ? `${health?.postgres?.rooms_total ?? 1} rooms · ${health?.postgres?.messages_total ?? 0} rows`
                : "offline"}
            </span>
          </div>
          <div
            className="status-kv"
            title={
              netInfo?.error
                ? `Internet offline: ${netInfo.error}`
                : netInfo?.checked_at
                ? `WAN probe checked at ${netInfo.checked_at}`
                : "Internet connectivity"
            }
          >
            <span className="status-kv-left">
              <span className={`dot ${internetDotClass}`} />
              Internet
            </span>
            <span className="status-kv-val">{internetStatusLabel}</span>
          </div>
        </div>
      );
    }

    if (id === "runtimes") {
      return (
        <div
          key={id}
          {...dragProps}
          className={`status-card draggable-card ${isDrop ? "rail-drop-target" : ""}`}
        >
          <div className="status-card-title">
            <Terminal size={12} />
            <span>Runtimes</span>
          </div>
          <div className="status-kv">
            <span className="status-kv-left">
              <span className={`dot ${health?.binaries?.agy ? "ok" : "err"}`} />
              Antigravity CLI
            </span>
            <span className="status-kv-val">{health?.binaries?.agy ? "ready" : "missing"}</span>
          </div>
          <div className="status-kv">
            <span className="status-kv-left">
              <span
                className={`dot ${
                  !health?.binaries?.claude ? "err" : claudeAuth?.loggedIn ? "ok" : "warn"
                }`}
              />
              Claude Code CLI
            </span>
            <span className="status-kv-val">
              {!health?.binaries?.claude
                ? "missing"
                : claudeAuth?.loggedIn
                ? "signed in"
                : "login needed"}
            </span>
          </div>
          {runtimeWarn && (
            <div style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 4 }}>
              <button className="btn btn-sm btn-primary" onClick={handleClaudeLogin}>
                <KeyRound size={11} />
                Login to Claude CLI
              </button>
              {loginHint && (
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{loginHint}</span>
              )}
            </div>
          )}
        </div>
      );
    }

    if (id === "turns") {
      return (
        <div
          key={id}
          {...dragProps}
          className={`status-card draggable-card ${isDrop ? "rail-drop-target" : ""}`}
        >
          <div className="status-card-title">
            <Activity size={12} />
            <span>Active Turns ({activeTurnIds.length})</span>
          </div>
          {activeTurnIds.length === 0 ? (
            <div className="status-empty">All bound sessions idle</div>
          ) : (
            activeTurnIds.map((sid) => {
              const s = sessionById.get(sid);
              return (
                <div className="status-kv" key={sid}>
                  <button
                    className="status-link-btn"
                    onClick={() => onJumpToSession(sid)}
                    title={`Jump to ${sid}`}
                  >
                    <span className="dot pulse" />
                    <span>{s?.label || sid.slice(0, 10)}</span>
                  </button>
                  <button
                    className="btn btn-sm btn-stop"
                    style={{ padding: "1px 6px", fontSize: 11 }}
                    onClick={() => void handleStopTurn(sid)}
                    title="Stop turn"
                  >
                    <Square size={9} />
                  </button>
                </div>
              );
            })
          )}
        </div>
      );
    }

    if (id === "agents") {
      return (
        <div
          key={id}
          {...dragProps}
          className={`status-card draggable-card ${isDrop ? "rail-drop-target" : ""}`}
        >
          <div className="status-card-title">
            <Users size={12} />
            <span>Active Agents · 15m ({activeAgents.length})</span>
          </div>
          {activeAgents.length === 0 ? (
            <div className="status-empty">
              No agents active in last 15m
              {inactiveCount > 0 ? ` (${inactiveCount} inactive)` : ""}
            </div>
          ) : (
            activeAgents.map((a) => (
              <div className="status-kv" key={a.agent_id}>
                <button
                  className="status-link-btn"
                  onClick={() => onJumpToDm(a.agent_id)}
                  title={`Open DM with ${a.agent_id} in MessageHub`}
                >
                  <span className="dot ok" />
                  <span>{a.agent_id}</span>
                </button>
                <span className="status-kv-val">
                  {(pendingMap[a.agent_id] ?? 0) > 0
                    ? `${pendingMap[a.agent_id]} unread`
                    : a.status}
                </span>
              </div>
            ))
          )}
          {activeAgents.length > 0 && inactiveCount > 0 && (
            <div className="status-empty" style={{ marginTop: 4 }}>
              +{inactiveCount} inactive registered
            </div>
          )}
        </div>
      );
    }

    if (id === "workspace") {
      return (
        <div
          key={id}
          {...dragProps}
          className={`status-card draggable-card ${isDrop ? "rail-drop-target" : ""}`}
        >
          <div className="status-card-title">
            <Database size={12} />
            <span>Workspace</span>
          </div>
          <div className="status-kv">
            <span>Groups</span>
            <span className="status-kv-val">{groups.length}</span>
          </div>
          <div className="status-kv">
            <span>Bound Sessions</span>
            <span className="status-kv-val">{sessions.length}</span>
          </div>
          <div className="status-kv">
            <span>Pub/Sub Rooms</span>
            <span className="status-kv-val">{overview?.rooms.length ?? 1}</span>
          </div>
        </div>
      );
    }

    return null;
  };

  return (
    <aside className="right-sidebar">
      <div className="right-sidebar-header">
        <div style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 4 }}>
          <Activity size={13} style={{ color: "var(--accent)" }} />
          <span style={{ fontWeight: 600, fontSize: 12.5 }}>Status</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            ref={customizeBtnRef}
            className={`btn btn-ghost btn-icon ${showCustomize ? "active" : ""}`}
            onClick={toggleCustomize}
            title="Customize right status bar"
          >
            <SlidersHorizontal size={12} />
          </button>
          {!hiddenSet.has("refresh") && (
            <button
              className="btn btn-ghost btn-icon"
              onClick={() => {
                void loadStatusData();
                onRefreshAll();
              }}
              title="Refresh status"
            >
              <RefreshCw size={12} />
            </button>
          )}
          <button
            className="btn btn-ghost btn-icon"
            onClick={onToggleOpen}
            title="Collapse to icon rail (Ctrl+J)"
          >
            <ChevronRight size={14} />
          </button>
          {renderCustomizePopover()}
        </div>
      </div>

      <div className="right-sidebar-body">{visibleItems.map((id) => renderCard(id))}</div>
    </aside>
  );
}
