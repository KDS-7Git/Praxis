#!/usr/bin/env python3
"""
Praxis lab: Offline Hash Cracking (weak, unsalted MD5).

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. A stolen
credential record exposes an unsalted MD5 password hash. MD5 is fast and
unsalted, so an attacker can hash a wordlist of common passwords offline and
compare each digest to the leaked hash until one matches. The recovered
plaintext then logs in and reveals the flag.

The secure version uses a slow, salted password KDF (bcrypt/scrypt/Argon2)
plus MFA — shown in the lab guide. Python standard library only.
"""
import os
import json
import hashlib
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The looted account. The plaintext is a common password that appears in the
# wordlist we serve at /wordlist.txt — that is the whole point of the lab.
VICTIM_USER = "admin"
VICTIM_PLAINTEXT = "sunshine"

# --- WEAK: unsalted, single-round MD5. Stored/leaked as a bare hex digest. ---
LEAKED_HASH = hashlib.md5(VICTIM_PLAINTEXT.encode()).hexdigest()
HASH_TYPE = "MD5"

# A modest candidate list of common passwords. It INCLUDES the correct one so
# the lab is fully self-contained (no external rockyou.txt required).
WORDLIST = """\
123456
password
12345678
qwerty
123456789
12345
1234
111111
1234567
dragon
123123
baseball
abc123
football
monkey
letmein
shadow
master
666666
qwertyuiop
123321
mustang
1234567890
michael
654321
superman
1qaz2wsx
7777777
121212
000000
qazwsx
123qwe
killer
trustno1
jordan
jennifer
zxcvbnm
asdfgh
hunter
buster
soccer
harley
batman
andrew
tigger
sunshine
iloveyou
2000
charlie
robert
thomas
hockey
ranger
daniel
starwars
klaster
112233
george
computer
michelle
jessica
pepper
1111
zxcvbn
555555
11111111
131313
freedom
777777
pass
maggie
159753
aaaaaa
ginger
princess
joshua
cheese
amanda
summer
love
ashley
nicole
chelsea
biteme
matthew
access
yankees
987654321
dallas
austin
thunder
taylor
matrix
william
corvette
hello
martin
heather
secret
merlin
diamond
1234qwer
gfhjkm
hammer
silver
222222
88888888
anthony
justin
bailey
q1w2e3r4t5
patrick
internet
scooter
orange
11111
golfer
cookie
richard
samantha
bigdog
guitar
jackson
whatever
mickey
chicken
sparky
snoopy
maverick
phoenix
camaro
sexy
peanut
morgan
welcome
falcon
cowboy
ferrari
samsung
andrea
smokey
steelers
joseph
mercedes
dakota
arsenal
eagles
melissa
boomer
booboo
spider
nascar
monster
tigers
yellow
xxxxxx
123123123
gateway
marina
diablo
bulldog
qwer1234
compaq
purple
hardcore
banana
junior
hannah
123654
porsche
lakers
iceman
money
cowboys
987654
london
tennis
999999
ncc1701
coffee
scooby
0000
miller
boston
q1w2e3r4
fuckoff
brandon
yamaha
chester
mother
forever
johnny
edward
333333
oliver
redsox
player
nikita
knight
fender
barney
midnight
please
brandy
chicago
badboy
iwantu
slayer
rangers
charles
angel
flower
bigdaddy
rabbit
wizard
bigdick
jasper
enter
rachel
chris
steven
winner
adidas
victoria
natasha
1q2w3e4r
jasmine
winter
prince
panties
marine
ghbdtn
fishing
cocacola
maxwell
qwer1234567
sammy
5150
1911
scorpio
qwerty123
kitten
gandalf
freddy
alexis
101010
sophie
jonathan
gabriel
chocolate
sydney
loveme
1qazxsw2
qwe123
987456321
passw0rd
p@ssw0rd
letmein123
admin
admin123
root
toor
"""

WORDLIST_BYTES = WORDLIST.encode()

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>LootLocker — Stolen Credential Dump</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;padding:40px}}
 .box{{max-width:760px;margin:0 auto;background:#151b23;border:1px solid #28313d;border-radius:14px;padding:26px}}
 h1{{font-size:1.15rem;margin:0 0 6px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 a{{color:#5bc5ff}} code,pre{{font-family:ui-monospace,monospace}}
 pre{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:12px;overflow:auto;color:#5bc5ff}}
 .rec{{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:14px 16px;margin:14px 0}}
 .rec div{{margin:4px 0;font-size:.9rem}} .k{{color:#9aa7b4}} .v{{color:#e7eef6;font-family:ui-monospace,monospace}}
 .hash{{color:#5bc5ff;word-break:break-all}} p{{font-size:.9rem;line-height:1.55}}
</style></head><body><div class="box">
 <h1>LootLocker</h1><p class="sub">Exfiltrated from a breached box — one credential record recovered</p>
 <p>You looted a single row from a legacy user table. The password was stored as
    a bare, unsalted <b>{hash_type}</b> digest. Crack it offline, then log in.</p>
 <div class="rec">
   <div><span class="k">username:</span> <span class="v">{username}</span></div>
   <div><span class="k">hash&nbsp;type:</span> <span class="v">{hash_type}</span> (unsalted)</div>
   <div><span class="k">password&nbsp;hash:</span> <span class="v hash">{leaked_hash}</span></div>
 </div>
 <p>Candidate wordlist (includes the answer): <a href="/wordlist.txt">/wordlist.txt</a><br>
    Machine-readable record: <a href="/loot">/loot</a></p>
 <p class="sub">When you recover the plaintext, POST it to log in:</p>
 <pre>curl -s -X POST {base}/login \\
  -H 'Content-Type: application/json' \\
  -d '{{"username":"{username}","password":"&lt;PLAINTEXT&gt;"}}'</pre>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, body, code=200, ctype="text/html; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body if isinstance(body, bytes) else body.encode())

    def _json(self, obj, code=200):
        self._send(json.dumps(obj), code, "application/json")

    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith("/health"):
            return self._send("ok")
        if path == "/wordlist.txt":
            return self._send(WORDLIST_BYTES, 200, "text/plain; charset=utf-8")
        if path == "/loot":
            return self._json({
                "username": VICTIM_USER,
                "hash_type": HASH_TYPE,
                "salted": False,
                "password_hash": LEAKED_HASH,
                "hint": "unsalted MD5 of a common password; see /wordlist.txt",
            })
        # homepage: human-readable loot record
        self._send(PAGE.format(
            username=escape(VICTIM_USER),
            hash_type=escape(HASH_TYPE),
            leaked_hash=escape(LEAKED_HASH),
            base="http://TARGET",
        ))

    def do_POST(self):
        if urlparse(self.path).path != "/login":
            return self._json({"error": "not found"}, 404)
        length = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""

        username = password = ""
        parsed = None
        if raw.strip().startswith("{"):
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = None
        if isinstance(parsed, dict):
            username = str(parsed.get("username", ""))
            password = str(parsed.get("password", ""))
        else:  # fall back to form-encoded bodies
            form = parse_qs(raw)
            username = form.get("username", [""])[0]
            password = form.get("password", [""])[0]

        # Auth check: the leaked hash is unsalted MD5, so a correct plaintext
        # reproduces exactly the stored digest.
        supplied_hash = hashlib.md5(password.encode()).hexdigest()
        if username == VICTIM_USER and supplied_hash == LEAKED_HASH:
            return self._json({
                "status": "authenticated",
                "message": "Login successful — hash cracked.",
                "flag": FLAG,
            })
        return self._json({
            "status": "denied",
            "message": "Invalid credentials — keep cracking.",
        }, 401)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
