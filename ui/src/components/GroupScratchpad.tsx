import { useCallback, useEffect, useState } from "react";
import { Eye, NotebookPen, Pencil, RefreshCw, Save, X } from "lucide-react";
import { api } from "../api";
import { MarkdownBody } from "./MarkdownBody";
import type { GroupNotes, UiGroup } from "../types";

interface Props {
  group: UiGroup;
  refreshTick: number;
  embedded?: boolean;
  onClose: () => void;
}

export function GroupScratchpad({ group, refreshTick, embedded = false, onClose }: Props) {
  const [notes, setNotes] = useState<GroupNotes | null>(null);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");

  const loadNotes = useCallback(async () => {
    setError("");
    try {
      const res = await api.getGroupNotes(group.group_id);
      setNotes(res.notes);
      setDraft(res.notes.content || "");
      setDirty(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [group.group_id]);

  useEffect(() => {
    loadNotes();
  }, [loadNotes, refreshTick]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const res = await api.saveGroupNotes(group.group_id, draft, "mark");
      setNotes(res.notes);
      setDirty(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <aside className={embedded ? "scratchpad-embedded" : "scratchpad-drawer"}>
      <div className="scratchpad-header">
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <NotebookPen size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {group.name} Notes
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            className="btn btn-sm btn-ghost btn-icon"
            onClick={() => setMode((m) => (m === "edit" ? "preview" : "edit"))}
            title={mode === "edit" ? "Preview Markdown" : "Edit Markdown"}
          >
            {mode === "edit" ? <Eye size={13} /> : <Pencil size={13} />}
          </button>
          <button
            className="btn btn-sm btn-ghost btn-icon"
            onClick={loadNotes}
            title="Reload scratchpad (pull updates written by agents)"
          >
            <RefreshCw size={13} />
          </button>
          {!embedded && (
            <button className="btn btn-sm btn-ghost btn-icon" onClick={onClose} title="Close scratchpad">
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="scratchpad-body">
        {error && <div className="inline-error" style={{ marginBottom: 8 }}>{error}</div>}
        {mode === "edit" ? (
          <textarea
            className="scratchpad-textarea"
            placeholder={`Shared Markdown scratchpad for group "${group.name}".\n\nAgents can read/update this via MCP:\n- nats_get_group_notes(group_id="${group.group_id}")\n- nats_save_group_notes(group_id="${group.group_id}", content=...)`}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setDirty(true);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void handleSave();
              }
            }}
          />
        ) : draft.trim() ? (
          <MarkdownBody text={draft} />
        ) : (
          <div style={{ color: "var(--text-faint)", fontSize: 12.5, padding: 8 }}>
            Scratchpad is empty. Switch to Edit or have an agent call{" "}
            <code>nats_save_group_notes(group_id="{group.group_id}", ...)</code>.
          </div>
        )}
      </div>

      <div className="scratchpad-footer">
        <span>
          {notes?.updated_by
            ? `by ${notes.updated_by}${notes.updated_at ? ` · ${notes.updated_at.slice(11, 19)}` : ""}`
            : `group: ${group.group_id}`}
        </span>
        <button
          className="btn btn-sm btn-primary"
          onClick={handleSave}
          disabled={!dirty || saving}
        >
          <Save size={12} />
          {saving ? "Saving..." : dirty ? "Save" : "Saved"}
        </button>
      </div>
    </aside>
  );
}
