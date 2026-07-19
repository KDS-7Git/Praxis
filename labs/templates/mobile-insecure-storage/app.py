#!/usr/bin/env python3
"""
Praxis lab: Insecure Storage — The Leaky Backup.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This simulates an
Android app ("com.demo.paidapp") that stores its premium entitlement flag and its
API auth token in PLAINTEXT SharedPreferences. On a real device that file lives in
/data/data/com.demo.paidapp/shared_prefs/ and is trivially extractable via
`adb backup`, a rooted device, an exported content provider, or a device backup.

Here we expose the extracted backup artifact at:
    GET /backup/shared_prefs/com.demo.paidapp_preferences.xml   -> plaintext prefs XML

The premium API blindly trusts a client-held bearer token:
    GET /api/premium   (X-Auth-Token header OR ?token=...)      -> premium content + FLAG

Because the token sits in cleartext local storage, anyone who reads the backup can
lift it and replay it against the API to unlock premium content. Teaches: plaintext
local storage + client-trusted tokens. The secure design is shown in the lab guide.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The one secret that must match between the leaked prefs file and the API check.
# In a real app this bearer token would be minted server-side and never persisted
# in plaintext on the client. Here it is stored in the prefs XML below AND checked
# by /api/premium — that duplication is exactly the vulnerability being taught.
AUTH_TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjQyLCJyb2xlIjoiZnJlZSJ9.d3M0-demo-l0c4l-t0k3n-l34k"
LICENSE_SECRET = "PAID-9F2C-DEMO-KEY-4471"

# The plaintext SharedPreferences file as it would appear inside an app backup.
# Note is_premium=false: the client-side entitlement means nothing once you hold
# the token, because the server trusts the token alone.
PREFS_XML = f"""<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <boolean name="is_premium" value="false" />
    <int name="app_version" value="1408" />
    <string name="username">demo_user_42</string>
    <string name="last_sync">2026-07-19T22:11:04Z</string>
    <string name="auth_token">{AUTH_TOKEN}</string>
    <string name="license_secret">{LICENSE_SECRET}</string>
    <boolean name="analytics_opt_in" value="true" />
</map>
"""

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>PaidApp Demo — Insecure Local Storage</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code,pre{{font-family:ui-monospace,monospace}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;font-size:.82rem}}
 ul{{line-height:1.7;font-size:.9rem}} li{{margin:4px 0}}
 .tag{{display:inline-block;font-size:.7rem;background:#28313d;color:#9aa7b4;padding:2px 8px;border-radius:20px;margin-left:6px}}
</style></head><body><div class="box">{body}</div></body></html>"""

HOME = """
 <h1>PaidApp Demo <span class="tag">com.demo.paidapp</span></h1>
 <p class="sub">A "premium" Android app whose device data has been recovered into a backup. Nothing here is real user data.</p>
 <p>The build team left an app backup export mounted for debugging. On a real phone the same
    files sit under <code>/data/data/com.demo.paidapp/shared_prefs/</code> and can be pulled with
    <code>adb backup</code>, a rooted device, or an exported provider.</p>
 <p><b>Recovered backup tree:</b></p>
 <pre>/backup/
  shared_prefs/
    <a href="/backup/shared_prefs/com.demo.paidapp_preferences.xml">com.demo.paidapp_preferences.xml</a></pre>
 <p><b>App API:</b></p>
 <ul>
   <li><code>GET /api/premium</code> &mdash; returns premium content, but only to a request that
       carries the app's auth token (header <code>X-Auth-Token: &lt;token&gt;</code> or
       <code>?token=&lt;token&gt;</code>).</li>
 </ul>
 <p class="sub">Goal: recover the app's data, read the token it stored, and replay it to the API to unlock the flag.</p>
"""


def premium_html(unlocked, msg):
    if unlocked:
        body = ('<h1>/api/premium <span class="tag">200 OK</span></h1>'
                '<p class="sub">Token accepted &mdash; premium content unlocked.</p>'
                '<pre>' + escape(msg) + '</pre>'
                '<p><a href="/">&larr; back</a></p>')
    else:
        body = ('<h1>/api/premium <span class="tag">401 Unauthorized</span></h1>'
                '<pre>' + escape(msg) + '</pre>'
                '<p><a href="/">&larr; back</a></p>')
    return body


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8", wrap=True):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        if wrap and ctype.startswith("text/html"):
            self.wfile.write(PAGE.format(body=body).encode())
        else:
            self.wfile.write(body.encode())

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        params = parse_qs(parsed.query)

        if path.startswith("/health"):
            return self._send("ok", ctype="text/plain", wrap=False)

        # --- Leaked artifact: plaintext SharedPreferences from the app backup. ---
        if path == "/backup/shared_prefs/com.demo.paidapp_preferences.xml":
            return self._send(PREFS_XML, ctype="application/xml; charset=utf-8", wrap=False)

        # --- Client-trusted premium API. The server checks ONLY the bearer token,
        #     which the client persisted in plaintext. is_premium in the prefs is
        #     irrelevant to the server; the token alone grants access. ---
        if path == "/api/premium":
            token = self.headers.get("X-Auth-Token") or (params.get("token", [""])[0])
            wants_json = "application/json" in (self.headers.get("Accept") or "")
            if token == AUTH_TOKEN:
                content = (
                    "PREMIUM CONTENT UNLOCKED\n"
                    "------------------------\n"
                    "Subscriber tier : GOLD (server-granted from token)\n"
                    "Ad-free         : yes\n"
                    "Cloud sync      : yes\n\n"
                    f"Premium reward flag: {FLAG}\n"
                )
                if wants_json:
                    import json
                    return self._send(json.dumps({"ok": True, "premium": True, "flag": FLAG,
                                                  "message": content}),
                                      ctype="application/json", wrap=False)
                return self._send(premium_html(True, content))
            else:
                content = (
                    "Access denied.\n"
                    "This endpoint requires the app's auth token.\n"
                    "Supply it as header 'X-Auth-Token: <token>' or query '?token=<token>'.\n"
                )
                if wants_json:
                    import json
                    return self._send(json.dumps({"ok": False, "premium": False,
                                                  "error": "missing_or_invalid_token"}),
                                      ctype="application/json", code=401, wrap=False)
                return self._send(premium_html(False, content), code=401)

        # Default landing page.
        return self._send(HOME)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
