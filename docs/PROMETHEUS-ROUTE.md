# Crew Hours route from Vercel to Prometheus (design)

Phones -> https://projects-hours.vercel.app (Vercel proxy signs each request)
      -> Tailscale Funnel, HTTPS on prometheus-1.<tailnet>.ts.net, only to the gateway on 127.0.0.1
      -> gateway (signature, freshness, replay, path allowlist, login throttle)
      -> Crew Hours app on 127.0.0.1 (session cookie / Bearer token, scoped access)
      -> local Supabase stack on a private Docker network (no published ports)

## Authentication
1. Route level: CREW_PROXY_SECRET, stored only as a sensitive Vercel production env var and a 0600 file on Prometheus.
   Vercel adds x-crew-ts, x-crew-nonce and x-crew-sig = HMAC-SHA256(secret, ts + nonce + method + path).
   The gateway rejects missing, wrong, older-than-120-second or repeated signatures with 404.
2. App level: the existing username + PIN/password sign-in issues a signed session (SESSION_SECRET).
   Workers see only their own data; admin-only exports and notifications.
3. The gateway throttles sign-in after 5 failed tries per username in 15 minutes.

## Why Tailscale Funnel
Free, already installed on Prometheus, automatic Let's Encrypt certificate, no domain change.
Cloudflare Tunnel is also free, but a named tunnel needs a domain on Cloudflare DNS; saidlast.com uses Vercel DNS.

## Email worker
Only one sender after cutover: a systemd timer on Prometheus calls the local /api/cron/entry-emails.
Remove the Vercel crons from vercel.json in the cutover commit so Vercel stops running them.

## Secrets for the Prometheus worker
Ed enters GMAIL_RELAY_URL, GMAIL_RELAY_SECRET, CRON_SECRET and the Telegram values himself on Prometheus,
into a 0600 env file read by the systemd unit (systemd EnvironmentFile=). Nobody reads them out of Vercel,
and they are not rotated. Test email for the phone test: send to a test-only address, never payroll intake.
