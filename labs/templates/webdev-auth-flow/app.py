#!/usr/bin/env python3
"""
Praxis lab: Login & JWT Auth Flow.

A practical, hands-on authentication-flow lab (NO token forging). It walks a
learner through a real login flow:

  1. POST /api/login with the demo credentials -> receive a JWT.
  2. Base64url-decode the JWT payload (or use GET /api/decode) to read the claims.
  3. GET /api/me with an "Authorization: Bearer <token>" header -> the flag.

The server issues and verifies its OWN HS256-signed tokens. The learner never
forges anything; they simply learn to log in, store a token, inspect its claims,
and attach a Bearer header to reach a protected endpoint.
"""
import base64
import hashlib
import hmac
import json
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")
# Server secret used to sign and verify the JWTs this lab issues.
SECRET = os.environ.get("JWT_SECRET", "praxis-auth-flow-signing-key").encode()

# Demo account the learner logs in with.
DEMO_USER = "learner"
DEMO_PASS = "praxis123"
# Claims baked into the token issued on successful login.
CLAIMS = {"sub": "learner", "role": "member", "scope": "profile"}


def b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def b64url_decode(seg: str) -> bytes:
    pad = "=" * (-len(seg) % 4)
    return base64.urlsafe_b64decode(seg + pad)


def hs256_sign(signing_input: str) -> str:
    sig = hmac.new(SECRET, signing_input.encode(), hashlib.sha256).digest()
    return b64url_encode(sig)


def make_token(payload: dict) -> str:
    """Issue a properly HS256-signed JWT (header.payload.signature)."""
    header_b64 = b64url_encode(
        json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode()
    )
    payload_b64 = b64url_encode(
        json.dumps(payload, separators=(",", ":")).encode()
    )
    signature = hs256_sign(header_b64 + "." + payload_b64)
    return header_b64 + "." + payload_b64 + "." + signature


def verify_token(token: str):
    """Return (claims, None) if the token is a valid HS256 token we signed,
    else (None, reason)."""
    if not token:
        return None, "no token"
    parts = token.split(".")
    if len(parts) != 3:
        return None, "malformed token (need header.payload.signature)"
    header_b64, payload_b64, signature = parts
    try:
        header = json.loads(b64url_decode(header_b64))
        payload = json.loads(b64url_decode(payload_b64))
    except Exception as e:
        return None, "could not decode token: " + str(e)
    # Pin the algorithm; never let the token pick "none" or anything else.
    if header.get("alg") != "HS256":
        return None, "unsupported alg: " + str(header.get("alg"))
    expected = hs256_sign(header_b64 + "." + payload_b64)
    if not hmac.compare_digest(expected, signature):
        return None, "bad signature"
    return payload, None


def decode_parts(token: str):
    """Best-effort decode of header+payload for the /api/decode helper (no verify)."""
    parts = token.split(".")
    if len(parts) < 2:
        return None, "malformed token (need at least header.payload)"
    try:
        header = json.loads(b64url_decode(parts[0]))
        payload = json.loads(b64url_decode(parts[1]))
    except Exception as e:
        return None, "could not decode token: " + str(e)
    return {"header": header, "payload": payload}, None


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Praxis — Login &amp; JWT Auth Flow</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:640px}
 h1{font-size:1.15rem;margin:0 0 4px} p.sub{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}
 a{color:#5bc5ff} code{font-family:ui-monospace,monospace;word-break:break-all;color:#ffd27a}
 .creds{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px 14px;
   font-size:.85rem;margin:12px 0}
 ol{font-size:.88rem;line-height:1.55} pre{background:#0d1117;border:1px solid #28313d;
   border-radius:8px;padding:12px 14px;overflow-x:auto;font-size:.78rem}
 .k{color:#7ee787}
</style></head><body><div class="box">
 <h1>Praxis — Login &amp; JWT Auth Flow</h1>
 <p class="sub">Log in, receive a JWT, decode its claims, and call a protected endpoint.</p>
 <p>This service issues JSON Web Tokens. Complete the flow to read the flag from the
    protected <code>/api/me</code> endpoint.</p>
 <div class="creds"><span class="k">Demo credentials</span><br>
   username: <code>learner</code><br>
   password: <code>praxis123</code></div>
 <p>Endpoints:</p>
 <ol>
   <li><code>POST /api/login</code> — JSON body <code>{"username","password"}</code>,
       returns <code>{"token": "&lt;jwt&gt;"}</code>.</li>
   <li><code>GET /api/decode?token=&lt;jwt&gt;</code> — helper: shows the decoded
       header + payload so you can inspect the claims.</li>
   <li><code>GET /api/me</code> — requires header
       <code>Authorization: Bearer &lt;jwt&gt;</code>; returns the flag when valid,
       otherwise <code>401</code>.</li>
 </ol>
 <p>Quick start with curl:</p>
 <pre>TOKEN=$(curl -s -X POST http://TARGET:5000/api/login \\
  -H 'Content-Type: application/json' \\
  -d '{"username":"learner","password":"praxis123"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')

curl -s "http://TARGET:5000/api/decode?token=$TOKEN"

curl -s http://TARGET:5000/api/me -H "Authorization: Bearer $TOKEN"</pre>
 <p class="sub">See <a href="/health">/health</a> for a liveness check.</p>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, code, ctype, body):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body if isinstance(body, bytes) else body.encode())

    def _json(self, obj, code=200):
        self._send(code, "application/json", json.dumps(obj))

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)

        if u.path.startswith("/health"):
            return self._send(200, "text/plain; charset=utf-8", "ok")

        if u.path == "/api/decode":
            token = (q.get("token") or [""])[0]
            if not token:
                return self._json(
                    {"error": "missing ?token= query parameter"}, 400
                )
            decoded, err = decode_parts(token)
            if err:
                return self._json({"error": err}, 400)
            return self._json(decoded)

        if u.path == "/api/me":
            auth = self.headers.get("Authorization", "")
            prefix = "Bearer "
            if not auth.startswith(prefix):
                return self._json(
                    {"error": "missing or malformed Authorization header; "
                              "expected 'Authorization: Bearer <token>'"},
                    401,
                )
            token = auth[len(prefix):].strip()
            claims, err = verify_token(token)
            if err:
                return self._json({"error": "invalid token: " + err}, 401)
            return self._json({"flag": FLAG, "claims": claims})

        # Homepage
        return self._send(200, "text/html; charset=utf-8", PAGE)

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(n) if n else b""

        if u.path == "/api/login":
            try:
                data = json.loads(raw.decode() or "{}")
            except Exception:
                return self._json({"error": "body must be valid JSON"}, 400)
            if not isinstance(data, dict):
                return self._json({"error": "body must be a JSON object"}, 400)
            username = data.get("username")
            password = data.get("password")
            if username == DEMO_USER and password == DEMO_PASS:
                token = make_token(CLAIMS)
                return self._json({"token": token})
            return self._json({"error": "invalid username or password"}, 401)

        return self._json({"error": "not found"}, 404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
