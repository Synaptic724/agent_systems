#!/usr/bin/env python3
"""Safe read-only local document inspection helpers for SynapticCommand.

Pure, explicit path parsing, secret-path denial, allowed-root authorization,
and bounded text/image classification for the side-by-side Document Viewer.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
import re
from typing import Any, Optional
from urllib.parse import quote, unquote, urlparse

MAX_DOC_READ_BYTES = 1024 * 1024  # 1 MiB safety cap for inline text view

TEXT_DOC_EXTS: frozenset[str] = frozenset(
    {".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc", ".log", ".csv", ".tsv", ".diff", ".patch"}
)
CONFIG_DATA_EXTS: frozenset[str] = frozenset(
    {".json", ".jsonl", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".xml", ".properties"}
)
CODE_EXTS: frozenset[str] = frozenset(
    {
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
    }
)
IMAGE_EXTS: frozenset[str] = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"})
MARKDOWN_EXTS: frozenset[str] = frozenset({".md", ".mdx", ".markdown"})
HTML_EXTS: frozenset[str] = frozenset({".html", ".htm"})

VIEWABLE_TEXT_EXTS: frozenset[str] = TEXT_DOC_EXTS | CONFIG_DATA_EXTS | CODE_EXTS
VIEWABLE_EXTS: frozenset[str] = VIEWABLE_TEXT_EXTS | IMAGE_EXTS
VIEWABLE_FILENAMES: frozenset[str] = frozenset(
    {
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
    }
)

LANGUAGE_BY_EXT: dict[str, str] = {
    ".py": "python",
    ".pyi": "python",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "jsx",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".json": "json",
    ".jsonl": "jsonl",
    ".jsonc": "jsonc",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".ini": "ini",
    ".cfg": "ini",
    ".conf": "conf",
    ".properties": "properties",
    ".css": "css",
    ".scss": "scss",
    ".less": "less",
    ".html": "html",
    ".htm": "html",
    ".xml": "xml",
    ".svg": "svg",
    ".sql": "sql",
    ".ps1": "powershell",
    ".psm1": "powershell",
    ".psd1": "powershell",
    ".cmd": "batch",
    ".bat": "batch",
    ".sh": "bash",
    ".bash": "bash",
    ".zsh": "bash",
    ".md": "markdown",
    ".mdx": "markdown",
    ".markdown": "markdown",
    ".rst": "rst",
    ".adoc": "asciidoc",
    ".diff": "diff",
    ".patch": "diff",
    ".rs": "rust",
    ".go": "go",
    ".java": "java",
    ".kt": "kotlin",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".rb": "ruby",
    ".php": "php",
    ".proto": "protobuf",
    ".graphql": "graphql",
    ".gql": "graphql",
    ".tf": "hcl",
    ".hcl": "hcl",
    ".cmake": "cmake",
    ".csv": "csv",
    ".tsv": "tsv",
    ".txt": "text",
    ".log": "log",
}

LANGUAGE_BY_NAME: dict[str, str] = {
    "dockerfile": "dockerfile",
    "makefile": "makefile",
    "procfile": "procfile",
    "justfile": "justfile",
    "license": "text",
    "readme": "text",
    "changelog": "text",
    "contributing": "text",
    ".gitignore": "gitignore",
    ".gitattributes": "gitattributes",
    ".dockerignore": "dockerignore",
    ".editorconfig": "ini",
    ".prettierrc": "json",
    ".eslintrc": "json",
    ".env.example": "ini",
    ".env.sample": "ini",
    ".env.template": "ini",
    ".env.dist": "ini",
}

BLOCKED_FILENAMES: frozenset[str] = frozenset(
    {
        ".env",
        "auth.json",
        ".credentials.json",
        "credentials.json",
        "secrets.json",
        "secret.json",
        "token.json",
        "tokens.json",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "id_dsa",
        ".npmrc",
        ".pypirc",
        ".netrc",
        "_netrc",
        ".pgpass",
        "pgpass.conf",
        "master.key",
        "credentials.yml.enc",
        "cookies",
        "login data",
        "web data",
    }
)

SAFE_ENV_TEMPLATES: frozenset[str] = frozenset(
    {".env.example", ".env.sample", ".env.template", ".env.dist"}
)

BLOCKED_SUFFIXES: frozenset[str] = frozenset(
    {".pem", ".key", ".pfx", ".p12", ".jks", ".keystore", ".kdbx"}
)

SENSITIVE_DIR_PARTS: tuple[tuple[str, ...], ...] = (
    (".ssh",),
    (".aws",),
    (".gnupg",),
    (".azure",),
    (".kube",),
    ("appdata", "local", "google", "chrome"),
    ("appdata", "local", "microsoft", "edge"),
    ("appdata", "roaming", "mozilla", "firefox"),
)

_LINE_HASH_RE = re.compile(r"^L(\d+)(?:-L?(\d+))?$", re.IGNORECASE)
_LINE_COLON_RE = re.compile(r"^(.*?):(\d+)(?:-(\d+))?$")
_WIN_LEADING_SLASH_DRIVE_RE = re.compile(r"^/[A-Za-z]:[\\/]")
_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")
_NON_FILE_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")


class FileViewerError(Exception):
    """Base error raised when resolving or reading a local document fails."""

    status_code: int = 400


class FileViewerBadRequestError(FileViewerError):
    """Raised when a file reference is malformed or points to a non-file."""

    status_code: int = 400


class FileViewerAccessError(FileViewerError):
    """Raised when a file path is blocked by secret rules or allowed roots."""

    status_code: int = 403


class FileViewerNotFoundError(FileViewerError):
    """Raised when an authorized local file path does not exist."""

    status_code: int = 404


class FileViewerUnsupportedTypeError(FileViewerError):
    """Raised when a file's extension/name is outside the viewable file-type set."""

    status_code: int = 415


