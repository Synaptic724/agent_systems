import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Database,
  KeyRound,
  NotebookPen,
  Radio,
  RefreshCw,
  Square,
  Terminal,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import { GroupScratchpad } from "./GroupScratchpad";
import type {
  BoundSession,
  ClaudeAuthStatus,
  HealthResponse,
  HubOverview,
  UiGroup,
} from "../types";

export type RightTab = "status" | "notes";

interface Props {
  tab: RightTab;
  onTabChange: (tab: RightTab) => void;
  health: HealthResponse | null;
  activeGroupId: string;
  refreshTick: number;
  onClose: () => void;
  onJumpToDm: (agentId: string) => void;
  onJumpToSession: (sessionId: string) => void;
  onRefreshAll: () => void;
}

export function RightStatusSidebar({
  tab,
  onTabChange,
  health,
  activeGroupId,
  refreshTick,
  onClose,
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

  useEffect(() => {
    if (activeGroupId) {
      setSelectedNoteGroupId(activeGroupId);
    }
  }, [activeGroupId]);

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

  const activeTurnIds = health?.active_turns || [];
  const activeAgents = overview?.board.active || [];
  const inactiveCount = overview?.board.inactive_count || 0;
  const pendingMap = overview?.nats.inbox_pending || {};
  const natsOk = Boolean(health?.nats?.connected);
  const pgOk = Boolean(health?.postgres?.connected);
  const noteGroup =
    groups.find((g) => g.group_id === selectedNoteGroupId) ||
    groups[0] || { group_id: "default", name: "Workspace", color: "#d97757", sort_order: 0, created_at: "" };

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
          <button
            className={`right-tab-btn ${tab === "notes" ? "active" : ""}`}
            onClick={() => onTabChange("notes")}
          >
            <NotebookPen size={12} />
            Notes
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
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
          <button
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            title="Hide right sidebar"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {tab === "status" ? (
        <div className="right-sidebar-body">
          {/* Services */}
          <div className="status-card">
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
                {pgOk ? `${health?.postgres?.rooms_total ?? 1} rooms · ${health?.postgres?.messages_total ?? 0} rows` : "offline"}
              </span>
            </div>
          </div>

          {/* Runtimes & Auth */}
          <div className="status-card">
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
                    !health?.binaries?.claude
                      ? "err"
                      : claudeAuth?.loggedIn
                      ? "ok"
                      : "warn"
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
            {health?.binaries?.claude && claudeAuth && !claudeAuth.loggedIn && (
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

          {/* Live Active Turns */}
          <div className="status-card">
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

          {/* 15-Minute Active Agents Board */}
          <div className="status-card">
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

          {/* Workspace Summary */}
          <div className="status-card">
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
            onClose={onClose}
          />
        </div>
      )}
    </aside>
  );
}
