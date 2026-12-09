// Crew Hours route gateway (TEST). Sits between the public tunnel and the Next app.
// Only requests signed with the shared proxy secret are forwarded; everything else gets 404.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
const LISTEN = Number(process.env.GW_PORT || 18770);
const UP_PORT = Number(process.env.GW_UPSTREAM_PORT || 18758);
const secret = readFileSync(process.env.GW_SECRET_FILE, 'utf8').trim();
if (secret.length < 32) throw new Error('gateway secret too short');
const WINDOW = 120; // seconds
const allow = [/^\/$/, /^\/_next\//, /^\/(manifest\.webmanifest|manifest\.json|favicon\.ico|icon[\w.-]*|apple-touch-icon[\w.-]*|sw\.js|robots\.txt|pm-icon-\d+\.png|preferred-maintenance-logo\.png)$/, /^\/api\/auth\/(login|logout)$/, /^\/api\/app-state$/, /^\/api\/entries$/, /^\/api\/export\/(excel|pdf|report)$/, /^\/api\/notify$/];
const seen = new Map(); // signature -> expiry (replay guard)
const fails = new Map(); // username -> [timestamps]
const stats = { ok: 0, denied: 0, throttled: 0 };
const deny = (res, code = 404) => { stats.denied++; res.writeHead(code, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(code === 404 ? 'Not found' : 'Denied'); };
function validSig(req) {
  const ts = String(req.headers['x-crew-ts'] || ''); const nonce = String(req.headers['x-crew-nonce'] || ''); const sig = String(req.headers['x-crew-sig'] || '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false;
  if (!/^\d{10}$/.test(ts) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > WINDOW) return false;
  const want = createHmac('sha256', secret).update(ts + '\n' + nonce + '\n' + req.method + '\n' + req.url).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  const now = Date.now(); for (const [k, exp] of seen) if (exp < now) seen.delete(k);
  if (seen.has(sig)) return false; seen.set(sig, now + WINDOW * 2000); return true;
}
http.createServer((req, res) => {
  if (req.url === '/__gw_stats' && req.socket.remoteAddress === '127.0.0.1' && !req.headers['tailscale-funnel-request'] && !req.headers['x-forwarded-for']) { res.end(JSON.stringify(stats)); return; }
  const path = (req.url || '').split('?')[0];
  if (!['GET', 'POST', 'HEAD'].includes(req.method) || !allow.some(r => r.test(path)) || !validSig(req)) return deny(res);
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > 262144) { req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    let user = '';
    if (path === '/api/auth/login') {
      try { user = String(JSON.parse(body.toString('utf8')).username || '').trim().toLowerCase().slice(0, 64); } catch {}
      const now = Date.now(); const list = (fails.get(user) || []).filter(t => t > now - 15 * 60000); fails.set(user, list);
      if (list.length >= 5) { stats.throttled++; return res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '900' }).end('{"ok":false,"error":"Too many attempts. Try again later."}'); }
    }
    const headers = { ...req.headers }; delete headers['x-crew-ts']; delete headers['x-crew-sig']; delete headers['x-crew-nonce']; delete headers['tailscale-funnel-request'];
    headers.host = '127.0.0.1:' + UP_PORT; headers['x-forwarded-proto'] = 'https'; headers['content-length'] = String(body.length);
    const up = http.request({ host: '127.0.0.1', port: UP_PORT, path: req.url, method: req.method, headers }, r => {
      if (path === '/api/auth/login' && r.statusCode === 401) { const l = fails.get(user) || []; l.push(Date.now()); fails.set(user, l); }
      stats.ok++; res.writeHead(r.statusCode || 502, r.headers); r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end('Upstream unavailable'); });
    up.end(body);
  });
}).listen(LISTEN, '127.0.0.1', () => console.log('gateway listening on 127.0.0.1:' + LISTEN + ' -> ' + UP_PORT));
