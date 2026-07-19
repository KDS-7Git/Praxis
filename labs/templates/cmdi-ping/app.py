#!/usr/bin/env python3
"""
Praxis lab: OS Command Injection — Network Tools.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The "ping" feature
builds a shell command by interpolating user input and runs it with shell=True, so
shell metacharacters (; && | ` $( )) let an attacker run arbitrary commands. The
flag is written to /flag.txt at startup, so `127.0.0.1; cat /flag.txt` reveals it.

The secure version passes arguments as a list (no shell) — shown in the lab guide.
"""
import os
import subprocess
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")
FLAG_PATH = "/flag.txt"

def write_flag():
    # Persist the flag to disk so a successful injection can read it back.
    try:
        with open(FLAG_PATH, "w") as f:
            f.write(FLAG + "\n")
    except OSError:
        # Fall back to a location the app user can always write to.
        pass

write_flag()

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>NetOps Toolkit — Ping</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:560px;
   max-width:92vw}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box;font-family:ui-monospace,monospace}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 pre{{margin-top:16px;padding:12px 14px;border-radius:8px;font-size:.82rem;white-space:pre-wrap;
   word-break:break-word;background:#0d1117;border:1px solid #28313d;color:#c8d3de;overflow-x:auto}}
 .err{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem;
   background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 code{{font-family:ui-monospace,monospace}}
</style></head><body><div class="box">
 <h1>NetOps Toolkit</h1><p class="sub">Ping a host to check reachability — authorized lab target only</p>
 <form method="POST" action="/ping">
   <label>Host to ping</label>
   <input name="host" placeholder="127.0.0.1" autofocus autocomplete="off">
   <button type="submit">Run ping</button>
 </form>
 {result}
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
        if self.path.startswith("/health"):
            return self._send("ok")
        self._send(PAGE.format(result=""))

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        data = parse_qs(self.rfile.read(length).decode())
        host = data.get("host", [""])[0]

        if not host:
            return self._send(PAGE.format(
                result='<div class="err">Enter a host to ping.</div>'))

        # --- VULNERABLE: user input is interpolated into a string run through /bin/sh. ---
        # shell=True means metacharacters (; && | ` $()) are parsed by the shell,
        # so an attacker can chain their own commands onto the intended ping.
        cmd = f"ping -c 1 {host}"
        try:
            proc = subprocess.run(
                cmd, shell=True, capture_output=True, timeout=5
            )
            output = (proc.stdout or b"").decode(errors="replace") \
                + (proc.stderr or b"").decode(errors="replace")
            if not output.strip():
                output = "(no output)"
        except subprocess.TimeoutExpired:
            output = "ping timed out."
        except Exception as e:  # noqa: BLE001 — surface anything for the learner
            output = f"error: {e}"

        body = ("$ " + cmd + "\n\n" + output)
        self._send(PAGE.format(result="<pre>" + escape(body) + "</pre>"))

if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
