#!/usr/bin/env python3
"""HTML Organiser — a tiny local app to store and browse self-contained HTML notes.

Run:
    python3 app.py            # then open http://localhost:8787

No dependencies — Python standard library only.

The folder `library/` next to this file IS your storage. Put HTML notes into
nested folders (via the app's "Add HTML" / "New folder" buttons, or just with
Finder) and the app reflects that filesystem structure directly.
"""

import os
import re
import json
import html
import uuid
import shutil
import mimetypes
import threading
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, unquote, parse_qs

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(ROOT, "web")
LIBRARY = os.path.abspath(os.environ.get("HTML_ORG_LIBRARY", os.path.join(ROOT, "library")))
PORT = int(os.environ.get("PORT", "8787"))

os.makedirs(LIBRARY, exist_ok=True)

# --------------------------------------------------------------------------- #
# Scanning the library (the filesystem is the source of truth)
# --------------------------------------------------------------------------- #

_cache = {}        # relpath -> entry (incl. extracted lowercase text for search)
_lock = threading.Lock()


def html_to_text(content):
    """Strip an HTML document down to readable plain text."""
    content = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", content,
                     flags=re.IGNORECASE | re.DOTALL)
    content = re.sub(r"<!--.*?-->", " ", content, flags=re.DOTALL)
    text = re.sub(r"<[^>]+>", " ", content)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def extract_title(content, fallback):
    m = re.search(r"<title[^>]*>(.*?)</title>", content,
                  flags=re.IGNORECASE | re.DOTALL)
    if m:
        t = html.unescape(re.sub(r"\s+", " ", m.group(1)).strip())
        if t:
            return t
    return fallback


def set_title(content, title):
    """Set (or insert) the document <title> — this is a note's displayed name."""
    esc = html.escape(title, quote=False)
    repl = lambda m: m.group(1) + esc + m.group(2)  # noqa: E731
    if re.search(r"<title[^>]*>.*?</title>", content, flags=re.I | re.S):
        return re.sub(r"(<title[^>]*>).*?(</title>)", repl, content, count=1, flags=re.I | re.S)
    tag = f"<title>{esc}</title>"
    if re.search(r"</head>", content, flags=re.I):
        # repl must be a function: a plain string would have backslashes in the
        # title interpreted as group references (and truncate-on-error the file).
        return re.sub(r"</head>", lambda m: tag + "</head>", content, count=1, flags=re.I)
    if re.search(r"<head[^>]*>", content, flags=re.I):
        return re.sub(r"(<head[^>]*>)", lambda m: m.group(1) + tag, content, count=1, flags=re.I)
    if re.search(r"<html[^>]*>", content, flags=re.I):
        return re.sub(r"(<html[^>]*>)", lambda m: m.group(1) + "<head>" + tag + "</head>", content, count=1, flags=re.I)
    return tag + "\n" + content


def scan():
    """Refresh the in-memory index from disk. Cheap: re-reads only changed files."""
    with _lock:
        seen = set()
        for dirpath, dirnames, filenames in os.walk(LIBRARY):
            dirnames[:] = [d for d in dirnames if not d.startswith(".")]
            for fn in filenames:
                low = fn.lower()
                if low.endswith((".html", ".htm")):
                    kind = "html"
                elif low.endswith(".mmap"):
                    kind = "mindmap"
                else:
                    continue
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, LIBRARY).replace(os.sep, "/")
                seen.add(rel)
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                cached = _cache.get(rel)
                if cached and cached["mtime"] == st.st_mtime and cached["size"] == st.st_size:
                    continue
                try:
                    with open(full, "r", encoding="utf-8", errors="replace") as f:
                        content = f.read()
                except OSError:
                    continue
                stem = os.path.splitext(fn)[0]
                if kind == "html":
                    text = html_to_text(content)
                    title, snippet = extract_title(content, stem), text[:220]
                else:
                    try:
                        doc = json.loads(content)
                    except ValueError:
                        doc = {}
                    # tolerate hand-made/corrupt files: doc may be any JSON value,
                    # shapes may not be a list, entries may not be dicts
                    if not isinstance(doc, dict):
                        doc = {}
                    shapes = doc.get("shapes") or doc.get("nodes") or []
                    if not isinstance(shapes, list):
                        shapes = []
                    shapes = [s for s in shapes if isinstance(s, dict)]
                    title = str(doc.get("title") or stem)
                    labels = [str(s.get("text") or s.get("label") or "") for s in shapes]
                    for s in shapes:   # table/db-table shapes keep their text in title/rows/info
                        if s.get("title"):
                            labels.append(str(s["title"]))
                        if s.get("info"):
                            labels.append(str(s["info"]))
                        rows = s.get("rows")
                        for r in (rows if isinstance(rows, list) else []):
                            if isinstance(r, dict):
                                labels.extend(str(v) for v in (r.get("t"), r.get("r"), r.get("info")) if v)
                            elif r:
                                labels.append(str(r))
                    conns = doc.get("connectors")
                    for c in (conns if isinstance(conns, list) else []):
                        if isinstance(c, dict) and c.get("label"):
                            labels.append(str(c["label"]))
                    text = " ".join([title] + labels)
                    snippet = f"Diagram · {len(shapes)} shape(s)"
                    # child diagrams this one drills into (shape.nested = a child .mmap path)
                    nests = [s["nested"] for s in shapes if isinstance(s.get("nested"), str)]
                _cache[rel] = {
                    "path": rel,
                    "folder": os.path.dirname(rel),
                    "filename": fn,
                    "type": kind,
                    "title": title,
                    "snippet": snippet,
                    "text": text.lower(),
                    "size": st.st_size,
                    "mtime": st.st_mtime,
                    "nests": nests if kind != "html" else [],
                }
        for rel in list(_cache):
            if rel not in seen:
                del _cache[rel]


