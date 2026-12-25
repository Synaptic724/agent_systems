#!/usr/bin/env python3
"""Deterministic unit tests for scripts/nats/file_viewer.py."""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "nats"))

import file_viewer  # noqa: E402


class TestFileViewer(unittest.TestCase):
    """Verify URI parsing, secret blocking, root scoping, and bounded reads."""

    def test_parse_windows_file_uri_with_line_range(self) -> None:
        ref = file_viewer.parse_file_reference(
            "file:///C:/Users/Mark/Desktop/MyRepos/agent_systems/ui/src/App.tsx#L10-L25"
        )
        self.assertTrue(ref.is_absolute)
        self.assertEqual(ref.path_str, "C:/Users/Mark/Desktop/MyRepos/agent_systems/ui/src/App.tsx")
        self.assertEqual(ref.line_start, 10)
        self.assertEqual(ref.line_end, 25)

    def test_parse_encoded_uri_and_reversed_lines(self) -> None:
        ref = file_viewer.parse_file_reference("file:///c%3A/Users/Mark/My%20Doc.md#L30-L12")
        self.assertTrue(ref.is_absolute)
        self.assertEqual(ref.path_str, "c:/Users/Mark/My Doc.md")
        self.assertEqual(ref.line_start, 12)
        self.assertEqual(ref.line_end, 30)

    def test_parse_relative_path_with_colon_line(self) -> None:
        ref = file_viewer.parse_file_reference("scripts/nats/ui_server.py:491")
        self.assertFalse(ref.is_absolute)
        self.assertEqual(ref.path_str, "scripts/nats/ui_server.py")
        self.assertEqual(ref.line_start, 491)
        self.assertEqual(ref.line_end, 491)

    def test_rejects_http_unc_and_device_paths(self) -> None:
        for bad in (
            "",
            "https://example.com/foo.md",
            "file://fileserver/share/secret.txt",
            "\\\\fileserver\\share\\doc.md",
            "\\\\.\\PhysicalDrive0",
            "docs/bad\x00name.md",
        ):
            with self.assertRaises(file_viewer.FileViewerBadRequestError, msg=bad):
                file_viewer.parse_file_reference(bad)

    def test_blocks_secrets_even_inside_allowed_root(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            secret_files = [
                root / ".env",
                root / ".env.local",
                root / "auth.json",
                root / ".credentials.json",
                root / "priv.pem",
                root / "opencode" / "service.json",
                root / ".ssh" / "config",
            ]
            for sf in secret_files:
                sf.parent.mkdir(parents=True, exist_ok=True)
                sf.write_text("SECRET=1", encoding="utf-8")
                with self.assertRaises(file_viewer.FileViewerAccessError, msg=str(sf)):
                    file_viewer.resolve_and_authorize_file(str(sf), allowed_roots=[root])

            # Safe template .env.example should be allowed
            safe_env = root / ".env.example"
            safe_env.write_text("PORT=8765\n", encoding="utf-8")
            resolved, _, _ = file_viewer.resolve_and_authorize_file(
                str(safe_env), allowed_roots=[root]
            )
            self.assertEqual(resolved, safe_env.resolve())

    def test_blocks_path_traversal_outside_allowed_roots(self) -> None:
        with tempfile.TemporaryDirectory() as td1, tempfile.TemporaryDirectory() as td2:
            allowed = Path(td1)
            outside = Path(td2) / "outside.md"
            outside.write_text("# Nope", encoding="utf-8")

            with self.assertRaises(file_viewer.FileViewerAccessError):
                file_viewer.resolve_and_authorize_file(str(outside), allowed_roots=[allowed])

            traversal = str(allowed / ".." / Path(td2).name / "outside.md")
            with self.assertRaises(file_viewer.FileViewerAccessError):
                file_viewer.resolve_and_authorize_file(traversal, allowed_roots=[allowed])

    def test_relative_resolution_prefers_base_cwd_then_default_root(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            sub = root / "docs" / "architecture"
            sub.mkdir(parents=True)
            rules = root / "docs" / "python-rules.md"
            rules.write_text("# Rules\n", encoding="utf-8")

            resolved, ls, le = file_viewer.resolve_and_authorize_file(
                "../python-rules.md#L1-L2",
                allowed_roots=[root],
                base_cwd=str(sub),
                default_root=root,
            )
            self.assertEqual(resolved, rules.resolve())
            self.assertEqual((ls, le), (1, 2))

    def test_read_markdown_truncation_binary_and_svg(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            md = root / "notes.md"
            md.write_text("# Title\nLine 2\n", encoding="utf-8")
            payload = file_viewer.read_document_payload(md, line_start=2, line_end=2)
            self.assertEqual(payload["kind"], "markdown")
            self.assertEqual(payload["language"], "markdown")
            self.assertFalse(payload["truncated"])
            self.assertEqual(payload["line_count"], 3)
            self.assertEqual(payload["line_start"], 2)

            big = root / "big.txt"
            big.write_text("a" * 200, encoding="utf-8")
            big_payload = file_viewer.read_document_payload(big, max_bytes=50)
            self.assertTrue(big_payload["truncated"])
            self.assertEqual(len(big_payload["content"]), 50)
            self.assertEqual(big_payload["size_bytes"], 200)

            bin_file = root / "blob.txt"
            bin_file.write_bytes(b"\x89PNG\x00\x00\x00binary")
            bin_payload = file_viewer.read_document_payload(bin_file)
            self.assertEqual(bin_payload["kind"], "binary")
            self.assertEqual(bin_payload["content"], "")

            svg = root / "diagram.svg"
            svg.write_text("<svg></svg>", encoding="utf-8")
            svg_payload = file_viewer.read_document_payload(svg)
            self.assertEqual(svg_payload["kind"], "image")
            self.assertEqual(svg_payload["content"], "<svg></svg>")
            self.assertIn("/api/files/raw?path=", svg_payload["image_url"])

    def test_require_viewable_enforces_file_type_set(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for allowed_name in ("README.md", "script.py", "config.json", "Dockerfile", ".env.example"):
                p = root / allowed_name
                p.write_text("ok\n", encoding="utf-8")
                resolved, _, _ = file_viewer.resolve_and_authorize_file(
                    str(p),
                    allowed_roots=[root],
                    require_viewable=True,
                )
                self.assertEqual(resolved, p.resolve())

            for blocked_name in ("archive.zip", "report.pdf", "installer.exe", "blob.dat", "sheet.xlsx"):
                p = root / blocked_name
                p.write_bytes(b"data")
                with self.assertRaises(file_viewer.FileViewerUnsupportedTypeError, msg=blocked_name):
                    file_viewer.resolve_and_authorize_file(
                        str(p),
                        allowed_roots=[root],
                        require_viewable=True,
                    )


if __name__ == "__main__":
    unittest.main()
