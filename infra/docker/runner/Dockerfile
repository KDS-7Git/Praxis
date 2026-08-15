# Praxis polyglot code-runner sandbox image. Built once, tagged praxis-runner.
# Executes untrusted user code with --network none and dropped caps (see src/code/runner.ts).
FROM alpine:3.20
RUN apk add --no-cache \
      python3 \
      nodejs \
      g++ \
      bash \
      openjdk21-jdk \
      go \
      sqlite \
    && adduser -D -H runner
ENV GOCACHE=/tmp/gocache GOPATH=/tmp/go
USER runner
WORKDIR /code
