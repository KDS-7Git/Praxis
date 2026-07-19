#!/usr/bin/env python3
"""
Praxis lab: Path Traversal (Directory Traversal).

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The "Notes" viewer
builds a filesystem path by joining user input straight onto a base directory:

    open(os.path.join(BASE, file))

Nothing checks that the result stays inside BASE, so a filename full of `../`
segments walks up and out of the notes directory and reads arbitrary files — for
example the secret `/flag.txt` written at startup.

The secure version canonicalizes the path and verifies it stays within BASE, or
uses a strict whitelist — shown in the lab guide.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The intended "sandbox" the viewer is *supposed* to be limited to. It lives under
# /tmp because the lab runs as an unprivileged user with no write access to /app.
BASE = "/tmp/notes"

# The secret. It is deliberately placed OUTSIDE the notes directory, at the
# filesystem root, so it can only be reached by escaping BASE via traversal.
FLAG_PATH = "/flag.txt"

NOTES = {
    "readme.txt": (
        "Welcome to NoteBox!\n"
        "This viewer lets you read any note in the notes/ folder.\n"
        "Try: /view?file=readme.txt  or  /view?file=todo.txt\n"
    ),
    "todo.txt": (
        "TODO\n"
        "- water the office plant\n"
        "- rotate the coffee filters\n"
        "- stop concatenating user input into file paths\n"
    ),
    "quote.txt": (
        "\"Any sufficiently trusted input is indistinguishable from a backdoor.\"\n"
    ),
}


def seed_files():
    """Create the notes sandbox and drop the secret flag OUTSIDE of it."""
    os.makedirs(BASE, exist_ok=True)
    for name, body in NOTES.items():
        with open(os.path.join(BASE, name), "w", encoding="utf-8") as fh:
            fh.write(body)
    # Write the flag to the filesystem root, outside BASE, so only a traversal
    # payload (e.g. ../../../../flag.txt) can reach it. The container image
    # pre-creates /flag.txt owned by the lab user precisely so this write succeeds.
    with open(FLAG_PATH, "w", encoding="utf-8") as fh:
        fh.write(FLAG + "\n")


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>NoteBox — Note Viewer</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:460px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 pre{{margin-top:16px;padding:14px 16px;border-radius:8px;background:#0d1117;border:1px solid #28313d;
   font-size:.85rem;line-height:1.5;white-space:pre-wrap;word-break:break-word;overflow:auto}}
 .hint{{color:#9aa7b4;font-size:.78rem;margin-top:14px}}
 code{{font-family:ui-monospace,monospace;word-break:break-all}}
</style></head><body><div class="box">
 <h1>NoteBox &mdash; Note Viewer</h1>
 <p class="sub">Read a note from the <code>notes/</code> folder</p>
 <form method="GET" action="/view">
   <label>File name</label>
   <input name="file" value="readme.txt" autofocus autocomplete="off">
   <button type="submit">View file</button>
 </form>
 <p class="hint">Available notes: readme.txt, todo.txt, quote.txt</p>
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
        parsed = urlparse(self.path)
        if parsed.path.startswith("/health"):
            return self._send("ok")

        params = parse_qs(parsed.query)
        if "file" not in params:
            return self._send(PAGE.format(message=""))

        filename = params.get("file", [""])[0]

        # --- VULNERABLE: user input is joined onto BASE with NO sanitization. ---
        # os.path.join happily accepts "../" segments, and if the input is an
        # absolute path it discards BASE entirely.
        target = os.path.join(BASE, filename)
        try:
            with open(target, "r", encoding="utf-8", errors="replace") as fh:
                content = fh.read()
        except (OSError, ValueError) as e:
            msg = f'<div class="msg err">Could not read file: {escape(str(e))}</div>'
            return self._send(PAGE.format(message=msg))

        banner = ""
        if FLAG in content:
            banner = ('<div class="msg ok">Path traversal! You escaped the notes '
                      "folder and read a file outside it. Flag: <code>"
                      + escape(FLAG) + "</code></div>")
        body = (banner
                + f'<div class="msg ok">Showing <code>{escape(filename)}</code></div>'
                + f"<pre>{escape(content)}</pre>")
        self._send(PAGE.format(message=body))


if __name__ == "__main__":
    seed_files()
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
