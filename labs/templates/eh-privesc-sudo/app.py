#!/usr/bin/env python3
"""
Praxis lab: Privilege Escalation — sudo Misconfig.

INTENTIONALLY VULNERABLE (by simulation), for isolated hands-on learning only.
This app fakes a low-privileged shell over HTTP. `GET/POST /run?cmd=...` runs a
tiny whitelist of *emulated* commands and returns canned-but-realistic output.

The simulated box has a sudo misconfiguration: user `labuser` (uid=1000) may run
`/usr/bin/find` as root with NOPASSWD. `find` is a GTFOBins shell-spawning /
file-reading binary, so `sudo find ... -exec cat /root/flag.txt ...` reads a file
owned by root. When the app detects that GTFOBins-style privesc against the
allowed binary, it returns the FLAG (simulating the root-level file read).

Nothing here actually escalates privilege — the emulator recognises the correct
technique and reveals the flag. The real fix (least privilege / no NOPASSWD on
shell-spawning binaries) is explained in the lab guide.
"""
import os
import re
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The single binary the sudoers misconfig lets us run as root, NOPASSWD.
ALLOWED_BIN = "find"
FLAG_FILE = "/root/flag.txt"

SUDO_L = (
    "Matching Defaults entries for labuser on target:\n"
    "    env_reset, mail_badpass,\n"
    "    secure_path=/usr/local/sbin\\:/usr/local/bin\\:/usr/sbin\\:/usr/bin\\:/sbin\\:/bin\n"
    "\n"
    "User labuser may run the following commands on target:\n"
    "    (root) NOPASSWD: /usr/bin/find\n"
)

HOME_LS = (
    "total 24\n"
    "drwxr-xr-x 2 labuser labuser 4096 Jul 20 10:00 .\n"
    "drwxr-xr-x 3 root    root    4096 Jul 20 10:00 ..\n"
    "-rw-r--r-- 1 labuser labuser  220 Jul 20 10:00 .bash_logout\n"
    "-rw-r--r-- 1 labuser labuser 3771 Jul 20 10:00 .bashrc\n"
    "-rw-r--r-- 1 labuser labuser  807 Jul 20 10:00 .profile\n"
    "-rw-r--r-- 1 labuser labuser   92 Jul 20 10:00 notes.txt\n"
)

NOTES = (
    "Ops handed me a low-priv shell to triage the box.\n"
    "Run `sudo -l` -- I think I can run something as root without a password.\n"
)


def is_privesc(cmd):
    """Flexibly detect a correct GTFOBins-style privesc via the allowed binary.

    Accepts any invocation that runs the allowed binary under sudo and uses its
    -exec/-execdir feature to read /root/flag.txt (directly or via the {} match).
    This covers the common GTFOBins `find` techniques, e.g.:
        sudo find /root/flag.txt -exec cat {} \\;
        sudo find . -exec cat /root/flag.txt \\; -quit
        sudo find /root -name flag.txt -exec /bin/cat {} +
    """
    c = cmd.lower()
    if "sudo" not in c:
        return False
    # Must invoke the allowed binary (bare `find` or a full path like /usr/bin/find).
    if not re.search(r"(^|[\s/])" + re.escape(ALLOWED_BIN) + r"(\s|$)", c):
        return False
    uses_exec = "-exec" in c  # covers -exec and -execdir
    if not uses_exec:
        return False
    reads_flag_path = "/root/flag.txt" in c
    # A file-reading command inside the -exec (GTFOBins uses cat; accept pagers too).
    reader = any(p in c for p in ("cat", "less", "more", "head", "tail", "nl", "od", "xxd"))
    brace = "{}" in c
    # Route A: -exec <reader> /root/flag.txt  (scan cwd, read the flag literally)
    if reader and reads_flag_path:
        return True
    # Route B: find <path>/flag -exec <reader> {}  (find the flag, read the match)
    if reader and brace and ("/root" in c or "flag.txt" in c):
        return True
    # Route C: find /root/flag.txt -exec {} ... (spawn reads the matched path)
    if reads_flag_path and brace:
        return True
    return False


