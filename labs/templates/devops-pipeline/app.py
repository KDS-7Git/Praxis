#!/usr/bin/env python3
"""
Praxis lab: Trace the CI/CD Pipeline.

A hands-on DevOps reasoning lab. The learner reads a CI pipeline config
(pipeline.yml) whose deploy stage publishes an artifact whose name is built
from template variables, then reads the build metadata (build/metadata) that
supplies the concrete values, and finally resolves the template by hand —
including the Bash-style substring slice ${GIT_SHA:0:7} (first 7 characters).

Requesting /deploy with the correctly-resolved artifact name returns the flag.
This teaches CI variable substitution and shell parameter slicing. Not a
security exploit — a practical DevOps comprehension challenge.

Python standard library only.
"""
import os
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

FLAG = os.environ.get("FLAG", "praxis{missing_flag}")

# --- Build metadata: the concrete values the CI runner exports for this run. ---
METADATA = {
    "VERSION": "2.3.0",
    "GIT_SHA": "9f8e7d6c5b4a3210",
    "ENVIRONMENT": "production",
    "BUILD_NUMBER": 412,
    "BRANCH": "main",
    "COMMIT_AUTHOR": "release-bot",
    "PIPELINE_ID": "cd-2026-0417",
}

# --- The correctly-resolved artifact name, computed the same way the deploy ---
# --- stage would: myapp-${VERSION}-${GIT_SHA:0:7}.tar.gz                     ---
EXPECTED_ARTIFACT = "myapp-{ver}-{sha7}.tar.gz".format(
    ver=METADATA["VERSION"],
    sha7=METADATA["GIT_SHA"][0:7],
)

