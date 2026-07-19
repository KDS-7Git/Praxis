#!/usr/bin/env python3
"""
Praxis lab: Network / trusting a spoofable header (X-Forwarded-For bypass).

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The /internal
metrics endpoint is "restricted to the internal network": it returns the flag only
when the request appears to come from 127.0.0.1. But it decides that by trusting the
client-supplied `X-Forwarded-For` header — which anyone can set. Spoof it and the
"internal only" gate opens. This is a classic reverse-proxy trust bug.
"""
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

HOME = """<!doctype html><html><head><meta charset="utf-8"><title>Edge Gateway</title>
<style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0}
.wrap{max-width:660px;margin:0 auto;padding:48px 24px}h1{font-size:1.5rem;margin:0 0 6px}
.card{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:22px 24px;margin:14px 0}
code{font-family:ui-monospace,monospace;color:#9ad}a{color:#5bc5ff}</style></head><body><div class="wrap">
<h1>Edge Gateway</h1>
<div class="card"><h2>Status</h2><p>Public endpoints are open. The
<code>/internal</code> metrics endpoint is restricted to the <b>internal network</b>
(127.0.0.1) and returns <code>403</code> to everyone else.</p>
<p>Ops note: the app sits behind a proxy, so it reads the real client IP from the
<code>X-Forwarded-For</code> request header.</p></div>
</div></body></html>"""


def client_ip(headers) -> str:
    """VULN: trust the client-supplied XFF header as the 'real' source IP."""
    xff = headers.get("X-Forwarded-For")
    if xff:
        return xff.split(",")[0].strip()
    return "203.0.113.9"  # pretend the true remote peer is some public address


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/health"):
            return self._send("ok", ctype="text/plain; charset=utf-8")
        if path == "/internal":
            ip = client_ip(self.headers)
            if ip in ("127.0.0.1", "::1", "localhost"):
                return self._send(
                    "<h1>Internal metrics</h1><p>requests=42191 errors=3 "
                    "uptime=11d</p><p>flag: <code>%s</code></p>" % FLAG)
            return self._send(
                "<h1>403 Forbidden</h1><p>/internal is restricted to the internal "
                "network. Your IP: <code>%s</code></p>" % ip, code=403)
        if path == "/":
            return self._send(HOME)
        self._send("<h1>404 Not Found</h1>", code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
