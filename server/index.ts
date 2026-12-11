import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { convertRemainingDocs } from './db/notes-split-boot.ts';
import { db, pool, schema } from './db/client.ts';
import { ensureTaskRanks } from './db/ensure-rank.ts';
import { authRoutes } from './auth/routes.ts';
import { oidcRoutes } from './auth/oidc.ts';
import { passkeyRoutes } from './auth/webauthn.ts';
import { stateRoutes } from './routes/state.ts';
import { projectRoutes } from './routes/projects.ts';
import { tabRoutes } from './routes/tabs.ts';
import { boardStateRoutes } from './routes/boardStates.ts';
import { boardFieldRoutes } from './routes/boardFields.ts';
import { taskRoutes } from './routes/tasks.ts';
import { sprintRoutes } from './routes/sprints.ts';
import { importRoutes } from './routes/imports.ts';
import { documentRoutes } from './routes/documents.ts';
import { itemRoutes } from './routes/items.ts';
import { memberRoutes } from './routes/members.ts';
import { eventRoutes } from './routes/events.ts';
import { adminRoutes } from './routes/admin.ts';
import { auditRoutes } from './routes/audit.ts';
import { historyRoutes } from './routes/history.ts';
import { commentRoutes } from './routes/comments.ts';
import { agentRoutes } from './routes/agent.ts';
import { tokenRoutes } from './routes/tokens.ts';
import { sudoRoutes, accountSudoRoutes } from './routes/sudo.ts';
import { secretRoutes, publicSecretRoutes } from './routes/secrets.ts';
import { orgRoutes, ORG_ID } from './routes/org.ts';
import { activityRoutes } from './routes/activity.ts';
import { notificationRoutes } from './routes/notifications.ts';
import { skillRoutes } from './routes/skill.ts';
import { registerAuditHook } from './lib/audit.ts';
import { helmetOptions } from './lib/security.ts';
import { registerWebsocket } from './ws.ts';
import { flushAllYdocRooms } from './realtime/ydoc.ts';
import { startBackupScheduler } from './jobs/backup.ts';
import { startSprintRolloverScheduler } from './jobs/sprints.ts';
import { startSecretLinkSweep } from './jobs/secretLinks.ts';
import { mailStatus, verifyEmailTransport } from './lib/email.ts';
import { blobstore, missingConfig } from './lib/blobstore.ts';
import { vaultStatus } from './lib/vault.ts';
import { trustProxySetting } from './lib/trustProxy.ts';

const PORT = Number(process.env.PORT ?? 5174);
// Bind all interfaces by default so the container is reachable; override with HOST.
const HOST = process.env.HOST ?? '0.0.0.0';
const isProd = process.env.NODE_ENV === 'production';

const secret = process.env.SESSION_SECRET;
if (!secret) throw new Error('SESSION_SECRET is not set.');

// Which hops may set the client IP + protocol via X-Forwarded-* (lib/trustProxy.ts). By default
// only proxies on private networks (Caddy, Traefik/Dokploy in the same compose project), so a client
// cannot pick its own `req.ip` — which every rate limit and the board-secrets network policy rely on.
const trust = trustProxySetting(process.env.TRUST_PROXY);
const app = Fastify({ logger: true, trustProxy: trust.value });
app.log.info(`client addresses: trusting X-Forwarded-For from ${trust.describe}`);
if (trust.value === true) {
  app.log.warn('TRUST_PROXY=true trusts X-Forwarded-For from anyone — safe only if every request passes through a proxy that overwrites it');
}

// Apply pending migrations before serving. Idempotent; safe to run each boot.
try {
  const migrationsFolder = fileURLToPath(new URL('./db/migrations', import.meta.url));
  // Must precede migrate(): 0027 refuses to drop `tasks.position` while any task is unranked, and
  // the whole pending batch applies in one transaction, so this is the only slot an upgrading
  // instance has to fill them in. No-op on a fresh database and after 0027 has run.
  await ensureTaskRanks(app.log);
  await migrate(db, { migrationsFolder });
  // Not a SQL migration — it rewrites Yjs state — but it carries a migration's obligations, and
  // running it HERE is what lets a client that no longer knows `taskItem` deploy safely against a
  // database that still holds some. Idempotent; a no-op scan once everything is converted.
  await convertRemainingDocs(app.log);
  app.log.info('migrations up to date');
} catch (err) {
  app.log.error({ err }, 'migration failed');
  process.exit(1);
}

// Seed the singleton org row (org IS the instance). Idempotent: the fixed PK means a
// second boot is a no-op. Name comes from ORG_NAME, defaulting to 'Workspace'.
await db
  .insert(schema.org)
  .values({ id: ORG_ID, name: process.env.ORG_NAME ?? 'Workspace' })
  .onConflictDoNothing();

// Automatic daily backups — on by default, local-only, opt-out via
// BACKUP_DISABLED=true (see server/jobs/backup.ts + docs/self-hosting.md).
await startBackupScheduler(app.log);
startSprintRolloverScheduler(app.log);
startSecretLinkSweep(app.log);

// Security headers. Registered before everything else so it covers the API, the static bundle and
// the SPA fallback alike. Policy and rationale live in lib/security.ts.
await app.register(helmet, helmetOptions(isProd));

await app.register(cookie, { secret });

