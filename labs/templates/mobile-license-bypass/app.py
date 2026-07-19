#!/usr/bin/env python3
"""
Praxis lab: License Bypass — The Client Says Premium.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This simulates a
mobile app backend that makes an ENTITLEMENT (authorization) decision from data the
client supplies. The premium check happens in the wrong place: instead of verifying
a purchase server-side, the /api/content endpoint unlocks premium content whenever
the request *asserts* premium — via a client-controlled field (tier=premium /
premium=true) OR a "license token" whose signature is a weak, reproducible hash of
public fields using a secret that the app itself leaks at /api/config.

The secure version verifies the purchase with the store's server (Play Billing) and
delivers content only after that server-authoritative check — shown in the lab guide.
"""
import os
import json
import base64
import hashlib
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# "Secret" the mobile client bakes in and uses to stamp its own license token.
# A secret shipped to (or leaked to) the client is NOT a secret. The app even
# exposes it at /api/config, so any determined learner can forge a valid token.
LICENSE_SECRET = "streamly_client_v3_hmac_key_9f2c"

FREE_CONTENT = {
    "tier": "free",
    "tracks": ["Lo-Fi Sample (30s preview)", "Ad-Supported Radio"],
    "note": "Upgrade to Premium to unlock full tracks and the exclusive drop.",
}


def sign_license(user, tier):
    """The 'signature' the client puts on its license token.

    VULNERABLE: this is just sha256(secret + user + tier). It uses a secret that
    lives on the client (and is leaked at /api/config), so it is fully forgeable.
    A real signature would be an HMAC verified by a server that holds a key the
    client never sees — or better, would not exist at all (verify the purchase
    token with the store instead of trusting a client-made license).
    """
    material = (LICENSE_SECRET + "|" + user + "|" + tier).encode()
    return hashlib.sha256(material).hexdigest()


def make_license(user, tier):
    payload = {"user": user, "tier": tier, "sig": sign_license(user, tier)}
    raw = json.dumps(payload).encode()
    return base64.urlsafe_b64encode(raw).decode()


def parse_license(token):
    """Decode + verify a license token. Returns the payload dict if the (weak)
    signature checks out, else None."""
    try:
        raw = base64.urlsafe_b64decode(token.encode())
        obj = json.loads(raw.decode())
        if not isinstance(obj, dict):
            return None
        user = str(obj.get("user", ""))
        tier = str(obj.get("tier", ""))
        sig = str(obj.get("sig", ""))
        if sig and sig == sign_license(user, tier):
            return obj
    except Exception:
        pass
    return None


# A sample FREE license the app hands out, so learners can see the token shape.
SAMPLE_LICENSE = make_license("guest", "free")


