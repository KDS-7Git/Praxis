#!/usr/bin/env python3
"""
Praxis lab: Mobile / forged self-reported app-integrity (anti-repackaging bypass).

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This backend gates
premium content behind an "app integrity" check. The flaw: the check compares a
signing-certificate SHA-256 that the CLIENT reports (header X-Apk-Cert-SHA256)
against a known-good value stored server-side. Because the value is self-reported,
an attacker who learns the expected hash can simply replay it and defeat the gate.
A leaky debug config (/api/config) and a Digital Asset Links file
(/.well-known/assetlinks.json) both disclose the expected value. Real integrity
must be attested by Google Play Integrity server-side, never trusted from the client.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The "known-good" signing-certificate SHA-256 the server expects the client to
# self-report. In a real app this would be the fingerprint of the developer's
# release keystore. Here it is a fixed reference value the learner must discover.
EXPECTED_CERT_SHA256 = "3d5b1c9a7e2f480d6b8a1f0c4e9d2a7b5c8f1e0a3d6b9c2e5f8a1d4b7e0c3f6a"

# A static "integrity challenge" nonce the client must echo back. It is shown on the
# home page and in the debug config, so it does not block discovery — it only makes
# the exploit a genuine multi-header chain (discover -> forge cert -> echo nonce).
INTEGRITY_NONCE = "ig_5f3a91c7d2e8b046"

# Colon-grouped uppercase form, the way Android/Play Console prints a fingerprint.
def colon_form(h: str) -> str:
    h = h.upper()
    return ":".join(h[i:i + 2] for i in range(0, len(h), 2))


def norm_cert(v: str) -> str:
    """Normalize a submitted cert hash: strip, drop colons/whitespace, lowercase."""
    if not v:
        return ""
    return v.strip().replace(":", "").replace(" ", "").lower()


PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>VaultReader — Integrity Gate</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}
 .box{max-width:780px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}
 h1{font-size:1.2rem;margin:0 0 6px} h2{font-size:1rem;margin:22px 0 8px}
 p.sub{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}
 a{color:#5bc5ff} code{font-family:ui-monospace,monospace;color:#9ad}
 pre{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;font-family:ui-monospace,monospace}
 .pill{display:inline-block;background:rgba(91,197,255,.12);border:1px solid #2b6d8c;color:#5bc5ff;border-radius:20px;padding:2px 10px;font-size:.72rem}
 .warn{background:rgba(210,153,34,.10);border:1px solid #7a5a12;color:#d29922;padding:10px;border-radius:8px;font-size:.82rem}
</style></head><body><div class="box">
<span class="pill">mobile · integrity</span>
<h1>VaultReader Content API</h1>
<p class="sub">Premium content is protected by our client-side app-integrity gate.</p>
<p>The <code>GET /api/content</code> endpoint returns premium content only to a
<b>genuine, unmodified</b> build of our Android app. Genuineness is proven by having the
app report its signing-certificate fingerprint in the <code>X-Apk-Cert-SHA256</code>
request header, plus the current integrity nonce in <code>X-Integrity-Nonce</code>.
If the reported certificate does not match our release certificate, access is denied.</p>
<div class="warn">Current integrity challenge nonce:
<code>%NONCE%</code></div>
<h2>Endpoints</h2>
<pre>GET /api/content              premium content (integrity-gated)
GET /api/config               build / diagnostics info
GET /.well-known/assetlinks.json   Digital Asset Links
GET /health                   liveness</pre>
<p class="sub">Repackaged or tampered builds will present the wrong signing certificate
and are rejected.</p>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(json.dumps(obj, indent=2), code=code,
                   ctype="application/json; charset=utf-8")

    def do_GET(self):
        path = urlparse(self.path).path

        if path.startswith("/health"):
            return self._send("ok", ctype="text/plain; charset=utf-8")

        if path == "/" or path == "":
            return self._send(PAGE.replace("%NONCE%", INTEGRITY_NONCE))

        # LEAK #1: a debug/diagnostics config that was never meant to be public.
        # It discloses the expected release-cert fingerprint and the integrity nonce.
        if path == "/api/config":
            return self._json({
                "service": "vaultreader-content",
                "build": "release-4.2.1 (117)",
                "env": "prod",
                "debug": True,
                "integrity": {
                    "mode": "self_reported",
                    "cert_header": "X-Apk-Cert-SHA256",
                    "nonce_header": "X-Integrity-Nonce",
                    "expected_apk_cert_sha256": EXPECTED_CERT_SHA256,
                    "current_nonce": INTEGRITY_NONCE,
                },
                "note": "TODO: remove debug=true and stop exposing expected_apk_cert_sha256 before GA",
            })

        # LEAK #2: a real Android Digital Asset Links file also carries the
        # signing-cert fingerprint (colon-grouped uppercase, the standard format).
        if path == "/.well-known/assetlinks.json":
            return self._json([{
                "relation": ["delegate_permission/common.handle_all_urls"],
                "target": {
                    "namespace": "android_app",
                    "package_name": "io.praxis.vaultreader",
                    "sha256_cert_fingerprints": [colon_form(EXPECTED_CERT_SHA256)],
                },
            }])

        # The integrity-gated premium content.
        if path == "/api/content":
            submitted = norm_cert(self.headers.get("X-Apk-Cert-SHA256", ""))
            nonce = (self.headers.get("X-Integrity-Nonce", "") or "").strip()

            if not submitted:
                return self._json({
                    "status": "denied",
                    "reason": "integrity_header_missing",
                    "detail": "Reject: app did not report its signing certificate.",
                    "expected_headers": ["X-Apk-Cert-SHA256", "X-Integrity-Nonce"],
                }, code=403)

            if nonce != INTEGRITY_NONCE:
                return self._json({
                    "status": "denied",
                    "reason": "integrity_nonce_mismatch",
                    "detail": "Reject: missing or stale integrity nonce.",
                }, code=403)

            # VULN: trust the client's self-reported certificate hash as proof of
            # a genuine build. It is entirely attacker-controlled.
            if submitted != EXPECTED_CERT_SHA256:
                return self._json({
                    "status": "denied",
                    "reason": "cert_mismatch",
                    "detail": "Reject: signing certificate does not match our release "
                              "certificate. This build appears repackaged.",
                }, code=403)

            return self._json({
                "status": "ok",
                "integrity": "verified (self-reported)",
                "content": {
                    "title": "VaultReader Premium",
                    "entitlement": "unlocked",
                    "flag": FLAG,
                },
            })

        return self._json({"status": "error", "reason": "not_found", "path": path},
                          code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
