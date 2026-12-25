import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ExternalLink,
  MessageSquare,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Settings,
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

type MenuKey = "file" | "view" | "settings" | null;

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
  const [openMenu, setOpenMenu] = useState<MenuKey>(null);

  const menuBarRef = useRef<HTMLDivElement | null>(null);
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

  // Update browser/desktop window title per mode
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

  // Close open menu on outside click or Escape
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (menuBarRef.current && !menuBarRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [openMenu]);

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
    setOpenMenu(null);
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
    setOpenMenu(null);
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

  // Global keyboard shortcuts: Ctrl+1 (AgentWatch), Ctrl+2 (MessageHub), Ctrl+B (Left Nav), Ctrl+J (Right Sidebar)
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

  const openMessageHubWindow = () => {
    setOpenMenu(null);
    if (window.agentCommandDesktop?.isDesktop) {
      window.agentCommandDesktop.openMessageHub().catch(() => {});
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("view", "messagehub");
    window.open(url.toString(), "MessageHubWindow", "width=1120,height=760");
  };

  const dispatchAgentWatchCmd = (type: MenuCommand["type"], sessionId?: string) => {
    setOpenMenu(null);
    if (view !== "agentwatch") {
      handleSwitchView("agentwatch");
    }
    setMenuCmd({ id: Date.now(), type, sessionId });
  };

  const handleOpenScratchpad = useCallback(() => {
    setOpenMenu(null);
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
    setOpenMenu(null);
    setRefreshTick((t) => t + 1);
    void loadHealth();
  }, [loadHealth]);

  const natsOk = Boolean(health?.nats?.connected);
  const pgOk = Boolean(health?.postgres?.connected);
  const activeTurnCount = health?.active_turns?.length || 0;

  return (
    <div className={`app-shell ${isDesktop ? "is-desktop" : ""}`}>
      {/* Slim 36px Themed Top Menu Bar */}
      <header className="topbar menubar">
        <div className="topbar-left" ref={menuBarRef}>
          <button
            className={`btn btn-ghost btn-icon rail-toggle-btn ${leftNavOpen ? "active" : ""}`}
            onClick={() => setLeftNavOpen((v) => !v)}
            title={`${leftNavOpen ? "Hide" : "Show"} Left Navigation Bar (Ctrl+B)`}
          >
            <PanelLeft size={14} />
          </button>

          <div className="brand-compact" title="AgentCommand">
            <span className="brand-mark-sm">AC</span>
          </div>

          <div className="menu-root">
            <button
              className={`menu-trigger ${openMenu === "file" ? "open" : ""}`}
              onClick={() => setOpenMenu((m) => (m === "file" ? null : "file"))}
              onMouseEnter={() => openMenu && setOpenMenu("file")}
            >
              File
            </button>
            {openMenu === "file" && (
              <div className="menu-dropdown">
                <button className="menu-item" onClick={() => dispatchAgentWatchCmd("bind")}>
                  <span>Bind Session...</span>
                </button>
                <button className="menu-item" onClick={() => dispatchAgentWatchCmd("new-group")}>
                  <span>New Session Group...</span>
                </button>
                <div className="menu-sep" />
                <button className="menu-item" onClick={triggerRefresh}>
                  <span>Refresh Data</span>
                  <span className="menu-shortcut">F5</span>
                </button>
                <button className="menu-item" onClick={() => window.location.reload()}>
                  <span>Reload Window</span>
                  <span className="menu-shortcut">Ctrl+R</span>
                </button>
                {isDesktop && (
                  <>
                    <div className="menu-sep" />
                    <button
                      className="menu-item"
                      onClick={() => window.agentCommandDesktop?.quit?.()}
                    >
                      <span>Exit</span>
                      <span className="menu-shortcut">Alt+F4</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="menu-root">
            <button
              className={`menu-trigger ${openMenu === "view" ? "open" : ""}`}
              onClick={() => setOpenMenu((m) => (m === "view" ? null : "view"))}
              onMouseEnter={() => openMenu && setOpenMenu("view")}
            >
              View
            </button>
            {openMenu === "view" && (
              <div className="menu-dropdown">
                <div className="menu-section-title">Windows</div>
                <button className="menu-item" onClick={() => handleSwitchView("agentwatch")}>
                  <span className="menu-item-check">
                    {view === "agentwatch" && <Check size={12} />}
                  </span>
                  <span>AgentWatch</span>
                  <span className="menu-shortcut">Ctrl+1</span>
                </button>
                <button className="menu-item" onClick={() => handleSwitchView("messagehub")}>
                  <span className="menu-item-check">
                    {view === "messagehub" && <Check size={12} />}
                  </span>
                  <span>MessageHub</span>
                  <span className="menu-shortcut">Ctrl+2</span>
                </button>
                <button className="menu-item" onClick={openMessageHubWindow}>
                  <span className="menu-item-check" />
                  <span>Pop Out MessageHub Window</span>
                </button>
                <div className="menu-sep" />
                <div className="menu-section-title">Panels</div>
                <button
                  className="menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setLeftNavOpen((v) => !v);
                  }}
                >
                  <span className="menu-item-check">{leftNavOpen && <Check size={12} />}</span>
                  <span>Left Navigation Bar</span>
                  <span className="menu-shortcut">Ctrl+B</span>
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setRightSidebarOpen((v) => !v);
                  }}
                >
                  <span className="menu-item-check">{rightSidebarOpen && <Check size={12} />}</span>
                  <span>Right Status Sidebar</span>
                  <span className="menu-shortcut">Ctrl+J</span>
                </button>
                <button className="menu-item" onClick={handleOpenScratchpad}>
                  <span className="menu-item-check" />
                  <span>Group Scratchpad Notes</span>
                </button>
                <div className="menu-sep" />
                <button className="menu-item" onClick={() => dispatchAgentWatchCmd("search")}>
                  <span className="menu-item-check" />
                  <span>Search in Chat</span>
                  <span className="menu-shortcut">Ctrl+F</span>
                </button>
                <button className="menu-item" onClick={() => dispatchAgentWatchCmd("toggle-split")}>
                  <span className="menu-item-check" />
                  <span>Toggle Split View (2-Up)</span>
                </button>
              </div>
            )}
          </div>

          <div className="menu-root">
            <button
              className={`menu-trigger ${openMenu === "settings" ? "open" : ""}`}
              onClick={() => setOpenMenu((m) => (m === "settings" ? null : "settings"))}
              onMouseEnter={() => openMenu && setOpenMenu("settings")}
            >
              Settings
            </button>
            {openMenu === "settings" && (
              <div className="menu-dropdown">
                <button
                  className="menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setShowSettingsModal(true);
                  }}
                >
                  <span className="menu-item-check" />
                  <span>Open Settings...</span>
                </button>
                <div className="menu-sep" />
                <div className="menu-section-title">Theme</div>
                {(
                  [
                    ["system", "System"],
                    ["dark", "Dark"],
                    ["light", "Light"],
                  ] as Array<[ThemeMode, string]>
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    className="menu-item"
                    onClick={() => handleThemeChange(mode)}
                  >
                    <span className="menu-item-check">
                      {themeMode === mode && <Check size={12} />}
                    </span>
                    <span>{label}</span>
                  </button>
                ))}
                {isDesktop && (
                  <>
                    <div className="menu-sep" />
                    <button
                      className="menu-item"
                      onClick={() => {
                        setOpenMenu(null);
                        window.agentCommandDesktop?.toggleDevTools?.();
                      }}
                    >
                      <span className="menu-item-check" />
                      <span>Toggle Developer Tools</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <span className="menubar-title">
            {view === "messagehub" ? "MessageHub" : "AgentWatch"}
          </span>
        </div>

        <div className="topbar-right">
          {unreadHubCount > 0 && view !== "messagehub" && (
            <button
              className="menu-unread-pill"
              onClick={() => handleSwitchView("messagehub")}
              title="Open MessageHub"
            >
              +{unreadHubCount > 99 ? "99+" : unreadHubCount}
            </button>
          )}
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

      {/* 3-Column Outer Shell wrapping the Inner Workspace Window */}
      <div className="shell-body">
        {/* Pop-out / Collapsible Left Navigation Bar */}
        {leftNavOpen && (
          <nav className="left-nav-drawer" aria-label="Primary navigation">
            <div className="left-nav-header">
              <span className="left-nav-brand">AgentCommand</span>
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setLeftNavOpen(false)}
                title="Hide Navigation Bar (Ctrl+B)"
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
              <div className="left-nav-label">Tools</div>
              <button className="left-nav-btn" onClick={openMessageHubWindow}>
                <span className="left-nav-btn-left">
                  <ExternalLink size={14} />
                  <span>Pop Out Hub</span>
                </span>
              </button>
              <button className="left-nav-btn" onClick={handleOpenScratchpad}>
                <span className="left-nav-btn-left">
                  <PanelRight size={14} />
                  <span>Group Notes</span>
                </span>
              </button>
            </div>

            <div className="left-nav-footer">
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

        {/* Inner Workspace Window Frame (wraps AgentWatch / MessageHub cleanly) */}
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
          onClose={() => setShowSettingsModal(false)}
        />
      )}
    </div>
  );
}
