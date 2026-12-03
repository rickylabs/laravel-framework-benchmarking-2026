import type { EnterpriseConfig } from './contracts.ts';
import type { NativeBridge } from './ffi.ts';

export interface AuthPrincipal {
  readonly subject: string;
  readonly roles: readonly ('reader' | 'writer' | 'admin')[];
  readonly canWrite: boolean;
  readonly isAdmin: boolean;
}

const enc = new TextEncoder();

export function createFastAuthenticator(cfg: EnterpriseConfig, native: NativeBridge) {
  // Exact static tokens mapped in O(1) — zero per-request SHA-256 hashing!
  const staticMap = new Map<string, AuthPrincipal>([
    [cfg.readerToken, { subject: 'usr-reader', roles: ['reader'], canWrite: false, isAdmin: false }],
    [cfg.writerToken, { subject: 'usr-writer-1', roles: ['writer'], canWrite: true, isAdmin: false }],
    [cfg.writer2Token, { subject: 'usr-writer-2', roles: ['writer'], canWrite: true, isAdmin: false }],
    [cfg.adminToken, { subject: 'usr-admin', roles: ['admin', 'writer', 'reader'], canWrite: true, isAdmin: true }],
  ]);

  const jwtKeyBytes = enc.encode(cfg.jwtSecret);
  const revokedTokens = new Set<string>();
  const jwtLru = new Map<string, { principal: AuthPrincipal; exp: number }>();

  return {
    markRevoked(tokenOrHash: string) {
      revokedTokens.add(tokenOrHash);
      jwtLru.delete(tokenOrHash);
    },
    seedRevoked(items: readonly string[]) {
      for (const s of items) revokedTokens.add(s);
    },
    authenticateHeader(authHeader: string | null): AuthPrincipal | null {
      if (!authHeader) return null;
      let token = '';
      if (authHeader.startsWith('Bearer ') || authHeader.startsWith('bearer ')) {
        token = authHeader.slice(7).trim();
      } else {
        return null;
      }
      if (!token || revokedTokens.has(token)) return null;

      const stat = staticMap.get(token);
      if (stat) return stat;

      // HS256 JWT path via Rust FFI (cached in bounded LRU after first verify)
      const nowSec = Math.floor(Date.now() / 1000);
      const cached = jwtLru.get(token);
      if (cached && cached.exp > nowSec) return cached.principal;

      if (!native.enabled) return null;
      const verified = native.jwtHs256Verify(jwtKeyBytes, token, nowSec);
      if (!verified) return null;

      const principal: AuthPrincipal = {
        subject: verified.sub,
        roles: [verified.role],
        canWrite: verified.role === 'writer' || verified.role === 'admin',
        isAdmin: verified.role === 'admin',
      };
      if (jwtLru.size >= 4096) {
        const oldest = jwtLru.keys().next().value;
        if (oldest !== undefined) jwtLru.delete(oldest);
      }
      jwtLru.set(token, { principal, exp: nowSec + 300 });
      return principal;
    },
  };
}
