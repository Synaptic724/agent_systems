import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Database,
  KeyRound,
  NotebookPen,
  Radio,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Square,
  Terminal,
  Users,
} from "lucide-react";
import { api } from "../api";
import { GroupScratchpad } from "./GroupScratchpad";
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

export type RightTab = "status" | "notes";

const RIGHT_META: Record<RightRailItemId, { label: string; desc: string }> = {
  infra: { label: "Infrastructure", desc: "NATS JetStream & Postgres health" },
  runtimes: { label: "Runtimes", desc: "Antigravity & Claude CLI auth" },
  turns: { label: "Active Turns", desc: "Currently streaming sessions" },
  agents: { label: "Active Agents", desc: "15-min presence board & DMs" },
  workspace: { label: "Workspace", desc: "Group, session & room counts" },
  notes: { label: "Group Notes", desc: "Shared Markdown scratchpad" },
  refresh: { label: "Refresh", desc: "Reload status & NATS data" },
};

interface Props {
  open: boolean;
  onToggleOpen: () => void;
  tab: RightTab;
  onTabChange: (tab: RightTab) => void;
  railConfig: RailConfig;
  onRailConfigChange: (patch: Partial<RailConfig>) => void;
  onResetRightRail: () => void;
  health: HealthResponse | null;
  activeGroupId: string;
  refreshTick: number;
  onJumpToDm: (agentId: string) => void;
  onJumpToSession: (sessionId: string) => void;
  onRefreshAll: () => void;
}

