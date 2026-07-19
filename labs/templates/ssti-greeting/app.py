#!/usr/bin/env python3
"""
Praxis lab: Server-Side Template Injection — Greeting.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The greeting page
renders your name through a naive "template engine" that finds {{ ... }} blocks and
evaluates the inner text as a Python expression with eval(). That means any
expression you inject runs on the server — including one that reads the FLAG from
the process environment.

The secure version renders user data through a sandboxed template engine with
autoescaping and never eval()s untrusted input — shown in the lab guide.
"""
import os
import re
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# Matches a {{ ... }} template block; the captured group is the inner expression.
TEMPLATE_RE = re.compile(r"\{\{(.*?)\}\}", re.DOTALL)


def render(name):
    """Naive template engine: substitute {{expr}} with str(eval(expr)).

    --- VULNERABLE: the inner expression is passed straight to eval(), so any
    Python the user writes runs here on the server. ---
    """
    def _sub(match):
        expr = match.group(1).strip()
        try:
            return str(eval(expr))  # noqa: S307 - intentional vuln
        except Exception as exc:  # keep the lab responsive on bad input
            return "[template error: " + str(exc) + "]"

    return TEMPLATE_RE.sub(_sub, name)


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Greeter — Say Hello</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:380px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .greeting{{margin-top:20px;padding:14px 12px;border-radius:8px;font-size:1.05rem;
   background:rgba(91,197,255,.1);border:1px solid #28313d}}
 code{{font-family:ui-monospace,monospace}}
</style></head><body><div class="box">
 <h1>Greeter Service</h1><p class="sub">We&#39;ll say hello to anyone.</p>
 <form method="GET" action="/greet">
   <label>Your name</label><input name="name" autofocus autocomplete="off" placeholder="Bob">
   <button type="submit">Greet me</button>
 </form>
 {greeting}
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
        if parsed.path == "/health":
            return self._send("ok")
        if parsed.path == "/greet":
            params = parse_qs(parsed.query)
            name = params.get("name", [""])[0]
            # Render the (attacker-controlled) name through the naive engine, THEN
            # escape the finished string for display. eval() has already run, so the
            # injection fires; escaping only makes the resulting HTML well-formed.
            rendered = render(name)
            greeting = '<div class="greeting">Hello ' + escape(rendered) + "</div>"
            return self._send(PAGE.format(greeting=greeting))
        # Default landing page: empty greeting.
        self._send(PAGE.format(greeting=""))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
