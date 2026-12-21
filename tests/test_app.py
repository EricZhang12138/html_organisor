"""Tests for the HTML Organiser server — stdlib only, like the app.

Run with:  python3 -m unittest discover -s tests

Everything runs against a throwaway temp library (never the real `library/`).
"""

import importlib.util
import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# The app binds its library path at import time, so point it at a temp dir first.
_tmp = tempfile.TemporaryDirectory(prefix="htmlorg-test-lib-")
os.environ["HTML_ORG_LIBRARY"] = _tmp.name

_spec = importlib.util.spec_from_file_location("app", os.path.join(ROOT, "app.py"))
app = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(app)


def reset_library():
    for name in os.listdir(app.LIBRARY):
        p = os.path.join(app.LIBRARY, name)
        shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
    with app._lock:
        app._cache.clear()


def write_lib(rel, content):
    p = os.path.join(app.LIBRARY, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        f.write(content)
    return p


class UnitTests(unittest.TestCase):
    def setUp(self):
        reset_library()

    # -- scan() must survive arbitrary junk in .mmap files -------------------- #
    def test_scan_tolerates_corrupt_mmaps(self):
        cases = {
            "null.mmap": "null",
            "list.mmap": "[1,2,3]",
            "notjson.mmap": "{oops",
            "strshapes.mmap": '{"shapes": "oops"}',
            "nondict_shape.mmap": '{"shapes": ["x", 5]}',
            "numtitle.mmap": '{"title": 123, "shapes": []}',
        }
        for fn, content in cases.items():
            write_lib(fn, content)
        app.scan()  # must not raise
        with app._lock:
            entries = dict(app._cache)
        self.assertEqual(set(entries), set(cases))
        for e in entries.values():  # titles must be strings so /api/library can sort
            self.assertIsInstance(e["title"], str)

    def test_scan_indexes_table_rows_and_title(self):
        doc = {"title": "Searchable Title", "shapes": [
            {"id": "s1", "kind": "dbtable", "title": "users",
             "rows": [{"t": "frobnicate_field", "r": "pk", "info": "row note"}]},
            {"id": "s2", "kind": "rect", "text": "plain label", "info": "shape note"},
        ]}
        write_lib("m.mmap", json.dumps(doc))
        app.scan()
        with app._lock:
            text = app._cache["m.mmap"]["text"]
        for needle in ("searchable title", "users", "frobnicate_field",
                       "pk", "row note", "plain label", "shape note"):
            self.assertIn(needle, text)

    def test_scan_nests_only_string_paths(self):
        doc = {"shapes": [{"id": "a", "nested": "child.mmap"},
                          {"id": "b", "nested": 7}, {"id": "c"}]}
        write_lib("m.mmap", json.dumps(doc))
        app.scan()
        with app._lock:
            self.assertEqual(app._cache["m.mmap"]["nests"], ["child.mmap"])

    # -- set_title ------------------------------------------------------------ #
    def test_set_title_replaces_existing(self):
        out = app.set_title("<html><head><title>old</title></head></html>", "new")
        self.assertIn("<title>new</title>", out)
        self.assertNotIn("old", out)

    def test_set_title_inserts_when_missing(self):
        out = app.set_title("<html><head></head><body>x</body></html>", "t")
        self.assertIn("<title>t</title></head>", out)

    def test_set_title_backslash_title(self):
        # a replacement-string backslash used to raise "invalid group reference"
        for content in ("<html><head></head><body>x</body></html>",
                        "<html><head><title>old</title></head></html>"):
            out = app.set_title(content, r"path\1x")
            self.assertIn(r"path\1x", out)

    def test_set_title_bare_document(self):
        out = app.set_title("<p>hello</p>", "t")
        self.assertTrue(out.startswith("<title>t</title>"))

    # -- path safety ----------------------------------------------------------- #
    def test_safe_join_blocks_traversal(self):
        self.assertIsNone(app.safe_join("../secrets"))
        self.assertIsNone(app.safe_join("a/../../b"))
        self.assertEqual(app.safe_join(""), app.LIBRARY)
        self.assertEqual(app.safe_join("a/b.html"),
                         os.path.join(app.LIBRARY, "a", "b.html"))

    def test_clean_name(self):
        self.assertEqual(app.clean_name("a/b\\c"), "a_b_c")
        self.assertEqual(app.clean_name("  .hidden.  "), "hidden")
        self.assertEqual(app.clean_name(".."), "untitled")
        self.assertEqual(app.clean_name(""), "untitled")
        self.assertEqual(app.clean_name("C++ notes #1"), "C++ notes #1")

    # -- rewrite_nested_prefix -------------------------------------------------- #
    def test_rewrite_nested_survives_corrupt_mmap(self):
        write_lib("bad.mmap", "[not json")
        write_lib("null.mmap", "null")
        parent = {"shapes": [{"id": "s", "nested": "sub/child.mmap"}]}
        write_lib("parent.mmap", json.dumps(parent))
        app.rewrite_nested_prefix("sub", "sub2")  # must not raise
        with open(os.path.join(app.LIBRARY, "parent.mmap"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["shapes"][0]["nested"], "sub2/child.mmap")


class ApiTests(unittest.TestCase):
    """End-to-end tests over HTTP against a live server on an ephemeral port."""

    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        cls.base = "http://127.0.0.1:%d" % cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        reset_library()

    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(r) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            e.close()
            try:
                return e.code, json.loads(raw)
            except ValueError:
                return e.code, raw

    def test_upload_and_library(self):
        s, r = self.req("POST", "/api/upload",
                        {"folder": "", "filename": "a.html",
                         "content": "<html><head><title>A note</title></head><body>hi</body></html>"})
        self.assertEqual(s, 201)
        self.assertEqual(r["path"], "a.html")
        s, r = self.req("GET", "/api/library")
        self.assertEqual(s, 200)
        self.assertEqual([n["title"] for n in r["notes"]], ["A note"])

    def test_rename_with_backslash_keeps_content(self):
        # renaming a <title>-less note to a name with regex escapes used to wipe the file
        write_lib("a.html", "<html><head></head><body>precious content</body></html>")
        s, r = self.req("POST", "/api/rename",
                        {"type": "note", "path": "a.html", "name": "weird\\1 name"})
        self.assertEqual(s, 200)
        with open(os.path.join(app.LIBRARY, "a.html"), encoding="utf-8") as f:
            content = f.read()
        self.assertIn("precious content", content)
        self.assertIn("weird\\1 name", content)

    def test_library_ok_despite_corrupt_mmap(self):
        write_lib("bad.mmap", "null")
        write_lib("a.html", "<html><body>x</body></html>")
        s, r = self.req("GET", "/api/library")
        self.assertEqual(s, 200)
        self.assertEqual({n["path"] for n in r["notes"]}, {"bad.mmap", "a.html"})

    def test_mindmap_save_refuses_html_target(self):
        write_lib("a.html", "<html><body>keep me</body></html>")
        s, r = self.req("POST", "/api/mindmap/save", {"path": "a.html", "data": {"x": 1}})
        self.assertEqual(s, 400)
        with open(os.path.join(app.LIBRARY, "a.html"), encoding="utf-8") as f:
            self.assertIn("keep me", f.read())

    def test_mindmap_create_save_and_content_search(self):
        s, r = self.req("POST", "/api/mindmap", {"folder": "", "name": "My Map"})
        self.assertEqual(s, 201)
        path = r["path"]
        doc = {"type": "mindmap", "version": 2, "title": "My Map",
               "shapes": [{"id": "s1", "kind": "dbtable", "title": "users",
                           "rows": [{"t": "frobnicate_field"}]}],
               "connectors": []}
        s, r = self.req("POST", "/api/mindmap/save", {"path": path, "data": doc})
        self.assertEqual(s, 200)
        s, r = self.req("GET", "/api/search?q=frobnicate_field&scope=all")
        self.assertEqual([n["path"] for n in r["notes"]], [path])

    def test_move_rewrites_nested_links(self):
        write_lib("parent.mmap", json.dumps(
            {"title": "P", "shapes": [{"id": "s1", "nested": "child.mmap"}], "connectors": []}))
        write_lib("child.mmap", json.dumps({"title": "C", "shapes": [], "connectors": []}))
        write_lib("bad.mmap", "[not json")  # must not derail the rewrite
        self.req("POST", "/api/mkdir", {"parent": "", "name": "sub"})
        s, r = self.req("POST", "/api/move", {"src": "child.mmap", "dest": "sub"})
        self.assertEqual(s, 200)
        self.assertEqual(r["path"], "sub/child.mmap")
        with open(os.path.join(app.LIBRARY, "parent.mmap"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["shapes"][0]["nested"], "sub/child.mmap")

    def test_delete_to_trash_and_restore(self):
        write_lib("sub/a.html", "<html><body>x</body></html>")
        s, r = self.req("DELETE", "/api/folder?path=sub")
        self.assertEqual(s, 200)
        tid = r["trashId"]
        self.assertFalse(os.path.exists(os.path.join(app.LIBRARY, "sub")))
        s, r = self.req("POST", "/api/restore", {"id": tid})
        self.assertEqual(s, 200)
        self.assertEqual(r["path"], "sub")
        self.assertTrue(os.path.isfile(os.path.join(app.LIBRARY, "sub", "a.html")))

    def test_head_request(self):
        r = urllib.request.Request(self.base + "/", method="HEAD")
        with urllib.request.urlopen(r) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.read(), b"")

    def test_traversal_blocked(self):
        s, _ = self.req("GET", "/library/..%2Fapp.py")
        self.assertEqual(s, 404)


if __name__ == "__main__":
    unittest.main()
