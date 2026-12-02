FROM mirror.gcr.io/library/golang:1.26-bookworm AS builder

WORKDIR /src
COPY go.mod ./
COPY main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /app/go-worker .

FROM alpine:3.22

WORKDIR /app
COPY --from=builder /app/go-worker /usr/local/bin/go-worker

ENV PORT=8000 \
    WORKER_MODE=native-pool \
    WORKER_POOL_SIZE=4

EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/go-worker"]
