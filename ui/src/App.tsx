import { useCallback, useEffect, useState } from "react";
import {
  ChevronLeft,
  Columns2,
  FolderPlus,
  MessageSquare,
  Monitor,
  Moon,
  NotebookPen,
  PanelLeft,
  PanelRight,
  Plus,
  RefreshCw,
  Settings,
  Sun,
  Terminal,
} from "lucide-react";
import { api } from "./api";
import { DEFAULT_CHAT_SETTINGS } from "./types";
import type { AppView, ChatSettings, HealthResponse, ThemeMode } from "./types";
import { AgentWatch } from "./components/AgentWatch";
import { MessageHub } from "./components/MessageHub";
import { RightStatusSidebar } from "./components/RightStatusSidebar";
import type { RightTab } from "./components/RightStatusSidebar";
import { SettingsModal } from "./components/SettingsModal";

declare global {
  interface Window {
    agentCommandDesktop?: {
      isDesktop: boolean;
      openMessageHub: () => Promise<{ ok: boolean }>;
      setNativeTheme: (mode: ThemeMode) => Promise<{ ok: boolean }>;
      toggleDevTools?: () => Promise<{ ok: boolean }>;
      quit?: () => Promise<{ ok: boolean }>;
    };
  }
}

export interface RelayPayload {
  id: number;
  sessionId: string;
  prompt: string;
}

export interface MenuCommand {
  id: number;
  type: "bind" | "new-group" | "toggle-split" | "search" | "focus-session";
  sessionId?: string;
}

export interface FocusDmPayload {
  id: number;
  agentId: string;
}

function getInitialView(): AppView {
  const params = new URLSearchParams(window.location.search);
  return params.get("view") === "messagehub" ? "messagehub" : "agentwatch";
}

function getInitialTheme(): ThemeMode {
  const saved = window.localStorage.getItem("agentcommand.theme");
  if (saved === "light" || saved === "dark" || saved === "system") {
    return saved;
  }
  return "system";
}

function getInitialBool(key: string, fallback: boolean): boolean {
  const raw = window.localStorage.getItem(key);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return fallback;
}

