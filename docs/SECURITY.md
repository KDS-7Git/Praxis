# Security & Threat Model

Praxis holds two sensitive things: **your platform credentials** and **intentionally vulnerable
lab environments**. Both are designed defensively from the start.

## Credential handling (the password question, answered)

You wanted user-provided password login *and* a safer low-friction alternative. The auth ladder
(full detail in [`INTEGRATIONS.md`](INTEGRATIONS.md)) makes passwords the **last** resort:

1. **Prefer zero secrets.** Public handle (Tier 1) covers most tracking. Nothing to store.
2. **Prefer scoped tokens.** OAuth/API keys (Tier 2), session tokens (Tier 3) — revocable
   without changing your platform password.
3. **Passwords only when unavoidable (Tier 4), and then:**
   - Encrypted at rest with a **per-user Data Encryption Key (DEK)**.
   - The DEK is itself wrapped by a key derived from **your master password** (Argon2id KDF).
   - Consequence: credentials are decryptable **only** in-memory, on your own server, during an
     active sync, when you're logged in. A stolen database is ciphertext without your master
     password. Praxis operators (you) never see plaintext at rest.
   - Credentials **never** leave your server and are never sent to any AI provider.

### Session token approach (recommended default for LeetCode/GFG)

You paste a session cookie from your logged-in browser. It's stored like a Tier-4 secret
(encrypted with your DEK), grants read access to your own data, and you can invalidate it anytime
by logging out on the platform — no password shared with Praxis at all.

## App auth

- Local accounts with Argon2id password hashing; optional passkey/WebAuthn for passwordless
  login to Praxis itself.
- Sessions via short-lived JWT access + rotating refresh tokens in Redis (revocable).
- Multi-tenant-ready: every query is scoped by `user_id`; Postgres **row-level security** policies
  switched on when you open signups so one user can never read another's rows.

## Secrets management

- No secrets in the repo. `.env` is git-ignored; `.env.example` documents every key.
- Encryption keys and API keys via environment / Docker secrets; optional integration with a
  local vault later.
- `ANTHROPIC_API_KEY` and platform secrets are injected at runtime only.

## Lab isolation (see CYBERSEC_LABS for full detail)

- Vulnerable environments run in **egress-firewalled, host-isolated** Docker networks with
  resource quotas, dropped capabilities, seccomp, and TTL auto-teardown.
- No lab can route to your host or LAN; the orchestrator is a separate service so it can be
  upgraded to microVM isolation (Firecracker/gVisor) without touching the app.
- Labs are ephemeral and per-user — no cross-contamination.

## Network exposure

- Nothing is exposed to the public internet by default. Remote access is via a **WireGuard/
  Tailscale** overlay, so your phone reaches the Pi without open inbound ports.
- If you ever expose it publicly: TLS via the reverse proxy, rate limiting, and fail2ban-style
  lockout are pre-wired in `infra/deploy`.

## Threat model summary

| Threat | Mitigation |
|--------|-----------|
| DB theft | Credentials encrypted with password-derived per-user DEK; app secrets out of DB. |
| Lab breakout → your machines | Network jail, no egress, resource limits, microVM upgrade path. |
| Credential leakage to AI | Credentials never enter prompts; `AI_PRIVACY=local-only` keeps code on-LAN. |
| Account takeover (multi-user) | Argon2id, refresh-token rotation, RLS, optional WebAuthn. |
| Over-scraping a platform | Per-user rate budgets, backoff, own-account-only policy. |
| Secrets in git | Keep secrets in ignored `.env` files; use `.env.example` for configuration templates. |
