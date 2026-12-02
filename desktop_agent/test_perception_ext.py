import os
import platform
import tempfile
import time
import unittest
from pathlib import Path

from desktop_agent.registry import TOOLS, ToolError, load_all

load_all()


class FileExtTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_kind_classification(self):
        from desktop_agent.tools_files_ext import kind_of

        self.assertEqual(kind_of(Path("a.PNG")), "image")
        self.assertEqual(kind_of(Path("setup.msi")), "executable")
        self.assertEqual(kind_of(Path("notes.md")), "document")
        self.assertEqual(kind_of(Path("x.unknown")), "other")

    def test_recent_files_orders_by_mtime_and_dedupes_nested_roots(self):
        nested = self.root / "Screens"
        nested.mkdir()
        older = self.root / "old.png"
        newer = nested / "new.png"
        older.write_bytes(b"x")
        newer.write_bytes(b"x")
        past = time.time() - 3600
        os.utime(older, (past, past))
        (self.root / "doc.txt").write_text("x")
        result = TOOLS["recentFiles"]({"folders": [str(self.root), str(nested)], "kinds": ["image"], "allow_anywhere": True})
        names = [item["name"] for item in result["files"]]
        self.assertEqual(names, ["new.png", "old.png"])

    def test_open_path_refuses_executables_without_confirmation(self):
        script = self.root / "run.bat"
        script.write_text("echo hi")
        with self.assertRaises(ToolError) as caught:
            TOOLS["openPath"]({"path": str(script)})
        self.assertIn("CONFIRMATION_REQUIRED", caught.exception.message)

    def test_copy_never_overwrites_silently(self):
        source = self.root / "a.txt"
        source.write_text("one")
        target = self.root / "b.txt"
        target.write_text("two")
        with self.assertRaises(ToolError):
            TOOLS["copyFile"]({"path": str(source), "destination": str(target), "allow_anywhere": True})
        self.assertEqual(target.read_text(), "two")
        TOOLS["copyFile"]({"path": str(source), "destination": str(target), "overwrite": True, "allow_anywhere": True})
        self.assertEqual(target.read_text(), "one")

    def test_stat_reports_partial_download(self):
        final = self.root / "blender.msi"
        Path(str(final) + ".crdownload").write_bytes(b"partial")
        result = TOOLS["statPath"]({"path": str(final)})
        self.assertFalse(result["exists"])
        self.assertTrue(result["partial_download"].endswith(".crdownload"))

    def test_all_declared_tools_load_without_errors_and_play_media_handles_missing(self):
        from desktop_agent.registry import DESKTOP_TOOL_NAMES, LOAD_ERRORS

        self.assertEqual(LOAD_ERRORS, {})
        missing = set(DESKTOP_TOOL_NAMES) - set(TOOLS)
        self.assertEqual(missing, set())
        with self.assertRaises(ToolError):
            TOOLS["playMedia"]({"path": str(self.root / "nonexistent_video_12345.mp4")})


def _has_interactive_desktop() -> bool:
    if platform.system() != "Windows":
        return False
    try:
        import win32gui

        return bool(win32gui.GetForegroundWindow())
    except Exception:
        return False


@unittest.skipUnless(platform.system() == "Windows", "UI Automation is Windows-only")
class UiaTests(unittest.TestCase):
    def test_unknown_element_is_reported_not_clicked(self):
        with self.assertRaises(ToolError) as caught:
            TOOLS["uiAction"]({"element_id": "e9999", "snapshot_id": "s-missing"})
        self.assertIn("ELEMENT_NOT_FOUND", caught.exception.message)

    @unittest.skipUnless(
        _has_interactive_desktop(),
        "Requires an unlocked interactive Windows desktop session (headless shells deny BitBlt/foreground).",
    )
    def test_inspect_returns_ids_roles_and_live_rects(self):
        snapshot = TOOLS["inspectUi"]({"max_elements": 20})
        self.assertTrue(snapshot["snapshot_id"].startswith("s"))
        for element in snapshot["elements"]:
            self.assertRegex(element["id"], r"^e\d+$")
            rect = element["rect"]
            self.assertLess(rect["left"], rect["right"])
            self.assertLess(rect["top"], rect["bottom"])
            self.assertNotIn("value", element if element.get("password") else {})

    @unittest.skipUnless(
        _has_interactive_desktop(),
        "Requires an unlocked interactive Windows desktop session (headless shells deny BitBlt/foreground).",
    )
    def test_fingerprint_grid_shape(self):
        result = TOOLS["screenFingerprint"]({"columns": 8, "rows": 4})
        self.assertEqual(len(result["cells"]), 32)


class MockedPerceptionExtTests(unittest.TestCase):
    def test_screen_fingerprint_grid_and_inspect_ui_work_deterministically(self):
        from unittest.mock import patch
        from PIL import Image
        from desktop_agent import tools_perception, tools_uia

        synthetic = Image.new("RGB", (160, 80), color=(120, 120, 120))
        with (
            patch.object(tools_perception, "_region_from_args", return_value=((0, 0, 160, 80), 101)),
            patch.object(tools_perception, "_clip", side_effect=lambda b: b),
            patch.object(tools_perception, "_capture_region", return_value=synthetic),
        ):
            fp = TOOLS["screenFingerprint"]({"columns": 8, "rows": 4})
        self.assertEqual(len(fp["cells"]), 32)
        self.assertEqual(fp["columns"], 8)
        self.assertEqual(fp["rows"], 4)
        self.assertTrue(all(0 <= c <= 255 for c in fp["cells"]))

        fake_snapshot = {
            "snapshot_id": "s1",
            "window": {"title": "Mock Notepad", "minimized": True},
            "elements": [
                {"id": "e1", "role": "button", "rect": {"left": 10, "top": 10, "right": 50, "bottom": 30}},
                {"id": "e2", "role": "edit", "password": True, "rect": {"left": 10, "top": 40, "right": 200, "bottom": 70}},
            ],
        }
        with (
            patch.object(tools_uia, "_resolve_hwnd", return_value=999),
            patch.object(tools_uia, "_run", return_value=fake_snapshot),
        ):
            ui = TOOLS["inspectUi"]({"max_elements": 20})
        self.assertEqual(ui["snapshot_id"], "s1")
        self.assertIn("minimized", ui["result"])
        self.assertNotIn("value", ui["elements"][1])

    def test_uia_and_icon_tools_reject_bools_non_finite_and_control_chars(self):
        from unittest.mock import patch
        from desktop_agent import tools_desktop_icons, tools_uia

        for bad in (True, False, "not-an-int", float("nan"), float("inf")):
            with patch.object(tools_uia, "_resolve_hwnd", return_value=1):
                with self.assertRaises(ToolError):
                    TOOLS["inspectUi"]({"max_elements": bad})
                with self.assertRaises(ToolError):
                    TOOLS["findUi"]({"query": "Save", "limit": bad})
            with self.assertRaises(ToolError):
                tools_uia._resolve_hwnd({"hwnd": bad})

        with self.assertRaises(ToolError):
            tools_desktop_icons.move_desktop_icon({"name": "bad\nicon", "x": 10, "y": 20})
        with self.assertRaises(ToolError):
            tools_desktop_icons.move_desktop_icon({"name": "Recycle Bin", "x": True, "y": 20})


if __name__ == "__main__":
    unittest.main()
