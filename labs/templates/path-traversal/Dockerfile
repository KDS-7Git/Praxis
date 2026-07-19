# Praxis lab: Path Traversal — Note Viewer. Stdlib-only Python, no external deps.
FROM python:3.11-alpine
WORKDIR /app
COPY app.py .
# Drop to a non-root user (defence-in-depth; the app itself is the intended target).
RUN adduser -D -H labuser
# Pre-create the secret at the filesystem root and hand it to the lab user, so the
# unprivileged app can write the runtime FLAG into it at startup. The file must live
# at /flag.txt (outside the notes sandbox) for the traversal exploit to be reachable.
RUN touch /flag.txt && chown labuser /flag.txt
USER labuser
EXPOSE 5000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:5000/health || exit 1
CMD ["python", "app.py"]
