#!/usr/bin/env python3
"""
Praxis lab: JWT alg=none bypass.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The /admin endpoint
decodes a JWT from the `token` cookie. If the token header says {"alg":"none"} the
server SKIPS signature verification entirely and simply trusts the payload. An
attacker can therefore forge an unsigned token claiming {"role":"admin"} and read
the flag without ever knowing the server secret.

The secure version rejects "none" (and any alg it did not choose) and always
verifies the signature against an allow-list of algorithms — shown in the guide.
"""
import base64
import hashlib
import hmac
import json
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")
# Server secret used to sign the legitimate HS256 token handed to visitors.
SECRET = os.environ.get("JWT_SECRET", "sup3r-s3cr3t-h4ndoff-key").encode()


def b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def b64url_decode(seg: str) -> bytes:
    pad = "=" * (-len(seg) % 4)
    return base64.urlsafe_b64decode(seg + pad)


def hs256_sign(signing_input: str) -> str:
    sig = hmac.new(SECRET, signing_input.encode(), hashlib.sha256).digest()
    return b64url_encode(sig)


def make_token(payload: dict) -> str:
    """Issue a normal, properly HS256-signed token for a visitor."""
    header_b64 = b64url_encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload_b64 = b64url_encode(json.dumps(payload).encode())
    signature = hs256_sign(header_b64 + "." + payload_b64)
    return header_b64 + "." + payload_b64 + "." + signature


GUEST_TOKEN = make_token({"user": "guest", "role": "user"})


def verify_token(token: str):
    """Return (payload, note) if acceptable, else (None, reason).

    VULNERABLE: when the header's `alg` is "none" we skip the signature check
    and blindly trust whatever the payload claims.
    """
    parts = token.split(".")
    if len(parts) < 2:
        return None, "malformed token (need header.payload.signature)"
    try:
        header = json.loads(b64url_decode(parts[0]))
        payload = json.loads(b64url_decode(parts[1]))
    except Exception as e:
        return None, "could not decode token: " + str(e)

    alg = header.get("alg")

    # --- VULNERABLE: 'none' means "no signature", so we trust the payload as-is. ---
    if alg == "none":
        return payload, "alg=none accepted without signature verification"

    # Otherwise require a valid HS256 signature.
    if alg == "HS256":
        if len(parts) < 3:
            return None, "missing signature"
        expected = hs256_sign(parts[0] + "." + parts[1])
        if hmac.compare_digest(expected, parts[2]):
            return payload, "HS256 signature verified"
        return None, "bad signature"

    return None, "unsupported alg: " + str(alg)


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>MegaCorp SSO — Session</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:560px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code{{font-family:ui-monospace,monospace;word-break:break-all}}
 .tok{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:10px 12px;
   font-size:.78rem;margin:10px 0}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
</style></head><body><div class="box">
 <h1>MegaCorp SSO</h1><p class="sub">Single sign-on session issued</p>
 {body}
</div></body></html>"""


def get_cookie(header_val: str, name: str):
    if not header_val:
        return None
    for chunk in header_val.split(";"):
        k, _, v = chunk.strip().partition("=")
        if k == name:
            return v
    return None


class Handler(BaseHTTPRequestHandler):
    def _send(self, body, code=200, extra_headers=None):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        for k, v in (extra_headers or []):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):  # quiet
        pass

    def do_GET(self):
        if self.path.startswith("/health"):
            return self._send("ok")

        if self.path.startswith("/admin"):
            token = get_cookie(self.headers.get("Cookie", ""), "token")
            if not token:
                body = ('<p>No <code>token</code> cookie present. '
                        'Visit <a href="/">/</a> first to get a session.</p>')
                return self._send(PAGE.format(body=body))
            payload, note = verify_token(token)
            if payload is None:
                body = ('<h1 style="font-size:1rem">Admin console</h1>'
                        '<div class="msg err">Rejected: ' + escape(note) + "</div>")
                return self._send(PAGE.format(body=body))
            role = str(payload.get("role", ""))
            if role == "admin":
                body = ('<h1 style="font-size:1rem">Admin console</h1>'
                        '<div class="msg ok">Welcome, administrator. Flag: <code>'
                        + escape(FLAG) + "</code></div>"
                        '<p class="sub">(' + escape(note) + ")</p>")
            else:
                body = ('<h1 style="font-size:1rem">Admin console</h1>'
                        '<div class="msg err">Access denied. Your role is <code>'
                        + escape(role) + "</code>; admin required.</div>"
                        '<p class="sub">(' + escape(note) + ")</p>")
            return self._send(PAGE.format(body=body))

        # Homepage: hand out a normal HS256 guest session and explain the flow.
        body = (
            '<p>You have been issued a signed session token (HS256). It has been set '
            'as the <code>token</code> cookie and is shown below:</p>'
            '<div class="tok"><code>' + escape(GUEST_TOKEN) + "</code></div>"
            '<p>The admin console lives at <a href="/admin">/admin</a>. It decodes your '
            '<code>token</code> cookie and shows the flag only if your <code>role</code> '
            'is <code>admin</code>. Your token says <code>role=user</code>.</p>'
        )
        self._send(
            PAGE.format(body=body),
            extra_headers=[("Set-Cookie", "token=" + GUEST_TOKEN + "; Path=/")],
        )


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
