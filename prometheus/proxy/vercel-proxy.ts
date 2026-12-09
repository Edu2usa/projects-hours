// Vercel proxy for the Prometheus cutover (DESIGN, not wired in).
// Drop-in replacement shape for the Crew Hours API routes once Ed approves the cutover:
// the browser keeps calling projects-hours.vercel.app/api/*, and Vercel forwards each request,
// signed, to the gateway on Prometheus (Tailscale Funnel). The signing secret lives only in the
// Vercel env var CREW_PROXY_SECRET (sensitive, production) and in a 0600 file on Prometheus.
//
// Signature: base64url(HMAC-SHA256(secret, ts + "\n" + nonce + "\n" + METHOD + "\n" + pathWithQuery))
// Headers added by Vercel: x-crew-ts (unix seconds), x-crew-nonce (random, 16+ chars), x-crew-sig.
// The gateway rejects unsigned, stale (>120 s), replayed, or non-allowlisted requests with 404.
import { createHmac, randomBytes } from "node:crypto";

const HOP_BY_HOP = ["host", "connection", "content-length", "transfer-encoding", "x-crew-ts", "x-crew-nonce", "x-crew-sig"];

export function signHeaders(secret: string, method: string, pathWithQuery: string) {
  if (!secret || secret.length < 32) throw new Error("Proxy signing is not configured.");
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("base64url");
  const sig = createHmac("sha256", secret).update(ts + "\n" + nonce + "\n" + method + "\n" + pathWithQuery).digest("base64url");
  return { "x-crew-ts": ts, "x-crew-nonce": nonce, "x-crew-sig": sig };
}

export async function proxyToPrometheus(request: Request): Promise<Response> {
  const origin = process.env.CREW_PROMETHEUS_ORIGIN; // e.g. https://prometheus-1.<tailnet>.ts.net
  const secret = process.env.CREW_PROXY_SECRET ?? "";
  if (!origin || !secret) return Response.json({ ok: false, error: "Route not configured." }, { status: 503 });
  const url = new URL(request.url);
  const pathWithQuery = url.pathname + url.search;
  const headers = new Headers(request.headers);
  for (const h of HOP_BY_HOP) headers.delete(h);
  for (const [k, v] of Object.entries(signHeaders(secret, request.method, pathWithQuery))) headers.set(k, v);
  const hasBody = !["GET", "HEAD"].includes(request.method);
  const upstream = await fetch(origin + pathWithQuery, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : undefined,
    redirect: "manual",
    cache: "no-store"
  });
  const out = new Headers(upstream.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
