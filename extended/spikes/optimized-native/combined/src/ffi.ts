export type JwtRole = 'reader' | 'writer' | 'admin';

export interface NativeBridge {
  readonly enabled: boolean;
  readonly ffiNoopOk: boolean;
  jwtHs256Verify(keyBytes: Uint8Array, token: string, nowSec: number): { sub: string; role: JwtRole } | null;
  fnv1aAsync(iterations: number): Promise<number>;
  close(): void;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function tryOpenNativeBridge(soPath: string): NativeBridge {
  try {
    const lib = Deno.dlopen(soPath, {
      ffi_noop: { parameters: [], result: 'u32' },
      fnv1a_kernel_async: { name: 'fnv1a_kernel', parameters: ['u64'], result: 'u32', nonblocking: true },
      jwt_hs256_verify: {
        parameters: ['buffer', 'usize', 'buffer', 'usize', 'i64', 'buffer', 'buffer', 'usize'],
        result: 'i32',
      },
    });
    const roleOut = new Int32Array(1);
    const subOut = new Uint8Array(2048);
    const ok = lib.symbols.ffi_noop() === 1;
    return {
      enabled: true,
      ffiNoopOk: ok,
      jwtHs256Verify(keyBytes: Uint8Array, token: string, nowSec: number) {
        const tokBytes = enc.encode(token);
        const subLen = lib.symbols.jwt_hs256_verify(
          keyBytes as BufferSource,
          BigInt(keyBytes.byteLength),
          tokBytes as BufferSource,
          BigInt(tokBytes.byteLength),
          BigInt(nowSec),
          roleOut as BufferSource,
          subOut as BufferSource,
          BigInt(subOut.byteLength),
        );
        if (subLen <= 0) return null;
        const rc = roleOut[0];
        const role: JwtRole = rc === 3 ? 'admin' : rc === 2 ? 'writer' : 'reader';
        return { sub: dec.decode(subOut.subarray(0, subLen)), role };
      },
      async fnv1aAsync(iterations: number) {
        return (await lib.symbols.fnv1a_kernel_async(BigInt(iterations))) >>> 0;
      },
      close() {
        lib.close();
      },
    };
  } catch (err) {
    console.warn(`[native-bridge] optional FFI unavailable at ${soPath}: ${String(err)}`);
    return {
      enabled: false,
      ffiNoopOk: false,
      jwtHs256Verify: () => null,
      fnv1aAsync: () => Promise.resolve(0),
      close: () => {},
    };
  }
}
