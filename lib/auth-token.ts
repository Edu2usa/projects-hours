import "server-only";
import { createHmac, timingSafeEqual } from "crypto";
import type { Language, Role } from "./types";

export type SessionClaims = {
  employeeId: string;
  role: Role;
  language: Language;
  admin: boolean;
  exp: number;
};

const oneWeekSeconds = 60 * 60 * 24 * 7;

export function createSessionToken(claims: Omit<SessionClaims, "exp">) {
  const payload: SessionClaims = {
    ...claims,
    exp: Math.floor(Date.now() / 1000) + oneWeekSeconds
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = sign(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(token: string | null | undefined) {
  if (!token) return null;
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32 || token.length > 4096) return null;
  const [encodedPayload, signature, extra] = token.split(".");
  if (!encodedPayload || !signature || extra !== undefined) return null;
  const expected = sign(encodedPayload);
  if (!safeEqual(signature, expected)) return null;
  try {
    const claims = JSON.parse(base64UrlDecode(encodedPayload)) as SessionClaims;
    if (!claims || !Number.isSafeInteger(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) return null;
    return claims;
  } catch {
    return null;
  }
}

function sign(value: string) {
  return createHmac("sha256", getSecret()).update(value).digest("base64url");
}

function getSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error("Session service is not configured.");
  return secret;
}

function base64UrlEncode(value: string) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function base64UrlDecode(value: string) {
  return Buffer.from(value, "base64url").toString("utf8");
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
