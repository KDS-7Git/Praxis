# Praxis lab: Debug the Broken Container. Stdlib-only Python, no external deps.
FROM python:3.11-alpine
WORKDIR /app
COPY app.py .
# Drop to a non-root user (defence-in-depth; the app itself is the learning target).
RUN adduser -D -H labuser
USER labuser
EXPOSE 5000
# Liveness probe: the process is up as soon as /livez answers. The lab's own
# /health endpoint intentionally reports "unhealthy" until the learner fixes the
# config, so the container liveness check uses a dedicated always-200 endpoint.
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:5000/livez || exit 1
CMD ["python", "app.py"]
