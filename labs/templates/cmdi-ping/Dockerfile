# Praxis lab: OS Command Injection — Network Tools. Stdlib-only Python, no external deps.
# ping is provided by busybox in Alpine, so nothing extra needs installing.
FROM python:3.11-alpine
WORKDIR /app
COPY app.py .
# Drop to a non-root user (defence-in-depth; the app itself is the intended target).
RUN adduser -D -H labuser
# Pre-create the flag file at / and hand it to labuser so the app can write it at
# startup (a non-root user cannot create files in / otherwise). This keeps the
# classic `; cat /flag.txt` payload working while the server still runs unprivileged.
RUN touch /flag.txt && chown labuser:labuser /flag.txt && chmod 644 /flag.txt
USER labuser
EXPOSE 5000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:5000/health || exit 1
CMD ["python", "app.py"]
