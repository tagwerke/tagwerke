// End-to-end check of the passkey hardening: adding a passkey needs a fresh step-up, user
// verification is required (a bare touch is refused), challenges are single-use and bound to
// their ceremony and user (a captured login can't be replayed, here or at sudo), and a password
// reset removes every passkey. Uses a small software authenticator (P-256, attestation "none")
// so the real @simplewebauthn checks run. Runs against the dev DB with throwaway users it cleans up.
//
//   npm run verify:passkeys

import 'dotenv/config';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';

process.env.SESSION_SECRET ??= 'verify-passkeys-secret-not-used-in-production';
process.env.APP_URL = 'https://passkeys.verify.test';
const ORIGIN = process.env.APP_URL;
const RP_ID = new URL(ORIGIN).hostname;

const { db, pool, schema } = await import('../db/client.ts');
const { passkeyRoutes } = await import('../auth/webauthn.ts');
const { authRoutes } = await import('../auth/routes.ts');
const { accountSudoRoutes } = await import('../routes/sudo.ts');
const { createSession, SESSION_COOKIE } = await import('../auth/session.ts');

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.error(`  FAIL ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

// ── a minimal CBOR encoder (maps, ints, byte and text strings — all WebAuthn needs here) ──
type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;
function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}
function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const s = Buffer.from(v, 'utf8'); return Buffer.concat([head(3, s.length), s]); }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

// ── software authenticator ──────────────────────────────────────────────────
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();
const UP = 0x01, UV = 0x04, AT = 0x40;

interface SoftKey { credId: Buffer; privateKey: KeyObject; x: Buffer; y: Buffer; userHandle: string; counter: number }

function newKey(userId: string): SoftKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return { credId: randomBytes(16), privateKey, x: Buffer.from(jwk.x, 'base64url'), y: Buffer.from(jwk.y, 'base64url'), userHandle: userId, counter: 0 };
}

function clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
}

function attest(k: SoftKey, challenge: string, flags: number) {
  const cose = cbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, k.x], [-3, k.y]]));
  const credLen = Buffer.from([k.credId.length >> 8, k.credId.length & 0xff]);
  const authData = Buffer.concat([sha256(RP_ID), Buffer.from([flags | AT]), Buffer.alloc(4), Buffer.alloc(16), credLen, k.credId, cose]);
  const attestationObject = cbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  return {
    id: b64u(k.credId), rawId: b64u(k.credId), type: 'public-key', clientExtensionResults: {},
    response: { clientDataJSON: b64u(clientData('webauthn.create', challenge)), attestationObject: b64u(attestationObject), transports: ['internal'] },
  };
}

function assertion(k: SoftKey, challenge: string, flags: number) {
  const authData = Buffer.concat([sha256(RP_ID), Buffer.from([flags]), Buffer.alloc(4)]); // counter stays 0, like a synced passkey
  const cd = clientData('webauthn.get', challenge);
  const signature = sign('sha256', Buffer.concat([authData, sha256(cd)]), k.privateKey);
  return {
    id: b64u(k.credId), rawId: b64u(k.credId), type: 'public-key', clientExtensionResults: {},
    response: { clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: b64u(Buffer.from(k.userHandle)) },
  };
}

// ── app + helpers ───────────────────────────────────────────────────────────
const [alice, bob] = [nanoid(), nanoid()];
const app = Fastify({ trustProxy: true });
await app.register(cookie, { secret: process.env.SESSION_SECRET! });
await app.register(rateLimit, { global: false });
await app.register(authRoutes);
await app.register(passkeyRoutes);
await app.register(accountSudoRoutes);

const sessionCookie = async (userId: string) => `${SESSION_COOKIE}=${app.signCookie(await createSession(userId))}`;
const sudo = (userId: string, on: boolean) =>
  db.update(schema.sessions).set({ sudoAt: on ? new Date() : null }).where(eq(schema.sessions.userId, userId));

/** POST, returning the parsed body and the `do_webauthn` cookie the server set (if any). */
async function post(url: string, cookies: string[], payload?: object) {
  const r = await app.inject({ method: 'POST', url, payload, headers: { cookie: cookies.filter(Boolean).join('; '), 'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 250)}` } });
  const set = r.cookies.find((c) => c.name === 'do_webauthn' && c.value);
  return { status: r.statusCode, body: r.json() as Record<string, unknown>, ceremony: set ? `do_webauthn=${set.value}` : '' };
}

async function register(userId: string, cookieHeader: string, k: SoftKey, flags: number) {
  const opts = await post('/api/auth/passkey/register/options', [cookieHeader]);
  if (opts.status !== 200) return opts;
  return post('/api/auth/passkey/register/verify', [cookieHeader, opts.ceremony], { response: attest(k, opts.body.challenge as string, flags), nickname: 'verify' });
}

async function cleanup(): Promise<void> {
  await db.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, [alice, bob]));
  await db.delete(schema.users).where(inArray(schema.users.id, [alice, bob])); // cascades sessions, passkeys, reset tokens
}