export function RightStatusSidebar({
  open,
  onToggleOpen,
  tab,
  onTabChange,
  railConfig,
  onRailConfigChange,
  onResetRightRail,
  health,
  activeGroupId,
  refreshTick,
  onJumpToDm,
  onJumpToSession,
  onRefreshAll,
}: Props) {
  const [overview, setOverview] = useState<HubOverview | null>(null);
  const [claudeAuth, setClaudeAuth] = useState<ClaudeAuthStatus | null>(null);
  const [sessions, setSessions] = useState<BoundSession[]>([]);
  const [groups, setGroups] = useState<UiGroup[]>([]);
  const [selectedNoteGroupId, setSelectedNoteGroupId] = useState(activeGroupId || "default");
  const [loginHint, setLoginHint] = useState("");
  const [showCustomize, setShowCustomize] = useState(false);
  const [dragItem, setDragItem] = useState<RightRailItemId | null>(null);
  const [dropItem, setDropItem] = useState<RightRailItemId | null>(null);
  const customizeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (activeGroupId) setSelectedNoteGroupId(activeGroupId);
  }, [activeGroupId]);

  useEffect(() => {
    if (!showCustomize) return;
    const onDown = (e: MouseEvent) => {
      if (customizeRef.current && !customizeRef.current.contains(e.target as Node)) {
        setShowCustomize(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [showCustomize]);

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
    loadStatusData();
    const id = window.setInterval(loadStatusData, 12000);
    return () => window.clearInterval(id);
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
    await api.stopSession(sid).catch(() => {});
    onRefreshAll();
    void loadStatusData();
  };

  const hiddenSet = new Set(railConfig.rightHidden);
  const orderedAll: RightRailItemId[] = [
    ...railConfig.rightOrder.filter((id) => ALL_RIGHT_RAIL_ITEMS.includes(id)),
    ...ALL_RIGHT_RAIL_ITEMS.filter((id) => !railConfig.rightOrder.includes(id)),
  ];
  const visibleItems = orderedAll.filter((id) => !hiddenSet.has(id));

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
  const infraOk = natsOk && pgOk;
  const runtimeWarn = Boolean(health?.binaries?.claude && claudeAuth && !claudeAuth.loggedIn);
  const noteGroup =
    groups.find((g) => g.group_id === selectedNoteGroupId) ||
    groups[0] || {
      group_id: "default",
      name: "Workspace",
      color: "#d97757",
      sort_order: 0,
      created_at: "",
    };

  const renderCollapsedIcon = (id: RightRailItemId) => {
    if (id === "infra") return <Radio size={15} />;
    if (id === "runtimes") return <Terminal size={15} />;
    if (id === "turns") return <Activity size={15} />;
    if (id === "agents") return <Users size={15} />;
    if (id === "workspace") return <Database size={15} />;
    if (id === "notes") return <NotebookPen size={15} />;
    return <RefreshCw size={15} />;
  };

  const handleCollapsedItemClick = (id: RightRailItemId) => {
    if (id === "refresh") {
      void loadStatusData();
      onRefreshAll();
      return;
    }
    if (id === "notes") {
      onTabChange("notes");
      onToggleOpen();
      return;
    }
    onTabChange("status");
    onToggleOpen();
  };

  const renderCustomizePopover = (alignRight: boolean) =>
    showCustomize ? (
      <div
        className={`rail-customize-popover ${alignRight ? "align-right" : "align-left"}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="chat-options-header">
          <span>Customize Right Bar</span>
          <button
            className="btn btn-sm btn-ghost"
            style={{ padding: "2px 6px", fontSize: 11 }}
            onClick={onResetRightRail}
            title="Reset right bar to defaults"
          >
            <RotateCcw size={11} />
            Reset
          </button>
        </div>
        <div className="rail-customize-hint">Check items to show · drag icons or cards to reorder</div>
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
      </div>
    ) : null;

  // COLLAPSED SLIM RIGHT ICON RAIL (46px — always visible!)
  if (!open) {
    return (
      <aside className="rail-collapsed rail-right" aria-label="Status rail (collapsed)">
        <button
          className="rail-icon-btn"
          onClick={onToggleOpen}
          title="Expand Right Status Sidebar (Ctrl+J)"
        >
          <ChevronLeft size={15} />
        </button>

        <div className="rail-sep" />

        <div className="rail-icons-stack">
          {visibleItems.map((id) => {
            const isDrop = dropItem === id && dragItem !== id;
            let indicator: React.ReactNode = null;
            if (id === "infra") {
              indicator = <span className={`rail-mini-dot ${infraOk ? "ok" : "err"}`} />;
            } else if (id === "runtimes") {
              indicator = (
                <span className={`rail-mini-dot ${runtimeWarn ? "warn" : "ok"}`} />
              );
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
        </div>

        <div className="rail-footer-stack" ref={customizeRef}>
          <button
            className={`rail-icon-btn ${showCustomize ? "active" : ""}`}
            onClick={() => setShowCustomize((v) => !v)}
            title="Add or remove right bar icons"
          >
            <SlidersHorizontal size={14} />
          </button>
          {renderCustomizePopover(true)}
        </div>
      </aside>
    );
  }

  // EXPANDED FULL RIGHT SIDEBAR (288px)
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
              const s = sessions.find((x) => x.session_id === sid);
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
        <div className="right-sidebar-tabs">
          <button
            className={`right-tab-btn ${tab === "status" ? "active" : ""}`}
            onClick={() => onTabChange("status")}
          >
            <Activity size={12} />
            Status
          </button>
          {!hiddenSet.has("notes") && (
            <button
              className={`right-tab-btn ${tab === "notes" ? "active" : ""}`}
              onClick={() => onTabChange("notes")}
            >
              <NotebookPen size={12} />
              Notes
            </button>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2, position: "relative" }} ref={customizeRef}>
          <button
            className={`btn btn-ghost btn-icon ${showCustomize ? "active" : ""}`}
            onClick={() => setShowCustomize((v) => !v)}
            title="Customize right bar icons & cards"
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
          {renderCustomizePopover(true)}
        </div>
      </div>

      {tab === "status" ? (
        <div className="right-sidebar-body">
          {visibleItems.map((id) => renderCard(id))}
        </div>
      ) : (
        <div className="right-sidebar-notes-wrap">
          {groups.length > 1 && (
            <div style={{ padding: "8px 10px 0" }}>
              <select
                className="select"
                style={{ width: "100%", fontSize: 12 }}
                value={noteGroup.group_id}
                onChange={(e) => setSelectedNoteGroupId(e.target.value)}
              >
                {groups.map((g) => (
                  <option key={g.group_id} value={g.group_id}>
                    Group: {g.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <GroupScratchpad
            group={noteGroup}
            refreshTick={refreshTick}
            embedded
            onClose={onToggleOpen}
          />
        </div>
      )}
    </aside>
  );
}
