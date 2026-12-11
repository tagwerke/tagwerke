# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities **privately**, through GitHub's private vulnerability
reporting: [Report a vulnerability](https://github.com/tagwerke/tagwerke/security/advisories/new)
(also under the repository's Security tab). Only the maintainers can see the report.

Please do **not** open a public issue for security reports.

What to expect:

- **Acknowledgement within 72 hours.**
- An assessment and remediation plan within 7 days for confirmed issues.
- A fix released as a patch version, credited to you (unless you prefer otherwise), with
  a GitHub Security Advisory for anything affecting self-hosted deployments.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x (latest minor) | Yes |
| Older | Upgrade to latest; migrations are forward-only and automatic |

## Security posture (summary for reviewers)

- Passwords hashed with **Argon2id**; sessions are signed, HttpOnly, SameSite cookies;
  auth endpoints are rate-limited with account lockout.
- **OIDC SSO** uses Authorization Code + **PKCE** with state/nonce checks; enforced-SSO
  mode can disable password login (with a lockout-proof recovery path).
- **TOTP 2FA** and **WebAuthn passkeys** supported.
- Sensitive admin actions require a **sudo step-up** (fresh re-authentication).
- **Append-only audit log** over every mutating API call, with field-level diffs and a
  secrets denylist; admin export; configurable retention.
- **No telemetry, no phone-home, no third-party API calls** in the default
  configuration; optional outbound is limited to the SMTP server and OIDC IdP *you*
  configure. See [docs/data-residency.md](docs/data-residency.md).
- Encryption in transit is terminated at your reverse proxy (TLS); encryption at rest is
  provided by your host/volume. Tagwerke does not add application-level field encryption.

## Hardening recommendations

- Run behind a TLS-terminating reverse proxy; set `NODE_ENV=production` (Secure cookies).
- Keep Postgres unpublished (the provided compose file already does this).
- Backups are automatic (daily, on by default, local-only); still take a manual
  `./scripts/backup.sh` before every upgrade, and verify with
  `./scripts/restore-drill.sh` ([docs/self-hosting.md](docs/self-hosting.md#backup--restore)).
  Treat unencrypted dumps exactly like the live database — they contain credential
  hashes and 2FA secrets. Set `BACKUP_AGE_RECIPIENT` to encrypt them.
- Schedule `npm run prune-audit` via cron to enforce your audit-retention policy.
