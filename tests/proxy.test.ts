import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

// The proxy is plain CommonJS so Vercel can run it without a build. Tests run it against a REAL gateway (prometheus/gateway/gateway.mjs)
// on loopback with synthetic secrets. Network is otherwise blocked in tests, so requests use a small node:http fetcher.
const require = createRequire(import.meta.url);
const core = require("../prometheus/proxy/core.js");
const handler = require("../api/proxy.js");
const SECRET = "proxy-test-only-secret-0123456789abcdef0123456789";
const GATEWAY = join(process.cwd(), "prometheus", "gateway", "gateway.mjs");

const nodeFetch = (url: string, init: any = {}) => new Promise<Response>((resolve, reject) => {
  const req = http.request(url, { method: init.method ?? "GET", headers: init.headers }, (res) => {
    const parts: Buffer[] = []; res.on("data", (c) => parts.push(c));
    res.on("end", () => {
      const h = new Headers(); for (let i = 0; i < res.rawHeaders.length; i += 2) h.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      resolve(new Response([204, 304].includes(res.statusCode!) ? null : Buffer.concat(parts), { status: res.statusCode, headers: h }));
    });
  });
  req.on("error", reject); if (init.body) req.write(init.body); req.end();
}) as Promise<Response>;

type Seen = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string };
async function startUpstream(port: number) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url?.startsWith("/api/auth/login")) { res.writeHead(200, { "content-type": "application/json", "set-cookie": ["crew_hours_session=abc; HttpOnly; Secure; SameSite=Strict; Path=/", "second=1; Path=/"] }); return res.end('{"ok":true}'); }
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "identity" }); res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return { seen, server };
}
async function startGateway(port: number, upPort: number) {
  const dir = mkdtempSync(join(tmpdir(), "gw-")); const file = join(dir, "secret"); writeFileSync(file, SECRET + "\n"); chmodSync(file, 0o600);
  const child: ChildProcess = spawn(process.execPath, [GATEWAY], { env: ({ PATH: process.env.PATH, GW_PORT: String(port), GW_UPSTREAM_PORT: String(upPort), GW_SECRET_FILE: file } as unknown) as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => { const t = setTimeout(() => reject(new Error("gateway did not start")), 8000); child.stdout!.on("data", (d: Buffer) => { if (String(d).includes("listening")) { clearTimeout(t); resolve(); } }); child.on("exit", () => reject(new Error("gateway exited"))); });
  return child;
}
const env = (port: number) => ({ CREW_PROMETHEUS_ORIGIN: "http://127.0.0.1:" + port, CREW_PROXY_SECRET: SECRET });
const req = (over: Record<string, unknown> = {}) => ({ method: "GET", url: "/api/app-state", headers: {}, ...over });

test("proxy signatures are accepted by the real gateway; unsigned or tampered requests get 404", async () => {
  const up = await startUpstream(19411); const gw = await startGateway(19410, 19411);
  try {
    const ok = await core.proxyRequest(req({ url: "/api/app-state?period=2026-12-09" }), env(19410), { fetch: nodeFetch });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body.toString()).url, "/api/app-state?period=2026-12-09"); // the query string is signed and forwarded exactly
    assert.equal((await nodeFetch("http://127.0.0.1:19410/api/app-state")).status, 404, "unsigned request");
    const h = core.signHeaders(SECRET, "GET", "/api/app-state");
    assert.equal((await nodeFetch("http://127.0.0.1:19410/api/entries", { headers: h })).status, 404, "signature for another path");
    assert.equal((await nodeFetch("http://127.0.0.1:19410/api/app-state", { headers: { ...h, "x-crew-sig": h["x-crew-sig"].slice(0, -1) + (h["x-crew-sig"].endsWith("A") ? "B" : "A") } })).status, 404, "tampered signature");
    const stale = core.signHeaders(SECRET, "GET", "/api/app-state", Date.now() - 600000);
    assert.equal((await nodeFetch("http://127.0.0.1:19410/api/app-state", { headers: stale })).status, 404, "stale timestamp");
    assert.equal((await nodeFetch("http://127.0.0.1:19410/api/app-state", { headers: core.signHeaders("x".repeat(48), "GET", "/api/app-state") })).status, 404, "wrong secret");
    assert.equal(up.seen.length, 1, "only the one signed request reached the app");
  } finally { gw.kill("SIGKILL"); up.server.close(); }
});

