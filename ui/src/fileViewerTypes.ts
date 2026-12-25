/**
 * Explicit Set-based allowlist of file types eligible to open inside
 * SynapticCommand's side-by-side Document Viewer.
 *
 * Mirrors scripts/nats/file_viewer.py (VIEWABLE_EXTS / VIEWABLE_FILENAMES).
 */

export const VIEWABLE_TEXT_EXTS: ReadonlySet<string> = new Set([
  // Docs & plain text
  ".md",
  ".mdx",
  ".markdown",
  ".txt",
  ".rst",
  ".adoc",
  ".log",
  ".csv",
  ".tsv",
  ".diff",
  ".patch",
  // Config & structured text
  ".json",
  ".jsonl",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".xml",
  ".properties",
  // Source code & scripts
  ".py",
  ".pyi",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".sql",
  ".ps1",
  ".psm1",
  ".psd1",
  ".cmd",
  ".bat",
  ".sh",
  ".bash",
  ".zsh",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".proto",
  ".graphql",
  ".gql",
  ".tf",
  ".hcl",
  ".cmake",
]);

export const VIEWABLE_IMAGE_EXTS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
]);

export const VIEWABLE_FILE_EXTS: ReadonlySet<string> = new Set([
  ...VIEWABLE_TEXT_EXTS,
  ...VIEWABLE_IMAGE_EXTS,
]);

export const VIEWABLE_FILENAMES: ReadonlySet<string> = new Set([
  "readme",
  "license",
  "changelog",
  "contributing",
  "dockerfile",
  "makefile",
  "procfile",
  "justfile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".dockerignore",
  ".prettierrc",
  ".eslintrc",
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

export function isViewableFileHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return false;
  if (/^(https?|mailto|tel|conversation|javascript|vbscript|data):/i.test(trimmed)) {
    return false;
  }

  let pathPart = trimmed;
  if (/^file:\/\//i.test(pathPart)) {
    pathPart = pathPart.replace(/^file:\/\/(?:localhost|127\.0\.0\.1)?/i, "");
  }
  // Strip #L10-L25 fragment, ?query, and trailing :line or :line-line suffix
  pathPart = pathPart.split("#")[0].split("?")[0];
  pathPart = pathPart.replace(/:\d+(?:-\d+)?$/, "");
  try {
    pathPart = decodeURIComponent(pathPart);
  } catch {
    // keep raw string if percent-encoding is malformed
  }
  pathPart = pathPart.replace(/\\/g, "/").replace(/\/+$/, "");

  const baseName = (pathPart.split("/").pop() || "").toLowerCase();
  if (!baseName) return false;
  if (VIEWABLE_FILENAMES.has(baseName)) return true;

  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  const ext = baseName.slice(dotIdx);
  return VIEWABLE_FILE_EXTS.has(ext);
}
