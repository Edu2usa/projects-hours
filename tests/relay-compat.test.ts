import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverEntryEmail, relayConfig, type EmailClaim } from "../lib/entry-email";
import { entryDeliveryId } from "../lib/entry-email-message";

// The relay runs as a real child process on loopback with synthetic secrets only. Network is otherwise blocked in tests,
// so requests go through a small node:http fetcher. "gog" mode uses a fake CLI that records its arguments and stdin.
const SECRET = "relay-test-only-secret-0123456789abcdef0123";
const RELAY = join(process.cwd(), "prometheus", "relay", "relay.mjs");
const nodeFetch = (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => new Promise<Response>((resolve, reject) => {
  const req = http.request(url, { method: init.method ?? "GET", headers: init.headers }, (res) => {
    const parts: Buffer[] = []; res.on("data", (c) => parts.push(c));
    res.on("end", () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(parts), { status: res.statusCode })));
  });
  req.on("error", reject); if (init.body) req.write(init.body); req.end();
}) as Promise<Response>;
async function startRelay(port: number, mode: "capture" | "gog", extra: Record<string, string> = {}) {
  const state = mkdtempSync(join(tmpdir(), "relay-state-"));
  const child: ChildProcess = spawn(process.execPath, [RELAY], { env: ({ PATH: process.env.PATH, HOME: state, RELAY_PORT: String(port), RELAY_MODE: mode, RELAY_STATE_DIR: state, GMAIL_RELAY_SECRET: SECRET, ...extra } as unknown) as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => { const t = setTimeout(() => reject(new Error("relay did not start")), 8000); child.stdout!.on("data", (d: Buffer) => { if (String(d).includes("on 127.0.0.1")) { clearTimeout(t); resolve(); } }); child.on("exit", () => reject(new Error("relay exited"))); });
  return { child, state, url: "http://127.0.0.1:" + port + "/send" };
}
const stop = (c: ChildProcess) => { c.kill("SIGKILL"); };
const claimFor = (id: string, text: string): EmailClaim => ({ submission_id: id, delivery_id: entryDeliveryId(id), queued_at: new Date().toISOString(), message_text: text, lease_token: "00000000-0000-0000-0000-000000000000" });
const post = (url: string, body: unknown) => nodeFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const signed = (payload: string, secret = SECRET, timestamp = String(Date.now())) => ({ payload, timestamp, signature: createHmac("sha256", secret).update(timestamp + "." + payload).digest("hex") });
const goodPayload = (id: string, over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, deliveryId: entryDeliveryId(id), submissionId: id, queuedAt: new Date().toISOString(), sender: "edu2usa@gmail.com", recipient: "e.oliveira@prefmaint.com", text: "Preferred Maintenance - New hours submission\nSubmission ID: " + id, ...over });

test("app accepts only the exact loopback relay URL besides Apps Script", () => {
  const url = process.env.GMAIL_RELAY_URL;
  try {
    for (const bad of ["http://127.0.0.1:18772/other", "http://127.0.0.1:18773/send", "http://localhost:18772/send", "https://127.0.0.1:18772/send", "http://127.0.0.1:18772/send?x=1", "http://user@127.0.0.1:18772/send", "http://0.0.0.0:18772/send"]) { process.env.GMAIL_RELAY_URL = bad; assert.equal(relayConfig(), null, bad); }
    process.env.GMAIL_RELAY_URL = "http://127.0.0.1:18772/send"; assert.ok(relayConfig());
  } finally { process.env.GMAIL_RELAY_URL = url; }
});

test("relay rejects bad auth/format and the app's real client parses its receipt (capture mode, nothing sent)", async () => {
  const { child, state, url } = await startRelay(18974, "capture");
  try {
    const id = "relay-compat-1", p = goodPayload(id);
    assert.equal((await nodeFetch(url.replace("/send", "/"), { method: "GET" })).status, 404);
    assert.equal((await post(url, signed(p, "x".repeat(44)))).status, 401, "wrong secret");
    assert.equal((await post(url, { ...signed(p), payload: p.replace("hours", "HOURS") })).status, 401, "tampered payload");
    assert.equal((await post(url, signed(p, SECRET, String(Date.now() - 10 * 60_000)))).status, 401, "stale timestamp");
    assert.equal((await post(url, { payload: p, timestamp: String(Date.now()) })).status, 401, "missing signature");
    assert.equal((await post(url, signed(goodPayload(id, { recipient: "someone@example.com" })))).status, 400, "other recipient");
    assert.equal((await post(url, signed(goodPayload(id, { sender: "other@gmail.com" })))).status, 400, "other sender");
    assert.equal((await post(url, signed(goodPayload(id, { deliveryId: "hours-entry-v1-" + "0".repeat(64) })))).status >= 200, true);
    const wrong = await deliverEntryEmail(claimFor(id, "Preferred Maintenance - New hours submission\nSubmission ID: " + id), { url, secret: "y".repeat(44) }, nodeFetch as typeof fetch);
    assert.deepEqual(wrong, { outcome: "needs_review", errorCode: "relay_http_error" });
    const right = await deliverEntryEmail(claimFor(id, "Preferred Maintenance - New hours submission\nSubmission ID: " + id), { url, secret: SECRET }, nodeFetch as typeof fetch);
    assert.deepEqual(right, { outcome: "needs_review", errorCode: "capture_mode" }, "capture mode must never report sent");
    const files = readdirSync(join(state, "capture")); assert.ok(files.length >= 1);
    assert.match(readFileSync(join(state, "capture", files[0]), "utf8"), /^From: edu2usa@gmail\.com\nTo: e\.oliveira@prefmaint\.com\nSubject: /);
  } finally { stop(child); }
});

test("gog mode: one send per delivery, receipt parsed as sent, duplicate returns same receipt without resending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-gog-")), log = join(dir, "calls.log"), fake = join(dir, "gog");
  writeFileSync(fake, "#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> '" + log + "'\ncat >> '" + log + "'\necho '{\"id\":\"fake-gmail-id-1\"}'\n"); chmodSync(fake, 0o700);
  const { child, url } = await startRelay(18975, "gog", { GOG_BIN: fake });
  try {
    const id = "relay-compat-2", text = "TEST - not real hours - Crew Hours relay check\nThis is a test.";
    const first = await deliverEntryEmail(claimFor(id, text), { url, secret: SECRET }, nodeFetch as typeof fetch);
    assert.deepEqual(first, { outcome: "sent", providerId: "fake-gmail-id-1" });
    const again = await deliverEntryEmail(claimFor(id, text), { url, secret: SECRET }, nodeFetch as typeof fetch);
    assert.deepEqual(again, { outcome: "sent", providerId: "fake-gmail-id-1" });
    const calls = readFileSync(log, "utf8");
    assert.equal((calls.match(/gmail send/g) ?? []).length, 1, "exactly one send");
    assert.match(calls, /--to e\.oliveira@prefmaint\.com --subject TEST - not real hours - Crew Hours relay check --body-file -/);
    assert.match(calls, /-a edu2usa@gmail\.com/);
    assert.ok(existsSync(fake));
  } finally { stop(child); }
});