test("cookies, Set-Cookie (several), POST bodies and Authorization pass through; hop-by-hop and spoofed headers do not", async () => {
  const up = await startUpstream(19421); const gw = await startGateway(19420, 19421);
  try {
    const body = Buffer.from(JSON.stringify({ username: "someone", pin: "0000" }));
    const out = await core.proxyRequest(req({ method: "POST", url: "/api/auth/login", body, headers: {
      cookie: "crew_hours_session=old", authorization: "Bearer t0k", "content-type": "application/json", "x-forwarded-for": "6.6.6.6", "x-vercel-id": "iad1::abc", host: "evil.example", "x-crew-sig": "spoof", "x-crew-ts": "1", "content-length": "999999", "accept-encoding": "br" } }), env(19420), { fetch: nodeFetch });
    assert.equal(out.status, 200);
    assert.deepEqual(out.setCookies, ["crew_hours_session=abc; HttpOnly; Secure; SameSite=Strict; Path=/", "second=1; Path=/"], "both Set-Cookie headers survive");
    assert.ok(!out.headers.some(([k]: string[]) => /^(set-cookie|content-length|content-encoding|transfer-encoding|connection)$/i.test(k)));
    const got = up.seen[0];
    assert.equal(got.body, body.toString());
    assert.equal(got.headers.cookie, "crew_hours_session=old");
    assert.equal(got.headers.authorization, "Bearer t0k");
    assert.equal(got.headers["x-forwarded-for"], undefined);
    assert.equal(got.headers["x-vercel-id"], undefined);
    assert.notEqual(got.headers["x-crew-sig"], "spoof");
  } finally { gw.kill("SIGKILL"); up.server.close(); }
});

test("256 KB request limit: exactly 262144 bytes pass, one more byte is refused before anything is forwarded", async () => {
  const seen: unknown[] = []; const spy = async (...a: unknown[]) => { seen.push(a); return new Response("{}", { status: 200 }); };
  const ok = await core.proxyRequest(req({ method: "POST", url: "/api/entries", body: Buffer.alloc(262144, 97), contentLength: 262144 }), env(1), { fetch: spy });
  assert.equal(ok.status, 200); assert.equal(seen.length, 1);
  await assert.rejects(core.proxyRequest(req({ method: "POST", url: "/api/entries", body: Buffer.alloc(262145, 97) }), env(1), { fetch: spy }), { status: 413 });
  await assert.rejects(core.proxyRequest(req({ method: "POST", url: "/api/entries", contentLength: 262145 }), env(1), { fetch: spy }), { status: 413 });
  assert.equal(seen.length, 1, "nothing oversized was forwarded");
  const big = (async function* () { yield Buffer.alloc(200000); yield Buffer.alloc(100000); })();
  await assert.rejects(core.readBody(Object.assign(big, { headers: {} })), { status: 413 });
});

test("cron, internal and non-app paths and unsupported methods never reach Prometheus", async () => {
  let calls = 0; const spy = async () => { calls++; return new Response("{}"); };
  for (const url of ["/api/cron/entry-emails", "/api/cron/weekly-report?x=1", "/api/cron", "/__gw_stats", "/api/proxy", "/api/../api/cron/entry-emails", "/api/%2e%2e/api/cron/entry-emails", "/api/cron/../cron/entry-emails"]) {
    await assert.rejects(core.proxyRequest(req({ url }), env(1), { fetch: spy }), { status: 404 }, url);
  }
  for (const method of ["DELETE", "PUT", "PATCH", "OPTIONS"]) await assert.rejects(core.proxyRequest(req({ method }), env(1), { fetch: spy }), { status: 405 }, method);
  assert.equal(calls, 0);
});