def list_folders():
    """Every folder under the library (relative, '' = root), including empties."""
    folders = {""}
    for dirpath, dirnames, _ in os.walk(LIBRARY):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        rel = os.path.relpath(dirpath, LIBRARY).replace(os.sep, "/")
        folders.add("" if rel == "." else rel)
    return sorted(folders)


def rewrite_nested_prefix(old_rel, new_rel, is_folder=True):
    """A note/folder moved from old_rel to new_rel — repoint every diagram's `nested` child links
    so drill-in and the nesting view keep working. A folder matches every link under its path; a
    single file (is_folder=False) matches only the exact path that just moved."""
    old_pref, new_pref = old_rel + "/", new_rel + "/"
    for dirpath, dirnames, filenames in os.walk(LIBRARY):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for fn in filenames:
            if not fn.lower().endswith(".mmap"):
                continue
            full = os.path.join(dirpath, fn)
            try:
                with open(full, "r", encoding="utf-8", errors="replace") as f:
                    doc = json.load(f)
            except (OSError, ValueError):
                continue
            if not isinstance(doc, dict) or not isinstance(doc.get("shapes"), list):
                continue
            changed = False
            for s in doc.get("shapes", []):
                if not (isinstance(s, dict) and isinstance(s.get("nested"), str)):
                    continue
                nested = s["nested"]
                if is_folder and nested.startswith(old_pref):
                    s["nested"] = new_pref + nested[len(old_pref):]
                    changed = True
                elif not is_folder and nested == old_rel:
                    s["nested"] = new_rel
                    changed = True
            if changed:
                with open(full, "w", encoding="utf-8") as f:
                    json.dump(doc, f, ensure_ascii=False)


# ---- custom card order: a hidden sidecar mapping folder -> ordered item paths ----
# scan()/list_folders ignore dotfiles, so `.order.json` never shows up as a note or folder.
def _order_file():
    return os.path.join(LIBRARY, ".order.json")


def read_order():
    try:
        with open(_order_file(), "r", encoding="utf-8") as f:
            o = json.load(f)
            return o if isinstance(o, dict) else {}
    except (OSError, ValueError):
        return {}


def write_order(o):
    with open(_order_file(), "w", encoding="utf-8") as f:
        json.dump(o, f, ensure_ascii=False, indent=1)


# ---- trash: deletes move here (a hidden folder scan() ignores) so they can be restored ----
def _trash_dir():
    d = os.path.join(LIBRARY, ".trash")
    os.makedirs(d, exist_ok=True)
    return d


