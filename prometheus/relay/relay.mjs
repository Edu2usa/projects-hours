// Crew Hours email relay (Prometheus). Replaces the Google Apps Script relay for the Prometheus copy.
// - Binds 127.0.0.1 only. POST /send with {payload, timestamp, signature} exactly as the app's worker sends it.
// - signature = hex HMAC-SHA256(secret, timestamp + "." + payload); constant-time compare; 5-minute freshness.
// - Sender and recipient are constants (never taken from the request). Durable ledger prevents duplicate sends.
// - RELAY_MODE=capture (default): validates and writes the formatted message to a 0600 file, sends nothing.
//   RELAY_MODE=gog: sends through the existing "gog" Gmail CLI login for edu2usa@gmail.com.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const SENDER = 'edu2usa@gmail.com';
const RECIPIENT = 'e.oliveira@prefmaint.com';
const MAX_BODY = 160_000, MAX_TEXT_BYTES = 100_000, WINDOW_MS = 5 * 60_000;
const PORT = Number(process.env.RELAY_PORT || 18772);
const MODE = process.env.RELAY_MODE === 'gog' ? 'gog' : 'capture';
const GOG_BIN = process.env.GOG_BIN || join(process.env.HOME, 'bin', 'gog');
const STATE = process.env.RELAY_STATE_DIR || join(process.env.HOME, '.local', 'state', 'crew-hours-relay');
const secret = process.env.GMAIL_RELAY_SECRET || '';
if (secret.length < 32) { console.error('relay: GMAIL_RELAY_SECRET missing or shorter than 32 characters'); process.exit(1); }
mkdirSync(join(STATE, 'capture'), { recursive: true, mode: 0o700 }); chmodSync(STATE, 0o700);
const LEDGER = join(STATE, 'ledger.jsonl');
const ledger = new Map(); // deliveryId -> { state: pending|sent|failed, providerId? }
if (existsSync(LEDGER)) for (const l of readFileSync(LEDGER, 'utf8').split('\n')) { if (!l) continue; try { const r = JSON.parse(l); ledger.set(r.deliveryId, r); } catch {} }
const record = (deliveryId, state, extra = {}) => { const r = { deliveryId, state, at: new Date().toISOString(), ...extra }; appendFileSync(LEDGER, JSON.stringify(r) + '\n', { mode: 0o600 }); ledger.set(deliveryId, r); };
const inflight = new Set(); const recent = [];
const json = (res, code, obj) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(obj));
const sigOk = (timestamp, payload, signature) => {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const want = createHmac('sha256', secret).update(timestamp + '.' + payload).digest('hex');
  return timingSafeEqual(Buffer.from(signature), Buffer.from(want));
};
function sendViaGog(subject, text) {
  return new Promise(resolve => {
    const args = ['-a', SENDER, '--no-input', '-j', 'gmail', 'send', '--to', RECIPIENT, '--subject', subject, '--body-file', '-'];
    const p = spawn(GOG_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let out = ''; let timedOut = false;
    const t = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, 40_000);
    p.stdout.on('data', d => { if (out.length < 8192) out += d; });
    p.stderr.on('data', () => {});
    p.on('error', () => { clearTimeout(t); resolve({ ok: false, ambiguous: false }); });
    p.on('close', code => {
      clearTimeout(t);
      if (timedOut) return resolve({ ok: false, ambiguous: true });
      if (code !== 0) return resolve({ ok: false, ambiguous: false });
      let id = ''; try { const d = JSON.parse(out); id = String(d.id || d.messageId || d.message_id || d.message?.id || ''); } catch {}
      resolve({ ok: true, providerId: id || 'gog-sent' });
    });
    p.stdin.end(text);
  });
}
http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/send') return json(res, 404, { ok: false });
  const chunks = []; let size = 0; let aborted = false;
  req.on('data', c => { size += c.length; if (size > MAX_BODY) { aborted = true; json(res, 413, { ok: false }); req.destroy(); } else chunks.push(c); });
  req.on('end', async () => {
    if (aborted) return;
    let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { ok: false, error: 'bad_json' }); }
    const { payload, timestamp, signature } = body ?? {};
    // 1. authenticate before looking at anything else
    if (typeof payload !== 'string' || typeof timestamp !== 'string' || !/^\d{13}$/.test(timestamp) || !sigOk(timestamp, payload, signature)) return json(res, 401, { ok: false, error: 'unauthorized' });
    if (Math.abs(Date.now() - Number(timestamp)) > WINDOW_MS) return json(res, 401, { ok: false, error: 'stale' });
    // 2. validate the signed payload
    let p; try { p = JSON.parse(payload); } catch { return json(res, 400, { ok: false, error: 'bad_payload' }); }
    const okShape = p && p.version === 1 && typeof p.deliveryId === 'string' && /^hours-entry-v1-[0-9a-f]{64}$/.test(p.deliveryId) && typeof p.submissionId === 'string' && p.submissionId.length > 0 && p.submissionId.length <= 200 &&
      p.sender === SENDER && p.recipient === RECIPIENT && typeof p.text === 'string' && p.text.length > 0 && Buffer.byteLength(p.text, 'utf8') <= MAX_TEXT_BYTES && Number.isFinite(Date.parse(p.queuedAt));
    if (!okShape) return json(res, 400, { ok: false, error: 'invalid_payload' });
    const id = p.deliveryId;
    const prior = ledger.get(id);
    if (prior?.state === 'sent') return json(res, 200, { ok: true, deliveryId: id, status: 'sent', providerId: prior.providerId });
    if (prior?.state === 'pending' || inflight.has(id)) return json(res, 200, { ok: true, deliveryId: id, status: inflight.has(id) ? 'retry' : 'needs_review', errorCode: inflight.has(id) ? 'in_flight' : 'ambiguous_prior_attempt' });
    const now = Date.now(); while (recent.length && recent[0] < now - 60_000) recent.shift();
    if (recent.length >= 10) return json(res, 429, { ok: false, error: 'rate_limited' });
    recent.push(now);
    const subject = p.text.split('\n')[0].replace(/[\r\n\t]+/g, ' ').trim().slice(0, 150) || 'Preferred Maintenance - New hours submission';
    if (MODE === 'capture') {
      const f = join(STATE, 'capture', id.slice(-16) + '.txt');
      writeFileSync(f, 'From: ' + SENDER + '\nTo: ' + RECIPIENT + '\nSubject: ' + subject + '\n\n' + p.text + '\n', { mode: 0o600 });
      return json(res, 200, { ok: true, deliveryId: id, status: 'needs_review', errorCode: 'capture_mode' });
    }
    inflight.add(id); record(id, 'pending');
    try {
      const r = await sendViaGog(subject, p.text);
      if (r.ok) { record(id, 'sent', { providerId: r.providerId }); return json(res, 200, { ok: true, deliveryId: id, status: 'sent', providerId: r.providerId }); }
      if (r.ambiguous) return json(res, 200, { ok: true, deliveryId: id, status: 'needs_review', errorCode: 'send_timeout' });
      record(id, 'failed'); return json(res, 200, { ok: true, deliveryId: id, status: 'retry', errorCode: 'send_failed' });
    } finally { inflight.delete(id); }
  });
}).listen(PORT, '127.0.0.1', () => console.log('crew-hours-relay mode=' + MODE + ' on 127.0.0.1:' + PORT));
