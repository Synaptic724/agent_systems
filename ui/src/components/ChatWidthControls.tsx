import type { CSSProperties } from "react";
import { MoveHorizontal } from "lucide-react";
import type { ChatSettings, ChatWidthMode } from "../types";

export function resolveChatWidthMode(settings: ChatSettings): ChatWidthMode {
  const m = settings.chatWidthMode;
  if (m === "standard" || m === "wide" || m === "full" || m === "custom") return m;
  return "wide";
}

export function resolveChatWidthPx(settings: ChatSettings): number {
  const mode = resolveChatWidthMode(settings);
  if (mode === "standard") return 880;
  if (mode === "wide") return 1240;
  if (mode === "custom") {
    const raw = Number(settings.chatWidthPx ?? 1240);
    return Math.max(640, Math.min(2400, Math.round(Number.isFinite(raw) ? raw : 1240)));
  }
  return Math.max(640, Math.min(2400, Math.round(Number(settings.chatWidthPx ?? 1240) || 1240)));
}

export function getChatLayoutStyle(settings: ChatSettings): CSSProperties {
  const mode = resolveChatWidthMode(settings);
  const px = resolveChatWidthPx(settings);
  const maxWidth = mode === "full" ? "100%" : `${px}px`;
  const minWidth = settings.chatHorizontalScroll ? `${px}px` : "0px";
  return {
    ["--chat-max-width" as string]: maxWidth,
    ["--chat-min-width" as string]: minWidth,
  };
}

export function nextChatWidthMode(current: ChatWidthMode): ChatWidthMode {
  if (current === "standard") return "wide";
  if (current === "wide") return "full";
  return "standard";
}

export function formatChatWidthLabel(settings: ChatSettings): string {
  const mode = resolveChatWidthMode(settings);
  if (mode === "full") return "Full";
  return `${resolveChatWidthPx(settings)}px`;
}

interface Props {
  chatSettings: ChatSettings;
  onChange: (patch: Partial<ChatSettings>) => void;
}

export function ChatWidthControls({ chatSettings, onChange }: Props) {
  const mode = resolveChatWidthMode(chatSettings);
  const px = resolveChatWidthPx(chatSettings);
  const hScroll = Boolean(chatSettings.chatHorizontalScroll);

  return (
    <div className="chat-opt-row">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <span className="chat-opt-label">Chat Width &amp; Horizontal Scroll</span>
        <span
          style={{
            fontSize: 11,
            fontFamily: "var(--font-mono)",
            color: "var(--text-faint)",
          }}
        >
          {mode === "full" && !hScroll ? "100%" : `${px}px`}
        </span>
      </div>

      <div className="chat-opt-segmented">
        {(
          [
            ["standard", "880px"],
            ["wide", "Wide"],
            ["full", "Full"],
            ["custom", "Custom"],
          ] as Array<[ChatWidthMode, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`chat-opt-seg-btn ${mode === id ? "active" : ""}`}
            onClick={() =>
              onChange({
                chatWidthMode: id,
                ...(id === "standard"
                  ? { chatWidthPx: 880 }
                  : id === "wide"
                  ? { chatWidthPx: 1240 }
                  : {}),
              })
            }
          >
            {label}
          </button>
        ))}
      </div>

      {(mode === "custom" || hScroll) && (
        <div className="chat-opt-slider-row">
          <input
            type="range"
            min={680}
            max={2200}
            step={40}
            className="chat-opt-range"
            value={px}
            onChange={(e) =>
              onChange({
                chatWidthMode: mode === "full" && hScroll ? "custom" : mode === "custom" ? "custom" : "custom",
                chatWidthPx: Number(e.target.value),
              })
            }
          />
        </div>
      )}

      <label
        className="chat-opt-row-inline"
        style={{ cursor: "pointer" }}
        title="Locks minimum chat width so messages never scrunch inside narrow windows or Split View — scroll sideways smoothly (or Shift+Wheel)"
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <MoveHorizontal size={12} />
          Horizontal scroll (don&apos;t scrunch below {px}px)
        </span>
        <input
          type="checkbox"
          checked={hScroll}
          onChange={(e) => onChange({ chatHorizontalScroll: e.target.checked })}
        />
      </label>
    </div>
  );
}
