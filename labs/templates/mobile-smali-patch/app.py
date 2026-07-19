#!/usr/bin/env python3
"""
Praxis lab: Keygen — The Offline Unlock Algorithm.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The "app" ships
the ENTIRE license-check algorithm inside the client (visible as decompiled
smali / Java). Because the unlock code is derived deterministically from a
device id the attacker can see, anyone who reads the algorithm can reimplement
it and generate a valid code offline — a classic keygen. No server secret is
involved: the check is a pure function of public data.

The secure design (see the guide) validates codes with a server-side signature
the client cannot forge, so reading the client tells the attacker nothing.
"""
import os
import json
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# ---------------------------------------------------------------------------
# The offline unlock algorithm.
#
# THIS IS THE VULNERABILITY: the exact same routine is shipped to the client
# (see /source/smali/... and /source/java/Licensing.java). It turns a public,
# fixed device id into the valid unlock code using no server-side secret:
#
#   1. reverse the device id string
#   2. XOR every byte with the constant key 0x2A (42)
#   3. lowercase-hex encode the resulting bytes
#   4. uppercase the hex and prefix with "PRO-"
#
# A learner who reads the source can reproduce this and mint a code for any
# device id. That is exactly the point of the lab.
# ---------------------------------------------------------------------------
DEVICE_ID = "DEMO-DEVICE-42"
XOR_KEY = 0x2A


def compute_code(device_id: str) -> str:
    reversed_id = device_id[::-1]
    xored = bytes((ord(c) ^ XOR_KEY) for c in reversed_id)
    return "PRO-" + xored.hex().upper()


VALID_CODE = compute_code(DEVICE_ID)

# ---------------------------------------------------------------------------
# The "decompiled" source served to the learner. This is the readable evidence
# they must study to build the keygen. The Java and smali both describe the
# SAME algorithm implemented above.
# ---------------------------------------------------------------------------
JAVA_SOURCE = """// Decompiled from classes.dex -> com/demo/app/Licensing.java
// This runs entirely on the device. No network call is made to validate a code.
package com.demo.app;

public final class Licensing {

    // The unlock code is derived purely from the device id below.
    private static final String DEVICE_ID = "DEMO-DEVICE-42";
    private static final int XOR_KEY = 0x2A; // 42

    /**
     * Returns the code the app considers valid for this device.
     * Algorithm:
     *   1. reverse the device id
     *   2. XOR each character with XOR_KEY (0x2A)
     *   3. hex-encode the bytes (lower case)
     *   4. upper-case the hex, prefix with "PRO-"
     */
    public static String expectedCode(String deviceId) {
        StringBuilder rev = new StringBuilder(deviceId).reverse();
        StringBuilder hex = new StringBuilder();
        for (int i = 0; i < rev.length(); i++) {
            int b = (rev.charAt(i) ^ XOR_KEY) & 0xFF;
            hex.append(String.format("%02x", b));
        }
        return "PRO-" + hex.toString().toUpperCase();
    }

    /** The client-side license gate. */
    public static boolean isActivated(String userEntered) {
        return expectedCode(DEVICE_ID).equals(userEntered);
    }
}
"""

