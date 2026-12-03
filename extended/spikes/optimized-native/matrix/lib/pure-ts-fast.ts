import { createHmac, timingSafeEqual } from 'node:crypto';
import type { BenchRole, VerifiedJwt } from './ffi-wrapper.ts';

export interface EchoItem {
  readonly id: number;
  readonly text: string;
  readonly tags: readonly string[];
  readonly metrics: { readonly likes: number; readonly reposts: number };
  readonly nested: { readonly region: 'us' | 'eu' | 'apac'; readonly flags: readonly boolean[] };
}

export interface EchoValidateInput {
  readonly requestId: string;
  readonly author: { readonly id: number; readonly username: string; readonly verified: boolean };
  readonly items: readonly EchoItem[];
}

export interface EchoValidateOutput {
  readonly ok: true;
  readonly count: number;
  readonly checksum: number;
  readonly data: EchoValidateInput;
}

export function validateEchoFast(raw: unknown): EchoValidateInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const requestId = r.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;

  const author = r.author as Record<string, unknown> | undefined;
  if (typeof author !== 'object' || author === null) return null;
  const aid = author.id;
  if (typeof aid !== 'number' || !Number.isSafeInteger(aid) || aid < 1) return null;
  const username = author.username;
  if (typeof username !== 'string' || username.length === 0) return null;
  if (typeof author.verified !== 'boolean') return null;

  const items = r.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 5000) return null;

  for (let i = 0; i < items.length; i++) {
    const it = items[i] as Record<string, unknown> | null;
    if (typeof it !== 'object' || it === null) return null;
    const id = it.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
    const text = it.text;
    if (typeof text !== 'string' || text.length < 1 || text.length > 1000) return null;
    const tags = it.tags;
    if (!Array.isArray(tags)) return null;
    for (let j = 0; j < tags.length; j++) {
      if (typeof tags[j] !== 'string') return null;
    }
    const metrics = it.metrics as Record<string, unknown> | null;
    if (typeof metrics !== 'object' || metrics === null) return null;
    const likes = metrics.likes;
    const reposts = metrics.reposts;
    if (
      typeof likes !== 'number' || !Number.isSafeInteger(likes) || likes < 0 ||
      typeof reposts !== 'number' || !Number.isSafeInteger(reposts) || reposts < 0
    ) return null;
    const nested = it.nested as Record<string, unknown> | null;
    if (typeof nested !== 'object' || nested === null) return null;
    const reg = nested.region;
    if (reg !== 'us' && reg !== 'eu' && reg !== 'apac') return null;
    const flags = nested.flags;
    if (!Array.isArray(flags)) return null;
    for (let j = 0; j < flags.length; j++) {
      if (typeof flags[j] !== 'boolean') return null;
    }
  }
  return raw as EchoValidateInput;
}

// Fast synchronous HMAC-SHA256 verification via Deno's node:crypto (backed by Rust ring/aws-lc)
export function verifyWebhookHmacNodeCrypto(
  keyBytes: Uint8Array,
  bodyBytes: Uint8Array,
  sigHeader: string,
): boolean {
  let trimmed = sigHeader.trim();
  if (trimmed.length >= 7 && trimmed.slice(0, 7).toLowerCase() === 'sha256=') {
    trimmed = trimmed.slice(7);
  }
  if (trimmed.length !== 64) return false;
  const presented = Buffer.from(trimmed, 'hex');
  if (presented.length !== 32) return false;
  const expected = createHmac('sha256', keyBytes).update(bodyBytes).digest();
  return timingSafeEqual(presented, expected);
}

// Fast cached WebCrypto HMAC-SHA256 (importKey hoisted once at startup!)
export async function verifyWebhookHmacWebCryptoCached(
  key: CryptoKey,
  bodyBytes: Uint8Array,
  sigHeader: string,
): Promise<boolean> {
  let trimmed = sigHeader.trim();
  if (trimmed.length >= 7 && trimmed.slice(0, 7).toLowerCase() === 'sha256=') {
    trimmed = trimmed.slice(7);
  }
  if (trimmed.length !== 64) return false;
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const byteVal = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byteVal)) return false;
    sigBytes[i] = byteVal;
  }
  return await crypto.subtle.verify('HMAC', key, sigBytes, bodyBytes as BufferSource);
}

function decodeB64UrlToBuf(b64u: string): Uint8Array {
  return Buffer.from(b64u, 'base64url');
}

export function verifyJwtHs256NodeCrypto(
  keyBytes: Uint8Array,
  token: string,
  nowSec: number,
): VerifiedJwt | null {
  const dot1 = token.indexOf('.');
  if (dot1 <= 0) return null;
  const dot2 = token.indexOf('.', dot1 + 1);
  if (dot2 <= dot1 + 1 || dot2 + 1 >= token.length) return null;
  if (token.indexOf('.', dot2 + 1) !== -1) return null;

  const sigB64 = token.slice(dot2 + 1);
  const sigBytes = decodeB64UrlToBuf(sigB64);
  if (sigBytes.length !== 32) return null;

  const expected = createHmac('sha256', keyBytes).update(token.slice(0, dot2)).digest();
  if (!timingSafeEqual(sigBytes, expected)) return null;

  try {
    const hdr = JSON.parse(Buffer.from(token.slice(0, dot1), 'base64url').toString('utf8')) as {
      alg?: string;
    };
    if (hdr.alg !== 'HS256') return null;
    const pay = JSON.parse(
      Buffer.from(token.slice(dot1 + 1, dot2), 'base64url').toString('utf8'),
    ) as { sub?: unknown; role?: unknown; exp?: unknown };
    if (typeof pay.sub !== 'string' || !pay.sub) return null;
    if (pay.role !== 'reader' && pay.role !== 'writer' && pay.role !== 'admin') return null;
    if (typeof pay.exp === 'number' && pay.exp < nowSec) return null;
    return { sub: pay.sub, role: pay.role as BenchRole };
  } catch {
    return null;
  }
}

export function signJwtHs256NodeCrypto(
  keyBytes: Uint8Array,
  sub: string,
  role: BenchRole,
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({ sub, role, iat: nowSec, exp: nowSec + 3600 }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const sig = createHmac('sha256', keyBytes).update(signingInput).digest().toString('base64url');
  return `${signingInput}.${sig}`;
}
