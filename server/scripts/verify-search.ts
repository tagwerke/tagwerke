/* eslint-disable @typescript-eslint/no-explicit-any -- these scripts probe untyped JSON responses */
// End-to-end check of agent search (AGENT_SEARCH_PLAN.md): the query parser, scope and token reach,
// every qualifier, keyset pagination under writes, counts, error bodies, one-task fetch, the catalog,
// the board-token routes and the change-feed fix. Runs against the dev DB in throwaway users and
// boards that it cleans up.
//
//   npm run verify:search

import 'dotenv/config';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';

process.env.SESSION_SECRET ??= 'verify-search-secret-not-used-in-production';

const { db, pool, schema } = await import('../db/client.ts');
const { newToken, AGENT_PREFIX } = await import('../auth/agent.ts');
const { PAT_PREFIX } = await import('../auth/pat.ts');
const { stateRoutes } = await import('../routes/state.ts');
const { taskRoutes } = await import('../routes/tasks.ts');
const { commentRoutes } = await import('../routes/comments.ts');
const { agentRoutes } = await import('../routes/agent.ts');
const { seedBoardStates } = await import('../lib/boardStates.ts');
const { planFields } = await import('../lib/boardFields.ts');
const { localDay } = await import('../lib/taskSearch.ts');
const { parseTaskQuery, MAX_QUERY_TOKENS } = await import('../../shared/taskQuery.ts');

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.error(`  FAIL ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

const id = () => nanoid(10);
// People. `dupA`/`dupB` share an email local part, so the name `dup-…` is ambiguous.
const [me, anna, dupA, dupB, stranger, agentUser, bigAgent] = Array.from({ length: 7 }, id);
const dupName = `dup-${id()}`.toLowerCase();
const meName = `kirill-${me}`.toLowerCase();
const annaName = `anna-${anna}`.toLowerCase();
// Boards. A and B are mine; X is the pagination board; N is noise (1,100 tasks); T1/T2 share a name;
// Z is someone else's.
const [A, B, X, N, T1, T2, Z] = Array.from({ length: 7 }, id);
const boardIds = [A, B, X, N, T1, T2, Z];
const [aPrev, aCur, aNext, bPrev, bCur] = Array.from({ length: 5 }, id);
// Tasks on A: t1..t4, a trashed one, and a 5-deep tree r0 → r4. On B: b1, b2. On Z: z1.
const [t1, t2, t3, t4, tTrash, r0, r1, r2, r3, r4, b1, b2, z1] = Array.from({ length: 13 }, () => `t_${id()}`);

async function seed(): Promise<void> {
  await db.insert(schema.users).values([
    { id: me, email: `${meName}@verify.test` },
    { id: anna, email: `${annaName}@verify.test` },
    { id: dupA, email: `${dupName}@a.verify.test` },
    { id: dupB, email: `${dupName}@b.verify.test` },
    { id: stranger, email: `stranger-${stranger}@verify.test` },
    { id: agentUser, email: `agent-${agentUser}@agent.invalid`, kind: 'agent' },
    { id: bigAgent, email: `agent-${bigAgent}@agent.invalid`, kind: 'agent' },
  ]);
  await db.insert(schema.tabs).values([
    { id: A, name: 'Leads Bristol', createdBy: me },
    { id: B, name: 'Ops', createdBy: me },
    { id: X, name: 'Paging', createdBy: me },
    { id: N, name: 'Noise', createdBy: me },
    { id: T1, name: 'Twin', createdBy: me },
    { id: T2, name: 'Twin', createdBy: me },
    { id: Z, name: 'Not mine', createdBy: stranger },
  ]);
  for (const b of boardIds) await seedBoardStates(db, b);
  await db.insert(schema.boardStates).values({ id: id(), tabId: A, key: 'contacted', label: 'Contacted', category: 'active', color: 'blue', position: 10 });
  await db.insert(schema.boardMembers).values([
    ...[A, B, X, N, T1, T2].map((tabId, position) => ({ tabId, userId: me, role: 'admin', position })),
    { tabId: A, userId: anna, role: 'editor' },
    { tabId: A, userId: dupA, role: 'viewer' },
    { tabId: A, userId: dupB, role: 'viewer' },
    { tabId: A, userId: agentUser, role: 'viewer' },
    { tabId: N, userId: bigAgent, role: 'viewer' },
    { tabId: Z, userId: stranger, role: 'admin' },
  ]);
  await db.insert(schema.boardFields).values([
    { id: id(), tabId: A, key: 'website', label: 'Website', type: 'url', position: 0 },
    { id: id(), tabId: A, key: 'fit', label: 'Fit', type: 'number', position: 1 },
    { id: id(), tabId: A, key: 'city', label: 'City', type: 'text', position: 2 },
    { id: id(), tabId: B, key: 'fit', label: 'Fit', type: 'text', position: 0 },
    // Made before keys were reserved: unreachable from search, flagged in the catalog.
    { id: id(), tabId: B, key: 'due', label: 'Due (old)', type: 'text', position: 1 },
  ]);
  await db.insert(schema.sprints).values([
    { id: aPrev, tabId: A, label: 'Week 47', startsAt: '2026-11-16', endsAt: '2026-11-22' },
    { id: aCur, tabId: A, label: 'Week 48', startsAt: '2026-11-23', endsAt: '2026-11-29', isCurrent: true },
    { id: aNext, tabId: A, label: 'Week 49', startsAt: '2026-11-30', endsAt: '2026-12-06' },
    { id: bPrev, tabId: B, label: 'Week 47', startsAt: '2026-11-16', endsAt: '2026-11-22' },
    { id: bCur, tabId: B, label: 'Week 48', startsAt: '2026-11-23', endsAt: '2026-11-29', isCurrent: true },
  ]);
  await db.insert(schema.tasks).values([
    {
      id: t1, homeTabId: A, text: 'Call Acme Dental', status: 'contacted', assigneeId: anna, date: '2026-12-08', priority: 3, sprintId: aCur, rank: 'a1',
      description: 'They asked for the invoice by Friday, then a follow-up call.', createdBy: me,
      fields: { website: 'https://acme.example', fit: 8, city: 'Bristol' }, createdAt: new Date('2025-06-01T12:00:00Z'),
    },
    { id: t2, homeTabId: A, text: 'Email Bravo', status: 'todo', assigneeId: me, date: '2020-01-01', priority: 1, sprintId: aPrev, rank: 'a2', fields: { fit: 5 }, createdBy: anna },
    { id: t3, homeTabId: A, text: 'Finished thing', status: 'done', assigneeId: me, date: '2020-01-01', rank: 'a3', createdBy: me },
    { id: t4, homeTabId: A, text: 'Blocked thing', status: 'blocked', sprintId: aNext, rank: 'a4', description: '  ', createdBy: me },
    { id: tTrash, homeTabId: A, text: 'Call Acme trashed', status: 'todo', rank: 'a5', deletedAt: new Date(), createdBy: me },
    { id: r0, homeTabId: A, text: 'Tree root', status: 'todo', rank: 'b0', createdBy: me },
    { id: r1, homeTabId: A, text: 'Tree 1', status: 'todo', rank: 'b0', parentTaskId: r0, createdBy: me },
    { id: r2, homeTabId: A, text: 'Tree 2', status: 'in_progress', rank: 'b0', parentTaskId: r1, createdBy: anna },
    { id: r3, homeTabId: A, text: 'Tree 3', status: 'todo', rank: 'b0', parentTaskId: r2, createdBy: me },
    { id: r4, homeTabId: A, text: 'Tree 4', status: 'done', rank: 'b0', parentTaskId: r3, createdBy: me },
    { id: b1, homeTabId: B, text: 'Call Acme Ops', status: 'todo', sprintId: bCur, rank: 'a1', fields: { fit: 'high' }, createdBy: me },
    { id: b2, homeTabId: B, text: 'Ops backlog', status: 'todo', sprintId: bPrev, rank: 'a2', createdBy: me },
    { id: z1, homeTabId: Z, text: 'Call Acme secret', status: 'todo', rank: 'a1', createdBy: stranger },
  ]);
  await db.insert(schema.taskComments).values([
    { id: id(), taskId: t4, tabId: A, authorId: anna, body: 'Please send the invoice to their accountant' },
    { id: id(), taskId: t4, tabId: A, authorId: anna, body: 'secretword', deletedAt: new Date() },
    ...Array.from({ length: 22 }, (_, i) => ({ id: id(), taskId: r2, tabId: A, authorId: me, body: `note ${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) })),
    // Deleted, and newer than every live one: they must not take up the 20-comment window.
    ...[30, 31].map((m) => ({ id: id(), taskId: r2, tabId: A, authorId: me, body: `gone ${m}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, m)), deletedAt: new Date() })),
  ]);
  // The pagination board: 60 tasks, a third with no due date and a third with no priority.
  await db.insert(schema.tasks).values(
    Array.from({ length: 60 }, (_, i) => ({
      id: `t_page${String(i).padStart(2, '0')}_${id()}`, homeTabId: X, text: `pagetest ${i}`, status: 'todo', createdBy: me,
      rank: `c${String(i).padStart(2, '0')}`,
      date: i % 3 === 0 ? null : `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`,
      priority: i % 3 === 1 ? null : (i % 2) + 1,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i % 7)), // ties, so the id breaks them
    })),
  );
}

async function cleanup(): Promise<void> {
  await db.delete(schema.tabs).where(inArray(schema.tabs.id, boardIds)); // cascades tasks, comments, members, tokens
  await db.delete(schema.users).where(inArray(schema.users.id, [me, anna, dupA, dupB, stranger, agentUser, bigAgent]));
}

const app = Fastify();
await app.register(cookie, { secret: process.env.SESSION_SECRET! });
for (const r of [stateRoutes, taskRoutes, commentRoutes, agentRoutes]) await app.register(r);

const mintPat = async (o: Partial<typeof schema.personalAccessTokens.$inferInsert> = {}) => {
  const t = newToken(PAT_PREFIX);
  await db.insert(schema.personalAccessTokens).values({
    id: id(), userId: me, label: 'verify-search', tokenHash: t.hash, scopes: [], allBoards: true, tabIds: [], expiresAt: new Date(Date.now() + 86_400_000), ...o,
  });
  return t.token;
};
const mintAgent = async (userId: string, tabId: string) => {
  const t = newToken(AGENT_PREFIX);
  await db.insert(schema.agentTokens).values({ id: id(), userId, tabId, tokenHash: t.hash, scopes: ['board:read'] });
  return t.token;
};

const get = (url: string, token: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
const search = async (token: string, q: string, extra = '', base = '/api/tasks') => {
  const r = await get(`${base}?q=${encodeURIComponent(q)}${extra}`, token);
  return { status: r.statusCode, body: r.json() as any };
};
const ids = (body: any): string[] => (body.tasks ?? []).map((t: any) => t.id).sort();
const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

try {
  console.log('parser');
  const p = (q: string) => parseTaskQuery(q) as any;
  check('qualifiers, quotes, commas, negation', (() => {
    const r = p('board:"Leads, Bristol" status:todo,blocked -assignee:me "acme dental" -noise');
    return r.ok
      && JSON.stringify(r.query.filters[0]) === JSON.stringify({ q: 'board', not: false, values: ['Leads, Bristol'] })
      && JSON.stringify(r.query.filters[1].values) === JSON.stringify(['todo', 'blocked'])
      && r.query.filters[2].not === true
      && JSON.stringify(r.query.terms) === JSON.stringify([{ text: 'acme dental', not: false }, { text: 'noise', not: true }]);
  })(), p('board:"Leads, Bristol" status:todo,blocked -assignee:me "acme dental" -noise'));
  check('keys are case-insensitive', p('STATUS:todo').ok && p('STATUS:todo').query.filters[0].q === 'status');
  check('a quoted key is a phrase, not a qualifier', p('"note: call back"').query.terms[0]?.text === 'note: call back');
  check('comparisons and ranges', (() => {
    const r = p('due:>=2026-12-01 priority:1..2 updated:<today');
    return r.ok && r.query.filters[0].values[0].op === 'gte' && r.query.filters[1].values[0].op === 'range' && r.query.filters[2].values[0].v === 'today';
  })());
  check('no: is has: negated', p('no:due').query.filters[0].q === 'has' && p('no:due').query.filters[0].not === true);
  check('sort with and without direction', p('sort:due').query.sort.dir === 'asc' && p('sort:due-desc').query.sort.dir === 'desc' && p('sort:priority').query.sort.dir === 'desc');
  check('an unknown key passes through as a field', p('fit:>7').query.filters[0].q === 'field' && p('website:*').query.filters[0].values[0].any === true);
  for (const [q, why] of [
    ['is:sleepy', 'bad is: value'], ['has:wings', 'bad has: value'], ['due:tomorrow', 'bad date'], ['due:2026-02-30', 'impossible date'],
    ['priority:4', 'priority out of range'], ['in:notes', 'in: other than comments'], ['sort:title', 'unknown sort'], ['sort:due sort:rank', 'two sorts'],
    ['status:', 'empty value'], ['status:todo,', 'empty value after comma'], ['"open quote', 'unclosed quote'], ['-sort:due', 'negated sort'],
  ] as const) {
    const r = p(q);
    check(`bad_query: ${why}`, !r.ok && r.error === 'bad_query' && typeof r.message === 'string', r);
  }
  check('bad_query names the offending token', p('x is:sleepy').at === 'is:sleepy');
  check('token limit', !p(Array.from({ length: MAX_QUERY_TOKENS + 1 }, (_, i) => `w${i}`).join(' ')).ok && p(Array.from({ length: MAX_QUERY_TOKENS }, (_, i) => `w${i}`).join(' ')).ok);
  check('length limit', !p('x'.repeat(1001)).ok && p('x'.repeat(1000)).ok);

  console.log('field keys');
  const plan = planFields([], [{ label: 'Status', type: 'text' }, { label: 'Due', type: 'text' }]) as any;
  check('a label that slugs to a qualifier gets _field', plan.ok && plan.fields[0].key === 'status_field' && plan.fields[1].key === 'due_field', plan);
  check('an explicit reserved key is refused', (planFields([], [{ key: 'sprint', label: 'Sprint', type: 'text' }]) as any).body?.error === 'invalid_key');

  await seed();
  const tokAll = await mintPat();
  const tokA = await mintPat({ allBoards: false, tabIds: [A] });
  const tokNone = await mintPat({ allBoards: false, tabIds: [] });

  console.log('scope');
  let r = await search(tokAll, 'acme');
  check('text search across my boards; trashed and other people’s boards never', same(ids(r.body), [t1, b1]), r.body);
  r = await search(tokA, 'acme');
  check('a one-board token sees only its board', same(ids(r.body), [t1]), ids(r.body));
  r = await search(tokNone, 'acme');
  check('a token with no boards: empty, with a hint, not a 404', r.status === 200 && r.body.total === 0 && /reaches no boards/.test(r.body.hint), r.body);
  check('cookie-less request without a token -> 401', (await app.inject({ method: 'GET', url: '/api/tasks?q=x' })).statusCode === 401);

  console.log('qualifiers');
  const expect = async (q: string, want: string[], token = tokAll) => {
    const res = await search(token, q);
    check(`${q}`, res.status === 200 && same(ids(res.body), want), { status: res.status, got: ids(res.body), body: res.status === 200 ? res.body.understood : res.body });
  };
  await expect('board:"Leads Bristol" dent', [t1]);
  await expect('"acme dental"', [t1]);
  await expect('acme -ops', [t1]);
  await expect(`board:${B} acme`, [b1]);
  await expect('-board:"Leads Bristol" -board:Paging -board:Noise acme', [b1]);
  await expect('board:"leads bristol" status:contacted', [t1]);
  await expect('board:"Leads Bristol" status:Contacted', [t1]);
  await expect('board:"Leads Bristol" status:todo,blocked parent:none', [t2, t4, r0]);
  await expect('board:"Leads Bristol" -status:todo parent:none', [t1, t3, t4]);
  await expect('board:"Leads Bristol" is:active', [t1, r2]);
  await expect('board:"Leads Bristol" is:overdue', [t2]);
  await expect('board:"Leads Bristol" is:overdue -is:closed sort:due', [t2]);
  await expect('board:"Leads Bristol" is:done', [t3, r4]);
  await expect('assignee:me', [t2, t3]);
  await expect(`assignee:${annaName}`, [t1]);
  await expect(`assignee:${annaName}@verify.test`, [t1]);
  await expect(`assignee:${anna}`, [t1]);
  await expect('board:"Leads Bristol" assignee:none parent:none', [t4, r0]);
  await expect('board:"Leads Bristol" -assignee:me parent:none', [t1, t4, r0]);
  await expect('sprint:current', [t1, b1]);
  await expect('sprint:previous', [t2, b2]);
  await expect('sprint:next', [t4]);
  await expect('sprint:"Week 49"', [t4]);
  await expect(`sprint:${aPrev}`, [t2]);
  await expect('board:Ops sprint:none', []);
  await expect('board:"Leads Bristol" sprint:none parent:none', [t3, r0]);
  await expect('board:"Leads Bristol" due:2026-12-08', [t1]);
  await expect('board:"Leads Bristol" due:<today', [t2, t3]);
  await expect('board:"Leads Bristol" due:2020-01-01..2026-12-31', [t1, t2, t3]);
  await expect('board:"Leads Bristol" created:<2025-07-01', [t1]);
  await expect(`board:"Leads Bristol" created:${localDay(new Date('2025-06-01T12:00:00Z'))}`, [t1]);
  await expect('board:"Leads Bristol" updated:today parent:none', [t1, t2, t3, t4, r0]);
  await expect('board:"Leads Bristol" updated:<today', []);
  await expect('board:"Leads Bristol" priority:>=2', [t1]);
  await expect('priority:1..2 board:"Leads Bristol"', [t2]);
  await expect(`parent:${r1}`, [r2]);
  await expect(`under:${r0}`, [r1, r2, r3, r4]);
  await expect(`under:${r0} is:open`, [r1, r3]);
  await expect(`under:${r2}`, [r3, r4]);
  await expect('board:"Leads Bristol" has:subtasks', [r0, r1, r2, r3]);
  await expect('board:"Leads Bristol" has:description', [t1]);
  await expect('board:"Leads Bristol" has:priority', [t1, t2]);
  await expect('board:"Leads Bristol" no:due parent:none', [t4, r0]);
  await expect('website:*', [t1]);
  await expect('board:"Leads Bristol" -website:* parent:none', [t2, t3, t4, r0]);
  await expect('fit:>=7', [t1]);
  await expect('fit:5..6', [t2]);
  await expect('fit:high', [b1]);
  await expect('city:bristol', [t1]);
  await expect('website:acme', [t1]);
  await expect('invoice', [t1]);
  await expect('invoice in:comments', [t1, t4]);
  await expect('secretword in:comments', []);

  r = await search(tokAll, 'invoice in:comments');
  const viaComment = r.body.tasks.find((t: any) => t.id === t4);
  const viaDesc = r.body.tasks.find((t: any) => t.id === t1);
  check('match: a stretch of the comment the term hit', /invoice/i.test(viaComment?.match ?? '') && viaComment.match.length <= 125, viaComment);
  check('match: a stretch of the description', /invoice/i.test(viaDesc?.match ?? ''), viaDesc);
  r = await search(tokAll, 'acme');
  check('no match when the title hit', r.body.tasks.every((t: any) => t.match === undefined));

  console.log('answer shape');
  r = await search(tokAll, 'board:"Leads Bristol" status:contacted');
  const row = r.body.tasks[0];
  check('compact row: readable names next to ids', row.board === 'Leads Bristol' && row.status === 'Contacted' && row.category === 'active'
    && row.assignee === annaName && row.sprint === 'Week 48' && row.due === '2026-12-08' && row.priority === 3
    && row.assigneeId === anna && row.sprintId === aCur && row.homeTabId === A && typeof row.updated === 'string', row);
  check('compact row leaves out empty keys and the description', !('description' in row) && !('parent' in row) && !('subtasks' in row), row);
  check('understood repeats the query back', r.body.understood.q === 'board:"Leads Bristol" status:contacted'
    && same(r.body.understood.boards, ['Leads Bristol']) && r.body.understood.status[0] === 'Contacted' && r.body.understood.sort === 'updated-desc', r.body.understood);
  check('everything on one page: no cursor, no hint', r.body.total === 1 && r.body.showing === 1 && !r.body.nextCursor && !r.body.hint && r.body.totalCapped === undefined);
  check('a query naming status: says nothing about any state', r.body.understood.is === undefined, r.body.understood);
  r = await search(tokAll, 'acme');
  check('a query naming no is:/status: says it covers any state', JSON.stringify(r.body.understood.is) === '["any state"]', r.body.understood);
  r = await search(tokAll, 'board:"Leads Bristol" is:active');
  check('...and is: reads back as written', JSON.stringify(r.body.understood.is) === '["active"]', r.body.understood);
  r = await search(tokAll, 'assignee:me');
  check('assignee:me reads back with the name', r.body.understood.assignee[0] === `me (${meName})`, r.body.understood);
  r = await search(tokAll, 'board:"Leads Bristol" status:contacted', '&view=full');
  const full = r.body.tasks[0];
  check('full row: description, labelled fields, created and creator', full.description?.startsWith('They asked') && full.createdBy === meName
    && full.created === localDay(new Date('2025-06-01T12:00:00Z'))
    && JSON.stringify(full.fields) === JSON.stringify([
      { key: 'website', label: 'Website', type: 'url', value: 'https://acme.example' },
      { key: 'fit', label: 'Fit', type: 'number', value: 8 },
      { key: 'city', label: 'City', type: 'text', value: 'Bristol' },
    ]), full);
  r = await search(tokAll, `parent:${r1}`);
  check('parent shown with its title', r.body.tasks[0]?.parent?.id === r1 && r.body.tasks[0].parent.title === 'Tree 1', r.body.tasks[0]);
  r = await search(tokAll, 'x', '&view=wide');
  check('view other than compact/full -> 400', r.status === 400 && r.body.error === 'bad_query');

  console.log('errors');
  r = await search(tokAll, 'status:nope');
  check('not_found_in_scope (status) lists valid keys', r.status === 400 && r.body.error === 'not_found_in_scope' && r.body.qualifier === 'status'
    && r.body.valid.includes('contacted') && r.body.valid.length <= 20, r.body);
  r = await search(tokAll, 'board:Nope');
  check('not_found_in_scope (board) lists my boards', r.body.error === 'not_found_in_scope' && r.body.valid.includes('Leads Bristol') && !r.body.valid.includes('Not mine'), r.body);
  r = await search(tokA, 'board:Ops');
  check('a board the token does not reach is not found', r.body.error === 'not_found_in_scope', r.body);
  r = await search(tokAll, 'assignee:nobody');
  check('not_found_in_scope (assignee)', r.body.error === 'not_found_in_scope' && r.body.valid.includes('me'), r.body);
  r = await search(tokAll, 'sprint:"Week 99"');
  check('not_found_in_scope (sprint)', r.body.error === 'not_found_in_scope' && r.body.valid.includes('current'), r.body);
  r = await search(tokAll, 'board:Ops sprint:next');
  check('a relative sprint no board has', r.body.error === 'not_found_in_scope' && /next sprint/.test(r.body.message), r.body);
  r = await search(tokAll, 'board:Twin');
  check('ambiguous board lists the matches', r.status === 400 && r.body.error === 'ambiguous' && r.body.qualifier === 'board' && r.body.matches.length === 2, r.body);
  r = await search(tokAll, `assignee:${dupName}`);
  check('ambiguous person lists the matches', r.body.error === 'ambiguous' && r.body.qualifier === 'assignee' && r.body.matches.length === 2 && r.body.matches[0].email, r.body);
  r = await search(tokAll, 'color:red');
  check('unknown_qualifier lists qualifiers and fields', r.status === 400 && r.body.error === 'unknown_qualifier' && r.body.qualifiers.includes('status')
    && r.body.fields.includes('fit') && !r.body.fields.includes('due'), r.body);
  r = await search(tokAll, 'board:"Leads Bristol" fit:lots');
  check('a number field with a non-number -> bad_query', r.body.error === 'bad_query' && r.body.at === 'fit:lots', r.body);
  r = await search(tokAll, 'is:sleepy');
  check('bad_query carries message and at', r.body.error === 'bad_query' && r.body.at === 'is:sleepy' && r.body.message, r.body);
  r = await search(tokAll, 'sort:rank');
  check('sort:rank across boards -> bad_query', r.body.error === 'bad_query' && /exactly one board/.test(r.body.message), r.body);
  for (const [q, token, why] of [
    ['parent:t_no_such_task', tokAll, 'an unknown parent'],
    [`parent:none,t_no_such_task`, tokAll, 'an unknown parent next to none'],
    ['under:t_no_such_task', tokAll, 'an unknown under'],
    [`under:${tTrash}`, tokAll, 'a trashed task'],
    [`parent:${z1}`, tokAll, 'a task on a board I am not on'],
    [`under:${b1}`, tokA, 'a task on a board the token does not reach'],
  ] as const) {
    r = await search(token, q);
    check(`not_found_in_scope: ${why}`, r.status === 400 && r.body.error === 'not_found_in_scope' && ['parent', 'under'].includes(r.body.qualifier)
      && /find it with a search/.test(r.body.message) && !('valid' in r.body), r.body);
  }
  r = await search(tokAll, 'pagetest', '&cursor=garbage');
  check('bad_cursor: does not decode', r.body.error === 'bad_cursor' && /start over/.test(r.body.message), r.body);
  r = await search(tokAll, 'pagetest', '&limit=5');
  const otherSort = await search(tokAll, 'pagetest sort:due', `&cursor=${r.body.nextCursor}`);
  check('bad_cursor: the sort changed', otherSort.body.error === 'bad_cursor', otherSort.body);
  r = await search(tokAll, 'x', '&count=colour');
  check('count with an unknown dimension -> bad_query', r.body.error === 'bad_query');

  console.log('pagination');
  check('limit is capped at 100 and defaults to 25', (await search(tokAll, 'pagetest', '&limit=500')).body.showing === 60 && (await search(tokAll, 'pagetest')).body.showing === 25);
  const allPage = (await search(tokAll, 'board:Paging', '&limit=100')).body;
  const originals = ids(allPage);
  for (const [sort, early] of [
    ['updated', { text: 'pagetest early' }],
    ['created', { text: 'pagetest early' }],
    ['due', { text: 'pagetest early', date: '2000-01-01' }],
    ['priority', { text: 'pagetest early', priority: 3 }],
    ['rank', { text: 'pagetest early', rank: 'a0' }],
    ['due-desc', { text: 'pagetest early', date: '2099-01-01' }],
    ['priority-asc', { text: 'pagetest early', priority: 1, date: null }],
  ] as const) {
    const q = `board:Paging sort:${sort}`;
    const seen: string[] = [];
    const first = (await search(tokAll, q)).body;
    seen.push(...first.tasks.map((t: any) => t.id));
    check(`${sort}: hint and cursor on a full page`, first.total === 60 && first.showing === 25 && first.nextCursor && first.hint?.startsWith('35 more'), { total: first.total, hint: first.hint });
    // A write between pages: a new task that sorts before the cursor, and an edit to a later row.
    const earlyRow = { id: `t_early_${id()}`, homeTabId: X, status: 'todo', createdBy: me, priority: 'priority' in early ? early.priority : null, ...early };
    // Ties on priority 1 break by id: this one sorts first.
    if (sort === 'priority-asc') earlyRow.id = `t_0000_${id()}`;
    await db.insert(schema.tasks).values(earlyRow as typeof schema.tasks.$inferInsert);
    const later = originals.find((x) => !seen.includes(x))!;
    if (sort !== 'updated') await db.update(schema.tasks).set({ text: 'pagetest edited' }).where(eq(schema.tasks.id, later));
    let cursor = first.nextCursor;
    let pages = 1;
    let lastHint = '';
    while (cursor) {
      const page = (await search(tokAll, q, `&cursor=${encodeURIComponent(cursor)}`)).body;
      if (!page.tasks) {
        check(`${sort}: page ${pages + 1}`, false, page);
        break;
      }
      seen.push(...page.tasks.map((t: any) => t.id));
      cursor = page.nextCursor;
      lastHint = page.hint ?? '';
      pages++;
      if (pages === 2) check(`${sort}: page 2 counts what is left`, page.hint?.startsWith('10 more') || page.hint?.startsWith('11 more'), page.hint);
    }
    const dupes = seen.filter((x, i) => seen.indexOf(x) !== i);
    const missing = originals.filter((x) => !seen.includes(x));
    check(`${sort}: three pages, no row skipped or repeated, the new early row not pulled in`, pages === 3 && !dupes.length && !missing.length && !seen.includes(earlyRow.id) && !lastHint,
      { pages, dupes, missing: missing.length, sawExtra: seen.includes(earlyRow.id) });
    await db.delete(schema.tasks).where(eq(schema.tasks.id, earlyRow.id));
  }
  const byDue = (await search(tokAll, 'board:Paging sort:due', '&limit=100')).body.tasks;
  const firstNull = byDue.findIndex((t: any) => !t.due);
  check('empty due dates sort last', firstNull > 0 && byDue.slice(firstNull).every((t: any) => !t.due), firstNull);
  const byPrioDesc = (await search(tokAll, 'board:Paging sort:priority-desc', '&limit=100')).body.tasks;
  check('empty priorities sort last in descending order too', byPrioDesc.at(-1).priority === undefined && byPrioDesc[0].priority === 2);

  console.log('counts');
  const plain = (await search(tokAll, 'board:"Leads Bristol"', '&limit=100')).body;
  for (const dim of ['status', 'assignee', 'sprint', 'board', 'priority']) {
    const c = (await search(tokAll, 'board:"Leads Bristol"', `&count=${dim}`)).body;
    const sum = (c.counts ?? []).reduce((s: number, x: any) => s + x.n, 0);
    check(`count=${dim} totals equal the sum, and the search's total`, c.total === sum && c.total === plain.total && !c.tasks, c);
  }
  const byStatus = (await search(tokAll, 'board:"Leads Bristol"', '&count=status')).body.counts;
  check('count=status labels the keys', byStatus.some((x: any) => x.key === 'contacted' && x.label === 'Contacted' && x.n === 1), byStatus);

  console.log('one task');
  let one = await get(`/api/tasks/${r2}`, tokAll);
  let ob = one.json() as any;
  check('GET /api/tasks/:id -> 200 with the full task', one.statusCode === 200 && ob.task.id === r2 && ob.task.status === 'In progress' && ob.task.createdBy === annaName, ob.task);
  check('...the path, root first', JSON.stringify(ob.path) === JSON.stringify([{ id: r0, title: 'Tree root' }, { id: r1, title: 'Tree 1' }]), ob.path);
  check('...its children', ob.children.length === 1 && ob.children[0].id === r3 && ob.children[0].subtasks === 1, ob.children);
  check('...the last 20 comments, oldest first, of 22', ob.comments.length === 20 && ob.commentsTotal === 22 && ob.comments[0].body === 'note 2' && ob.comments[19].body === 'note 21', ob.comments.map((c: any) => c.body));
  check('...comments in the thread shape', typeof ob.comments[0].authorName === 'string' && ob.comments[0].taskId === r2);
  check('...deleted comments neither shown nor counted', ob.comments.every((c: any) => !c.deleted && !c.body.startsWith('gone')), ob.comments.at(-1));
  const r2Row = (await search(tokAll, `parent:${r1}`)).body.tasks[0];
  check('...commentsTotal agrees with the search row', r2Row?.comments === ob.commentsTotal, { search: r2Row?.comments, detail: ob.commentsTotal });
  check('a trashed task -> 404', (await get(`/api/tasks/${tTrash}`, tokAll)).statusCode === 404);
  check('an unknown id -> 404', (await get('/api/tasks/t_nothing_here', tokAll)).statusCode === 404);
  check('a board I am not on -> 404', (await get(`/api/tasks/${z1}`, tokAll)).statusCode === 404);
  check('a board the token does not reach -> 404', (await get(`/api/tasks/${b1}`, tokA)).statusCode === 404);
  one = await get(`/api/tasks/${t1}`, tokA);
  ob = one.json() as any;
  check('a one-board token reads its own', one.statusCode === 200 && ob.task.fields?.length === 3 && ob.path.length === 0 && ob.children.length === 0);

  console.log('catalog');
  const cat = (await get('/api/catalog', tokAll)).json() as any;
  const ca = cat.boards?.find((b: any) => b.id === A);
  const cb = cat.boards?.find((b: any) => b.id === B);
  check('catalog: you, today, qualifiers', cat.you?.id === me && cat.you.name === meName && cat.today === localDay(new Date()) && cat.qualifiers.includes('under'), cat.you);
  check('catalog: my boards only, no tasks or notes', cat.boards.length === 6 && !cat.boards.some((b: any) => b.id === Z) && !('tasks' in cat) && !('docJSON' in ca));
  check('catalog: task counts leave out the trash', ca.taskCount === 9, ca.taskCount);
  check('catalog: sprints, states, fields, members', ca.sprints.length === 3 && ca.sprints.some((s: any) => s.isCurrent && s.label === 'Week 48')
    && ca.states.some((s: any) => s.key === 'contacted' && s.category === 'active') && ca.fields.length === 3
    && ca.members.some((m: any) => m.id === anna && m.name === annaName) && ca.role === 'admin', ca);
  check('catalog: a reserved field key is marked unsearchable', cb.fields.find((f: any) => f.key === 'due')?.searchable === false && cb.fields.find((f: any) => f.key === 'fit')?.searchable === true, cb.fields);
  const catA = (await get('/api/catalog', tokA)).json() as any;
  check('catalog: narrowed by token reach', catA.boards.length === 1 && catA.boards[0].id === A);

  console.log('board token');
  const agentTok = await mintAgent(agentUser, A);
  r = await search(agentTok, 'acme', '', '/api/agent/tasks');
  check('agent search: its board only, with the notice', r.status === 200 && same(ids(r.body), [t1]) && typeof r.body.notice === 'string', r.body);
  check('...title wrapped with its author', r.body.tasks[0]?.title?.text === 'Call Acme Dental' && r.body.tasks[0].title.author?.name === meName, r.body.tasks[0]);
  r = await search(agentTok, 'invoice in:comments', '&view=full', '/api/agent/tasks');
  const at4 = r.body.tasks.find((t: any) => t.id === t4);
  const at1 = r.body.tasks.find((t: any) => t.id === t1);
  check('...match wrapped, authored by whoever wrote the comment', /invoice/i.test(at4?.match?.text ?? '') && at4.match.author?.name === annaName, at4);
  check('...description and text fields wrapped', at1?.description?.text?.startsWith('They asked') && at1.fields.find((f: any) => f.key === 'city')?.value?.text === 'Bristol'
    && at1.fields.find((f: any) => f.key === 'fit')?.value === 8, at1);
  r = await search(agentTok, 'board:"Leads Bristol"', '', '/api/agent/tasks');
  check('board: refused for a board token', r.status === 400 && r.body.error === 'bad_query' && /one board/.test(r.body.message), r.body);
  r = await search(agentTok, `parent:${r1}`, '', '/api/agent/tasks');
  check('...parent title wrapped', r.body.tasks[0]?.parent?.title?.text === 'Tree 1', r.body.tasks[0]);
  r = await search(agentTok, '', '&count=status', '/api/agent/tasks');
  check('agent count', r.status === 200 && r.body.total === 9, r.body);
  one = await get(`/api/agent/tasks/${r2}`, agentTok);
  ob = one.json() as any;
  check('agent get one: wrapped, with path and comments', one.statusCode === 200 && ob.task.title.text === 'Tree 2' && ob.path[0].title.text === 'Tree root'
    && ob.comments.length === 20 && ob.comments[0].content.text === 'note 2' && ob.commentsTotal === 22 && ob.commentsHint, ob);
  check('agent get one: another board’s task -> 404', (await get(`/api/agent/tasks/${b1}`, agentTok)).statusCode === 404);
  check('agent get one: trashed -> 404', (await get(`/api/agent/tasks/${tTrash}`, agentTok)).statusCode === 404);
  const me2 = (await get('/api/agent/me', agentTok)).json() as any;
  check('/api/agent/me tells it it can search', /search this board's tasks/.test(me2.description), me2.description);
  const small = (await get('/api/agent/board', agentTok)).json() as any;
  check('agent board under the cap: no truncation flag', small.truncated === undefined && small.tasks.length === 9);

  console.log('1,100 tasks of noise');
  const sinceBefore = Date.now() - 10_000;
  await db.insert(schema.tasks).values(
    Array.from({ length: 1100 }, (_, i) => ({ id: `t_noise${i}_${id()}`, homeTabId: N, text: `noise ${i}`, status: 'todo', createdBy: me, rank: `d${i}` })),
  );
  await db.update(schema.tasks).set({ text: 'Call Acme Dental', updatedAt: new Date() }).where(eq(schema.tasks.id, t1));
  r = await search(tokA, '');
  check('D12: a one-board token’s page stays full under writes elsewhere', r.body.total === 9 && r.body.showing === 9, { total: r.body.total, showing: r.body.showing });
  r = await search(tokAll, '', '&limit=25');
  check('...and an all-boards token pages through them', r.body.showing === 25 && r.body.nextCursor);
  check('past 1,000 matches the total is capped and says so', r.body.total === 1000 && r.body.totalCapped === true && r.body.hint?.startsWith('more than 975 more'), { total: r.body.total, capped: r.body.totalCapped, hint: r.body.hint });
  const page2 = (await search(tokAll, '', `&limit=25&cursor=${encodeURIComponent(r.body.nextCursor)}`)).body;
  check('...on later pages too', page2.total === 1000 && page2.totalCapped === true && page2.hint?.startsWith('more than 975 more') && page2.showing === 25, { total: page2.total, hint: page2.hint });
  r = await search(tokAll, 'board:Noise', '&count=board');
  check('count= stays exact past the cap', r.body.total === 1100 && r.body.counts[0]?.n === 1100, r.body);
  r = await search(tokAll, 'board:Paging');
  check('under the cap the total is exact', r.body.total === 60 && r.body.totalCapped === undefined);
  const feed = (await get(`/api/state/changes?since=${sinceBefore}`, tokA)).json() as any;
  check('change feed: a one-board token gets its board’s change, not an empty page', feed.tasks.some((t: any) => t.id === t1) && feed.tasks.every((t: any) => t.homeTabId === A) && feed.more === false, { n: feed.tasks?.length, more: feed.more });
  const feedAll = (await get(`/api/state/changes?since=${sinceBefore}`, tokAll)).json() as any;
  check('change feed: an all-boards token still pages (more: true)', feedAll.tasks.length + feedAll.deleted.length === 500 && feedAll.more === true, { n: feedAll.tasks.length, more: feedAll.more });
  const bigTok = await mintAgent(bigAgent, N);
  const big = (await get('/api/agent/board', bigTok)).json() as any;
  check('agent board over the cap says so', big.truncated === true && big.totalTasks === 1100 && big.tasks.length === 500 && /api\/agent\/tasks/.test(big.hint), { truncated: big.truncated, totalTasks: big.totalTasks });
} finally {
  await cleanup().catch((e) => console.error('cleanup failed', e));
  await app.close();
  await pool.end();
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall search checks passed');
