#!/usr/bin/env python3
"""
Praxis practice lab: Single-byte XOR "encryption".

INTENTIONALLY WEAK crypto, for isolated hands-on learning only. A secret note was
"encrypted" by XOR-ing every byte with the SAME one-byte key. The service leaks the
ciphertext; recover the plaintext note and submit it to reveal the flag.

This is a PRACTICE lab: the walkthrough is gated in the UI. The point is to do the
recovery yourself (256 possible keys is not encryption).
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The secret the challenger must recover, and the single-byte key it was XOR-ed with.
NOTE = "maintenance override phrase: copper-otter-4127"
KEY = 0x5B
CIPHERTEXT_HEX = bytes(b ^ KEY for b in NOTE.encode()).hex()


def normalize(s: str) -> str:
    return " ".join(s.strip().lower().split())


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Vault Recovery Console</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:460px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:14px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 .cipher{{font-family:ui-monospace,monospace;font-size:.82rem;word-break:break-all;background:#0d1117;
   border:1px solid #28313d;border-radius:8px;padding:10px 12px;color:#8fd6ff}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;font-family:ui-monospace,monospace}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
</style></head><body><div class="box">
 <h1>Vault Recovery Console</h1>
 <p class="sub">The maintenance note was stored "encrypted". Recover it to unlock the vault.</p>
 <label>Leaked ciphertext (hex)</label>
 <div class="cipher">{cipher}</div>
 <form method="POST" action="/submit">
   <label>Recovered note (plaintext)</label>
   <input name="plaintext" autocomplete="off" autofocus placeholder="type the decrypted note">
   <button type="submit">Unlock</button>
 </form>
 {message}
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep the container logs quiet
        pass

    def _send(self, body: str, code: int = 200):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        if self.path == "/health":
            self._send("ok")
            return
        self._send(PAGE.format(cipher=CIPHERTEXT_HEX, message=""))

    def do_POST(self):
        if self.path != "/submit":
            self._send("not found", 404)
            return
        length = int(self.headers.get("Content-Length", 0) or 0)
        data = parse_qs(self.rfile.read(length).decode("utf-8", "replace"))
        guess = (data.get("plaintext", [""])[0])
        if normalize(guess) == normalize(NOTE):
            msg = f'<div class="msg ok">Vault unlocked. {escape(FLAG)}</div>'
        else:
            msg = '<div class="msg err">That is not the stored note. Keep going.</div>'
        self._send(PAGE.format(cipher=CIPHERTEXT_HEX, message=msg))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
