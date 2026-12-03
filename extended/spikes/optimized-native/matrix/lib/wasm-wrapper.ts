import type { BenchRole, EchoValidateResult, VerifiedJwt } from './ffi-wrapper.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

export async function openWasmModule(wasmPath = '/app/spike_wasm.wasm') {
  const bytes = await Deno.readFile(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes);
  const exp = instance.exports as {
    memory: WebAssembly.Memory;
    wasm_noop: () => number;
    wasm_in_ptr: () => number;
    wasm_out_ptr: () => number;
    wasm_key_ptr: () => number;
    wasm_sig_ptr: () => number;
    wasm_buf_cap: () => number;
    fnv1a_kernel: (iters: bigint) => number;
    hmac_sha256_verify: (keyLen: number, msgLen: number, sigLen: number) => number;
    jwt_hs256_verify: (keyLen: number, tokLen: number, nowSec: bigint) => number;
    validate_echo_json: (inLen: number) => number;
  };

  const inPtr = exp.wasm_in_ptr();
  const outPtr = exp.wasm_out_ptr();
  const keyPtr = exp.wasm_key_ptr();
  const sigPtr = exp.wasm_sig_ptr();
  const bufCap = exp.wasm_buf_cap();

  const view = () => new Uint8Array(exp.memory.buffer);

  return {
    fnv1aKernel(iterations: number): number {
      return exp.fnv1a_kernel(BigInt(iterations)) >>> 0;
    },

    hmacSha256Verify(keyBytes: Uint8Array, msgBytes: Uint8Array, sigBytes: Uint8Array): boolean {
      if (keyBytes.byteLength > 4096 || msgBytes.byteLength > bufCap || sigBytes.byteLength > 4096) {
        return false;
      }
      const mem = view();
      mem.set(keyBytes, keyPtr);
      mem.set(msgBytes, inPtr);
      mem.set(sigBytes, sigPtr);
      return exp.hmac_sha256_verify(keyBytes.byteLength, msgBytes.byteLength, sigBytes.byteLength) === 1;
    },

    jwtHs256Verify(keyBytes: Uint8Array, token: string, nowSec: number): VerifiedJwt | null {
      const tokBytes = enc.encode(token);
      if (keyBytes.byteLength > 4096 || tokBytes.byteLength > bufCap) return null;
      const mem = view();
      mem.set(keyBytes, keyPtr);
      mem.set(tokBytes, inPtr);
      const packed = exp.jwt_hs256_verify(keyBytes.byteLength, tokBytes.byteLength, BigInt(nowSec));
      if (packed <= 0) return null;
      const roleCode = packed >>> 16;
      const subLen = packed & 0xffff;
      const role: BenchRole = roleCode === 3 ? 'admin' : roleCode === 2 ? 'writer' : 'reader';
      const sub = dec.decode(view().subarray(outPtr, outPtr + subLen));
      return { sub, role };
    },

    validateEchoJson(inputBytes: Uint8Array): EchoValidateResult {
      if (inputBytes.byteLength > bufCap) {
        return { ok: false, code: 'VALIDATION_ERROR' };
      }
      view().set(inputBytes, inPtr);
      const outLen = exp.validate_echo_json(inputBytes.byteLength);
      if (outLen === -1) return { ok: false, code: 'INVALID_JSON' };
      if (outLen < 0) return { ok: false, code: 'VALIDATION_ERROR' };
      return { ok: true, responseBytes: view().slice(outPtr, outPtr + outLen) };
    },
  };
}