test("fails closed: missing or weak config is 503, unreachable Prometheus is 502 with no details, insecure origins are refused", async () => {
  const spy = async () => new Response("{}");
  await assert.rejects(core.proxyRequest(req(), {}, { fetch: spy }), { status: 503 });
  await assert.rejects(core.proxyRequest(req(), { CREW_PROMETHEUS_ORIGIN: "https://prometheus-1.example.ts.net", CREW_PROXY_SECRET: "short" }, { fetch: spy }), { status: 503 });
  for (const origin of ["http://prometheus-1.example.ts.net", "https://user:pw@host.example", "https://host.example/path", "ftp://host.example"]) await assert.rejects(core.proxyRequest(req(), { CREW_PROMETHEUS_ORIGIN: origin, CREW_PROXY_SECRET: SECRET }, { fetch: spy }), { status: 503 }, origin);
  const down = await core.proxyRequest(req(), env(19499), { fetch: nodeFetch }).catch((e: any) => e);
  assert.equal(down.status, 502); assert.ok(!/19499|127\.0\.0\.1|ECONN/.test(down.message));
});

test("the Vercel function end to end (real gateway behind it): page, scoped JSON, cookies, 404 for cron, 413 for oversize", async () => {
  const up = await startUpstream(19431); const gw = await startGateway(19430, 19431);
  const saved = { fetch: globalThis.fetch, origin: process.env.CREW_PROMETHEUS_ORIGIN, secret: process.env.CREW_PROXY_SECRET };
  globalThis.fetch = nodeFetch as typeof fetch; Object.assign(process.env, env(19430));
  const edge = http.createServer((q, s) => { void handler(q, s); }); await new Promise<void>((r) => edge.listen(19432, "127.0.0.1", r));
  try {
    const page = await nodeFetch("http://127.0.0.1:19432/api/app-state"); assert.equal(page.status, 200);
    const login = await nodeFetch("http://127.0.0.1:19432/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: '{"username":"a","pin":"1234"}' });
    assert.equal(login.status, 200); assert.equal(login.headers.getSetCookie().length, 2);
    assert.equal((await nodeFetch("http://127.0.0.1:19432/api/cron/entry-emails")).status, 404);
    assert.equal((await nodeFetch("http://127.0.0.1:19432/api/entries", { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(262145) })).status, 413);
    assert.equal((await nodeFetch("http://127.0.0.1:19432/api/entries", { method: "DELETE" })).status, 405);
    assert.equal(up.seen.length, 2, "only the two legitimate requests reached the app");
  } finally { edge.close(); gw.kill("SIGKILL"); up.server.close(); globalThis.fetch = saved.fetch; process.env.CREW_PROMETHEUS_ORIGIN = saved.origin; process.env.CREW_PROXY_SECRET = saved.secret; if (saved.origin === undefined) delete process.env.CREW_PROMETHEUS_ORIGIN; if (saved.secret === undefined) delete process.env.CREW_PROXY_SECRET; }
});

test("deployment config: no crons, everything rewritten to the proxy, no Supabase code or keys in the proxy path", () => {
  const cfg = JSON.parse(readFileSync("vercel.json", "utf8"));
  assert.equal(cfg.crons, undefined, "vercel.json must not define crons");
  assert.deepEqual(cfg.rewrites, [{ source: "/(.*)", destination: "/api/proxy" }]);
  assert.equal(cfg.framework, null);
  for (const f of ["api/proxy.js", "prometheus/proxy/core.js"]) assert.ok(!/supabase|SERVICE_ROLE|SESSION_SECRET/i.test(readFileSync(f, "utf8")), f + " must not touch Supabase or app secrets");
});
