#!/usr/bin/env python3
"""
Praxis lab: Broken Auth — Unsigned Session Cookie.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. Visiting '/' sets a
`session` cookie that is nothing more than base64(JSON) describing who you are. The
'/admin' handler decodes that cookie and trusts its `role` field with no signature
or verification. Forge a cookie claiming role=="admin" to reveal the flag.

The secure version signs (HMAC) or encrypts the session, or stores it server-side —
shown in the lab guide.
"""
import base64
import json
import os
from html import escape
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The default session the server hands to every new visitor: an ordinary "guest".
GUEST_SESSION = {"user": "guest", "role": "user"}


def encode_session(obj):
    """base64(JSON) — an ENCODING, not a signature. There is no integrity here."""
    raw = json.dumps(obj).encode()
    return base64.b64encode(raw).decode()


def decode_session(value):
    """Reverse of encode_session. Returns the parsed dict, or None if unparseable."""
    try:
        raw = base64.b64decode(value.encode())
        obj = json.loads(raw.decode())
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    return None


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>VaultCorp — Members Area</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:400px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a.btn{{display:inline-block;margin-top:8px;padding:10px 14px;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;text-decoration:none}}
 .msg{{margin-top:18px;padding:12px;border-radius:8px;font-size:.9rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 code{{font-family:ui-monospace,monospace;color:#9aa7b4;word-break:break-all}}
</style></head><body><div class="box">
 <h1>VaultCorp Members Area</h1>
 <p class="sub">You are signed in as <b>{who}</b> (role: <b>{role}</b>).</p>
 {body}
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, set_session=None):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        if set_session is not None:
            # Note: no Secure/HttpOnly hardening and, more importantly, no signature.
            self.send_header("Set-Cookie", "session=" + set_session + "; Path=/")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):  # quiet
        pass

    def _read_session(self):
        raw = self.headers.get("Cookie", "")
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            return None
        if "session" in jar:
            return decode_session(jar["session"].value)
        return None

    def do_GET(self):
        parsed = urlparse(self.path)

        if parsed.path == "/health":
            return self._send("ok")

        if parsed.path == "/admin":
            session = self._read_session() or {}
            who = str(session.get("user", "?"))
            role = str(session.get("role", "?"))
            # --- VULNERABLE: authorization decided purely from the unsigned cookie. ---
            if role == "admin":
                body = ('<div class="msg ok">Admin access granted. Flag: <code>'
                        + escape(FLAG) + "</code></div>")
            else:
                body = ('<div class="msg err">403 &mdash; admins only. Your cookie says '
                        'role=<code>' + escape(role) + "</code>.</div>")
            return self._send(PAGE.format(who=escape(who), role=escape(role), body=body))

        # Landing page ("/"): issue a fresh guest session cookie.
        session = self._read_session() or GUEST_SESSION
        who = str(session.get("user", "guest"))
        role = str(session.get("role", "user"))
        body = ('<p>Only administrators may enter the vault.</p>'
                '<a class="btn" href="/admin">Enter admin area</a>')
        page = PAGE.format(who=escape(who), role=escape(role), body=body)
        # Hand every new visitor the default guest cookie.
        self._send(page, set_session=encode_session(GUEST_SESSION))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
