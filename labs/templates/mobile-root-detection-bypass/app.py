#!/usr/bin/env python3
"""
Praxis lab: Mobile / client-reported device-integrity check (root-detection bypass).

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. A mobile app gates
"premium" content behind a *device integrity* check — but it asks the CLIENT whether
the device is rooted/tampered and trusts the answer. The server reads client-controlled
signals (X-Device-Rooted, X-Integrity) and unlocks the flag when they claim a clean
device. Since the client owns those signals, the learner simply asserts a clean device.
This mirrors the real anti-pattern: on-device root/integrity checks are advisory only.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

HOME = """<!doctype html><html><head><meta charset="utf-8"><title>Vaultly — Secure Notes</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}
 .box{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}
 h1{font-size:1.25rem;margin:0 0 6px}
 p.sub{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}
 a{color:#5bc5ff} code{font-family:ui-monospace,monospace;color:#9ad}
 pre{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;font-family:ui-monospace,monospace;font-size:.82rem}
 button{padding:9px 14px;border:0;border-radius:8px;background:#5bc5ff;color:#06121c;font-weight:600;cursor:pointer;margin-right:8px}
 button.ghost{background:#28313d;color:#e7eef6}
 .out{margin-top:16px;padding:12px;border-radius:8px;font-family:ui-monospace,monospace;font-size:.85rem;white-space:pre-wrap}
 .blocked{background:rgba(248,81,73,.10);border:1px solid #f85149;color:#ff9a92}
 .ok{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#7ee787}
 .pill{display:inline-block;font-size:.72rem;padding:2px 8px;border-radius:999px;border:1px solid #28313d;color:#9aa7b4;margin-left:6px}
 .row{margin:10px 0;font-size:.9rem}
</style></head><body><div class="box">
 <h1>Vaultly <span class="pill">Secure Notes · Premium</span></h1>
 <p class="sub">Premium notes are locked on rooted or tampered devices for your safety.</p>

 <div class="row">Device status (reported by the Vaultly app on this device):</div>
 <pre id="reported">X-Device-Rooted: true
X-Integrity: fail</pre>

 <button id="asIs">Load premium notes (as this device reports)</button>
 <button id="clean" class="ghost">Assert clean device</button>

 <div id="out" class="out" style="display:none"></div>

 <p class="sub" style="margin-top:22px">Under the hood the app just calls
 <code>GET /api/content</code> and forwards the device's own self-report in the
 <code>X-Device-Rooted</code> and <code>X-Integrity</code> headers. You control your
 device — and therefore those headers.</p>
</div>
<script>
async function call(rooted, integrity){
  const out = document.getElementById('out');
  out.style.display = 'block';
  out.className = 'out';
  out.textContent = 'Requesting /api/content ...';
  const res = await fetch('/api/content', {headers:{'X-Device-Rooted':rooted,'X-Integrity':integrity}});
  const data = await res.json();
  if (res.status === 200 && data.flag){
    out.className = 'out ok';
    out.textContent = 'PREMIUM UNLOCKED\\n' + data.content + '\\n\\nflag: ' + data.flag;
  } else {
    out.className = 'out blocked';
    out.textContent = 'BLOCKED (' + res.status + ')\\n' + data.error +
      '\\nserver saw -> rooted=' + data.seen_rooted + ' integrity=' + data.seen_integrity;
  }
}
document.getElementById('asIs').onclick  = () => call('true','fail');
document.getElementById('clean').onclick = () => call('false','pass');
</script>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body.encode())

    def _json(self, obj, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(obj).encode())

    def do_GET(self):
        path = self.path.split("?", 1)[0]

        if path.startswith("/health"):
            return self._send("ok", ctype="text/plain; charset=utf-8")

        if path == "/api/content":
            # VULN: device integrity is decided from client-supplied headers.
            # The mobile app "reports" whether the device is rooted/tampered, and the
            # server trusts that self-report. Anyone can set these headers.
            rooted = (self.headers.get("X-Device-Rooted") or "true").strip().lower()
            integrity = (self.headers.get("X-Integrity") or "fail").strip().lower()
            if rooted == "false" and integrity == "pass":
                return self._json({
                    "content": "Premium note: 'Quarterly keys rotate on the 1st. "
                               "Backup phrase is in the sealed envelope.'",
                    "flag": FLAG,
                    "seen_rooted": rooted,
                    "seen_integrity": integrity,
                })
            return self._json({
                "error": "Premium content is disabled on rooted or tampered devices.",
                "seen_rooted": rooted,
                "seen_integrity": integrity,
            }, code=403)

        if path == "/":
            return self._send(HOME)

        self._send("<h1>404 Not Found</h1>", code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
