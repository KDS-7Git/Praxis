#!/usr/bin/env python3
"""
Praxis lab: APK Recon — The Hardcoded Secret.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. This simulates the
decompiled output of an Android APK (as produced by jadx / apktool). A demo "paid"
app gates its premium unlock behind a secret string that the developer hardcoded
straight into the client. Because the client ships to every device, that secret is
recoverable by anyone who reads the decompiled smali/resources. Read the files,
recover the const-string secret, submit it, and the server reveals the FLAG.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The premium-unlock secret. It lives in the decompiled client (smali below) and is
# the "credential" the learner must recover. It is NOT the flag; submitting it is the
# proof-of-exploit that makes the server hand back the flag (from env).
SECRET = "UNLK-7F3A-PRO-9C21"

# ---------------------------------------------------------------------------
# "Decompiled" source files served as a browsable tree, exactly as a reverse
# engineer would see them after `apktool d demo.apk` / `jadx demo.apk`.
# ---------------------------------------------------------------------------

ANDROID_MANIFEST = """<?xml version="1.0" encoding="utf-8"?>
<!-- Decoded from binary XML by apktool 2.9.3 -->
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.demo.app"
    android:versionCode="14"
    android:versionName="2.3.1">

    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="34"/>
    <uses-permission android:name="android.permission.INTERNET"/>

    <application
        android:label="@string/app_name"
        android:allowBackup="true"
        android:debuggable="true"
        android:theme="@style/Theme.Demo">

        <activity
            android:name="com.demo.app.MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN"/>
                <category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter>
        </activity>

        <activity
            android:name="com.demo.app.PremiumActivity"
            android:exported="false"/>

    </application>
</manifest>
"""

STRINGS_XML = """<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">DemoNotes Pro</string>
    <string name="tagline">Your notes, everywhere.</string>
    <string name="api_base">https://api.demonotes.example.com/v1</string>
    <string name="premium_prompt">Enter your unlock code to activate Premium</string>
    <string name="premium_locked">Premium features are locked</string>
    <string name="premium_unlocked">Premium activated. Thank you!</string>
    <string name="support_email">support@demonotes.example.com</string>
    <!-- NOTE: unlock validation moved into PremiumManager (see smali/) -->
</resources>
"""

# Realistic smali for com.demo.app.PremiumManager, with the hardcoded secret in a
# const-string, exactly as apktool/baksmali would emit it. The secret is compared
# against user input inside checkUnlock().
PREMIUM_MANAGER_SMALI = """.class public Lcom/demo/app/PremiumManager;
.super Ljava/lang/Object;
.source "PremiumManager.java"


# direct methods
.method public constructor <init>()V
    .locals 0

    .prologue
    invoke-direct {p0}, Ljava/lang/Object;-><init>()V

    return-void
.end method


# virtual methods
.method public checkUnlock(Ljava/lang/String;)Z
    .locals 3
    .param p1, "input"    # Ljava/lang/String;

    .prologue
    .line 27
    const-string v1, "UNLK-7F3A-PRO-9C21"

    .line 28
    .local v1, "secret":Ljava/lang/String;
    invoke-virtual {p1}, Ljava/lang/String;->trim()Ljava/lang/String;

    move-result-object v2

    .line 29
    invoke-virtual {v1, v2}, Ljava/lang/String;->equals(Ljava/lang/Object;)Z

    move-result v0

    .line 30
    .local v0, "ok":Z
    if-eqz v0, :cond_0

    .line 31
    invoke-direct {p0}, Lcom/demo/app/PremiumManager;->activatePremium()V

    .line 33
    :cond_0
    return v0
.end method

.method private activatePremium()V
    .locals 2

    .prologue
    .line 40
    const-string v0, "premium"

    const-string v1, "true"

    invoke-static {v0, v1}, Lcom/demo/app/Prefs;->put(Ljava/lang/String;Ljava/lang/String;)V

    return-void
.end method
"""

# Static, dependency-free directory index of the "decompiled" tree.
FILES = {
    "/source/AndroidManifest.xml": (ANDROID_MANIFEST, "text/xml; charset=utf-8"),
    "/source/res/values/strings.xml": (STRINGS_XML, "text/xml; charset=utf-8"),
    "/source/smali/com/demo/app/PremiumManager.smali": (
        PREMIUM_MANAGER_SMALI,
        "text/plain; charset=utf-8",
    ),
}

PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:820px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.25rem;margin:0 0 6px}} h2{{font-size:1rem;margin:20px 0 8px}}
 p.sub{{color:#9aa7b4;font-size:.85rem;margin:0 0 18px}} p{{line-height:1.5}}
 a{{color:#5bc5ff;text-decoration:none}} a:hover{{text-decoration:underline}}
 code,pre{{font-family:ui-monospace,monospace}}
 ul{{line-height:1.9}} li code{{color:#9ad}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto}}
 form{{margin-top:8px;display:flex;gap:8px;flex-wrap:wrap}}
 input{{padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;color:#e7eef6;min-width:260px}}
 button{{padding:9px 16px;border:0;border-radius:8px;background:#5bc5ff;color:#06121c;font-weight:600;cursor:pointer}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;padding:12px;border-radius:8px;margin-top:14px}}
 .bad{{background:rgba(248,81,73,.10);border:1px solid #f85149;color:#f85149;padding:12px;border-radius:8px;margin-top:14px}}
 .flag{{font-size:1.05rem;font-weight:700;word-break:break-all}}
 .tag{{display:inline-block;background:#28313d;color:#9aa7b4;font-size:.7rem;padding:2px 8px;border-radius:999px;margin-left:6px}}
</style></head><body><div class="box">{body}</div></body></html>"""

