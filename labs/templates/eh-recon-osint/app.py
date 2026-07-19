#!/usr/bin/env python3
"""
Praxis lab: Recon — Footprinting the Target.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. A normal-looking
corporate site leaks a chain of reconnaissance breadcrumbs: /robots.txt names a
left-behind backup file, an HTML comment on the homepage hints at a pre-launch
backup, a custom response header (X-Backend-Server) leaks internal infrastructure
naming, and /backup.txt (deploy notes that should never have shipped) discloses
the EXACT hidden staging path. That staging area has no authentication, so anyone
who methodically enumerates these clues can browse to it and read the flag.

The lesson: information disclosure + security-by-obscurity. Hiding a URL is not
access control, and pre-launch/dev artifacts must never reach production.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The "hidden" staging area. It is only hidden — never protected.
STAGING_PATH = "/staging-7f3a"

# Leaked robots.txt: it points a spotlight straight at the artifacts we tried to
# keep private. It does NOT name the staging path directly — the learner must read
# the backup file to recover that.
ROBOTS = (
    "User-agent: *\n"
    "Disallow: /internal-tools/\n"
    "Disallow: /backup.txt\n"
    "# QA note: pre-launch artifacts must be removed before go-live\n"
)

# Deploy notes that were never meant to ship. This is the file that discloses the
# exact staging path.
BACKUP = (
    "# ---- deployment notes (DO NOT COMMIT) ----\n"
    "# environment map for acme-robotics.test\n"
    "#\n"
    "# prod   : /var/www/site            -> web-prod-02\n"
    "# staging: pre-release QA build lives at " + STAGING_PATH + "/\n"
    "#          (mirror of prod, no auth yet — TODO: add basic-auth before launch)\n"
    "# backend: internal hostname is web-prod-02, see X-Backend-Server header\n"
    "#\n"
    "# migrate + purge this file before go-live. -- devops\n"
)

HOME = """<!doctype html><html><head><meta charset="utf-8">
<title>Acme Robotics</title>
<!-- DEV NOTE(devops): pre-launch backup of the deploy config was left at
     /backup.txt so QA can diff environments. See /robots.txt for what we
     asked crawlers to skip. Remove both before go-live. -->
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0}
 .wrap{max-width:680px;margin:0 auto;padding:48px 24px}
 h1{font-size:1.6rem;margin:0 0 6px}
 p.sub{color:#9aa7b4;margin:0 0 24px}
 .card{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:22px 24px;margin:14px 0}
 h2{font-size:1.05rem;margin:0 0 8px}
 p{line-height:1.55;color:#cdd8e3;margin:0}
 a{color:#5bc5ff}
 .note{font-size:.8rem;color:#8f9dab;border-left:3px solid #28313d;padding-left:12px;margin-top:8px}
</style></head><body><div class="wrap">
 <h1>Acme Robotics</h1>
 <p class="sub">Industrial automation and warehouse robotics since 2009</p>
 <div class="card"><h2>What we do</h2>
   <p>We design autonomous mobile robots and fleet-management software for
      distribution centres. Trusted by logistics teams worldwide.</p></div>
 <div class="card"><h2>Careers</h2>
   <p>We are hiring embedded and controls engineers. Say hello at
      careers@acme-robotics.test.</p></div>
 <div class="card"><h2>Security &amp; scope</h2>
   <p>This host is an isolated Praxis training target. Testing is authorised
      ONLY against this container. Reconnaissance and access must stay within
      this lab's scope — never point these techniques at systems you do not
      own or have explicit written permission to test.</p>
   <p class="note">Tip for learners: good recon is methodical. Enumerate the
      predictable low-hanging files first, then chain what they reveal.</p></div>
</div></body></html>"""

STAGING = """<!doctype html><html><head><meta charset="utf-8">
<title>Acme Robotics — Staging</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:560px}
 h1{font-size:1.1rem;margin:0 0 4px}
 p.sub{color:#9aa7b4;font-size:.82rem;margin:6px 0 0}
 .banner{margin:8px 0 14px;padding:8px 10px;border-radius:8px;font-size:.8rem;
   background:rgba(210,153,34,.12);border:1px solid #9e7b1f;color:#e3b341}
 .msg{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.9rem;
   background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}
 code{font-family:ui-monospace,monospace}
</style></head><body><div class="box">
 <h1>Pre-release QA Build</h1>
 <p class="sub">staging mirror of production — internal use only</p>
 <div class="banner">WARNING: this environment is not linked publicly and has
   no authentication yet. If you reached it from the internet, our recon
   hygiene failed.</div>
 <p>You footprinted the target, chained the clues, and found the unlinked
    staging area. That is the whole exercise.</p>
 <div class="msg">Flag: <code>__FLAG__</code></div>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        # Custom header that leaks internal infrastructure naming — a recon clue.
        self.send_header("X-Backend-Server", "web-prod-02")
        self.send_header("X-Env", "production")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):  # quiet
        pass

    def do_HEAD(self):
        # Support `curl -I` so learners can inspect the leaky headers.
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("X-Backend-Server", "web-prod-02")
        self.send_header("X-Env", "production")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0].rstrip("/")
        if path == "":
            path = "/"

        if path == "/health":
            return self._send("ok", ctype="text/plain; charset=utf-8")
        if path == "/robots.txt":
            return self._send(ROBOTS, ctype="text/plain; charset=utf-8")
        if path == "/backup.txt":
            return self._send(BACKUP, ctype="text/plain; charset=utf-8")
        # A disallowed decoy path: named in robots.txt but holds nothing useful,
        # to teach that Disallow entries are leads, not guarantees.
        if path == "/internal-tools":
            return self._send(
                "<h1>403 Forbidden</h1><p>Internal tools are access-controlled.</p>",
                code=403,
            )
        # No auth check on staging — reaching the URL is all it takes. That is the bug.
        if path == STAGING_PATH:
            return self._send(STAGING.replace("__FLAG__", escape(FLAG)))
        if path == "/":
            return self._send(HOME)
        self._send("<h1>404 Not Found</h1>", code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
