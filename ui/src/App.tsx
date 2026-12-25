import { useCallback, useEffect, useRef, useState } from "react";
import { Check, RefreshCw } from "lucide-react";
import { api } from "./api";
import type { AppView, HealthResponse, ThemeMode } from "./types";
import { AgentWatch } from "./components/AgentWatch";
import { MessageHub } from "./components/MessageHub";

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
  type: "bind" | "new-group" | "toggle-split" | "toggle-scratchpad" | "search";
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

function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export default function App() {
  const [view, setView] = useState<AppView>(getInitialView);
  const [themeMode, setThemeMode] = useState<ThemeMode>(getInitialTheme);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [unreadHubCount, setUnreadHubCount] = useState(0);
  const [pendingRelay, setPendingRelay] = useState<RelayPayload | null>(null);
  const [menuCmd, setMenuCmd] = useState<MenuCommand | null>(null);
  const [openMenu, setOpenMenu] = useState<MenuKey>(null);

  const menuBarRef = useRef<HTMLDivElement | null>(null);
  const isDesktop = Boolean(window.agentCommandDesktop?.isDesktop);

  // Sync resolved theme to <html data-theme="..."> and listen to OS changes in system mode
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

  // Update browser/desktop window title per mode
  useEffect(() => {
    const badge = view === "agentwatch" && unreadHubCount > 0 ? `(${unreadHubCount}) ` : "";
    document.title =
      view === "messagehub"
        ? "MessageHub — AgentCommand"
        : `${badge}AgentWatch — AgentCommand`;
  }, [view, unreadHubCount]);

  // Load persisted theme preference from Postgres agent_command.preferences
  useEffect(() => {
    api
      .getPreferences()
      .then((res) => {
        const saved = res.preferences?.theme;
        if (saved === "system" || saved === "dark" || saved === "light") {
          setThemeMode(saved);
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
    const timer = window.setInterval(loadHealth, 15000);
    return () => window.clearInterval(timer);
  }, [loadHealth]);

  const handleThemeChange = (next: ThemeMode) => {
    setThemeMode(next);
    api.setThemePreference(next).catch(() => {});
    setOpenMenu(null);
  };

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

  // Keyboard shortcuts Ctrl+1 (AgentWatch) and Ctrl+2 (MessageHub)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        if (e.key === "1") {
          e.preventDefault();
          handleSwitchView("agentwatch");
        } else if (e.key === "2") {
          e.preventDefault();
          handleSwitchView("messagehub");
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

  const dispatchAgentWatchCmd = (type: MenuCommand["type"]) => {
    setOpenMenu(null);
    if (view !== "agentwatch") {
      handleSwitchView("agentwatch");
    }
    setMenuCmd({ id: Date.now(), type });
  };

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

  const triggerRefresh = () => {
    setOpenMenu(null);
    setRefreshTick((t) => t + 1);
    loadHealth();
  };

  const natsOk = Boolean(health?.nats?.connected);
  const pgOk = Boolean(health?.postgres?.connected);

  return (
    <div className={`app-shell ${isDesktop ? "is-desktop" : ""}`}>
      <header className="topbar menubar">
        <div className="topbar-left" ref={menuBarRef}>
          <div className="brand-compact" title="AgentCommand">
            <span className="brand-mark-sm">AC</span>
          </div>

          {/* Classic Menu Bar: File | View | Settings */}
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
              {unreadHubCount > 0 && view !== "messagehub" && (
                <span className="menu-unread-dot" title={`${unreadHubCount} new MessageHub event(s)`} />
              )}
            </button>
            {openMenu === "view" && (
              <div className="menu-dropdown">
                <div className="menu-section-title">Workspace</div>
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
                  <span>
                    MessageHub
                    {unreadHubCount > 0 && view !== "messagehub" && (
                      <span className="unread-badge" style={{ marginLeft: 6 }}>
                        {unreadHubCount > 99 ? "99+" : unreadHubCount}
                      </span>
                    )}
                  </span>
                  <span className="menu-shortcut">Ctrl+2</span>
                </button>
                <button className="menu-item" onClick={openMessageHubWindow}>
                  <span className="menu-item-check" />
                  <span>Open MessageHub in New Window</span>
                </button>
                <div className="menu-sep" />
                <div className="menu-section-title">AgentWatch Panels</div>
                <button className="menu-item" onClick={() => dispatchAgentWatchCmd("search")}>
                  <span className="menu-item-check" />
                  <span>Search in Chat</span>
                  <span className="menu-shortcut">Ctrl+F</span>
                </button>
                <button className="menu-item" onClick={() => dispatchAgentWatchCmd("toggle-split")}>
                  <span className="menu-item-check" />
                  <span>Toggle Split View (2-Up)</span>
                </button>
                <button
                  className="menu-item"
                  onClick={() => dispatchAgentWatchCmd("toggle-scratchpad")}
                >
                  <span className="menu-item-check" />
                  <span>Toggle Group Scratchpad</span>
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
                <div className="menu-section-title">Appearance</div>
                {(
                  [
                    ["system", "Theme: System"],
                    ["dark", "Theme: Dark"],
                    ["light", "Theme: Light"],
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
            {view === "messagehub" ? "MessageHub" : "AgentWatch"} — AgentCommand
          </span>
        </div>

        <div className="topbar-right">
          {unreadHubCount > 0 && view !== "messagehub" && (
            <button
              className="menu-unread-pill"
              onClick={() => handleSwitchView("messagehub")}
              title="Open MessageHub"
            >
              MessageHub +{unreadHubCount > 99 ? "99+" : unreadHubCount}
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
        </div>
      </header>

      <div style={{ display: view === "agentwatch" ? "flex" : "none", flex: 1, minHeight: 0 }}>
        <AgentWatch
          refreshTick={refreshTick}
          pendingRelay={pendingRelay}
          onRelayHandled={() => setPendingRelay(null)}
          menuCommand={menuCmd}
          onMenuCommandHandled={() => setMenuCmd(null)}
        />
      </div>
      <div style={{ display: view === "messagehub" ? "flex" : "none", flex: 1, minHeight: 0 }}>
        <MessageHub
          refreshTick={refreshTick}
          onLiveEvent={handleHubLiveEvent}
          onRelayToSession={handleRelayToSession}
        />
      </div>
    </div>
  );
}
