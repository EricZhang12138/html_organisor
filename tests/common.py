"""Shared test plumbing: load the app against a throwaway temp library and
provide a live-server base class for HTTP tests.

The real `library/` is never touched — the app binds its library path from
HTML_ORG_LIBRARY at import time, which we point at a TemporaryDirectory.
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

_tmp = tempfile.TemporaryDirectory(prefix="htmlorg-test-lib-")
os.environ["HTML_ORG_LIBRARY"] = _tmp.name  # must be set before app import

_spec = importlib.util.spec_from_file_location("app", os.path.join(ROOT, "app.py"))
app = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(app)


def reset_library():
    """Empty the temp library (incl. .trash / .order.json) and the scan cache."""
    for name in os.listdir(app.LIBRARY):
        p = os.path.join(app.LIBRARY, name)
        shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
    with app._lock:
        app._cache.clear()


def write_lib(rel, content):
    """Write a file at a library-relative path, creating parent folders."""
    p = os.path.join(app.LIBRARY, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        f.write(content)
    return p


class ApiTestCase(unittest.TestCase):
    """Base for HTTP tests: one live server per class, a fresh library per test."""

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
        """Issue a request; return (status, parsed-JSON-or-bytes). Never raises on 4xx."""
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(r) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as e:
            raw = e.read()
            e.close()
            try:
                return e.code, json.loads(raw)
            except ValueError:
                return e.code, raw
        try:
            return resp.status, json.loads(raw) if raw else None
        except ValueError:
            return resp.status, raw

    def raw_get(self, path):
        """GET returning the full response object (for header / content-type checks)."""
        return urllib.request.urlopen(self.base + path)
