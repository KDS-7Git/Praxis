# Praxis lab: Known Version, Known Exploit (auth-bypass -> RCE). Stdlib-only Python, no external deps.
FROM python:3.11-alpine
WORKDIR /app
COPY app.py .
RUN adduser -D -H labuser
USER labuser
EXPOSE 5000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:5000/health || exit 1
CMD ["python", "app.py"]
