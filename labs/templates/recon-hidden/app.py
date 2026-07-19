#!/usr/bin/env python3
"""
Praxis lab: Recon / hidden endpoint.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The site looks
ordinary, but /robots.txt lists a "secret" admin path in a Disallow rule (and the
homepage source hints at it in an HTML comment). That path has NO authentication,
so anyone who reads robots.txt or the page source can open it and read the flag.
This is security-by-obscurity: hiding a URL is not access control.

The secure version puts real authorization on sensitive endpoints — shown in the
guide.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The "hidden" admin path. It is only hidden — never protected.
SECRET_PATH = "/admin-panel-x7k2"

ROBOTS = "User-agent: *\nDisallow: " + SECRET_PATH + "\n"

HOME = """<!doctype html><html><head><meta charset="utf-8">
<title>Sunrise Bakery</title>
<!-- TODO(devops): the internal dashboard is not linked anywhere public;
     see /robots.txt before go-live so crawlers skip it. -->
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0}
 .wrap{max-width:640px;margin:0 auto;padding:48px 24px}
 h1{font-size:1.6rem;margin:0 0 6px}
 p.sub{color:#9aa7b4;margin:0 0 24px}
 .card{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:22px 24px;margin:14px 0}
 h2{font-size:1.05rem;margin:0 0 8px}
 p{line-height:1.55;color:#cdd8e3;margin:0}
 a{color:#5bc5ff}
</style></head><body><div class="wrap">
 <h1>Sunrise Bakery</h1>
 <p class="sub">Fresh sourdough, cakes, and pastries since 2011</p>
 <div class="card"><h2>Our story</h2>
   <p>We are a small neighbourhood bakery. Every loaf is hand-shaped and baked
      before dawn. Drop by for a coffee and a cinnamon roll.</p></div>
 <div class="card"><h2>Opening hours</h2>
   <p>Mon-Sat 7:00-18:00, Sunday 8:00-13:00.</p></div>
 <div class="card"><h2>Find us</h2>
   <p>12 Maple Street. Call ahead for large orders.</p></div>
</div></body></html>"""

PANEL = """<!doctype html><html><head><meta charset="utf-8">
<title>Internal Dashboard</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:520px}
 h1{font-size:1.1rem;margin:0 0 4px}
 .msg{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.9rem;
   background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}
 code{font-family:ui-monospace,monospace}
 p.sub{color:#9aa7b4;font-size:.82rem;margin:6px 0 0}
</style></head><body><div class="box">
 <h1>Internal Dashboard</h1>
 <p class="sub">Employees only — you should not be able to reach this.</p>
 <div class="msg">Unauthenticated admin access. Flag: <code>__FLAG__</code></div>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):  # quiet
        pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/health"):
            return self._send("ok", ctype="text/plain; charset=utf-8")
        if path == "/robots.txt":
            return self._send(ROBOTS, ctype="text/plain; charset=utf-8")
        # No auth check — reaching the URL is all it takes. That is the bug.
        if path == SECRET_PATH:
            return self._send(PANEL.replace("__FLAG__", escape(FLAG)))
        if path == "/":
            return self._send(HOME)
        self._send("<h1>404 Not Found</h1>", code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
