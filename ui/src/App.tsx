import { useCallback, useEffect, useState } from "react";
import {
  ExternalLink,
  MessageSquare,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
  Terminal,
} from "lucide-react";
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
    };
  }
}

export interface RelayPayload {
  id: number;
  sessionId: string;
  prompt: string;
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

  // Update browser window title per mode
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
      .catch(() => {
        // fallback to localStorage silently
      });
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
    const timer = window.setInterval(loadHealth, 15000);
    return () => window.clearInterval(timer);
  }, [loadHealth]);

  const handleThemeChange = (next: ThemeMode) => {
    setThemeMode(next);
    api.setThemePreference(next).catch(() => {});
  };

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

  const openMessageHubWindow = () => {
    if (window.agentCommandDesktop?.isDesktop) {
      window.agentCommandDesktop.openMessageHub().catch(() => {});
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("view", "messagehub");
    window.open(url.toString(), "MessageHubWindow", "width=1120,height=760");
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
    setRefreshTick((t) => t + 1);
    loadHealth();
  };

  const natsOk = Boolean(health?.nats?.connected);
  const pgOk = Boolean(health?.postgres?.connected);

  const isDesktop = Boolean(window.agentCommandDesktop?.isDesktop);

  return (
    <div className={`app-shell ${isDesktop ? "is-desktop" : ""}`}>
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">AC</span>
            <span>AgentCommand</span>
          </div>

          <nav className="mode-tabs" aria-label="Workspace mode">
            <button
              className={`mode-tab ${view === "agentwatch" ? "active" : ""}`}
              onClick={() => handleSwitchView("agentwatch")}
            >
              <Terminal size={14} />
              AgentWatch
            </button>
            <button
              className={`mode-tab ${view === "messagehub" ? "active" : ""}`}
              onClick={() => handleSwitchView("messagehub")}
            >
              <MessageSquare size={14} />
              MessageHub
              {unreadHubCount > 0 && view !== "messagehub" && (
                <span className="unread-badge">{unreadHubCount > 99 ? "99+" : unreadHubCount}</span>
              )}
            </button>
          </nav>

          {view === "agentwatch" && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={openMessageHubWindow}
              title="Open MessageHub in its own native/browser window"
            >
              <ExternalLink size={13} />
              Pop out MessageHub
            </button>
          )}
        </div>

        <div className="topbar-right">
          <div
            className="status-pill"
            title={`NATS: ${natsOk ? "connected" : "offline"} | Postgres: ${pgOk ? "connected" : "offline"}`}
          >
            <span className={`dot ${natsOk ? "ok" : "err"}`} />
            <span>NATS</span>
            <span className={`dot ${pgOk ? "ok" : "err"}`} style={{ marginLeft: 4 }} />
            <span>PG</span>
          </div>

          <div className="theme-switcher" role="group" aria-label="Theme mode">
            <button
              className={`theme-btn ${themeMode === "system" ? "active" : ""}`}
              onClick={() => handleThemeChange("system")}
              title="System-driven theme"
            >
              <Monitor size={13} />
              System
            </button>
            <button
              className={`theme-btn ${themeMode === "dark" ? "active" : ""}`}
              onClick={() => handleThemeChange("dark")}
              title="Dark mode"
            >
              <Moon size={13} />
              Dark
            </button>
            <button
              className={`theme-btn ${themeMode === "light" ? "active" : ""}`}
              onClick={() => handleThemeChange("light")}
              title="Light mode"
            >
              <Sun size={13} />
              Light
            </button>
          </div>

          <button className="btn btn-sm" onClick={triggerRefresh} title="Refresh data">
            <RefreshCw size={13} />
            Refresh
          </button>
        </div>
      </header>

      <div style={{ display: view === "agentwatch" ? "flex" : "none", flex: 1, minHeight: 0 }}>
        <AgentWatch
          refreshTick={refreshTick}
          pendingRelay={pendingRelay}
          onRelayHandled={() => setPendingRelay(null)}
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
