#!/usr/bin/env python3
"""
Praxis lab: Insecure Deserialization — Pickle Privilege Escalation.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The app stores your
session profile in a cookie as base64(pickle.dumps({...})) and, on /dashboard, does
pickle.loads on whatever cookie you send back — trusting client-controlled data. By
crafting a pickle whose "is_admin" is True you promote yourself to admin and reveal
the flag. (In the real world, pickle.loads on untrusted input is far worse than
privilege escalation: it allows arbitrary code execution.)

The secure version never unpickles untrusted data — it uses a signed JSON token —
shown in the lab guide.
"""
import base64
import os
import pickle
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")


def make_profile(user, is_admin):
    """Serialize a profile the way the app hands it to the client: base64(pickle)."""
    return base64.b64encode(pickle.dumps({"user": user, "is_admin": is_admin})).decode()


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Acme Portal</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:460px;max-width:92vw}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a.btn,button{{display:inline-block;margin-top:14px;padding:10px 14px;border:0;border-radius:8px;
   background:#5bc5ff;color:#06121c;font-weight:600;cursor:pointer;text-decoration:none}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 code{{font-family:ui-monospace,monospace;word-break:break-all}}
 .hint{{margin-top:14px;color:#9aa7b4;font-size:.78rem;line-height:1.5}}
</style></head><body><div class="box">
 <h1>Acme Portal</h1><p class="sub">Your session profile is stored in the <code>profile</code> cookie.</p>
 <a class="btn" href="/dashboard">Go to dashboard</a>
 {message}
 <p class="hint">We issued you a guest <code>profile</code> cookie: a base64-encoded
   pickled object. The dashboard unpickles it to decide what you can see. Only
   <b>admin</b> profiles get the flag.</p>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, extra_headers=None):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        for k, v in (extra_headers or []):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body.encode() if isinstance(body, str) else body)

    def log_message(self, *a):  # quiet
        pass

    def _cookies(self):
        jar = {}
        for part in self.headers.get("Cookie", "").split(";"):
            if "=" in part:
                k, v = part.split("=", 1)
                jar[k.strip()] = v.strip()
        return jar

    def do_GET(self):
        path = urlparse(self.path).path

        if path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            return self.wfile.write(b"ok")

        if path == "/dashboard":
            token = self._cookies().get("profile", "")
            if not token:
                msg = ('<div class="msg err">No <code>profile</code> cookie found. '
                       "Visit the home page first to get one.</div>")
                return self._send(PAGE.format(message=msg))
            # --- VULNERABLE: unpickle whatever the client put in the cookie. The server
            # trusts client-controlled serialized data. ---
            try:
                obj = pickle.loads(base64.b64decode(token))
            except Exception as e:  # noqa: BLE001 — malformed cookie
                msg = ('<div class="msg err">Could not read your profile cookie: '
                       + escape(str(e)) + "</div>")
                return self._send(PAGE.format(message=msg))

            user = obj.get("user", "?") if isinstance(obj, dict) else "?"
            is_admin = bool(obj.get("is_admin")) if isinstance(obj, dict) else False

            if is_admin:
                msg = ('<div class="msg ok">Welcome, admin <b>' + escape(str(user))
                       + "</b>! Flag: <code>" + escape(FLAG) + "</code></div>")
            else:
                msg = ('<div class="msg err">Logged in as <b>' + escape(str(user))
                       + "</b> (guest). Only <b>admin</b> profiles can see the flag.</div>")
            return self._send(PAGE.format(message=msg))

        # Home page: hand the visitor a fresh guest profile cookie.
        cookie = make_profile("guest", False)
        return self._send(
            PAGE.format(message=""),
            extra_headers=[("Set-Cookie", "profile=" + cookie + "; Path=/")],
        )


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
