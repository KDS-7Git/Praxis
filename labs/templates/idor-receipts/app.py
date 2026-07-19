#!/usr/bin/env python3
"""
Praxis lab: Insecure Direct Object Reference (IDOR) — Broken Access Control.

INTENTIONALLY VULNERABLE, for isolated hands-on learning only. The receipts app
looks up a receipt purely by its numeric id and returns it to whoever asks — it
never checks that the receipt actually belongs to the current user. You are logged
in as the guest customer (receipt id 1), but by changing the id in the URL you can
read any other customer's receipt, including the admin's (id 1337), which holds the
flag.

The secure version enforces object ownership server-side — shown in the lab guide.
"""
import os
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# You are logged in as the guest customer, who legitimately owns only receipt id 1.
# In a real app the session would decide which receipts you may read.

# Receipts stored by numeric id. NOTE: nothing ties a receipt id to a user at the
# lookup layer — that is precisely the bug being taught.
RECEIPTS = {
    1: {
        "owner": "guest",
        "customer": "Guest Customer",
        "date": "2026-07-01",
        "item": "Coffee Mug — Praxis Edition",
        "total": "$12.00",
        "note": "Thanks for shopping with us!",
    },
    2: {
        "owner": "alice",
        "customer": "Alice Nguyen",
        "date": "2026-07-03",
        "item": "Mechanical Keyboard",
        "total": "$89.00",
        "note": "Enjoy your purchase.",
    },
    1337: {
        "owner": "admin",
        "customer": "Administrator",
        "date": "2026-07-04",
        "item": "INTERNAL — Root Access Token",
        "total": "CONFIDENTIAL",
        # The admin receipt carries the flag. There is no authorization check, so
        # any visitor who guesses/enumerates this id can read it.
        "note": f"Internal admin voucher. Redemption code: {FLAG}",
    },
}

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>ShopFast — My Receipts</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;width:420px}}
 h1{{font-size:1.1rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 label{{font-size:.75rem;color:#9aa7b4;display:block;margin:12px 0 5px}}
 input{{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #28313d;background:#0d1117;
   color:#e7eef6;box-sizing:border-box}}
 button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:#5bc5ff;
   color:#06121c;font-weight:600;cursor:pointer}}
 .msg{{margin-top:16px;padding:10px 12px;border-radius:8px;font-size:.85rem}}
 .ok{{background:rgba(63,185,80,.12);border:1px solid #3fb950;color:#3fb950}}
 .err{{background:rgba(248,81,73,.12);border:1px solid #f85149;color:#f85149}}
 .receipt{{margin-top:16px;padding:14px 16px;border-radius:8px;background:#0d1117;
   border:1px solid #28313d;font-size:.85rem;line-height:1.6}}
 .receipt .row{{display:flex;justify-content:space-between;gap:12px}}
 .receipt .k{{color:#9aa7b4}}
 code{{font-family:ui-monospace,monospace;word-break:break-all}}
</style></head><body><div class="box">
 <h1>ShopFast — My Receipts</h1>
 <p class="sub">Signed in as <b>guest</b> &middot; viewing receipt #{current}</p>
 <form method="GET" action="/receipt">
   <label>Receipt ID</label>
   <input name="id" value="{current}" autofocus autocomplete="off">
   <button type="submit">View receipt</button>
 </form>
 {message}
</div></body></html>"""


def render_receipt(rid, rec):
    reveals_flag = FLAG in rec["note"]
    banner = ""
    if reveals_flag:
        banner = ('<div class="msg ok">Broken access control! You read the '
                  "<b>admin</b>'s private receipt. Flag: <code>"
                  + escape(FLAG) + "</code></div>")
    rows = "".join(
        f'<div class="row"><span class="k">{escape(k)}</span>'
        f'<span>{escape(str(v))}</span></div>'
        for k, v in (
            ("Receipt #", rid),
            ("Customer", rec["customer"]),
            ("Date", rec["date"]),
            ("Item", rec["item"]),
            ("Total", rec["total"]),
        )
    )
    note = f'<div class="row"><span class="k">Note</span></div><div>{escape(rec["note"])}</div>'
    return banner + f'<div class="receipt">{rows}{note}</div>'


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
        raw_id = params.get("id", ["1"])[0]

        # Default landing view (no id yet) just shows the guest's own receipt.
        try:
            rid = int(raw_id)
        except ValueError:
            msg = '<div class="msg err">Receipt ID must be a number.</div>'
            return self._send(PAGE.format(current="1", message=msg))

        # --- VULNERABLE: look up by id with NO ownership/authorization check. ---
        rec = RECEIPTS.get(rid)
        if rec is None:
            msg = f'<div class="msg err">No receipt found with id {escape(str(rid))}.</div>'
            return self._send(PAGE.format(current="1", message=msg))

        return self._send(PAGE.format(current="1", message=render_receipt(rid, rec)))


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
