import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  FolderPlus,
  MessageSquare,
  Monitor,
  Moon,
  NotebookPen,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sun,
  Terminal,
} from "lucide-react";
import { api } from "./api";
import {
  ALL_LEFT_RAIL_ITEMS,
  DEFAULT_CHAT_SETTINGS,
  DEFAULT_RAIL_CONFIG,
} from "./types";
import type {
  AppView,
  ChatSettings,
  HealthResponse,
  LeftRailItemId,
  RailConfig,
  ThemeMode,
} from "./types";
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

const LEFT_META: Record<LeftRailItemId, { label: string; group: "windows" | "actions" }> = {
  agentwatch: { label: "AgentWatch", group: "windows" },
  messagehub: { label: "MessageHub", group: "windows" },
  bind: { label: "Bind Session", group: "actions" },
  "new-group": { label: "New Group", group: "actions" },
  split: { label: "Split View", group: "actions" },
  notes: { label: "Group Notes", group: "actions" },
  search: { label: "Search Chat", group: "actions" },
  refresh: { label: "Refresh All", group: "actions" },
};

function getInitialView(): AppView {
  const params = new URLSearchParams(window.location.search);
  return params.get("view") === "messagehub" ? "messagehub" : "agentwatch";
}

function getInitialTheme(): ThemeMode {
  const saved = window.localStorage.getItem("agentcommand.theme");
  if (saved === "light" || saved === "dark" || saved === "system") return saved;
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
    if (raw) return { ...DEFAULT_CHAT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_CHAT_SETTINGS };
}