def is_viewable_file(target: Path) -> bool:
    """Return ``True`` iff ``target`` matches the allowed viewable file-type set.

    Pure filename/suffix check; performs no I/O.
    """
    return target.name.lower() in VIEWABLE_FILENAMES or target.suffix.lower() in VIEWABLE_EXTS


@dataclass(frozen=True)
class ParsedFileRef:
    """Normalized file path string plus optional 1-indexed line anchor range."""

    path_str: str
    is_absolute: bool
    line_start: Optional[int]
    line_end: Optional[int]


def parse_file_reference(raw_ref: str) -> ParsedFileRef:
    """Parse a ``file:///`` URI, Windows path, or relative path with optional line anchor.

    Does not access the filesystem or mutate external state.

    Parameters
    ----------
    raw_ref:
        Raw link target such as ``file:///C:/repo/README.md#L10-L25``,
        ``docs/python-rules.md``, or ``scripts/nats/ui_server.py:42``.

    Returns
    -------
    ParsedFileRef
        Parsed path string, absoluteness flag, and optional ``line_start`` /
        ``line_end`` (1-indexed, inclusive).

    Raises
    ------
    FileViewerBadRequestError
        If ``raw_ref`` is empty, uses a non-file URI scheme, contains null
        bytes, or targets a remote UNC or Windows device path.
    """
    cleaned = raw_ref.strip()
    if not cleaned:
        raise FileViewerBadRequestError("File path is empty.")
    if "\x00" in cleaned:
        raise FileViewerBadRequestError("File path contains invalid null byte.")

    line_start: Optional[int] = None
    line_end: Optional[int] = None
    lower = cleaned.lower()

    if lower.startswith("file://"):
        parsed = urlparse(cleaned)
        if parsed.netloc and parsed.netloc.lower() not in ("localhost", "127.0.0.1"):
            raise FileViewerBadRequestError("Remote network (UNC) file URIs are not permitted.")
        path_str = unquote(parsed.path or "")
        if _WIN_LEADING_SLASH_DRIVE_RE.match(path_str):
            path_str = path_str[1:]
        fragment = unquote(parsed.fragment or "").strip()
        if fragment:
            m_hash = _LINE_HASH_RE.match(fragment)
            if m_hash:
                line_start = int(m_hash.group(1))
                line_end = int(m_hash.group(2)) if m_hash.group(2) else line_start
    else:
        if _NON_FILE_SCHEME_RE.match(cleaned) or lower.startswith(("mailto:", "javascript:", "data:")):
            raise FileViewerBadRequestError("Only local file paths or file:/// URIs can be opened.")
        fragment = ""
        if "#" in cleaned:
            cleaned, fragment = cleaned.split("#", 1)
            m_hash = _LINE_HASH_RE.match(unquote(fragment).strip())
            if m_hash:
                line_start = int(m_hash.group(1))
                line_end = int(m_hash.group(2)) if m_hash.group(2) else line_start
        path_str = unquote(cleaned.strip())
        if line_start is None:
            m_colon = _LINE_COLON_RE.match(path_str)
            # Avoid misinterpreting drive prefix like C:\foo as :line
            if m_colon and m_colon.group(1) and not re.fullmatch(r"[A-Za-z]", m_colon.group(1)):
                path_str = m_colon.group(1)
                line_start = int(m_colon.group(2))
                line_end = int(m_colon.group(3)) if m_colon.group(3) else line_start

    path_str = path_str.strip()
    if not path_str:
        raise FileViewerBadRequestError("File path is empty after parsing URI.")
    if path_str.startswith(("\\\\", "//")):
        raise FileViewerBadRequestError("UNC and Windows device paths are not permitted.")

    if line_start is not None and line_end is not None and line_end < line_start:
        line_start, line_end = line_end, line_start

    is_abs = bool(_WIN_DRIVE_RE.match(path_str)) or path_str.startswith("/")
    return ParsedFileRef(
        path_str=path_str,
        is_absolute=is_abs,
        line_start=line_start,
        line_end=line_end,
    )


