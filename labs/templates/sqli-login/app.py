#!/usr/bin/env python3
"""
Praxis lab: SQL Injection — Login Bypass.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The login query is
built by string interpolation, so an attacker can alter its logic. Authenticate as
'admin' (by knowing the password OR by injection) to reveal the flag.

The secure version parameterizes the query — shown in the lab guide.
"""
import os
import sqlite3
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

def make_db():
    db = sqlite3.connect(":memory:", check_same_thread=False)
    db.execute("CREATE TABLE users (username TEXT, password TEXT)")
    db.executemany(
        "INSERT INTO users VALUES (?, ?)",
        [("admin", "S3cr3t-Adm1n-P@ss"), ("alice", "password1"), ("bob", "hunter2")],
    )
    db.commit()
    return db

DB = make_db()

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>MegaCorp Intranet — Login</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:340px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 code{{font-family:ui-monospace,monospace}}
</style></head><body><div class="box">
 <h1>MegaCorp Intranet</h1><p class="sub">Authorized personnel only</p>
 <form method="POST" action="/login">
   <label>Username</label><input name="username" autofocus autocomplete="off">
   <label>Password</label><input name="password" type="password" autocomplete="off">
   <button type="submit">Sign in</button>
 </form>
 {message}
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
        self._send(PAGE.format(message=""))

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        data = parse_qs(self.rfile.read(length).decode())
        username = data.get("username", [""])[0]
        password = data.get("password", [""])[0]

        # --- VULNERABLE: user input is interpolated straight into the SQL. ---
        query = ("SELECT username FROM users "
                 f"WHERE username='{username}' AND password='{password}'")
        try:
            rows = DB.execute(query).fetchall()
        except sqlite3.Error as e:
            msg = f'<div class="msg err">SQL error: {escape(str(e))}</div>'
            return self._send(PAGE.format(message=msg))

        names = [r[0] for r in rows]
        if "admin" in names:
            msg = ('<div class="msg ok">Welcome, admin! Flag: <code>'
                   + escape(FLAG) + "</code></div>")
        elif names:
            msg = ('<div class="msg ok">Logged in as ' + escape(names[0])
                   + " — but only <b>admin</b> can see the flag.</div>")
        else:
            msg = '<div class="msg err">Invalid credentials.</div>'
        self._send(PAGE.format(message=msg))

if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
