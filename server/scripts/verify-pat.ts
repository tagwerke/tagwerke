/* eslint-disable @typescript-eslint/no-explicit-any -- these scripts probe untyped JSON responses */
// End-to-end check of personal access tokens (PAT_PLAN.md): bearer auth, deny-by-default, board
// reach, scopes, token management, and the audit stamp. Runs against the dev DB in throwaway
// users and boards that it cleans up.
//
//   npm run verify:pat

import 'dotenv/config';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { and, eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { isDeepStrictEqual } from 'node:util';

process.env.SESSION_SECRET ??= 'verify-pat-secret-not-used-in-production';

const { db, pool, schema } = await import('../db/client.ts');
const { newToken } = await import('../auth/agent.ts');
const { PAT_PREFIX } = await import('../auth/pat.ts');
const { createSession, SESSION_COOKIE } = await import('../auth/session.ts');
const { registerAuditHook } = await import('../lib/audit.ts');
const { stateRoutes } = await import('../routes/state.ts');
const { tabRoutes } = await import('../routes/tabs.ts');
const { taskRoutes } = await import('../routes/tasks.ts');
const { sprintRoutes } = await import('../routes/sprints.ts');
const { commentRoutes } = await import('../routes/comments.ts');
const { memberRoutes } = await import('../routes/members.ts');
const { historyRoutes } = await import('../routes/history.ts');
const { notificationRoutes } = await import('../routes/notifications.ts');
const { documentRoutes } = await import('../routes/documents.ts');
const { encodeCursor } = await import('../lib/cursor.ts');
const { tokenRoutes } = await import('../routes/tokens.ts');
const { secretRoutes } = await import('../routes/secrets.ts');
const { accountSudoRoutes } = await import('../routes/sudo.ts');
const { adminRoutes } = await import('../routes/admin.ts');
const { authRoutes } = await import('../auth/routes.ts');
const { seedBoardStates } = await import('../lib/boardStates.ts');
const { skillRoutes } = await import('../routes/skill.ts');

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.error(`  FAIL ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

// owner: the token owner. other: a second person (comment author, and the owner of a board the
// owner is not on). gone: an owner who gets deactivated.
const [owner, other, gone, boardA, boardB, boardC, boardX, project, taskA, taskB, taskC, sprintA] = Array.from({ length: 12 }, () => nanoid());
const created: string[] = []; // boards made through the API during the run

const mint = async (userId: string, o: Partial<typeof schema.personalAccessTokens.$inferInsert> = {}) => {
  const t = newToken(PAT_PREFIX);
  await db.insert(schema.personalAccessTokens).values({
    id: nanoid(), userId, label: 'verify', tokenHash: t.hash, scopes: ['tasks', 'comments', 'boards'],
    allBoards: false, tabIds: [boardA], expiresAt: new Date(Date.now() + 86_400_000), ...o,
  });
  return t.token;
};

async function seed(): Promise<void> {
  await db.insert(schema.users).values([
    { id: owner, email: `owner-${owner}@verify.test`, role: 'member' },
    { id: other, email: `other-${other}@verify.test`, role: 'member' },
    { id: gone, email: `gone-${gone}@verify.test`, role: 'member' },
  ]);
  await db.insert(schema.projects).values({ id: project, userId: owner, name: 'verify', color: '#888888', position: 0 });
  await db.insert(schema.tabs).values([
    { id: boardA, name: 'verify-pat A', type: 'normal', createdBy: owner },
    { id: boardB, name: 'verify-pat B', type: 'normal', createdBy: owner },
    { id: boardC, name: 'verify-pat C (viewer)', type: 'normal', createdBy: other },
    { id: boardX, name: 'verify-pat X (not mine)', type: 'normal', createdBy: other },
  ]);
  for (const b of [boardA, boardB, boardC, boardX]) await seedBoardStates(db, b);
  await db.insert(schema.boardMembers).values([
    { tabId: boardA, userId: owner, role: 'admin', categoryId: project, position: 0 },
    { tabId: boardA, userId: other, role: 'editor' },
    { tabId: boardB, userId: owner, role: 'admin', categoryId: project, position: 1 },
    { tabId: boardC, userId: owner, role: 'viewer', categoryId: project, position: 2 },
    { tabId: boardC, userId: other, role: 'admin' },
    { tabId: boardX, userId: other, role: 'admin' },
  ]);
  await db.insert(schema.sprints).values({ id: sprintA, tabId: boardA, label: 'verify sprint', startsAt: '2026-01-05', endsAt: '2026-01-11', isCurrent: true });
  await db.insert(schema.tasks).values([
    { id: taskA, homeTabId: boardA, text: 'Task on A', status: 'todo', createdBy: owner, rank: 'a0' },
    { id: taskB, homeTabId: boardB, text: 'Task on B', status: 'todo', createdBy: owner, rank: 'a0' },
    { id: taskC, homeTabId: boardC, text: 'Task on C', status: 'todo', createdBy: other, rank: 'a0' },
  ]);
}

async function cleanup(): Promise<void> {
  const users = [owner, other, gone];
  await db.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, users));
  await db.delete(schema.notifications).where(inArray(schema.notifications.userId, users));
  await db.delete(schema.tabs).where(inArray(schema.tabs.id, [boardA, boardB, boardC, boardX, ...created])); // cascades tasks, comments, members
  await db.delete(schema.users).where(inArray(schema.users.id, users)); // cascades tokens, sessions
  await db.delete(schema.projects).where(eq(schema.projects.id, project));
}

const app = Fastify();
await app.register(cookie, { secret: process.env.SESSION_SECRET! });
registerAuditHook(app);
for (const r of [authRoutes, stateRoutes, tabRoutes, taskRoutes, sprintRoutes, commentRoutes, memberRoutes, historyRoutes, notificationRoutes, documentRoutes, tokenRoutes, secretRoutes, accountSudoRoutes, adminRoutes, skillRoutes]) {
  await app.register(r);
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const call = (method: string, url: string, token?: string, payload?: object, cookies?: Record<string, string>) =>
  app.inject({ method: method as 'GET', url, headers: token ? bearer(token) : {}, ...(cookies ? { cookies } : {}), ...(payload ? { payload } : {}) });
const code = async (p: ReturnType<typeof call>) => (await p).statusCode;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  await seed();
  const sid = await createSession(owner);
  const ownerCookie = { [SESSION_COOKIE]: app.signCookie(sid) };
  const otherCookie = { [SESSION_COOKIE]: app.signCookie(await createSession(other)) };

  const tokA = await mint(owner); // all write scopes, board A only
  const tokAll = await mint(owner, { allBoards: true, tabIds: [] });
  const tokRead = await mint(owner, { scopes: [] });
  const tokTasks = await mint(owner, { scopes: ['tasks'] });
  const tokComments = await mint(owner, { scopes: ['comments'] });
  const tokBoards = await mint(owner, { scopes: ['boards'], tabIds: [boardA, boardB] });

  console.log('authentication');
  check('no token -> 401', (await code(call('GET', '/api/state'))) === 401);
  check('garbage pat token -> 401', (await code(call('GET', '/api/state', `${PAT_PREFIX}nope`))) === 401);
  const expired = await mint(owner, { expiresAt: new Date(Date.now() - 1000) });
  check('expired token -> 401', (await code(call('GET', '/api/state', expired))) === 401);
  const revoked = await mint(owner, { revokedAt: new Date() });
  check('revoked token -> 401', (await code(call('GET', '/api/state', revoked))) === 401);
  const goneTok = await mint(gone);
  check('live token works before the owner is deactivated', (await code(call('GET', '/api/state', goneTok))) === 200);
  await db.update(schema.users).set({ deactivatedAt: new Date() }).where(eq(schema.users.id, gone));
  check('deactivated owner -> 401', (await code(call('GET', '/api/state', goneTok))) === 401);
  check('a bad token is not rescued by a valid cookie', (await code(call('GET', '/api/state', `${PAT_PREFIX}nope`, undefined, ownerCookie))) === 401);
  const asOwner = (await call('GET', '/api/state', tokA, undefined, otherCookie)).json() as any;
  check("a bearer wins over the cookie: acts as the token's owner, not the cookie's", Object.keys(asOwner.tabs ?? {}).includes(boardA) && !Object.keys(asOwner.tabs).includes(boardX));
  check('token last-used is stamped', await (async () => {
    await sleep(150);
    const r = (await db.select().from(schema.personalAccessTokens).where(eq(schema.personalAccessTokens.userId, owner)).limit(50)).find((t) => t.lastUsedAt);
    return !!r;
  })());

  console.log('deny by default (every scope ticked, every board)');
  check('GET /api/tokens -> 403', (await code(call('GET', '/api/tokens', tokAll))) === 403);
  check('POST /api/tokens -> 403', (await code(call('POST', '/api/tokens', tokAll, { label: 'x', scopes: [], allBoards: true, boardIds: [], days: 30 }))) === 403);
  check('DELETE /api/tokens/:id -> 403', (await code(call('DELETE', '/api/tokens/whatever', tokAll))) === 403);
  check('secrets list -> 403', (await code(call('GET', `/api/boards/${boardA}/secrets`, tokAll))) === 403);
  check('sudo grant -> 403', (await code(call('POST', '/api/auth/sudo', tokAll, { password: 'x' }))) === 403);
  check('sudo probe -> 403', (await code(call('GET', '/api/auth/sudo', tokAll))) === 403);
  check('TOTP enroll -> 403', (await code(call('POST', '/api/auth/totp/enroll', tokAll))) === 403);
  check('admin routes are cookie-only -> 401', (await code(call('GET', '/api/admin/users', tokAll))) === 401);
  check('add a member -> 403 (not opted in)', (await code(call('POST', `/api/tabs/${boardA}/members`, tokAll, { email: 'x@y.test', role: 'viewer' }))) === 403);
  check('delete a board -> 403', (await code(call('DELETE', `/api/tabs/${boardB}`, tokAll))) === 403);
  check('bulk delete-orphans -> 403', (await code(call('POST', '/api/tasks/delete-orphans', tokAll, { homeTabId: boardA, keepIds: [] }))) === 403);
  check('reorder boards -> 403', (await code(call('POST', '/api/tabs/reorder', tokAll, { order: [boardA] }))) === 403);
  check('delete a sprint -> 403', (await code(call('DELETE', '/api/sprints/whatever', tokAll))) === 403);

  console.log('board reach');
  check('ticked board -> 200', (await code(call('GET', `/api/tabs/${boardA}/sprints`, tokA))) === 200);
  check('unticked board (mine) -> 404', (await code(call('GET', `/api/tabs/${boardB}/sprints`, tokA))) === 404);
  check("a board I am not on -> 404", (await code(call('GET', `/api/tabs/${boardX}/sprints`, tokAll))) === 404);
  const putOnB = await call('PUT', `/api/tasks/${nanoid()}`, tokA, { homeTabId: boardB, text: 'sneak' });
  check('PUT a new task on an unticked board -> 404', putOnB.statusCode === 404, putOnB.statusCode);
  const rehome = await call('PUT', `/api/tasks/${taskB}`, tokA, { homeTabId: boardA, text: 'pulled in' });
  check('PUT re-homing a task from an unticked board -> 404', rehome.statusCode === 404, rehome.statusCode);
  const stillB = (await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskB)))[0];
  check('...and the task did not move', stillB?.homeTabId === boardB && stillB.text === 'Task on B');
  check('move to an unticked board -> 404', (await code(call('POST', `/api/tasks/${taskA}/move`, tokA, { toTabId: boardB }))) === 404);
  check('PATCH a task on an unticked board -> 404', (await code(call('PATCH', `/api/tasks/${taskB}`, tokA, { text: 'x' }))) === 404);
  check('PATCH an unticked board -> 404', (await code(call('PATCH', `/api/tabs/${boardB}`, tokA, { name: 'x' }))) === 404);
  check('comment on a task of an unticked board -> 404', (await code(call('POST', `/api/tasks/${taskB}/comments`, tokA, { id: nanoid(), body: 'x' }))) === 404);
  const stateA = (await call('GET', '/api/state', tokA)).json() as any;
  check('/api/state returns only the ticked board', JSON.stringify(Object.keys(stateA.tabs)) === JSON.stringify([boardA]) && stateA.tabOrder.length === 1);
  check('...with only its tasks, members and sprints', Object.values(stateA.tasks).every((t: any) => t.homeTabId === boardA) && Object.keys(stateA.membersByBoard).every((k) => k === boardA) && Object.keys(stateA.sprintsByBoard).every((k) => k === boardA));
  check('...and the owner’s categories (needed to create a board)', Object.keys(stateA.projects).includes(project));
  const stateAll = (await call('GET', '/api/state', tokAll)).json() as any;
  check('allBoards sees every board I am on, and none I am not', [boardA, boardB, boardC].every((b) => b in stateAll.tabs) && !(boardX in stateAll.tabs));

  const newBoard = nanoid();
  created.push(newBoard);
  const make = await call('POST', '/api/tabs', tokA, { id: newBoard, projectId: project, name: 'made by token', position: 9 });
  check('POST /api/tabs through the token -> 201', make.statusCode === 201, make.body);
  check('...the new board joins the token’s list and is reachable', (await code(call('GET', `/api/tabs/${newBoard}/sprints`, tokA))) === 200);
  const later = nanoid();
  created.push(later);
  await call('POST', '/api/tabs', undefined, { id: later, projectId: project, name: 'made later', position: 10 }, ownerCookie);
  check('allBoards reaches a board created after the token', (await code(call('GET', `/api/tabs/${later}/sprints`, tokAll))) === 200);
  check('a fixed list does not', (await code(call('GET', `/api/tabs/${later}/sprints`, tokBoards))) === 404);
  check('the owner’s live role still applies: editor write on a board I only view -> 403', (await code(call('PUT', `/api/tasks/${taskC}`, tokAll, { homeTabId: boardC, text: 'x' }))) === 403);
  check('...but reading it works', (await code(call('GET', `/api/tabs/${boardC}/sprints`, tokAll))) === 200);

  console.log('settings');
  check('a settings patch through a token -> 403', (await code(call('PATCH', `/api/tabs/${boardA}`, tokA, { settings: { restrictDelete: 'admin' } }))) === 403);
  check('a rename through a token -> 200', (await code(call('PATCH', `/api/tabs/${boardA}`, tokA, { name: 'verify-pat A renamed' }))) === 200);
  check('the same settings patch from the owner’s session -> 200', (await code(call('PATCH', `/api/tabs/${boardA}`, undefined, { settings: { restrictDelete: 'admin' } }, ownerCookie))) === 200);
  await call('PATCH', `/api/tabs/${boardA}`, undefined, { settings: { restrictDelete: null } }, ownerCookie);

  console.log('scopes');
  const sprintId = sprintA;
  check('read-only token reads', (await code(call('GET', '/api/state', tokRead))) === 200 && (await code(call('GET', `/api/tabs/${boardA}/members`, tokRead))) === 200);
  check('read-only token cannot write a task -> 403', (await code(call('PATCH', `/api/tasks/${taskA}`, tokRead, { text: 'x' }))) === 403);
  check('read-only token cannot comment -> 403', (await code(call('POST', `/api/tasks/${taskA}/comments`, tokRead, { id: nanoid(), body: 'x' }))) === 403);
  check('read-only token cannot rename a board -> 403', (await code(call('PATCH', `/api/tabs/${boardA}`, tokRead, { name: 'x' }))) === 403);
  check('tasks scope: edit a task -> 200', (await code(call('PATCH', `/api/tasks/${taskA}`, tokTasks, { text: 'edited by token', status: 'in_review' }))) === 200);
  check('tasks scope: create a task -> 200', (await code(call('PUT', `/api/tasks/${nanoid()}`, tokTasks, { homeTabId: boardA, text: 'new via token' }))) === 200);
  check('tasks scope: assign a sprint -> 200', (await code(call('PATCH', `/api/tasks/${taskA}`, tokTasks, { sprintId }))) === 200);
  check('tasks scope: status is just a status (in_review -> done) -> 200', (await code(call('PATCH', `/api/tasks/${taskA}`, tokTasks, { status: 'done' }))) === 200);
  check('tasks scope: cannot comment -> 403', (await code(call('POST', `/api/tasks/${taskA}/comments`, tokTasks, { id: nanoid(), body: 'x' }))) === 403);
  check('tasks scope: cannot rename a board -> 403', (await code(call('PATCH', `/api/tabs/${boardA}`, tokTasks, { name: 'x' }))) === 403);
  const cid = nanoid();
  check('comments scope: comment -> 200', (await code(call('POST', `/api/tasks/${taskA}/comments`, tokComments, { id: cid, body: 'from a token' }))) === 200);
  const viaRow = (await db.select().from(schema.taskComments).where(eq(schema.taskComments.id, cid)))[0];
  check('a comment through a token records the token name', viaRow?.viaLabel === 'verify');
  check('...and the comment payload carries it as `via`', ((await call('GET', `/api/tasks/${taskA}/comments`, tokComments)).json() as any).comments.some((c: any) => c.id === cid && c.via === 'verify'));
  check('comments scope: edit own comment -> 200', (await code(call('PATCH', `/api/comments/${cid}`, tokComments, { body: 'edited' }))) === 200);
  check('comments scope: read the thread -> 200', (await code(call('GET', `/api/tasks/${taskA}/comments`, tokComments))) === 200);
  check('comments scope: cannot edit a task -> 403', (await code(call('PATCH', `/api/tasks/${taskA}`, tokComments, { text: 'x' }))) === 403);
  check('boards scope: rename a sprint -> 200', (await code(call('PATCH', `/api/sprints/${sprintId}`, tokBoards, { label: 'renamed' }))) === 200);
  check('boards scope: cannot edit a task -> 403', (await code(call('PATCH', `/api/tasks/${taskA}`, tokBoards, { text: 'x' }))) === 403);
  check('tasks scope: delete + restore -> 200', (await code(call('DELETE', `/api/tasks/${taskA}`, tokTasks))) === 200 && (await code(call('POST', `/api/tasks/${taskA}/restore`, tokTasks))) === 200);
  check('read: the trash list -> 200', (await code(call('GET', `/api/tabs/${boardA}/trash`, tokRead))) === 200);

  console.log('comment delete is author-only');
  const othersComment = nanoid();
  await db.insert(schema.taskComments).values({ id: othersComment, taskId: taskA, tabId: boardA, authorId: other, body: 'theirs', lastBody: 'theirs', mentions: [] });
  check("a token cannot delete someone else's comment -> 403", (await code(call('DELETE', `/api/comments/${othersComment}`, tokComments))) === 403);
  check("...and neither can the owner's board-admin session -> 403", (await code(call('DELETE', `/api/comments/${othersComment}`, undefined, undefined, ownerCookie))) === 403);
  check('a token can delete its own comment -> 200', (await code(call('DELETE', `/api/comments/${cid}`, tokComments))) === 200);
  check('the author can delete theirs -> 200', (await code(call('DELETE', `/api/comments/${othersComment}`, undefined, undefined, otherCookie))) === 200);

  console.log('audit stamp');
  await sleep(300);
  const rows = await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.actorId, owner)));
  const via = (a: string) => rows.some((r) => r.action === a && (r.payload as any)?.via === 'pat' && typeof (r.payload as any)?.tokenId === 'string');
  check('an edit through a token is stamped via=pat', via('PATCH /api/tasks/:id'));
  check('a create through a token is stamped via=pat', via('PUT /api/tasks/:id'));
  check('a comment through a token is stamped via=pat', via('comment_create'));
  check('a delete through a token is stamped via=pat', via('DELETE /api/tasks/:id'));
  const settingsRows = rows.filter((r) => r.action === 'board_settings_change');
  check('a session write is not stamped', settingsRows.length > 0 && settingsRows.every((r) => !(r.payload as any)?.via));

  console.log('token management');
  const body = { label: 'my agent', scopes: ['tasks', 'comments'], allBoards: false, boardIds: [boardA], days: 90 };
  check('create without a step-up -> 401 sudo required', (await call('POST', '/api/tokens', undefined, body, ownerCookie)).json().error === 'sudo required');
  await db.update(schema.sessions).set({ sudoAt: new Date() }).where(eq(schema.sessions.id, sid));
  check('create with an unknown board -> 400', (await code(call('POST', '/api/tokens', undefined, { ...body, boardIds: [boardX] }, ownerCookie))) === 400);
  check('create with a board I am not on, among others -> 400', (await code(call('POST', '/api/tokens', undefined, { ...body, boardIds: [boardA, boardX] }, ownerCookie))) === 400);
  check('create with no expiry -> 400', (await code(call('POST', '/api/tokens', undefined, { ...body, days: undefined }, ownerCookie))) === 400);
  check('create with an arbitrary expiry -> 400', (await code(call('POST', '/api/tokens', undefined, { ...body, days: 9999 }, ownerCookie))) === 400);
  check('create with an unknown scope -> 400', (await code(call('POST', '/api/tokens', undefined, { ...body, scopes: ['approve'] }, ownerCookie))) === 400);
  const made = await call('POST', '/api/tokens', undefined, body, ownerCookie);
  const mj = made.json() as any;
  check('create with a step-up -> 201 and the secret once', made.statusCode === 201 && typeof mj.token === 'string' && mj.token.startsWith(PAT_PREFIX), made.body);
  const stored = (await db.select().from(schema.personalAccessTokens).where(eq(schema.personalAccessTokens.id, mj.id)))[0];
  check('only a hash is stored', !!stored && stored.tokenHash !== mj.token && !JSON.stringify(stored).includes(mj.token));
  check('the new token works', (await code(call('GET', '/api/state', mj.token))) === 200);
  const list = (await call('GET', '/api/tokens', undefined, undefined, ownerCookie)).json() as any;
  check('GET /api/tokens lists it without a hash or secret', list.tokens.some((t: any) => t.id === mj.id) && !JSON.stringify(list).includes('tokenHash') && !JSON.stringify(list).includes(mj.token));
  await sleep(300);
  const note = (await db.select().from(schema.notifications).where(eq(schema.notifications.userId, owner))).find((n) => n.type === 'token_created');
  check('the owner is notified, without the secret', !!note && note.body === 'my agent' && !JSON.stringify(note).includes(mj.token));
  check("another user cannot revoke it -> 404", (await code(call('DELETE', `/api/tokens/${mj.id}`, undefined, undefined, otherCookie))) === 404);
  check('revoke needs no step-up -> 200', (await (async () => {
    await db.update(schema.sessions).set({ sudoAt: null }).where(eq(schema.sessions.id, sid));
    return code(call('DELETE', `/api/tokens/${mj.id}`, undefined, undefined, ownerCookie));
  })()) === 200);
  check('a revoked token -> 401', (await code(call('GET', '/api/state', mj.token))) === 401);

  console.log('notifications feed (read only, AGENT_COMMENTS_PLAN.md)');
  const NOTE = '/api/notifications';
  await db.delete(schema.notifications).where(eq(schema.notifications.userId, owner));
  const T0 = new Date('2026-01-01T00:00:00.000Z');
  const T1 = new Date('2026-01-01T00:00:01.000Z');
  const note1 = (id: string, tabId: string | null, createdAt: Date, type = 'comment_added') => ({ id, userId: owner, type, title: id, body: null, tabId, createdAt });
  await db.insert(schema.notifications).values([
    note1('n-a1', boardA, T0), note1('n-b1', boardB, T0), note1('n-x1', boardX, T0), note1('n-acct', null, T0, 'token_created'),
    // three rows in the same millisecond: the id is the only thing that orders them
    note1('n-s1', boardA, T1), note1('n-s2', boardA, T1), note1('n-s3', boardA, T1),
  ]);
  const ids = (r: any) => (r.notifications as any[]).map((x) => x.id);
  const feed = async (url: string, token?: string, cookies?: Record<string, string>) => (await call('GET', url, token, undefined, cookies)).json() as any;

  const asA = await feed(NOTE, tokA);
  check('a token reads the feed -> 200', (await code(call('GET', NOTE, tokA))) === 200 && (await code(call('GET', NOTE, tokRead))) === 200);
  check('...only rows on boards it reaches', JSON.stringify(ids(asA).sort()) === JSON.stringify(['n-a1', 'n-s1', 'n-s2', 'n-s3']), ids(asA));
  check('a token with no boards ticked sees nothing', ids(await feed(NOTE, await mint(owner, { tabIds: [] }))).length === 0);
  check('allBoards adds the owner’s other boards, still not one they are not on', JSON.stringify(ids(await feed(NOTE, tokAll)).sort()) === JSON.stringify(['n-a1', 'n-b1', 'n-s1', 'n-s2', 'n-s3']));
  check('an account-level row (null tabId) is never shown to a token', !ids(await feed(NOTE, tokAll)).includes('n-acct'));
  const asCookie = await feed(NOTE, undefined, ownerCookie);
  check('the cookie session still sees every row, account rows included', ids(asCookie).length === 7 && ids(asCookie).includes('n-acct') && ids(asCookie).includes('n-x1'));
  check('a first page says more: false (nothing newer than latest), not a missing key', asA.more === false && asCookie.more === false);
  check('unread counts only reachable rows for a token', asA.unread === 4 && asCookie.unread === 7, [asA.unread, asCookie.unread]);
  check('the cookie response keeps its shape and gains `latest` and `more`', JSON.stringify(Object.keys(asCookie).sort()) === JSON.stringify(['latest', 'more', 'nextCursor', 'notifications', 'unread']) && asCookie.latest === encodeCursor(T1, 'n-s3') && asCookie.nextCursor === null && ids(asCookie)[0] === 'n-s3');

  const notOffered = async (method: string, url: string) => {
    const r = await call(method, url, tokAll, method === 'POST' ? { endpoint: 'x', keys: { p256dh: 'x', auth: 'x' } } : undefined);
    return r.statusCode === 403 && (r.json() as any).error === 'not available to tokens';
  };
  check('mark one read -> 403', await notOffered('POST', `${NOTE}/n-a1/read`));
  check('read-all -> 403', await notOffered('POST', `${NOTE}/read-all`));
  check('clear the feed -> 403', await notOffered('DELETE', NOTE));
  check('subscribe -> 403', await notOffered('POST', `${NOTE}/subscribe`));
  check('push test -> 403', await notOffered('POST', `${NOTE}/test`));
  check('vapid key -> 403', await notOffered('GET', `${NOTE}/vapid-key`));
  const stillUnread = await db.select().from(schema.notifications).where(eq(schema.notifications.userId, owner));
  check('reading through a token marked nothing read, and deleted nothing', stillUnread.length === 7 && stillUnread.every((r) => !r.readAt));

  const afterA0 = encodeCursor(T0, 'n-a1');
  const p1 = await feed(`${NOTE}?after=${afterA0}&limit=2`, tokA);
  check('after: only newer rows, oldest first, a page boundary inside one millisecond', JSON.stringify(ids(p1)) === JSON.stringify(['n-s1', 'n-s2']) && p1.more === true && p1.latest === encodeCursor(T1, 'n-s2'), p1);
  const p2 = await feed(`${NOTE}?after=${p1.latest}&limit=2`, tokA);
  check('...the next page has the third row exactly once, more is false', JSON.stringify(ids(p2)) === JSON.stringify(['n-s3']) && p2.more === false && p2.latest === encodeCursor(T1, 'n-s3'), p2);
  const p3 = await feed(`${NOTE}?after=${p2.latest}&limit=2`, tokA);
  check('...and nothing is new after that: empty, cursor unchanged', ids(p3).length === 0 && p3.more === false && p3.latest === p2.latest);
  const bad = await feed(`${NOTE}?after=not-a-cursor`, tokA);
  check('a garbage cursor is an empty page, not a restart from the top', ids(bad).length === 0 && bad.more === false);
  const fresh = await feed(`${NOTE}?after=${encodeCursor(new Date(0), 'a')}`, tokA);
  check('an old cursor returns everything reachable, oldest first', JSON.stringify(ids(fresh)) === JSON.stringify(['n-a1', 'n-s1', 'n-s2', 'n-s3']));
  check('after also works for a cookie session', ids(await feed(`${NOTE}?after=${afterA0}&limit=100`, undefined, ownerCookie)).includes('n-acct'));

  const viaBoards = await feed(NOTE, tokBoards);
  check('a ticked board the owner is on is visible', ids(viaBoards).includes('n-b1'));
  await db.delete(schema.boardMembers).where(and(eq(schema.boardMembers.tabId, boardB), eq(schema.boardMembers.userId, owner)));
  const afterLeave = await feed(NOTE, tokBoards);
  check('...and is gone once the owner leaves that board, though it is still ticked', !ids(afterLeave).includes('n-b1') && ids(afterLeave).includes('n-a1'));
  check('...while the owner’s own session keeps its history',ids(await feed(NOTE, undefined, ownerCookie)).includes('n-b1'));

  console.log('documents (read only)');
  const [docA, docTask, docGone, docX] = Array.from({ length: 4 }, () => nanoid());
  const docRow = (id: string, tabId: string, o: Partial<typeof schema.documents.$inferInsert> = {}) => ({
    id, tabId, storageKey: `verify/${id}`, filename: `${id}.txt`, mime: 'text/plain; charset=utf-8', size: 11,
    textStatus: 'ok', textContent: 'hello world', uploadedBy: owner, ...o,
  });
  await db.insert(schema.documents).values([
    docRow(docA, boardA),
    docRow(docTask, boardA, { taskId: taskA }),
    docRow(docGone, boardA, { deletedAt: new Date() }),
    docRow(docX, boardX),
  ]);
  const DOCS = `/api/boards/${boardA}/documents`;
  const listed = (await call('GET', DOCS, tokRead)).json() as any;
  check('a read-only token lists its board’s documents', JSON.stringify((listed.documents ?? []).map((d: any) => d.id).sort()) === JSON.stringify([docA, docTask].sort()), listed);
  check('...a trashed document is not listed', !(listed.documents ?? []).some((d: any) => d.id === docGone));
  const byTask = (await call('GET', `${DOCS}?taskId=${taskA}`, tokRead)).json() as any;
  check('...taskId narrows to one task’s attachments', byTask.documents?.length === 1 && byTask.documents[0].id === docTask);
  const one = (await call('GET', `/api/documents/${docA}?includeText=1`, tokRead)).json() as any;
  check('...reads one document with its extracted text', one.document?.id === docA && one.text === 'hello world', one);
  check('...the content route is open to a token (not 403/404)', ![403, 404].includes(await code(call('GET', `/api/documents/${docA}/content`, tokRead))));
  check('a trashed document is 404 to a token', (await code(call('GET', `/api/documents/${docGone}`, tokRead))) === 404);
  check('a board the token does not reach: list -> 404', (await code(call('GET', `/api/boards/${boardB}/documents`, tokA))) === 404);
  check('a document on a board the owner is not on -> 404', (await code(call('GET', `/api/documents/${docX}?includeText=1`, tokAll))) === 404);
  check('a document on a board the token does not reach -> 404', (await code(call('GET', `/api/documents/${docX}`, tokA))) === 404);
  check('a token cannot delete a document -> 403', (await code(call('DELETE', `/api/documents/${docA}`, tokAll))) === 403);
  check('a token cannot restore a document -> 403', (await code(call('POST', `/api/documents/${docGone}/restore`, tokAll))) === 403);
  check('a token cannot upload -> 403', (await code(call('POST', DOCS, tokAll))) === 403);
  const stillThere = await db.select({ id: schema.documents.id, deletedAt: schema.documents.deletedAt }).from(schema.documents).where(eq(schema.documents.id, docA));
  check('...and the document is untouched', stillThere[0]?.deletedAt === null);

  console.log('agent ergonomics (AGENT_DX_PLAN.md)');
  const me = (await call('GET', '/api/me', tokA)).json() as any;
  check('a: /api/me answers a token with the user it acts as', me.user?.id === owner && me.user.email === `owner-${owner}@verify.test` && me.user.name === `owner-${owner}`, me);
  // tokA also reaches the board it created in "board reach" (patAddBoard).
  check('...and what the token can do', JSON.stringify(me.token?.boards) === JSON.stringify([boardA, newBoard]) && JSON.stringify([...me.token.scopes].sort()) === JSON.stringify(['boards', 'comments', 'tasks']) && me.token.label === 'verify' && !Number.isNaN(Date.parse(me.token.expiresAt)), me.token);
  check('...an all-boards token says "all"', ((await call('GET', '/api/me', tokAll)).json() as any).token?.boards === 'all');
  check('...and never leaks the hash or the secret', !JSON.stringify(me).includes(tokA) && !JSON.stringify(me).includes('tokenHash'));
  check('...a read-only token may ask too', (await code(call('GET', '/api/me', tokRead))) === 200);
  check('...a bad or expired token -> 401', (await code(call('GET', '/api/me', `${PAT_PREFIX}nope`))) === 401 && (await code(call('GET', '/api/me', expired))) === 401);
  const meCookie = (await call('GET', '/api/me', undefined, undefined, ownerCookie)).json() as any;
  check('...a cookie session gets what it always did', JSON.stringify(Object.keys(meCookie)) === JSON.stringify(['user']) && meCookie.user.id === owner, meCookie);

  const ghost = 'no-such-id';
  check('b: PATCH an unknown task -> 404', (await code(call('PATCH', `/api/tasks/${ghost}`, tokAll, { text: 'x' }))) === 404);
  check('...DELETE / move / restore an unknown task -> 404', (await code(call('DELETE', `/api/tasks/${ghost}`, tokAll))) === 404 && (await code(call('POST', `/api/tasks/${ghost}/move`, tokAll, { toTabId: boardA }))) === 404 && (await code(call('POST', `/api/tasks/${ghost}/restore`, tokAll))) === 404);
  check('...its comments and history -> 404', (await code(call('GET', `/api/tasks/${ghost}/comments`, tokAll))) === 404 && (await code(call('GET', `/api/tasks/${ghost}/history`, tokAll))) === 404);
  check('...an unknown comment or sprint -> 404', (await code(call('PATCH', `/api/comments/${ghost}`, tokAll, { body: 'x' }))) === 404 && (await code(call('PATCH', `/api/sprints/${ghost}`, tokAll, { label: 'x' }))) === 404);
  check('...a create with no board named is still 400', (await code(call('POST', '/api/tasks', tokAll, { id: nanoid(), text: 'x' }))) === 400);

  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Plan' }] },
      { type: 'paragraph', content: [
        { type: 'text', text: 'Ship ' },
        { type: 'text', text: 'Friday', marks: [{ type: 'bold' }] },
        { type: 'text', text: ', see ' },
        { type: 'text', text: 'spec', marks: [{ type: 'link', attrs: { href: 'https://example.test/spec' } }] },
        { type: 'text', text: '. Next: ' },
        { type: 'taskMention', attrs: { id: taskA } },
        { type: 'text', text: ' and ' },
        { type: 'taskMention', attrs: { id: taskC } },
      ] },
      { type: 'bulletList', content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] },
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] },
      ] },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }] },
      { type: 'somethingNew', content: [{ type: 'text', text: 'still readable' }] },
    ],
  };
  await db.update(schema.tabs).set({ docJSON: doc }).where(eq(schema.tabs.id, boardA));
  const titleA = (await db.select({ text: schema.tasks.text }).from(schema.tasks).where(eq(schema.tasks.id, taskA)))[0]!.text;
  const md = (await call('GET', `/api/tabs/${boardA}/doc?format=markdown`, tokA)).json() as any;
  const expected = [
    '## Plan',
    `Ship **Friday**, see [spec](https://example.test/spec). Next: [${titleA}](task:${taskA}) and [task](task:${taskC})`,
    '- one\n- two',
    '> quoted',
    'still readable',
  ].join('\n\n') + '\n';
  check('f: Notes as Markdown', md.markdown === expected && typeof md.docVersion === 'number', md.markdown);
  check('...a task on a board the token does not reach shows no title', !md.markdown.includes('Task on C'));
  const mdAll = (await call('GET', `/api/tabs/${boardA}/doc?format=markdown`, tokAll)).json() as any;
  check('...but one it reaches does', mdAll.markdown.includes(`[Task on C](task:${taskC})`), mdAll.markdown);
  // jsonb reorders object keys, so compare structure, not strings.
  check('...without format, the JSON is unchanged', isDeepStrictEqual(((await call('GET', `/api/tabs/${boardA}/doc`, tokA)).json() as any).docJSON, doc));

  const skill = await call('GET', '/api/skill.md');
  check('g: /api/skill.md is public markdown', skill.statusCode === 200 && String(skill.headers['content-type']).startsWith('text/markdown'), skill.statusCode);
  check('...carrying the version /api/me reports', typeof me.skill?.version === 'string' && me.skill.version.length === 12 && skill.body.includes(`Skill version: \`${me.skill.version}\``), me.skill);
  check('...and /api/me points at it', String(me.skill?.url).endsWith('/api/skill.md'));
} finally {
  await cleanup().catch((e) => console.error('cleanup failed', e));
  await app.close();
  await pool.end();
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall pat checks passed');
