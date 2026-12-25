import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Clock,
  Cpu,
  ExternalLink,
  Gauge,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Server,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api";
import type { ModelsCatalog, ProviderOverview } from "../types";

interface Props {
  onClose: () => void;
}

type ProviderTab = "usage" | "antigravity" | "claude";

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

export function ProviderSettingsModal({ onClose }: Props) {
  const [tab, setTab] = useState<ProviderTab>("usage");
  const [data, setData] = useState<ProviderOverview | null>(null);
  const [models, setModels] = useState<ModelsCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [saveNotice, setSaveNotice] = useState("");

  // Editable Antigravity settings state
  const [agyModel, setAgyModel] = useState("");
  const [agyToolPerm, setAgyToolPerm] = useState("always-proceed");
  const [agyArtifactPolicy, setAgyArtifactPolicy] = useState("agent-decides");
  const [agyQueuedMode, setAgyQueuedMode] = useState("send-immediately");
  const [agyLightSpeed, setAgyLightSpeed] = useState("fast");
  const [agyNonWs, setAgyNonWs] = useState(true);
  const [agyTrusted, setAgyTrusted] = useState<string[]>([]);
  const [newTrustedPath, setNewTrustedPath] = useState("");
  const [savingAgy, setSavingAgy] = useState(false);

  // Editable Claude settings state
  const [claudeAutoCompact, setClaudeAutoCompact] = useState(1_000_000);
  const [claudeIdleCompact, setClaudeIdleCompact] = useState(false);
  const [claudeSkipWarn, setClaudeSkipWarn] = useState(true);
  const [savingClaude, setSavingClaude] = useState(false);
  const [probingClaude, setProbingClaude] = useState(false);
  const [togglingHook, setTogglingHook] = useState(false);
  const [claudeLoginMsg, setClaudeLoginMsg] = useState("");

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

  // While background Claude transcript scan is running, poll gently every 2.5s until done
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
    try {
      const res = await api.claudeAuthLogin();
      setClaudeLoginMsg(res.message || "Opened PowerShell to run `claude auth login`.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
            : "Probe completed (no rate-limit warning emitted right now — quota well within limits)."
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

  const agy = data?.antigravity;
  const claude = data?.claude;
  const claudeUsage = claude?.local_usage;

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
      <div
        className="modal provider-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Cpu size={16} style={{ color: "var(--accent)" }} />
            <h3>Provider Settings &amp; Usage</h3>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              className="btn btn-sm"
              onClick={() => void loadOverview(true, false)}
              disabled={refreshing}
              title="Refresh live quota & local 5h/7d usage telemetry"
            >
              <RefreshCw size={12} className={refreshing ? "spin-icon" : ""} />
              {refreshing ? "Refreshing..." : "Refresh"}
            </button>
            <button className="btn btn-ghost btn-icon" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Provider Tabs */}
        <div className="provider-tabs-bar">
          <button
            className={`provider-tab-btn ${tab === "usage" ? "active" : ""}`}
            onClick={() => setTab("usage")}
          >
            <Gauge size={14} />
            <span>Usage &amp; Quotas</span>
          </button>
          <button
            className={`provider-tab-btn ${tab === "antigravity" ? "active" : ""}`}
            onClick={() => setTab("antigravity")}
          >
            <Sparkles size={14} />
            <span>Antigravity</span>
            {agy?.version && <span className="provider-tab-ver">v{agy.version}</span>}
          </button>
          <button
            className={`provider-tab-btn ${tab === "claude" ? "active" : ""}`}
            onClick={() => setTab("claude")}
          >
            <Terminal size={14} />
            <span>Claude Code</span>
            {claude?.account.planTier && (
              <span className="badge badge-claude">{claude.account.planTier.replace(/_/g, " ")}</span>
            )}
          </button>
        </div>

        <div className="modal-body" style={{ gap: 14 }}>
          {error && <div className="inline-error">{error}</div>}
          {saveNotice && (
            <div className="provider-notice">
              <Check size={13} />
              <span>{saveNotice}</span>
            </div>
          )}

          {loading && !data ? (
            <div style={{ padding: "28px 10px", textAlign: "center", color: "var(--text-muted)" }}>
              Loading live Antigravity &amp; Claude telemetry...
            </div>
          ) : null}

          {/* TAB 1: UNIFIED USAGE & QUOTAS */}
          {data && tab === "usage" && (
            <>
              {/* Antigravity Official Server Quotas */}
              <section className="provider-card">
                <div className="provider-card-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="badge badge-agy">ANTIGRAVITY</span>
                    <strong>Account Quota (Live · agy usage)</strong>
                  </div>
                  <span className="provider-card-meta">
                    {agy?.version ? `CLI ${agy.version}` : "not installed"}
                  </span>
                </div>

                {agy?.quota.available ? (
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
                                    {b.window === "5h" ? "5-Hour Window" : b.window === "weekly" ? "Weekly Window" : b.name}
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
                                  <span className="ctx-bar-tick" style={{ left: "70%" }} title="70% yellow" />
                                  <span className="ctx-bar-tick" style={{ left: "90%" }} title="90% red" />
                                </div>
                                <div className="quota-bucket-foot">
                                  <span>
                                    {b.reset_in ? (
                                      <>
                                        <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                                        Resets in <strong>{b.reset_in}</strong>
                                      </>
                                    ) : (
                                      "Full quota available"
                                    )}
                                  </span>
                                  {b.reset_time && (
                                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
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
                    {agy?.quota.error || "Antigravity quota unavailable."}
                  </div>
                )}

                {/* Antigravity Local 5h / 7d Transcript Breakdown */}
                {agy && (
                  <div className="usage-windows-grid">
                    <div className="usage-win-box">
                      <div className="usage-win-head">
                        <span>Antigravity Local · Last 5 Hours</span>
                        <span className="mono-pill">
                          {agy.local_usage.window_5h.turns} steps · {agy.local_usage.window_5h.sessions} chats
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
                        <span>Antigravity Local · Last 7 Days</span>
                        <span className="mono-pill">
                          {agy.local_usage.window_7d.turns} steps · {agy.local_usage.window_7d.sessions} chats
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
                )}
              </section>

              {/* Claude Code Account + Rolling 5h & 7d Deduplicated Usage */}
              <section className="provider-card">
                <div className="provider-card-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="badge badge-claude">CLAUDE CODE</span>
                    <strong>5-Hour &amp; Weekly Usage</strong>
                    {claude?.account.planTier && (
                      <span className="badge badge-state-running">
                        {claude.account.planTier.replace(/_/g, " ").toUpperCase()}
                      </span>
                    )}
                    {claude?.scanning && (
                      <span className="badge badge-state-busy">Scanning transcripts…</span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={() => void handleProbeClaudeQuota()}
                      disabled={probingClaude || !claude?.account.loggedIn}
                      title="Run a minimal bare Haiku CLI check (~0.8s) to fetch live Anthropic rate-limit % even when Claude Desktop is closed"
                    >
                      <Zap size={12} />
                      {probingClaude ? "Checking..." : "Check Live Quota"}
                    </button>
                    <button
                      className={`btn btn-sm ${
                        claude?.settings.statusline_hook_enabled ? "btn-start" : ""
                      }`}
                      onClick={() =>
                        void handleToggleStatuslineHook(!claude?.settings.statusline_hook_enabled)
                      }
                      disabled={togglingHook}
                      title="Toggle official Claude Code statusLine hook in ~/.claude/settings.json to auto-capture 5h & 7d % during interactive sessions"
                    >
                      {claude?.settings.statusline_hook_enabled ? "Hook: ON" : "Enable Live Hook"}
                    </button>
                    <a
                      className="btn btn-sm"
                      href={claude?.official_usage_url || "https://claude.ai/settings/usage"}
                      target="_blank"
                      rel="noreferrer"
                      title="Open Anthropic's official Claude plan usage page"
                    >
                      <ExternalLink size={12} />
                      claude.ai
                    </a>
                  </div>
                </div>

                {claude?.account.email && (
                  <div className="provider-card-sub">
                    Account: <strong>{claude.account.email}</strong>
                    {claude.account.orgName ? ` · ${claude.account.orgName}` : ""}
                    {claudeUsage?.rolling_5h_next_expiry_in
                      ? ` · Oldest 5h activity rolls off in ${claudeUsage.rolling_5h_next_expiry_in}`
                      : ""}
                  </div>
                )}

                {/* Official Claude Server-Side Quota Bars (captured from stream-json / statusLine) */}
                {claude?.live_quota?.available ? (
                  <div className="quota-group-box">
                    <div className="usage-win-head">
                      <span>Anthropic Live Quota Snapshot</span>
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
                              <span className="ctx-bar-tick" style={{ left: "70%" }} title="70% yellow" />
                              <span className="ctx-bar-tick" style={{ left: "90%" }} title="90% red" />
                            </div>
                            <div className="quota-bucket-foot">
                              <span>
                                {b.reset_in ? (
                                  <>
                                    <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                                    Resets in <strong>{b.reset_in}</strong>
                                  </>
                                ) : (
                                  b.status
                                )}
                              </span>
                              {b.reset_time && (
                                <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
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
                    Click <strong>Check Live Quota</strong> (works even with Claude Desktop closed)
                    or <strong>Enable Live Hook</strong> to display Anthropic's official 5-hour &amp;
                    weekly % quota bars here.
                  </div>
                )}

                {claudeUsage ? (
                  <>
                    <div className="usage-windows-grid">
                      <div className="usage-win-box">
                        <div className="usage-win-head">
                          <span>5-Hour Rolling Window</span>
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
                            <span className="ctx-stat-k">API-Equiv Value</span>
                            <span className="ctx-stat-v">
                              {formatUsd(claudeUsage.window_5h.estimated_cost_usd)}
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
                            <span className="ctx-stat-k">Output Tokens</span>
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
                            <span className="ctx-stat-k">API-Equiv Value</span>
                            <span className="ctx-stat-v">
                              {formatUsd(claudeUsage.window_7d.estimated_cost_usd)}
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
                            <span className="ctx-stat-k">Output Tokens</span>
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
                          7-Day Claude Model Breakdown (Deduplicated by API Call)
                        </div>
                        {claudeUsage.window_7d.models.map((m) => {
                          const share =
                            claudeUsage.window_7d.total_tokens > 0
                              ? Math.round((m.tokens / claudeUsage.window_7d.total_tokens) * 100)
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
                                {formatCompact(m.tokens)} · {m.calls.toLocaleString()} calls ·{" "}
                                {formatUsd(m.cost_usd)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="provider-footnote">
                      Aggregated locally across {claudeUsage.files_scanned} transcript(s) in{" "}
                      {claudeUsage.scan_ms}ms (deduplicated per message ID; incremental cache active).
                      Claude CLI does not expose a server-side % quota command yet — use{" "}
                      <strong>claude.ai Usage</strong> above for Anthropic's official % meter.
                    </div>
                  </>
                ) : (
                  <div className="status-empty" style={{ padding: "10px 0" }}>
                    {claude?.scanning
                      ? "Indexing local Claude Code transcripts for 5-hour & 7-day rolling totals (cached incrementally after first run)…"
                      : claude?.scan_error || "No Claude local transcript activity in the last 7 days."}
                  </div>
                )}
              </section>
            </>
          )}

          {/* TAB 2: ANTIGRAVITY SETTINGS */}
          {data && tab === "antigravity" && agy && (
            <>
              <section className="provider-card">
                <div className="provider-card-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Server size={14} />
                    <strong>Antigravity Runtime &amp; MCP</strong>
                  </div>
                  <span className={`badge ${agy.installed ? "badge-state-running" : "badge-state-stopped"}`}>
                    {agy.installed ? `v${agy.version || "ready"}` : "missing"}
                  </span>
                </div>
                <div className="ctx-meta-list">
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
                    <span className="ctx-meta-k">Settings File</span>
                    <span className="ctx-meta-v" title={agy.settings_path}>
                      {agy.settings_path}
                    </span>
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
                  <strong>Antigravity CLI Settings (~/.gemini/antigravity-cli/settings.json)</strong>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleSaveAgy()}
                    disabled={savingAgy}
                  >
                    <Save size={12} />
                    {savingAgy ? "Saving..." : "Save Antigravity Settings"}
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
                    <label className="chat-opt-row-inline" style={{ cursor: "pointer", paddingTop: 18 }}>
                      <span>Allow Non-Workspace File Access</span>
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
                      placeholder="Add folder path (e.g. C:\Users\Mark\Desktop\MyRepos\...)"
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
                        if (p && !agyTrusted.includes(p)) setAgyTrusted((prev) => [...prev, p]);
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

          {/* TAB 3: CLAUDE CODE SETTINGS */}
          {data && tab === "claude" && claude && (
            <>
              <section className="provider-card">
                <div className="provider-card-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Terminal size={14} />
                    <strong>Claude Code Account &amp; Runtime</strong>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span
                      className={`badge ${
                        claude.account.loggedIn ? "badge-state-running" : "badge-state-stopped"
                      }`}
                    >
                      {claude.account.loggedIn ? "Signed In" : "Not Logged In"}
                    </span>
                    <button className="btn btn-sm" onClick={() => void handleClaudeLogin()}>
                      <KeyRound size={12} />
                      {claude.account.loggedIn ? "Re-auth CLI" : "Login CLI"}
                    </button>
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
                    <span className="ctx-meta-k">Settings File</span>
                    <span className="ctx-meta-v" title={claude.settings_path}>
                      {claude.settings_path}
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
                  <strong>Claude Code Settings (~/.claude/settings.json)</strong>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleSaveClaude()}
                    disabled={savingClaude}
                  >
                    <Save size={12} />
                    {savingClaude ? "Saving..." : "Save Claude Settings"}
                  </button>
                </div>

                <div className="field-row">
                  <div className="field">
                    <label>Auto-Compact Window (1M Max Enforced Floor)</label>
                    <input
                      type="number"
                      min={1_000_000}
                      step={100_000}
                      className="input"
                      style={{ fontFamily: "var(--font-mono)" }}
                      value={claudeAutoCompact}
                      onChange={(e) =>
                        setClaudeAutoCompact(Math.max(1_000_000, Number(e.target.value) || 1_000_000))
                      }
                    />
                  </div>
                  <div className="field">
                    <label>Per-Model 1M Overrides Configured</label>
                    <div
                      className="input"
                      style={{
                        background: "var(--bg-subtle)",
                        color: "var(--text-muted)",
                        fontFamily: "var(--font-mono)",
                      }}
                    >
                      {claude.settings.model_compact_count} model entries locked at 1,000,000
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
                    Live Quota <code>statusLine</code> Hook (auto-captures 5h &amp; 7d % from interactive Claude sessions)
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
