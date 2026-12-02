FROM mirror.gcr.io/library/rust:1.99.1-bookworm AS builder

WORKDIR /app

# Cache crate dependencies cleanly before compiling app source
COPY Cargo.toml Cargo.lock build.rs ./
RUN mkdir -p src && \
    echo "pub fn _dummy() {}" > src/lib.rs && \
    echo "fn main() {}" > src/main.rs && \
    cargo build --release --locked && \
    rm -rf src

COPY src ./src
RUN rm -rf target/release/chirper* target/release/deps/libchirper* target/release/.fingerprint/chirper* && \
    touch src/lib.rs src/main.rs && \
    cargo build --release --locked

FROM mirror.gcr.io/library/debian:bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /app/target/release/chirper /usr/local/bin/chirper

ENV LOG_CHANNEL=stderr \
    LOG_LEVEL=warning \
    SERVER_HOST=0.0.0.0 \
    PORT=8000 \
    CACHE_STORE=redis \
    OTEL_BSP_SCHEDULE_DELAY=200 \
    APP_KEY=base64:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/chirper"]
CMD ["serve-chirps"]
