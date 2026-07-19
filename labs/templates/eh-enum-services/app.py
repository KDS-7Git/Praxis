#!/usr/bin/env python3
"""
Praxis lab: Service Enumeration -> find the outdated, vulnerable service.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This single HTTP app
SIMULATES a multi-service host. `/` prints a fake nmap-style port map. Each `/svc/<port>`
returns that service's banner. Most banners are current; ONE (the "AcmeFileShare" admin
app on port 8080) advertises a known-vulnerable outdated version whose documented weakness
is an unauthenticated path-traversal download at `/svc/8080/download?file=`. Reading the
host's flag file through that traversal yields the flag. Enumerate -> spot the old
version -> exploit its documented weakness.
"""
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# A tiny virtual filesystem the "AcmeFileShare" service serves from /srv/share.
# The traversal escapes this root to reach the host's flag at /flag.txt.
VFS = {
    "/srv/share/readme.txt":
        "AcmeFileShare public share. Files here are world-readable.\n",
    "/srv/share/notes.txt":
        "TODO: upgrade AcmeFileShare, this 1.2.0 build is ancient.\n",
    "/flag.txt": FLAG + "\n",
}

BANNERS = {
    "21":  ("FTP",   "220 vsftpd 3.0.5 ready."),
    "22":  ("SSH",   "SSH-2.0-OpenSSH_9.6p1"),
    "80":  ("HTTP",  "Server: nginx/1.25.4"),
    "8080": ("HTTP-alt",
             "AcmeFileShare 1.2.0 (admin console)\n"
             "!! OUTDATED BUILD !! CVE-2021-31337: unauthenticated path traversal\n"
             "in the file-download handler: GET /svc/8080/download?file=<path>\n"
             "(1.2.0 fails to sanitise '../' sequences). Upgrade to 1.4.2+."),
}

PORTMAP = """<pre>Starting service scan against target host...

PORT     STATE  SERVICE     BANNER (GET /svc/&lt;port&gt; for full banner)
21/tcp   open   ftp         vsftpd 3.0.5
22/tcp   open   ssh         OpenSSH 9.6p1
80/tcp   open   http        nginx 1.25.4
8080/tcp open   http-alt    AcmeFileShare 1.2.0 (admin console)

Scan done: 4 services up. Enumerate each banner with:
  curl http://TARGET:5000/svc/21
  curl http://TARGET:5000/svc/22
  curl http://TARGET:5000/svc/80
  curl http://TARGET:5000/svc/8080
</pre>"""

PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>Service Host - Recon</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:820px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.2rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code,pre{{font-family:ui-monospace,monospace}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;font-size:.82rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;padding:10px;border-radius:8px;margin-top:14px}}
</style></head><body><div class="box">{body}</div></body></html>"""


def norm(path: str) -> str:
    """Resolve a request path against the VFS root WITHOUT stripping '../'.

    VULN: like AcmeFileShare 1.2.0, we join user input onto the share root and then
    naively collapse the path with os.path.normpath, which happily walks above the
    root when the input contains enough '../' segments. No allowlist, no auth.
    """
    joined = os.path.normpath(os.path.join("/srv/share", path))
    return joined


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body.encode())

    def _html(self, body, code=200):
        self._send(PAGE.format(body=body), code=code)

    def do_GET(self):
        u = urlparse(self.path)
        path = u.path

        if path.startswith("/health"):
            return self._send("ok", ctype="text/plain; charset=utf-8")

        # AcmeFileShare 1.2.0 vulnerable download handler.
        if path == "/svc/8080/download":
            q = parse_qs(u.query)
            fname = q.get("file", [""])[0]
            if not fname:
                return self._send(
                    "AcmeFileShare 1.2.0 download handler\n"
                    "usage: GET /svc/8080/download?file=<name>\n"
                    "example: GET /svc/8080/download?file=readme.txt\n",
                    code=400, ctype="text/plain; charset=utf-8")
            target = norm(fname)
            if target in VFS:
                return self._send(VFS[target], ctype="text/plain; charset=utf-8")
            return self._send(
                "AcmeFileShare 1.2.0: file not found: %s\n" % fname,
                code=404, ctype="text/plain; charset=utf-8")

        # Per-service banners.
        if path.startswith("/svc/"):
            port = path[len("/svc/"):].strip("/")
            if port in BANNERS:
                svc, banner = BANNERS[port]
                return self._send(
                    "[%s/tcp %s]\n%s\n" % (port, svc, banner),
                    ctype="text/plain; charset=utf-8")
            return self._send(
                "no service enumerated on port %s\n" % (port or "?"),
                code=404, ctype="text/plain; charset=utf-8")

        if path == "/":
            return self._html(
                "<h1>Target Host &mdash; Service Recon</h1>"
                "<p class=\"sub\">Read-only port map. This host exposes several network "
                "services; enumerate each banner to find the weak one.</p>" + PORTMAP)

        return self._send("<h1>404 Not Found</h1>", code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