def client_claims_premium(qs, body_obj, headers):
    """Decide entitlement from CLIENT-SUPPLIED data. This is the whole bug: the
    server trusts what the client tells it about its own premium status.

    Any ONE of these client-controlled signals unlocks premium:
      - query/body field  tier=premium
      - query/body field  premium=true
      - a license token (query/body 'license' or Authorization header) whose
        tier is 'premium' and whose weak signature verifies.
    """
    # 1) A raw client-asserted tier/premium flag.
    def field(name):
        if name in qs:
            return qs[name][0]
        if isinstance(body_obj, dict) and name in body_obj:
            return body_obj[name]
        return None

    tier = field("tier")
    if tier is not None and str(tier).lower() == "premium":
        return True, "guest"

    premium = field("premium")
    if premium is not None and str(premium).lower() in ("1", "true", "yes"):
        return True, "guest"

    # 2) A forgeable license token.
    token = None
    lic = field("license")
    if lic:
        token = str(lic)
    else:
        auth = headers.get("Authorization", "")
        if auth.lower().startswith("bearer "):
            token = auth.split(" ", 1)[1].strip()
    if token:
        payload = parse_license(token)
        if payload and str(payload.get("tier", "")).lower() == "premium":
            return True, str(payload.get("user", "guest"))

    return False, "guest"


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Streamly — Go Premium</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code,pre{{font-family:ui-monospace,monospace}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;font-size:.82rem}}
 .wall{{margin-top:16px;padding:16px;border-radius:10px;background:rgba(91,197,255,.08);border:1px solid #28313d}}
 .btn{{display:inline-block;margin-top:10px;padding:10px 14px;border-radius:8px;background:#5bc5ff;color:#06121c;font-weight:600;text-decoration:none}}
 .muted{{color:#9aa7b4}}
 .track{{padding:8px 10px;border:1px solid #28313d;border-radius:8px;margin:6px 0}}
</style></head><body><div class="box">{body}</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _html(self, body, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(PAGE.format(body=body).encode())

    def _json(self, obj, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write((json.dumps(obj, indent=2) + "\n").encode())

    def _read_body_json(self):
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return None
        raw = self.rfile.read(length)
        # Accept JSON bodies; also accept form-urlencoded as a convenience.
        try:
            obj = json.loads(raw.decode())
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
        try:
            form = parse_qs(raw.decode())
            return {k: v[0] for k, v in form.items()}
        except Exception:
            return None

    # ---- endpoints ----------------------------------------------------------
    def _content(self, qs, body_obj):
        premium, user = client_claims_premium(qs, body_obj, self.headers)
        if premium:
            return self._json({
                "tier": "premium",
                "user": user,
                "tracks": [
                    "Midnight Drive (full)",
                    "Neon Rain (full)",
                    "Exclusive Drop — Members Only",
                ],
                "premium_content": FLAG,
                "message": "Welcome back, premium member. Enjoy the full library.",
            })
        return self._json(FREE_CONTENT)

    def do_GET(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)

        if u.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return

        if u.path == "/api/content":
            return self._content(qs, None)

        if u.path == "/api/config":
            # Leaks client build config, including the license-signing secret.
            return self._json({
                "app": "Streamly Android",
                "build": "3.4.1 (release)",
                "billing": "google-play-billing",
                "license_scheme": "token = base64url(json{user,tier,sig})",
                "license_sig": "sha256(license_secret + '|' + user + '|' + tier)",
                "license_secret": LICENSE_SECRET,
                "sample_license": SAMPLE_LICENSE,
                "endpoints": ["/api/content", "/api/config", "/api/purchase"],
            })

        if u.path == "/source":
            # Same leak, human-readable — mirrors decompiled client strings.
            src = (
                "// Decompiled from the Streamly Android client (strings.xml + billing)\n"
                "LICENSE_SECRET = \"" + LICENSE_SECRET + "\"\n"
                "sig = sha256(LICENSE_SECRET + \"|\" + user + \"|\" + tier)\n"
                "license = base64url(json{user, tier, sig})\n"
                "// GET /api/content unlocks premium when the request asserts it:\n"
                "//   ?tier=premium   or   ?premium=true   or   a license with tier=premium\n"
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(src.encode())
            return

        if u.path == "/api/purchase":
            # GET on purchase just explains the (real-looking) flow.
            return self._json({
                "message": "POST here with a Play Billing purchase token to buy Premium.",
                "price": "$4.99",
                "expects": {"purchase_token": "<opaque token from Google Play>"},
                "hint": "You are the app owner testing your own build — no real purchase needed.",
            })

        # Landing page: the fake app screen with the paywall.
        body = (
            "<h1>Streamly &mdash; your music, everywhere</h1>"
            "<p class=\"sub\">Signed in as <b>guest</b> (Free tier)</p>"
            "<div class=\"track\">Lo-Fi Sample <span class=\"muted\">(30s preview)</span></div>"
            "<div class=\"track\">Ad-Supported Radio</div>"
            "<div class=\"wall\">"
            "<b>Get Premium</b>"
            "<p class=\"muted\">Unlock full tracks and the exclusive members-only drop for $4.99.</p>"
            "<a class=\"btn\" href=\"/api/purchase\">Get Premium</a>"
            "</div>"
            "<p class=\"sub\" style=\"margin-top:20px\">The app talks to a small JSON API. "
            "Content comes from <code>/api/content</code>; the client build config is at "
            "<code>/api/config</code> (see also <code>/source</code>); purchases go to "
            "<code>/api/purchase</code>.</p>"
            "<pre># Free response today:\n" + escape(json.dumps(FREE_CONTENT, indent=2)) + "</pre>"
        )
        self._html(body)

    def do_POST(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        body_obj = self._read_body_json()

        if u.path == "/api/content":
            return self._content(qs, body_obj)

        if u.path == "/api/purchase":
            # Looks like a real purchase flow, but it's a decoy: you never need it.
            token = None
            if isinstance(body_obj, dict):
                token = body_obj.get("purchase_token")
            if not token:
                return self._json({
                    "error": "missing purchase_token",
                    "message": "Provide the Play Billing purchase_token to complete the purchase.",
                }, code=400)
            # A correct backend would verify this token with Google's servers.
            return self._json({
                "error": "verification_unavailable",
                "message": "Could not reach Play Billing to verify the purchase token. "
                           "Try again later. (You do not need to purchase to test premium.)",
            }, code=502)

        return self._json({"error": "not found", "path": u.path}, code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
