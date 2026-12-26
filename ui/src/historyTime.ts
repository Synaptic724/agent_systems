import type { ChatSettings, HistoryTimeUnit } from "./types";

export const HISTORY_UNIT_MULTIPLIER: Record<HistoryTimeUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
};

export const MAX_HISTORY_MINUTES = 525_600; // 365 days

export function normalizeHistoryUnit(unit?: string): HistoryTimeUnit {
  if (unit === "hours" || unit === "days") return unit;
  return "minutes";
}

export function historyAmountToMinutes(value: number, unit?: HistoryTimeUnit): number {
  const safeVal = Math.max(1, Math.floor(Number(value) || 1));
  const mult = HISTORY_UNIT_MULTIPLIER[normalizeHistoryUnit(unit)];
  return Math.min(MAX_HISTORY_MINUTES, safeVal * mult);
}

export function getCollapseThresholdMinutes(settings: ChatSettings): number {
  return historyAmountToMinutes(settings.collapseOlderMinutes, settings.collapseOlderUnit);
}

export function getHideThresholdMinutes(settings: ChatSettings): number {
  return historyAmountToMinutes(settings.hideOlderMinutes, settings.hideOlderUnit);
}

export function getIgnoreThresholdMinutes(settings: ChatSettings): number | undefined {
  if (!settings.ignoreEnabled) return undefined;
  return historyAmountToMinutes(
    settings.ignoreOlderValue ?? 12,
    settings.ignoreOlderUnit ?? "hours"
  );
}

export function formatHistoryThreshold(value: number, unit?: HistoryTimeUnit): string {
  const safeVal = Math.max(1, Math.floor(Number(value) || 1));
  const u = normalizeHistoryUnit(unit);
  if (u === "days") return `${safeVal}d`;
  if (u === "hours") return `${safeVal}h`;
  return `${safeVal}m`;
}
