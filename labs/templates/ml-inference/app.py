#!/usr/bin/env python3
"""
Praxis lab: Run the Model by Hand.

Teaches the logistic-regression forward pass. The server publishes a tiny
trained model (four weights + a bias) at /model and a single test input at
/sample. The learner reproduces inference by hand:

    z = dot(weights, features) + bias
    p = sigmoid(z) = 1 / (1 + e^-z)
    class = 1 if p >= threshold else 0

They submit the probability (rounded to 3 decimals) and the predicted label to
/submit. If both are correct, the server returns the flag. Nothing to reverse or
exploit -- this is a hands-on ML numeracy exercise. The ground-truth values are
computed deterministically below from the exact same numbers the API serves, so
the intended solution always agrees with the checker.
"""
import os
import math
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# The trained logistic-regression model and the one test input. These are the
# ONLY source of truth: both the served JSON and the checker below read them.
WEIGHTS = [1.5, -2.0, 0.5, 1.0]
BIAS = -0.5
THRESHOLD = 0.5
FEATURES = [2.0, 1.0, 3.0, -1.0]


def sigmoid(x):
    return 1.0 / (1.0 + math.exp(-x))


def forward(weights, bias, features):
    z = sum(w * x for w, x in zip(weights, features)) + bias
    p = sigmoid(z)
    label = 1 if p >= THRESHOLD else 0
    return z, p, label


# Ground truth, computed once from the constants above.
_Z, _P, _LABEL = forward(WEIGHTS, BIAS, FEATURES)
TRUE_PROB = round(_P, 3)
TRUE_LABEL = _LABEL

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Run the Model by Hand</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;
   display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 32px;width:640px}
 h1{font-size:1.15rem;margin:0 0 4px} p.sub{color:#9aa7b4;font-size:.82rem;margin:0 0 18px}
 p{font-size:.9rem;line-height:1.55} code{font-family:ui-monospace,monospace;color:#5bc5ff}
 .r{background:#0d1117;border:1px solid #28313d;border-radius:8px;padding:10px 14px;
   font-family:ui-monospace,monospace;font-size:.82rem;color:#9ae6b4;margin:6px 0}
 ol{font-size:.9rem;line-height:1.6}
</style></head><body><div class="box">
 <h1>Run the Model by Hand</h1>
 <p class="sub">Inference lab &mdash; no exploit, just math</p>
 <p>A logistic-regression classifier has been trained for you. Your job is to run
    the <b>forward pass</b> by hand and predict the class for one test input.</p>
 <p>Fetch the two JSON endpoints:</p>
 <div class="r">GET /model &nbsp; &rarr; weights, bias, threshold</div>
 <div class="r">GET /sample &nbsp;&rarr; the feature vector to classify</div>
 <p>Then compute:</p>
 <ol>
   <li><code>z = w1*x1 + w2*x2 + w3*x3 + w4*x4 + bias</code> (dot product plus bias)</li>
   <li><code>p = sigmoid(z) = 1 / (1 + e^(-z))</code></li>
   <li><code>label = 1 if p &gt;= threshold else 0</code></li>
 </ol>
 <p>Submit your answer (probability rounded to 3 decimals):</p>
 <div class="r">GET /submit?prob=&lt;p&gt;&amp;label=&lt;0|1&gt;</div>
 <p class="sub">Both the probability (within 0.01) and the label must be correct to reveal the flag.</p>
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
        path = u.path

        if path.startswith("/health"):
            return self._send(200, "text/plain", "ok")

        if path == "/model":
            return self._json({
                "type": "logistic_regression",
                "weights": WEIGHTS,
                "bias": BIAS,
                "threshold": THRESHOLD,
            })

        if path == "/sample":
            return self._json({"features": FEATURES})

        if path == "/submit":
            if "prob" not in q or "label" not in q:
                return self._json({
                    "error": "Provide both parameters",
                    "usage": "/submit?prob=<probability rounded to 3dp>&label=<0 or 1>",
                    "hint": "First GET /model and /sample, then compute z = dot(weights, features) + bias, "
                            "p = 1/(1+e^-z), label = 1 if p >= threshold else 0.",
                }, 400)

            # Parse probability.
            try:
                prob = float(q["prob"][0])
            except ValueError:
                return self._json({
                    "error": "prob must be a number",
                    "hint": "Send the sigmoid output rounded to 3 decimals, e.g. prob=0.731.",
                }, 400)

            # Parse label.
            raw_label = q["label"][0].strip()
            try:
                label = int(raw_label)
            except ValueError:
                return self._json({
                    "error": "label must be 0 or 1",
                    "hint": "label = 1 if p >= threshold else 0.",
                }, 400)

            prob_ok = abs(prob - TRUE_PROB) <= 0.01
            label_ok = label == TRUE_LABEL

            if prob_ok and label_ok:
                return self._json({
                    "correct": True,
                    "flag": FLAG,
                    "message": "Forward pass correct. You computed z, applied the sigmoid, and thresholded.",
                })

            # Instructive, non-spoiling feedback.
            hints = []
            if not prob_ok:
                hints.append("Your probability is off. Recompute z = w.x + bias exactly, then "
                             "p = 1/(1+e^-z). Round p to 3 decimals before submitting (checked within 0.01).")
            if not label_ok:
                hints.append("Your label is wrong. Compare your probability to the threshold: "
                             "label = 1 if p >= threshold else 0.")
            return self._json({
                "correct": False,
                "prob_correct": prob_ok,
                "label_correct": label_ok,
                "hint": " ".join(hints),
            })

        # Homepage / anything else.
        return self._send(200, "text/html; charset=utf-8", PAGE)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