def _trash_manifest():
    try:
        with open(os.path.join(_trash_dir(), "manifest.json"), "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


def _write_trash_manifest(items):
    with open(os.path.join(_trash_dir(), "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=1)


def move_to_trash(abs_path, rel_path, is_folder):
    """Move a file/folder into .trash/<id>/ and record how to restore it. Returns the trash id."""
    tid = uuid.uuid4().hex[:12]
    container = os.path.join(_trash_dir(), tid)
    os.makedirs(container, exist_ok=True)
    name = os.path.basename(rel_path.rstrip("/"))
    shutil.move(abs_path, os.path.join(container, name))
    items = _trash_manifest()
    items.append({"id": tid, "orig": rel_path, "name": name, "folder": bool(is_folder),
                  "deletedAt": datetime.now(timezone.utc).isoformat()})
    _write_trash_manifest(items)
    return tid


def restore_from_trash(tid):
    """Move a trashed item back to its original path (suffixing if taken). Returns the new rel path."""
    items = _trash_manifest()
    entry = next((e for e in items if e["id"] == tid), None)
    if not entry:
        return None, "not in trash"
    src = os.path.join(_trash_dir(), tid, entry["name"])
    if not os.path.exists(src):
        _write_trash_manifest([e for e in items if e["id"] != tid])
        return None, "trashed item is missing"
    dest = safe_join(entry["orig"])
    if dest is None:
        return None, "bad original path"
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if os.path.exists(dest):                       # original slot taken → restore under a fresh name
        # a folder name has no extension — splitting "notes.v2" would misplace the suffix
        stem, ext = (entry["name"], "") if entry.get("folder") else os.path.splitext(entry["name"])
        dest = os.path.join(os.path.dirname(dest), unique_in(os.path.dirname(dest), stem + " (restored)" + ext))
    shutil.move(src, dest)
    shutil.rmtree(os.path.join(_trash_dir(), tid), ignore_errors=True)
    _write_trash_manifest([e for e in items if e["id"] != tid])
    scan()
    return os.path.relpath(dest, LIBRARY).replace(os.sep, "/"), None


def purge_trash(tid=None):
    """Permanently delete one trashed item (tid) or everything (tid=None).
    Returns the number of entries removed, or None if tid wasn't found."""
    items = _trash_manifest()
    if tid is None:
        for e in items:
            shutil.rmtree(os.path.join(_trash_dir(), e["id"]), ignore_errors=True)
        _write_trash_manifest([])
        return len(items)
    entry = next((e for e in items if e["id"] == tid), None)
    if entry is None:
        return None
    shutil.rmtree(os.path.join(_trash_dir(), tid), ignore_errors=True)
    _write_trash_manifest([e for e in items if e["id"] != tid])
    return 1


def public_note(e):
    return {k: e[k] for k in ("path", "folder", "filename", "type", "title", "snippet", "size", "nests")}


def under(folder, e):
    """Is note `e` inside `folder` (or any nested subfolder)?"""
    if folder == "":
        return True
    return e["folder"] == folder or e["folder"].startswith(folder + "/")


# --------------------------------------------------------------------------- #
# Filesystem helpers
# --------------------------------------------------------------------------- #

def safe_join(rel):
    """Resolve a library-relative path, refusing anything that escapes LIBRARY."""
    rel = (rel or "").replace("\\", "/").lstrip("/")
    target = os.path.normpath(os.path.join(LIBRARY, rel))
    base = os.path.abspath(LIBRARY)
    if target != base and not target.startswith(base + os.sep):
        return None
    return target


def clean_name(name):
    """Strip only path-breaking characters — keep '+', '#', spaces, unicode, etc."""
    name = (name or "").replace("\x00", "")
    name = re.sub(r"[/\\\x00-\x1f]", "_", name)   # no separators / control chars
    name = name.strip().strip(".")                # no leading/trailing dots or spaces
    return name if name not in ("", ".", "..") else "untitled"


def safe_filename(name):
    name = os.path.basename((name or "note.html").replace("\\", "/"))
    name = clean_name(name)
    if not name.lower().endswith((".html", ".htm")):
        name += ".html"
    return name


def unique_in(folder_abs, filename):
    base, ext = os.path.splitext(filename)
    candidate, i = filename, 1
    while os.path.exists(os.path.join(folder_abs, candidate)):
        candidate = f"{base}-{i}{ext}"
        i += 1
    return candidate


# --------------------------------------------------------------------------- #
# HTTP handler
# --------------------------------------------------------------------------- #

class Handler(BaseHTTPRequestHandler):
    server_version = "HTMLOrganiser/1.0"

    def log_message(self, *args):
        pass  # keep the console quiet

    # -- low level ---------------------------------------------------------- #
    def _send(self, code, body=b"", ctype="application/octet-stream"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # Local tool that's edited live — never let the browser serve a stale page/script/style,
        # so a plain refresh always shows the latest changes (no hard-reload needed).
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, ensure_ascii=False),
                   "application/json; charset=utf-8")

    def _body_json(self):
        n = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(n) if n else b""
        return json.loads(raw.decode("utf-8")) if raw else {}

    def _serve_file(self, filepath):
        if not filepath or not os.path.isfile(filepath):
            return self._json(404, {"error": "not found"})
        if filepath.endswith(".mmap"):
            ctype = "application/json; charset=utf-8"
        else:
            ctype = mimetypes.guess_type(filepath)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
        with open(filepath, "rb") as f:
            self._send(200, f.read(), ctype)

    # -- routing ------------------------------------------------------------ #
    def do_GET(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        qs = parse_qs(parsed.query)

        if path == "/":
            return self._serve_file(os.path.join(WEB, "index.html"))
        if path == "/api/library":
            return self._api_library()
        if path == "/api/search":
            return self._api_search(qs)
        if path == "/api/trash":
            return self._api_trash()
        if path.startswith("/web/"):
            return self._serve_file(safe_join_in(WEB, path[len("/web/"):]))
        if path.startswith("/library/"):
            return self._serve_file(safe_join(path[len("/library/"):]))
        return self._json(404, {"error": "not found"})

    do_HEAD = do_GET   # _send already skips the body for HEAD

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/upload":
                return self._api_upload()
            if path == "/api/mkdir":
                return self._api_mkdir()
            if path == "/api/rename":
                return self._api_rename()
            if path == "/api/move":
                return self._api_move()
            if path == "/api/order":
                return self._api_order()
            if path == "/api/mindmap":
                return self._api_new_mindmap()
            if path == "/api/mindmap/save":
                return self._api_save_mindmap()
            if path == "/api/restore":
                return self._api_restore()
        except Exception as e:  # noqa: BLE001 — surface errors to the UI
            return self._json(400, {"error": str(e)})
        return self._json(404, {"error": "not found"})

    def do_DELETE(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        try:
            if parsed.path == "/api/note":
                return self._api_delete(qs)
            if parsed.path == "/api/folder":
                return self._api_delete_folder(qs)
            if parsed.path == "/api/trash":
                return self._api_purge_trash(qs)
        except Exception as e:  # noqa: BLE001
            return self._json(400, {"error": str(e)})
        return self._json(404, {"error": "not found"})

    # -- API ---------------------------------------------------------------- #
    def _api_library(self):
        scan()
        with _lock:
            notes = [public_note(e) for e in _cache.values()]
        notes.sort(key=lambda n: n["title"].lower())
        return self._json(200, {"folders": list_folders(), "notes": notes, "order": read_order()})

    def _api_search(self, qs):
        scan()
        q = (qs.get("q", [""])[0] or "").strip().lower()
        folder = qs.get("folder", [""])[0]
        scope = qs.get("scope", ["current"])[0]
        terms = [t for t in q.split() if t]
        results = []
        if terms:
            with _lock:
                for e in _cache.values():
                    if scope == "current" and not under(folder, e):
                        continue
                    if all(t in e["text"] for t in terms):
                        results.append(public_note(e))
        results.sort(key=lambda n: n["title"].lower())
        return self._json(200, {"notes": results})

    def _api_upload(self):
        data = self._body_json()
        content = data.get("content")
        if not isinstance(content, str) or not content.strip():
            return self._json(400, {"error": "missing 'content'"})
        folder_abs = safe_join(data.get("folder", ""))
        if folder_abs is None:
            return self._json(400, {"error": "bad folder"})
        os.makedirs(folder_abs, exist_ok=True)
        fn = unique_in(folder_abs, safe_filename(data.get("filename")))
        with open(os.path.join(folder_abs, fn), "w", encoding="utf-8") as f:
            f.write(content)
        scan()
        rel = os.path.relpath(os.path.join(folder_abs, fn), LIBRARY).replace(os.sep, "/")
        return self._json(201, {"ok": True, "filename": fn, "path": rel})

    def _api_mkdir(self):
        data = self._body_json()
        parent = safe_join(data.get("parent", ""))
        raw = (data.get("name") or "").strip()
        if parent is None or not raw:
            return self._json(400, {"error": "bad folder name"})
        name = clean_name(raw)
        target = os.path.join(parent, name)
        os.makedirs(target, exist_ok=True)
        return self._json(201, {"ok": True})

    def _api_delete(self, qs):
        target = safe_join(qs.get("path", [""])[0])
        if target is None or not os.path.isfile(target):
            return self._json(404, {"error": "not found"})
        rel = os.path.relpath(target, LIBRARY).replace(os.sep, "/")
        tid = move_to_trash(target, rel, False)
        scan()
        return self._json(200, {"ok": True, "trashId": tid})

    def _api_delete_folder(self, qs):
        target = safe_join(qs.get("path", [""])[0])
        if target is None or not os.path.isdir(target):
            return self._json(404, {"error": "folder not found"})
        if os.path.abspath(target) == os.path.abspath(LIBRARY):
            return self._json(400, {"error": "cannot delete the library root"})
        rel = os.path.relpath(target, LIBRARY).replace(os.sep, "/")
        tid = move_to_trash(target, rel, True)
        scan()
        return self._json(200, {"ok": True, "trashId": tid})

    def _api_trash(self):
        items = sorted(_trash_manifest(), key=lambda e: e.get("deletedAt", ""), reverse=True)
        return self._json(200, {"items": items})

    def _api_purge_trash(self, qs):
        """Permanently delete one trashed item (?id=…) or everything (?all=1)."""
        tid = qs.get("id", [None])[0]
        if tid:
            if purge_trash(tid) is None:
                return self._json(404, {"error": "not in trash"})
            return self._json(200, {"ok": True})
        if qs.get("all", [""])[0]:
            return self._json(200, {"ok": True, "purged": purge_trash(None)})
        return self._json(400, {"error": "need id or all=1"})

    def _api_restore(self):
        data = self._body_json()
        rel, err = restore_from_trash(data.get("id"))
        if err:
            return self._json(404, {"error": err})
        return self._json(200, {"ok": True, "path": rel})

    def _api_rename(self):
        data = self._body_json()
        kind = data.get("type")
        name = (data.get("name") or "").strip()
        if not name:
            return self._json(400, {"error": "name cannot be empty"})

        if kind == "folder":
            src = safe_join(data.get("path", ""))
            if src is None or not os.path.isdir(src) or os.path.abspath(src) == os.path.abspath(LIBRARY):
                return self._json(404, {"error": "folder not found"})
            clean = clean_name(name)
            dst = os.path.join(os.path.dirname(src), clean)
            # On case-insensitive filesystems (e.g. macOS), a case-only rename like
            # "Password"->"password" has dst resolve to the same folder — allow it.
            same = (os.path.abspath(dst) == os.path.abspath(src)
                    or (os.path.exists(dst) and os.path.samefile(dst, src)))
            if not same and os.path.exists(dst):
                return self._json(409, {"error": "a folder with that name already exists"})
            os.rename(src, dst)
            old_rel = data["path"].strip("/")
            parent = os.path.dirname(old_rel)
            new_rel = (parent + "/" + clean) if parent else clean
            rewrite_nested_prefix(old_rel, new_rel)   # keep diagrams' child links pointing at the moved files
            scan()
            return self._json(200, {"ok": True, "path": new_rel})

        if kind == "note":
            target = safe_join(data.get("path", ""))
            if target is None or not os.path.isfile(target):
                return self._json(404, {"error": "note not found"})
            with open(target, "r", encoding="utf-8", errors="replace") as f:
                content = f.read()
            # Build the new content BEFORE opening for write: open(..., "w") truncates
            # immediately, so an error in set_title would wipe the note.
            new_content = set_title(content, name)
            with open(target, "w", encoding="utf-8") as f:
                f.write(new_content)
            scan()
            return self._json(200, {"ok": True})

        if kind == "mindmap":
            target = safe_join(data.get("path", ""))
            if target is None or not os.path.isfile(target):
                return self._json(404, {"error": "mindmap not found"})
            try:
                with open(target, "r", encoding="utf-8") as f:
                    doc = json.load(f)
            except ValueError:
                doc = {"type": "mindmap", "nodes": [], "edges": []}
            doc["title"] = name
            with open(target, "w", encoding="utf-8") as f:
                json.dump(doc, f, ensure_ascii=False, indent=2)
            scan()
            return self._json(200, {"ok": True})

        return self._json(400, {"error": "unknown rename type"})

    def _api_move(self):
        """Move a note or folder into a different parent folder (drag-and-drop).
        `src` = the item's current rel path; `dest` = the destination folder ('' = root)."""
        data = self._body_json()
        src = safe_join(data.get("src", ""))
        dest = safe_join(data.get("dest", ""))
        if src is None or dest is None:
            return self._json(400, {"error": "bad path"})
        if not os.path.exists(src):
            return self._json(404, {"error": "item not found"})
        if os.path.abspath(src) == os.path.abspath(LIBRARY):
            return self._json(400, {"error": "cannot move the library root"})
        if not os.path.isdir(dest):
            return self._json(400, {"error": "destination folder not found"})

        src_abs, dest_abs = os.path.abspath(src), os.path.abspath(dest)
        is_folder = os.path.isdir(src_abs)
        # Already sitting directly in the destination → nothing to do.
        if os.path.dirname(src_abs) == dest_abs:
            rel = os.path.relpath(src_abs, LIBRARY).replace(os.sep, "/")
            return self._json(200, {"ok": True, "path": rel, "noop": True})
        # A folder can't be moved into itself or one of its own descendants.
        if is_folder and (dest_abs == src_abs or dest_abs.startswith(src_abs + os.sep)):
            return self._json(400, {"error": "can't move a folder into itself"})

        name = unique_in(dest, os.path.basename(src_abs))   # suffix on collision; never overwrite
        dst_full = os.path.join(dest, name)
        old_rel = os.path.relpath(src_abs, LIBRARY).replace(os.sep, "/")
        shutil.move(src_abs, dst_full)
        new_rel = os.path.relpath(dst_full, LIBRARY).replace(os.sep, "/")
        rewrite_nested_prefix(old_rel, new_rel, is_folder)   # keep diagrams' child links pointing at it
        scan()
        return self._json(200, {"ok": True, "path": new_rel})

    def _api_order(self):
        """Persist a custom card order for one section of one folder (drag-to-reorder).
        `folder` = the parent ('' = root), `kind` = 'folders' | 'notes', `order` = ordered paths."""
        data = self._body_json()
        folder = data.get("folder") or ""
        kind = data.get("kind")
        order = data.get("order")
        if kind not in ("folders", "notes") or not isinstance(order, list):
            return self._json(400, {"error": "bad order payload"})
        allo = read_order()
        node = allo.get(folder) if isinstance(allo.get(folder), dict) else {}
        node[kind] = [p for p in order if isinstance(p, str)]
        allo[folder] = node
        write_order(allo)
        return self._json(200, {"ok": True})

    def _api_new_mindmap(self):
        data = self._body_json()
        folder_abs = safe_join(data.get("folder", ""))
        if folder_abs is None:
            return self._json(400, {"error": "bad folder"})
        raw = (data.get("name") or "Untitled map").strip() or "Untitled map"
        title = raw[:-5] if raw.lower().endswith(".mmap") else raw
        fn = clean_name(raw)
        if not fn.lower().endswith(".mmap"):
            fn += ".mmap"
        os.makedirs(folder_abs, exist_ok=True)
        fn = unique_in(folder_abs, fn)
        doc = {"type": "mindmap", "version": 2, "title": title, "shapes": [], "connectors": []}
        with open(os.path.join(folder_abs, fn), "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
        scan()
        folder = (data.get("folder", "") or "").strip("/")
        return self._json(201, {"ok": True, "path": (folder + "/" + fn) if folder else fn})

    def _api_save_mindmap(self):
        data = self._body_json()
        target = safe_join(data.get("path", ""))
        if target is None or not os.path.isfile(target):
            return self._json(404, {"error": "mindmap not found"})
        if not target.lower().endswith(".mmap"):     # never let a diagram save clobber an HTML note
            return self._json(400, {"error": "not a mindmap file"})
        doc = data.get("data")
        if not isinstance(doc, dict):
            return self._json(400, {"error": "bad mindmap data"})
        with open(target, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
        scan()
        return self._json(200, {"ok": True})


def safe_join_in(base, rel):
    rel = (rel or "").replace("\\", "/").lstrip("/")
    target = os.path.normpath(os.path.join(base, rel))
    base = os.path.abspath(base)
    if target != base and not target.startswith(base + os.sep):
        return None
    return target


def main():
    scan()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://localhost:{PORT}"
    print(f"HTML Organiser  →  {url}")
    print(f"Library folder  →  {LIBRARY}")
    print("Ctrl+C to stop.")
    if not os.environ.get("HTML_ORG_NO_OPEN"):
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
        server.shutdown()


if __name__ == "__main__":
    main()
