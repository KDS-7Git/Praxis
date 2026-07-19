#!/usr/bin/env python3
"""
Praxis lab: Single-byte XOR crypto.

INTENTIONALLY WEAK, for isolated hands-on learning only. At boot the server
XOR-encrypts the flag with a single random byte and publishes the ciphertext as
hex on the homepage. A single-byte XOR key has only 256 possibilities, so an
attacker can brute-force every key offline and recognise the correct plaintext by
its "praxis{" prefix. No login and no secret are needed on the server side.

The secure version uses authenticated encryption (AEAD) with a real key — shown
in the guide.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# Fixed-per-boot single-byte key. os.urandom(1) is "random" but the keyspace is
# only 8 bits, which is the entire point of this lab.
KEY = os.urandom(1)[0]
CIPHERTEXT = bytes(b ^ KEY for b in FLAG.encode())
CIPHER_HEX = CIPHERTEXT.hex()

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>CipherVault — Encrypted Drop</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:560px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 .ct{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px 14px;
   font-family:ui-monospace,monospace;font-size:.85rem;word-break:break-all;color:#5bc5ff}}
 p{{font-size:.9rem;line-height:1.5}}
</style></head><body><div class="box">
 <h1>CipherVault</h1><p class="sub">Encrypted drop — for your eyes only</p>
 <p>The secret flag has been encrypted with our proprietary cipher. Good luck
    reading it without the key.</p>
 <p class="sub">encrypted flag (hex):</p>
 <div class="ct">{cipher_hex}</div>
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
        self._send(PAGE.format(cipher_hex=escape(CIPHER_HEX)))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
