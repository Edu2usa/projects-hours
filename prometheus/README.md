# Prometheus cutover branch (draft, not for production)

This branch holds the hardened Crew Hours candidate and the tested route design from Prometheus.
Nothing here is deployed to production. A branch push creates a Vercel preview only.

## Contents
- Hardened app (from ~/projects/crew-hours-local-rehearsal):
  - every app-state read needs a signed-in session; workers only see their own data;
  - exports and manual Telegram notifications need an admin session;
  - session tokens need SESSION_SECRET (32+ chars), with no fallback to the Supabase key;
  - the built-in seed PIN hashes are removed;
  - login sets an HttpOnly, SameSite=strict session cookie (Secure unless the loopback-only test flag is set);
  - save failures return a generic message instead of the raw error.
- prometheus/gateway/gateway.mjs: the signed gateway that sits between Tailscale Funnel and the app on 127.0.0.1.
- prometheus/proxy/vercel-proxy.ts: design for the Vercel side that signs each forwarded request. Not imported by any route yet.
- docs/PROMETHEUS-ROUTE.md: route design and cutover order.

## Excluded on purpose
Deployment snapshots (crew-dec9-isolated-preview.json, crew-preview-deployment.manifest), build and test logs,
fixture scripts that embed a test PIN, local start scripts that read container keys, the test runner, and all .env files.