def check_secret_path(target: Path) -> Optional[str]:
    """Return a non-secret denial reason if ``target`` matches a protected secret path.

    Pure path inspection; does not read file contents or perform I/O.
    """
    name_lower = target.name.lower()
    suffix_lower = target.suffix.lower()
    parts_lower = tuple(p.lower() for p in target.parts)

    if name_lower in BLOCKED_FILENAMES:
        return f"Access denied: '{target.name}' is protected as a credential/secret file."
    if name_lower.startswith(".env.") and name_lower not in SAFE_ENV_TEMPLATES:
        return f"Access denied: '{target.name}' is protected as an environment secret file."
    if suffix_lower in BLOCKED_SUFFIXES:
        return f"Access denied: '{suffix_lower}' private key/certificate files cannot be opened."
    if name_lower == "service.json" and any(p == "opencode" for p in parts_lower):
        return "Access denied: OpenCode service.json contains credentials and cannot be opened."

    for seq in SENSITIVE_DIR_PARTS:
        seq_len = len(seq)
        for i in range(0, len(parts_lower) - seq_len + 1):
            if parts_lower[i : i + seq_len] == seq:
                return "Access denied: sensitive system/credential directory cannot be opened."

    return None


def resolve_and_authorize_file(
    raw_ref: str,
    *,
    allowed_roots: Sequence[Path],
    base_cwd: str = "",
    default_root: Optional[Path] = None,
    require_viewable: bool = False,
) -> tuple[Path, Optional[int], Optional[int]]:
    """Resolve ``raw_ref`` to a real file and enforce secret + allowed-root guards.

    Parameters
    ----------
    raw_ref:
        Raw file URI or local path string.
    allowed_roots:
        Permitted directory roots. The resolved file must reside inside at least
        one of these roots.
    base_cwd:
        Optional working directory (e.g., active chat session cwd or current
        document parent directory) used first when resolving relative paths.
    default_root:
        Optional fallback directory (e.g., repository root) used when resolving
        relative paths not found under ``base_cwd``.
    require_viewable:
        When ``True``, reject files whose extension/name is not in
        ``VIEWABLE_EXTS`` or ``VIEWABLE_FILENAMES`` with HTTP 415 before any
        file bytes are read.

    Returns
    -------
    tuple[Path, Optional[int], Optional[int]]
        Authorized resolved file path plus optional ``(line_start, line_end)``.

    Raises
    ------
    FileViewerBadRequestError
        If ``raw_ref`` is malformed or resolves to a directory.
    FileViewerAccessError
        If the resolved path is blocked as a secret or outside ``allowed_roots``.
    FileViewerNotFoundError
        If the resolved authorized path does not exist on disk.
    FileViewerUnsupportedTypeError
        If ``require_viewable`` is ``True`` and the file type is not in the
        allowlisted viewer set.
    """
    parsed = parse_file_reference(raw_ref)
    resolved_roots = [r.resolve() for r in allowed_roots]

    candidates: list[Path] = []
    if parsed.is_absolute:
        candidates.append(Path(parsed.path_str).resolve())
    else:
        if base_cwd.strip():
            candidates.append((Path(base_cwd.strip()) / parsed.path_str).resolve())
        if default_root is not None:
            fallback = (default_root / parsed.path_str).resolve()
            if fallback not in candidates:
                candidates.append(fallback)
        if not candidates:
            raise FileViewerBadRequestError("Cannot resolve relative path without a base directory.")

    # Prefer the first existing candidate; otherwise validate the primary candidate.
    target = candidates[0]
    for cand in candidates:
        if cand.exists():
            target = cand
            break

    secret_reason = check_secret_path(target)
    if secret_reason:
        raise FileViewerAccessError(secret_reason)

    if not any(target.is_relative_to(root) for root in resolved_roots):
        raise FileViewerAccessError(
            "Access denied: file path is outside allowed SynapticCommand workspace roots."
        )

    if not target.exists():
        raise FileViewerNotFoundError(f"File not found: {target}")
    if not target.is_file():
        raise FileViewerBadRequestError(f"Path is not a regular file: {target}")

    if require_viewable and not is_viewable_file(target):
        ext_label = target.suffix.lower() or "(no extension)"
        raise FileViewerUnsupportedTypeError(
            f"File type '{ext_label}' is not in the supported viewer file-type set."
        )

    return target, parsed.line_start, parsed.line_end


