import React, { useState } from "react";
import { Check, Copy, FileText } from "lucide-react";
import { useFileViewer } from "../fileViewerContext";
import { isViewableFileHref } from "../fileViewerTypes";

interface Props {
  text: string;
  baseCwd?: string;
  onOpenFile?: (href: string, baseCwd?: string) => void;
  headingIdPrefix?: string;
}

export interface MarkdownHeadingItem {
  level: number;
  text: string;
  id: string;
}

function slugifyHeading(raw: string, idx: number): string {
  const clean = raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${clean || "section"}-${idx}`;
}

export function extractMarkdownHeadings(
  text: string,
  headingIdPrefix = "doc-h"
): MarkdownHeadingItem[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: MarkdownHeadingItem[] = [];
  let inFence = false;
  let closeFenceRe: RegExp | null = null;
  let idx = 0;

  for (const line of lines) {
    if (!inFence) {
      const fence = line.match(/^(`{3,}|~{3,})/);
      if (fence) {
        inFence = true;
        closeFenceRe = new RegExp(`^${fence[1][0]}{${fence[1].length},}\\s*$`);
        continue;
      }
    } else if (closeFenceRe && closeFenceRe.test(line)) {
      inFence = false;
      closeFenceRe = null;
      continue;
    } else {
      continue;
    }
    const m = line.match(/^(#{1,6})\s+(.+)$/);
    if (m) {
      const cleanLabel = m[2]
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[*_~]/g, "")
        .trim();
      out.push({
        level: m[1].length,
        text: cleanLabel,
        id: `${headingIdPrefix}-${slugifyHeading(m[2], idx++)}`,
      });
    }
  }
  return out;
}

