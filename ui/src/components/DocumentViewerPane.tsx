import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  FolderOpen,
  Hash,
  ListTree,
  Maximize2,
  Minimize2,
  RefreshCw,
  Search,
  WrapText,
  X,
} from "lucide-react";
import { api } from "../api";
import { extractMarkdownHeadings, MarkdownBody } from "./MarkdownBody";
import type { DocumentKind, FileReadResponse } from "../types";

export interface OpenDocTab {
  id: string;
  rawHref: string;
  baseCwd: string;
  doc: FileReadResponse | null;
  loading: boolean;
  error: string;
  lineStart: number | null;
  lineEnd: number | null;
}

export type DocViewMode = "designed" | "text";

interface Props {
  tabs: OpenDocTab[];
  activeTabId: string;
  widthPct: number;
  onWidthPctChange: (pct: number) => void;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseAll: () => void;
  onReloadTab: (id: string) => void;
  onOpenFile: (href: string, baseCwd?: string) => void;
}

function formatBytes(b: number): string {
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function kindIcon(kind?: DocumentKind, size = 14) {
  if (kind === "markdown") return <BookOpen size={size} />;
  if (kind === "json") return <FileJson size={size} />;
  if (kind === "image") return <FileImage size={size} />;
  if (kind === "code" || kind === "html") return <FileCode2 size={size} />;
  return <FileText size={size} />;
}

const CODE_KEYWORDS = new Set([
  "def",
  "class",
  "return",
  "import",
  "from",
  "as",
  "if",
  "elif",
  "else",
  "for",
  "while",
  "try",
  "except",
  "finally",
  "with",
  "async",
  "await",
  "yield",
  "raise",
  "pass",
  "break",
  "continue",
  "lambda",
  "and",
  "or",
  "not",
  "in",
  "is",
  "None",
  "True",
  "False",
  "function",
  "const",
  "let",
  "var",
  "export",
  "default",
  "interface",
  "type",
  "enum",
  "extends",
  "implements",
  "new",
  "switch",
  "case",
  "throw",
  "catch",
  "typeof",
  "instanceof",
  "null",
  "undefined",
  "true",
  "false",
  "void",
  "public",
  "private",
  "protected",
  "readonly",
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "CREATE",
  "TABLE",
  "INDEX",
  "JOIN",
  "LEFT",
  "INNER",
  "ORDER",
  "GROUP",
  "BY",
  "LIMIT",
  "VALUES",
  "INTO",
  "SET",
]);

function highlightCodeLine(line: string, language: string, lineIdx: number): React.ReactNode {
  if (!line) return "\u00A0";

  // Comment-first quick detection for full-line comments
  const trimmed = line.trimStart();
  if (
    (language === "python" ||
      language === "yaml" ||
      language === "toml" ||
      language === "bash" ||
      language === "powershell" ||
      language === "ini") &&
    trimmed.startsWith("#")
  ) {
    return <span className="tok-comment">{line}</span>;
  }
  if (
    (language === "typescript" ||
      language === "tsx" ||
      language === "javascript" ||
      language === "jsx" ||
      language === "css" ||
      language === "scss" ||
      language === "c" ||
      language === "cpp" ||
      language === "rust" ||
      language === "go" ||
      language === "java" ||
      language === "csharp") &&
    trimmed.startsWith("//")
  ) {
    return <span className="tok-comment">{line}</span>;
  }
  if (language === "sql" && trimmed.startsWith("--")) {
    return <span className="tok-comment">{line}</span>;
  }

  // Lightweight inline syntax tokenization (strings, comments, numbers, keywords, decorators)
  const tokenRe =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\/.*$|#.*$)|(@[A-Za-z_][A-Za-z0-9_.]*)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

  const parts: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      parts.push(line.slice(last, m.index));
    }
    const key = `${lineIdx}-${k++}`;
    if (m[1]) {
      parts.push(
        <span className="tok-string" key={key}>
          {m[1]}
        </span>
      );
    } else if (m[2]) {
      const commentTxt = m[2];
      const isHashLang =
        language === "python" ||
        language === "yaml" ||
        language === "toml" ||
        language === "bash" ||
        language === "powershell" ||
        language === "ini";
      if (commentTxt.startsWith("#") && !isHashLang) {
        parts.push(commentTxt);
      } else {
        parts.push(
          <span className="tok-comment" key={key}>
            {commentTxt}
          </span>
        );
      }
    } else if (m[3]) {
      parts.push(
        <span className="tok-decorator" key={key}>
          {m[3]}
        </span>
      );
    } else if (m[4]) {
      parts.push(
        <span className="tok-number" key={key}>
          {m[4]}
        </span>
      );
    } else if (m[5]) {
      if (CODE_KEYWORDS.has(m[5])) {
        parts.push(
          <span className="tok-keyword" key={key}>
            {m[5]}
          </span>
        );
      } else {
        parts.push(m[5]);
      }
    }
    last = tokenRe.lastIndex;
  }
  if (last < line.length) {
    parts.push(line.slice(last));
  }
  return parts;
}

