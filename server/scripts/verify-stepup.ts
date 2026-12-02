// End-to-end check of step-up ("sudo") and second-factor spending (auth/secondFactor.ts): a TOTP code
// is accepted once — not again for step-up, not again to sign in; a wrong password does not burn the
// code; a backup code raced by concurrent requests is spent exactly once; the step-up rate limit
// counts per user however many addresses the attempts come from; and a passkey step-up needs user
// verification (PIN/biometric), not just a touch. Runs against the dev DB with throwaway users it
// cleans up.
//
//   npm run verify:stepup

import 'dotenv/config';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import * as OTPAuth from 'otpauth';

process.env.SESSION_SECRET ??= 'verify-stepup-secret-not-used-in-production';
process.env.APP_URL = 'http://localhost:5174'; // the WebAuthn RP: rpID localhost, this origin

const { db, pool, schema } = await import('../db/client.ts');
const { accountSudoRoutes } = await import('../routes/sudo.ts');
const { authRoutes } = await import('../auth/routes.ts');
const { createSession, SESSION_COOKIE } = await import('../auth/session.ts');
const { hashPassword } = await import('../auth/password.ts');
const { newSecret, newBackupCodes, hashCodes } = await import('../lib/totp.ts');
const { trustProxySetting } = await import('../lib/trustProxy.ts');

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.error(`  FAIL ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

const PASSWORD = `correct horse ${nanoid()}`;
const [uTotp, uBackup, uLimit, uOther, uKey] = Array.from({ length: 5 }, () => nanoid());
const emailOf = (id: string) => `stepup-${id}@verify.test`;

const app = Fastify({ trustProxy: trustProxySetting(undefined).value });
await app.register(cookie, { secret: process.env.SESSION_SECRET! });
await app.register(rateLimit, { global: false });
await app.register(authRoutes);
await app.register(accountSudoRoutes);

async function cookieFor(userId: string): Promise<string> {
  return `${SESSION_COOKIE}=${app.signCookie(await createSession(userId))}`;
}
const stepUp = async (userId: string, body: object, remoteAddress = '127.0.0.1', session?: string) =>
  app.inject({ method: 'POST', url: '/api/auth/sudo', remoteAddress, payload: body, headers: { cookie: session ?? (await cookieFor(userId)) } });

const secret = newSecret();
const totp = new OTPAuth.TOTP({ issuer: 'do', secret: OTPAuth.Secret.fromBase32(secret) });
const codeAt = (offsetSteps: number) => totp.generate({ timestamp: Date.now() + offsetSteps * 30_000 });

async function cleanup(): Promise<void> {
  await db.delete(schema.users).where(inArray(schema.users.id, [uTotp, uBackup, uLimit, uOther, uKey]));
}

try {
  const pw = await hashPassword(PASSWORD);
  const backupPlain = newBackupCodes(3);
  await db.insert(schema.users).values([
    { id: uTotp, email: emailOf(uTotp), role: 'member', passwordHash: pw, totpSecret: secret, totpEnabled: true },
    { id: uBackup, email: emailOf(uBackup), role: 'member', passwordHash: pw, totpSecret: newSecret(), totpEnabled: true, backupCodes: await hashCodes(backupPlain) },
    { id: uLimit, email: emailOf(uLimit), role: 'member', passwordHash: pw },
    { id: uOther, email: emailOf(uOther), role: 'member', passwordHash: pw },
    { id: uKey, email: emailOf(uKey), role: 'member' }, // SSO-style: no password, passkey only
  ]);

  // ---- TOTP is spent once ---------------------------------------------------
  console.log('TOTP replay');
  const c0 = codeAt(0);
  const first = await stepUp(uTotp, { password: PASSWORD, totp: c0 });
  check('password + current code → step-up granted', first.statusCode === 200, first.body);
  const replay = await stepUp(uTotp, { password: PASSWORD, totp: c0 });
  check('the same code again, on a fresh session → refused', replay.statusCode === 401, replay.body);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: emailOf(uTotp), password: PASSWORD, totp: c0 } });
  check('…and refused for signing in too', login.statusCode === 401 && !login.headers['set-cookie']?.toString().includes(SESSION_COOKIE), login.body);
  const older = await stepUp(uTotp, { password: PASSWORD, totp: codeAt(-1) });
  check('a still-in-window code from an EARLIER step → refused', older.statusCode === 401, older.body);
  const c1 = codeAt(1);
  const wrongPw = await stepUp(uTotp, { password: 'not the password', totp: c1 });
  check('wrong password + valid code → refused', wrongPw.statusCode === 401);
  const [afterWrong] = await db.select({ step: schema.users.totpLastStep }).from(schema.users).where(eq(schema.users.id, uTotp));
  check('…without burning that code', afterWrong.step === totp.counter(), afterWrong);
  const second = await stepUp(uTotp, { password: PASSWORD, totp: c1 });
  check('…which then works with the right password', second.statusCode === 200, second.body);

  // ---- a backup code is spent once, even under a race ------------------------
  console.log('backup code race');
  const racers = await Promise.all(Array.from({ length: 5 }, () => stepUp(uBackup, { password: PASSWORD, totp: backupPlain[0] })));
  const won = racers.filter((r) => r.statusCode === 200).length;
  const lost = racers.filter((r) => r.statusCode === 401).length;
  check('five concurrent step-ups with one backup code → exactly one granted, four refused', won === 1 && lost === 4, racers.map((r) => r.statusCode));
  const [bu] = await db.select({ codes: schema.users.backupCodes }).from(schema.users).where(eq(schema.users.id, uBackup));
  check('…and exactly one code is gone', (bu.codes as string[]).length === 2, (bu.codes as string[]).length);
  const reuse = await stepUp(uBackup, { password: PASSWORD, totp: backupPlain[0] });
  check('the spent backup code no longer works', reuse.statusCode === 401);
  const other = await stepUp(uBackup, { password: PASSWORD, totp: backupPlain[1] });
  check('a different backup code still does', other.statusCode === 200, other.body);

  // ---- rate limit is per user, not per address --------------------------------
  console.log('step-up rate limit');
  const session = await cookieFor(uLimit);
  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) {
    // Each guess from a different internet address, each claiming yet another via X-Forwarded-For.
    const r = await app.inject({
      method: 'POST', url: '/api/auth/sudo', remoteAddress: `198.51.100.${i + 1}`,
      payload: { password: `guess-${i}` }, headers: { cookie: session, 'x-forwarded-for': `203.0.113.${i + 1}` },
    });
    statuses.push(r.statusCode);
  }
  check('ten wrong guesses are answered 401', statuses.every((s) => s === 401), statuses);
  const eleventh = await stepUp(uLimit, { password: PASSWORD }, '192.0.2.200', session);
  check('the 11th attempt is limited, from yet another address, even with the right password', eleventh.statusCode === 429, eleventh.statusCode);
  const fresh = await stepUp(uLimit, { password: PASSWORD }, '192.0.2.201');
  check('…and a new session for the same user does not reset it', fresh.statusCode === 429, fresh.statusCode);
  const bystander = await stepUp(uOther, { password: PASSWORD });
  check('another user is unaffected', bystander.statusCode === 200, bystander.body);

  // ---- passkey step-up requires user verification ------------------------------
  console.log('passkey user verification');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  // COSE_Key {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, Buffer.from([0x22, 0x58, 0x20]), y]);
  const credId = randomBytes(16).toString('base64url');
  await db.insert(schema.webauthnCredentials).values({ id: nanoid(), userId: uKey, credentialId: credId, publicKey: cose.toString('base64url'), counter: 0 });

  let counter = 0;
  async function passkeyStepUp(flags: number): Promise<{ status: number; uv: unknown }> {
    const session = await cookieFor(uKey);
    const opts = await app.inject({ method: 'POST', url: '/api/auth/sudo/passkey/options', headers: { cookie: session } });
    const { challenge, userVerification } = opts.json() as { challenge: string; userVerification: string };
    const chal = opts.cookies.find((c) => c.name === 'do_webauthn');
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: 'http://localhost:5174', crossOrigin: false }));
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(++counter);
    const authData = Buffer.concat([createHash('sha256').update('localhost').digest(), Buffer.from([flags]), ctr]);
    const signature = createSign('sha256').update(Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()])).sign(privateKey);
    const verify = await app.inject({
      method: 'POST', url: '/api/auth/sudo/passkey/verify',
      headers: { cookie: `${session}; do_webauthn=${chal?.value}` },
      payload: {
        response: {
          id: credId, rawId: credId, type: 'public-key', clientExtensionResults: {},
          response: { clientDataJSON: clientDataJSON.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: signature.toString('base64url') },
        },
      },
    });
    return { status: verify.statusCode, uv: userVerification };
  }
  const UP = 0x01;
  const UV = 0x04;
  const touchOnly = await passkeyStepUp(UP);
  check('options ask the authenticator for user verification', touchOnly.uv === 'required', touchOnly.uv);
  check('a touch without PIN/biometric → refused', touchOnly.status === 401, touchOnly.status);
  const verified = await passkeyStepUp(UP | UV);
  check('a touch WITH PIN/biometric → granted', verified.status === 200, verified.status);
} finally {
  await cleanup().catch((e) => console.error('cleanup failed', e));
  await app.close();
  await pool.end();
}

if (failures) {
  console.error(`\n${failures} step-up check(s) failed`);
  process.exit(1);
}
console.log('\nall step-up checks passed');