def emulate(cmd):
    """Return (output, solved) for the emulated command."""
    raw = cmd.strip()
    if not raw:
        return "", False

    # --- The intended escalation: correct sudo+find GTFOBins read of /root/flag.txt ---
    if is_privesc(raw):
        # Simulates find running as root and cat'ing the root-owned flag file.
        return FLAG + "\n", True

    c = raw.lower()

    # A sudo call against the allowed binary that ISN'T reading the flag: hint.
    if "sudo" in c and re.search(r"(^|[\s/])" + re.escape(ALLOWED_BIN) + r"(\s|$)", c):
        return (
            "find: you can run this as root, but this invocation did nothing useful.\n"
            "Hint: use find's -exec to read " + FLAG_FILE + " as root "
            "(GTFOBins). Try: sudo find /root/flag.txt -exec cat {} \\;\n"
        ), False

    # sudo -l : reveal the misconfiguration
    if re.match(r"sudo\s+-l\b", c) or c == "sudo --list":
        return SUDO_L, False

    # Reading root-owned files WITHOUT sudo is denied for uid=1000.
    if re.match(r"(cat|less|more|head|tail|nl)\s+/root/flag\.txt", c):
        return "cat: /root/flag.txt: Permission denied\n", False
    if re.match(r"ls\b.*/root\b", c):
        return "ls: cannot open directory '/root': Permission denied\n", False
    if re.match(r"(cd|cat|ls)\s+/root", c):
        return "-bash: /root: Permission denied\n", False

    # Basic recon commands.
    if c == "id" or c == "sudo id":
        return "uid=1000(labuser) gid=1000(labuser) groups=1000(labuser)\n", False
    if c == "whoami":
        return "labuser\n", False
    if c == "pwd":
        return "/home/labuser\n", False
    if c == "hostname":
        return "target\n", False
    if c.startswith("uname"):
        return "Linux target 5.15.0-praxis #1 SMP x86_64 GNU/Linux\n", False
    if re.match(r"ls(\s+-\w+)?\s*$", c) or re.match(r"ls\s+-la?\s*$", c) \
            or re.match(r"ls\b.*(\.|/home/labuser)\s*$", c):
        if "-l" in c or "-la" in c or "-al" in c:
            return HOME_LS, False
        return ".bash_logout  .bashrc  .profile  notes.txt\n", False
    if re.match(r"(cat|less|more|head|tail)\s+(\./)?notes\.txt", c) \
            or re.match(r"(cat|less|more|head|tail)\s+/home/labuser/notes\.txt", c):
        return NOTES, False
    if c == "sudo" or c == "sudo -h" or c == "sudo --help":
        return "usage: sudo -l | sudo <command>\n", False
    if c in ("help", "?"):
        return (
            "Emulated shell. Useful starting points: id, whoami, sudo -l, "
            "ls -la, cat notes.txt, ls -la /root\n"
        ), False

    # Unknown command.
    first = raw.split()[0]
    return "-bash: " + first + ": command not found\n", False


PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>target :: labuser shell</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:820px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code{{font-family:ui-monospace,monospace;color:#c8d3de}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;
   white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,monospace;font-size:.82rem}}
 form{{display:flex;gap:8px;margin:6px 0 4px}}
 .prompt{{color:#3fb950;font-family:ui-monospace,monospace;align-self:center}}
 input{{flex:1;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;font-family:ui-monospace,monospace}}
 button{{padding:9px 14px;border:0;border-radius:8px;background:#5bc5ff;color:#06121c;font-weight:600;cursor:pointer}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950;padding:10px;border-radius:8px;margin-top:14px}}
 .hint{{color:#9aa7b4;font-size:.78rem;margin-top:14px}}
</style></head><body><div class="box">
 <h1>target &mdash; restricted shell</h1>
 <p class="sub">You are <code>labuser</code> (uid=1000). Enumerate your access and escalate to root.</p>
 <form method="GET" action="/run">
   <span class="prompt">labuser@target:~$</span>
   <input name="cmd" placeholder="try: sudo -l" autofocus autocomplete="off" value="{cmd}">
   <button type="submit">run</button>
 </form>
 {result}
 <p class="hint">Whitelisted starting points: <code>id</code>, <code>whoami</code>,
 <code>sudo -l</code>, <code>ls -la</code>, <code>cat notes.txt</code>, <code>ls -la /root</code>.
 A correct root-level read of <code>/root/flag.txt</code> reveals the flag.</p>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _html(self, body, code=200):
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(body.encode())

    def _run_and_render(self, cmd):
        out, solved = emulate(cmd)
        block = ""
        if cmd.strip():
            rendered = "labuser@target:~$ " + cmd + "\n" + out
            block = "<pre>" + escape(rendered) + "</pre>"
            if solved:
                block += ('<div class="ok">Root file read successful &mdash; '
                          'submit the flag above to score this lab.</div>')
        self._html(PAGE.format(result=block, cmd=escape(cmd, quote=True)))

    def do_GET(self):
        u = urlparse(self.path)
        if u.path.startswith("/health"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        if u.path.startswith("/run"):
            q = parse_qs(u.query)
            cmd = q.get("cmd", [""])[0]
            return self._run_and_render(cmd)
        self._html(PAGE.format(result="", cmd=""))

    def do_POST(self):
        u = urlparse(self.path)
        if not u.path.startswith("/run"):
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length).decode(errors="replace") if length else ""
        data = parse_qs(body)
        cmd = data.get("cmd", [""])[0]
        if not cmd:  # allow ?cmd= on the POST URL too
            cmd = parse_qs(u.query).get("cmd", [""])[0]
        self._run_and_render(cmd)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