function loadInitialChatSettings(): ChatSettings {
  try {
    const raw = window.localStorage.getItem("agentcommand.chat_settings");
    if (raw) {
      return { ...DEFAULT_CHAT_SETTINGS, ...JSON.parse(raw) };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_CHAT_SETTINGS };
}

function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export default function App() {
  const [view, setView] = useState<AppView>(getInitialView);
  const [themeMode, setThemeMode] = useState<ThemeMode>(getInitialTheme);
  const [chatSettings, setChatSettings] = useState<ChatSettings>(loadInitialChatSettings);
  const [leftNavOpen, setLeftNavOpen] = useState<boolean>(() =>
    getInitialBool("agentcommand.left_nav_open", true)
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState<boolean>(() =>
    getInitialBool("agentcommand.right_sidebar_open", true)
  );
  const [rightTab, setRightTab] = useState<RightTab>("status");
  const [showSettingsModal, setShowSettingsModal] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [unreadHubCount, setUnreadHubCount] = useState(0);
  const [pendingRelay, setPendingRelay] = useState<RelayPayload | null>(null);
  const [menuCmd, setMenuCmd] = useState<MenuCommand | null>(null);
  const [focusDm, setFocusDm] = useState<FocusDmPayload | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string>("default");

  const isDesktop = Boolean(window.agentCommandDesktop?.isDesktop);

  // Sync resolved theme to <html data-theme="..."> and Electron titlebar overlay
  useEffect(() => {
    const apply = () => {
      document.documentElement.setAttribute("data-theme", resolveTheme(themeMode));
    };
    apply();
    window.localStorage.setItem("agentcommand.theme", themeMode);
    window.agentCommandDesktop?.setNativeTheme(themeMode).catch(() => {});
    if (themeMode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeMode]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.left_nav_open", String(leftNavOpen));
  }, [leftNavOpen]);

  useEffect(() => {
    window.localStorage.setItem("agentcommand.right_sidebar_open", String(rightSidebarOpen));
  }, [rightSidebarOpen]);

  useEffect(() => {
    const badge = view === "agentwatch" && unreadHubCount > 0 ? `(${unreadHubCount}) ` : "";
    document.title =
      view === "messagehub"
        ? "MessageHub — AgentCommand"
        : `${badge}AgentWatch — AgentCommand`;
  }, [view, unreadHubCount]);

  // Load persisted theme + chat_settings from Postgres agent_command.preferences
  useEffect(() => {
    api
      .getPreferences()
      .then((res) => {
        const savedTheme = res.preferences?.theme;
        if (savedTheme === "system" || savedTheme === "dark" || savedTheme === "light") {
          setThemeMode(savedTheme);
        }
        const savedChat = res.preferences?.chat_settings;
        if (savedChat && typeof savedChat === "object") {
          setChatSettings((prev) => {
            const merged = { ...prev, ...(savedChat as Partial<ChatSettings>) };
            window.localStorage.setItem("agentcommand.chat_settings", JSON.stringify(merged));
            return merged;
          });
        }
      })
      .catch(() => {});
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      const h = await api.health();
      setHealth(h);
    } catch {
      setHealth(null);
    }
  }, []);

  useEffect(() => {
    loadHealth();
    const timer = window.setInterval(loadHealth, 12000);
    return () => window.clearInterval(timer);
  }, [loadHealth]);

  const handleThemeChange = (next: ThemeMode) => {
    setThemeMode(next);
    api.setThemePreference(next).catch(() => {});
  };

  const handleChatSettingsChange = useCallback((patch: Partial<ChatSettings>) => {
    setChatSettings((prev) => {
      const next = { ...prev, ...patch };
      window.localStorage.setItem("agentcommand.chat_settings", JSON.stringify(next));
      api.setChatSettingsPreference(next).catch(() => {});
      return next;
    });
  }, []);

  const handleSwitchView = useCallback((next: AppView) => {
    setView(next);
    if (next === "messagehub") {
      setUnreadHubCount(0);
    }
    const url = new URL(window.location.href);
    if (next === "messagehub") {
      url.searchParams.set("view", "messagehub");
    } else {
      url.searchParams.delete("view");
    }
    window.history.replaceState({}, "", url.toString());
  }, []);

  // Keyboard shortcuts: Ctrl+1 AgentWatch, Ctrl+2 MessageHub, Ctrl+B Left Bar, Ctrl+J Right Bar
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        if (e.key === "1") {
          e.preventDefault();
          handleSwitchView("agentwatch");
        } else if (e.key === "2") {
          e.preventDefault();
          handleSwitchView("messagehub");
        } else if (e.key.toLowerCase() === "b") {
          e.preventDefault();
          setLeftNavOpen((v) => !v);
        } else if (e.key.toLowerCase() === "j") {
          e.preventDefault();
          setRightSidebarOpen((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleSwitchView]);

  const dispatchAgentWatchCmd = (type: MenuCommand["type"], sessionId?: string) => {
    if (view !== "agentwatch") {
      handleSwitchView("agentwatch");
    }
    setMenuCmd({ id: Date.now(), type, sessionId });
  };

  const handleOpenScratchpad = useCallback(() => {
    setRightTab("notes");
    setRightSidebarOpen(true);
  }, []);

  const handleHubLiveEvent = useCallback(() => {
    setView((current) => {
      if (current !== "messagehub") {
        setUnreadHubCount((c) => c + 1);
      }
      return current;
    });
  }, []);

  const handleRelayToSession = useCallback(
    (sessionId: string, prompt: string) => {
      setPendingRelay({ id: Date.now(), sessionId, prompt });
      handleSwitchView("agentwatch");
    },
    [handleSwitchView]
  );

  const handleJumpToDm = useCallback(
    (agentId: string) => {
      setFocusDm({ id: Date.now(), agentId });
      handleSwitchView("messagehub");
    },
    [handleSwitchView]
  );

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
    void loadHealth();
  }, [loadHealth]);

  const natsOk = Boolean(health?.nats?.connected);
  const pgOk = Boolean(health?.postgres?.connected);
  const activeTurnCount = health?.active_turns?.length || 0;

  return (
    <div className={`app-shell ${isDesktop ? "is-desktop" : ""}`}>
      {/* Minimal 32px draggable window strip — left & right toggles + live status only */}
      <header className="topbar topbar-minimal">
        <div className="topbar-left">
          <button
            className={`btn btn-ghost btn-icon rail-toggle-btn ${leftNavOpen ? "active" : ""}`}
            onClick={() => setLeftNavOpen((v) => !v)}
            title={`${leftNavOpen ? "Hide" : "Show"} Left Bar (Ctrl+B)`}
          >
            <PanelLeft size={14} />
          </button>
          <div className="brand-compact" title="AgentCommand">
            <span className="brand-mark-sm">AC</span>
          </div>
          {!leftNavOpen && unreadHubCount > 0 && view !== "messagehub" && (
            <button
              className="menu-unread-pill"
              onClick={() => handleSwitchView("messagehub")}
              title="Open MessageHub"
            >
              MessageHub +{unreadHubCount > 99 ? "99+" : unreadHubCount}
            </button>
          )}
        </div>

        <div className="topbar-right">
          <div
            className="status-pill status-pill-compact"
            title={`NATS: ${natsOk ? "connected" : "offline"} | Postgres: ${pgOk ? "connected" : "offline"}`}
          >
            <span className={`dot ${natsOk ? "ok" : "err"}`} />
            <span>NATS</span>
            <span className={`dot ${pgOk ? "ok" : "err"}`} style={{ marginLeft: 3 }} />
            <span>PG</span>
          </div>
          <button
            className="btn btn-ghost btn-icon"
            onClick={triggerRefresh}
            title="Refresh data"
            style={{ padding: 4 }}
          >
            <RefreshCw size={12} />
          </button>
          <button
            className={`btn btn-ghost btn-icon rail-toggle-btn ${rightSidebarOpen ? "active" : ""}`}
            onClick={() => setRightSidebarOpen((v) => !v)}
            title={`${rightSidebarOpen ? "Hide" : "Show"} Right Status Sidebar (Ctrl+J)`}
          >
            <PanelRight size={14} />
          </button>
        </div>
      </header>

      {/* Outer Shell wrapping the Inner Workspace Window */}
      <div className="shell-body">
        {/* Pop-out / Collapsible Left Navigation Bar */}
        {leftNavOpen && (
          <nav className="left-nav-drawer" aria-label="Primary navigation">
            <div className="left-nav-header">
              <span className="left-nav-brand">AgentCommand</span>
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setLeftNavOpen(false)}
                title="Hide Left Bar (Ctrl+B)"
              >
                <ChevronLeft size={14} />
              </button>
            </div>

            <div className="left-nav-section">
              <div className="left-nav-label">Windows</div>
              <button
                className={`left-nav-btn ${view === "agentwatch" ? "active" : ""}`}
                onClick={() => handleSwitchView("agentwatch")}
              >
                <span className="left-nav-btn-left">
                  <Terminal size={15} />
                  <span>AgentWatch</span>
                </span>
                {activeTurnCount > 0 && (
                  <span className="badge badge-state-busy">{activeTurnCount}</span>
                )}
              </button>
              <button
                className={`left-nav-btn ${view === "messagehub" ? "active" : ""}`}
                onClick={() => handleSwitchView("messagehub")}
              >
                <span className="left-nav-btn-left">
                  <MessageSquare size={15} />
                  <span>MessageHub</span>
                </span>
                {unreadHubCount > 0 && view !== "messagehub" && (
                  <span className="unread-badge">
                    {unreadHubCount > 99 ? "99+" : unreadHubCount}
                  </span>
                )}
              </button>
            </div>

            <div className="left-nav-section">
              <div className="left-nav-label">Quick Actions</div>
              <button className="left-nav-btn" onClick={() => dispatchAgentWatchCmd("bind")}>
                <span className="left-nav-btn-left">
                  <Plus size={14} />
                  <span>Bind Session</span>
                </span>
              </button>
              <button className="left-nav-btn" onClick={() => dispatchAgentWatchCmd("new-group")}>
                <span className="left-nav-btn-left">
                  <FolderPlus size={14} />
                  <span>New Group</span>
                </span>
              </button>
              <button
                className="left-nav-btn"
                onClick={() => dispatchAgentWatchCmd("toggle-split")}
              >
                <span className="left-nav-btn-left">
                  <Columns2 size={14} />
                  <span>Split View</span>
                </span>
              </button>
              <button className="left-nav-btn" onClick={handleOpenScratchpad}>
                <span className="left-nav-btn-left">
                  <NotebookPen size={14} />
                  <span>Group Notes</span>
                </span>
              </button>
            </div>

            {/* Bottom-Left Settings & Quick Theme Controls */}
            <div className="left-nav-footer">
              <div className="left-nav-theme-row" role="group" aria-label="Theme">
                <button
                  className={`left-theme-pill ${themeMode === "system" ? "active" : ""}`}
                  onClick={() => handleThemeChange("system")}
                  title="System theme"
                >
                  <Monitor size={12} />
                </button>
                <button
                  className={`left-theme-pill ${themeMode === "dark" ? "active" : ""}`}
                  onClick={() => handleThemeChange("dark")}
                  title="Dark mode"
                >
                  <Moon size={12} />
                </button>
                <button
                  className={`left-theme-pill ${themeMode === "light" ? "active" : ""}`}
                  onClick={() => handleThemeChange("light")}
                  title="Light mode"
                >
                  <Sun size={12} />
                </button>
              </div>
              <button
                className="left-nav-btn"
                onClick={() => setShowSettingsModal(true)}
              >
                <span className="left-nav-btn-left">
                  <Settings size={15} />
                  <span>Settings</span>
                </span>
              </button>
            </div>
          </nav>
        )}

        {/* Inner Workspace Window Frame */}
        <div className="inner-window-wrap">
          <div className="inner-window-frame">
            <div style={{ display: view === "agentwatch" ? "flex" : "none", flex: 1, minHeight: 0 }}>
              <AgentWatch
                refreshTick={refreshTick}
                chatSettings={chatSettings}
                onChatSettingsChange={handleChatSettingsChange}
                pendingRelay={pendingRelay}
                onRelayHandled={() => setPendingRelay(null)}
                menuCommand={menuCmd}
                onMenuCommandHandled={() => setMenuCmd(null)}
                onActiveGroupChange={setActiveGroupId}
                onOpenGroupNotes={handleOpenScratchpad}
              />
            </div>
            <div style={{ display: view === "messagehub" ? "flex" : "none", flex: 1, minHeight: 0 }}>
              <MessageHub
                refreshTick={refreshTick}
                focusDm={focusDm}
                onFocusDmHandled={() => setFocusDm(null)}
                onLiveEvent={handleHubLiveEvent}
                onRelayToSession={handleRelayToSession}
              />
            </div>
          </div>
        </div>

        {/* Collapsible Right Status & Notes Sidebar */}
        {rightSidebarOpen && (
          <RightStatusSidebar
            tab={rightTab}
            onTabChange={setRightTab}
            health={health}
            activeGroupId={activeGroupId}
            refreshTick={refreshTick}
            onClose={() => setRightSidebarOpen(false)}
            onJumpToDm={handleJumpToDm}
            onJumpToSession={(sid) => dispatchAgentWatchCmd("focus-session", sid)}
            onRefreshAll={triggerRefresh}
          />
        )}
      </div>

      {showSettingsModal && (
        <SettingsModal
          themeMode={themeMode}
          onThemeChange={handleThemeChange}
          chatSettings={chatSettings}
          onChatSettingsChange={handleChatSettingsChange}
          leftNavOpen={leftNavOpen}
          onToggleLeftNav={() => setLeftNavOpen((v) => !v)}
          rightSidebarOpen={rightSidebarOpen}
          onToggleRightSidebar={() => setRightSidebarOpen((v) => !v)}
          isDesktop={isDesktop}
          onClose={() => setShowSettingsModal(false)}
        />
      )}
    </div>
  );
}
