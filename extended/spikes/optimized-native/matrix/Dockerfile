FROM denoland/deno:2.9.8

WORKDIR /app
COPY matrix/deno.json ./deno.json
RUN deno install --entrypoint /app/deno.json --allow-scripts || true

COPY rust-crates/artifacts/libspike_native.so /app/libspike_native.so
COPY rust-crates/artifacts/spike_wasm.wasm /app/spike_wasm.wasm
COPY matrix/ ./

RUN deno cache --no-lock /app/server.ts

EXPOSE 8000
CMD ["run", "--allow-all", "--unstable-net", "/app/server.ts"]
