# Crew Hours email relay (Prometheus)

Replaces the Google Apps Script relay for the Prometheus copy. Loopback only, never exposed through Funnel.

- Listens on 127.0.0.1:18772, POST /send. Same body the app's worker already sends: { payload, timestamp, signature }.
- Auth: signature = hex HMAC-SHA256(GMAIL_RELAY_SECRET, timestamp + "." + payload), constant-time compare, 5-minute freshness.
- Sender edu2usa@gmail.com and recipient e.oliveira@prefmaint.com are constants. The request cannot change them.
- Durable ledger (state dir, 0700): one email per deliveryId; a duplicate returns the first receipt; an ambiguous earlier attempt is held as needs_review.
- RELAY_MODE=capture (default, used before cutover): validates and writes the message to a 0600 file, sends nothing, reports needs_review/capture_mode.
- RELAY_MODE=gog: sends through the existing gog Gmail login for edu2usa@gmail.com (credentials stay in gog's own keyring; nothing is stored in this repo).
- App side: GMAIL_RELAY_URL=http://127.0.0.1:18772/send and GMAIL_RELAY_SECRET (32+ characters) go in a private env file, never in git.
