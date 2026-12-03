FROM mirror.gcr.io/library/rust:1.99.1-bookworm

RUN rustup target add wasm32-unknown-unknown

WORKDIR /build
COPY rust-ffi ./rust-ffi
RUN cd /build/rust-ffi && cargo build --release

COPY rust-wasm ./rust-wasm
RUN cd /build/rust-wasm && cargo build --release --target wasm32-unknown-unknown && \
    mkdir -p /artifacts && \
    cp /build/rust-ffi/target/release/libspike_native.so /artifacts/libspike_native.so && \
    cp /build/rust-wasm/target/wasm32-unknown-unknown/release/spike_wasm.wasm /artifacts/spike_wasm.wasm && \
    ls -lh /artifacts/
