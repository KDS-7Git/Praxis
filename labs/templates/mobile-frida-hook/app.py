#!/usr/bin/env python3
"""
Praxis lab: Runtime Hook: Overriding isPro().

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This build shipped
with a debug instrumentation bridge still enabled. The bridge lets a caller register
a runtime override for a method's return value -- exactly what a dynamic-instrumentation
tool like Frida (Interceptor / Java.perform) does when it hooks a boolean check.

The premium gate trusts a CLIENT-SIDE method, isPro(). Because the process exposes a
hooking bridge, an attacker can force isPro() to return true at runtime and unlock the
premium content (the flag) without ever being a paying user.

This is a PRACTICE lab: the walkthrough is gated in the UI. Discover the bridge, craft
the hook, unlock premium.
"""
import os
import json
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# ---------------------------------------------------------------------------
# Per-process runtime state (single-user container). The "real" account is a
# free account: the backend never issued a pro entitlement. The only reason
# isPro() could ever return true is a runtime HOOK registered via the debug
# bridge -- the whole point of the lesson.
# ---------------------------------------------------------------------------
HOOK_OVERRIDES = {}  # method name -> forced return value (set by /debug/rpc)

REAL_ENTITLEMENTS = {
    "account": "free-tier",
    "isPro": False,   # the genuine, backend-truthful value
}


def isPro():
    """Client-side premium check. A dynamic-instrumentation hook can override it."""
    if "isPro" in HOOK_OVERRIDES:
        return bool(HOOK_OVERRIDES["isPro"])
    return REAL_ENTITLEMENTS["isPro"]


# A snippet of the (decompiled-looking) app source, served at /source. This is
# how a learner discovers the debug bridge -- like reading a smali/JADX dump.
SOURCE_SNIPPET = '''// --- MobileVault (debug build, decompiled) -------------------------------
// NOTE(dev): TODO remove the InstrumentationBridge before shipping to prod!!
//
// The premium screen is gated purely on a client-side check:
//
//     if (Entitlements.isPro()) { showPremium(); } else { showPaywall(); }
//
// A leftover debug bridge is still wired up. It accepts a JSON-RPC call and
// installs a runtime override for a method's return value -- the same effect a
// Frida hook has:
//
//     Interceptor / Java.perform {
//         Entitlements.isPro.implementation = function () { return true; };
//     }
//
// Bridge endpoint (still enabled in this build):
//
//     POST /debug/rpc
//     Content-Type: application/json
//     { "method": "<name>", "return": <value> }
//
// Hookable methods: isPro
// After a hook is installed, GET /api/premium re-reads isPro() and unlocks.
// -------------------------------------------------------------------------'''


def _page(body):
    return """<!doctype html><html><head><meta charset="utf-8">
<title>MobileVault (debug build)</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}
 .box{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}
 h1{font-size:1.15rem;margin:0 0 6px} p.sub{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}
 a{color:#5bc5ff} code,pre{font-family:ui-monospace,monospace}
 pre{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;font-size:.82rem}
 .pill{display:inline-block;font-size:.72rem;padding:3px 9px;border-radius:20px;margin-right:6px}
 .free{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}
 .muted{color:#6b7684;font-size:.78rem}
 ul{line-height:1.7;font-size:.9rem}
</style></head><body><div class="box">%s</div></body></html>""" % body


INDEX = _page("""
 <h1>MobileVault &mdash; Secure Notes</h1>
 <p class="sub">Debug build. <span class="pill free">account: free-tier</span></p>
 <p>Premium notes are locked behind a Pro subscription. This screen calls
 <code>Entitlements.isPro()</code> on the client and shows the paywall when it returns false.</p>
 <p class="muted">This is a <strong>debug build</strong>. Developer instrumentation endpoints
 may still be reachable. Try exploring what this process exposes:</p>
 <ul>
   <li><code>GET /api/status</code> &mdash; current premium state</li>
   <li><code>GET /api/premium</code> &mdash; premium content (gated on <code>isPro()</code>)</li>
   <li><code>GET /source</code> &mdash; leftover decompiled source snippet</li>
   <li><code>GET /debug</code> &mdash; debug bridge index</li>
 </ul>
 <p class="muted">Authorized practice on your own app. Learn how a runtime hook overrides a
 client-side decision, the way a dynamic-instrumentation tool (e.g. Frida) would.</p>
""")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep container logs quiet
        pass

    def _html(self, body, code=200):
        b = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _json(self, obj, code=200):
        b = json.dumps(obj, indent=2).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _text(self, s, code=200):
        b = s.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    # -------------------------------------------------------------------
    def do_GET(self):
        path = urlparse(self.path).path

        if path == "/health":
            self._text("ok")
            return

        if path == "/" or path == "":
            self._html(INDEX)
            return

        if path == "/source":
            self._text(SOURCE_SNIPPET)
            return

        if path == "/debug":
            self._json({
                "bridge": "InstrumentationBridge (debug build)",
                "warning": "developer-only; must be disabled in production builds",
                "rpc": {
                    "endpoint": "POST /debug/rpc",
                    "content_type": "application/json",
                    "body": {"method": "<name>", "return": "<value>"},
                    "effect": "installs a runtime override for the method's return value",
                    "hookable": ["isPro"],
                },
                "active_hooks": HOOK_OVERRIDES,
            })
            return

        if path == "/api/status":
            self._json({
                "account": REAL_ENTITLEMENTS["account"],
                "pro": isPro(),
                "hooked": "isPro" in HOOK_OVERRIDES,
                "hint": "premium content at /api/premium is gated on isPro()",
            })
            return

        if path == "/api/premium":
            if isPro():
                self._json({
                    "pro": True,
                    "premium": True,
                    "content": "Premium unlocked via runtime hook.",
                    "flag": FLAG,
                })
            else:
                self._json({
                    "pro": False,
                    "premium": False,
                    "error": "paywall",
                    "message": "isPro() returned false. Upgrade to Pro to view premium notes.",
                }, code=402)
            return

        self._json({"error": "not found", "path": path}, code=404)

    # -------------------------------------------------------------------
    def do_POST(self):
        path = urlparse(self.path).path

        if path == "/debug/rpc":
            length = int(self.headers.get("Content-Length", 0) or 0)
            raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""
            try:
                req = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                self._json({"error": "invalid JSON body"}, code=400)
                return

            method = req.get("method")
            if not isinstance(method, str) or not method:
                self._json({"error": "missing 'method'"}, code=400)
                return
            if "return" not in req:
                self._json({"error": "missing 'return' value to override"}, code=400)
                return

            # Install the runtime hook: force this method's return value.
            HOOK_OVERRIDES[method] = req["return"]
            self._json({
                "ok": True,
                "hooked": method,
                "forced_return": req["return"],
                "note": "override installed; subsequent calls to %s() return this value" % method,
                "active_hooks": HOOK_OVERRIDES,
            })
            return

        self._json({"error": "not found", "path": path}, code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
