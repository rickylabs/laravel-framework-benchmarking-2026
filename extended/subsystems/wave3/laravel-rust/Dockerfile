FROM mirror.gcr.io/library/rust:1.99.1-bookworm AS builder

WORKDIR /app
COPY Cargo.toml build.rs rust-toolchain.toml ./
RUN mkdir -p src && \
    echo "pub fn _dummy() {}" > src/lib.rs && \
    echo "fn main() {}" > src/main.rs && \
    cargo build --release && \
    rm -rf src

COPY src ./src
RUN rm -rf target/release/wave3* target/release/deps/libwave3* target/release/.fingerprint/wave3* && \
    touch src/lib.rs src/main.rs && \
    cargo build --release

FROM mirror.gcr.io/library/debian:bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app/target/release/wave3-laravel-rust /usr/local/bin/wave3-laravel-rust

ENV LOG_CHANNEL=stderr \
    LOG_LEVEL=warning \
    SERVER_HOST=0.0.0.0 \
    PORT=8000 \
    WAVE3_TRACK=s3 \
    OTEL_BSP_SCHEDULE_DELAY=200 \
    APP_KEY=base64:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=

EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/wave3-laravel-rust"]
CMD ["serve"]
