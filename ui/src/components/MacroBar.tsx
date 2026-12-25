import { useCallback, useEffect, useMemo, useState } from "react";
import { BookmarkPlus, Pencil, Play, Plus, Trash2, X, Zap } from "lucide-react";
import { api } from "../api";
import type { MacroRecord } from "../types";

export interface MacroContextVars {
  session_id?: string;
  label?: string;
  runtime?: string;
  cwd?: string;
}

interface Props {
  refreshTick: number;
  disabled?: boolean;
  currentDraft: string;
  contextVars?: MacroContextVars;
  onInsert: (text: string) => void;
  onSendNow: (text: string) => void;
}

function expandTemplate(prompt: string, vars?: MacroContextVars): string {
  if (!vars) return prompt;
  return prompt
    .replace(/\{\{session_id\}\}/g, vars.session_id || "")
    .replace(/\{\{label\}\}/g, vars.label || "")
    .replace(/\{\{runtime\}\}/g, vars.runtime || "")
    .replace(/\{\{cwd\}\}/g, vars.cwd || "");
}

export function MacroBar({
  refreshTick,
  disabled = false,
  currentDraft,
  contextVars,
  onInsert,
  onSendNow,
}: Props) {
  const [macros, setMacros] = useState<MacroRecord[]>([]);
  const [showMenu, setShowMenu] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");

  // Create / Edit form inside modal
  const [editingId, setEditingId] = useState<string>("");
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("general");
  const [promptText, setPromptText] = useState("");
  const [sendNowDefault, setSendNowDefault] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadMacros = useCallback(async (retryAttempt = 0) => {
    try {
      const res = await api.listMacros();
      setError("");
      setMacros(res.macros);
      // If Postgres was still seeding default macros on first boot, recheck once shortly after
      if (res.macros.length === 0 && retryAttempt < 2) {
        window.setTimeout(() => void loadMacros(retryAttempt + 1), 1200);
      }
    } catch (e) {
      if (retryAttempt < 3) {
        window.setTimeout(() => void loadMacros(retryAttempt + 1), 1000);
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadMacros(0);
  }, [loadMacros, refreshTick]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const m of macros) set.add(m.category || "general");
    return ["all", ...Array.from(set).sort()];
  }, [macros]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return macros.filter((m) => {
      if (categoryFilter !== "all" && (m.category || "general") !== categoryFilter) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.prompt.toLowerCase().includes(q) ||
        m.category.toLowerCase().includes(q) ||
        m.created_by.toLowerCase().includes(q)
      );
    });
  }, [macros, categoryFilter, search]);

  const fireMacro = (m: MacroRecord, forceSend: boolean) => {
    if (disabled) return;
    const expanded = expandTemplate(m.prompt, contextVars);
    if (forceSend || m.send_immediately) {
      onSendNow(expanded);
    } else {
      onInsert(expanded);
    }
  };

  const openNewForm = (prefillPrompt = "") => {
    setEditingId("");
    setName("");
    setCategory("nats");
    setPromptText(prefillPrompt);
    setSendNowDefault(false);
    setFormOpen(true);
    setShowMenu(true);
    setError("");
  };

  const openEditForm = (m: MacroRecord) => {
    setEditingId(m.macro_id);
    setName(m.name);
    setCategory(m.category || "general");
    setPromptText(m.prompt);
    setSendNowDefault(Boolean(m.send_immediately));
    setFormOpen(true);
    setError("");
  };

  const handleSave = async () => {
    if (!name.trim() || !promptText.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.saveMacro({
        macro_id: editingId || undefined,
        name: name.trim(),
        category: category.trim() || "general",
        prompt: promptText.trim(),
        send_immediately: sendNowDefault,
        created_by: "mark",
      });
      setFormOpen(false);
      setEditingId("");
      await loadMacros();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (macroId: string) => {
    try {
      await api.deleteMacro(macroId);
      await loadMacros();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      <div className="macro-bar">
        <button
          className="btn btn-sm macro-menu-trigger"
          onClick={() => {
            setFormOpen(false);
            setShowMenu(true);
            void loadMacros();
          }}
          title="Open Macro Quick Menu & Manager (shared with agents via Postgres)"
        >
          <Zap size={12} />
          Macros ({macros.length})
        </button>

        <div className="macro-pills-scroll">
          {macros.map((m) => (
            <div className="macro-pill-group" key={m.macro_id}>
              <button
                className="macro-pill-btn"
                disabled={disabled}
                title={`${m.prompt}\n\nClick: ${m.send_immediately ? "send immediately" : "insert into composer"} · Shift+Click: send immediately`}
                onClick={(e) => fireMacro(m, e.shiftKey)}
              >
                <span>{m.name}</span>
              </button>
              <button
                className="macro-pill-send"
                disabled={disabled}
                title={`Send "${m.name}" immediately`}
                onClick={() => fireMacro(m, true)}
              >
                <Play size={10} />
              </button>
            </div>
          ))}
        </div>

        {currentDraft.trim() ? (
          <button
            className="btn btn-sm btn-ghost"
            onClick={() => openNewForm(currentDraft.trim())}
            title="Save your current typed message as a reusable macro"
          >
            <BookmarkPlus size={13} />
            Save Draft
          </button>
        ) : (
          <button
            className="btn btn-sm btn-ghost"
            onClick={() => openNewForm("")}
            title="Add new prepacked macro"
          >
            <Plus size={13} />
          </button>
        )}
      </div>

      {showMenu && (
        <div className="modal-backdrop" onClick={() => setShowMenu(false)}>
          <div className="modal" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Zap size={15} />
                <h3>Macro Quick Menu</h3>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {!formOpen && (
                  <button className="btn btn-sm btn-primary" onClick={() => openNewForm("")}>
                    <Plus size={13} />
                    New Macro
                  </button>
                )}
                <button className="btn btn-ghost btn-icon" onClick={() => setShowMenu(false)}>
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="modal-body">
              {error && <div className="inline-error">{error}</div>}

              {formOpen ? (
                <>
                  <div className="field-row">
                    <div className="field">
                      <label>Macro Name</label>
                      <input
                        className="input"
                        autoFocus
                        placeholder="e.g. Onboard Claude to NATS"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>Category</label>
                      <input
                        className="input"
                        placeholder="nats, quick, review, deploy..."
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <label>
                      Prepacked Instruction (optional vars: {"{{session_id}}"}, {"{{label}}"},{" "}
                      {"{{runtime}}"}, {"{{cwd}}"})
                    </label>
                    <textarea
                      className="input"
                      rows={5}
                      style={{ resize: "vertical", fontFamily: "inherit", lineHeight: 1.45 }}
                      placeholder="Hey go to C:\Users\Mark\Desktop\MyRepos\agent_systems and register with NATS..."
                      value={promptText}
                      onChange={(e) => setPromptText(e.target.value)}
                    />
                  </div>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={sendNowDefault}
                      onChange={(e) => setSendNowDefault(e.target.checked)}
                    />
                    Send immediately on click (unchecked = load into composer so you can review/edit first)
                  </label>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <button className="btn" onClick={() => setFormOpen(false)}>
                      Cancel
                    </button>
                    <button
                      className="btn btn-primary"
                      onClick={handleSave}
                      disabled={!name.trim() || !promptText.trim() || saving}
                    >
                      {saving ? "Saving..." : editingId ? "Update Macro" : "Save Macro"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div className="mode-tabs">
                      {categories.map((cat) => (
                        <button
                          key={cat}
                          className={`mode-tab ${categoryFilter === cat ? "active" : ""}`}
                          onClick={() => setCategoryFilter(cat)}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 160 }}
                      placeholder="Search macros..."
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>

                  <div className="macro-menu-list">
                    {filtered.map((m) => (
                      <div className="macro-menu-row" key={m.macro_id}>
                        <div className="macro-menu-row-top">
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <strong style={{ fontSize: 13 }}>{m.name}</strong>
                            <span className="badge badge-dm">{m.category}</span>
                            <span className="tool-pill">by {m.created_by}</span>
                            {m.send_immediately && (
                              <span className="badge badge-state-running">auto-send</span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                            <button
                              className="btn btn-sm"
                              disabled={disabled}
                              onClick={() => {
                                fireMacro(m, false);
                                setShowMenu(false);
                              }}
                              title="Insert into composer"
                            >
                              Insert
                            </button>
                            <button
                              className="btn btn-sm btn-primary"
                              disabled={disabled}
                              onClick={() => {
                                fireMacro(m, true);
                                setShowMenu(false);
                              }}
                              title="Send immediately"
                            >
                              <Play size={11} />
                              Send
                            </button>
                            <button
                              className="btn btn-ghost btn-icon"
                              onClick={() => openEditForm(m)}
                              title="Edit macro"
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              className="btn btn-ghost btn-icon"
                              onClick={() => handleDelete(m.macro_id)}
                              title="Delete macro"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                        <div className="macro-menu-preview">{m.prompt}</div>
                      </div>
                    ))}
                    {filtered.length === 0 && (
                      <div style={{ padding: 16, color: "var(--text-muted)", fontSize: 13 }}>
                        No macros match. Click <strong>New Macro</strong> or ask any agent to call{" "}
                        <code>nats_save_macro</code>.
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