SMALI_SOURCE = """.class public final Lcom/demo/app/Licensing;
.super Ljava/lang/Object;
.source "Licensing.java"

# static fields
.field private static final DEVICE_ID:Ljava/lang/String; = "DEMO-DEVICE-42"

.field private static final XOR_KEY:I = 0x2a


# The unlock code is computed on-device from DEVICE_ID. No secret, no network.
# Algorithm: reverse(deviceId) -> XOR each byte with 0x2a -> lower-hex -> upper -> "PRO-" prefix
.method public static expectedCode(Ljava/lang/String;)Ljava/lang/String;
    .registers 7

    # StringBuilder(deviceId).reverse()
    new-instance v0, Ljava/lang/StringBuilder;
    invoke-direct {v0, p0}, Ljava/lang/StringBuilder;-><init>(Ljava/lang/String;)V
    invoke-virtual {v0}, Ljava/lang/StringBuilder;->reverse()Ljava/lang/StringBuilder;
    move-result-object v0

    new-instance v1, Ljava/lang/StringBuilder;
    invoke-direct {v1}, Ljava/lang/StringBuilder;-><init>()V

    const/4 v2, 0x0
    :loop
    invoke-virtual {v0}, Ljava/lang/StringBuilder;->length()I
    move-result v3
    if-ge v2, v3, :done

    invoke-virtual {v0, v2}, Ljava/lang/StringBuilder;->charAt(I)C
    move-result v4
    const/16 v5, 0x2a           # XOR_KEY = 42
    xor-int/2addr v4, v5        # ch ^ 0x2a
    and-int/lit16 v4, v4, 0xff  # & 0xFF

    # String.format("%02x", b) then append
    const-string v6, "%02x"
    # ... append two-digit lower hex of v4 into v1 ...
    add-int/lit8 v2, v2, 0x1
    goto :loop

    :done
    # "PRO-" + hex.toUpperCase()
    invoke-virtual {v1}, Ljava/lang/StringBuilder;->toString()Ljava/lang/String;
    move-result-object v1
    invoke-virtual {v1}, Ljava/lang/String;->toUpperCase()Ljava/lang/String;
    move-result-object v1
    new-instance v0, Ljava/lang/StringBuilder;
    invoke-direct {v0}, Ljava/lang/StringBuilder;-><init>()V
    const-string v3, "PRO-"
    invoke-virtual {v0, v3}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;
    invoke-virtual {v0, v1}, Ljava/lang/StringBuilder;->append(Ljava/lang/String;)Ljava/lang/StringBuilder;
    invoke-virtual {v0}, Ljava/lang/StringBuilder;->toString()Ljava/lang/String;
    move-result-object v0
    return-object v0
.end method

.method public static isActivated(Ljava/lang/String;)Z
    .registers 3
    const-string v0, "DEMO-DEVICE-42"
    invoke-static {v0}, Lcom/demo/app/Licensing;->expectedCode(Ljava/lang/String;)Ljava/lang/String;
    move-result-object v0
    invoke-virtual {v0, p0}, Ljava/lang/String;->equals(Ljava/lang/Object;)Z
    move-result v0
    return v0
.end method
"""

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>DemoPro — Activation</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code,pre{{font-family:ui-monospace,monospace}}
 .kv{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px 14px;margin:0 0 16px}}
 .kv b{{color:#5bc5ff}}
 input{{padding:8px 10px;border-radius:8px;border:1px solid #28313d;background:#0d1117;color:#e7eef6;width:340px}}
 button{{padding:9px 14px;border:0;border-radius:8px;background:#5bc5ff;color:#06121c;font-weight:600;cursor:pointer}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;padding:10px;border-radius:8px;margin-top:14px}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149;padding:10px;border-radius:8px;margin-top:14px}}
 ul{{font-size:.9rem;line-height:1.5}}
</style></head><body><div class="box">
 <h1>DemoPro Activation</h1>
 <p class="sub">This copy is unregistered. Enter your unlock code to activate PRO features.</p>
 <div class="kv">Device ID: <b>{device_id}</b></div>
 <p style="font-size:.9rem">Enter the unlock code issued for this device:</p>
 <div>
   <input id="code" placeholder="PRO-..." autocomplete="off">
   <button onclick="activate()">Activate</button>
 </div>
 <div id="out"></div>
 <p class="sub" style="margin-top:22px">Support &amp; source bundle (shipped with the APK):</p>
 <ul>
   <li><a href="/source/smali/com/demo/app/Licensing.smali">Licensing.smali</a> (decompiled bytecode)</li>
   <li><a href="/source/java/Licensing.java">Licensing.java</a> (readable equivalent)</li>
 </ul>
<script>
async function activate(){{
  const code=document.getElementById('code').value.trim();
  const r=await fetch('/api/activate',{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{code:code}})}});
  const j=await r.json();
  const out=document.getElementById('out');
  if(j.activated){{out.innerHTML='<div class="ok">Activated! Flag: '+j.flag+'</div>';}}
  else{{out.innerHTML='<div class="err">'+(j.error||'Invalid unlock code.')+'</div>';}}
}}
</script>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(data)

    def _json(self, obj, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(obj).encode())

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/health"):
            return self._send("ok")
        if path == "/source/java/Licensing.java":
            return self._send(JAVA_SOURCE, ctype="text/plain; charset=utf-8")
        if path == "/source/smali/com/demo/app/Licensing.smali":
            return self._send(SMALI_SOURCE, ctype="text/plain; charset=utf-8")
        if path == "/":
            return self._send(PAGE.format(device_id=escape(DEVICE_ID)))
        return self._send("<h1>404 Not Found</h1>", code=404)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/api/activate":
            return self._json({"error": "not found"}, code=404)
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw.decode() or "{}")
            submitted = str(body.get("code", ""))
        except Exception:
            return self._json({"error": "bad request"}, code=400)
        # The whole check is a client-reproducible pure function — the keygen.
        if submitted == VALID_CODE:
            return self._json({"activated": True, "flag": FLAG})
        return self._json({"activated": False, "error": "Invalid unlock code."})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
