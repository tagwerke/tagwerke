// WebAuthn challenges, held on the server so each one is single-use, expires, and only works for
// the ceremony and user it was issued for. The browser carries just a random handle (in a signed
// cookie, see webauthn.ts).
//
// Why not keep the challenge in the cookie itself (the first design): the server can neither
// expire nor spend a cookie — `maxAge` and `clearCookie` are only requests to the browser — and
// synced passkeys (iCloud, Google, 1Password) always report a signature counter of 0, so the
// library's replay check never fires for them. A captured response + cookie then logged in forever.
//
// In memory, not in Postgres: Tagwerke runs one app process (the Yjs rooms already assume that).
// A restart drops ceremonies in flight; the user just tries again.

import { randomBytes } from 'node:crypto';

export type CeremonyPurpose = 'register' | 'login' | 'sudo';

interface Pending {
  challenge: string;
  purpose: CeremonyPurpose;
  /** The user the ceremony is for; null for usernameless login. */
  userId: string | null;
  expiresAt: number;
}

const TTL_MS = 5 * 60 * 1000;
// Login options are unauthenticated, so bound the map. Map keeps insertion order, which makes the
// first key the oldest; past the cap the oldest ceremony is dropped (its user simply retries).
const MAX_PENDING = 10_000;

const pending = new Map<string, Pending>();

function sweepExpired(now: number): void {
  for (const [handle, p] of pending) if (p.expiresAt <= now) pending.delete(handle);
}

/** Store a challenge; returns the opaque handle the browser keeps. */
export function putChallenge(challenge: string, purpose: CeremonyPurpose, userId: string | null): string {
  const now = Date.now();
  if (pending.size >= MAX_PENDING) sweepExpired(now);
  while (pending.size >= MAX_PENDING) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
  const handle = randomBytes(24).toString('base64url');
  pending.set(handle, { challenge, purpose, userId, expiresAt: now + TTL_MS });
  return handle;
}

/**
 * Spend a handle: returns its challenge if it is unexpired and was issued for this purpose and
 * user, else null. The handle is gone after the first call either way, so no response can be
 * verified against it twice.
 */
export function takeChallenge(handle: string, purpose: CeremonyPurpose, userId: string | null): string | null {
  const p = pending.get(handle);
  if (!p) return null;
  pending.delete(handle);
  if (p.expiresAt <= Date.now() || p.purpose !== purpose || p.userId !== userId) return null;
  return p.challenge;
}