function highlightJsonLine(line: string, lineIdx: number): React.ReactNode {
  if (!line) return "\u00A0";
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)|("(?:\\.|[^"\\])*")|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) parts.push(line.slice(last, m.index));
    const key = `j-${lineIdx}-${k++}`;
    if (m[1]) {
      parts.push(
        <span className="tok-json-key" key={key}>
          {m[1]}
        </span>
      );
      parts.push(m[2]);
    } else if (m[3]) {
      parts.push(
        <span className="tok-string" key={key}>
          {m[3]}
        </span>
      );
    } else if (m[4]) {
      parts.push(
        <span className="tok-keyword" key={key}>
          {m[4]}
        </span>
      );
    } else if (m[5]) {
      parts.push(
        <span className="tok-number" key={key}>
          {m[5]}
        </span>
      );
    }
    last = re.lastIndex;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

function highlightSearchInText(
  text: string,
  query: string,
  lineIdx: number,
  activeLine: number | null
): React.ReactNode {
  if (!query) return text || "\u00A0";
  const lowerText = text.toLowerCase();
  const lowerQ = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let start = 0;
  let idx = lowerText.indexOf(lowerQ, start);
  let k = 0;
  while (idx !== -1) {
    if (idx > start) parts.push(text.slice(start, idx));
    parts.push(
      <mark
        key={`m-${lineIdx}-${k++}`}
        className={`doc-search-hit ${activeLine === lineIdx + 1 ? "active" : ""}`}
      >
        {text.slice(idx, idx + query.length)}
      </mark>
    );
    start = idx + query.length;
    idx = lowerText.indexOf(lowerQ, start);
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts.length > 0 ? parts : text || "\u00A0";
}

export function DocumentViewerPane({
  tabs,
  activeTabId,
  widthPct,
  onWidthPctChange,
  onSelectTab,
  onCloseTab,
  onCloseAll,
  onReloadTab,
  onOpenFile,
}: Props) {
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || tabs[0] || null,
    [tabs, activeTabId]
  );

  const [viewModeByTab, setViewModeByTab] = useState<Record<string, DocViewMode>>({});
  const [wordWrap, setWordWrap] = useState(true);
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [showOutline, setShowOutline] = useState(false);
  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [copiedContent, setCopiedContent] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [imgActualSize, setImgActualSize] = useState(false);
  const [actionMsg, setActionMsg] = useState("");
  const [draggingResize, setDraggingResize] = useState(false);

  const paneRef = useRef<HTMLElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const outlineAnchorRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const doc = activeTab?.doc || null;

  // Determine effective view mode (default: Designed; if Markdown opened with explicit #L anchor, default to Text)
  const defaultMode: DocViewMode =
    doc?.kind === "markdown" && activeTab?.lineStart ? "text" : "designed";
  const viewMode: DocViewMode = activeTab
    ? viewModeByTab[activeTab.id] || defaultMode
    : "designed";

  const setViewMode = (mode: DocViewMode) => {
    if (!activeTab) return;
    setViewModeByTab((prev) => ({ ...prev, [activeTab.id]: mode }));
  };

  // Close outline popover on outside click / Escape
  useEffect(() => {
    if (!showOutline) return;
    const onDown = (e: MouseEvent) => {
      if (outlineAnchorRef.current && !outlineAnchorRef.current.contains(e.target as Node)) {
        setShowOutline(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowOutline(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [showOutline]);

  // Reset transient UI per tab switch
  useEffect(() => {
    setShowOutline(false);
    setActionMsg("");
    setImgActualSize(false);
  }, [activeTab?.id]);

  // Formatted JSON computation for Designed JSON view
  const jsonInfo = useMemo(() => {
    if (!doc || doc.kind !== "json") return null;
    try {
      const parsed = JSON.parse(doc.content);
      return { ok: true as const, formatted: JSON.stringify(parsed, null, 2) };
    } catch (err) {
      return {
        ok: false as const,
        formatted: doc.content,
        error: err instanceof Error ? err.message : "Invalid JSON",
      };
    }
  }, [doc]);

  // Extract Markdown headings for Outline / TOC
  const headingPrefix = activeTab ? `doc-${activeTab.id.replace(/[^a-zA-Z0-9]/g, "").slice(-12)}` : "doc";
  const headings = useMemo(() => {
    if (!doc || doc.kind !== "markdown") return [];
    return extractMarkdownHeadings(doc.content, headingPrefix);
  }, [doc, headingPrefix]);

  // Lines array for Text / Code / JSON views
  const displayLines = useMemo(() => {
    if (!doc) return [];
    const src =
      viewMode === "designed" && doc.kind === "json" && jsonInfo
        ? jsonInfo.formatted
        : doc.content;
    return src.replace(/\r\n/g, "\n").split("\n");
  }, [doc, viewMode, jsonInfo]);

  // Matching line numbers (1-indexed) for in-document Find
  const matchingLines = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || !doc) return [];
    const hits: number[] = [];
    displayLines.forEach((ln, idx) => {
      if (ln.toLowerCase().includes(q)) hits.push(idx + 1);
    });
    return hits;
  }, [displayLines, findQuery, doc]);

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [findQuery, activeTab?.id, viewMode]);

  const activeMatchLine =
    matchingLines.length > 0 ? matchingLines[activeMatchIdx % matchingLines.length] : null;

  // Scroll to anchored #L line OR active Find match line
  useEffect(() => {
    const targetLine = activeMatchLine || activeTab?.lineStart || null;
    if (!targetLine || !bodyScrollRef.current) return;
    const el = bodyScrollRef.current.querySelector<HTMLElement>(`[data-doc-line="${targetLine}"]`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [activeMatchLine, activeTab?.lineStart, activeTab?.id, viewMode, doc?.path]);

  // Draggable resize splitter
  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const parent = paneRef.current?.parentElement;
    if (!parent) return;
    setDraggingResize(true);
    const parentRect = parent.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      const fromRight = parentRect.right - ev.clientX;
      const pct = Math.max(26, Math.min(76, (fromRight / parentRect.width) * 100));
      onWidthPctChange(Math.round(pct * 10) / 10);
    };
    const onUp = () => {
      setDraggingResize(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  if (!activeTab) return null;

  const isWide = widthPct >= 60;
  const canToggleDesignedText =
    doc !== null && (doc.kind !== "image" || doc.ext === ".svg") && doc.kind !== "binary";

  const copyDocContent = () => {
    if (!doc?.content) return;
    navigator.clipboard?.writeText(doc.content).catch(() => {});
    setCopiedContent(true);
    window.setTimeout(() => setCopiedContent(false), 1300);
  };

  const copyDocPath = () => {
    const p = doc?.path || activeTab.rawHref;
    navigator.clipboard?.writeText(p).catch(() => {});
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1300);
  };

  const handleOpenExternal = async (mode: "default" | "reveal") => {
    if (!doc) return;
    try {
      await api.openLocalFileExternal(doc.path, mode, doc.parent_dir);
      setActionMsg(mode === "reveal" ? "Revealed in Explorer" : "Opened in default app");
      window.setTimeout(() => setActionMsg(""), 1800);
    } catch (e) {
      setActionMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const scrollToHeading = (id: string) => {
    setShowOutline(false);
    if (viewMode !== "designed") {
      setViewMode("designed");
      window.setTimeout(() => {
        const el = document.getElementById(id);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 60);
      return;
    }
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const stepFind = (delta: number) => {
    if (matchingLines.length === 0) return;
    setActiveMatchIdx((i) => (i + delta + matchingLines.length) % matchingLines.length);
  };

  const isLineAnchored = (lineNum: number): boolean => {
    if (!activeTab.lineStart) return false;
    const end = activeTab.lineEnd ?? activeTab.lineStart;
    return lineNum >= activeTab.lineStart && lineNum <= end;
  };

  const activeSearchQuery = showFind ? findQuery.trim() : "";

  // Pre-tokenize code / JSON lines once per file+mode so popover/resize/copy interactions don't re-run regexes
  const memoizedHighlightedLines = useMemo(() => {
    if (!doc) return null;
    if (viewMode === "text") return null;
    if (doc.kind === "json") {
      return displayLines.map((line, idx) => highlightJsonLine(line, idx));
    }
    if (doc.kind === "code") {
      const lang = doc.language || "text";
      return displayLines.map((line, idx) => highlightCodeLine(line, lang, idx));
    }
    return null;
  }, [doc, viewMode, displayLines]);

  const renderLineTable = (mode: "text" | "code" | "json") => {
    const query = activeSearchQuery;
    const precomputed = !query && mode !== "text" ? memoizedHighlightedLines : null;
    return (
      <div className={`doc-code-wrap ${wordWrap ? "wrap" : "nowrap"}`}>
        {displayLines.map((line, idx) => {
          const lineNum = idx + 1;
          const anchored = isLineAnchored(lineNum);
          const isActiveSearch = activeMatchLine === lineNum;
          const rendered: React.ReactNode = query
            ? highlightSearchInText(line, query, idx, activeMatchLine)
            : precomputed
            ? precomputed[idx]
            : line || "\u00A0";
          return (
            <div
              key={idx}
              data-doc-line={lineNum}
              className={`doc-code-line ${anchored ? "anchored" : ""} ${
                isActiveSearch ? "search-active" : ""
              }`}
            >
              {showLineNumbers && <span className="doc-line-num">{lineNum}</span>}
              <span className="doc-line-text">{rendered}</span>
            </div>
          );
        })}
      </div>
    );
  };

  const renderDocumentBody = () => {
    if (activeTab.loading && !doc) {
      return (
        <div className="doc-status-empty">
          <RefreshCw size={18} className="spin-icon" />
          <span>Loading document…</span>
        </div>
      );
    }
    if (activeTab.error) {
      return (
        <div className="doc-status-empty error">
          <AlertTriangle size={20} />
          <strong>Could not open document</strong>
          <p>{activeTab.error}</p>
          <span className="mono-chip">{activeTab.rawHref}</span>
        </div>
      );
    }
    if (!doc) return null;

    if (doc.kind === "binary") {
      return (
        <div className="doc-status-empty">
          <FileText size={26} />
          <strong>Binary file ({doc.ext || "binary"})</strong>
          <p>
            {doc.name} · {formatBytes(doc.size_bytes)} — preview isn't available for binary files.
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
            <button
              className="btn btn-sm btn-primary"
              onClick={() => void handleOpenExternal("default")}
            >
              <ExternalLink size={12} />
              Open in Default App
            </button>
            <button className="btn btn-sm" onClick={() => void handleOpenExternal("reveal")}>
              <FolderOpen size={12} />
              Reveal in Explorer
            </button>
          </div>
        </div>
      );
    }

    if (doc.kind === "image" && (viewMode === "designed" || doc.ext !== ".svg")) {
      return (
        <div className="doc-image-stage">
          <div className="doc-image-toolbar">
            <span>
              {doc.name} · {formatBytes(doc.size_bytes)}
            </span>
            <button
              className="btn btn-sm"
              onClick={() => setImgActualSize((v) => !v)}
            >
              {imgActualSize ? "Fit to Pane" : "Actual Size (100%)"}
            </button>
          </div>
          <div className="doc-image-frame">
            <img
              src={doc.image_url}
              alt={doc.name}
              className={imgActualSize ? "doc-img-actual" : "doc-img-fit"}
            />
          </div>
        </div>
      );
    }

    // TEXT VIEW (raw text with optional line numbers, wrap, search, #L highlights)
    if (viewMode === "text") {
      return renderLineTable("text");
    }

    // DESIGNED VIEW
    if (doc.kind === "markdown") {
      return (
        <article className="doc-designed-md">
          <MarkdownBody
            text={doc.content}
            baseCwd={doc.parent_dir}
            onOpenFile={onOpenFile}
            headingIdPrefix={headingPrefix}
          />
        </article>
      );
    }

    if (doc.kind === "html") {
      return (
        <div className="doc-html-stage">
          <div className="doc-html-banner">
            <span>Sandboxed HTML Preview (scripts &amp; navigation disabled)</span>
            <button className="btn btn-sm" onClick={() => setViewMode("text")}>
              <FileText size={12} />
              View HTML Source
            </button>
          </div>
          <iframe
            className="doc-html-iframe"
            sandbox=""
            srcDoc={doc.content}
            title={doc.name}
          />
        </div>
      );
    }

    if (doc.kind === "json") {
      return (
        <div className="doc-json-stage">
          {jsonInfo && !jsonInfo.ok && (
            <div className="doc-warn-banner">
              <AlertTriangle size={13} />
              <span>JSON parse warning: {jsonInfo.error} — showing raw content.</span>
            </div>
          )}
          {renderLineTable("json")}
        </div>
      );
    }

    if (doc.kind === "code") {
      return renderLineTable("code");
    }

    // Plain .txt / .log Designed view: comfortable wrapped reading surface
    return (
      <article className="doc-designed-text">
        <pre className="doc-prose-pre">{doc.content}</pre>
      </article>
    );
  };

  return (
    <aside
      ref={paneRef}
      className={`doc-viewer-pane ${draggingResize ? "resizing" : ""}`}
      style={{ width: `${widthPct}%` }}
      aria-label="Side-by-side Document Viewer"
    >
      {/* Draggable left resize splitter */}
      <div
        className="doc-resize-handle"
        onMouseDown={startResize}
        title="Drag to resize document viewer"
      />

      {/* Multi-doc Tabs Bar (shown when 2+ files are open) */}
      {tabs.length > 1 && (
        <div className="doc-tabs-bar">
          <div className="doc-tabs-scroll">
            {tabs.map((t) => {
              const title = t.doc?.name || t.rawHref.split(/[\\/]/).pop() || "Document";
              const isAct = t.id === activeTab.id;
              return (
                <div
                  key={t.id}
                  className={`doc-tab ${isAct ? "active" : ""}`}
                  onClick={() => onSelectTab(t.id)}
                  title={t.doc?.path || t.rawHref}
                >
                  {kindIcon(t.doc?.kind, 12)}
                  <span className="doc-tab-name">{title}</span>
                  <button
                    className="doc-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(t.id);
                    }}
                    title="Close tab"
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            className="btn btn-sm btn-ghost"
            style={{ fontSize: 11, padding: "2px 6px", flexShrink: 0 }}
            onClick={onCloseAll}
            title="Close all open documents"
          >
            Close all
          </button>
        </div>
      )}

      {/* Document Viewer Header */}
      <div className="doc-viewer-header">
        <div className="doc-header-title-col">
          <div className="doc-title-row">
            <span className="doc-kind-icon">{kindIcon(doc?.kind, 15)}</span>
            <span className="doc-filename" title={doc?.path || activeTab.rawHref}>
              {doc?.name || activeTab.rawHref.split(/[\\/]/).pop() || "Document"}
            </span>
            {doc && <span className="badge badge-room">{doc.language}</span>}
            {activeTab.lineStart && (
              <button
                className="tool-pill doc-line-anchor-pill"
                onClick={() => setViewMode("text")}
                title="Jump to anchored line in Text view"
              >
                L{activeTab.lineStart}
                {activeTab.lineEnd && activeTab.lineEnd !== activeTab.lineStart
                  ? `–L${activeTab.lineEnd}`
                  : ""}
              </button>
            )}
          </div>
          <div className="doc-sub-row">
            <button
              className="doc-path-chip"
              onClick={copyDocPath}
              title={`Click to copy full path:\n${doc?.path || activeTab.rawHref}`}
            >
              {copiedPath ? "Copied path!" : doc?.path || activeTab.rawHref}
            </button>
            {doc && (
              <span className="doc-meta-stats">
                {doc.line_count > 0 ? `${doc.line_count.toLocaleString()} lines · ` : ""}
                {formatBytes(doc.size_bytes)}
              </span>
            )}
          </div>
        </div>

        <div className="doc-header-controls">
          {/* View Mode Segmented Switcher: Designed vs Text */}
          {canToggleDesignedText && (
            <div className="doc-mode-toggle" role="tablist" aria-label="Document view mode">
              <button
                role="tab"
                aria-selected={viewMode === "designed"}
                className={`doc-mode-btn ${viewMode === "designed" ? "active" : ""}`}
                onClick={() => setViewMode("designed")}
                title={
                  doc?.kind === "markdown"
                    ? "Designed view (rendered Markdown)"
                    : doc?.kind === "json"
                    ? "Designed view (pretty formatted JSON)"
                    : doc?.kind === "html"
                    ? "Designed view (sandboxed HTML preview)"
                    : doc?.kind === "image"
                    ? "Designed view (image preview)"
                    : "Designed view (formatted / syntax highlighted)"
                }
              >
                <BookOpen size={12} />
                <span>Designed</span>
              </button>
              <button
                role="tab"
                aria-selected={viewMode === "text"}
                className={`doc-mode-btn ${viewMode === "text" ? "active" : ""}`}
                onClick={() => setViewMode("text")}
                title="Raw plain text view with line numbers"
              >
                <FileText size={12} />
                <span>Text</span>
              </button>
            </div>
          )}

          {/* Markdown Outline / TOC */}
          {doc?.kind === "markdown" && headings.length > 0 && (
            <div className="chat-options-anchor" ref={outlineAnchorRef}>
              <button
                className={`btn btn-sm btn-ghost btn-icon ${showOutline ? "active" : ""}`}
                onClick={() => setShowOutline((v) => !v)}
                title={`Document Outline (${headings.length} sections)`}
              >
                <ListTree size={14} />
              </button>
              {showOutline && (
                <div className="doc-outline-popover">
                  <div className="chat-options-header">
                    <span>Outline ({headings.length})</span>
                  </div>
                  <div className="doc-outline-list">
                    {headings.map((h) => (
                      <button
                        key={h.id}
                        className="doc-outline-item"
                        style={{ paddingLeft: 8 + Math.max(0, h.level - 1) * 12 }}
                        onClick={() => scrollToHeading(h.id)}
                        title={h.text}
                      >
                        {h.text}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Find in Document */}
          {doc && doc.kind !== "binary" && doc.kind !== "image" && (
            <button
              className={`btn btn-sm btn-ghost btn-icon ${showFind ? "active" : ""}`}
              onClick={() => {
                setShowFind((v) => !v);
                if (!showFind) {
                  if (doc.kind === "markdown" && viewMode === "designed") {
                    setViewMode("text");
                  }
                  window.setTimeout(() => findInputRef.current?.focus(), 30);
                } else {
                  setFindQuery("");
                }
              }}
              title="Find inside document"
            >
              <Search size={14} />
            </button>
          )}

          {/* Line numbers & Word wrap toggles (for Text / Code / JSON views) */}
          {doc &&
            (viewMode === "text" || doc.kind === "code" || doc.kind === "json") && (
              <>
                <button
                  className={`btn btn-sm btn-ghost btn-icon ${showLineNumbers ? "active" : ""}`}
                  onClick={() => setShowLineNumbers((v) => !v)}
                  title={showLineNumbers ? "Hide line numbers" : "Show line numbers"}
                >
                  <Hash size={13} />
                </button>
                <button
                  className={`btn btn-sm btn-ghost btn-icon ${wordWrap ? "active" : ""}`}
                  onClick={() => setWordWrap((v) => !v)}
                  title={wordWrap ? "Disable word wrap" : "Enable word wrap"}
                >
                  <WrapText size={14} />
                </button>
              </>
            )}

          {doc?.content && (
            <button
              className="btn btn-sm btn-ghost btn-icon"
              onClick={copyDocContent}
              title="Copy full document text"
            >
              {copiedContent ? <Check size={14} /> : <Copy size={14} />}
            </button>
          )}

          <button
            className="btn btn-sm btn-ghost btn-icon"
            onClick={() => onReloadTab(activeTab.id)}
            title="Reload file from disk"
          >
            <RefreshCw size={14} className={activeTab.loading ? "spin-icon" : ""} />
          </button>

          {doc && (
            <>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => void handleOpenExternal("reveal")}
                title="Reveal file in Windows Explorer"
              >
                <FolderOpen size={14} />
              </button>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => void handleOpenExternal("default")}
                title="Open in default OS application"
              >
                <ExternalLink size={14} />
              </button>
            </>
          )}

          <button
            className="btn btn-sm btn-ghost btn-icon"
            onClick={() => onWidthPctChange(isWide ? 46 : 66)}
            title={isWide ? "Restore 50/50 split width" : "Expand document viewer wider"}
          >
            {isWide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>

          <button
            className="btn btn-sm btn-ghost btn-icon"
            onClick={() => onCloseTab(activeTab.id)}
            title="Close document viewer"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* Inline Find Strip */}
      {showFind && (
        <div className="search-bar-strip">
          <Search size={13} style={{ color: "var(--text-muted)" }} />
          <input
            ref={findInputRef}
            className="input"
            style={{ flex: 1, padding: "4px 8px", fontSize: 12.5 }}
            placeholder="Find text in document..."
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                setShowFind(false);
                setFindQuery("");
              }
            }}
          />
          <span
            style={{
              fontSize: 11.5,
              fontFamily: "var(--font-mono)",
              color: "var(--text-muted)",
              minWidth: 58,
              textAlign: "right",
            }}
          >
            {findQuery.trim()
              ? matchingLines.length > 0
                ? `${(activeMatchIdx % matchingLines.length) + 1}/${matchingLines.length} ln`
                : "0 hits"
              : ""}
          </span>
          <button
            className="btn btn-ghost btn-icon"
            disabled={matchingLines.length === 0}
            onClick={() => stepFind(-1)}
            title="Previous match (Shift+Enter)"
          >
            <ChevronUp size={13} />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            disabled={matchingLines.length === 0}
            onClick={() => stepFind(1)}
            title="Next match (Enter)"
          >
            <ChevronDown size={13} />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => {
              setShowFind(false);
              setFindQuery("");
            }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Truncation / External-action Notice Banner */}
      {doc?.truncated && (
        <div className="doc-warn-banner">
          <AlertTriangle size={13} />
          <span>
            Showing first {formatBytes(doc.max_bytes)} of {formatBytes(doc.size_bytes)}.{" "}
            <button
              className="doc-inline-link-btn"
              onClick={() => void handleOpenExternal("default")}
            >
              Open full file in default app
            </button>
          </span>
        </div>
      )}
      {actionMsg && (
        <div className="doc-toast-strip">{actionMsg}</div>
      )}

      {/* Main Scrollable Document Surface */}
      <div className="doc-viewer-body" ref={bodyScrollRef}>
        {renderDocumentBody()}
      </div>
    </aside>
  );
}
