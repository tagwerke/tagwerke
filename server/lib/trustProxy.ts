// Which hops may tell us the client's address (X-Forwarded-For) and protocol (X-Forwarded-Proto).
//
// This decides `req.ip`, and `req.ip` decides a lot: every per-IP rate limit, the board-secrets
// network policy, the secret-link "opened from elsewhere" signal, and a token's last-used address.
// Until 2026-12 this was `trustProxy: true`, which trusts EVERY hop — Fastify then takes the leftmost
// X-Forwarded-For entry, which is whatever the client wrote. With the app port published directly,
// or behind a proxy that appends to the header instead of replacing it (nginx's usual
// `$proxy_add_x_forwarded_for`, AWS ALB, Cloudflare), anyone could claim any address.
//
// TRUST_PROXY:
//   unset / empty  → loopback, link-local and private ranges only (DEFAULT_TRUST). A proxy in the
//                    same compose project (Caddy, Traefik/Dokploy) reaches the app from a private
//                    Docker address and is trusted; a client on the internet is not, so its own
//                    X-Forwarded-For is ignored and the socket address is used.
//   false / 0      → trust nothing: `req.ip` is the socket address. Right when the app port is
//                    published directly (the installer's http mode sets this).
//   a number n     → trust exactly n hops in front of the app.
//   a list         → comma-separated addresses, CIDR ranges and/or the names loopback, linklocal,
//                    uniquelocal — e.g. a proxy on another host: `203.0.113.10`.
//   true           → trust every hop (the old behaviour). Only safe when every request is forced
//                    through a proxy that OVERWRITES X-Forwarded-For. Warned about at boot.

import { isIP } from 'node:net';

const DEFAULT_TRUST = 'loopback,linklocal,uniquelocal';
const NAMED = new Set(['loopback', 'linklocal', 'uniquelocal']);

export type TrustProxy = boolean | number | string;

function validEntry(entry: string): boolean {
  if (NAMED.has(entry)) return true;
  const [addr, len, extra] = entry.split('/');
  if (extra !== undefined || !addr) return false;
  const v = isIP(addr);
  if (!v) return false;
  if (len === undefined) return true;
  // proxy-addr also accepts a dotted IPv4 netmask after the slash.
  if (v === 4 && isIP(len) === 4) return true;
  return /^\d{1,3}$/.test(len) && Number(len) <= (v === 4 ? 32 : 128);
}

/** Parse TRUST_PROXY into Fastify's `trustProxy` option. Throws on a value it cannot honour exactly —
 *  a typo here must stop the boot, not quietly fall back to trusting more or less than intended. */
export function trustProxySetting(raw: string | undefined): { value: TrustProxy; describe: string } {
  const s = (raw ?? '').trim();
  if (!s) return { value: DEFAULT_TRUST, describe: `private networks (${DEFAULT_TRUST})` };
  const lower = s.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'off' || lower === 'none') {
    return { value: false, describe: 'nothing — the socket address is the client' };
  }
  if (lower === 'true') return { value: true, describe: 'every hop (X-Forwarded-For is taken at its word)' };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return { value: n, describe: `${n} hop${n === 1 ? '' : 's'}` };
  }
  const entries = s.split(',').map((e) => e.trim()).filter(Boolean);
  const bad = entries.filter((e) => !validEntry(e));
  if (bad.length || !entries.length) {
    throw new Error(
      `TRUST_PROXY has entries that are not an address, a CIDR range or one of loopback/linklocal/uniquelocal: ${bad.join(', ') || s}`,
    );
  }
  return { value: entries.join(','), describe: entries.join(', ') };
}