HOME_BODY = """
<h1>DemoNotes Pro <span class="tag">decompiled APK</span></h1>
<p class="sub">Static reverse-engineering sandbox — output of <code>apktool d demo.apk</code> / <code>jadx demo.apk</code></p>
<p>This is the <strong>decompiled source of a demo paid Android app</strong> (<code>com.demo.app</code>).
Its <em>Premium</em> features are locked behind an unlock code that the developer
validates <strong>entirely on the client</strong>. Everything the app ships with is
right here in the extracted files — including whatever secret it checks against.</p>

<h2>Browse the decompiled files</h2>
<ul>
  <li><a href="/source/AndroidManifest.xml"><code>/source/AndroidManifest.xml</code></a> &mdash; decoded binary manifest (package, activities)</li>
  <li><a href="/source/res/values/strings.xml"><code>/source/res/values/strings.xml</code></a> &mdash; app strings &amp; <code>api_base</code></li>
  <li><a href="/source/smali/com/demo/app/PremiumManager.smali"><code>/source/smali/com/demo/app/PremiumManager.smali</code></a> &mdash; the unlock logic</li>
</ul>

<h2>Unlock Premium</h2>
<p>Recover the unlock code from the decompiled files, then submit it. A correct code
activates Premium and reveals the flag.</p>
<form method="POST" action="/api/unlock">
  <input name="code" placeholder="UNLK-XXXX-XXX-XXXX" autocomplete="off"/>
  <button type="submit">Unlock</button>
</form>
<p class="sub" style="margin-top:14px">API: <code>POST /api/unlock</code> (form field or JSON <code>code</code>) &middot;
also <code>GET /unlock?code=...</code></p>
"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _html(self, body, code=200, title="DemoNotes Pro (decompiled)"):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(PAGE.format(title=title, body=body).encode())

    def _raw(self, text, ctype):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(text.encode())

    def _json(self, obj, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(obj).encode())

    # --- unlock evaluation (shared by GET/POST) ---
    def _unlock_result_html(self, code):
        if code is not None and code.strip() == SECRET:
            body = (
                '<h1>Premium activated ✅</h1>'
                '<p>The unlock code matched the value hardcoded in '
                '<code>PremiumManager.checkUnlock()</code>. Here is your flag:</p>'
                '<div class="ok flag">{}</div>'
                '<p class="sub" style="margin-top:16px"><a href="/">&larr; back to the file tree</a></p>'
            ).format(FLAG)
            return self._html(body, title="Premium unlocked")
        body = (
            '<h1>Invalid unlock code ❌</h1>'
            '<p class="bad">That code does not match. Read the decompiled '
            '<code>PremiumManager.smali</code> and look for the <code>const-string</code> '
            'compared inside <code>checkUnlock()</code>.</p>'
            '<p class="sub"><a href="/">&larr; back</a></p>'
        )
        return self._html(body, code=200, title="Locked")

    def do_GET(self):
        u = urlparse(self.path)
        path = u.path
        if path.startswith("/health"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        if path == "/":
            return self._html(HOME_BODY)
        if path in FILES:
            text, ctype = FILES[path]
            return self._raw(text, ctype)
        if path == "/unlock":
            q = parse_qs(u.query)
            code = (q.get("code") or [None])[0]
            return self._unlock_result_html(code)
        self._html("<h1>404 Not Found</h1><p class=\"sub\"><a href=\"/\">home</a></p>",
                   code=404, title="404")

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != "/api/unlock":
            return self._html("<h1>404 Not Found</h1>", code=404, title="404")
        length = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        code = None
        ctype = (self.headers.get("Content-Type") or "").lower()
        if "application/json" in ctype:
            try:
                code = (json.loads(raw) or {}).get("code")
            except Exception:
                code = None
        else:
            code = (parse_qs(raw).get("code") or [None])[0]
        # Serve JSON to API/JSON clients, HTML to browsers.
        wants_json = "application/json" in ctype or "application/json" in (
            self.headers.get("Accept") or "").lower()
        if wants_json:
            if code is not None and code.strip() == SECRET:
                return self._json({"status": "unlocked", "premium": True, "flag": FLAG})
            return self._json({"status": "locked", "premium": False,
                               "error": "invalid unlock code"}, code=200)
        return self._unlock_result_html(code)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
