import { useCallback, useEffect, useState } from "react";
import {
  Box,
  Check,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Flame,
  Gauge,
  KeyRound,
  LogOut,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Server,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api";
import type {
  ModelsCatalog,
  ProviderBillingConfig,
  ProviderBillingMode,
  ProviderOverview,
} from "../types";

interface Props {
  providerBilling: ProviderBillingConfig;
  onProviderBillingChange: (patch: Partial<ProviderBillingConfig>) => void;
  onClose: () => void;
}

type ProviderId = "antigravity" | "claude" | "opencode" | "unsloth" | "codex";
type SubTab = "usage" | "settings";

function formatCompact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatUsd(v: number): string {
  if (!v) return "$0.00";
  if (v >= 100) return `$${v.toFixed(0)}`;
  return `$${v.toFixed(2)}`;
}

function usageColorClass(usedPct: number): string {
  if (usedPct >= 90) return "err";
  if (usedPct >= 70) return "warn";
  return "ok";
}

function billingModeLabel(mode: ProviderBillingMode): string {
  if (mode === "api") return "API (Pay-Per-Token)";
  if (mode === "local") return "Local (Free)";
  return "Monthly Plan";
}

export function ProviderSettingsModal({
  providerBilling,
  onProviderBillingChange,
  onClose,
}: Props) {
  const [provider, setProvider] = useState<ProviderId>("antigravity");
  const [subTab, setSubTab] = useState<SubTab>("usage");
  const [data, setData] = useState<ProviderOverview | null>(null);
  const [models, setModels] = useState<ModelsCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [saveNotice, setSaveNotice] = useState("");
  const [copiedCmd, setCopiedCmd] = useState("");

  // Editable Antigravity settings
  const [agyModel, setAgyModel] = useState("");
  const [agyToolPerm, setAgyToolPerm] = useState("always-proceed");
  const [agyArtifactPolicy, setAgyArtifactPolicy] = useState("agent-decides");
  const [agyQueuedMode, setAgyQueuedMode] = useState("send-immediately");
  const [agyLightSpeed, setAgyLightSpeed] = useState("fast");
  const [agyNonWs, setAgyNonWs] = useState(true);
  const [agyTrusted, setAgyTrusted] = useState<string[]>([]);
  const [newTrustedPath, setNewTrustedPath] = useState("");
  const [savingAgy, setSavingAgy] = useState(false);

  // Editable Claude settings
  const [claudeAutoCompact, setClaudeAutoCompact] = useState(1_000_000);
  const [claudeIdleCompact, setClaudeIdleCompact] = useState(false);
  const [claudeSkipWarn, setClaudeSkipWarn] = useState(true);
  const [savingClaude, setSavingClaude] = useState(false);
  const [probingClaude, setProbingClaude] = useState(false);
  const [togglingHook, setTogglingHook] = useState(false);
  const [claudeLoginMsg, setClaudeLoginMsg] = useState("");
  const [agyLoginMsg, setAgyLoginMsg] = useState("");
  const [confirmLogout, setConfirmLogout] = useState<"none" | "claude" | "agy">("none");
  const [loggingOut, setLoggingOut] = useState(false);

  // Editable Headless / Local Server endpoints (OpenCode & Unsloth)
  const [opencodeUrl, setOpencodeUrl] = useState("http://127.0.0.1:4096");
  const [unslothUrl, setUnslothUrl] = useState("http://127.0.0.1:8888");
  const [savingEndpoint, setSavingEndpoint] = useState(false);

  const syncEditableForms = (ov: ProviderOverview) => {
    const as = ov.antigravity.settings || {};
    setAgyModel(as.model || "");
    setAgyToolPerm(as.toolPermission || "always-proceed");
    setAgyArtifactPolicy(as.artifactReviewPolicy || "agent-decides");
    setAgyQueuedMode(as.queuedMessages || "send-immediately");
    setAgyLightSpeed(as.runningLightSpeed || "fast");
    setAgyNonWs(as.allowNonWorkspaceAccess !== false);
    setAgyTrusted(Array.isArray(as.trustedWorkspaces) ? as.trustedWorkspaces : []);

    const cs = ov.claude.settings || {};
    setClaudeAutoCompact(Math.max(1_000_000, Number(cs.autoCompactWindow) || 1_000_000));
    setClaudeIdleCompact(Boolean(cs.idleCompaction));
    setClaudeSkipWarn(Boolean(cs.skipWorkflowUsageWarning));

    if (ov.opencode?.server_url) setOpencodeUrl(ov.opencode.server_url);
    if (ov.unsloth?.server_url) setUnslothUrl(ov.unsloth.server_url);
  };

  const loadOverview = useCallback(async (forceRefresh = false, syncForms = false) => {
    if (forceRefresh) setRefreshing(true);
    setError("");
    try {
      const ov = await api.getProviderOverview(forceRefresh);
      setData(ov);
      if (syncForms) syncEditableForms(ov);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(false, true);
    api
      .listModels()
      .then((m) => setModels(m))
      .catch(() => {});
  }, [loadOverview]);

  useEffect(() => {
    if (!data?.claude.scanning) return;
    const id = window.setInterval(() => {
      void loadOverview(false, false);
    }, 2500);
    return () => window.clearInterval(id);
  }, [data?.claude.scanning, loadOverview]);

  const showNotice = (msg: string) => {
    setSaveNotice(msg);
    window.setTimeout(() => setSaveNotice((cur) => (cur === msg ? "" : cur)), 2400);
  };

  const copyCommand = (id: string, cmd: string) => {
    navigator.clipboard?.writeText(cmd).catch(() => {});
    setCopiedCmd(id);
    window.setTimeout(() => setCopiedCmd((cur) => (cur === id ? "" : cur)), 1400);
  };

  const handleSaveAgy = async () => {
    setSavingAgy(true);
    setError("");
    try {
      await api.patchAgySettings({
        model: agyModel,
        toolPermission: agyToolPerm,
        artifactReviewPolicy: agyArtifactPolicy,
        queuedMessages: agyQueuedMode,
        runningLightSpeed: agyLightSpeed,
        allowNonWorkspaceAccess: agyNonWs,
        trustedWorkspaces: agyTrusted,
      });
      await loadOverview(false, true);
      showNotice("Saved Antigravity settings.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingAgy(false);
    }
  };

  const handleSaveClaude = async () => {
    setSavingClaude(true);
    setError("");
    try {
      await api.patchClaudeSettings({
        autoCompactWindow: Math.max(1_000_000, claudeAutoCompact),
        idleCompaction: claudeIdleCompact,
        skipWorkflowUsageWarning: claudeSkipWarn,
      });
      await loadOverview(false, true);
      showNotice("Saved Claude Code settings (1M max enforced).");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingClaude(false);
    }
  };

  const handleClaudeLogin = async () => {
    setConfirmLogout("none");
    try {
      const res = await api.claudeAuthLogin();
      setClaudeLoginMsg(
        res.message || "Opened PowerShell to run `claude auth login`. Complete sign-in, then click Recheck."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleClaudeLogout = async () => {
    setLoggingOut(true);
    setError("");
    try {
      const res = await api.claudeAuthLogout();
      setConfirmLogout("none");
      if (!res.ok && res.error) {
        setError(res.error);
      } else {
        setClaudeLoginMsg("");
        showNotice(res.message || "Signed out of Claude Code CLI.");
      }
      await loadOverview(true, false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoggingOut(false);
    }
  };

  const handleAgyLogin = async () => {
    setConfirmLogout("none");
    try {
      const res = await api.agyAuthLogin();
      setAgyLoginMsg(
        res.message || "Opened PowerShell to run `agy login`. Complete sign-in, then click Recheck."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAgyLogout = async () => {
    setLoggingOut(true);
    setError("");
    try {
      const res = await api.agyAuthLogout();
      setConfirmLogout("none");
      if (!res.ok && res.error) {
        setError(res.error);
      } else {
        setAgyLoginMsg("");
        showNotice(res.message || "Signed out of Antigravity CLI.");
      }
      await loadOverview(true, false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoggingOut(false);
    }
  };

  const handleProbeClaudeQuota = async () => {
    if (probingClaude) return;
    setProbingClaude(true);
    setError("");
    try {
      const res = await api.probeClaudeLiveQuota();
      if (!res.ok && res.error) {
        setError(res.error);
      } else {
        showNotice(
          res.captured_events > 0
            ? `Updated live Claude quota (${res.captured_events} event${res.captured_events === 1 ? "" : "s"}).`
            : "Probe completed (no rate-limit warning emitted right now — quota within limits)."
        );
      }
      await loadOverview(false, false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbingClaude(false);
    }
  };

  const handleToggleStatuslineHook = async (nextEnabled: boolean) => {
    if (togglingHook) return;
    setTogglingHook(true);
    setError("");
    try {
      const res = await api.toggleClaudeStatuslineHook(nextEnabled);
      await loadOverview(false, false);
      showNotice(
        res.enabled
          ? "Enabled Claude Code statusLine hook (auto-captures 5h & 7d % on interactive sessions)."
          : "Disabled Claude Code statusLine hook."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTogglingHook(false);
    }
  };

  const handleSaveEndpoint = async (which: "opencode" | "unsloth") => {
    setSavingEndpoint(true);
    setError("");
    try {
      await api.patchProviderEndpoints(
        which === "opencode" ? { opencode_url: opencodeUrl } : { unsloth_url: unslothUrl }
      );
      await loadOverview(false, true);
      showNotice(
        which === "opencode"
          ? "Saved OpenCode server URL & probed health."
          : "Saved Unsloth Studio URL & probed local models."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingEndpoint(false);
    }
  };

  const agy = data?.antigravity;
  const claude = data?.claude;
  const claudeUsage = claude?.local_usage;
  const opencode = data?.opencode;
  const unsloth = data?.unsloth;
  const codex = data?.codex;

  // Compact left-rail summary chips
  const agyWeeklyRem = agy?.quota.groups?.[0]?.buckets?.find((b) => b.window === "weekly")?.remaining_percent;
  const claudeWeeklyBucket = claude?.live_quota?.buckets?.find((b) => b.window === "weekly");
  const claudeWeeklyUsed = claudeWeeklyBucket?.used_percent;

  const agyModelOptions = (() => {
    const out: string[] = [];
    for (const f of models?.agy.families || []) {
      if (f.efforts.length === 0) {
        out.push(f.label);
      } else {
        for (const eff of f.efforts) {
          out.push(`${f.label} (${eff.charAt(0).toUpperCase() + eff.slice(1)})`);
        }
      }
    }
    if (agyModel && !out.includes(agyModel)) out.unshift(agyModel);
    return out;
  })();

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal provider-modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Cpu size={16} style={{ color: "var(--accent)" }} />
            <h3>Provider Settings</h3>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              className="btn btn-sm"
              onClick={() => void loadOverview(true, false)}
              disabled={refreshing}
              title="Refresh live provider quotas, servers & local telemetry"
            >
              <RefreshCw size={12} className={refreshing ? "spin-icon" : ""} />
              {refreshing ? "Refreshing..." : "Refresh"}
            </button>
            <button className="btn btn-ghost btn-icon" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Two-Column Master / Detail Provider Layout */}
        <div className="provider-split-body">
          {/* Left Provider Switcher */}
          <nav className="provider-sidebar" aria-label="Providers">
            <div className="provider-nav-group-label">Active Providers</div>

            <button
              className={`provider-nav-btn ${provider === "antigravity" ? "active" : ""}`}
              onClick={() => setProvider("antigravity")}
            >
              <span className="provider-nav-left">
                <Sparkles size={14} style={{ color: "var(--agy-fg)" }} />
                <span>Antigravity</span>
              </span>
              <span className="provider-nav-right">
                {agyWeeklyRem !== undefined ? (
                  <span className="provider-nav-pill ok">{agyWeeklyRem.toFixed(0)}%</span>
                ) : (
                  <span className={`dot ${agy?.installed ? "ok" : ""}`} />
                )}
              </span>
            </button>

            <button
              className={`provider-nav-btn ${provider === "claude" ? "active" : ""}`}
              onClick={() => setProvider("claude")}
            >
              <span className="provider-nav-left">
                <Terminal size={14} style={{ color: "var(--claude-fg)" }} />
                <span>Claude Code</span>
              </span>
              <span className="provider-nav-right">
                {typeof claudeWeeklyUsed === "number" ? (
                  <span className={`provider-nav-pill ${usageColorClass(claudeWeeklyUsed)}`}>
                    {(100 - claudeWeeklyUsed).toFixed(0)}%
                  </span>
                ) : (
                  <span className={`dot ${claude?.account.loggedIn ? "ok" : "warn"}`} />
                )}
              </span>
            </button>

            <div className="provider-nav-group-label" style={{ marginTop: 10 }}>
              Headless &amp; Local
            </div>

            <button
              className={`provider-nav-btn ${provider === "opencode" ? "active" : ""}`}
              onClick={() => setProvider("opencode")}
            >
              <span className="provider-nav-left">
                <Radio size={14} />
                <span>OpenCode</span>
              </span>
              <span className="provider-nav-right">
                <span className={`dot ${opencode?.server_online ? "ok" : ""}`} />
              </span>
            </button>

            <button
              className={`provider-nav-btn ${provider === "unsloth" ? "active" : ""}`}
              onClick={() => setProvider("unsloth")}
            >
              <span className="provider-nav-left">
                <Flame size={14} />
                <span>Unsloth</span>
              </span>
              <span className="provider-nav-right">
                <span
                  className={`dot ${
                    unsloth?.server_online ? "ok" : unsloth?.installed ? "warn" : ""
                  }`}
                />
              </span>
            </button>

            <div className="provider-nav-group-label" style={{ marginTop: 10 }}>
              Planned
            </div>

            <button
              className={`provider-nav-btn ${provider === "codex" ? "active" : ""}`}
              onClick={() => setProvider("codex")}
            >
              <span className="provider-nav-left">
                <Box size={14} />
                <span>Codex</span>
              </span>
              <span className="provider-nav-right">
                <span className="provider-nav-pill muted">Soon</span>
              </span>
            </button>
          </nav>

          {/* Right Selected Provider Panel */}
          <div className="provider-detail-pane">
            {error && <div className="inline-error">{error}</div>}
            {saveNotice && (
              <div className="provider-notice">
                <Check size={13} />
                <span>{saveNotice}</span>
              </div>
            )}

            {loading && !data ? (
              <div style={{ padding: "36px 10px", textAlign: "center", color: "var(--text-muted)" }}>
                Loading provider telemetry...
              </div>
            ) : null}

            {/* ======================== ANTIGRAVITY ======================== */}
            {data && provider === "antigravity" && agy && (
              <>
                <div className="provider-detail-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge badge-agy">ANTIGRAVITY</span>
                    <strong>Google Antigravity</strong>
                    {agy.version && <span className="provider-tab-ver">v{agy.version}</span>}
                  </div>
                  <div className="mode-tabs">
                    <button
                      className={`mode-tab ${subTab === "usage" ? "active" : ""}`}
                      onClick={() => setSubTab("usage")}
                    >
                      <Gauge size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                      Usage &amp; Quotas
                    </button>
                    <button
                      className={`mode-tab ${subTab === "settings" ? "active" : ""}`}
                      onClick={() => setSubTab("settings")}
                    >
                      <SlidersHorizontal size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                      Settings
                    </button>
                  </div>
                </div>

                {subTab === "usage" ? (
                  <>
                    {agy.account && !agy.account.loggedIn && (
                      <div className="auth-banner" style={{ margin: 0, maxWidth: "none" }}>
                        <span>
                          {agyLoginMsg ||
                            "Not signed in to Antigravity CLI yet. Sign in to load live quotas, models, and turns."}
                        </span>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button className="btn btn-sm btn-primary" onClick={() => void handleAgyLogin()}>
                            <KeyRound size={12} />
                            Sign In to Antigravity
                          </button>
                          <button className="btn btn-sm" onClick={() => void loadOverview(true, false)}>
                            <RefreshCw size={12} />
                            Recheck
                          </button>
                        </div>
                      </div>
                    )}

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>Official Account Quotas (Live · agy usage)</strong>
                        <span className="provider-card-meta">5-Hour &amp; Weekly Windows</span>
                      </div>

                      {agy.quota.available ? (
                        <div className="quota-groups-grid">
                          {agy.quota.groups.map((grp) => (
                            <div className="quota-group-box" key={grp.name}>
                              <div className="quota-group-title">{grp.name}</div>
                              <div className="quota-group-sub">{grp.description}</div>

                              <div className="quota-buckets-list">
                                {grp.buckets.map((b) => {
                                  const cls = usageColorClass(b.used_percent);
                                  const fillW = b.used_percent > 0 ? Math.max(2, b.used_percent) : 0;
                                  return (
                                    <div className="quota-bucket-row" key={b.id || b.name}>
                                      <div className="quota-bucket-top">
                                        <span className="quota-bucket-label">
                                          {b.window === "5h"
                                            ? "5-Hour Window"
                                            : b.window === "weekly"
                                            ? "Weekly Window"
                                            : b.name}
                                        </span>
                                        <span className={`quota-bucket-pct ctx-pct-label ${cls}`}>
                                          <strong>{b.remaining_percent.toFixed(1)}%</strong> left ·{" "}
                                          {b.used_percent.toFixed(1)}% used
                                        </span>
                                      </div>
                                      <div className="ctx-bar-track">
                                        <div
                                          className={`ctx-bar-fill ${cls}`}
                                          style={{ width: `${fillW}%` }}
                                        />
                                        <span className="ctx-bar-tick" style={{ left: "70%" }} />
                                        <span className="ctx-bar-tick" style={{ left: "90%" }} />
                                      </div>
                                      <div className="quota-bucket-foot">
                                        <span>
                                          {b.reset_in ? (
                                            <>
                                              <Clock
                                                size={10}
                                                style={{ verticalAlign: "-1px", marginRight: 4 }}
                                              />
                                              Resets in <strong>{b.reset_in}</strong>
                                            </>
                                          ) : (
                                            "Full quota available"
                                          )}
                                        </span>
                                        {b.reset_time && (
                                          <span
                                            style={{
                                              fontFamily: "var(--font-mono)",
                                              fontSize: 10.5,
                                            }}
                                          >
                                            {new Date(b.reset_time).toLocaleString()}
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="status-empty">
                          {agy.quota.error || "Antigravity quota unavailable."}
                        </div>
                      )}
                    </section>

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>Local Transcript Activity</strong>
                        <span className="provider-card-meta">~/.gemini/antigravity-cli/brain</span>
                      </div>
                      <div className="usage-windows-grid">
                        <div className="usage-win-box">
                          <div className="usage-win-head">
                            <span>Last 5 Hours</span>
                            <span className="mono-pill">
                              {agy.local_usage.window_5h.turns} steps ·{" "}
                              {agy.local_usage.window_5h.sessions} chats
                            </span>
                          </div>
                          <div className="ctx-grid">
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Total Tokens</span>
                              <span className="ctx-stat-v">
                                {formatCompact(agy.local_usage.window_5h.total_tokens)}
                              </span>
                            </div>
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Cache Hit</span>
                              <span className="ctx-stat-v">
                                {agy.local_usage.window_5h.cache_hit_percent}%
                              </span>
                            </div>
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Fresh Input</span>
                              <span className="ctx-stat-v">
                                {formatCompact(agy.local_usage.window_5h.input_tokens)}
                              </span>
                            </div>
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Output</span>
                              <span className="ctx-stat-v">
                                {formatCompact(agy.local_usage.window_5h.output_tokens)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="usage-win-box">
                          <div className="usage-win-head">
                            <span>Last 7 Days</span>
                            <span className="mono-pill">
                              {agy.local_usage.window_7d.turns} steps ·{" "}
                              {agy.local_usage.window_7d.sessions} chats
                            </span>
                          </div>
                          <div className="ctx-grid">
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Total Tokens</span>
                              <span className="ctx-stat-v">
                                {formatCompact(agy.local_usage.window_7d.total_tokens)}
                              </span>
                            </div>
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Cache Hit</span>
                              <span className="ctx-stat-v">
                                {agy.local_usage.window_7d.cache_hit_percent}%
                              </span>
                            </div>
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Fresh Input</span>
                              <span className="ctx-stat-v">
                                {formatCompact(agy.local_usage.window_7d.input_tokens)}
                              </span>
                            </div>
                            <div className="ctx-stat">
                              <span className="ctx-stat-k">Output</span>
                              <span className="ctx-stat-v">
                                {formatCompact(agy.local_usage.window_7d.output_tokens)}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    </section>
                  </>
                ) : (
                  <>
                    <section className="provider-card">
                      <div className="provider-card-header">
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Server size={14} />
                          <strong>Account &amp; Runtime</strong>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span
                            className={`badge ${
                              agy.account?.loggedIn ?? agy.quota.available
                                ? "badge-state-running"
                                : "badge-state-stopped"
                            }`}
                          >
                            {agy.account?.loggedIn ?? agy.quota.available ? "Signed In" : "Not Signed In"}
                          </span>
                          <button className="btn btn-sm btn-primary" onClick={() => void handleAgyLogin()}>
                            <KeyRound size={12} />
                            {agy.account?.loggedIn ? "Re-auth" : "Sign In"}
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => void loadOverview(true, false)}
                            title="Recheck Antigravity authentication status"
                          >
                            <RefreshCw size={12} />
                            Recheck
                          </button>
                          {(agy.account?.loggedIn ?? agy.quota.available) &&
                            (confirmLogout === "agy" ? (
                              <>
                                <button
                                  className="btn btn-sm btn-stop"
                                  disabled={loggingOut}
                                  onClick={() => void handleAgyLogout()}
                                >
                                  <LogOut size={12} />
                                  {loggingOut ? "Signing out..." : "Confirm Sign Out"}
                                </button>
                                <button
                                  className="btn btn-sm btn-ghost"
                                  onClick={() => setConfirmLogout("none")}
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                className="btn btn-sm btn-ghost hdr-btn-danger"
                                onClick={() => setConfirmLogout("agy")}
                                title="Sign out of Antigravity CLI"
                              >
                                <LogOut size={12} />
                                Sign Out
                              </button>
                            ))}
                        </div>
                      </div>
                      {agyLoginMsg && <div className="provider-notice">{agyLoginMsg}</div>}
                      <div className="ctx-meta-list">
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Account</span>
                          <span className="ctx-meta-v" title={agy.account?.summary || ""}>
                            {agy.account?.summary || (agy.quota.available ? "Signed in" : "Not signed in")}
                          </span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">CLI Version</span>
                          <span className="ctx-meta-v">{agy.version ? `v${agy.version}` : "missing"}</span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Executable</span>
                          <span className="ctx-meta-v" title={agy.exe || ""}>
                            {agy.exe || "Not found"}
                          </span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Shared CLI Server</span>
                          <span className="ctx-meta-v">{agy.server_status}</span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Configured MCP Servers</span>
                          <span className="ctx-meta-v">
                            {agy.mcp_servers.length > 0
                              ? agy.mcp_servers.map((m) => `${m.name} (${m.status})`).join(", ")
                              : "none"}
                          </span>
                        </div>
                      </div>
                    </section>

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>Billing &amp; Plan Mode</strong>
                        <span className="badge badge-dm">
                          {billingModeLabel(providerBilling.agy)}
                        </span>
                      </div>
                      <div className="chat-opt-segmented">
                        {(
                          [
                            ["subscription", "Monthly Plan"],
                            ["api", "Pay-Per-Token API"],
                          ] as Array<[ProviderBillingMode, string]>
                        ).map(([mode, lbl]) => (
                          <button
                            key={mode}
                            className={`chat-opt-seg-btn ${
                              providerBilling.agy === mode ? "active" : ""
                            }`}
                            onClick={() => {
                              onProviderBillingChange({ agy: mode });
                              showNotice(`Antigravity billing set to ${lbl}.`);
                            }}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <div className="provider-footnote">
                        Monthly Plan hides per-message dollar costs in chat bubbles. Switch to
                        Pay-Per-Token API if you run on consumption / PAYG billing.
                      </div>
                    </section>

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>CLI Settings (~/.gemini/antigravity-cli/settings.json)</strong>
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => void handleSaveAgy()}
                          disabled={savingAgy}
                        >
                          <Save size={12} />
                          {savingAgy ? "Saving..." : "Save"}
                        </button>
                      </div>

                      <div className="field-row">
                        <div className="field">
                          <label>Default Model</label>
                          <select
                            className="select"
                            value={agyModel}
                            onChange={(e) => setAgyModel(e.target.value)}
                          >
                            <option value="">System Default</option>
                            {agyModelOptions.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label>Tool Permission Policy</label>
                          <select
                            className="select"
                            value={agyToolPerm}
                            onChange={(e) => setAgyToolPerm(e.target.value)}
                          >
                            <option value="always-proceed">always-proceed</option>
                            <option value="agent-decides">agent-decides</option>
                            <option value="ask">ask</option>
                          </select>
                        </div>
                      </div>

                      <div className="field-row">
                        <div className="field">
                          <label>Artifact Review Policy</label>
                          <select
                            className="select"
                            value={agyArtifactPolicy}
                            onChange={(e) => setAgyArtifactPolicy(e.target.value)}
                          >
                            <option value="agent-decides">agent-decides</option>
                            <option value="always-proceed">always-proceed</option>
                            <option value="request-review">request-review</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>Queued Messages Behavior</label>
                          <select
                            className="select"
                            value={agyQueuedMode}
                            onChange={(e) => setAgyQueuedMode(e.target.value)}
                          >
                            <option value="send-immediately">send-immediately</option>
                            <option value="wait">wait</option>
                          </select>
                        </div>
                      </div>

                      <div className="field-row">
                        <div className="field">
                          <label>Running Light Speed</label>
                          <select
                            className="select"
                            value={agyLightSpeed}
                            onChange={(e) => setAgyLightSpeed(e.target.value)}
                          >
                            <option value="fast">fast</option>
                            <option value="normal">normal</option>
                          </select>
                        </div>
                        <div className="field" style={{ justifyContent: "flex-end" }}>
                          <label
                            className="chat-opt-row-inline"
                            style={{ cursor: "pointer", paddingTop: 18 }}
                          >
                            <span>Allow Non-Workspace Access</span>
                            <input
                              type="checkbox"
                              checked={agyNonWs}
                              onChange={(e) => setAgyNonWs(e.target.checked)}
                            />
                          </label>
                        </div>
                      </div>

                      <div className="field">
                        <label>Trusted Workspaces ({agyTrusted.length})</label>
                        <div className="trusted-list">
                          {agyTrusted.map((ws) => (
                            <div className="trusted-row" key={ws}>
                              <span className="trusted-path" title={ws}>
                                {ws}
                              </span>
                              <button
                                className="btn btn-ghost btn-icon"
                                onClick={() => setAgyTrusted((prev) => prev.filter((x) => x !== ws))}
                                title="Remove trusted workspace"
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          ))}
                        </div>
                        <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                          <input
                            className="input"
                            style={{ flex: 1, fontFamily: "var(--font-mono)", fontSize: 12 }}
                            placeholder="Add folder path..."
                            value={newTrustedPath}
                            onChange={(e) => setNewTrustedPath(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && newTrustedPath.trim()) {
                                e.preventDefault();
                                const p = newTrustedPath.trim();
                                if (!agyTrusted.includes(p)) setAgyTrusted((prev) => [...prev, p]);
                                setNewTrustedPath("");
                              }
                            }}
                          />
                          <button
                            className="btn btn-sm"
                            onClick={() => {
                              const p = newTrustedPath.trim();
                              if (p && !agyTrusted.includes(p))
                                setAgyTrusted((prev) => [...prev, p]);
                              setNewTrustedPath("");
                            }}
                          >
                            <Plus size={12} />
                            Add
                          </button>
                        </div>
                      </div>
                    </section>
                  </>
                )}
              </>
            )}

            {/* ======================== CLAUDE CODE ======================== */}
            {data && provider === "claude" && claude && (
              <>
                <div className="provider-detail-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="badge badge-claude">CLAUDE CODE</span>
                    <strong>Anthropic Claude</strong>
                    {claude.account.planTier && (
                      <span className="badge badge-state-running">
                        {claude.account.planTier.replace(/_/g, " ").toUpperCase()}
                      </span>
                    )}
                    {claude.scanning && (
                      <span className="badge badge-state-busy">Scanning…</span>
                    )}
                  </div>
                  <div className="mode-tabs">
                    <button
                      className={`mode-tab ${subTab === "usage" ? "active" : ""}`}
                      onClick={() => setSubTab("usage")}
                    >
                      <Gauge size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                      Usage &amp; Quotas
                    </button>
                    <button
                      className={`mode-tab ${subTab === "settings" ? "active" : ""}`}
                      onClick={() => setSubTab("settings")}
                    >
                      <SlidersHorizontal size={12} style={{ marginRight: 5, verticalAlign: "-2px" }} />
                      Settings
                    </button>
                  </div>
                </div>

                {subTab === "usage" ? (
                  <>
                    {!claude.account.loggedIn && (
                      <div className="auth-banner" style={{ margin: 0, maxWidth: "none" }}>
                        <span>
                          {claudeLoginMsg ||
                            "Not signed in to Claude Code CLI yet. Sign in to run Claude turns and check live quotas."}
                        </span>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleClaudeLogin()}
                          >
                            <KeyRound size={12} />
                            Sign In to Claude
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => void loadOverview(true, false)}
                          >
                            <RefreshCw size={12} />
                            Recheck
                          </button>
                        </div>
                      </div>
                    )}

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>Anthropic Live Quota</strong>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleProbeClaudeQuota()}
                            disabled={probingClaude || !claude.account.loggedIn}
                            title="Run a minimal Haiku CLI check (~0.8s) to fetch live Anthropic rate-limit % even when Claude Desktop is closed"
                          >
                            <Zap size={12} />
                            {probingClaude ? "Checking..." : "Check Live Quota"}
                          </button>
                          <button
                            className={`btn btn-sm ${
                              claude.settings.statusline_hook_enabled ? "btn-start" : ""
                            }`}
                            onClick={() =>
                              void handleToggleStatuslineHook(!claude.settings.statusline_hook_enabled)
                            }
                            disabled={togglingHook}
                            title="Toggle official Claude Code statusLine hook in ~/.claude/settings.json"
                          >
                            {claude.settings.statusline_hook_enabled ? "Hook: ON" : "Enable Hook"}
                          </button>
                          <a
                            className="btn btn-sm"
                            href={claude.official_usage_url || "https://claude.ai/settings/usage"}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <ExternalLink size={12} />
                            claude.ai
                          </a>
                        </div>
                      </div>

                      {claude.account.email && (
                        <div className="provider-card-sub">
                          Account: <strong>{claude.account.email}</strong>
                          {claude.account.orgName ? ` · ${claude.account.orgName}` : ""}
                          {claudeUsage?.rolling_5h_next_expiry_in
                            ? ` · Oldest 5h activity rolls off in ${claudeUsage.rolling_5h_next_expiry_in}`
                            : ""}
                        </div>
                      )}

                      {claude.live_quota?.available ? (
                        <div className="quota-group-box">
                          <div className="usage-win-head">
                            <span>Server-Side Rate Limit Windows</span>
                            <span className="mono-pill">
                              {claude.live_quota.status && `${claude.live_quota.status} · `}
                              {claude.live_quota.source || "captured"}
                              {claude.live_quota.updated_at
                                ? ` · ${new Date(claude.live_quota.updated_at).toLocaleTimeString()}`
                                : ""}
                            </span>
                          </div>
                          <div className="quota-buckets-list">
                            {claude.live_quota.buckets.map((b) => {
                              const usedPct = b.used_percent ?? 0;
                              const remPct = b.remaining_percent ?? Math.max(0, 100 - usedPct);
                              const cls = usageColorClass(usedPct);
                              const fillW = usedPct > 0 ? Math.max(2, usedPct) : 0;
                              return (
                                <div className="quota-bucket-row" key={b.id}>
                                  <div className="quota-bucket-top">
                                    <span className="quota-bucket-label">{b.name}</span>
                                    <span className={`quota-bucket-pct ctx-pct-label ${cls}`}>
                                      <strong>{remPct.toFixed(1)}%</strong> left ·{" "}
                                      {usedPct.toFixed(1)}% used
                                    </span>
                                  </div>
                                  <div className="ctx-bar-track">
                                    <div
                                      className={`ctx-bar-fill ${cls}`}
                                      style={{ width: `${fillW}%` }}
                                    />
                                    <span className="ctx-bar-tick" style={{ left: "70%" }} />
                                    <span className="ctx-bar-tick" style={{ left: "90%" }} />
                                  </div>
                                  <div className="quota-bucket-foot">
                                    <span>
                                      {b.reset_in ? (
                                        <>
                                          <Clock
                                            size={10}
                                            style={{ verticalAlign: "-1px", marginRight: 4 }}
                                          />
                                          Resets in <strong>{b.reset_in}</strong>
                                        </>
                                      ) : (
                                        b.status
                                      )}
                                    </span>
                                    {b.reset_time && (
                                      <span
                                        style={{ fontFamily: "var(--font-mono)", fontSize: 10.5 }}
                                      >
                                        {new Date(b.reset_time).toLocaleString()}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <div className="provider-footnote">
                          Click <strong>Check Live Quota</strong> or <strong>Enable Hook</strong> to
                          populate Anthropic's 5-hour &amp; weekly % bars here.
                        </div>
                      )}
                    </section>

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>5-Hour &amp; 7-Day Local Token Telemetry</strong>
                        <span className="provider-card-meta">
                          {claudeUsage ? `${claudeUsage.files_scanned} files · ${claudeUsage.scan_ms}ms` : ""}
                        </span>
                      </div>

                      {claudeUsage ? (
                        <>
                          <div className="usage-windows-grid">
                            <div className="usage-win-box">
                              <div className="usage-win-head">
                                <span>5-Hour Window</span>
                                <span className="mono-pill">
                                  {claudeUsage.window_5h.api_calls.toLocaleString()} calls ·{" "}
                                  {claudeUsage.window_5h.sessions} sessions
                                </span>
                              </div>
                              <div className="ctx-grid">
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Total Tokens</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_5h.total_tokens)}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">
                                    {providerBilling.claude === "api" ? "Est. API Spend" : "Plan Billing"}
                                  </span>
                                  <span className="ctx-stat-v">
                                    {providerBilling.claude === "api"
                                      ? formatUsd(claudeUsage.window_5h.estimated_cost_usd)
                                      : "Monthly Plan"}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Cache Read</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_5h.cache_read_tokens)} (
                                    {claudeUsage.window_5h.cache_hit_percent}%)
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Cache Write</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_5h.cache_creation_tokens)}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Output</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_5h.output_tokens)}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Fresh Input</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_5h.input_tokens)}
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="usage-win-box">
                              <div className="usage-win-head">
                                <span>7-Day Weekly Window</span>
                                <span className="mono-pill">
                                  {claudeUsage.window_7d.api_calls.toLocaleString()} calls ·{" "}
                                  {claudeUsage.window_7d.sessions} sessions
                                </span>
                              </div>
                              <div className="ctx-grid">
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Total Tokens</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_7d.total_tokens)}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">
                                    {providerBilling.claude === "api" ? "Est. API Spend" : "Plan Billing"}
                                  </span>
                                  <span className="ctx-stat-v">
                                    {providerBilling.claude === "api"
                                      ? formatUsd(claudeUsage.window_7d.estimated_cost_usd)
                                      : "Monthly Plan"}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Cache Read</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_7d.cache_read_tokens)} (
                                    {claudeUsage.window_7d.cache_hit_percent}%)
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Cache Write</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_7d.cache_creation_tokens)}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Output</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_7d.output_tokens)}
                                  </span>
                                </div>
                                <div className="ctx-stat">
                                  <span className="ctx-stat-k">Fresh Input</span>
                                  <span className="ctx-stat-v">
                                    {formatCompact(claudeUsage.window_7d.input_tokens)}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>

                          {claudeUsage.window_7d.models.length > 0 && (
                            <div className="model-breakdown-box">
                              <div className="chat-opt-label" style={{ marginBottom: 6 }}>
                                7-Day Model Breakdown (Deduplicated by API Call)
                              </div>
                              {claudeUsage.window_7d.models.map((m) => {
                                const share =
                                  claudeUsage.window_7d.total_tokens > 0
                                    ? Math.round(
                                        (m.tokens / claudeUsage.window_7d.total_tokens) * 100
                                      )
                                    : 0;
                                return (
                                  <div className="model-breakdown-row" key={m.model}>
                                    <span className="model-breakdown-name">{m.model}</span>
                                    <div className="model-breakdown-bar">
                                      <div
                                        className="model-breakdown-fill"
                                        style={{ width: `${Math.max(2, share)}%` }}
                                      />
                                    </div>
                                    <span className="model-breakdown-stats">
                                      {formatCompact(m.tokens)} · {m.calls.toLocaleString()} calls
                                      {providerBilling.claude === "api"
                                        ? ` · ${formatUsd(m.cost_usd)}`
                                        : ""}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="status-empty">
                          {claude.scanning
                            ? "Indexing local Claude Code transcripts (cached incrementally after first run)…"
                            : claude.scan_error || "No Claude local transcript activity in last 7d."}
                        </div>
                      )}
                    </section>
                  </>
                ) : (
                  <>
                    <section className="provider-card">
                      <div className="provider-card-header">
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Terminal size={14} />
                          <strong>Account &amp; Runtime</strong>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span
                            className={`badge ${
                              claude.account.loggedIn ? "badge-state-running" : "badge-state-stopped"
                            }`}
                          >
                            {claude.account.loggedIn ? "Signed In" : "Not Logged In"}
                          </span>
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleClaudeLogin()}
                          >
                            <KeyRound size={12} />
                            {claude.account.loggedIn ? "Re-auth CLI" : "Sign In"}
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => void loadOverview(true, false)}
                            title="Recheck Claude Code authentication status"
                          >
                            <RefreshCw size={12} />
                            Recheck
                          </button>
                          {claude.account.loggedIn &&
                            (confirmLogout === "claude" ? (
                              <>
                                <button
                                  className="btn btn-sm btn-stop"
                                  disabled={loggingOut}
                                  onClick={() => void handleClaudeLogout()}
                                >
                                  <LogOut size={12} />
                                  {loggingOut ? "Signing out..." : "Confirm Sign Out"}
                                </button>
                                <button
                                  className="btn btn-sm btn-ghost"
                                  onClick={() => setConfirmLogout("none")}
                                >
                                  Cancel
                                </button>
                              </>
                            ) : (
                              <button
                                className="btn btn-sm btn-ghost hdr-btn-danger"
                                onClick={() => setConfirmLogout("claude")}
                                title="Sign out of Claude Code CLI"
                              >
                                <LogOut size={12} />
                                Sign Out
                              </button>
                            ))}
                        </div>
                      </div>
                      {claudeLoginMsg && <div className="provider-notice">{claudeLoginMsg}</div>}
                      <div className="ctx-meta-list">
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Account / Org</span>
                          <span className="ctx-meta-v">
                            {claude.account.email || "—"}
                            {claude.account.orgName ? ` · ${claude.account.orgName}` : ""}
                          </span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Subscription / Tier</span>
                          <span className="ctx-meta-v">
                            {claude.account.subscriptionType || "—"}
                            {claude.account.planTier ? ` (${claude.account.planTier})` : ""}
                          </span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">CLI Version</span>
                          <span className="ctx-meta-v">{claude.account.version || "not found"}</span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Login Expires</span>
                          <span className="ctx-meta-v">
                            {claude.account.loginExpiresAt
                              ? new Date(claude.account.loginExpiresAt).toLocaleDateString()
                              : "—"}
                          </span>
                        </div>
                        <div className="ctx-meta-row">
                          <span className="ctx-meta-k">Configured MCP Servers</span>
                          <span className="ctx-meta-v">
                            {claude.mcp_servers.length > 0
                              ? claude.mcp_servers.map((m) => m.name).join(", ")
                              : "none"}
                          </span>
                        </div>
                      </div>
                    </section>

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>Billing &amp; Plan Mode</strong>
                        <span className="badge badge-dm">
                          {billingModeLabel(providerBilling.claude)}
                        </span>
                      </div>
                      <div className="chat-opt-segmented">
                        {(
                          [
                            ["subscription", "Monthly Plan (Pro / Max)"],
                            ["api", "Pay-Per-Token API"],
                          ] as Array<[ProviderBillingMode, string]>
                        ).map(([mode, lbl]) => (
                          <button
                            key={mode}
                            className={`chat-opt-seg-btn ${
                              providerBilling.claude === mode ? "active" : ""
                            }`}
                            onClick={() => {
                              onProviderBillingChange({ claude: mode });
                              showNotice(`Claude Code billing set to ${lbl}.`);
                            }}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <div className="provider-footnote">
                        On <strong>Monthly Plan</strong>, per-turn <code>$</code> estimates are
                        hidden from chat bubbles and Usage cards. Switch to{" "}
                        <strong>Pay-Per-Token API</strong> if you authenticate with an Anthropic API
                        key.
                      </div>
                    </section>

                    <section className="provider-card">
                      <div className="provider-card-header">
                        <strong>CLI Settings (~/.claude/settings.json)</strong>
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => void handleSaveClaude()}
                          disabled={savingClaude}
                        >
                          <Save size={12} />
                          {savingClaude ? "Saving..." : "Save"}
                        </button>
                      </div>

                      <div className="field-row">
                        <div className="field">
                          <label>Auto-Compact Window (1M Max Enforced)</label>
                          <input
                            type="number"
                            min={1_000_000}
                            step={100_000}
                            className="input"
                            style={{ fontFamily: "var(--font-mono)" }}
                            value={claudeAutoCompact}
                            onChange={(e) =>
                              setClaudeAutoCompact(
                                Math.max(1_000_000, Number(e.target.value) || 1_000_000)
                              )
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Per-Model 1M Overrides</label>
                          <div
                            className="input"
                            style={{
                              background: "var(--bg-subtle)",
                              color: "var(--text-muted)",
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            {claude.settings.model_compact_count} models locked at 1,000,000
                          </div>
                        </div>
                      </div>

                      <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
                        <span>Idle Compaction (auto-compact idle sessions)</span>
                        <input
                          type="checkbox"
                          checked={claudeIdleCompact}
                          onChange={(e) => setClaudeIdleCompact(e.target.checked)}
                        />
                      </label>

                      <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
                        <span>Skip Workflow Usage Warning</span>
                        <input
                          type="checkbox"
                          checked={claudeSkipWarn}
                          onChange={(e) => setClaudeSkipWarn(e.target.checked)}
                        />
                      </label>

                      <label className="chat-opt-row-inline" style={{ cursor: "pointer" }}>
                        <span>
                          Live Quota <code>statusLine</code> Hook (auto-captures 5h &amp; 7d % from
                          interactive Claude sessions)
                        </span>
                        <input
                          type="checkbox"
                          checked={Boolean(claude.settings.statusline_hook_enabled)}
                          disabled={togglingHook}
                          onChange={(e) => void handleToggleStatuslineHook(e.target.checked)}
                        />
                      </label>
                    </section>
                  </>
                )}
              </>
            )}

            {/* ======================== OPENCODE (HEADLESS API SERVER) ======================== */}
            {data && provider === "opencode" && (
              <>
                <div className="provider-detail-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge badge-room">OPENCODE</span>
                    <strong>OpenCode Headless Server</strong>
                    <span
                      className={`badge ${
                        opencode?.server_online ? "badge-state-running" : "badge-dm"
                      }`}
                    >
                      {opencode?.server_online ? "Server Online" : "Offline"}
                    </span>
                  </div>
                </div>

                <section className="provider-card">
                  <div className="provider-card-header">
                    <strong>Headless Server Connection</strong>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={savingEndpoint}
                      onClick={() => void handleSaveEndpoint("opencode")}
                    >
                      <Save size={12} />
                      {savingEndpoint ? "Checking..." : "Save & Check Server"}
                    </button>
                  </div>

                  <div className="field">
                    <label>Billing Mode</label>
                    <div className="chat-opt-segmented">
                      {(
                        [
                          ["api", "Pay-Per-Token API"],
                          ["subscription", "Monthly Plan"],
                          ["local", "Local (Free)"],
                        ] as Array<[ProviderBillingMode, string]>
                      ).map(([mode, lbl]) => (
                        <button
                          key={mode}
                          className={`chat-opt-seg-btn ${
                            providerBilling.opencode === mode ? "active" : ""
                          }`}
                          onClick={() => {
                            onProviderBillingChange({ opencode: mode });
                            showNotice(`OpenCode billing set to ${lbl}.`);
                          }}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="field">
                    <label>OpenCode Headless Server URL (loopback)</label>
                    <input
                      className="input"
                      style={{ fontFamily: "var(--font-mono)", fontSize: 12.5 }}
                      value={opencodeUrl}
                      onChange={(e) => setOpencodeUrl(e.target.value)}
                      placeholder="http://127.0.0.1:4096"
                    />
                  </div>

                  <div className="ctx-meta-list">
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">CLI Binary</span>
                      <span className="ctx-meta-v">
                        {opencode?.installed
                          ? `${opencode.version || "installed"} (${opencode.exe})`
                          : "Not on PATH yet"}
                      </span>
                    </div>
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">Config Directory</span>
                      <span className="ctx-meta-v" title={opencode?.config_dir || ""}>
                        {opencode?.config_exists
                          ? `${opencode.config_dir}\\opencode.json (found)`
                          : opencode?.config_dir || "~/.config/opencode"}
                      </span>
                    </div>
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">Server Probe</span>
                      <span className="ctx-meta-v">
                        {opencode?.server_online
                          ? `Reachable (HTTP ${opencode.server_status_code})`
                          : opencode?.server_error || "Not running"}
                      </span>
                    </div>
                  </div>

                  <div className="provider-cmd-box">
                    <code>{opencode?.start_command || "opencode serve --hostname 127.0.0.1 --port 4096"}</code>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() =>
                        copyCommand(
                          "opencode",
                          opencode?.start_command ||
                            "opencode serve --hostname 127.0.0.1 --port 4096"
                        )
                      }
                    >
                      {copiedCmd === "opencode" ? <Check size={12} /> : <Copy size={12} />}
                      {copiedCmd === "opencode" ? "Copied" : "Copy"}
                    </button>
                  </div>

                  <div className="provider-footnote">
                    OpenCode's headless HTTP/SSE server (<code>opencode serve</code>) lets
                    AgentWatch connect to any API-backed model (OpenAI, Anthropic, Gemini,
                    OpenRouter, local models) with full session streaming, without reworking our
                    UI. Ready to wire into AgentWatch's session bridge next.
                  </div>
                </section>
              </>
            )}

            {/* ======================== UNSLOTH STUDIO (LOCAL MODELS) ======================== */}
            {data && provider === "unsloth" && (
              <>
                <div className="provider-detail-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge badge-state-running">UNSLOTH</span>
                    <strong>Unsloth Studio · Local Models</strong>
                    {unsloth?.version && <span className="provider-tab-ver">{unsloth.version}</span>}
                    <span
                      className={`badge ${
                        unsloth?.server_online ? "badge-state-running" : "badge-dm"
                      }`}
                    >
                      {unsloth?.server_online ? "API Online" : "Standby"}
                    </span>
                  </div>
                </div>

                <section className="provider-card">
                  <div className="provider-card-header">
                    <strong>Unsloth Studio Local Inference Server</strong>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={savingEndpoint}
                      onClick={() => void handleSaveEndpoint("unsloth")}
                    >
                      <Save size={12} />
                      {savingEndpoint ? "Checking..." : "Save & Check Studio"}
                    </button>
                  </div>

                  <div className="field">
                    <label>Billing Mode</label>
                    <div className="chat-opt-segmented">
                      {(
                        [
                          ["local", "Local GPU (Free)"],
                          ["api", "Metered API"],
                        ] as Array<[ProviderBillingMode, string]>
                      ).map(([mode, lbl]) => (
                        <button
                          key={mode}
                          className={`chat-opt-seg-btn ${
                            providerBilling.unsloth === mode ? "active" : ""
                          }`}
                          onClick={() => {
                            onProviderBillingChange({ unsloth: mode });
                            showNotice(`Unsloth billing set to ${lbl}.`);
                          }}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="field">
                    <label>Unsloth Studio API URL (OpenAI-compatible loopback)</label>
                    <input
                      className="input"
                      style={{ fontFamily: "var(--font-mono)", fontSize: 12.5 }}
                      value={unslothUrl}
                      onChange={(e) => setUnslothUrl(e.target.value)}
                      placeholder="http://127.0.0.1:8888"
                    />
                  </div>

                  <div className="ctx-meta-list">
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">Installed CLI</span>
                      <span className="ctx-meta-v" title={unsloth?.exe || ""}>
                        {unsloth?.installed ? `${unsloth.version || "ready"} · ${unsloth.exe}` : "Not found"}
                      </span>
                    </div>
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">Local Engines</span>
                      <span className="ctx-meta-v">
                        {unsloth?.engines && unsloth.engines.length > 0
                          ? unsloth.engines.join(" · ")
                          : "none detected"}
                      </span>
                    </div>
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">Studio Server</span>
                      <span className="ctx-meta-v">
                        {unsloth?.server_online
                          ? `Online (${unsloth.loaded_models.length} model(s) exposed)`
                          : "Not running on configured port"}
                      </span>
                    </div>
                  </div>

                  {unsloth?.loaded_models && unsloth.loaded_models.length > 0 && (
                    <div className="model-breakdown-box">
                      <div className="chat-opt-label">Loaded Local Models (/v1/models)</div>
                      <div className="tool-pills">
                        {unsloth.loaded_models.map((mid) => (
                          <span className="tool-pill" key={mid}>
                            {mid}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="provider-cmd-box">
                    <code>
                      {unsloth?.start_command ||
                        "unsloth studio run --host 127.0.0.1 --port 8888 --api-only"}
                    </code>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() =>
                        copyCommand(
                          "unsloth",
                          unsloth?.start_command ||
                            "unsloth studio run --host 127.0.0.1 --port 8888 --api-only"
                        )
                      }
                    >
                      {copiedCmd === "unsloth" ? <Check size={12} /> : <Copy size={12} />}
                      {copiedCmd === "unsloth" ? "Copied" : "Copy"}
                    </button>
                  </div>

                  <div className="provider-footnote">
                    Unsloth Studio exposes local fine-tuned &amp; GGUF models over an
                    OpenAI-compatible endpoint (and supports <code>unsloth start</code> /{" "}
                    <code>unsloth mcp</code>), letting OpenCode or SynapticCommand target your local
                    GPU models directly.
                  </div>
                </section>
              </>
            )}

            {/* ======================== CODEX (PLACEHOLDER) ======================== */}
            {data && provider === "codex" && (
              <>
                <div className="provider-detail-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge badge-dm">CODEX</span>
                    <strong>OpenAI Codex CLI</strong>
                    <span className="badge badge-state-busy">Placeholder</span>
                  </div>
                </div>

                <section className="provider-card">
                  <div className="provider-card-header">
                    <strong>Codex Integration (Coming Soon)</strong>
                    <span className="provider-card-meta">
                      {codex?.home_exists ? "~/.codex detected" : "Not configured"}
                    </span>
                  </div>
                  <div className="ctx-meta-list">
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">Local Codex Directory</span>
                      <span className="ctx-meta-v">{codex?.home_dir || "~/.codex"}</span>
                    </div>
                    <div className="ctx-meta-row">
                      <span className="ctx-meta-k">CLI Binary</span>
                      <span className="ctx-meta-v">
                        {codex?.installed ? codex.version || codex.exe : "Not on PATH"}
                      </span>
                    </div>
                  </div>
                  <div className="provider-footnote">
                    Reserved slot for Codex CLI usage tracking, session discovery, and settings once
                    we bring Codex into AgentWatch alongside Antigravity, Claude Code, OpenCode, and
                    Unsloth.
                  </div>
                </section>
              </>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
