#!/usr/bin/env python3
"""
Praxis lab: Debug the Broken Container.

A small service that is failing its application health check. It boots fine (the
process is alive) but reports itself UNHEALTHY because a required configuration
value, DB_HOST, was never set in this environment.

The learner's job is a classic DevOps debugging loop:
  1. GET /health  -> see the failure and its reason.
  2. GET /logs    -> read the startup logs; one line reveals the value the deploy
                     manifest expected DB_HOST to be (postgres.internal).
  3. GET /config  -> inspect the current (broken) runtime config.
  4. GET /fix?DB_HOST=postgres.internal -> apply the correct value in-process.
  5. GET /health  -> now 200 healthy, and the health payload includes the FLAG.

Config lives in a module-level dict (single-user container), so the fix persists
for the life of the container. Nothing here is a security exploit — it is a
practical "read the logs, fix the config" exercise.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The value the deploy manifest expects DB_HOST to be. The service is only
# healthy once its runtime config matches this.
EXPECTED_DB_HOST = "postgres.internal"

# Live, in-process runtime configuration. DB_HOST starts unset (None) — that is
# the misconfiguration the learner has to diagnose and repair.
CONFIG = {
    "APP_NAME": "orders-api",
    "APP_ENV": "production",
    "DB_HOST": None,          # <-- required, but not set. This is the bug.
    "DB_PORT": 5432,
    "DB_NAME": "orders",
    "CACHE_TTL_SECONDS": 60,
    "LOG_LEVEL": "info",
}

# Realistic-looking startup logs. One INFO line names the value the deploy
# manifest expected DB_HOST to be, so /logs is enough to solve the lab.
STARTUP_LOGS = """\
2026-07-20T08:14:02Z INFO  orders-api starting (version 2.4.1, pid 1)
2026-07-20T08:14:02Z INFO  loading configuration from environment
2026-07-20T08:14:02Z INFO  APP_ENV=production LOG_LEVEL=info
2026-07-20T08:14:02Z INFO  cache initialised (ttl=60s)
2026-07-20T08:14:02Z INFO  resolving database endpoint from config
2026-07-20T08:14:02Z WARN  DB_HOST is empty; deploy manifest sets it via the DB_HOST env var
2026-07-20T08:14:02Z INFO  expected DB_HOST=postgres.internal (from deploy manifest) but env is empty
2026-07-20T08:14:02Z ERROR cannot open connection pool: no database host configured
2026-07-20T08:14:03Z WARN  readiness probe failing: required config DB_HOST is not set
2026-07-20T08:14:03Z INFO  liveness probe OK (process is up); waiting for valid config
2026-07-20T08:14:03Z HINT  set DB_HOST to the value shown above, then re-check /health
"""


def is_healthy():
    """The service is healthy only when DB_HOST matches the expected value."""
    return CONFIG.get("DB_HOST") == EXPECTED_DB_HOST


LANDING = """<!doctype html><html><head><meta charset="utf-8">
<title>orders-api — service console</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;
   display:flex;min-height:100vh;align-items:center;justify-content:center}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:520px}
 h1{font-size:1.15rem;margin:0 0 4px} p.sub{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}
 code{font-family:ui-monospace,monospace;background:#0d1117;border:1px solid #28313d;
   border-radius:6px;padding:1px 6px}
 ul{line-height:1.9;padding-left:18px} .bad{color:#ff6b6b} .good{color:#5bff9b}
 a{color:#5bc5ff;text-decoration:none}
</style></head><body><div class="box">
 <h1>orders-api &middot; service console</h1>
 <p class="sub">Status: <span class="STATUSCLS">STATUSTEXT</span></p>
 <p>This container is up but its health check is failing. Debug it:</p>
 <ul>
   <li><a href="/health"><code>GET /health</code></a> &mdash; current health and the failure reason</li>
   <li><a href="/logs"><code>GET /logs</code></a> &mdash; startup logs (read these to find the fix)</li>
   <li><a href="/config"><code>GET /config</code></a> &mdash; current runtime configuration</li>
   <li><code>GET /fix?DB_HOST=&lt;value&gt;</code> &mdash; apply a config value in-process</li>
 </ul>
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
        self._send(code, "application/json", json.dumps(obj, indent=2))

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        params = parse_qs(parsed.query)

        # Dedicated liveness probe for the container HEALTHCHECK: the process is
        # alive regardless of app config, so this is always 200.
        if path == "/livez":
            return self._send(200, "text/plain", "ok")

        # Application health / readiness — the heart of the lab.
        if path == "/health":
            if is_healthy():
                return self._json({"status": "healthy", "flag": FLAG})
            return self._json(
                {"status": "unhealthy",
                 "reason": "required config DB_HOST is not set"},
                code=503,
            )

        if path == "/logs":
            return self._send(200, "text/plain; charset=utf-8", STARTUP_LOGS)

        if path == "/config":
            return self._json({
                "config": CONFIG,
                "note": "values shown are the live in-process runtime config",
            })

        if path == "/fix":
            # Accept any config key=value pair, but only DB_HOST matters here.
            if "DB_HOST" in params:
                value = params["DB_HOST"][0]
                CONFIG["DB_HOST"] = value
                if is_healthy():
                    return self._json({
                        "status": "success",
                        "message": "DB_HOST set to '%s' — service is now healthy."
                                   % value,
                        "health": "healthy",
                        "next": "GET /health to retrieve the flag",
                    })
                return self._json({
                    "status": "applied",
                    "message": "DB_HOST set to '%s', but the health check is still "
                               "failing. That is not the value the service "
                               "expects." % value,
                    "health": "unhealthy",
                    "hint": "Read GET /logs — the expected DB_HOST value is in "
                            "the startup output.",
                }, code=400)
            return self._json({
                "status": "error",
                "message": "no config value supplied",
                "usage": "GET /fix?DB_HOST=<value>",
            }, code=400)

        # Landing page.
        healthy = is_healthy()
        page = (LANDING
                .replace("STATUSCLS", "good" if healthy else "bad")
                .replace("STATUSTEXT", "healthy" if healthy else "UNHEALTHY"))
        return self._send(200, "text/html; charset=utf-8", page)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
