"""Unit tests for the pure helper functions and the filesystem scanner."""

import json
import os
import time
import unittest

from common import app, reset_library, write_lib


class HtmlToTextTests(unittest.TestCase):
    def test_strips_scripts_styles_comments(self):
        doc = ("<html><head><script>var secret = 1;</script>"
               "<style>.x{color:red}</style><!-- hidden note --></head>"
               "<body><p>Hello &amp; welcome</p></body></html>")
        text = app.html_to_text(doc)
        self.assertIn("Hello & welcome", text)
        for gone in ("secret", "color", "hidden note"):
            self.assertNotIn(gone, text)

    def test_collapses_whitespace(self):
        self.assertEqual(app.html_to_text("<p>a</p>\n\n  <p>b</p>"), "a b")

    def test_unclosed_script_does_not_crash(self):
        app.html_to_text("<script>never closed <p>x</p>")  # must not raise

    def test_uppercase_script_tags(self):
        self.assertNotIn("secret", app.html_to_text("<SCRIPT>secret</SCRIPT>ok"))


class ExtractTitleTests(unittest.TestCase):
    def test_multiline_and_entities(self):
        doc = "<title>\n  A &amp;\n  B  </title>"
        self.assertEqual(app.extract_title(doc, "fb"), "A & B")

    def test_title_tag_with_attributes(self):
        self.assertEqual(app.extract_title('<title data-x="1">T</title>', "fb"), "T")

    def test_missing_or_empty_title_falls_back(self):
        self.assertEqual(app.extract_title("<p>no title</p>", "fb"), "fb")
        self.assertEqual(app.extract_title("<title>   </title>", "fb"), "fb")

    def test_case_insensitive(self):
        self.assertEqual(app.extract_title("<TITLE>Up</TITLE>", "fb"), "Up")


class SetTitleMoreTests(unittest.TestCase):
    def test_inserts_head_when_only_html_tag(self):
        out = app.set_title("<html><body>x</body></html>", "t")
        self.assertIn("<html><head><title>t</title></head>", out)

    def test_setting_twice_keeps_one_title(self):
        out = app.set_title(app.set_title("<html><head></head></html>", "one"), "two")
        self.assertEqual(out.count("<title>"), 1)
        self.assertIn("<title>two</title>", out)

    def test_escapes_html_in_title(self):
        out = app.set_title("<html><head></head></html>", "a <b> c")
        self.assertIn("<title>a &lt;b&gt; c</title>", out)


class FsHelperTests(unittest.TestCase):
    def setUp(self):
        reset_library()

    def test_safe_filename(self):
        self.assertEqual(app.safe_filename("x"), "x.html")
        self.assertEqual(app.safe_filename("x.HTM"), "x.HTM")
        self.assertEqual(app.safe_filename("../../evil.html"), "evil.html")
        self.assertEqual(app.safe_filename("a\\b.html"), "b.html")
        self.assertEqual(app.safe_filename(None), "note.html")

    def test_unique_in_suffixes_on_collision(self):
        write_lib("a.html", "x")
        self.assertEqual(app.unique_in(app.LIBRARY, "a.html"), "a-1.html")
        write_lib("a-1.html", "x")
        self.assertEqual(app.unique_in(app.LIBRARY, "a.html"), "a-2.html")
        self.assertEqual(app.unique_in(app.LIBRARY, "fresh.html"), "fresh.html")

    def test_under_folder_scoping(self):
        self.assertTrue(app.under("", {"folder": "anything"}))
        self.assertTrue(app.under("a", {"folder": "a"}))
        self.assertTrue(app.under("a", {"folder": "a/b"}))
        self.assertFalse(app.under("a", {"folder": "ab"}))   # no prefix confusion
        self.assertFalse(app.under("a/b", {"folder": "a"}))

    def test_list_folders_includes_empty_excludes_hidden(self):
        os.makedirs(os.path.join(app.LIBRARY, "a", "b"))
        os.makedirs(os.path.join(app.LIBRARY, "c"))          # empty folder still listed
        os.makedirs(os.path.join(app.LIBRARY, ".hidden"))
        self.assertEqual(app.list_folders(), ["", "a", "a/b", "c"])


class ScanLifecycleTests(unittest.TestCase):
    def setUp(self):
        reset_library()

    def test_add_update_remove(self):
        p = write_lib("n.html", "<html><head><title>First</title></head><body>alpha</body></html>")
        app.scan()
        with app._lock:
            self.assertEqual(app._cache["n.html"]["title"], "First")
        # update the file; bump mtime so the mtime/size cache re-reads it
        write_lib("n.html", "<html><head><title>Second</title></head><body>beta!</body></html>")
        later = time.time() + 2
        os.utime(p, (later, later))
        app.scan()
        with app._lock:
            self.assertEqual(app._cache["n.html"]["title"], "Second")
            self.assertIn("beta", app._cache["n.html"]["text"])
        os.remove(p)
        app.scan()
        with app._lock:
            self.assertNotIn("n.html", app._cache)

    def test_dot_folders_ignored(self):
        write_lib(".trash/t.html", "<html><body>trashed</body></html>")
        write_lib(".hidden/h.html", "<html><body>hidden</body></html>")
        write_lib("ok.html", "<html><body>visible</body></html>")
        app.scan()
        with app._lock:
            self.assertEqual(set(app._cache), {"ok.html"})
        self.assertNotIn(".hidden", app.list_folders())

    def test_non_html_files_ignored(self):
        write_lib("notes.txt", "plain text")
        write_lib("n.html", "<html><body>x</body></html>")
        app.scan()
        with app._lock:
            self.assertEqual(set(app._cache), {"n.html"})

    def test_non_utf8_file_does_not_crash(self):
        p = os.path.join(app.LIBRARY, "latin.html")
        with open(p, "wb") as f:
            f.write("<html><body>café latin</body></html>".encode("latin-1"))
        app.scan()  # read with errors="replace" — must not raise
        with app._lock:
            self.assertIn("latin.html", app._cache)

    def test_htm_extension_and_snippet(self):
        write_lib("old.htm", "<html><head><title>Old</title></head><body>"
                  + "word " * 100 + "</body></html>")
        app.scan()
        with app._lock:
            e = app._cache["old.htm"]
        self.assertEqual(e["type"], "html")
        self.assertLessEqual(len(e["snippet"]), 220)

    def test_scan_indexes_connector_labels(self):
        doc = {"title": "Map", "shapes": [], "connectors": [
            {"id": "c1", "a": {"x": 0, "y": 0}, "b": {"x": 9, "y": 9}, "label": "flows into"},
            {"id": "c2"}, "junk", None]}
        write_lib("m.mmap", json.dumps(doc))
        app.scan()
        with app._lock:
            self.assertIn("flows into", app._cache["m.mmap"]["text"])

    def test_public_note_shape(self):
        write_lib("n.html", "<html><body>x</body></html>")
        app.scan()
        with app._lock:
            note = app.public_note(app._cache["n.html"])
        self.assertEqual(set(note), {"path", "folder", "filename", "type",
                                     "title", "snippet", "size", "nests"})