def classify_file(target: Path) -> tuple[str, str]:
    """Return ``(kind, language)`` for ``target`` based on filename and suffix.

    Pure helper; performs no I/O.
    """
    ext = target.suffix.lower()
    name_lower = target.name.lower()

    if ext in IMAGE_EXTS:
        return "image", "svg" if ext == ".svg" else ext.lstrip(".")
    if ext in MARKDOWN_EXTS:
        return "markdown", "markdown"
    if ext == ".json":
        return "json", "json"
    if ext in HTML_EXTS:
        return "html", "html"
    if ext in LANGUAGE_BY_EXT:
        lang = LANGUAGE_BY_EXT[ext]
        kind = "text" if lang in ("text", "log", "csv", "tsv") else "code"
        return kind, lang
    if name_lower in LANGUAGE_BY_NAME:
        lang = LANGUAGE_BY_NAME[name_lower]
        kind = "text" if lang in ("text",) else "code"
        return kind, lang
    return "text", "text"


def read_document_payload(
    target: Path,
    *,
    line_start: Optional[int] = None,
    line_end: Optional[int] = None,
    max_bytes: int = MAX_DOC_READ_BYTES,
) -> dict[str, Any]:
    """Read bounded content and metadata from an already-authorized file.

    Preserves explicit ``truncated`` and ``kind == "binary"`` indicators rather
    than returning silent empty success. Does not mutate the file.

    Parameters
    ----------
    target:
        Authorized, existing regular file path.
    line_start:
        Optional 1-indexed start line from URI anchor.
    line_end:
        Optional 1-indexed end line from URI anchor.
    max_bytes:
        Maximum UTF-8 payload bytes to read inline (defaults to 1 MiB).

    Returns
    -------
    dict[str, Any]
        JSON-serializable document metadata and content payload.
    """
    stat = target.stat()
    size_bytes = int(stat.st_size)
    modified_at = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
    kind, language = classify_file(target)
    ext = target.suffix.lower()
    raw_url = f"/api/files/raw?path={quote(str(target), safe='')}" if kind == "image" else ""

    content = ""
    truncated = False
    line_count = 0

    if kind != "image" or ext == ".svg":
        with target.open("rb") as fh:
            blob = fh.read(max_bytes + 1)
        if len(blob) > max_bytes:
            truncated = True
            blob = blob[:max_bytes]
        if kind != "image" and b"\x00" in blob[:8192]:
            kind = "binary"
            language = "binary"
        else:
            content = blob.decode("utf-8-sig", errors="replace")
            line_count = content.count("\n") + (1 if content else 0)

    return {
        "ok": True,
        "path": str(target),
        "parent_dir": str(target.parent),
        "name": target.name,
        "ext": ext,
        "kind": kind,
        "language": language,
        "size_bytes": size_bytes,
        "modified_at": modified_at,
        "line_count": line_count,
        "truncated": truncated,
        "max_bytes": max_bytes,
        "content": content,
        "image_url": raw_url,
        "line_start": line_start,
        "line_end": line_end,
    }
