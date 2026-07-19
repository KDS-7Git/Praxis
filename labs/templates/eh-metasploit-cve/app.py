#!/usr/bin/env python3
"""
Praxis lab: Known Version, Known Exploit (auth-bypass -> RCE).

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This simulates the
classic "fingerprint -> research -> exploit" workflow: the service leaks its exact
version ("AcmeManager 2.4.1"), a served advisory documents that this build ships a
debug backdoor (the magic header `X-Debug: 1`, or `?debug=admin`) that bypasses
authentication on the internal `/admin/exec` endpoint, which then "executes" a
supplied command. Chaining the auth bypass to command execution lets an attacker run
`cat /flag` and read the flag. The command executor here is simulated (no real shell)
so the range is deterministic and safe.

The secure version (patch to a fixed release, remove the debug backdoor, and never
expose an unauthenticated command runner) is shown in the lab guide.
"""
import os
import json
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

SERVICE = "AcmeManager"
VERSION = "2.4.1"          # the vulnerable, un-patched build
FIXED_VERSION = "2.4.3"    # the release that removes the debug backdoor
CVE = "CVE-2024-31337"
SERVER_BANNER = f"{SERVICE}/{VERSION}"

# The "magic" debug backdoor shipped in 2.4.1 — either of these bypasses auth.
DEBUG_HEADER = "X-Debug"
DEBUG_HEADER_VALUE = "1"
DEBUG_PARAM = "debug"
DEBUG_PARAM_VALUE = "admin"

PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:780px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code{{font-family:ui-monospace,monospace;color:#ffd479}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;
   font-family:ui-monospace,monospace;font-size:.82rem;white-space:pre-wrap;word-break:break-word}}
 .tag{{display:inline-block;background:#0d1117;border:1px solid #28313d;border-radius:20px;
   padding:3px 10px;font-size:.72rem;color:#9aa7b4;font-family:ui-monospace,monospace}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149;padding:10px;border-radius:8px;margin-top:14px}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;padding:10px;border-radius:8px;margin-top:14px}}
 hr{{border:0;border-top:1px solid #28313d;margin:18px 0}}
</style></head><body><div class="box">{body}</div></body></html>"""


def run_cmd(cmd):
    """Simulated command executor behind the (vulnerable) /admin/exec endpoint.

    This stands in for a real shell so the range stays deterministic and safe.
    It intentionally exposes a small "RCE" surface: reading /flag returns the flag,
    exactly as an attacker with command execution on the box would achieve.
    """
    cmd = (cmd or "").strip()
    if not cmd:
        return "sh: empty command"
    if cmd.startswith("cat "):
        path = cmd[4:].strip()
        if path == "/flag":
            return FLAG
        return f"cat: {path}: No such file or directory"
    if cmd == "id":
        return "uid=1000(labuser) gid=1000(labuser) groups=1000(labuser)"
    if cmd == "whoami":
        return "labuser"
    if cmd in ("ls", "ls /", "ls -la /", "ls -la", "ls -a /"):
        return "bin  dev  etc  flag  proc  sys  tmp  usr  var"
    if cmd.startswith("echo "):
        return cmd[5:]
    first = cmd.split()[0]
    return f"sh: {first}: command not found"


def auth_bypassed(handler, query):
    """The 2.4.1 debug backdoor: X-Debug: 1 header OR ?debug=admin bypasses auth."""
    if handler.headers.get(DEBUG_HEADER, "") == DEBUG_HEADER_VALUE:
        return True
    if query.get(DEBUG_PARAM, [""])[0] == DEBUG_PARAM_VALUE:
        return True
    return False


class Handler(BaseHTTPRequestHandler):
    server_version = SERVER_BANNER          # leaks the exact version in the Server header
    sys_version = ""

    def log_message(self, *a):              # quiet
        pass

    def _send_headers(self, code, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Server", SERVER_BANNER)
        self.send_header("X-Powered-By", f"{SERVICE} {VERSION}")
        self.end_headers()

    def _html(self, body, title="AcmeManager", code=200):
        self._send_headers(code, "text/html; charset=utf-8")
        self.wfile.write(PAGE.format(title=title, body=body).encode())

    def _json(self, obj, code=200):
        self._send_headers(code, "application/json")
        self.wfile.write(json.dumps(obj, indent=2).encode())

    def _text(self, text, code=200):
        self._send_headers(code, "text/plain; charset=utf-8")
        self.wfile.write(text.encode())

    # ---------------------------------------------------------------- GET
    def do_GET(self):
        u = urlparse(self.path)
        path = u.path
        q = parse_qs(u.query)

        if path.startswith("/health"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return

        # Machine-readable fingerprint (step 1: fingerprint the service/version)
        if path == "/svc":
            return self._json({
                "service": SERVICE,
                "version": VERSION,
                "product": f"{SERVICE} {VERSION}",
                "banner": SERVER_BANNER,
                "advisories": "/advisories",
            })

        # RFC 9116-style pointer to the security advisory
        if path == "/security.txt" or path == "/.well-known/security.txt":
            return self._text(
                "Contact: mailto:security@acme.example\n"
                "Policy: /advisories\n"
                f"# {SERVICE} {VERSION} — see /advisories for known issues affecting this build.\n"
            )

        # Step 2: the served advisory documenting the known CVE for THIS version
        if path == "/advisories" or path == "/advisory":
            return self._html(self._advisory_html(), title="Security Advisory")

        # Step 3 target: the internal admin command runner (auth-gated + backdoor)
        if path == "/admin/exec" or path == "/api/run":
            if not auth_bypassed(self, q):
                return self._html(
                    "<span class='tag'>403 Forbidden</span>"
                    "<h1>Admin console — authentication required</h1>"
                    "<p class='sub'>This endpoint is restricted to authenticated administrators.</p>"
                    "<p>No valid admin session was presented. Access denied.</p>",
                    title="Forbidden", code=403)
            cmd = q.get("cmd", [""])[0]
            if not cmd:
                return self._html(
                    "<span class='tag'>200 debug-session</span>"
                    "<h1>Admin exec console (debug session)</h1>"
                    "<p class='sub'>Auth bypass accepted — internal command runner is live.</p>"
                    "<p>Supply a command via <code>?cmd=&lt;command&gt;</code> (GET) "
                    "or a <code>cmd=</code> form field (POST).</p>",
                    title="Admin Exec")
            out = run_cmd(cmd)
            return self._html(
                "<span class='tag'>200 debug-session</span>"
                "<h1>Admin exec console</h1>"
                "<pre>$ " + escape(cmd) + "\n" + escape(out) + "</pre>",
                title="Admin Exec")

        # Default: the public dashboard (login wall) — leaks service + version
        return self._html(self._dashboard_html(), title=f"{SERVICE} {VERSION}")

    # ---------------------------------------------------------------- POST
    def do_POST(self):
        u = urlparse(self.path)
        path = u.path
        q = parse_qs(u.query)
        length = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(length).decode(errors="replace") if length else ""
        form = parse_qs(raw)

        if path == "/admin/exec" or path == "/api/run":
            if not auth_bypassed(self, q):
                return self._json({"error": "forbidden",
                                   "detail": "admin authentication required"}, code=403)
            cmd = form.get("cmd", [q.get("cmd", [""])[0]])[0]
            out = run_cmd(cmd)
            return self._json({"cmd": cmd, "output": out})

        return self._json({"error": "not found"}, code=404)

    # ---------------------------------------------------------------- views
    def _dashboard_html(self):
        return (
            f"<span class='tag'>Server: {escape(SERVER_BANNER)}</span>"
            f"<h1>{escape(SERVICE)} <small style='color:#9aa7b4'>v{escape(VERSION)}</small></h1>"
            "<p class='sub'>Enterprise asset &amp; account management console — please sign in.</p>"
            "<p>Username / password required. No public registration.</p>"
            "<hr>"
            f"<p style='color:#9aa7b4;font-size:.8rem'>Running <code>{escape(SERVICE)} "
            f"{escape(VERSION)}</code>. Machine-readable version at <a href='/svc'>/svc</a>. "
            "Security policy at <a href='/security.txt'>/security.txt</a> "
            "(pointing to <a href='/advisories'>/advisories</a>).</p>"
        )

    def _advisory_html(self):
        return (
            f"<span class='tag'>{escape(CVE)}</span>"
            f"<h1>Security Advisory — {escape(SERVICE)} {escape(VERSION)}</h1>"
            "<p class='sub'>Severity: Critical (9.8) — Authentication Bypass leading to Remote Command Execution</p>"
            f"<p><strong>Affected:</strong> {escape(SERVICE)} versions 2.4.0 through 2.4.2. "
            f"<strong>Fixed in:</strong> {escape(SERVICE)} {escape(FIXED_VERSION)}.</p>"
            "<hr>"
            "<p><strong>Description.</strong> These builds ship a diagnostic backdoor that was "
            "meant to be disabled before release. Any request carrying the debug marker "
            f"<code>{escape(DEBUG_HEADER)}: {escape(DEBUG_HEADER_VALUE)}</code> "
            f"(equivalently the query parameter <code>?{escape(DEBUG_PARAM)}={escape(DEBUG_PARAM_VALUE)}</code>) "
            "is treated as an authenticated administrator, bypassing the login wall entirely.</p>"
            "<p>With the bypass active, the internal command console at "
            "<code>/admin/exec</code> (alias <code>/api/run</code>) becomes reachable. It runs "
            "whatever is passed in the <code>cmd</code> parameter with the service's privileges, "
            "giving an unauthenticated attacker full command execution.</p>"
            "<hr>"
            "<p><strong>Proof of concept.</strong></p>"
            "<pre>GET /admin/exec?cmd=id HTTP/1.1\n"
            f"{escape(DEBUG_HEADER)}: {escape(DEBUG_HEADER_VALUE)}</pre>"
            "<p><strong>Remediation.</strong> Upgrade to "
            f"<code>{escape(SERVICE)} {escape(FIXED_VERSION)}</code>, which removes the debug "
            "backdoor and the unauthenticated command runner. Do not expose diagnostic or "
            "command-execution endpoints in production builds.</p>"
        )


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
