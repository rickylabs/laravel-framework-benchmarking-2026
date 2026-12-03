export type BenchRole = 'reader' | 'writer' | 'admin';

export interface VerifiedJwt {
  readonly sub: string;
  readonly role: BenchRole;
}

export type EchoValidateResult =
  | { readonly ok: true; readonly responseBytes: Uint8Array }
  | { readonly ok: false; readonly code: 'INVALID_JSON' | 'VALIDATION_ERROR' };

const enc = new TextEncoder();
const dec = new TextDecoder();

export function openNativeLib(soPath = '/app/libspike_native.so') {
  const lib = Deno.dlopen(soPath, {
    ffi_noop: { parameters: [], result: 'u32' },
    fnv1a_kernel: { parameters: ['u64'], result: 'u32' },
    fnv1a_kernel_async: {
      name: 'fnv1a_kernel',
      parameters: ['u64'],
      result: 'u32',
      nonblocking: true,
    },
    hmac_sha256_verify: {
      parameters: ['buffer', 'usize', 'buffer', 'usize', 'buffer', 'usize'],
      result: 'i32',
    },
    jwt_hs256_verify: {
      parameters: ['buffer', 'usize', 'buffer', 'usize', 'i64', 'buffer', 'buffer', 'usize'],
      result: 'i32',
    },
    validate_echo_json: {
      parameters: ['buffer', 'usize', 'buffer', 'usize'],
      result: 'i64',
    },
    sse_hub_start: {
      parameters: ['u16', 'u16', 'usize', 'usize'],
      result: 'i32',
    },
    sse_hub_publish: {
      parameters: ['u32', 'buffer', 'usize', 'buffer', 'buffer'],
      result: 'i32',
    },
    sse_hub_revoke: {
      parameters: ['buffer', 'usize'],
      result: 'i32',
    },
    sse_hub_stats: {
      parameters: ['buffer', 'buffer', 'buffer', 'buffer'],
      result: 'i32',
    },
    sse_hub_stop: {
      parameters: [],
      result: 'i32',
    },
    pg_pool_init: {
      parameters: ['buffer', 'usize', 'usize'],
      result: 'i32',
    },
    pg_get_pk_async: {
      name: 'pg_get_pk',
      parameters: ['i32', 'buffer', 'usize'],
      result: 'i64',
      nonblocking: true,
    },
    pg_get_page_async: {
      name: 'pg_get_page',
      parameters: ['i32', 'i32', 'buffer', 'usize'],
      result: 'i64',
      nonblocking: true,
    },
    pg_find_jsonb_async: {
      name: 'pg_find_jsonb',
      parameters: ['buffer', 'usize', 'i32', 'i32', 'buffer', 'usize'],
      result: 'i64',
      nonblocking: true,
    },
    pg_bulk_insert_async: {
      name: 'pg_bulk_insert',
      parameters: ['i32'],
      result: 'i32',
      nonblocking: true,
    },
    pg_lock_increment_async: {
      name: 'pg_lock_increment',
      parameters: ['i32', 'buffer', 'usize'],
      result: 'i64',
      nonblocking: true,
    },
    pg_pool_close: {
      parameters: [],
      result: 'i32',
    },
  });

  // Preallocated scratch buffers (single-thread JS isolate calls safely reuse them synchronously)
  const roleOutBuf = new Int32Array(1);
  const subOutBuf = new Uint8Array(4096);
  let echoOutBuf = new Uint8Array(256 * 1024);

  const firstSeqOut = new BigUint64Array(1);
  const lastSeqOut = new BigUint64Array(1);
  const statsSubs = new BigUint64Array(1);
  const statsPub = new BigUint64Array(1);
  const statsLastSeq = new BigUint64Array(1);
  const statsRevoked = new BigUint64Array(1);
  const pgOutPool: Uint8Array[] = [];

  const rentPgBuf = (minCap = 65_536): Uint8Array => {
    const b = pgOutPool.pop();
    if (b && b.byteLength >= minCap) return b;
    return new Uint8Array(minCap);
  };
  const releasePgBuf = (b: Uint8Array) => {
    if (pgOutPool.length < 64) pgOutPool.push(b);
  };

  async function callPgBuffered(
    fn: (buf: Uint8Array) => Promise<bigint>,
    initialCap = 65_536,
  ): Promise<Uint8Array | null> {
    let cap = initialCap;
    for (let attempt = 0; attempt < 3; attempt++) {
      const buf = rentPgBuf(cap);
      try {
        const n = Number(await fn(buf));
        if (n === 0) return null;
        if (n < -1000) {
          cap = (-n - 1000) + 1024;
          continue;
        }
        if (n < 0) throw new Error(`Rust PG FFI error: ${n}`);
        return buf.slice(0, n);
      } finally {
        releasePgBuf(buf);
      }
    }
    throw new Error('Rust PG FFI buffer resize exceeded retries');
  }

  return {
    fnv1aSync(iterations: number): number {
      return lib.symbols.fnv1a_kernel(BigInt(iterations));
    },

    async fnv1aAsync(iterations: number): Promise<number> {
      return await lib.symbols.fnv1a_kernel_async(BigInt(iterations));
    },

    hmacSha256Verify(keyBytes: Uint8Array, msgBytes: Uint8Array, sigBytes: Uint8Array): boolean {
      const rc = lib.symbols.hmac_sha256_verify(
        keyBytes as BufferSource,
        BigInt(keyBytes.byteLength),
        msgBytes as BufferSource,
        BigInt(msgBytes.byteLength),
        sigBytes as BufferSource,
        BigInt(sigBytes.byteLength),
      );
      return rc === 1;
    },

    jwtHs256Verify(keyBytes: Uint8Array, token: string, nowSec: number): VerifiedJwt | null {
      const tokBytes = enc.encode(token);
      const subLen = lib.symbols.jwt_hs256_verify(
        keyBytes as BufferSource,
        BigInt(keyBytes.byteLength),
        tokBytes as BufferSource,
        BigInt(tokBytes.byteLength),
        BigInt(nowSec),
        roleOutBuf as BufferSource,
        subOutBuf as BufferSource,
        BigInt(subOutBuf.byteLength),
      );
      if (subLen <= 0) return null;
      const roleCode = roleOutBuf[0];
      const role: BenchRole = roleCode === 3 ? 'admin' : roleCode === 2 ? 'writer' : 'reader';
      const sub = dec.decode(subOutBuf.subarray(0, subLen));
      return { sub, role };
    },

    validateEchoJson(inputBytes: Uint8Array): EchoValidateResult {
      let n = Number(
        lib.symbols.validate_echo_json(
          inputBytes as BufferSource,
          BigInt(inputBytes.byteLength),
          echoOutBuf as BufferSource,
          BigInt(echoOutBuf.byteLength),
        ),
      );
      if (n < -1000) {
        const needed = (-n - 1000) + 1024;
        echoOutBuf = new Uint8Array(needed);
        n = Number(
          lib.symbols.validate_echo_json(
            inputBytes as BufferSource,
            BigInt(inputBytes.byteLength),
            echoOutBuf as BufferSource,
            BigInt(echoOutBuf.byteLength),
          ),
        );
      }
      if (n === -1) return { ok: false, code: 'INVALID_JSON' };
      if (n < 0) return { ok: false, code: 'VALIDATION_ERROR' };
      // Slice creates an owned copy safe to hand to `new Response(bytes)`
      return { ok: true, responseBytes: echoOutBuf.slice(0, n) };
    },

    sseHubStart(port: number, upstreamPort: number, maxBuffer = 10_000, workerThreads = 2): number {
      return lib.symbols.sse_hub_start(port, upstreamPort, BigInt(maxBuffer), BigInt(workerThreads));
    },

    sseHubPublish(count: number, payload?: unknown): { published: number; firstSeq: number; lastSeq: number } {
      const pBytes = payload !== undefined ? enc.encode(JSON.stringify(payload)) : enc.encode('{}');
      const rc = lib.symbols.sse_hub_publish(
        count,
        pBytes as BufferSource,
        BigInt(pBytes.byteLength),
        firstSeqOut as BufferSource,
        lastSeqOut as BufferSource,
      );
      if (rc !== 0) throw new Error(`sse_hub_publish failed: ${rc}`);
      return {
        published: count,
        firstSeq: Number(firstSeqOut[0]),
        lastSeq: Number(lastSeqOut[0]),
      };
    },

    sseHubRevoke(token: string): void {
      const tBytes = enc.encode(token);
      const rc = lib.symbols.sse_hub_revoke(tBytes as BufferSource, BigInt(tBytes.byteLength));
      if (rc !== 0) throw new Error(`sse_hub_revoke failed: ${rc}`);
    },

    sseHubStats(): { subscribers: number; published: number; lastSeq: number; revokedCount: number } {
      const rc = lib.symbols.sse_hub_stats(
        statsSubs as BufferSource,
        statsPub as BufferSource,
        statsLastSeq as BufferSource,
        statsRevoked as BufferSource,
      );
      if (rc !== 0) throw new Error(`sse_hub_stats failed: ${rc}`);
      return {
        subscribers: Number(statsSubs[0]),
        published: Number(statsPub[0]),
        lastSeq: Number(statsLastSeq[0]),
        revokedCount: Number(statsRevoked[0]),
      };
    },

    sseHubStop(): void {
      lib.symbols.sse_hub_stop();
    },

    pgPoolInit(url: string, maxConns = 16): number {
      const urlBytes = enc.encode(url);
      return lib.symbols.pg_pool_init(
        urlBytes as BufferSource,
        BigInt(urlBytes.byteLength),
        BigInt(maxConns),
      );
    },

    async pgGetPkJsonBytes(id: number): Promise<Uint8Array | null> {
      return await callPgBuffered(
        (buf) => lib.symbols.pg_get_pk_async(id, buf as BufferSource, BigInt(buf.byteLength)),
        8192,
      );
    },

    async pgGetPageJsonBytes(page: number, perPage = 50): Promise<Uint8Array> {
      const res = await callPgBuffered(
        (buf) =>
          lib.symbols.pg_get_page_async(page, perPage, buf as BufferSource, BigInt(buf.byteLength)),
        65_536,
      );
      if (!res) throw new Error('pgGetPageJsonBytes returned null');
      return res;
    },

    async pgFindJsonbJsonBytes(
      category: string,
      minPriority: number,
      limit = 50,
    ): Promise<Uint8Array> {
      const catBytes = enc.encode(category);
      const res = await callPgBuffered(
        (buf) =>
          lib.symbols.pg_find_jsonb_async(
            catBytes as BufferSource,
            BigInt(catBytes.byteLength),
            minPriority,
            limit,
            buf as BufferSource,
            BigInt(buf.byteLength),
          ),
        65_536,
      );
      if (!res) throw new Error('pgFindJsonbJsonBytes returned null');
      return res;
    },

    async pgBulkInsert(count: number): Promise<number> {
      const n = await lib.symbols.pg_bulk_insert_async(count);
      if (n < 0) throw new Error(`pg_bulk_insert failed: ${n}`);
      return n;
    },

    async pgLockIncrementJsonBytes(id: number): Promise<Uint8Array | null> {
      return await callPgBuffered(
        (buf) =>
          lib.symbols.pg_lock_increment_async(id, buf as BufferSource, BigInt(buf.byteLength)),
        2048,
      );
    },

    pgPoolClose(): void {
      lib.symbols.pg_pool_close();
    },

    close(): void {
      lib.close();
    },
  };
}
