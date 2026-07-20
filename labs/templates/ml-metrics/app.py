#!/usr/bin/env python3
"""
Praxis lab: Compute the Model Metrics.

A practical ML-evaluation exercise. The server holds a fixed set of binary
classifier predictions (`y_pred`) alongside the ground-truth labels (`y_true`).
The learner fetches both arrays from /data, builds the confusion matrix
(TP / FP / FN / TN), derives precision and recall, and computes the F1 score of
the positive class. Submitting the correct F1 (rounded to 2 decimals) to
/submit reveals the flag.

Everything is deterministic and stdlib-only, so the check is exact.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# Ground-truth labels vs. the model's predictions. 40 aligned binary entries
# with a realistic mix of correct and incorrect calls (not trivially perfect).
Y_TRUE = [1, 0, 1, 1, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 0, 1, 0, 1, 1, 0,
          1, 0, 0, 1, 1, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1, 1, 0, 1, 0, 1]
Y_PRED = [1, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0,
          1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 1, 1, 1, 1, 0, 1]


def confusion_matrix(y_true, y_pred):
    tp = sum(1 for t, p in zip(y_true, y_pred) if t == 1 and p == 1)
    fp = sum(1 for t, p in zip(y_true, y_pred) if t == 0 and p == 1)
    fn = sum(1 for t, p in zip(y_true, y_pred) if t == 1 and p == 0)
    tn = sum(1 for t, p in zip(y_true, y_pred) if t == 0 and p == 0)
    return tp, fp, fn, tn


def f1_score(y_true, y_pred):
    tp, fp, fn, _ = confusion_matrix(y_true, y_pred)
    precision = tp / (tp + fp) if (tp + fp) else 0.0
    recall = tp / (tp + fn) if (tp + fn) else 0.0
    if precision + recall == 0:
        return 0.0
    return 2 * precision * recall / (precision + recall)


# Computed once, deterministically, so the /submit check is exact.
TRUE_F1 = round(f1_score(Y_TRUE, Y_PRED), 2)

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>ModelEval &mdash; Metrics Bench</title>
<style>
 body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;display:flex;
   min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box}}
 .box{{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 30px;max-width:640px}}
 h1{{font-size:1.15rem;margin:0 0 4px}} p.sub{{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}}
 p{{font-size:.92rem;line-height:1.55}} code{{background:#0d1117;border:1px solid #28313d;
   border-radius:6px;padding:1px 6px;font-family:ui-monospace,monospace;font-size:.85rem;color:#5bc5ff}}
 ol{{font-size:.92rem;line-height:1.6}} .tag{{color:#7ee787}}
</style></head><body><div class="box">
 <h1>ModelEval &mdash; Metrics Bench</h1>
 <p class="sub">binary classifier &middot; evaluate the predictions</p>
 <p>A binary classifier produced predictions for 40 samples. Your job: measure how
    good it is by computing the <span class="tag">F1 score of the positive class</span>
    (label <code>1</code>).</p>
 <ol>
   <li>Fetch the data: <code>GET /data</code> returns
       <code>{{"y_true":[...],"y_pred":[...]}}</code> &mdash; two aligned binary arrays.</li>
   <li>Build the confusion matrix over the positive class:
       <code>TP</code>, <code>FP</code>, <code>FN</code>, <code>TN</code>.</li>
   <li>Compute <code>precision = TP/(TP+FP)</code>, <code>recall = TP/(TP+FN)</code>,
       then <code>F1 = 2&middot;P&middot;R/(P+R)</code>.</li>
   <li>Round F1 to <strong>2 decimals</strong> and submit:
       <code>GET /submit?f1=YOUR_VALUE</code>.</li>
 </ol>
 <p class="sub">A submission within &plusmn;0.01 of the true value is accepted and returns the flag.</p>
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
        self._send(code, "application/json", json.dumps(obj))

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)

        if u.path.startswith("/health"):
            return self._send(200, "text/plain", "ok")

        if u.path == "/data":
            return self._json({"y_true": Y_TRUE, "y_pred": Y_PRED})

        if u.path == "/submit":
            raw = (q.get("f1") or [None])[0]
            if raw is None:
                return self._json(
                    {"error": "missing query param 'f1'",
                     "usage": "/submit?f1=<your F1 rounded to 2 decimals>"}, 400)
            try:
                submitted = float(raw)
            except ValueError:
                return self._json(
                    {"error": "f1 must be a number", "you_sent": raw}, 400)
            if abs(submitted - TRUE_F1) <= 0.01:
                return self._json({"result": "correct", "flag": FLAG})
            return self._json(
                {"result": "not quite", "your_value": submitted,
                 "hint": "rebuild the confusion matrix; F1 = 2PR/(P+R), rounded to 2 decimals"})

        return self._send(200, "text/html; charset=utf-8", PAGE.format())


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