// Append-only audit trail over every mutating /api request (coarse for content edits,
// full for structural; security events self-enrich in their handlers). Registered once.
registerAuditHook(app);
// global:false -> only routes that opt in (auth endpoints) are limited, so heavy
// authenticated editing traffic is never throttled.
await app.register(rateLimit, { global: false });

// Liveness/readiness probe for container healthchecks. Unauthenticated, no rate
// limit; verifies the DB is reachable so an unhealthy instance can be restarted.
app.get('/health', async (_req, reply) => {
  try {
    await pool.query('select 1');
    return { ok: true };
  } catch {
    return reply.code(503).send({ ok: false, error: 'database unreachable' });
  }
});

await app.register(authRoutes);
await app.register(oidcRoutes);
await app.register(passkeyRoutes);
await app.register(stateRoutes);
await app.register(projectRoutes);
await app.register(tabRoutes);
await app.register(boardStateRoutes);
await app.register(boardFieldRoutes);
await app.register(taskRoutes);
await app.register(sprintRoutes);
await app.register(importRoutes);
await app.register(documentRoutes);
await app.register(itemRoutes);
await app.register(memberRoutes);
await app.register(eventRoutes);
await app.register(sudoRoutes);
await app.register(accountSudoRoutes);
await app.register(secretRoutes);
await app.register(publicSecretRoutes);
await app.register(adminRoutes);
await app.register(auditRoutes);
await app.register(historyRoutes);
await app.register(commentRoutes);
await app.register(agentRoutes);
await app.register(tokenRoutes);
await app.register(orgRoutes);
await app.register(activityRoutes);
await app.register(notificationRoutes);
await app.register(skillRoutes);

// Realtime socket (live updates). Authenticates off the session cookie registered above;
// must come after @fastify/cookie. Same process/port — no extra container.
await registerWebsocket(app);

// In production the same process serves the built SPA. In dev, Vite serves it.
if (isProd) {
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  if (!existsSync(distDir)) {
    app.log.error(`dist/ not found at ${distDir} — run "npm run build" before starting`);
    process.exit(1);
  }
  await app.register(fastifyStatic, { root: distDir });
  // SPA fallback: any non-API GET that isn't a real file returns index.html.
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api')) {
      // A secret-link page: never indexed, never cached. The SPA renders it; the key is in the
      // fragment, which never reaches this server.
      if (req.url.startsWith('/s/')) reply.header('x-robots-tag', 'noindex, nofollow').header('cache-control', 'no-store');
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not found' });
  });
}

// Graceful shutdown: on a deploy/restart the orchestrator sends SIGTERM (then SIGKILL after a
// grace period). Before we go down we MUST flush open Yjs rooms — their doc edits live only in an
// in-memory, debounced snapshot, and losing them while the task ROWS persist is what orphaned
// tasks from the board. Bounded so a stuck DB can't hold the process past the grace window.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`${signal} received — flushing Yjs rooms before exit`);
  const FLUSH_TIMEOUT_MS = 8000; // stay under the typical 10s container grace period
  try {
    const flushed = await Promise.race([
      flushAllYdocRooms(),
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error('flush timed out')), FLUSH_TIMEOUT_MS)),
    ]);
    app.log.info(`flushed ${flushed} Yjs room(s)`);
  } catch (err) {
    app.log.error({ err }, 'Yjs shutdown flush did not complete cleanly');
  }
  try {
    await app.close();
  } catch (err) {
    app.log.error({ err }, 'app.close failed during shutdown');
  }
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Mail preflight. A password reset that cannot be delivered is invisible until someone is
// locked out and waiting on a link that never comes — so the mail path states its health at
// boot, where a deploy actually shows it. Fire-and-forget: a slow or unreachable relay must
// never delay serving requests.
function reportMailHealth(): void {
  // Documents are opt-in (DOCUMENTS_PLAN D4). Say which keys are missing rather than letting an
// operator discover the 503 from a failed upload.
if (blobstore()) {
  app.log.info(`document storage ready — bucket "${process.env.S3_BUCKET}" at ${process.env.S3_ENDPOINT}`);
} else {
  app.log.info(`document upload is off (set ${missingConfig().join(', ')} to enable) — see .env.example`);
}

// Board secrets are opt-in the same way: no VAULT_KEY, no vault (SECRET_LINKS_PLAN §5).
const vault = vaultStatus();
if (vault.ok) app.log.info(`board secrets ready — VAULT_KEY ${vault.keyId}`);
else app.log.info(`board secrets are off (${vault.detail}) — see .env.example`);

const status = mailStatus();
  if (!status.ok) {
    app.log.warn(`email is NOT configured — /api/auth/forgot will answer 503. ${status.detail}`);
    return;
  }
  void verifyEmailTransport().then((v) => {
    if (!v.ok) app.log.error(`email is configured but UNUSABLE — password resets will fail. ${v.detail}`);
    else if (v.warning) app.log.warn(`email ready — ${v.detail} — BUT: ${v.warning}`);
    else app.log.info(`email ready — ${v.detail}`);
  });
}

try {
  await app.listen({ port: PORT, host: HOST });
  reportMailHealth();
  const { dlog } = await import('./lib/dlog.ts');
  dlog('boot', `server listening on ${HOST}:${PORT} — doc/CRDT trace ACTIVE (NODE_ENV=${process.env.NODE_ENV ?? 'unset'})`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