function isExternalWebUrl(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

function isDangerousHref(href: string): boolean {
  return /^(javascript|vbscript|data):/i.test(href.trim());
}

function isViewableLocalLink(href: string): boolean {
  return isViewableFileHref(href);
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard?.writeText(code).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{lang || "code"}</span>
        <button className="md-code-copy" onClick={handleCopy} type="button">
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderLinkLabel(label: string): React.ReactNode {
  if (label.startsWith("`") && label.endsWith("`") && label.length >= 2) {
    return <code className="md-inline-code">{label.slice(1, -1)}</code>;
  }
  return label;
}

const INLINE_SYNTAX_HINT_RE = /[`<[*~]|https?:\/\/|file:\/\/\//i;

function renderInline(
  line: string,
  keyPrefix: string,
  openFile?: (href: string, baseCwd?: string) => void,
  baseCwd?: string
): React.ReactNode[] {
  // O(1) fast-path: plain prose lines without any Markdown or URL tokens skip the multi-group regex loop
  if (!INLINE_SYNTAX_HINT_RE.test(line)) {
    return [line];
  }
  const nodes: React.ReactNode[] = [];
  // Matches: `code`, <br/>, [label](href), **bold**, *italic*, ~~strike~~, bare https:// or file:/// URLs
  const tokenRe =
    /(`[^`\n]+`)|(<br\s*\/?>)|(\[([^\]\n]+)\]\(([^)\n]+)\))|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(~~[^~\n]+~~)|(https?:\/\/[^\s<)]+|file:\/\/\/[^\s<)]+)/gi;

  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let part = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const key = `${keyPrefix}-${part++}`;
    if (match[1]) {
      nodes.push(
        <code className="md-inline-code" key={key}>
          {match[1].slice(1, -1)}
        </code>
      );
    } else if (match[2]) {
      nodes.push(<br key={key} />);
    } else if (match[3]) {
      const label = match[4];
      const href = match[5].trim();
      if (isDangerousHref(href)) {
        nodes.push(<span key={key}>{label}</span>);
      } else if (openFile && isViewableLocalLink(href)) {
        nodes.push(
          <a
            className="md-link md-file-link"
            key={key}
            href={href}
            title={`Open in side viewer: ${href}`}
            onClick={(e) => {
              e.preventDefault();
              openFile(href, baseCwd);
            }}
          >
            <FileText size={11} className="md-file-link-icon" />
            <span>{renderLinkLabel(label)}</span>
          </a>
        );
      } else if (isExternalWebUrl(href)) {
        nodes.push(
          <a className="md-link" key={key} href={href} target="_blank" rel="noreferrer">
            {renderLinkLabel(label)}
          </a>
        );
      } else if (/^file:\/\//i.test(href)) {
        nodes.push(
          <span
            className="md-inline-code"
            key={key}
            title={`Not in supported side-viewer file-type set: ${href}`}
          >
            {renderLinkLabel(label)}
          </span>
        );
      } else {
        nodes.push(
          <a className="md-link" key={key} href={href}>
            {renderLinkLabel(label)}
          </a>
        );
      }
    } else if (match[6]) {
      nodes.push(
        <strong key={key}>
          {renderInline(match[6].slice(2, -2), `${key}-b`, openFile, baseCwd)}
        </strong>
      );
    } else if (match[7]) {
      nodes.push(
        <em key={key}>
          {renderInline(match[7].slice(1, -1), `${key}-i`, openFile, baseCwd)}
        </em>
      );
    } else if (match[8]) {
      nodes.push(<del key={key}>{match[8].slice(2, -2)}</del>);
    } else if (match[9]) {
      const rawUrl = match[9];
      if (openFile && rawUrl.toLowerCase().startsWith("file:///") && isViewableLocalLink(rawUrl)) {
        nodes.push(
          <a
            className="md-link md-file-link"
            key={key}
            href={rawUrl}
            title={`Open in side viewer: ${rawUrl}`}
            onClick={(e) => {
              e.preventDefault();
              openFile(rawUrl, baseCwd);
            }}
          >
            <FileText size={11} className="md-file-link-icon" />
            <span>{rawUrl}</span>
          </a>
        );
      } else if (rawUrl.toLowerCase().startsWith("file:///")) {
        nodes.push(
          <span
            className="md-inline-code"
            key={key}
            title={`Not in supported side-viewer file-type set: ${rawUrl}`}
          >
            {rawUrl}
          </span>
        );
      } else {
        nodes.push(
          <a className="md-link" key={key} href={rawUrl} target="_blank" rel="noreferrer">
            {rawUrl}
          </a>
        );
      }
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes;
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "");
  const withoutTrailing =
    trimmed.endsWith("|") && !trimmed.endsWith("\\|") ? trimmed.slice(0, -1) : trimmed;
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < withoutTrailing.length; i++) {
    if (withoutTrailing[i] === "\\" && withoutTrailing[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (withoutTrailing[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += withoutTrailing[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
}

export const MarkdownBody = React.memo(function MarkdownBody({
  text,
  baseCwd,
  onOpenFile,
  headingIdPrefix,
}: Props) {
  const ctx = useFileViewer();
  const handleOpenFile = onOpenFile || ctx?.openFile;

  if (!text) return null;

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;
  let headingIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const marker = fence[1][0];
      const markerLen = fence[1].length;
      const lang = fence[2].trim().split(/\s+/)[0] || "";
      const codeLines: string[] = [];
      const closeRe = new RegExp(`^${marker}{${markerLen},}\\s*$`);
      i++;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push(<CodeBlock key={`b-${blockKey++}`} lang={lang} code={codeLines.join("\n")} />);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push(<hr className="md-hr" key={`b-${blockKey++}`} />);
      i++;
      continue;
    }

    // Heading (h1-h6; requires non-whitespace content so mid-stream "### " never stalls)
    const heading = line.match(/^(#{1,6})\s+(\S.*)$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2], `h-${blockKey}`, handleOpenFile, baseCwd);
      const k = `b-${blockKey++}`;
      const id = headingIdPrefix
        ? `${headingIdPrefix}-${slugifyHeading(heading[2], headingIdx++)}`
        : undefined;
      if (level === 1) blocks.push(<h1 id={id} className="md-h1" key={k}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 id={id} className="md-h2" key={k}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 id={id} className="md-h3" key={k}>{content}</h3>);
      else if (level === 4) blocks.push(<h4 id={id} className="md-h4" key={k}>{content}</h4>);
      else blocks.push(<h5 id={id} className="md-h4" key={k}>{content}</h5>);
      i++;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <div className="md-table-wrap" key={k}>
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, `${k}-th-${ci}`, handleOpenFile, baseCwd)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>
                      {renderInline(r[ci] || "", `${k}-td-${ri}-${ci}`, handleOpenFile, baseCwd)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <blockquote className="md-quote" key={k}>
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, `${k}-q-${qi}`, handleOpenFile, baseCwd)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list (supports indentation & GFM task list checkboxes)
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: Array<{ text: string; indent: number; task?: boolean }> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const raw = lines[i];
        const indentMatch = raw.match(/^(\s*)/);
        const indent = Math.min(3, Math.floor((indentMatch?.[1].length || 0) / 2));
        let body = raw.replace(/^\s*[-*+]\s+/, "");
        let task: boolean | undefined;
        const taskMatch = body.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskMatch) {
          task = taskMatch[1].toLowerCase() === "x";
          body = taskMatch[2];
        }
        items.push({ text: body, indent, task });
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <ul className="md-list" key={k}>
          {items.map((it, li) => (
            <li
              key={li}
              className={it.task !== undefined ? "md-task-item" : undefined}
              style={it.indent > 0 ? { marginLeft: it.indent * 16 } : undefined}
            >
              {it.task !== undefined && (
                <input
                  type="checkbox"
                  checked={it.task}
                  readOnly
                  className="md-task-checkbox"
                  tabIndex={-1}
                />
              )}
              <span>{renderInline(it.text, `${k}-ul-${li}`, handleOpenFile, baseCwd)}</span>
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list (preserves explicit start number when split by nested bullets)
    if (/^\s*\d+\.\s+/.test(line)) {
      const startMatch = line.match(/^\s*(\d+)\.\s+/);
      const startNum = startMatch ? Number(startMatch[1]) : 1;
      const items: Array<{ text: string; indent: number }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const raw = lines[i];
        const indentMatch = raw.match(/^(\s*)/);
        const indent = Math.min(3, Math.floor((indentMatch?.[1].length || 0) / 2));
        items.push({ text: raw.replace(/^\s*\d+\.\s+/, ""), indent });
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <ol className="md-list" start={startNum !== 1 ? startNum : undefined} key={k}>
          {items.map((it, li) => (
            <li key={li} style={it.indent > 0 ? { marginLeft: it.indent * 16 } : undefined}>
              {renderInline(it.text, `${k}-ol-${li}`, handleOpenFile, baseCwd)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph (group consecutive plain lines; guaranteed to advance i >= 1)
    const paraLines: string[] = [];
    const startIdx = i;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(`{3,}|~{3,})/.test(lines[i]) &&
      !/^(#{1,6})\s+\S/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith(">") &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (i === startIdx) {
      paraLines.push(lines[i]);
      i++;
    }
    const k = `b-${blockKey++}`;
    blocks.push(
      <p className="md-p" key={k}>
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `${k}-p-${pi}`, handleOpenFile, baseCwd)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className="md-root">{blocks}</div>;
});
