FROM python:3.11-alpine
WORKDIR /app
COPY app.py .
RUN adduser -D -H labuser
USER labuser
EXPOSE 5000
HEALTHCHECK --interval=5s --timeout=3s --retries=6 CMD wget -qO- http://127.0.0.1:5000/health || exit 1
CMD ["python", "app.py"]
