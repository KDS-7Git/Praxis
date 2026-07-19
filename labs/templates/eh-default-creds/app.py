#!/usr/bin/env python3
"""
Praxis lab: Default Credentials.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The "AcmeCMS"
admin panel was deployed but the vendor's factory-default administrator account
(admin / admin) was never changed. The product's own setup guide is served at
/readme and documents those defaults, so anyone who identifies the product can
log straight in and read the flag.

The secure version forces a password change on first boot and never ships a
shared, guessable default — shown in the lab guide.
"""
import os
from html import escape
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# --- The vendor's factory-default administrator account. Documented in /readme,
# --- and never changed by the operator who deployed this instance. ---
DEFAULT_USER = "admin"
DEFAULT_PASS = "admin"

# Well-known defaults we also accept, since these are the first guesses any
# attacker (or default-credential scanner) would try for such a panel.
WELL_KNOWN = {
    ("admin", "admin"),
    ("admin", "password"),
}

# Opaque token that marks an authenticated dashboard session. In a real app this
# would be a random per-session id; here a fixed marker keeps the lab simple.
AUTH_TOKEN = "acmecms-authenticated"

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>AcmeCMS 4.2 &mdash; Administrator Console</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:400px}}
 .brand{{display:flex;align-items:center;gap:10px;margin:0 0 4px}}
 .logo{{width:26px;height:26px;border-radius:6px;background:linear-gradient(135deg,#5bc5ff,#3fb950)}}
 h1{{font-size:1.1rem;margin:0}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:4px 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 a{{color:#5bc5ff}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 code{{font-family:ui-monospace,monospace;word-break:break-all}}
 .foot{{margin-top:16px;color:#6b7684;font-size:.72rem}}
</style></head><body><div class="box">
 <div class="brand"><span class="logo"></span><h1>AcmeCMS</h1></div>
 <p class="sub">Administrator Console &middot; v4.2.1</p>
 {body}
 <p class="foot">AcmeCMS is a product of Acme Digital, Inc. New install?
   See the <a href="/readme">setup guide</a>.</p>
</div></body></html>"""

LOGIN_FORM = """<form method="POST" action="/login">
   <label>Username</label><input name="username" autofocus autocomplete="off">
   <label>Password</label><input name="password" type="password" autocomplete="off">
   <button type="submit">Sign in</button>
 </form>
 <!-- DEPLOY CHECKLIST (AcmeCMS): [x] DB migrated  [x] TLS  [ ] CHANGE FACTORY
      ADMIN PASSWORD before go-live. Factory defaults are in the setup guide
      at /readme. TODO(ops): rotate creds -- panel is currently on defaults. -->"""

README = """AcmeCMS 4.2 -- Installation & First-Run Setup Guide
====================================================

Thank you for installing AcmeCMS, the lightweight content platform by
Acme Digital, Inc.

1. Point your database connection string at your instance and run the
   migrations (already done for this appliance image).

2. Open the Administrator Console at /login and sign in with the built-in
   factory administrator account:

        Username: admin
        Password: admin

3. IMPORTANT: On first login you MUST change the administrator password from
   the factory default. Leaving the default in place allows anyone who knows
   this product to take over your console.

   (Known bug AC-4471: on this build the "force password change on first login"
    prompt does not fire, so the default remains active until changed manually.)

Support: support@acme.example -- quote your product name "AcmeCMS 4.2".
"""

DASHBOARD = """<div class="msg ok">
   <b>Signed in as admin.</b> Welcome to the AcmeCMS Administrator Console.
 </div>
 <p style="margin-top:14px;color:#9aa7b4;font-size:.85rem">Secret console token
   (flag): <code>{flag}</code></p>
 <p style="margin-top:6px;color:#6b7684;font-size:.75rem">Reminder: change the
   default administrator password immediately.</p>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, ctype="text/html; charset=utf-8", set_cookie=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        if set_cookie is not None:
            self.send_header("Set-Cookie", set_cookie + "; Path=/")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):  # quiet
        pass

    def _is_authed(self):
        raw = self.headers.get("Cookie", "")
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            return False
        return "auth" in jar and jar["auth"].value == AUTH_TOKEN

    def do_GET(self):
        path = urlparse(self.path).path

        if path == "/health":
            return self._send("ok", ctype="text/plain")

        if path in ("/readme", "/docs"):
            return self._send(README, ctype="text/plain; charset=utf-8")

        if path == "/dashboard":
            if self._is_authed():
                return self._send(PAGE.format(body=DASHBOARD.format(flag=escape(FLAG))))
            return self._send(
                PAGE.format(body='<div class="msg err">Not signed in.</div>' + LOGIN_FORM),
                code=401,
            )

        # "/" and "/login" both render the branded login screen.
        return self._send(PAGE.format(body=LOGIN_FORM))

    def do_POST(self):
        if urlparse(self.path).path != "/login":
            return self._send(PAGE.format(body=LOGIN_FORM), code=404)

        length = int(self.headers.get("Content-Length", 0))
        data = parse_qs(self.rfile.read(length).decode())
        username = data.get("username", [""])[0]
        password = data.get("password", [""])[0]

        # --- VULNERABLE: the account still uses the shipped factory defaults. ---
        if (username, password) in WELL_KNOWN or (
            username == DEFAULT_USER and password == DEFAULT_PASS
        ):
            body = DASHBOARD.format(flag=escape(FLAG))
            return self._send(PAGE.format(body=body), set_cookie="auth=" + AUTH_TOKEN)

        body = ('<div class="msg err">Invalid credentials.</div>' + LOGIN_FORM)
        return self._send(PAGE.format(body=body), code=401)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
