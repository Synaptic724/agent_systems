import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Cpu,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ServerCog,
  Settings,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import { api } from "./api";
import {
  ALL_LEFT_RAIL_ITEMS,
  DEFAULT_CHAT_SETTINGS,
  DEFAULT_PROVIDER_BILLING,
  DEFAULT_RAIL_CONFIG,
} from "./types";
import type {
  AppView,
  ChatSettings,
  HealthResponse,
  LeftRailItemId,
  ProviderBillingConfig,
  RailConfig,
  ThemeMode,
} from "./types";
import { AgentWatch } from "./components/AgentWatch";
import { DocumentViewerPane } from "./components/DocumentViewerPane";
import type { OpenDocTab } from "./components/DocumentViewerPane";
import { MessageHub } from "./components/MessageHub";
import { ProviderSettingsModal } from "./components/ProviderSettingsModal";
import { RightStatusSidebar } from "./components/RightStatusSidebar";
import { SettingsModal } from "./components/SettingsModal";
import { FileViewerProvider } from "./fileViewerContext";
import { isViewableFileHref } from "./fileViewerTypes";

declare global {
  interface Window {
    agentCommandDesktop?: {
      isDesktop: boolean;
      openMessageHub: () => Promise<{ ok: boolean }>;
      setNativeTheme: (mode: ThemeMode) => Promise<{ ok: boolean }>;
      toggleDevTools?: () => Promise<{ ok: boolean }>;
      restartBackend?: () => Promise<{ ok: boolean; restarting?: boolean }>;
      setZoomFactor?: (factor: number) => Promise<{ ok: boolean; factor: number }>;
      getZoomFactor?: () => Promise<{ ok: boolean; factor: number }>;
      onZoomChanged?: (cb: (factor: number) => void) => () => void;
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
  type: "focus-session";
  sessionId: string;
}

export interface FocusDmPayload {
  id: number;
  agentId: string;
}

const LEFT_META: Record<LeftRailItemId, { label: string }> = {
  agentwatch: { label: "AgentWatch" },
  messagehub: { label: "MessageHub" },
  refresh: { label: "Refresh All" },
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

function loadInitialProviderBilling(): ProviderBillingConfig {
  try {
    const raw = window.localStorage.getItem("agentcommand.provider_billing");
    if (raw) return { ...DEFAULT_PROVIDER_BILLING, ...JSON.parse(raw) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_PROVIDER_BILLING };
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
  const [providerBilling, setProviderBilling] = useState<ProviderBillingConfig>(
    loadInitialProviderBilling
  );
  const [leftNavOpen, setLeftNavOpen] = useState<boolean>(() =>
    getInitialBool("agentcommand.left_nav_open", true)
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState<boolean>(() =>
    getInitialBool("agentcommand.right_sidebar_open", true)
  );
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showProviderSettingsModal, setShowProviderSettingsModal] = useState(false);
  const [restartingBackend, setRestartingBackend] = useState(false);

  // Side-by-side Document Viewer state (accessible from AgentWatch, MessageHub, Group Notes, & Docs)
  const [openDocTabs, setOpenDocTabs] = useState<OpenDocTab[]>([]);
  const [activeDocTabId, setActiveDocTabId] = useState<string>("");
  const openDocTabsRef = useRef<OpenDocTab[]>([]);
  useEffect(() => {
    openDocTabsRef.current = openDocTabs;
  }, [openDocTabs]);

  const [docViewerWidthPct, setDocViewerWidthPct] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem("agentcommand.doc_viewer_width_pct") || "46");
    return Number.isFinite(saved) && saved >= 26 && saved <= 76 ? saved : 46;
  });

  useEffect(() => {
    window.localStorage.setItem("agentcommand.doc_viewer_width_pct", String(docViewerWidthPct));
  }, [docViewerWidthPct]);

  const loadDocIntoTab = useCallback(async (tabId: string, rawHref: string, baseCwd: string) => {
    setOpenDocTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, loading: true, error: "" } : t))
    );
    try {
      const doc = await api.readLocalFile(rawHref, baseCwd);
      const canonId = doc.path.toLowerCase();
      setOpenDocTabs((prev) => {
        const existingOther = prev.find((t) => t.id === canonId && t.id !== tabId);
        if (existingOther) {
          return prev
            .filter((t) => t.id !== tabId)
            .map((t) =>
              t.id === canonId
                ? {
                    ...t,
                    rawHref,
                    baseCwd: doc.parent_dir || baseCwd,
                    doc,
                    loading: false,
                    error: "",
                    lineStart: doc.line_start,
                    lineEnd: doc.line_end,
                  }
                : t
            );
        }
        return prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                id: canonId,
                baseCwd: doc.parent_dir || baseCwd,
                doc,
                loading: false,
                error: "",
                lineStart: doc.line_start,
                lineEnd: doc.line_end,
              }
            : t
        );
      });
      setActiveDocTabId((cur) => (cur === tabId ? canonId : cur));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setOpenDocTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, loading: false, error: msg } : t))
      );
    }
  }, []);

  const handleOpenFileInViewer = useCallback(
    (rawHref: string, baseCwd = "") => {
      const cleaned = rawHref.trim();
      if (!cleaned || !isViewableFileHref(cleaned)) return;
      const lowerCleaned = cleaned.toLowerCase();
      const tempId = `doc:${lowerCleaned}`;
      const existing = openDocTabsRef.current.find(
        (t) =>
          t.id === tempId ||
          t.id === lowerCleaned ||
          (t.rawHref.toLowerCase() === lowerCleaned && t.baseCwd === baseCwd)
      );
      if (existing) {
        setActiveDocTabId(existing.id);
        void loadDocIntoTab(existing.id, cleaned, baseCwd);
        return;
      }
      const newTab: OpenDocTab = {
        id: tempId,
        rawHref: cleaned,
        baseCwd,
        doc: null,
        loading: true,
        error: "",
        lineStart: null,
        lineEnd: null,
      };
      setOpenDocTabs((prev) => [...prev, newTab]);
      setActiveDocTabId(tempId);
      void loadDocIntoTab(tempId, cleaned, baseCwd);
    },
    [loadDocIntoTab]
  );

  const handleReloadDocTab = useCallback(
    (tabId: string) => {
      const tab = openDocTabsRef.current.find((t) => t.id === tabId);
      if (!tab) return;
      void loadDocIntoTab(tab.id, tab.doc?.path || tab.rawHref, tab.baseCwd);
    },
    [loadDocIntoTab]
  );

  const handleCloseDocTab = useCallback((tabId: string) => {
    const prev = openDocTabsRef.current;
    const idx = prev.findIndex((t) => t.id === tabId);
    const next = prev.filter((t) => t.id !== tabId);
    setOpenDocTabs(next);
    setActiveDocTabId((cur) => {
      if (cur !== tabId) return cur;
      if (next.length === 0) return "";
      return next[Math.min(idx, next.length - 1)].id;
    });
  }, []);

  const handleCloseAllDocs = useCallback(() => {
    setOpenDocTabs([]);
    setActiveDocTabId("");
  }, []);

  const fileViewerContextValue = useMemo(
    () => ({ openFile: handleOpenFileInViewer }),
    [handleOpenFileInViewer]
  );

  const handleRestartBackend = async () => {
    if (restartingBackend) return;
    setRestartingBackend(true);
    let oldPid: number | undefined;
    try {
      const h = await api.health();
      oldPid = (h as HealthResponse & { pid?: number }).pid;
    } catch {
      // backend may already be down
    }
    let triggeredViaApi = false;
    try {
      const res = await api.restartBackend();
      if (res.old_pid) oldPid = res.old_pid;
      triggeredViaApi = Boolean(res.ok);
    } catch {
      // Backend may already be dead — fall back to Electron IPC below
    }
    if (!triggeredViaApi && window.agentCommandDesktop?.restartBackend) {
      try {
        await window.agentCommandDesktop.restartBackend();
      } catch {
        // ignore
      }
    }
    // Wait briefly for the old process to exit, then poll /api/health until a NEW PID responds
    const startedAt = Date.now();
    const poll = async () => {
      await new Promise((r) => setTimeout(r, 1200));
      while (Date.now() - startedAt < 22000) {
        try {
          const h = (await api.health()) as HealthResponse & { pid?: number };
          if (h && (!oldPid || (h.pid && h.pid !== oldPid))) {
            window.location.reload();
            return;
          }
        } catch {
          // still restarting
        }
        await new Promise((r) => setTimeout(r, 450));
      }
      setRestartingBackend(false);
      window.location.reload();
    };
    void poll();
  };
  const [zoomFactor, setZoomFactor] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem("agentcommand.zoom") || "1");
    return Number.isFinite(saved) && saved >= 0.25 && saved <= 5.0 ? saved : 1.0;
  });
  const [zoomHudVisible, setZoomHudVisible] = useState(false);
  const zoomHudTimerRef = useRef<number | null>(null);
  const zoomFactorRef = useRef<number>(zoomFactor);

  useEffect(() => {
    zoomFactorRef.current = zoomFactor;
  }, [zoomFactor]);

  const showZoomHud = useCallback((factor: number) => {
    setZoomFactor(factor);
    window.localStorage.setItem("agentcommand.zoom", String(factor));
    setZoomHudVisible(true);
    if (zoomHudTimerRef.current !== null) {
      window.clearTimeout(zoomHudTimerRef.current);
    }
    zoomHudTimerRef.current = window.setTimeout(() => {
      zoomHudTimerRef.current = null;
      setZoomHudVisible(false);
    }, 1250);
  }, []);

  const applyZoomFactor = useCallback(
    (rawFactor: number, showHud = true) => {
      const hasNative = Boolean(window.agentCommandDesktop?.setZoomFactor);
      const minZ = hasNative ? 0.25 : 0.5;
      const maxZ = hasNative ? 5.0 : 3.0;
      const clamped = Math.round(Math.max(minZ, Math.min(maxZ, rawFactor)) * 100) / 100;
      const desktop = window.agentCommandDesktop;
      if (desktop?.setZoomFactor) {
        (document.documentElement.style as CSSStyleDeclaration & { zoom?: string }).zoom = "";
        void desktop.setZoomFactor(clamped);
      } else {
        (document.documentElement.style as CSSStyleDeclaration & { zoom?: string }).zoom =
          clamped === 1 ? "" : String(clamped);
      }
      if (showHud) {
        showZoomHud(clamped);
      } else {
        setZoomFactor(clamped);
      }
    },
    [showZoomHud]
  );

  // Restore saved zoom on load and subscribe to native Electron Ctrl++/Ctrl+-/Ctrl+0 events
  useEffect(() => {
    applyZoomFactor(zoomFactorRef.current, false);
    const unsub = window.agentCommandDesktop?.onZoomChanged?.((factor) => {
      showZoomHud(factor);
    });
    return () => {
      unsub?.();
      if (zoomHudTimerRef.current !== null) {
        window.clearTimeout(zoomHudTimerRef.current);
      }
    };
  }, [applyZoomFactor, showZoomHud]);

  // Keyboard & Ctrl+Wheel zoom (works immediately on reload & in browser, holds smoothly up to 300%)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      // When native Electron before-input-event handles it, onZoomChanged updates the HUD directly
      if (window.agentCommandDesktop?.onZoomChanged) return;
      const k = e.key;
      const code = e.code || "";
      if (k === "+" || k === "=" || code === "Equal" || code === "NumpadAdd") {
        e.preventDefault();
        applyZoomFactor(zoomFactorRef.current + 0.1, true);
      } else if (k === "-" || k === "_" || code === "Minus" || code === "NumpadSubtract") {
        e.preventDefault();
        applyZoomFactor(zoomFactorRef.current - 0.1, true);
      } else if (k === "0" || code === "Digit0" || code === "Numpad0") {
        e.preventDefault();
        applyZoomFactor(1.0, true);
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.1 : -0.1;
      applyZoomFactor(zoomFactorRef.current + step, true);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("wheel", onWheel);
    };
  }, [applyZoomFactor]);

  // Left rail customize & drag-and-drop state
  const [showLeftCustomize, setShowLeftCustomize] = useState(false);
  const [leftPopoverPos, setLeftPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const [leftDragItem, setLeftDragItem] = useState<LeftRailItemId | null>(null);
  const [leftDropItem, setLeftDropItem] = useState<LeftRailItemId | null>(null);
  const leftCustomizeBtnRef = useRef<HTMLButtonElement | null>(null);
  const leftPopoverElRef = useRef<HTMLDivElement | null>(null);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [refreshTick, setRefreshTick] = useState(0);
  const [unreadHubCount, setUnreadHubCount] = useState(0);
  const [pendingRelay, setPendingRelay] = useState<RelayPayload | null>(null);
  const [menuCmd, setMenuCmd] = useState<MenuCommand | null>(null);
  const [focusDm, setFocusDm] = useState<FocusDmPayload | null>(null);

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
        ? "MessageHub — SynapticCommand"
        : `${badge}AgentWatch — SynapticCommand`;
  }, [view, unreadHubCount]);

  useEffect(() => {
    if (!showLeftCustomize) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        leftPopoverElRef.current?.contains(target) ||
        leftCustomizeBtnRef.current?.contains(target)
      ) {
        return;
      }
      setShowLeftCustomize(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowLeftCustomize(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [showLeftCustomize]);

  const toggleLeftCustomize = () => {
    if (showLeftCustomize) {
      setShowLeftCustomize(false);
      return;
    }
    const rect = leftCustomizeBtnRef.current?.getBoundingClientRect();
    const drawerWidth = leftNavOpen ? 204 : 52;
    setLeftPopoverPos({
      left: Math.max(drawerWidth + 8, (rect?.right ?? drawerWidth) + 10),
      top: rect ? Math.min(window.innerHeight - 220, Math.max(12, rect.top)) : 120,
    });
    setShowLeftCustomize(true);
  };

  // Hydrate theme, chat_settings, and rail_config from Postgres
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
        const savedBilling = res.preferences?.provider_billing;
        if (savedBilling && typeof savedBilling === "object") {
          setProviderBilling((prev) => {
            const merged = { ...prev, ...(savedBilling as Partial<ProviderBillingConfig>) };
            window.localStorage.setItem("agentcommand.provider_billing", JSON.stringify(merged));
            return merged;
          });
        }
      })
      .catch(() => {});
  }, []);

  const loadHealth = useCallback(async (forceRefresh = false) => {
    try {
      const h = await api.health(forceRefresh);
      setHealth(h);
    } catch {
      setHealth(null);
    }
  }, []);

  useEffect(() => {
    void loadHealth(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        void loadHealth(false);
      }
    }, 12000);
    const onVis = () => {
      if (document.visibilityState === "visible") {
        void loadHealth(false);
      }
    };
    const onOnline = () => {
      setBrowserOnline(true);
      void loadHealth(true);
    };
    const onOffline = () => {
      setBrowserOnline(false);
      void loadHealth(true);
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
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

  const handleRailConfigChange = useCallback((patch: Partial<RailConfig>) => {
    setRailConfig((prev) => {
      const next = { ...prev, ...patch };
      window.localStorage.setItem("agentcommand.rail_config", JSON.stringify(next));
      api.setRailConfigPreference(next).catch(() => {});
      return next;
    });
  }, []);

  const handleProviderBillingChange = useCallback((patch: Partial<ProviderBillingConfig>) => {
    setProviderBilling((prev) => {
      const next = { ...prev, ...patch };
      window.localStorage.setItem("agentcommand.provider_billing", JSON.stringify(next));
      api.setProviderBillingPreference(next).catch(() => {});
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

  const handleJumpToSession = useCallback(
    (sessionId: string) => {
      if (view !== "agentwatch") handleSwitchView("agentwatch");
      setMenuCmd({ id: Date.now(), type: "focus-session", sessionId });
    },
    [view, handleSwitchView]
  );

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
    void loadHealth(true);
  }, [loadHealth]);

  const activeTurnCount = health?.active_turns?.length || 0;

  // Ordered + visible outer Left Rail items (O(L) Set-based lookup instead of O(L²))
  const { leftHiddenSet, leftOrderedAll, leftVisible } = useMemo(() => {
    const hidden = new Set(railConfig.leftHidden);
    const validAll = new Set<LeftRailItemId>(ALL_LEFT_RAIL_ITEMS);
    const inOrder = new Set<LeftRailItemId>(railConfig.leftOrder);
    const ordered: LeftRailItemId[] = [
      ...railConfig.leftOrder.filter((id) => validAll.has(id)),
      ...ALL_LEFT_RAIL_ITEMS.filter((id) => !inOrder.has(id)),
    ];
    return {
      leftHiddenSet: hidden,
      leftOrderedAll: ordered,
      leftVisible: ordered.filter((id) => !hidden.has(id)),
    };
  }, [railConfig.leftHidden, railConfig.leftOrder]);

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
    return <RefreshCw size={size} />;
  };

  const handleLeftAction = (id: LeftRailItemId) => {
    if (id === "agentwatch") handleSwitchView("agentwatch");
    else if (id === "messagehub") handleSwitchView("messagehub");
    else if (id === "refresh") triggerRefresh();
  };

  const isLeftItemActive = (id: LeftRailItemId) =>
    (id === "agentwatch" && view === "agentwatch") ||
    (id === "messagehub" && view === "messagehub");

  const renderLeftCustomizePopover = () =>
    showLeftCustomize && leftPopoverPos
      ? createPortal(
          <div
            ref={leftPopoverElRef}
            className="rail-customize-popover rail-customize-floating"
            style={{ left: leftPopoverPos.left, top: leftPopoverPos.top, bottom: "auto" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="chat-options-header">
              <span>Customize App Rail</span>
              <button
                className="btn btn-sm btn-ghost"
                style={{ padding: "2px 6px", fontSize: 11 }}
                onClick={() =>
                  handleRailConfigChange({
                    leftOrder: [...DEFAULT_RAIL_CONFIG.leftOrder],
                    leftHidden: [...DEFAULT_RAIL_CONFIG.leftHidden],
                  })
                }
              >
                <RotateCcw size={11} />
                Reset
              </button>
            </div>
            <div className="rail-customize-hint">Check windows to show · drag icons to reorder</div>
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
          </div>,
          document.body
        )
      : null;

  return (
    <div className={`app-shell ${isDesktop ? "is-desktop" : ""}`}>
      <div className="shell-body">
        {/* OUTER LEFT BAR: Pure App & Window Navigation */}
        {leftNavOpen ? (
          <nav className="left-nav-drawer" aria-label="App windows navigation">
            <div className="left-nav-header">
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className="brand-mark-sm">AC</span>
                <span className="left-nav-brand">SynapticCommand</span>
              </div>
              <button
                className="btn btn-ghost btn-icon"
                onClick={() => setLeftNavOpen(false)}
                title="Collapse to slim icon rail (Ctrl+B)"
              >
                <ChevronLeft size={14} />
              </button>
            </div>

            <div className="left-nav-section" style={{ flex: 1, overflowY: "auto" }}>
              <div className="left-nav-label">Windows</div>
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
              <button
                ref={leftCustomizeBtnRef}
                className={`left-nav-btn ${showLeftCustomize ? "active" : ""}`}
                style={{ opacity: 0.82, marginTop: 4 }}
                onClick={toggleLeftCustomize}
                title="Add or remove items on this bar"
              >
                <span className="left-nav-btn-left">
                  <SlidersHorizontal size={14} />
                  <span>Customize</span>
                </span>
              </button>
              <button
                className={`left-nav-btn ${showProviderSettingsModal ? "active" : ""}`}
                style={{ opacity: 0.9 }}
                onClick={() => setShowProviderSettingsModal(true)}
                title="Provider Settings & Usage (Antigravity + Claude 5h & Weekly Quotas)"
              >
                <span className="left-nav-btn-left">
                  <Cpu size={15} />
                  <span>Provider Settings</span>
                </span>
              </button>
              <button
                className="left-nav-btn"
                style={{ opacity: 0.88 }}
                onClick={() => setShowSettingsModal(true)}
                title="SynapticCommand Settings (Theme, Font, Message History Filter, Alerts)"
              >
                <span className="left-nav-btn-left">
                  <Settings size={15} />
                  <span>Settings</span>
                </span>
              </button>
              <button
                className="left-nav-btn"
                style={{ opacity: 0.82 }}
                disabled={restartingBackend}
                onClick={() => void handleRestartBackend()}
                title={`Restart Python 3.14.11t backend on port 8765 and reload UI${
                  (health as (HealthResponse & { pid?: number }) | null)?.pid
                    ? ` (live PID ${(health as HealthResponse & { pid?: number }).pid})`
                    : ""
                }`}
              >
                <span className="left-nav-btn-left">
                  <ServerCog size={15} className={restartingBackend ? "spin-icon" : ""} />
                  <span>{restartingBackend ? "Restarting…" : "Restart Backend"}</span>
                </span>
              </button>
              <button
                className="left-nav-btn"
                style={{ opacity: 0.82 }}
                onClick={() => window.location.reload()}
                title="Reload UI window (Ctrl+R)"
              >
                <span className="left-nav-btn-left">
                  <RotateCw size={14} />
                  <span>Reload UI</span>
                </span>
              </button>
            </div>
          </nav>
        ) : (
          <nav className="rail-collapsed rail-left" aria-label="App windows rail (collapsed)">
            <button
              className="rail-icon-btn"
              onClick={() => setLeftNavOpen(true)}
              title="Expand App Bar (Ctrl+B)"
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
              <button
                ref={leftCustomizeBtnRef}
                className={`rail-icon-btn ${showLeftCustomize ? "active" : ""}`}
                style={{ opacity: 0.82, marginTop: 2 }}
                onClick={toggleLeftCustomize}
                title="Customize left rail icons"
              >
                <SlidersHorizontal size={14} />
              </button>
              <button
                className={`rail-icon-btn ${showProviderSettingsModal ? "active" : ""}`}
                onClick={() => setShowProviderSettingsModal(true)}
                title="Provider Settings & Usage (Antigravity + Claude 5h & Weekly Quotas)"
              >
                <Cpu size={15} />
              </button>
              <button
                className="rail-icon-btn"
                onClick={() => setShowSettingsModal(true)}
                title="Settings (Theme, Font, Message History Filter, Alerts)"
              >
                <Settings size={15} />
              </button>
              <button
                className="rail-icon-btn"
                style={{ opacity: 0.82 }}
                disabled={restartingBackend}
                onClick={() => void handleRestartBackend()}
                title={restartingBackend ? "Restarting backend…" : "Restart Backend (Python 3.14.11t) & Reload"}
              >
                <ServerCog size={15} className={restartingBackend ? "spin-icon" : ""} />
              </button>
              <button
                className="rail-icon-btn"
                style={{ opacity: 0.82 }}
                onClick={() => window.location.reload()}
                title="Reload UI (Ctrl+R)"
              >
                <RotateCw size={14} />
              </button>
            </div>
          </nav>
        )}

        {/* Inner Workspace Window Frame */}
        <FileViewerProvider value={fileViewerContextValue}>
          <div className="inner-window-wrap">
            <div className={`inner-window-frame ${openDocTabs.length > 0 ? "has-doc-viewer" : ""}`}>
              <div className="inner-window-primary">
                <div style={{ display: view === "agentwatch" ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 }}>
                  <AgentWatch
                    refreshTick={refreshTick}
                    isActive={view === "agentwatch"}
                    chatSettings={chatSettings}
                    providerBilling={providerBilling}
                    onChatSettingsChange={handleChatSettingsChange}
                    pendingRelay={pendingRelay}
                    onRelayHandled={() => setPendingRelay(null)}
                    menuCommand={menuCmd}
                    onMenuCommandHandled={() => setMenuCmd(null)}
                  />
                </div>
                <div style={{ display: view === "messagehub" ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 }}>
                  <MessageHub
                    refreshTick={refreshTick}
                    isActive={view === "messagehub"}
                    chatSettings={chatSettings}
                    onChatSettingsChange={handleChatSettingsChange}
                    focusDm={focusDm}
                    onFocusDmHandled={() => setFocusDm(null)}
                    onLiveEvent={handleHubLiveEvent}
                    onRelayToSession={handleRelayToSession}
                  />
                </div>
              </div>

              {openDocTabs.length > 0 && (
                <DocumentViewerPane
                  tabs={openDocTabs}
                  activeTabId={activeDocTabId}
                  widthPct={docViewerWidthPct}
                  onWidthPctChange={setDocViewerWidthPct}
                  onSelectTab={setActiveDocTabId}
                  onCloseTab={handleCloseDocTab}
                  onCloseAll={handleCloseAllDocs}
                  onReloadTab={handleReloadDocTab}
                  onOpenFile={handleOpenFileInViewer}
                />
              )}
            </div>
          </div>
        </FileViewerProvider>

        {/* OUTER RIGHT BAR: 100% Pure App-Wide Live Status */}
        <RightStatusSidebar
          open={rightSidebarOpen}
          onToggleOpen={() => setRightSidebarOpen((v) => !v)}
          railConfig={railConfig}
          onRailConfigChange={handleRailConfigChange}
          onResetRightRail={() =>
            handleRailConfigChange({
              rightOrder: [...DEFAULT_RAIL_CONFIG.rightOrder],
              rightHidden: [...DEFAULT_RAIL_CONFIG.rightHidden],
            })
          }
          health={health}
          browserOnline={browserOnline}
          refreshTick={refreshTick}
          onJumpToDm={handleJumpToDm}
          onJumpToSession={handleJumpToSession}
          onRefreshAll={triggerRefresh}
        />
      </div>

      {renderLeftCustomizePopover()}

      {zoomHudVisible && (
        <div className="zoom-hud-pill" role="status" aria-live="polite">
          <span>Zoom {Math.round(zoomFactor * 100)}%</span>
          {zoomFactor >= (window.agentCommandDesktop?.setZoomFactor ? 5.0 : 3.0) && (
            <span className="zoom-hud-tag">MAX</span>
          )}
          {zoomFactor <= (window.agentCommandDesktop?.setZoomFactor ? 0.25 : 0.5) && (
            <span className="zoom-hud-tag">MIN</span>
          )}
          {zoomFactor !== 1.0 && (
            <button
              className="zoom-hud-reset"
              onClick={() => applyZoomFactor(1.0, true)}
              title="Reset zoom (Ctrl+0)"
            >
              Reset
            </button>
          )}
        </div>
      )}

      {showProviderSettingsModal && (
        <ProviderSettingsModal
          providerBilling={providerBilling}
          onProviderBillingChange={handleProviderBillingChange}
          onClose={() => setShowProviderSettingsModal(false)}
        />
      )}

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
