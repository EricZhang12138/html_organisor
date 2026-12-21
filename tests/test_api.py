"""API edge cases over HTTP: uploads, folders, rename, move, trash, order,
mindmaps, search semantics, static serving, and basic concurrency."""

import json
import os
import threading
import unittest
import urllib.parse

from common import app, write_lib, ApiTestCase

NOTE = "<html><head><title>%s</title></head><body>%s</body></html>"


class UploadTests(ApiTestCase):
    def test_missing_content_400(self):
        s, r = self.req("POST", "/api/upload", {"folder": "", "filename": "a.html"})
        self.assertEqual(s, 400)
        s, r = self.req("POST", "/api/upload", {"folder": "", "filename": "a.html", "content": "   "})
        self.assertEqual(s, 400)

    def test_traversal_folder_400(self):
        s, r = self.req("POST", "/api/upload",
                        {"folder": "../escape", "filename": "a.html", "content": "<p>x</p>"})
        self.assertEqual(s, 400)

    def test_duplicate_names_get_suffix(self):
        for expected in ("a.html", "a-1.html", "a-2.html"):
            s, r = self.req("POST", "/api/upload",
                            {"folder": "", "filename": "a.html", "content": "<p>x</p>"})
            self.assertEqual(s, 201)
            self.assertEqual(r["path"], expected)

    def test_filename_sanitised_to_basename(self):
        s, r = self.req("POST", "/api/upload",
                        {"folder": "", "filename": "../../evil", "content": "<p>x</p>"})
        self.assertEqual(s, 201)
        self.assertEqual(r["path"], "evil.html")   # stays in the library, gets .html
        self.assertTrue(os.path.isfile(os.path.join(app.LIBRARY, "evil.html")))

    def test_upload_creates_nested_folder(self):
        s, r = self.req("POST", "/api/upload",
                        {"folder": "new/sub", "filename": "a.html", "content": "<p>x</p>"})
        self.assertEqual(s, 201)
        self.assertEqual(r["path"], "new/sub/a.html")
        s, r = self.req("GET", "/api/library")
        self.assertIn("new/sub", r["folders"])

    def test_unicode_roundtrip(self):
        name, body = "héllo wörld #1.html", "<p>emoji 🙂 and ünïcode</p>"
        s, r = self.req("POST", "/api/upload", {"folder": "", "filename": name, "content": body})
        self.assertEqual(s, 201)
        url = "/library/" + urllib.parse.quote(r["path"])
        with self.raw_get(url) as resp:
            self.assertEqual(resp.read().decode("utf-8"), body)
        q = urllib.parse.urlencode({"q": "ünïcode", "scope": "all"})
        s, r = self.req("GET", "/api/search?" + q)
        self.assertEqual(len(r["notes"]), 1)


class MkdirTests(ApiTestCase):
    def test_empty_name_400(self):
        s, _ = self.req("POST", "/api/mkdir", {"parent": "", "name": "   "})
        self.assertEqual(s, 400)

    def test_traversal_parent_400(self):
        s, _ = self.req("POST", "/api/mkdir", {"parent": "../up", "name": "x"})
        self.assertEqual(s, 400)

    def test_separators_in_name_cleaned(self):
        s, _ = self.req("POST", "/api/mkdir", {"parent": "", "name": "a/b"})
        self.assertEqual(s, 201)
        self.assertIn("a_b", app.list_folders())   # one folder, not a nested pair


