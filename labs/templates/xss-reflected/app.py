#!/usr/bin/env python3
"""
Praxis lab: Reflected XSS — Pop the Alert.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The search page
reflects the `q` query parameter straight into the HTML response WITHOUT escaping
it, so an attacker can inject markup and script. Land a working XSS payload (a
<script> tag, or an event handler like onerror=/onload= with script-like content)
and the lab reveals the flag — simulating the payload executing in a victim browser.

The secure version contextually encodes output and sets a Content-Security-Policy —
shown in the lab guide.
"""
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# Detect a payload that would actually run script in the browser:
#  - a <script ...> tag, or
#  - an inline event handler (on...=) whose value looks script-like.
SCRIPT_TAG = re.compile(r"<\s*script", re.IGNORECASE)
EVENT_HANDLER = re.compile(
    r"on\w+\s*=\s*['\"]?[^'\"]*(alert|prompt|confirm|eval|document|"
    r"fetch|location|javascript:|=>|\()",
    re.IGNORECASE,
)


def payload_fires(q):
    """True if q contains a working XSS payload (script tag or live handler)."""
    return bool(SCRIPT_TAG.search(q) or EVENT_HANDLER.search(q))


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>MegaCorp Search</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:420px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .res{{background:rgba(91,197,255,.10);border:1px solid #28313d;color:#c7d3df}}
 code{{font-family:ui-monospace,monospace}}
</style></head><body><div class="box">
 <h1>MegaCorp Product Search</h1><p class="sub">Authorized security lab target only</p>
 <form method="GET" action="/search">
   <label>Search products</label>
   <input name="q" autofocus autocomplete="off" placeholder="Try: laptop">
   <button type="submit">Search</button>
 </form>
 {message}
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):  # quiet
        pass

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/health"):
            return self._send("ok")

        if parsed.path == "/search":
            q = parse_qs(parsed.query).get("q", [""])[0]

            # --- VULNERABLE: q is reflected straight into the HTML, unescaped. ---
            result = ('<div class="msg res">You searched for: ' + q
                      + "<br>No products matched your search.</div>")

            # The payload is reflected unescaped above, so in a real browser it
            # would execute. Detect that and reveal the flag (simulated firing).
            if payload_fires(q):
                result += ('<div class="msg ok">XSS fired! Your script executed '
                           "in the page context. Flag: <code>" + FLAG
                           + "</code></div>")

            return self._send(PAGE.format(message=result))

        # Home page / anything else -> the search form.
        self._send(PAGE.format(message=""))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
