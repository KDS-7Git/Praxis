#!/usr/bin/env python3
"""
Praxis lab: Server-Side Request Forgery (SSRF) — URL Preview.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The "URL preview"
tool fetches whatever URL the user supplies with urllib.request.urlopen and returns
the response body — with no allowlist and no filtering of internal targets. That lets
an attacker make the *server* reach resources it can see but the browser cannot,
such as the internal-only /internal/flag endpoint (or, in the cloud, the metadata
service at 169.254.169.254).

The secure version validates the target against an allowlist and blocks internal
IP ranges — shown in the lab guide.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from urllib.request import urlopen

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>LinkPeek — URL Preview</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:520px;max-width:92vw}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 pre.out{{margin-top:12px;padding:12px;border-radius:8px;background:#0d1117;border:1px solid #28313d;
   color:#c9d4df;font-family:ui-monospace,monospace;font-size:.8rem;white-space:pre-wrap;
   word-break:break-word;max-height:300px;overflow:auto}}
 code{{font-family:ui-monospace,monospace}}
</style></head><body><div class="box">
 <h1>LinkPeek</h1><p class="sub">Paste a URL and we'll fetch a preview of it for you</p>
 <form method="GET" action="/fetch">
   <label>URL to preview</label>
   <input name="url" placeholder="https://example.com" autofocus autocomplete="off">
   <button type="submit">Fetch preview</button>
 </form>
 {message}
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body.encode() if isinstance(body, str) else body)

    def log_message(self, *a):  # quiet
        pass

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/health":
            return self._send("ok", ctype="text/plain; charset=utf-8")

        # Internal-only service: only requests that originate from localhost may see
        # the flag. A browser hitting this directly comes from an external address and
        # is refused; but the SSRF-vulnerable /fetch makes the *server* request it from
        # 127.0.0.1, which passes this check.
        if path == "/internal/flag":
            host = self.client_address[0]
            if host == "127.0.0.1":
                return self._send(
                    "Internal metadata service.\nflag: " + FLAG + "\n",
                    ctype="text/plain; charset=utf-8",
                )
            return self._send(
                "403 Forbidden: internal endpoint. Requests must originate from "
                "localhost. Your address: " + host + "\n",
                code=403,
                ctype="text/plain; charset=utf-8",
            )

        # The URL preview tool.
        if path == "/fetch":
            qs = parse_qs(parsed.query)
            url = qs.get("url", [""])[0]
            if not url:
                return self._send(PAGE.format(message=""))
            # --- VULNERABLE: fetch ANY user-supplied URL. No allowlist, no blocking of
            # internal/loopback/link-local addresses. This is the SSRF bug. ---
            try:
                with urlopen(url, timeout=5) as resp:
                    body = resp.read(65536).decode("utf-8", "replace")
            except Exception as e:  # noqa: BLE001 — surface any fetch failure to the user
                msg = '<div class="msg err">Fetch error: ' + escape(str(e)) + "</div>"
                return self._send(PAGE.format(message=msg))
            msg = (
                '<div class="msg ok">Preview of <code>' + escape(url) + "</code></div>"
                '<pre class="out">' + escape(body) + "</pre>"
            )
            return self._send(PAGE.format(message=msg))

        # Home page.
        return self._send(PAGE.format(message=""))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