class RenameTests(ApiTestCase):
    def test_folder_rename_moves_notes(self):
        write_lib("old/n.html", NOTE % ("N", "x"))
        s, r = self.req("POST", "/api/rename", {"type": "folder", "path": "old", "name": "new"})
        self.assertEqual(s, 200)
        self.assertEqual(r["path"], "new")
        s, r = self.req("GET", "/api/library")
        self.assertIn("new", r["folders"])
        self.assertNotIn("old", r["folders"])
        self.assertEqual(r["notes"][0]["folder"], "new")

    def test_folder_rename_collision_409(self):
        os.makedirs(os.path.join(app.LIBRARY, "x"))
        os.makedirs(os.path.join(app.LIBRARY, "y"))
        s, _ = self.req("POST", "/api/rename", {"type": "folder", "path": "y", "name": "x"})
        self.assertEqual(s, 409)

    def test_folder_rename_rewrites_nested_links(self):
        write_lib("d.mmap", json.dumps(
            {"title": "D", "shapes": [{"id": "s", "nested": "proj/child.mmap"}], "connectors": []}))
        write_lib("proj/child.mmap", json.dumps({"title": "C", "shapes": [], "connectors": []}))
        s, _ = self.req("POST", "/api/rename", {"type": "folder", "path": "proj", "name": "work"})
        self.assertEqual(s, 200)
        with open(os.path.join(app.LIBRARY, "d.mmap"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["shapes"][0]["nested"], "work/child.mmap")

    def test_not_found_and_bad_type(self):
        s, _ = self.req("POST", "/api/rename", {"type": "folder", "path": "ghost", "name": "x"})
        self.assertEqual(s, 404)
        s, _ = self.req("POST", "/api/rename", {"type": "note", "path": "ghost.html", "name": "x"})
        self.assertEqual(s, 404)
        s, _ = self.req("POST", "/api/rename", {"type": "wat", "path": "x", "name": "x"})
        self.assertEqual(s, 400)
        s, _ = self.req("POST", "/api/rename", {"type": "note", "path": "x.html", "name": "  "})
        self.assertEqual(s, 400)

    def test_mindmap_rename_sets_json_title(self):
        write_lib("m.mmap", json.dumps({"title": "Old", "shapes": [], "connectors": []}))
        s, _ = self.req("POST", "/api/rename", {"type": "mindmap", "path": "m.mmap", "name": "New"})
        self.assertEqual(s, 200)
        with open(os.path.join(app.LIBRARY, "m.mmap"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["title"], "New")

    def test_mindmap_rename_repairs_corrupt_file(self):
        write_lib("m.mmap", "{broken json")
        s, _ = self.req("POST", "/api/rename", {"type": "mindmap", "path": "m.mmap", "name": "Fixed"})
        self.assertEqual(s, 200)
        with open(os.path.join(app.LIBRARY, "m.mmap"), encoding="utf-8") as f:
            doc = json.load(f)   # valid JSON again
        self.assertEqual(doc["title"], "Fixed")


class MoveTests(ApiTestCase):
    def test_folder_into_itself_or_descendant_400(self):
        write_lib("a/b/n.html", NOTE % ("N", "x"))
        s, _ = self.req("POST", "/api/move", {"src": "a", "dest": "a"})
        self.assertEqual(s, 400)
        s, _ = self.req("POST", "/api/move", {"src": "a", "dest": "a/b"})
        self.assertEqual(s, 400)

    def test_move_to_same_parent_is_noop(self):
        write_lib("a.html", NOTE % ("A", "x"))
        s, r = self.req("POST", "/api/move", {"src": "a.html", "dest": ""})
        self.assertEqual(s, 200)
        self.assertTrue(r.get("noop"))

    def test_move_library_root_400(self):
        os.makedirs(os.path.join(app.LIBRARY, "sub"))
        s, _ = self.req("POST", "/api/move", {"src": "", "dest": "sub"})
        self.assertEqual(s, 400)

    def test_collision_at_destination_suffixes(self):
        write_lib("a.html", NOTE % ("Root", "x"))
        write_lib("sub/a.html", NOTE % ("Sub", "x"))
        s, r = self.req("POST", "/api/move", {"src": "a.html", "dest": "sub"})
        self.assertEqual(s, 200)
        self.assertEqual(r["path"], "sub/a-1.html")   # never overwrites
        self.assertTrue(os.path.isfile(os.path.join(app.LIBRARY, "sub", "a.html")))

    def test_moving_folder_rewrites_nested_prefix(self):
        write_lib("d.mmap", json.dumps(
            {"title": "D", "shapes": [{"id": "s", "nested": "sub/child.mmap"}], "connectors": []}))
        write_lib("sub/child.mmap", json.dumps({"title": "C", "shapes": [], "connectors": []}))
        os.makedirs(os.path.join(app.LIBRARY, "other"))
        s, r = self.req("POST", "/api/move", {"src": "sub", "dest": "other"})
        self.assertEqual(s, 200)
        with open(os.path.join(app.LIBRARY, "d.mmap"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["shapes"][0]["nested"], "other/sub/child.mmap")

    def test_missing_src_or_dest(self):
        s, _ = self.req("POST", "/api/move", {"src": "ghost.html", "dest": ""})
        self.assertEqual(s, 404)
        write_lib("a.html", NOTE % ("A", "x"))
        s, _ = self.req("POST", "/api/move", {"src": "a.html", "dest": "nosuch"})
        self.assertEqual(s, 400)


class TrashTests(ApiTestCase):
    def test_delete_missing_404_and_root_guard(self):
        s, _ = self.req("DELETE", "/api/note?path=ghost.html")
        self.assertEqual(s, 404)
        s, _ = self.req("DELETE", "/api/folder?path=")
        self.assertEqual(s, 400)   # the library root itself

    def test_trash_listing_newest_first(self):
        write_lib("one.html", NOTE % ("One", "x"))
        write_lib("two.html", NOTE % ("Two", "x"))
        self.req("DELETE", "/api/note?path=one.html")
        self.req("DELETE", "/api/note?path=two.html")
        s, r = self.req("GET", "/api/trash")
        self.assertEqual(s, 200)
        self.assertEqual([it["name"] for it in r["items"]], ["two.html", "one.html"])
        for it in r["items"]:
            self.assertEqual(set(it) >= {"id", "orig", "name", "folder", "deletedAt"}, True)

    def test_restore_into_taken_slot_gets_restored_suffix(self):
        write_lib("a.html", NOTE % ("Original", "original body"))
        s, r = self.req("DELETE", "/api/note?path=a.html")
        tid = r["trashId"]
        write_lib("a.html", NOTE % ("Newer", "newer body"))     # slot taken again
        s, r = self.req("POST", "/api/restore", {"id": tid})
        self.assertEqual(s, 200)
        self.assertEqual(r["path"], "a (restored).html")
        with open(os.path.join(app.LIBRARY, "a (restored).html"), encoding="utf-8") as f:
            self.assertIn("original body", f.read())
        with open(os.path.join(app.LIBRARY, "a.html"), encoding="utf-8") as f:
            self.assertIn("newer body", f.read())               # untouched

    def test_purge_one_and_all(self):
        write_lib("one.html", NOTE % ("One", "x"))
        write_lib("two.html", NOTE % ("Two", "x"))
        s, r = self.req("DELETE", "/api/note?path=one.html")
        tid1 = r["trashId"]
        self.req("DELETE", "/api/note?path=two.html")
        s, _ = self.req("DELETE", "/api/trash?id=" + tid1)
        self.assertEqual(s, 200)
        self.assertFalse(os.path.isdir(os.path.join(app.LIBRARY, ".trash", tid1)))
        s, r = self.req("GET", "/api/trash")
        self.assertEqual([it["name"] for it in r["items"]], ["two.html"])
        s, r = self.req("DELETE", "/api/trash?all=1")
        self.assertEqual(s, 200)
        self.assertEqual(r["purged"], 1)
        s, r = self.req("GET", "/api/trash")
        self.assertEqual(r["items"], [])
        s, _ = self.req("POST", "/api/restore", {"id": tid1})   # purged → unrestorable
        self.assertEqual(s, 404)

    def test_purge_bad_requests(self):
        s, _ = self.req("DELETE", "/api/trash?id=nope")
        self.assertEqual(s, 404)
        s, _ = self.req("DELETE", "/api/trash")
        self.assertEqual(s, 400)

    def test_restore_bogus_or_spent_id_404(self):
        s, _ = self.req("POST", "/api/restore", {"id": "nope"})
        self.assertEqual(s, 404)
        write_lib("a.html", NOTE % ("A", "x"))
        s, r = self.req("DELETE", "/api/note?path=a.html")
        tid = r["trashId"]
        s, _ = self.req("POST", "/api/restore", {"id": tid})
        self.assertEqual(s, 200)
        s, _ = self.req("POST", "/api/restore", {"id": tid})    # already restored
        self.assertEqual(s, 404)


class OrderTests(ApiTestCase):
    def test_roundtrip_through_library(self):
        s, _ = self.req("POST", "/api/order",
                        {"folder": "", "kind": "notes", "order": ["b.html", "a.html", 123]})
        self.assertEqual(s, 200)
        s, r = self.req("GET", "/api/library")
        self.assertEqual(r["order"][""]["notes"], ["b.html", "a.html"])  # non-strings dropped

    def test_bad_payloads_400(self):
        s, _ = self.req("POST", "/api/order", {"folder": "", "kind": "wat", "order": []})
        self.assertEqual(s, 400)
        s, _ = self.req("POST", "/api/order", {"folder": "", "kind": "notes", "order": "nope"})
        self.assertEqual(s, 400)


class MindmapTests(ApiTestCase):
    def test_create_strips_extension_from_title(self):
        s, r = self.req("POST", "/api/mindmap", {"folder": "", "name": "Plan.mmap"})
        self.assertEqual(s, 201)
        self.assertEqual(r["path"], "Plan.mmap")   # not Plan.mmap.mmap
        with open(os.path.join(app.LIBRARY, "Plan.mmap"), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["title"], "Plan")

    def test_create_duplicate_suffixes(self):
        s, r = self.req("POST", "/api/mindmap", {"folder": "", "name": "Map"})
        self.assertEqual(r["path"], "Map.mmap")
        s, r = self.req("POST", "/api/mindmap", {"folder": "", "name": "Map"})
        self.assertEqual(r["path"], "Map-1.mmap")

    def test_create_in_folder(self):
        s, r = self.req("POST", "/api/mindmap", {"folder": "sub", "name": "M"})
        self.assertEqual(s, 201)
        self.assertEqual(r["path"], "sub/M.mmap")

    def test_save_missing_404_and_bad_data_400(self):
        s, _ = self.req("POST", "/api/mindmap/save", {"path": "ghost.mmap", "data": {}})
        self.assertEqual(s, 404)
        write_lib("m.mmap", "{}")
        s, _ = self.req("POST", "/api/mindmap/save", {"path": "m.mmap", "data": "nope"})
        self.assertEqual(s, 400)


class SearchTests(ApiTestCase):
    def setUp(self):
        super().setUp()
        write_lib("a/n1.html", NOTE % ("One", "needleword here"))
        write_lib("ab/n2.html", NOTE % ("Two", "needleword too"))
        write_lib("b/n3.html", NOTE % ("Three", "needleword also"))

    def test_scope_current_is_subtree_without_prefix_confusion(self):
        s, r = self.req("GET", "/api/search?q=needleword&scope=current&folder=a")
        self.assertEqual([n["path"] for n in r["notes"]], ["a/n1.html"])  # not ab/

    def test_scope_all(self):
        s, r = self.req("GET", "/api/search?q=needleword&scope=all")
        self.assertEqual(len(r["notes"]), 3)

    def test_terms_are_anded(self):
        s, r = self.req("GET", "/api/search?q=needleword+here&scope=all")
        self.assertEqual([n["path"] for n in r["notes"]], ["a/n1.html"])

    def test_case_insensitive(self):
        s, r = self.req("GET", "/api/search?q=NEEDLEWORD&scope=all")
        self.assertEqual(len(r["notes"]), 3)

    def test_empty_query_no_results(self):
        s, r = self.req("GET", "/api/search?q=&scope=all")
        self.assertEqual(r["notes"], [])

    def test_no_match(self):
        s, r = self.req("GET", "/api/search?q=zzznothing&scope=all")
        self.assertEqual(r["notes"], [])


class StaticServingTests(ApiTestCase):
    def test_index_served_at_root(self):
        with self.raw_get("/") as resp:
            self.assertEqual(resp.status, 200)
            self.assertTrue(resp.headers["Content-Type"].startswith("text/html"))
            self.assertIn(b"HTML Organiser", resp.read())

    def test_web_assets_and_traversal(self):
        with self.raw_get("/web/style.css") as resp:
            self.assertTrue(resp.headers["Content-Type"].startswith("text/css"))
        s, _ = self.req("GET", "/web/..%2Fapp.py")
        self.assertEqual(s, 404)

    def test_mmap_served_as_json(self):
        write_lib("m.mmap", "{}")
        with self.raw_get("/library/m.mmap") as resp:
            self.assertTrue(resp.headers["Content-Type"].startswith("application/json"))

    def test_no_store_cache_header(self):
        with self.raw_get("/") as resp:
            self.assertIn("no-store", resp.headers.get("Cache-Control", ""))

    def test_unknown_route_404(self):
        s, r = self.req("GET", "/api/nope")
        self.assertEqual(s, 404)
        s, r = self.req("POST", "/api/nope", {})
        self.assertEqual(s, 404)


class ConcurrencyTests(ApiTestCase):
    def test_parallel_requests_no_server_errors(self):
        errors = []

        def worker(i):
            try:
                s, _ = self.req("POST", "/api/upload",
                                {"folder": "", "filename": "n%d.html" % i,
                                 "content": NOTE % ("Note %d" % i, "hello world %d" % i)})
                if s != 201:
                    errors.append(("upload", i, s))
                s, _ = self.req("GET", "/api/library")
                if s != 200:
                    errors.append(("library", i, s))
                s, _ = self.req("GET", "/api/search?q=hello&scope=all")
                if s != 200:
                    errors.append(("search", i, s))
            except Exception as e:  # noqa: BLE001 — any exception is a failure
                errors.append(("exception", i, repr(e)))

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)
        self.assertEqual(errors, [])
        s, r = self.req("GET", "/api/library")
        self.assertEqual(len(r["notes"]), 8)


if __name__ == "__main__":
    unittest.main()
