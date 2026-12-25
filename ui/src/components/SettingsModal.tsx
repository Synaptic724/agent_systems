import { Bell, Monitor, Moon, Settings, Sun, X } from "lucide-react";
import { requestNotificationPermission } from "../notify";
import type { ChatFontFamily, ChatFontSize, ChatSettings, ThemeMode } from "../types";

interface Props {
  themeMode: ThemeMode;
  onThemeChange: (mode: ThemeMode) => void;
  chatSettings: ChatSettings;
  onChatSettingsChange: (patch: Partial<ChatSettings>) => void;
  leftNavOpen: boolean;
  onToggleLeftNav: () => void;
  rightSidebarOpen: boolean;
  onToggleRightSidebar: () => void;
  isDesktop?: boolean;
  onResetRails?: () => void;
  onClose: () => void;
}

export function SettingsModal({
  themeMode,
  onThemeChange,
  chatSettings,
  onChatSettingsChange,
  leftNavOpen,
  onToggleLeftNav,
  rightSidebarOpen,
  onToggleRightSidebar,
  isDesktop = false,
  onResetRails,
  onClose,
}: Props) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 500 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Settings size={15} />
            <h3>SynapticCommand Settings</h3>
          </div>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 16 }}>
          {/* Appearance */}
          <div className="chat-opt-row">
            <span className="chat-opt-label">Appearance Theme</span>
            <div className="chat-opt-segmented">
              <button
                className={`chat-opt-seg-btn ${themeMode === "system" ? "active" : ""}`}
                onClick={() => onThemeChange("system")}
              >
                <Monitor size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                System
              </button>
              <button
                className={`chat-opt-seg-btn ${themeMode === "dark" ? "active" : ""}`}
                onClick={() => onThemeChange("dark")}
              >
                <Moon size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                Dark
              </button>
              <button
                className={`chat-opt-seg-btn ${themeMode === "light" ? "active" : ""}`}
                onClick={() => onThemeChange("light")}
              >
                <Sun size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                Light
              </button>
            </div>
          </div>

          {/* Typography */}
          <div className="field-row">
            <div className="chat-opt-row">
              <span className="chat-opt-label">Chat Font Style</span>
              <div className="chat-opt-segmented">
                {(["sans", "mono", "serif"] as ChatFontFamily[]).map((ff) => (
                  <button
                    key={ff}
                    className={`chat-opt-seg-btn ${chatSettings.fontFamily === ff ? "active" : ""}`}
                    onClick={() => onChatSettingsChange({ fontFamily: ff })}
                  >
                    {ff === "sans" ? "Sans" : ff === "mono" ? "Mono" : "Serif"}
                  </button>
                ))}
              </div>
            </div>
            <div className="chat-opt-row">
              <span className="chat-opt-label">Chat Font Size</span>
              <div className="chat-opt-segmented">
                {(
                  [
                    ["sm", "S"],
                    ["md", "M"],
                    ["lg", "L"],
                    ["xl", "XL"],
                  ] as Array<[ChatFontSize, string]>
                ).map(([sz, label]) => (
                  <button
                    key={sz}
                    className={`chat-opt-seg-btn ${chatSettings.fontSize === sz ? "active" : ""}`}
                    onClick={() => onChatSettingsChange({ fontSize: sz })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Message History Filter */}
          <div className="chat-opt-row">
            <span className="chat-opt-label">Message History Filter</span>
            <div className="chat-opt-row-inline">
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={chatSettings.collapseEnabled}
                  onChange={(e) => onChatSettingsChange({ collapseEnabled: e.target.checked })}
                />
                <span>Auto-collapse messages older than</span>
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  className="input chat-opt-num"
                  value={chatSettings.collapseOlderMinutes}
                  onChange={(e) =>
                    onChatSettingsChange({
                      collapseOlderMinutes: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                />
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>min</span>
              </div>
            </div>
            <div className="chat-opt-row-inline">
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={chatSettings.hideEnabled}
                  onChange={(e) => onChatSettingsChange({ hideEnabled: e.target.checked })}
                />
                <span>Hide messages older than</span>
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  className="input chat-opt-num"
                  value={chatSettings.hideOlderMinutes}
                  onChange={(e) =>
                    onChatSettingsChange({
                      hideOlderMinutes: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                />
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>min</span>
              </div>
            </div>
          </div>

          {/* Alerts & Panels */}
          <div className="chat-opt-row">
            <span className="chat-opt-label">Alerts &amp; Layout</span>
            <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Bell size={13} />
                Desktop notifications when turns finish or NATS messages arrive
              </span>
              <input
                type="checkbox"
                checked={Boolean(chatSettings.notificationsEnabled)}
                onChange={async (e) => {
                  const on = e.target.checked;
                  if (on) await requestNotificationPermission();
                  onChatSettingsChange({ notificationsEnabled: on });
                }}
              />
            </label>
            <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
              <span>Expand Left Navigation Bar (Ctrl+B)</span>
              <input type="checkbox" checked={leftNavOpen} onChange={onToggleLeftNav} />
            </label>
            <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
              <span>Expand Right Status Sidebar (Ctrl+J)</span>
              <input type="checkbox" checked={rightSidebarOpen} onChange={onToggleRightSidebar} />
            </label>
            {onResetRails && (
              <div className="chat-opt-row-inline" style={{ paddingTop: 4 }}>
                <span style={{ color: "var(--text-muted)" }}>Reset Left &amp; Right bar icons/order</span>
                <button className="btn btn-sm" onClick={onResetRails}>
                  Reset Rails
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between" }}>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn btn-sm" onClick={() => window.location.reload()}>
              Reload Window
            </button>
            {isDesktop && (
              <button
                className="btn btn-sm"
                onClick={() => window.agentCommandDesktop?.toggleDevTools?.()}
              >
                DevTools
              </button>
            )}
          </div>
          <button className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
