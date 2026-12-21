"""One end-to-end user journey through the whole app, in order — the workflow a
real session goes through: organise, write, link diagrams, search, reorganise,
delete, change your mind, restore."""

import json
import os
import unittest
import urllib.parse

from common import app, ApiTestCase

NOTE = "<html><head><title>%s</title></head><body>%s</body></html>"


class JourneyTest(ApiTestCase):
    def test_full_user_journey(self):
        # 1. make a folder and add a note to it
        s, _ = self.req("POST", "/api/mkdir", {"parent": "", "name": "projects"})
        self.assertEqual(s, 201)
        s, r = self.req("POST", "/api/upload",
                        {"folder": "projects", "filename": "design.html",
                         "content": NOTE % ("Design doc", "the flamingo architecture")})
        self.assertEqual(s, 201)
        note_path = r["path"]

        # 2. content search finds it, scoped to the folder
        q = urllib.parse.urlencode({"q": "flamingo", "scope": "current", "folder": "projects"})
        s, r = self.req("GET", "/api/search?" + q)
        self.assertEqual([n["path"] for n in r["notes"]], [note_path])

        # 3. create a diagram in the folder and one at root that drills into it
        s, r = self.req("POST", "/api/mindmap", {"folder": "projects", "name": "Child"})
        child_path = r["path"]
        s, r = self.req("POST", "/api/mindmap", {"folder": "", "name": "Overview"})
        overview_path = r["path"]
        doc = {"type": "mindmap", "version": 2, "title": "Overview",
               "shapes": [{"id": "s1", "kind": "rect", "x": 0, "y": 0, "w": 150, "h": 70,
                           "text": "drill in", "nested": child_path}],
               "connectors": []}
        s, _ = self.req("POST", "/api/mindmap/save", {"path": overview_path, "data": doc})
        self.assertEqual(s, 200)
        s, r = self.req("GET", "/api/library")
        overview = next(n for n in r["notes"] if n["path"] == overview_path)
        self.assertEqual(overview["nests"], [child_path])

        # 4. rename the folder — notes, search and the nested link all follow
        s, r = self.req("POST", "/api/rename",
                        {"type": "folder", "path": "projects", "name": "work"})
        self.assertEqual(s, 200)
        s, r = self.req("GET", "/api/search?" + urllib.parse.urlencode(
            {"q": "flamingo", "scope": "current", "folder": "work"}))
        self.assertEqual([n["path"] for n in r["notes"]], ["work/design.html"])
        with open(os.path.join(app.LIBRARY, overview_path), encoding="utf-8") as f:
            self.assertEqual(json.load(f)["shapes"][0]["nested"], "work/Child.mmap")

        # 5. rename the note — the title changes, the file stays put
        s, _ = self.req("POST", "/api/rename",
                        {"type": "note", "path": "work/design.html", "name": "Design v2"})
        self.assertEqual(s, 200)
        s, r = self.req("GET", "/api/library")
        titles = {n["path"]: n["title"] for n in r["notes"]}
        self.assertEqual(titles["work/design.html"], "Design v2")

        # 6. delete the whole folder, then regret it and restore from trash
        s, r = self.req("DELETE", "/api/folder?path=work")
        self.assertEqual(s, 200)
        tid = r["trashId"]
        s, r = self.req("GET", "/api/library")
        self.assertNotIn("work", r["folders"])
        s, r = self.req("POST", "/api/restore", {"id": tid})
        self.assertEqual(s, 200)
        self.assertEqual(r["path"], "work")

        # 7. everything is back: note, diagram, search, nested link
        s, r = self.req("GET", "/api/library")
        paths = {n["path"] for n in r["notes"]}
        self.assertIn("work/design.html", paths)
        self.assertIn("work/Child.mmap", paths)
        s, r = self.req("GET", "/api/search?" + urllib.parse.urlencode(
            {"q": "flamingo", "scope": "all"}))
        self.assertEqual([n["path"] for n in r["notes"]], ["work/design.html"])


if __name__ == "__main__":
    unittest.main()
