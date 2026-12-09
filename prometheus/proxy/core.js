'use strict';
// Crew Hours thin proxy (runs on Vercel). It holds no data and has no database access:
// it signs each request and forwards it to the gateway on Prometheus (Tailscale Funnel).
// Signature (matches prometheus/gateway/gateway.mjs):
//   base64url(HMAC-SHA256(secret, ts + "\n" + nonce + "\n" + METHOD + "\n" + pathWithQuery))
// sent as x-crew-ts (unix seconds), x-crew-nonce (random) and x-crew-sig.
const { createHmac, randomBytes } = require('node:crypto');

const MAX_BODY_BYTES = 256 * 1024;
const UPSTREAM_TIMEOUT_MS = 25000;
const METHODS = new Set(['GET', 'HEAD', 'POST']);
// Only these client headers are forwarded. Everything else (x-forwarded-*, x-vercel-*, x-crew-*, host...) is dropped.
const FORWARD_REQUEST_HEADERS = ['cookie', 'authorization', 'content-type', 'accept', 'accept-language', 'user-agent', 'if-none-match', 'if-modified-since', 'cache-control', 'origin', 'referer'];
const DROP_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'set-cookie']);

class ProxyError extends Error { constructor(status, message) { super(message); this.status = status; } }

function signHeaders(secret, method, pathWithQuery, now = Date.now(), nonce = randomBytes(16).toString('base64url')) {
  if (typeof secret !== 'string' || secret.length < 32) throw new ProxyError(503, 'Route not configured.');
  const ts = String(Math.floor(now / 1000));
  const sig = createHmac('sha256', secret).update(ts + '\n' + nonce + '\n' + method + '\n' + pathWithQuery).digest('base64url');
  return { 'x-crew-ts': ts, 'x-crew-nonce': nonce, 'x-crew-sig': sig };
}

function parseOrigin(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { throw new ProxyError(503, 'Route not configured.'); }
  const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (!(u.protocol === 'https:' || (loop && u.protocol === 'http:')) || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new ProxyError(503, 'Route not configured.');
  return u.origin;
}

// rawUrl is the path + query exactly as the browser sent it (req.url). Returns the normalised path + query to sign and forward.
function cleanTarget(rawUrl) {
  const u = new URL(String(rawUrl || '/'), 'https://crew.invalid');
  const path = u.pathname;
  if (path.startsWith('/api/cron/') || path === '/api/cron' || path.startsWith('/__') || path === '/api/proxy') throw new ProxyError(404, 'Not found');
  return path + u.search;
}

function forwardHeaders(incoming) {
  const out = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const v = incoming[name];
    if (v === undefined) continue;
    out[name] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

// request: { method, url, headers (lower-case keys), body (Buffer | undefined), contentLength (number | undefined) }
async function proxyRequest(request, env, deps = {}) {
  const doFetch = deps.fetch || globalThis.fetch;
  const origin = parseOrigin(env.CREW_PROMETHEUS_ORIGIN);
  const secret = env.CREW_PROXY_SECRET;
  const method = String(request.method || 'GET').toUpperCase();
  if (!METHODS.has(method)) throw new ProxyError(405, 'Method not allowed');
  const target = cleanTarget(request.url);
  if (request.contentLength !== undefined && request.contentLength > MAX_BODY_BYTES) throw new ProxyError(413, 'Request too large');
  const body = method === 'POST' ? request.body : undefined;
  if (body && body.length > MAX_BODY_BYTES) throw new ProxyError(413, 'Request too large');
  const headers = { ...forwardHeaders(request.headers || {}), ...signHeaders(secret, method, target, deps.now, deps.nonce) };
  if (body) headers['content-length'] = String(body.length);
  let upstream;
  try {
    upstream = await doFetch(origin + target, { method, headers, body: body && body.length ? body : undefined, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch {
    throw new ProxyError(502, 'Crew Hours is unreachable right now. Try again in a minute.');
  }
  const outHeaders = [];
  upstream.headers.forEach((value, name) => { if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) outHeaders.push([name, value]); });
  const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
  const data = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await upstream.arrayBuffer());
  return { status: upstream.status, headers: outHeaders, setCookies, body: data };
}

async function readBody(req, limit = MAX_BODY_BYTES) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > limit) throw new ProxyError(413, 'Request too large');
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new ProxyError(413, 'Request too large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}

module.exports = { MAX_BODY_BYTES, ProxyError, signHeaders, parseOrigin, cleanTarget, forwardHeaders, proxyRequest, readBody };
