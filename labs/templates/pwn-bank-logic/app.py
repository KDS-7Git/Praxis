#!/usr/bin/env python3
"""
Praxis lab: Logic exploitation (pwn) over HTTP — negative-amount transfer.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. A toy bank lets you
transfer money between your checking and savings accounts. It validates that you
have enough balance, but it never checks that the amount is POSITIVE — so a negative
transfer moves money the wrong way and mints funds out of thin air. Reach a balance
of 1,000,000 and the vault unlocks the flag. This is a business-logic bug: every
individual step is "allowed", but the rules don't hold together.
"""
import os
import json
from urllib.parse import parse_qs
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")
GOAL = 1_000_000

# Single-session in-memory state (the lab is one isolated container per player).
state = {"checking": 100, "savings": 100}

HOME = """<!doctype html><html><head><meta charset="utf-8"><title>Logic Bank</title>
<style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0}
.wrap{max-width:680px;margin:0 auto;padding:44px 24px}h1{font-size:1.5rem;margin:0 0 6px}
.card{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:20px 22px;margin:14px 0}
code{font-family:ui-monospace,monospace;color:#9ad}pre{white-space:pre-wrap}</style></head><body><div class="wrap">
<h1>Logic Bank</h1>
<div class="card"><h2>Your accounts</h2>
<p>Starting balance: checking <code>100</code>, savings <code>100</code>.</p>
<p>Transfer between them:</p>
<pre>POST /transfer   (form)  from=checking&amp;to=savings&amp;amount=50
GET  /balance            current balances (JSON)
GET  /vault              unlocks when checking reaches %d</pre>
<p>The teller checks you can afford a transfer before moving the money.</p></div>
</div></body></html>""" % GOAL


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def _html(self, body, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/health"):
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            return self.wfile.write(b"ok")
        if path == "/balance":
            return self._json(state)
        if path == "/vault":
            if state["checking"] >= GOAL:
                return self._html("<h1>Vault unlocked</h1><p>flag: <code>%s</code></p>" % FLAG)
            return self._html("<h1>Vault locked</h1><p>Need checking &ge; %d, you have %d.</p>"
                              % (GOAL, state["checking"]), code=403)
        if path == "/":
            return self._html(HOME)
        self._html("<h1>404</h1>", code=404)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/transfer":
            return self._html("<h1>404</h1>", code=404)
        length = int(self.headers.get("Content-Length", 0) or 0)
        form = parse_qs(self.rfile.read(length).decode("utf-8", "replace"))
        src = (form.get("from", ["checking"])[0])
        dst = (form.get("to", ["savings"])[0])
        try:
            amount = int(form.get("amount", ["0"])[0])
        except ValueError:
            return self._json({"error": "amount must be an integer"}, code=400)
        if src not in state or dst not in state or src == dst:
            return self._json({"error": "unknown or identical accounts"}, code=400)
        # VULN: checks affordability but NOT that amount is positive. A negative amount
        # withdraws a negative sum from `src` (increasing it) and deposits a negative sum
        # into `dst`. Attacker inflates `src` without bound.
        if state[src] < amount:
            return self._json({"error": "insufficient funds"}, code=400)
        state[src] -= amount
        state[dst] += amount
        return self._json({"ok": True, "balances": state,
                           "hint": "checking >= %d unlocks /vault" % GOAL})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
