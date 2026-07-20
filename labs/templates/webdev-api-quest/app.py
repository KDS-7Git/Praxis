#!/usr/bin/env python3
"""
Praxis lab: REST API Quest — learn to consume a REST API.

This is a LEARNING lab (web development), not a security exploit. It exposes a
small, well-behaved JSON API and asks you to practise the everyday client-side
skills of talking to a REST service:

  * follow pagination (GET /api/users, then the "next" link, page by page),
  * filter a JSON list to find a record (the one user whose role is "admin"),
  * follow a path parameter (GET /api/users/<id> for that user's profile),
  * send a request header (X-Api-Token: <the admin's token>) to unlock /api/flag.

Nothing here is "broken" — the API behaves exactly as a normal REST API would.
The flag is served from the FLAG environment variable; it is never hardcoded.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The admin's API token. The learner discovers this by reading the admin's
# profile (GET /api/users/<adminId>) and then replays it in the X-Api-Token
# header to /api/flag. Only the admin carries a real token.
ADMIN_TOKEN = "tok_a3f9c1e77b52admin"

# ---------------------------------------------------------------------------
# The user directory. Nine users, paginated 3-per-page over 3 pages. Exactly
# ONE user has role "admin" (Priya Anand, id 7) and she lives on the LAST page,
# so the learner has to actually follow pagination to find her. Only the admin
# has a real "token"; everyone else has token null.
# ---------------------------------------------------------------------------
USERS = [
    {"id": 1, "name": "Alice Nguyen",   "role": "member",  "token": None},
    {"id": 2, "name": "Bob Martins",    "role": "member",  "token": None},
    {"id": 3, "name": "Carla Dominguez","role": "editor",  "token": None},
    {"id": 4, "name": "Dinesh Rao",     "role": "member",  "token": None},
    {"id": 5, "name": "Elena Petrova",  "role": "editor",  "token": None},
    {"id": 6, "name": "Farid Hassan",   "role": "member",  "token": None},
    {"id": 7, "name": "Priya Anand",    "role": "admin",   "token": ADMIN_TOKEN},
    {"id": 8, "name": "Grace Okoro",    "role": "member",  "token": None},
    {"id": 9, "name": "Hiro Tanaka",    "role": "editor",  "token": None},
]

PAGE_SIZE = 3
TOTAL_PAGES = (len(USERS) + PAGE_SIZE - 1) // PAGE_SIZE  # -> 3

# Extra profile detail returned by GET /api/users/<id>, keyed by id.
PROFILES = {
    1: {"email": "alice@praxis.test",   "joined": "2025-01-11", "team": "Frontend"},
    2: {"email": "bob@praxis.test",     "joined": "2025-02-02", "team": "Frontend"},
    3: {"email": "carla@praxis.test",   "joined": "2025-02-19", "team": "Content"},
    4: {"email": "dinesh@praxis.test",  "joined": "2025-03-05", "team": "Backend"},
    5: {"email": "elena@praxis.test",   "joined": "2025-03-22", "team": "Content"},
    6: {"email": "farid@praxis.test",   "joined": "2025-04-08", "team": "Backend"},
    7: {"email": "priya@praxis.test",   "joined": "2024-11-01", "team": "Platform"},
    8: {"email": "grace@praxis.test",   "joined": "2025-05-14", "team": "Backend"},
    9: {"email": "hiro@praxis.test",    "joined": "2025-06-30", "team": "Frontend"},
}


INTRO_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>REST API Quest</title>
<style>
 body{font-family:system-ui,-apple-system,sans-serif;background:#0d1117;color:#e7eef6;
   display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:30px 34px;
   max-width:620px;line-height:1.6}
 h1{font-size:1.3rem;margin:0 0 6px}
 p.sub{color:#9aa7b4;font-size:.85rem;margin:0 0 18px}
 code{font-family:ui-monospace,SFMono-Regular,monospace;background:#0d1117;border:1px solid #28313d;
   border-radius:6px;padding:1px 6px;color:#7ee787}
 ol{padding-left:20px} li{margin:8px 0}
 a{color:#5bc5ff}
 .tip{margin-top:18px;padding:12px 14px;border-radius:8px;background:rgba(91,197,255,.08);
   border:1px solid #28313d;font-size:.86rem}
</style></head><body><div class="box">
 <h1>REST API Quest</h1>
 <p class="sub">A friendly JSON API to practise consuming — pagination, path params, and headers.</p>
 <p>This service exposes a small REST API. Your quest is to talk to it like a real API client
    (browser, <code>curl</code>, or <code>fetch</code>) and assemble the flag.</p>
 <ol>
   <li>Start at <a href="/api/users"><code>GET /api/users</code></a> — a paginated list of users.
       Follow the <code>next</code> link through every page.</li>
   <li>Find the one user whose <code>role</code> is <code>"admin"</code>.</li>
   <li>Read that user's profile at <code>GET /api/users/&lt;id&gt;</code> to get their <code>token</code>.</li>
   <li>Call <code>GET /api/flag</code> with the header <code>X-Api-Token: &lt;that token&gt;</code>.</li>
 </ol>
 <div class="tip">Tip with curl:
   <code>curl -s http://localhost:PORT/api/users</code>, then add
   <code>-H "X-Api-Token: ..."</code> for the final call.</div>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # keep the container logs quiet
        pass

    def _send(self, code, ctype, body):
        if not isinstance(body, bytes):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, "application/json; charset=utf-8", json.dumps(obj, indent=2))

    # -- GET /api/users?page=N : paginated list -----------------------------
    def _users_page(self, query):
        try:
            page = int(query.get("page", ["1"])[0])
        except ValueError:
            page = 1
        if page < 1:
            page = 1

        if page > TOTAL_PAGES:
            # Past the end: empty list, no next link. A normal API response.
            return self._json({
                "page": page,
                "total_pages": TOTAL_PAGES,
                "users": [],
                "next": None,
            })

        start = (page - 1) * PAGE_SIZE
        chunk = USERS[start:start + PAGE_SIZE]
        # Public list view: expose id/name/role only, NOT the token.
        listed = [{"id": u["id"], "name": u["name"], "role": u["role"]} for u in chunk]

        nxt = f"/api/users?page={page + 1}" if page < TOTAL_PAGES else None
        return self._json({
            "page": page,
            "total_pages": TOTAL_PAGES,
            "users": listed,
            "next": nxt,
        })

    # -- GET /api/users/<id> : one profile (includes token) -----------------
    def _user_profile(self, uid_raw):
        try:
            uid = int(uid_raw)
        except ValueError:
            return self._json({"error": "user id must be an integer"}, code=400)

        user = next((u for u in USERS if u["id"] == uid), None)
        if user is None:
            return self._json({"error": f"no user with id {uid}"}, code=404)

        profile = PROFILES.get(uid, {})
        return self._json({
            "id": user["id"],
            "name": user["name"],
            "role": user["role"],
            "email": profile.get("email"),
            "joined": profile.get("joined"),
            "team": profile.get("team"),
            # Only the admin has a non-null token here.
            "token": user["token"],
        })

    # -- GET /api/flag : requires the admin token in a header ---------------
    def _flag(self):
        supplied = self.headers.get("X-Api-Token", "")
        if supplied == ADMIN_TOKEN:
            return self._json({
                "flag": FLAG,
                "message": "Quest complete — you paginated, filtered, followed a path "
                           "param, and sent the right header.",
            })
        return self._json({
            "error": "unauthorized",
            "hint": "Send header 'X-Api-Token: <the admin user's token>'. "
                    "Find the admin via /api/users, then read their profile at "
                    "/api/users/<id>.",
        }, code=401)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)

        if path == "/health":
            return self._send(200, "text/plain; charset=utf-8", "ok")

        if path == "/api/users":
            return self._users_page(query)

        if path.startswith("/api/users/"):
            uid_raw = path[len("/api/users/"):]
            return self._user_profile(uid_raw)

        if path == "/api/flag":
            return self._flag()

        if path == "/":
            return self._send(200, "text/html; charset=utf-8", INTRO_HTML)

        return self._json({"error": "not found", "hint": "start at GET /api/users"}, code=404)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