try {
  await db.insert(schema.users).values([
    { id: alice, email: `alice-${alice}@verify.test`, role: 'member' },
    { id: bob, email: `bob-${bob}@verify.test`, role: 'member' },
  ]);
  const aliceCookie = await sessionCookie(alice);
  const bobCookie = await sessionCookie(bob);
  const aliceKey = newKey(alice);

  console.log('adding a passkey needs a fresh step-up');
  const noSudo = await post('/api/auth/passkey/register/options', [aliceCookie]);
  check('register options without sudo → 401 sudo required', noSudo.status === 401 && noSudo.body.error === 'sudo required', noSudo);
  await sudo(alice, true);
  const opts = await post('/api/auth/passkey/register/options', [aliceCookie]);
  check('with sudo, options ask for user verification', opts.status === 200 && (opts.body.authenticatorSelection as { userVerification?: string })?.userVerification === 'required', opts.body);
  await sudo(alice, false);
  const lapsed = await post('/api/auth/passkey/register/verify', [aliceCookie, opts.ceremony], { response: attest(aliceKey, opts.body.challenge as string, UP | UV) });
  check('register verify after the grant lapses → 401', lapsed.status === 401, lapsed);

  console.log('user verification is required');
  await sudo(alice, true);
  const touchOnly = await register(alice, aliceCookie, newKey(alice), UP);
  check('registering a touch-only (no UV) credential is refused', touchOnly.status === 400, touchOnly);
  const good = await register(alice, aliceCookie, aliceKey, UP | UV);
  check('registering with UV succeeds', good.status === 200, good);

  const login1 = await post('/api/auth/passkey/login/options', []);
  check('login options ask for user verification', login1.body.userVerification === 'required', login1.body);
  const noUv = await post('/api/auth/passkey/login/verify', [login1.ceremony], { response: assertion(aliceKey, login1.body.challenge as string, UP) });
  check('login with a bare touch (no UV) → 401', noUv.status === 401, noUv);

  console.log('challenges are single-use and bound to their ceremony');
  const login2 = await post('/api/auth/passkey/login/options', []);
  const signed = assertion(aliceKey, login2.body.challenge as string, UP | UV);
  const ok = await post('/api/auth/passkey/login/verify', [login2.ceremony], { response: signed });
  check('login with UV succeeds', ok.status === 200 && (ok.body.user as { id?: string })?.id === alice, ok);
  const replay = await post('/api/auth/passkey/login/verify', [login2.ceremony], { response: signed });
  check('replaying the same cookie + response → refused (counter is 0, so only the store stops it)', replay.status === 400, replay);

  const login3 = await post('/api/auth/passkey/login/options', []);
  const sudoReplay = await post('/api/auth/sudo/passkey/verify', [aliceCookie, login3.ceremony], { response: assertion(aliceKey, login3.body.challenge as string, UP | UV) });
  check('a login challenge cannot be spent at sudo', sudoReplay.status === 400, sudoReplay);

  await sudo(alice, false);
  const so = await post('/api/auth/sudo/passkey/options', [aliceCookie]);
  check('sudo options ask for user verification', so.body.userVerification === 'required', so.body);
  const bobSteals = await post('/api/auth/sudo/passkey/verify', [bobCookie, so.ceremony], { response: assertion(aliceKey, so.body.challenge as string, UP | UV) });
  check("another user's sudo challenge is refused", bobSteals.status !== 200, bobSteals);
  const so2 = await post('/api/auth/sudo/passkey/options', [aliceCookie]);
  const sudoOk = await post('/api/auth/sudo/passkey/verify', [aliceCookie, so2.ceremony], { response: assertion(aliceKey, so2.body.challenge as string, UP | UV) });
  check('sudo with the right passkey + UV succeeds', sudoOk.status === 200, sudoOk);
  const so3 = await post('/api/auth/sudo/passkey/options', [aliceCookie]);
  const sudoNoUv = await post('/api/auth/sudo/passkey/verify', [aliceCookie, so3.ceremony], { response: assertion(aliceKey, so3.body.challenge as string, UP) });
  check('sudo with a bare touch → 401', sudoNoUv.status === 401, sudoNoUv);

  console.log('a password reset removes every passkey');
  const token = nanoid(32);
  await db.insert(schema.passwordResetTokens).values({ token, userId: alice, expiresAt: new Date(Date.now() + 60_000) });
  const reset = await post('/api/auth/reset', [], { token, password: `verify-${nanoid()}` });
  check('reset reports the passkeys it removed', reset.status === 200 && reset.body.passkeysRemoved === 1, reset);
  const left = await db.select().from(schema.webauthnCredentials).where(eq(schema.webauthnCredentials.userId, alice));
  check('no passkeys remain', left.length === 0, left.length);
  const login4 = await post('/api/auth/passkey/login/options', []);
  const after = await post('/api/auth/passkey/login/verify', [login4.ceremony], { response: assertion(aliceKey, login4.body.challenge as string, UP | UV) });
  check('the old passkey no longer signs in', after.status === 401, after);

  console.log('an SSO-only login can start with the grant');
  const sid = await createSession(bob, { sudo: true });
  const row = (await db.select({ sudoAt: schema.sessions.sudoAt }).from(schema.sessions).where(eq(schema.sessions.id, sid)))[0];
  check('createSession({ sudo: true }) sets sudo_at', !!row?.sudoAt);
} finally {
  await cleanup();
  await app.close();
  await pool.end();
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall passkey checks passed');
process.exit(failures ? 1 : 0);
