import { createHash } from "node:crypto";

export type Role = "reader" | "writer" | "admin";

export interface AuthIdentity {
  userID: string;
  role: Role;
  tokenHash: string;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function getTokenDirectory(): Map<string, { userID: string; role: Role }> {
  const map = new Map<string, { userID: string; role: Role }>();
  const readerTok = process.env.READER_TOKEN || "tok-reader";
  const writerTok = process.env.WRITER_TOKEN || "tok-writer";
  const writer2Tok = process.env.WRITER2_TOKEN || "tok-writer-2";
  const adminTok = process.env.ADMIN_TOKEN || "tok-admin";

  map.set(readerTok, { userID: "usr-reader", role: "reader" });
  map.set(writerTok, { userID: "usr-writer-1", role: "writer" });
  map.set(writer2Tok, { userID: "usr-writer-2", role: "writer" });
  map.set(adminTok, { userID: "usr-admin", role: "admin" });
  return map;
}

export function extractBearerToken(
  headerValue: string | string[] | undefined,
): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== "string") {
    return null;
  }
  const match = raw.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return null;
  }
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export async function authenticateBearer(
  headerValue: string | string[] | undefined,
  isRevokedFn: (tokenHash: string) => Promise<boolean>,
): Promise<AuthIdentity> {
  const token = extractBearerToken(headerValue);
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "Missing or malformed bearer token.");
  }

  const entry = getTokenDirectory().get(token);
  if (!entry) {
    throw new HttpError(401, "UNAUTHORIZED", "Invalid authentication token.");
  }

  const tokenHash = hashToken(token);
  if (await isRevokedFn(tokenHash)) {
    throw new HttpError(401, "UNAUTHORIZED", "Authentication token has been revoked.");
  }

  return {
    userID: entry.userID,
    role: entry.role,
    tokenHash,
  };
}

export function assertRole(identity: AuthIdentity, allowed: Role[]): void {
  if (!allowed.includes(identity.role)) {
    throw new HttpError(403, "FORBIDDEN", "Insufficient permissions for this resource.");
  }
}

export function getHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}
