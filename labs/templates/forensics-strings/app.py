#!/usr/bin/env python3
"""
Praxis lab: Forensics / strings in a binary artifact.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The "case file"
served at /evidence/dump.bin is a binary blob (a fake memory dump). Buried among
the noise — alongside plausible metadata like GPS tags and a camera model — is the
plaintext flag. Recovering printable strings from an artifact ("strings"/grep) is
the first move in almost every forensics / malware-triage workflow.
"""
import os
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")


def build_dump() -> bytes:
    """Deterministic pseudo-binary noise with the flag embedded as a printable run."""
    # Deterministic "random" bytes (no external deps, stable across runs).
    seed = hashlib.sha256(b"praxis-forensics-dump").digest()
    blob = bytearray()
    while len(blob) < 4096:
        seed = hashlib.sha256(seed).digest()
        blob.extend(seed)
    noise = bytes(blob[:4096])
    # Sprinkle believable metadata + the flag, as null-separated printable runs.
    marker = (
        b"\x00\x00Make: Canon\x00Model: EOS 5D\x00GPS: 47.6062,-122.3321\x00"
        b"User: forensics.analyst\x00Case-ID: PRX-2291\x00"
        b"FLAG=" + FLAG.encode() + b"\x00\x00"
    )
    # Put the marker roughly in the middle of the noise.
    cut = 2048
    return noise[:cut] + marker + noise[cut:]


DUMP = build_dump()

HOME = """<!doctype html><html><head><meta charset="utf-8"><title>Evidence Locker</title>
<style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0}
.wrap{max-width:640px;margin:0 auto;padding:48px 24px}h1{font-size:1.5rem;margin:0 0 6px}
.card{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:22px 24px;margin:14px 0}
a{color:#5bc5ff}code{font-family:ui-monospace,monospace;color:#9ad}</style></head><body><div class="wrap">
<h1>Digital Evidence Locker</h1>
<div class="card"><h2>Exhibit A</h2>
<p>A raw process dump was recovered from a seized workstation:
<a href="/evidence/dump.bin"><code>/evidence/dump.bin</code></a>.</p>
<p>Triage it. Analysts don't read 4&nbsp;KB of binary by eye — they extract the
printable strings and search for anything interesting.</p></div>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _text(self, body, code=200, ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body.encode() if isinstance(body, str) else body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/health"):
            return self._text("ok")
        if path == "/evidence/dump.bin":
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", "attachment; filename=dump.bin")
            self.end_headers()
            return self.wfile.write(DUMP)
        if path == "/":
            return self._text(HOME, ctype="text/html; charset=utf-8")
        self._text("404 Not Found", code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
