export function requestNotificationPermission(): Promise<NotificationPermission> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return Promise.resolve("denied");
  }
  if (Notification.permission === "granted") {
    return Promise.resolve("granted");
  }
  return Notification.requestPermission().catch(() => "denied" as NotificationPermission);
}

export function sendDesktopNotification(title: string, body: string, enabled: boolean): void {
  if (!enabled) return;
  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  // Notify cleanly when window is unfocused / in background (or when user explicitly enabled)
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  try {
    new Notification(title, {
      body: body.replace(/\s+/g, " ").trim().slice(0, 160),
      silent: false,
    });
  } catch {
    // ignore OS notification failures
  }
}
