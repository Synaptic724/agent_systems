import { RefreshCw } from "lucide-react";
import { formatHistoryThreshold, normalizeHistoryUnit } from "../historyTime";
import type { ChatSettings, HistoryTimeUnit } from "../types";

interface Props {
  chatSettings: ChatSettings;
  onChange: (patch: Partial<ChatSettings>) => void;
  onApplyRefresh?: () => void;
  compact?: boolean;
}

const UNIT_OPTIONS: Array<{ value: HistoryTimeUnit; label: string }> = [
  { value: "minutes", label: "min" },
  { value: "hours", label: "hr" },
  { value: "days", label: "day" },
];

function maxForUnit(unit: HistoryTimeUnit): number {
  if (unit === "days") return 365;
  if (unit === "hours") return 8760;
  return 525600;
}

export function HistoryFilterControls({
  chatSettings,
  onChange,
  onApplyRefresh,
  compact = false,
}: Props) {
  const collapseUnit = normalizeHistoryUnit(chatSettings.collapseOlderUnit);
  const hideUnit = normalizeHistoryUnit(chatSettings.hideOlderUnit);
  const ignoreUnit = normalizeHistoryUnit(chatSettings.ignoreOlderUnit ?? "hours");
  const ignoreVal = Math.max(1, Math.floor(Number(chatSettings.ignoreOlderValue ?? 12) || 12));

  return (
    <div className="chat-opt-row">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span className="chat-opt-label">Message History Filter</span>
        {onApplyRefresh && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            style={{ padding: "1px 6px", fontSize: 10.5 }}
            onClick={onApplyRefresh}
            title="Refresh messages using current timeframe filter"
          >
            <RefreshCw size={10} />
            Refresh
          </button>
        )}
      </div>

      {/* Auto-collapse older */}
      <div className="chat-opt-row-inline">
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            checked={chatSettings.collapseEnabled}
            onChange={(e) => onChange({ collapseEnabled: e.target.checked })}
          />
          <span>{compact ? "Collapse older than" : "Auto-collapse messages older than"}</span>
        </label>
        <div className="chat-opt-time-group">
          <input
            type="number"
            min={1}
            max={maxForUnit(collapseUnit)}
            className="input chat-opt-num"
            value={chatSettings.collapseOlderMinutes}
            onChange={(e) =>
              onChange({
                collapseOlderMinutes: Math.max(1, Math.floor(Number(e.target.value) || 1)),
              })
            }
          />
          <select
            className="select chat-opt-unit-select"
            value={collapseUnit}
            aria-label="Collapse timeframe unit"
            onChange={(e) =>
              onChange({ collapseOlderUnit: e.target.value as HistoryTimeUnit })
            }
          >
            {UNIT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Hide older (keeps in memory with Show Recent / Show All banner) */}
      <div className="chat-opt-row-inline">
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            checked={chatSettings.hideEnabled}
            onChange={(e) => onChange({ hideEnabled: e.target.checked })}
          />
          <span>{compact ? "Hide older than" : "Hide messages older than"}</span>
        </label>
        <div className="chat-opt-time-group">
          <input
            type="number"
            min={1}
            max={maxForUnit(hideUnit)}
            className="input chat-opt-num"
            value={chatSettings.hideOlderMinutes}
            onChange={(e) =>
              onChange({
                hideOlderMinutes: Math.max(1, Math.floor(Number(e.target.value) || 1)),
              })
            }
          />
          <select
            className="select chat-opt-unit-select"
            value={hideUnit}
            aria-label="Hide timeframe unit"
            onChange={(e) => onChange({ hideOlderUnit: e.target.value as HistoryTimeUnit })}
          >
            {UNIT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Skip / Ignore older (excluded from backend response & UI frame rendering) */}
      <div className="chat-opt-row-inline">
        <label
          style={{ display: "flex", alignItems: "center", gap: 6 }}
          title="Completely skip loading and rendering messages older than this cutoff. Change it and refresh to populate older messages."
        >
          <input
            type="checkbox"
            checked={Boolean(chatSettings.ignoreEnabled)}
            onChange={(e) => onChange({ ignoreEnabled: e.target.checked })}
          />
          <span>{compact ? "Don't render older than" : "Skip rendering messages older than"}</span>
        </label>
        <div className="chat-opt-time-group">
          <input
            type="number"
            min={1}
            max={maxForUnit(ignoreUnit)}
            className="input chat-opt-num"
            value={ignoreVal}
            onChange={(e) =>
              onChange({
                ignoreOlderValue: Math.max(1, Math.floor(Number(e.target.value) || 1)),
              })
            }
          />
          <select
            className="select chat-opt-unit-select"
            value={ignoreUnit}
            aria-label="Ignore timeframe unit"
            onChange={(e) => onChange({ ignoreOlderUnit: e.target.value as HistoryTimeUnit })}
          >
            {UNIT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {chatSettings.ignoreEnabled && (
        <div className="chat-opt-filter-hint">
          Ignoring messages &gt;{formatHistoryThreshold(ignoreVal, ignoreUnit)} old (excluded from UI frame). Change &amp; refresh to populate.
        </div>
      )}
    </div>
  );
}