# The CI pipeline configuration the learner must read and reason about.
PIPELINE_YML = """# .ci/pipeline.yml  --  release pipeline for "myapp"
# The deploy stage publishes a build artifact whose NAME is templated from
# variables. Resolve the template using the values in /build/metadata, then
# call /deploy?artifact=<resolved-name> to trigger the release.

stages:
  - build
  - test
  - deploy

# Variables here are placeholders. Their real values for THIS run come from the
# build metadata endpoint (GET /build/metadata), not from this file.
variables:
  APP_NAME: "myapp"
  ARTIFACT_DIR: "releases/${ENVIRONMENT}/"

build:
  stage: build
  script:
    - echo "Building ${APP_NAME} version ${VERSION}"
    - make build

test:
  stage: test
  script:
    - make test

deploy:
  stage: deploy
  script:
    # NOTE the substring slice: ${GIT_SHA:0:7} takes the first 7 characters
    # of GIT_SHA (Bash parameter expansion, offset 0, length 7) -- the short
    # commit hash. The full artifact name is then:
    #     myapp-${VERSION}-${GIT_SHA:0:7}.tar.gz
    - export ARTIFACT="${APP_NAME}-${VERSION}-${GIT_SHA:0:7}.tar.gz"
    - echo "Publishing ${ARTIFACT} to ${ARTIFACT_DIR}"
    - publish "${ARTIFACT}" --dest "${ARTIFACT_DIR}"
  only:
    - main
"""

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Trace the CI/CD Pipeline</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0d1117;color:#e7eef6;margin:0;
   display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
 .box{background:#151b23;border:1px solid #28313d;border-radius:14px;padding:28px 32px;
   width:720px;max-width:94vw}
 h1{font-size:1.15rem;margin:0 0 4px} p.sub{color:#9aa7b4;font-size:.85rem;margin:0 0 20px}
 h2{font-size:.9rem;margin:22px 0 8px;color:#5bc5ff}
 ol{padding-left:20px} li{margin:6px 0;line-height:1.5}
 code{font-family:ui-monospace,monospace;background:#0d1117;border:1px solid #28313d;
   border-radius:5px;padding:1px 6px;font-size:.82rem}
 a{color:#5bc5ff}
 .pill{display:inline-block;font-size:.72rem;background:#0d1117;border:1px solid #28313d;
   border-radius:999px;padding:3px 10px;margin:2px 6px 2px 0;color:#c8d3de}
</style></head><body><div class="box">
 <h1>Trace the CI/CD Pipeline</h1>
 <p class="sub">Read the pipeline config and build metadata, resolve the templated
 artifact name, then trigger the deploy.</p>

 <div>
   <span class="pill">category: devops</span>
   <span class="pill">difficulty: medium</span>
   <span class="pill">points: 200</span>
 </div>

 <h2>Your mission</h2>
 <ol>
   <li>Read the CI config: <a href="/pipeline.yml"><code>GET /pipeline.yml</code></a>.
       Find how the <code>deploy</code> stage names its artifact.</li>
   <li>Read the build values: <a href="/build/metadata"><code>GET /build/metadata</code></a>
       (JSON with <code>VERSION</code>, <code>GIT_SHA</code>, <code>ENVIRONMENT</code>, ...).</li>
   <li>Resolve the template <code>myapp-${VERSION}-${GIT_SHA:0:7}.tar.gz</code> by
       substituting the real values. Remember <code>${GIT_SHA:0:7}</code> is the
       <em>first 7 characters</em> of the commit hash.</li>
   <li>Trigger the release: <code>GET /deploy?artifact=&lt;resolved-name&gt;</code>.
       If the name is exactly right, the response contains your flag.</li>
 </ol>

 <h2>Endpoints</h2>
 <ol>
   <li><code>GET /pipeline.yml</code> — the CI pipeline configuration</li>
   <li><code>GET /build/metadata</code> — the concrete build variables (JSON)</li>
   <li><code>GET /deploy?artifact=NAME</code> — publish; returns the flag on an exact match</li>
 </ol>
</div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # keep the container logs quiet
        pass

    def _send(self, code, ctype, body):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(body if isinstance(body, bytes) else body.encode())

    def _json(self, obj, code=200):
        self._send(code, "application/json", json.dumps(obj, indent=2))

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        path = u.path

        if path.startswith("/health"):
            return self._send(200, "text/plain", "ok")

        if path == "/pipeline.yml":
            return self._send(200, "text/plain; charset=utf-8", PIPELINE_YML)

        if path == "/build/metadata":
            return self._json(METADATA)

        if path == "/deploy":
            artifact = q.get("artifact", [""])[0]
            if not artifact:
                return self._json({
                    "status": "error",
                    "error": "Missing 'artifact' query parameter.",
                    "hint": "Resolve the template from /pipeline.yml using "
                            "/build/metadata, then call "
                            "/deploy?artifact=<name>.",
                }, code=400)

            if artifact == EXPECTED_ARTIFACT:
                return self._json({
                    "status": "deployed",
                    "artifact": artifact,
                    "destination": "releases/%s/" % METADATA["ENVIRONMENT"],
                    "flag": FLAG,
                    "message": "Artifact name resolved correctly. Release published.",
                })

            # Helpful, specific feedback without giving away the answer.
            hint = ("Artifact name does not match the resolved template. "
                    "Recheck the substitution.")
            if "${" in artifact or "}" in artifact:
                hint = ("Your artifact name still contains unresolved "
                        "'${...}' placeholders. Substitute the real values "
                        "from /build/metadata.")
            elif METADATA["GIT_SHA"] in artifact:
                hint = ("You used the FULL GIT_SHA. ${GIT_SHA:0:7} means only "
                        "the first 7 characters of the hash.")
            elif not artifact.startswith("myapp-"):
                hint = ("Artifact name should start with the APP_NAME "
                        "('myapp') per the pipeline config.")
            elif not artifact.endswith(".tar.gz"):
                hint = "Artifact name should end with the '.tar.gz' extension."
            return self._json({
                "status": "rejected",
                "submitted": artifact,
                "expected_format": "myapp-${VERSION}-${GIT_SHA:0:7}.tar.gz",
                "hint": hint,
            }, code=422)

        # Default: the instructions page.
        return self._send(200, "text/html; charset=utf-8", PAGE)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 5000), Handler).serve_forever()
