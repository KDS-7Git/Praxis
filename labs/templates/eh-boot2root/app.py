#!/usr/bin/env python3
"""
Praxis lab: Capstone: Boot-to-Root.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. A single-target
mini-engagement that chains the whole Ethical Hacking methodology:

  Stage 1 - RECON:    "/" leaks a hint in an HTML comment; "/robots.txt" Disallows
                      the hidden staging path "/portal".
  Stage 2 - FOOTHOLD: "/portal" hands every visitor an UNSIGNED base64(JSON) session
                      cookie ({"user":"guest","role":"guest"}). "/portal/dashboard"
                      trusts the cookie's `role` with no verification. Tamper the
                      cookie to role=="admin" to enter the authenticated area.
  Stage 3 - LOOT:     The dashboard is a "config/notes" page that leaks low-priv
                      service credentials (svcuser / a password) and documents a
                      legacy privesc: the root console key is SHA-256(svc password).
  Stage 4 - PRIVESC:  "/portal/root" is a sudo-style root console. Give it the admin
                      cookie plus ?key=<sha256 of the looted password> and cmd=getflag
                      to run as root and print the final FLAG (read from the env).

Only the final root flag is the scored flag. Intermediate stages reveal non-scored
tokens/notes. The secure fixes for every stage are in the lab guide.
"""
import base64
import hashlib
import json
import os
from html import escape
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The default session handed to every new /portal visitor: an ordinary "guest".
GUEST_SESSION = {"user": "guest", "role": "guest"}

# Stage 3 loot: a low-privilege service credential the "config" page leaks.
SVC_USER = "svcuser"
SVC_PASS = "Sup3rS3cr3t_svc!"

# Stage 4 privesc: legacy design flaw -- the root console key is just the SHA-256
# hex digest of the service password. Anyone who loots the password derives root.
ROOT_KEY = hashlib.sha256(SVC_PASS.encode()).hexdigest()

# A non-scored token dropped at each intermediate stage, to confirm progress.
FOOTHOLD_TOKEN = "praxis-stage2{cookie_tamper_foothold}"
LOOT_TOKEN = "praxis-stage3{creds_looted}"


def encode_session(obj):
    """base64(JSON) -- an ENCODING, not a signature. There is no integrity here."""
    return base64.b64encode(json.dumps(obj).encode()).decode()


def decode_session(value):
    """Reverse of encode_session. Returns the parsed dict, or None if unparseable."""
    try:
        obj = json.loads(base64.b64decode(value.encode()).decode())
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    return None


PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code,pre{{font-family:ui-monospace,monospace}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;word-break:break-all;white-space:pre-wrap}}
 input{{padding:8px 10px;border-radius:8px;border:1px solid #28313d;background:#0d1117;color:#e7eef6}}
 button{{padding:9px 14px;border:0;border-radius:8px;background:#5bc5ff;color:#06121c;font-weight:600;cursor:pointer}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;padding:10px;border-radius:8px;margin-top:14px}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149;padding:10px;border-radius:8px;margin-top:14px}}
 .tag{{display:inline-block;font-size:.72rem;color:#9aa7b4;border:1px solid #28313d;border-radius:6px;padding:2px 7px;margin-bottom:12px}}
</style></head><body><div class="box">{body}</div></body></html>"""


def render(title, body):
    return PAGE.format(title=title, body=body)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8", set_session=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        if set_session is not None:
            # No Secure/HttpOnly hardening and -- the real bug -- no signature.
            self.send_header("Set-Cookie", "portal_session=" + set_session + "; Path=/")
        self.end_headers()
        self.wfile.write(body.encode())

    def _session(self):
        jar = SimpleCookie()
        try:
            jar.load(self.headers.get("Cookie", ""))
        except Exception:
            return None
        if "portal_session" in jar:
            return decode_session(jar["portal_session"].value)
        return None

    # ------------------------------------------------------------------ GET
    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        path = u.path.rstrip("/") or "/"

        if u.path.startswith("/health"):
            return self._send("ok", ctype="text/plain")

        # Stage 1 -- recon: robots.txt leaks the hidden staging path.
        if u.path == "/robots.txt":
            return self._send(
                "User-agent: *\n"
                "Disallow: /portal\n"
                "# staging employee portal -- keep this out of the search index\n",
                ctype="text/plain",
            )

        if path == "/":
            return self._send(render("Acme Corp", (
                "<span class='tag'>public site</span>"
                "<h1>Acme Corp</h1>"
                "<p class='sub'>Corporate homepage. Nothing to see here.</p>"
                "<p>We build reliable widgets for reliable people.</p>"
                # Stage 1 recon hint: developers left a crawler note in the source.
                "<!-- devnote: crawler rules live in /robots.txt; the staging portal "
                "is Disallow-ed there so Google doesn't index it. -->"
            )))

        # Stage 2 -- foothold: portal login page. Hands out a guest session cookie.
        if path == "/portal":
            body = (
                "<span class='tag'>staging - employee portal</span>"
                "<h1>Employee Portal</h1>"
                "<p class='sub'>Authorized staff only.</p>"
                "<form method='POST' action='/portal'>"
                "<input name='u' placeholder='username'> "
                "<input name='p' type='password' placeholder='password'> "
                "<button>Sign in</button></form>"
                "<p class='sub' style='margin-top:16px'>Already on the corporate SSO? "
                "<a href='/portal/dashboard'>Go to the dashboard</a>.</p>"
            )
            return self._send(render("Employee Portal", body),
                              set_session=encode_session(GUEST_SESSION))

        # Stage 3 -- loot: authenticated dashboard / config & notes page.
        if path == "/portal/dashboard":
            s = self._session() or {}
            role = str(s.get("role", "?"))
            user = str(s.get("user", "?"))
            if role != "admin":
                return self._send(render("Dashboard", (
                    "<h1>Dashboard</h1>"
                    "<div class='err'>403 &mdash; administrators only. Your session says "
                    "role=<code>" + escape(role) + "</code>. This area needs "
                    "role=<code>admin</code>.</div>"
                )), code=403)
            body = (
                "<span class='tag'>authenticated - foothold</span>"
                "<h1>Admin Dashboard</h1>"
                "<p class='sub'>Welcome, " + escape(user) + " (role: admin).</p>"
                "<div class='ok'>Foothold established. Stage token: <code>"
                + escape(FOOTHOLD_TOKEN) + "</code></div>"
                "<h1 style='margin-top:22px;font-size:1rem'>service-config.txt</h1>"
                "<pre>"
                "# ---- Acme staging service config (DO NOT COMMIT) ----\n"
                "# Low-priv service account used by the maintenance cron:\n"
                "ssh_user = " + escape(SVC_USER) + "\n"
                "ssh_pass = " + escape(SVC_PASS) + "\n"
                "\n"
                "# ---- ops note (privesc) ----\n"
                "# The box has a legacy 'root console' at /portal/root that runs\n"
                "# maintenance commands as root. For historical reasons the console\n"
                "# key is the SHA-256 hex digest of ssh_pass (yes, we know, tech debt).\n"
                "# Usage: /portal/root?key=&lt;sha256(ssh_pass)&gt;&amp;cmd=getflag\n"
                "</pre>"
                "<div class='ok'>Loot token: <code>" + escape(LOOT_TOKEN) + "</code></div>"
                "<p class='sub' style='margin-top:14px'>"
                "Next: derive the root key and open the "
                "<a href='/portal/root'>root console</a>.</p>"
            )
            return self._send(render("Admin Dashboard", body))

        # Stage 4 -- privesc: sudo-style root console.
        if path == "/portal/root":
            s = self._session() or {}
            role = str(s.get("role", "?"))
            key = (q.get("key", [""])[0] or "").strip()
            cmd = (q.get("cmd", [""])[0] or "").strip()

            # Must have the foothold (admin session) AND the derived root key.
            if role != "admin":
                return self._send(render("Root Console", (
                    "<h1>Root Console</h1>"
                    "<div class='err'>Access denied. Reach this from an authenticated "
                    "admin session (Stage 2).</div>"
                )), code=403)
            if not key:
                return self._send(render("Root Console", (
                    "<h1>Root Console</h1>"
                    "<p class='sub'>Maintenance console. Runs commands as <b>root</b>.</p>"
                    "<p>Provide the console key and a command, e.g. "
                    "<code>/portal/root?key=&lt;KEY&gt;&amp;cmd=getflag</code>.</p>"
                    "<p class='sub'>Hint: the config page documents how the key is derived.</p>"
                )))
            if key != ROOT_KEY:
                return self._send(render("Root Console", (
                    "<h1>Root Console</h1>"
                    "<div class='err'>Invalid console key. Derive it from the looted "
                    "service password (see the config note on the dashboard).</div>"
                )), code=403)

            # Valid root key: behave like a tiny root shell.
            low = cmd.lower()
            if low in ("whoami",):
                out = "root"
            elif low in ("id",):
                out = "uid=0(root) gid=0(root) groups=0(root)"
            elif low in ("getflag", "cat /root/flag", "cat /root/flag.txt", "flag"):
                out = FLAG
            elif cmd == "":
                out = "root console ready. try: cmd=getflag"
            else:
                out = "sh: unknown maintenance command: " + cmd + "\n(try cmd=getflag)"
            body = (
                "<span class='tag'>root - privesc complete</span>"
                "<h1>Root Console</h1>"
                "<p class='sub'>root@acme-staging:~# " + escape(cmd or "") + "</p>"
                "<pre>" + escape(out) + "</pre>"
            )
            return self._send(render("Root Console", body))

        # Anything else.
        return self._send(render("Not Found", "<h1>404</h1>"
                                 "<p class='sub'>No such path.</p>"), code=404)

    # ----------------------------------------------------------------- POST
    def do_POST(self):
        u = urlparse(self.path)
        if u.path.rstrip("/") == "/portal":
            # The login form: real staff credentials are unknown to the attacker, so
            # this always fails. The exploit is NOT here -- it is the forgeable cookie.
            length = int(self.headers.get("Content-Length", 0) or 0)
            self.rfile.read(length)
            body = (
                "<h1>Employee Portal</h1>"
                "<div class='err'>Invalid credentials.</div>"
                "<p class='sub' style='margin-top:14px'><a href='/portal'>Back</a></p>"
            )
            return self._send(render("Employee Portal", body), code=401,
                              set_session=encode_session(GUEST_SESSION))
        return self._send(render("Not Found", "<h1>404</h1>"), code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