function loadInitialRailConfig(): RailConfig {
  try {
    const raw = window.localStorage.getItem("agentcommand.rail_config");
    if (raw) return { ...DEFAULT_RAIL_CONFIG, ...JSON.parse(raw) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_RAIL_CONFIG };
}

function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export default function App() {
  const [view, setView] = useState<AppView>(getInitialView);
  const [themeMode, setThemeMode] = useState<ThemeMode>(getInitialTheme);
  const [chatSettings, setChatSettings] = useState<ChatSettings>(loadInitialChatSettings);
  const [railConfig, setRailConfig] = useState<RailConfig>(loadInitialRailConfig);
  const [leftNavOpen, setLeftNavOpen] = useState<boolean>(() =>
    getInitialBool("agentcommand.left_nav_open", true)
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState<boolean>(() =>
    getInitialBool("agentcommand.right_sidebar_open", true)
  );
  const [rightTab, setRightTab] = useState<RightTab>("status");
  const [showSettingsModal, setShowSettingsModal] = useState(false);

  // Left rail customize & drag-and-drop state
  const [showLeftCustomize, setShowLeftCustomize] = useState(false);
  const [leftDragItem, setLeftDragItem] = useState<LeftRailItemId | null>(null);
  const [leftDropItem, setLeftDropItem] = useState<LeftRailItemId | null>(null);
  const leftCustomizeRef = useRef<HTMLDivElement | null>(null);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [unreadHubCount, setUnreadHubCount] = useState(0);
  const [pendingRelay, setPendingRelay] = useState<RelayPayload | null>(null);
  const [menuCmd, setMenuCmd] = useState<MenuCommand | null>(null);
  const [focusDm, setFocusDm] = useState<FocusDmPayload | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string>("default");

  const isDesktop = Boolean(window.agentCommandDesktop?.isDesktop);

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

  useEffect(() => {
    if (!showLeftCustomize) return;
    const onDown = (e: MouseEvent) => {
      if (leftCustomizeRef.current && !leftCustomizeRef.current.contains(e.target as Node)) {
        setShowLeftCustomize(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [showLeftCustomize]);

  // Hydrate theme, chat_settings, and rail_config from Postgres agent_command.preferences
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
        const savedRail = res.preferences?.rail_config;
        if (savedRail && typeof savedRail === "object") {
          setRailConfig((prev) => {
            const merged = { ...prev, ...(savedRail as Partial<RailConfig>) };
            window.localStorage.setItem("agentcommand.rail_config", JSON.stringify(merged));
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

  const cycleTheme = () => {
    const order: ThemeMode[] = ["system", "dark", "light"];
    const next = order[(order.indexOf(themeMode) + 1) % order.length];
    handleThemeChange(next);
  };

  const handleChatSettingsChange = useCallback((patch: Partial<ChatSettings>) => {
    setChatSettings((prev) => {
      const next = { ...prev, ...patch };
      window.localStorage.setItem("agentcommand.chat_settings", JSON.stringify(next));
      api.setChatSettingsPreference(next).catch(() => {});
      return next;
    });
  }, []);

  const handleRailConfigChange = useCallback((patch: Partial<RailConfig>) => {
    setRailConfig((prev) => {
      const next = { ...prev, ...patch };
      window.localStorage.setItem("agentcommand.rail_config", JSON.stringify(next));
      api.setRailConfigPreference(next).catch(() => {});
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

  const dispatchAgentWatchCmd = useCallback(
    (type: MenuCommand["type"], sessionId?: string) => {
      if (view !== "agentwatch") {
        handleSwitchView("agentwatch");
      }
      setMenuCmd({ id: Date.now(), type, sessionId });
    },
    [view, handleSwitchView]
  );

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

  const activeTurnCount = health?.active_turns?.length || 0;

  // Ordered + visible Left Rail items
  const leftHiddenSet = new Set(railConfig.leftHidden);
  const leftOrderedAll: LeftRailItemId[] = [
    ...railConfig.leftOrder.filter((id) => ALL_LEFT_RAIL_ITEMS.includes(id)),
    ...ALL_LEFT_RAIL_ITEMS.filter((id) => !railConfig.leftOrder.includes(id)),
  ];
  const leftVisible = leftOrderedAll.filter((id) => !leftHiddenSet.has(id));

  const toggleLeftItem = (id: LeftRailItemId) => {
    const nextHidden = leftHiddenSet.has(id)
      ? railConfig.leftHidden.filter((x) => x !== id)
      : [...railConfig.leftHidden, id];
    handleRailConfigChange({ leftHidden: nextHidden });
  };

  const reorderLeftItems = (fromId: LeftRailItemId, toId: LeftRailItemId) => {
    if (fromId === toId) return;
    const next = [...leftOrderedAll];
    const fromIdx = next.indexOf(fromId);
    const toIdx = next.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0) return;
    next.splice(fromIdx, 1);
    next.splice(toIdx, 0, fromId);
    handleRailConfigChange({ leftOrder: next });
  };

  const renderLeftIcon = (id: LeftRailItemId, size = 15) => {
    if (id === "agentwatch") return <Terminal size={size} />;
    if (id === "messagehub") return <MessageSquare size={size} />;
    if (id === "bind") return <Plus size={size} />;
    if (id === "new-group") return <FolderPlus size={size} />;
    if (id === "split") return <Columns2 size={size} />;
    if (id === "notes") return <NotebookPen size={size} />;
    if (id === "search") return <Search size={size} />;
    return <RefreshCw size={size} />;
  };

  const handleLeftAction = (id: LeftRailItemId) => {
    if (id === "agentwatch") handleSwitchView("agentwatch");
    else if (id === "messagehub") handleSwitchView("messagehub");
    else if (id === "bind") dispatchAgentWatchCmd("bind");
    else if (id === "new-group") dispatchAgentWatchCmd("new-group");
    else if (id === "split") dispatchAgentWatchCmd("toggle-split");
    else if (id === "notes") handleOpenScratchpad();
    else if (id === "search") dispatchAgentWatchCmd("search");
    else if (id === "refresh") triggerRefresh();
  };

  const isLeftItemActive = (id: LeftRailItemId) =>
    (id === "agentwatch" && view === "agentwatch") ||
    (id === "messagehub" && view === "messagehub");

  const renderLeftCustomizePopover = () =>
    showLeftCustomize ? (
      <div
        className="rail-customize-popover align-left"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="chat-options-header">
          <span>Customize Left Bar</span>
          <button
            className="btn btn-sm btn-ghost"
            style={{ padding: "2px 6px", fontSize: 11 }}
            onClick={() =>
              handleRailConfigChange({
                leftOrder: [...DEFAULT_RAIL_CONFIG.leftOrder],
                leftHidden: [...DEFAULT_RAIL_CONFIG.leftHidden],
              })
            }
            title="Reset left bar to defaults"
          >
            <RotateCcw size={11} />
            Reset
          </button>
        </div>
        <div className="rail-customize-hint">Check icons to show · drag items to reorder</div>
        {leftOrderedAll.map((id) => (
          <label className="rail-customize-row" key={id}>
            <input
              type="checkbox"
              checked={!leftHiddenSet.has(id)}
              onChange={() => toggleLeftItem(id)}
            />
            <span className="rail-customize-name">{LEFT_META[id].label}</span>
          </label>
        ))}
      </div>
    ) : null;

  return (
    <div className={`app-shell ${isDesktop ? "is-desktop" : ""}`}>
      {/* Full-height 3-Column Shell — Zero HTML top bar! */}
      <div className="shell-body">
        {/* LEFT BAR: Expanded Drawer OR Collapsed 46px Slim Icon Rail */}
        {leftNavOpen ? (
          <nav className="left-nav-drawer" aria-label="Primary navigation">
            <div className="left-nav-header">
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className="brand-mark-sm">AC</span>
                <span className="left-nav-brand">AgentCommand</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                <button
                  className="btn btn-ghost btn-icon"
                  onClick={() => setLeftNavOpen(false)}
                  title="Collapse to slim icon rail (Ctrl+B)"
                >
                  <ChevronLeft size={14} />
                </button>
              </div>
            </div>

            <div className="left-nav-section" style={{ flex: 1, overflowY: "auto" }}>
              {leftVisible.map((id) => {
                const isDrop = leftDropItem === id && leftDragItem !== id;
                const active = isLeftItemActive(id);
                return (
                  <button
                    key={id}
                    draggable
                    onDragStart={() => setLeftDragItem(id)}
                    onDragOver={(e) => {
                      if (!leftDragItem) return;
                      e.preventDefault();
                      setLeftDropItem(id);
                    }}
                    onDragLeave={() => {
                      if (leftDropItem === id) setLeftDropItem(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (leftDragItem) reorderLeftItems(leftDragItem, id);
                      setLeftDragItem(null);
                      setLeftDropItem(null);
                    }}
                    onDragEnd={() => {
                      setLeftDragItem(null);
                      setLeftDropItem(null);
                    }}
                    className={`left-nav-btn ${active ? "active" : ""} ${
                      isDrop ? "rail-drop-target" : ""
                    }`}
                    onClick={() => handleLeftAction(id)}
                    title={`${LEFT_META[id].label} (drag to reorder)`}
                  >
                    <span className="left-nav-btn-left">
                      {renderLeftIcon(id, 15)}
                      <span>{LEFT_META[id].label}</span>
                    </span>
                    {id === "agentwatch" && activeTurnCount > 0 && (
                      <span className="badge badge-state-busy">{activeTurnCount}</span>
                    )}
                    {id === "messagehub" && unreadHubCount > 0 && view !== "messagehub" && (
                      <span className="unread-badge">
                        {unreadHubCount > 99 ? "99+" : unreadHubCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Bottom-Left: Customize + Quick Theme + Settings */}
            <div className="left-nav-footer" ref={leftCustomizeRef}>
              {renderLeftCustomizePopover()}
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
              <div style={{ display: "flex", gap: 4 }}>
                <button
                  className="left-nav-btn"
                  style={{ flex: 1 }}
                  onClick={() => setShowSettingsModal(true)}
                >
                  <span className="left-nav-btn-left">
                    <Settings size={15} />
                    <span>Settings</span>
                  </span>
                </button>
                <button
                  className={`btn btn-ghost btn-icon ${showLeftCustomize ? "active" : ""}`}
                  onClick={() => setShowLeftCustomize((v) => !v)}
                  title="Add or remove icons on left bar"
                >
                  <SlidersHorizontal size={14} />
                </button>
              </div>
            </div>
          </nav>
        ) : (
          <nav className="rail-collapsed rail-left" aria-label="Primary navigation (collapsed)">
            <button
              className="rail-icon-btn"
              onClick={() => setLeftNavOpen(true)}
              title="Expand Left Bar (Ctrl+B)"
            >
              <ChevronRight size={15} />
            </button>

            <div className="rail-sep" />

            <div className="rail-icons-stack">
              {leftVisible.map((id) => {
                const isDrop = leftDropItem === id && leftDragItem !== id;
                const active = isLeftItemActive(id);
                return (
                  <button
                    key={id}
                    draggable
                    onDragStart={() => setLeftDragItem(id)}
                    onDragOver={(e) => {
                      if (!leftDragItem) return;
                      e.preventDefault();
                      setLeftDropItem(id);
                    }}
                    onDragLeave={() => {
                      if (leftDropItem === id) setLeftDropItem(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (leftDragItem) reorderLeftItems(leftDragItem, id);
                      setLeftDragItem(null);
                      setLeftDropItem(null);
                    }}
                    onDragEnd={() => {
                      setLeftDragItem(null);
                      setLeftDropItem(null);
                    }}
                    className={`rail-icon-btn ${active ? "active" : ""} ${
                      isDrop ? "rail-drop-target" : ""
                    }`}
                    onClick={() => handleLeftAction(id)}
                    title={`${LEFT_META[id].label} (drag to reorder)`}
                  >
                    {renderLeftIcon(id, 15)}
                    {id === "agentwatch" && activeTurnCount > 0 && (
                      <span className="rail-mini-badge">{activeTurnCount}</span>
                    )}
                    {id === "messagehub" && unreadHubCount > 0 && view !== "messagehub" && (
                      <span className="rail-mini-badge">
                        {unreadHubCount > 9 ? "9+" : unreadHubCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="rail-footer-stack" ref={leftCustomizeRef}>
              {renderLeftCustomizePopover()}
              <button
                className={`rail-icon-btn ${showLeftCustomize ? "active" : ""}`}
                onClick={() => setShowLeftCustomize((v) => !v)}
                title="Add or remove icons on left bar"
              >
                <SlidersHorizontal size={14} />
              </button>
              <button
                className="rail-icon-btn"
                onClick={cycleTheme}
                title={`Theme: ${themeMode} (click to cycle System / Dark / Light)`}
              >
                {themeMode === "dark" ? (
                  <Moon size={14} />
                ) : themeMode === "light" ? (
                  <Sun size={14} />
                ) : (
                  <Monitor size={14} />
                )}
              </button>
              <button
                className="rail-icon-btn"
                onClick={() => setShowSettingsModal(true)}
                title="Settings"
              >
                <Settings size={15} />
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

        {/* RIGHT BAR: Symmetric Expanded Status/Notes Panel OR Collapsed 46px Slim Icon Rail */}
        <RightStatusSidebar
          open={rightSidebarOpen}
          onToggleOpen={() => setRightSidebarOpen((v) => !v)}
          tab={rightTab}
          onTabChange={setRightTab}
          railConfig={railConfig}
          onRailConfigChange={handleRailConfigChange}
          onResetRightRail={() =>
            handleRailConfigChange({
              rightOrder: [...DEFAULT_RAIL_CONFIG.rightOrder],
              rightHidden: [...DEFAULT_RAIL_CONFIG.rightHidden],
            })
          }
          health={health}
          activeGroupId={activeGroupId}
          refreshTick={refreshTick}
          onJumpToDm={handleJumpToDm}
          onJumpToSession={(sid) => dispatchAgentWatchCmd("focus-session", sid)}
          onRefreshAll={triggerRefresh}
        />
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
          onResetRails={() => handleRailConfigChange({ ...DEFAULT_RAIL_CONFIG })}
          onClose={() => setShowSettingsModal(false)}
        />
      )}
    </div>
  );
}
