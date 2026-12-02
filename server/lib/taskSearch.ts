// Task search (AGENT_SEARCH_PLAN.md). Takes a query parsed by shared/taskQuery.ts, resolves the names
// in it (boards, states, people, sprints, custom fields) against the boards the caller reaches, and
// runs ONE SQL query for the page plus one for the total.
//
// The scope is a list of board ids worked out BEFORE the query runs (D12): board membership, the
// token's reach and any `board:` qualifier all narrow that list, and it goes into the WHERE. A page
// is therefore never short because rows were dropped after the LIMIT.
//
// Every 400 says what to change: the token at fault, the valid names in scope, or the matches when
// a name is ambiguous. Callers format the rows: the human/PAT route (routes/tasks.ts) as plain JSON,
// the board-token route (routes/agent.ts) with user text wrapped as `{ text, author }`.

import { and, asc, eq, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, schema } from '../db/client.ts';
import { statesOf, type StateRow } from './boardStates.ts';
import { fieldsOf, valuesOf, type FieldRow } from './boardFields.ts';
import { pageLimit } from './cursor.ts';
import { categoryOf, type StatusCategory } from '../../shared/status.ts';
import { RESERVED_FIELD_KEYS, type FieldType, type FieldValue } from '../../shared/fields.ts';
import { MAX_TASK_DEPTH } from '../../shared/tree.ts';
import {
  BUILTIN_QUALIFIERS, parseCmp, parseTaskQuery, type Cmp, type Filter, type SortDir, type SortKey, type TaskQuery,
} from '../../shared/taskQuery.ts';

const T = schema.tasks;

/** Rows per page when the caller gives no `limit`, and the most it may ask for. */
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
/** A query running longer than this is cancelled, so it can't hold a connection. */
const STATEMENT_TIMEOUT = '3s';
/** Characters of description or comment around a text hit, in `match`. */
const SNIPPET = 120;
/** Most names a `not_found_in_scope` error lists. */
const MAX_VALID = 20;
/** A search counts matches up to here; past it the answer says `totalCapped` instead of an exact
 *  figure, which would cost a full scan and tell an agent nothing it can use. */
export const COUNT_CAP = 1000;

export const COUNT_DIMENSIONS = ['status', 'assignee', 'sprint', 'board', 'priority'] as const;
export type CountDimension = (typeof COUNT_DIMENSIONS)[number];

// ── Time ────────────────────────────────────────────────────────────────────────────────────────

/** The server's time zone. `today`, `created:` and `updated:` are all read in it. */
const SERVER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: SERVER_TZ });

/** A moment's calendar date in the server's time zone, as 'YYYY-MM-DD'. */
export const localDay = (d: Date): string => dayFormat.format(d);

// ── Scope ───────────────────────────────────────────────────────────────────────────────────────

export interface Board {
  id: string;
  name: string;
}

/** The boards a caller reaches: their memberships the token reaches, in their own board order. */
export async function reachableBoards(userId: string, reaches: (tabId: string) => boolean): Promise<Board[]> {
  const rows = await db
    .select({ id: schema.tabs.id, name: schema.tabs.name })
    .from(schema.boardMembers)
    .innerJoin(schema.tabs, eq(schema.tabs.id, schema.boardMembers.tabId))
    .where(eq(schema.boardMembers.userId, userId))
    .orderBy(asc(schema.boardMembers.position));
  return rows.filter((r) => reaches(r.id));
}

export interface SearchCaller {
  userId: string;
  /** Every board this caller may search. */
  boards: Board[];
  /** A board token: its scope is fixed, so `board:` is refused. */
  fixedBoard?: boolean;
}

/** What a search needs to know about the boards in scope, to resolve names and to label rows. */
export interface BoardContext {
  boards: Board[];
  name: Map<string, string>;
  states: Map<string, StateRow[]>;
  fields: Map<string, FieldRow[]>;
}

async function boardContext(boards: Board[]): Promise<BoardContext> {
  const states = new Map<string, StateRow[]>();
  const fields = new Map<string, FieldRow[]>();
  await Promise.all(
    boards.map(async (b) => {
      states.set(b.id, await statesOf(b.id));
      fields.set(b.id, (await fieldsOf(b.id)).filter((f) => !f.deletedAt));
    }),
  );
  return { boards, name: new Map(boards.map((b) => [b.id, b.name])), states, fields };
}

/** Field keys in scope that search can reach (a pre-existing field may hold a reserved key). */
const searchableKeys = (ctx: BoardContext): string[] =>
  [...new Set([...ctx.fields.values()].flat().map((f) => f.key))].filter((k) => !RESERVED_FIELD_KEYS.has(k)).sort();

// ── Errors ──────────────────────────────────────────────────────────────────────────────────────

export type SearchFailure = { ok: false; status: 400 | 503; body: Record<string, unknown> };

class SearchError extends Error {
  constructor(readonly body: Record<string, unknown>) {
    super(String(body.error));
  }
}

const badQuery = (message: string, at?: string) => new SearchError({ error: 'bad_query', message, ...(at ? { at } : {}) });
const notFound = (qualifier: string, value: string, valid: string[], message?: string) =>
  new SearchError({
    error: 'not_found_in_scope', qualifier, value,
    message: message ?? `${qualifier}:${value} matches nothing on the boards in scope`,
    ...(valid.length ? { valid: valid.slice(0, MAX_VALID) } : {}),
  });

// ── SQL pieces ──────────────────────────────────────────────────────────────────────────────────

/** `col = ANY($arr)` with the array as ONE parameter (Drizzle would otherwise expand it). */
export const anyOf = (col: SQLWrapper, values: string[]): SQL => sql`${col} = any(${sql.param(values)}::text[])`;
const or = (conds: SQL[]): SQL => (conds.length ? sql`(${sql.join(conds, sql` or `)})` : sql`false`);
/** A negated condition is true where the plain one is false OR unknown: `-assignee:me` keeps the
 *  unassigned tasks, `-fit:>7` keeps the ones with no fit. */
const negate = (cond: SQL, not: boolean): SQL => (not ? sql`not coalesce(${cond}, false)` : cond);

/** Exactly the expression `tasks_search_trgm_idx` indexes; anything else and the index isn't used. */
const SEARCH_TEXT = sql`(coalesce(${T.text}, '') || ' ' || coalesce(${T.description}, ''))`;

/** The task's state category, read the way shared/status.ts categoryOf reads it: unknown is open. */
const CATEGORY = sql`coalesce((select bs.category from board_states bs where bs.tab_id = ${T.homeTabId} and bs.key = ${T.status}), 'open')`;

const likePattern = (s: string): string => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

function compare<V>(col: SQL, c: Cmp<V>, cast: (v: V) => SQL): SQL {
  switch (c.op) {
    case 'eq': return sql`${col} = ${cast(c.v)}`;
    case 'gt': return sql`${col} > ${cast(c.v)}`;
    case 'gte': return sql`${col} >= ${cast(c.v)}`;
    case 'lt': return sql`${col} < ${cast(c.v)}`;
    case 'lte': return sql`${col} <= ${cast(c.v)}`;
    case 'range': return sql`${col} between ${cast(c.from)} and ${cast(c.to)}`;
  }
}

const OP_TEXT = { eq: '', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;
const cmpText = <V>(c: Cmp<V>): string => (c.op === 'range' ? `${c.from}..${c.to}` : `${OP_TEXT[c.op]}${c.v}`);

// ── Resolving a query ───────────────────────────────────────────────────────────────────────────

interface Member {
  id: string;
  email: string;
  name: string;
}

interface SprintRow {
  id: string;
  tabId: string;
  label: string;
  startsAt: string;
  isCurrent: boolean;
}

interface Resolved {
  where: SQL[];
  understood: Record<string, unknown>;
}

const nameOf = (email: string): string => email.split('@')[0];

/**
 * Narrow the caller's boards by the query's `board:` qualifiers. A name matching two boards is
 * ambiguous; a name matching none lists the boards that are in scope.
 */
function scopeBoards(caller: SearchCaller, query: TaskQuery): Board[] {
  let scope = caller.boards;
  for (const f of query.filters) {
    if (f.q !== 'board') continue;
    if (caller.fixedBoard) throw badQuery('this token reaches one board: leave out board:', `board:${f.values.join(',')}`);
    const picked = new Set<string>();
    for (const v of f.values) {
      const byId = caller.boards.find((b) => b.id === v);
      const byName = caller.boards.filter((b) => b.name.toLowerCase() === v.toLowerCase());
      if (!byId && byName.length > 1) {
        throw new SearchError({
          error: 'ambiguous', qualifier: 'board', value: v,
          message: `board:"${v}" names ${byName.length} boards: use the id`,
          matches: byName.map((b) => ({ id: b.id, name: b.name })),
        });
      }
      const hit = byId ?? byName[0];
      if (!hit) throw notFound('board', v, caller.boards.map((b) => b.name));
      picked.add(hit.id);
    }
    scope = scope.filter((b) => picked.has(b.id) !== f.not);
  }
  return scope;
}

/**
 * Every id must be a live task on a board in scope, so a typo in `parent:` or `under:` is a 400
 * rather than an empty answer. An id on a board the caller can't see reads the same as no id at all.
 */
async function requireTasks(qualifier: string, ids: string[], tabIds: string[]): Promise<void> {
  if (!ids.length) return;
  const found = await db
    .select({ id: T.id })
    .from(T)
    .where(and(anyOf(T.id, ids), anyOf(T.homeTabId, tabIds), isNull(T.deletedAt)));
  const missing = ids.find((v) => !found.some((r) => r.id === v));
  if (missing) throw notFound(qualifier, missing, [], 'no task with that id on the boards in scope: find it with a search first');
}

async function resolve(caller: SearchCaller, query: TaskQuery, ctx: BoardContext, today: string): Promise<Resolved> {
  const tabIds = ctx.boards.map((b) => b.id);
  const where: SQL[] = [anyOf(T.homeTabId, tabIds), isNull(T.deletedAt)];
  const understood: Record<string, string[]> = {};
  const say = (key: string, not: boolean, parts: string[]) => {
    const s = parts.join(' or ');
    (understood[key] ??= []).push(not ? (parts.length > 1 ? `not (${s})` : `not ${s}`) : s);
  };

  // Loaded only when the query needs them.
  let members: Member[] | undefined;
  const loadMembers = async (): Promise<Member[]> => {
    members ??= (
      await db
        .selectDistinct({ id: schema.users.id, email: schema.users.email })
        .from(schema.boardMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.boardMembers.userId))
        .where(anyOf(schema.boardMembers.tabId, tabIds))
    ).map((m) => ({ ...m, name: nameOf(m.email) }));
    return members;
  };
  let sprints: SprintRow[] | undefined;
  const loadSprints = async (): Promise<SprintRow[]> => {
    sprints ??= await db
      .select({ id: schema.sprints.id, tabId: schema.sprints.tabId, label: schema.sprints.label, startsAt: schema.sprints.startsAt, isCurrent: schema.sprints.isCurrent })
      .from(schema.sprints)
      .where(anyOf(schema.sprints.tabId, tabIds))
      .orderBy(asc(schema.sprints.startsAt));
    return sprints;
  };

  for (const term of query.terms) {
    const pattern = likePattern(term.text);
    const inText = sql`${SEARCH_TEXT} ilike ${pattern}`;
    const cond = query.inComments
      ? sql`(${inText} or exists (select 1 from task_comments c where c.task_id = ${T.id} and c.deleted_at is null and c.body ilike ${pattern}))`
      : inText;
    where.push(negate(cond, term.not));
    say('text', term.not, [term.text]);
  }
  if (query.inComments) understood.in = ['comments'];

  for (const f of query.filters) {
    switch (f.q) {
      case 'board':
        break; // applied to the scope already

      case 'status': {
        const conds: SQL[] = [];
        const labels: string[] = [];
        for (const v of f.values) {
          const lower = v.toLowerCase();
          let matched = false;
          for (const b of ctx.boards) {
            const keys = ctx.states.get(b.id)!.filter((s) => !s.deletedAt && (s.key.toLowerCase() === lower || s.label.toLowerCase() === lower));
            if (!keys.length) continue;
            matched = true;
            if (!labels.includes(keys[0].label)) labels.push(keys[0].label);
            conds.push(sql`(${T.homeTabId} = ${b.id} and ${anyOf(T.status, keys.map((s) => s.key))})`);
          }
          if (!matched) {
            const valid = [...new Set([...ctx.states.values()].flat().filter((s) => !s.deletedAt).map((s) => s.key))];
            throw notFound('status', v, valid, `status:${v} is no state key or label on the boards in scope`);
          }
        }
        where.push(negate(or(conds), f.not));
        say('status', f.not, labels);
        break;
      }

      case 'is': {
        const conds = f.values.map((v) =>
          v === 'overdue'
            ? sql`(${T.date} < ${today} and ${CATEGORY} not in ('done', 'closed'))`
            : sql`${CATEGORY} = ${v}`,
        );
        where.push(negate(or(conds), f.not));
        say('is', f.not, f.values);
        break;
      }

      case 'assignee': {
        const all = await loadMembers();
        const ids: string[] = [];
        const names: string[] = [];
        let none = false;
        for (const v of f.values) {
          const lower = v.toLowerCase();
          if (lower === 'me') {
            ids.push(caller.userId);
            const me = all.find((m) => m.id === caller.userId);
            names.push(me ? `me (${me.name})` : 'me');
            continue;
          }
          if (lower === 'none') {
            none = true;
            names.push('none');
            continue;
          }
          const hits = all.filter((m) => m.id === v || m.email.toLowerCase() === lower || m.name.toLowerCase() === lower);
          if (hits.length > 1) {
            throw new SearchError({
              error: 'ambiguous', qualifier: 'assignee', value: v,
              message: `assignee:${v} matches ${hits.length} people: use the email or id`,
              matches: hits.map((m) => ({ id: m.id, name: m.name, email: m.email })),
            });
          }
          if (!hits.length) throw notFound('assignee', v, ['me', 'none', ...all.map((m) => m.name)]);
          ids.push(hits[0].id);
          names.push(hits[0].name);
        }
        const conds = [...(ids.length ? [anyOf(T.assigneeId, ids)] : []), ...(none ? [sql`${T.assigneeId} is null`] : [])];
        where.push(negate(or(conds), f.not));
        say('assignee', f.not, names);
        break;
      }

      case 'sprint': {
        const all = await loadSprints();
        const ids: string[] = [];
        const names: string[] = [];
        let none = false;
        for (const v of f.values) {
          const lower = v.toLowerCase();
          if (lower === 'none') {
            none = true;
            names.push('none (backlog)');
            continue;
          }
          let hits: SprintRow[];
          if (lower === 'current' || lower === 'previous' || lower === 'next') {
            // Per board: the current sprint, or the one just before or after it by start date.
            hits = [];
            for (const b of ctx.boards) {
              const own = all.filter((s) => s.tabId === b.id);
              const cur = own.find((s) => s.isCurrent);
              if (!cur) continue;
              const hit =
                lower === 'current' ? cur
                : lower === 'previous' ? own.filter((s) => s.startsAt < cur.startsAt).at(-1)
                : own.find((s) => s.startsAt > cur.startsAt);
              if (hit) hits.push(hit);
            }
            if (!hits.length) throw notFound('sprint', v, [], `no board in scope has a ${lower} sprint`);
          } else {
            hits = all.filter((s) => s.id === v || s.label.toLowerCase() === lower);
            if (!hits.length) {
              const recent = [...new Set([...all].reverse().map((s) => s.label))];
              throw notFound('sprint', v, ['current', 'previous', 'next', 'none', ...recent]);
            }
          }
          ids.push(...hits.map((s) => s.id));
          const labels = [...new Set(hits.map((s) => s.label))].join(', ');
          names.push(lower === 'current' || lower === 'previous' || lower === 'next' ? `${lower}: ${labels}` : labels);
        }
        const conds = [...(ids.length ? [anyOf(T.sprintId, ids)] : []), ...(none ? [sql`${T.sprintId} is null`] : [])];
        where.push(negate(or(conds), f.not));
        say('sprint', f.not, names);
        break;
      }

      case 'parent': {
        const ids = f.values.filter((v) => v.toLowerCase() !== 'none');
        const none = ids.length < f.values.length;
        await requireTasks('parent', ids, tabIds);
        const conds = [...(ids.length ? [anyOf(T.parentTaskId, ids)] : []), ...(none ? [sql`${T.parentTaskId} is null`] : [])];
        where.push(negate(or(conds), f.not));
        say('parent', f.not, f.values.map((v) => (v.toLowerCase() === 'none' ? 'none (top level)' : v)));
        break;
      }

      case 'under': {
        // Every live descendant of the given tasks, down to the tree's depth limit.
        await requireTasks('under', f.values, tabIds);
        const cond = sql`${T.id} in (
          with recursive sub(id, depth) as (
            select c.id, 1 from tasks c where ${anyOf(sql`c.parent_task_id`, f.values)} and c.deleted_at is null
            union all
            select c.id, sub.depth + 1 from tasks c join sub on c.parent_task_id = sub.id
            where sub.depth < ${MAX_TASK_DEPTH} and c.deleted_at is null
          ) select id from sub)`;
        where.push(negate(cond, f.not));
        say('under', f.not, f.values);
        break;
      }

      case 'has': {
        const conds = f.values.map((v): SQL => {
          switch (v) {
            case 'due': return sql`${T.date} is not null`;
            case 'assignee': return sql`${T.assigneeId} is not null`;
            case 'sprint': return sql`${T.sprintId} is not null`;
            case 'priority': return sql`${T.priority} is not null`;
            case 'description': return sql`coalesce(btrim(${T.description}), '') <> ''`;
            case 'subtasks': return sql`exists (select 1 from tasks c where c.parent_task_id = ${T.id} and c.deleted_at is null)`;
          }
        });
        where.push(negate(or(conds), f.not));
        say('has', f.not, f.values);
        break;
      }

      case 'due': {
        const day = (v: string) => sql`${v === 'today' ? today : v}`;
        where.push(negate(or(f.values.map((c) => compare(sql`${T.date}`, c, day))), f.not));
        say('due', f.not, f.values.map(cmpText));
        break;
      }

      case 'created':
      case 'updated': {
        const col = f.q === 'created' ? T.createdAt : T.updatedAt;
        const local = sql`(${col} at time zone ${SERVER_TZ})::date`;
        const day = (v: string) => sql`${v === 'today' ? today : v}::date`;
        where.push(negate(or(f.values.map((c) => compare(local, c, day))), f.not));
        say(f.q, f.not, f.values.map(cmpText));
        break;
      }

      case 'priority': {
        where.push(negate(or(f.values.map((c) => compare(sql`${T.priority}`, c, (v) => sql`${v}`))), f.not));
        say('priority', f.not, f.values.map(cmpText));
        break;
      }

      case 'field': {
        where.push(negate(fieldCondition(f, ctx), f.not));
        say(f.key, f.not, f.values.map((v) => (v.any ? '*' : v.raw)));
        break;
      }
    }
  }
  return { where, understood };
}

/** A custom field qualifier. The same key can have a different type on two boards, so the condition
 *  is built per type, each limited to the boards where the key has that type. */
function fieldCondition(f: Extract<Filter, { q: 'field' }>, ctx: BoardContext): SQL {
  const byType = new Map<FieldType, string[]>();
  for (const b of ctx.boards) {
    const field = ctx.fields.get(b.id)!.find((x) => x.key === f.key);
    if (field) byType.set(field.type, [...(byType.get(field.type) ?? []), b.id]);
  }
  if (!byType.size) {
    throw new SearchError({
      error: 'unknown_qualifier', qualifier: f.key,
      message: `${f.key}: is not a built-in qualifier, and no board in scope has a field with that key`,
      qualifiers: BUILTIN_QUALIFIERS, fields: searchableKeys(ctx),
    });
  }
  const value = sql`(${T.fields} ->> ${f.key})`;
  const readNumber = (s: string) => (s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : undefined);
  // A value no board can read is a mistake worth a 400. One that only some can read (`fit:high`
  // where fit is a number on one board and text on another) matches only where it reads.
  if (![...byType.keys()].some((t) => t !== 'number')) {
    const bad = f.values.find((v) => !v.any && !parseCmp(v.raw, readNumber));
    if (bad && !bad.any) throw badQuery(`${f.key}: is a number field: use 7, >7, >=7, <7, <=7, 5..9 or *`, `${f.key}:${bad.raw}`);
  }
  const groups: SQL[] = [];
  for (const [type, boardIds] of byType) {
    const conds = f.values.map((v): SQL => {
      if (v.any) return sql`(${T.fields} -> ${f.key}) is not null`;
      if (type !== 'number') return sql`${value} ilike ${likePattern(v.raw)}`;
      const c = parseCmp(v.raw, readNumber);
      if (!c) return sql`false`;
      const num = sql`(case when jsonb_typeof(${T.fields} -> ${f.key}) = 'number' then ${value}::numeric end)`;
      return compare(num, c, (n) => sql`${n}::numeric`);
    });
    groups.push(sql`(${anyOf(T.homeTabId, boardIds)} and ${or(conds)})`);
  }
  return or(groups);
}

// ── Sorting and the cursor ──────────────────────────────────────────────────────────────────────

interface SortSpec {
  key: SortKey;
  dir: SortDir;
  col: SQL;
  /** The column as text, to put in a cursor without losing precision. */
  asText: SQL<string>;
  /** A cursor value back as the column's type. */
  cast: (v: string) => SQL;
}

const tsText = (col: SQL) => sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function sortSpec(key: SortKey, dir: SortDir): SortSpec {
  switch (key) {
    case 'updated': return { key, dir, col: sql`${T.updatedAt}`, asText: tsText(sql`${T.updatedAt}`), cast: (v) => sql`${v}::timestamptz` };
    case 'created': return { key, dir, col: sql`${T.createdAt}`, asText: tsText(sql`${T.createdAt}`), cast: (v) => sql`${v}::timestamptz` };
    case 'due': return { key, dir, col: sql`${T.date}`, asText: sql<string>`${T.date}`, cast: (v) => sql`${v}` };
    case 'priority': return { key, dir, col: sql`${T.priority}`, asText: sql<string>`${T.priority}::text`, cast: (v) => sql`${v}::smallint` };
    case 'rank': return { key, dir, col: sql`${T.rank}`, asText: sql<string>`${T.rank}`, cast: (v) => sql`${v}` };
  }
}

/** Empty values last in either direction, then the value, then the id to break ties. */
const orderBy = (s: SortSpec): SQL[] =>
  s.dir === 'asc'
    ? [sql`${s.col} is null`, sql`${s.col} asc`, sql`${T.id} asc`]
    : [sql`${s.col} is null`, sql`${s.col} desc`, sql`${T.id} desc`];

interface Cursor {
  s: string;
  v: string | null;
  id: string;
}

const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');

function decodeCursor(raw: string, sortName: string): Cursor {
  const fail = () => new SearchError({ error: 'bad_cursor', message: 'the cursor is from another query or sort: start over without cursor' });
  let c: unknown;
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw fail();
  }
  const o = c as Partial<Cursor>;
  if (!o || typeof o !== 'object' || o.s !== sortName || typeof o.id !== 'string' || (o.v !== null && typeof o.v !== 'string')) throw fail();
  return { s: o.s, v: o.v, id: o.id };
}

/** "After the cursor's row", in the order `orderBy` gives. Rows with an empty value come last. */
function afterCursor(s: SortSpec, c: Cursor): SQL {
  const beyond = s.dir === 'asc' ? sql`>` : sql`<`;
  if (c.v === null) return sql`(${s.col} is null and ${T.id} ${beyond} ${c.id})`;
  const v = s.cast(c.v);
  return sql`(${s.col} is null or ${s.col} ${beyond} ${v} or (${s.col} = ${v} and ${T.id} ${beyond} ${c.id}))`;
}

// ── Loading rows ────────────────────────────────────────────────────────────────────────────────

export type TaskRow = typeof schema.tasks.$inferSelect;

/** Everything any caller shows about one task. */
export interface SearchRow {
  t: TaskRow;
  parent: { id: string; title: string; createdBy: string | null } | null;
  assigneeName: string | null;
  creatorId: string | null;
  creatorName: string | null;
  sprintLabel: string | null;
  subtasks: number;
  comments: number;
  /** Where a text term hit when it missed the title: a stretch of the description or a comment. */
  match: { text: string; authorId: string | null } | null;
  sortValue: string | null;
}

type Db = Pick<typeof db, 'select'>;

const parentT = alias(schema.tasks, 'parent_task');
const assigneeU = alias(schema.users, 'assignee_user');
const creatorU = alias(schema.users, 'creator_user');

export const titleOf = (t: { text: string; lastTitle: string | null }): string => t.text || t.lastTitle || '';

async function loadRows(q: Db, where: SQL, order: SQL[], limit: number, sortText: SQL<string> = sql<string>`null`): Promise<SearchRow[]> {
  const rows = await q
    .select({
      t: schema.tasks,
      parentId: parentT.id,
      parentText: parentT.text,
      parentLastTitle: parentT.lastTitle,
      parentCreatedBy: parentT.createdBy,
      assigneeEmail: assigneeU.email,
      creatorEmail: creatorU.email,
      sprintLabel: schema.sprints.label,
      subtasks: sql<number>`(select count(*)::int from tasks c where c.parent_task_id = ${T.id} and c.deleted_at is null)`,
      comments: sql<number>`(select count(*)::int from task_comments c where c.task_id = ${T.id} and c.deleted_at is null)`,
      sortValue: sortText,
    })
    .from(T)
    .leftJoin(parentT, eq(parentT.id, T.parentTaskId))
    .leftJoin(assigneeU, eq(assigneeU.id, T.assigneeId))
    .leftJoin(creatorU, eq(creatorU.id, T.createdBy))
    .leftJoin(schema.sprints, eq(schema.sprints.id, T.sprintId))
    .where(where)
    .orderBy(...order)
    .limit(limit);
  return rows.map((r) => ({
    t: r.t,
    parent: r.parentId
      ? { id: r.parentId, title: titleOf({ text: r.parentText ?? '', lastTitle: r.parentLastTitle }), createdBy: r.parentCreatedBy }
      : null,
    assigneeName: r.assigneeEmail ? nameOf(r.assigneeEmail) : r.t.assigneeId ? 'former member' : null,
    creatorId: r.t.createdBy,
    creatorName: r.creatorEmail ? nameOf(r.creatorEmail) : null,
    sprintLabel: r.sprintLabel,
    subtasks: Number(r.subtasks),
    comments: Number(r.comments),
    match: null,
    sortValue: r.sortValue,
  }));
}

/** About SNIPPET characters of `body` around the first of `terms`, or null when none is in it. */
function snippet(body: string, terms: string[]): string | null {
  const lower = body.toLowerCase();
  const at = terms.map((t) => lower.indexOf(t.toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (at === undefined) return null;
  const start = Math.max(0, at - Math.floor(SNIPPET / 3));
  const end = Math.min(body.length, start + SNIPPET);
  return `${start > 0 ? '…' : ''}${body.slice(start, end).replace(/\s+/g, ' ').trim()}${end < body.length ? '…' : ''}`;
}

/** Fill `match` for rows a text term found somewhere other than the title. */
async function addMatches(q: Db, rows: SearchRow[], query: TaskQuery): Promise<void> {
  const terms = query.terms.filter((t) => !t.not).map((t) => t.text);
  if (!terms.length) return;
  const needComment: SearchRow[] = [];
  for (const r of rows) {
    const title = titleOf(r.t).toLowerCase();
    if (terms.some((t) => title.includes(t.toLowerCase()))) continue;
    const hit = snippet(r.t.description ?? '', terms);
    if (hit) r.match = { text: hit, authorId: r.t.createdBy };
    else if (query.inComments) needComment.push(r);
  }
  if (!needComment.length) return;
  const comments = await q
    .select({ taskId: schema.taskComments.taskId, body: schema.taskComments.body, authorId: schema.taskComments.authorId })
    .from(schema.taskComments)
    .where(and(
      anyOf(schema.taskComments.taskId, needComment.map((r) => r.t.id)),
      isNull(schema.taskComments.deletedAt),
      or(terms.map((t) => sql`${schema.taskComments.body} ilike ${likePattern(t)}`)),
    ))
    .orderBy(asc(schema.taskComments.createdAt), asc(schema.taskComments.id));
  for (const r of needComment) {
    const c = comments.find((x) => x.taskId === r.t.id);
    const hit = c && snippet(c.body, terms);
    if (hit) r.match = { text: hit, authorId: c.authorId };
  }
}

// ── The search ──────────────────────────────────────────────────────────────────────────────────

export interface SearchParams {
  q?: string;
  limit?: string;
  cursor?: string;
  count?: string;
}

export interface SearchPage {
  kind: 'page';
  ctx: BoardContext;
  understood: Record<string, unknown>;
  /** Matches, up to COUNT_CAP. */
  total: number;
  /** More than COUNT_CAP matched; `total` is the cap. */
  totalCapped: boolean;
  rows: SearchRow[];
  nextCursor: string | null;
  hint: string | null;
}

export interface SearchCounts {
  kind: 'counts';
  understood: Record<string, unknown>;
  total: number;
  counts: { key: string; label: string; n: number }[];
}

/** Run under a short statement timeout, so a pathological query fails fast instead of holding a
 *  connection. The timeout is a 503 that says to narrow the query. */
async function withTimeout<R>(fn: (tx: Db) => Promise<R>): Promise<R> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`));
      return fn(tx);
    });
  } catch (err) {
    const code = (err as { code?: string; cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
    if (code === '57014') throw new SearchError({ error: 'timeout', message: 'the search took too long: narrow it with board:, status: or fewer text terms' });
    throw err;
  }
}

/** Suggest qualifiers the query doesn't use yet, to narrow a long result. */
function narrowHint(query: TaskQuery, boards: number, fixedBoard: boolean): string {
  const used = new Set(query.filters.map((f) => f.q));
  const options = ['status', 'due', 'assignee', 'sprint', ...(boards > 1 && !fixedBoard ? ['board'] : [])].filter((q) => !used.has(q as Filter['q']));
  return options.length ? `narrow with ${options.slice(0, 2).map((o) => `${o}:`).join(' or ')}` : 'narrow with more words';
}

export async function searchTasks(caller: SearchCaller, params: SearchParams): Promise<{ ok: true; result: SearchPage | SearchCounts } | SearchFailure> {
  try {
    return { ok: true, result: await runSearch(caller, params) };
  } catch (err) {
    if (err instanceof SearchError) return { ok: false, status: err.body.error === 'timeout' ? 503 : 400, body: err.body };
    throw err;
  }
}

async function runSearch(caller: SearchCaller, params: SearchParams): Promise<SearchPage | SearchCounts> {
  const q = params.q ?? '';
  const parsed = parseTaskQuery(q);
  if (!parsed.ok) throw new SearchError({ error: parsed.error, message: parsed.message, ...(parsed.at !== undefined ? { at: parsed.at } : {}) });
  const query = parsed.query;

  const count = params.count;
  if (count !== undefined && !(COUNT_DIMENSIONS as readonly string[]).includes(count)) {
    throw badQuery(`count takes ${COUNT_DIMENSIONS.join(', ')}`);
  }

  const boards = scopeBoards(caller, query);
  const sort = query.sort ?? { key: 'updated' as const, dir: 'desc' as const };
  const sortName = `${sort.key}-${sort.dir}`;
  if (sort.key === 'rank' && boards.length !== 1) throw badQuery('sort:rank is board order, so it needs exactly one board: add board:', `sort:${sortName}`);

  const ctx = await boardContext(boards);
  const today = localDay(new Date());
  const scopeNames = caller.fixedBoard || query.filters.some((f) => f.q === 'board') || boards.length <= 5
    ? boards.map((b) => b.name)
    : [`every board you reach (${boards.length})`];
  const base: Record<string, unknown> = { q, boards: scopeNames };

  if (!boards.length) {
    const hint = caller.boards.length
      ? 'no board is left after board:, so nothing can match: check the board: qualifiers'
      : 'this token reaches no boards: ask the user to make a token that reaches the boards you need';
    if (count) return { kind: 'counts', understood: base, total: 0, counts: [] };
    return { kind: 'page', ctx, understood: base, total: 0, totalCapped: false, rows: [], nextCursor: null, hint };
  }

  const { where, understood } = await resolve(caller, query, ctx, today);
  const all = and(...where)!;
  // No state filter is applied unless the query names one (D6); the answer says so out loud.
  const anyState = !query.filters.some((f) => f.q === 'is' || f.q === 'status');
  const understoodAll = { ...base, ...understood, ...(anyState ? { is: ['any state'] } : {}), sort: sortName };

  if (count) return { kind: 'counts', understood: understoodAll, ...(await countBy(count as CountDimension, all, ctx)) };

  const limit = pageLimit(params.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const spec = sortSpec(sort.key, sort.dir);
  const cursor = params.cursor ? decodeCursor(params.cursor, sortName) : null;
  const pageWhere = cursor ? and(all, afterCursor(spec, cursor))! : all;

  return withTimeout(async (tx) => {
    // Both counts stop one past COUNT_CAP, so their cost is bounded however broad the query is.
    const countUpTo = async (w: SQL) => {
      const upTo = tx.select({ one: sql`1`.as('one') }).from(T).where(w).limit(COUNT_CAP + 1).as('up_to');
      return Number((await tx.select({ n: sql<number>`count(*)::int` }).from(upTo))[0]?.n ?? 0);
    };
    const matched = await countUpTo(all);
    // From this page on: the same as the total on the first page.
    const fromHere = cursor ? await countUpTo(pageWhere) : matched;
    const got = await loadRows(tx, pageWhere, orderBy(spec), limit + 1, spec.asText);
    const more = got.length > limit;
    const rows = more ? got.slice(0, limit) : got;
    await addMatches(tx, rows, query);
    const last = rows.at(-1);
    const remaining = fromHere > COUNT_CAP ? `more than ${COUNT_CAP - rows.length}` : String(fromHere - rows.length);
    return {
      kind: 'page' as const,
      ctx,
      understood: understoodAll,
      total: Math.min(matched, COUNT_CAP),
      totalCapped: matched > COUNT_CAP,
      rows,
      nextCursor: more && last ? encodeCursor({ s: sortName, v: last.sortValue, id: last.t.id }) : null,
      hint: more ? `${remaining} more: pass cursor, or ${narrowHint(query, boards.length, !!caller.fixedBoard)}` : null,
    };
  });
}

/** Totals per value of one dimension, biggest first. */
async function countBy(dim: CountDimension, where: SQL, ctx: BoardContext): Promise<{ total: number; counts: SearchCounts['counts'] }> {
  const merged = new Map<string, { key: string; label: string; n: number }>();
  const add = (key: string, label: string, n: number) => {
    const hit = merged.get(key);
    if (hit) hit.n += n;
    else merged.set(key, { key, label, n });
  };
  await withTimeout(async (tx) => {
    const n = sql<number>`count(*)::int`;
    if (dim === 'status') {
      const rows = await tx.select({ tabId: T.homeTabId, status: T.status, n }).from(T).where(where).groupBy(T.homeTabId, T.status);
      for (const r of rows) add(r.status, ctx.states.get(r.tabId)?.find((s) => s.key === r.status)?.label ?? r.status, Number(r.n));
    } else if (dim === 'assignee') {
      const rows = await tx
        .select({ id: T.assigneeId, email: assigneeU.email, n })
        .from(T)
        .leftJoin(assigneeU, eq(assigneeU.id, T.assigneeId))
        .where(where)
        .groupBy(T.assigneeId, assigneeU.email);
      for (const r of rows) add(r.id ?? 'none', r.email ? nameOf(r.email) : r.id ? 'former member' : 'none', Number(r.n));
    } else if (dim === 'sprint') {
      // By label, so "Dec 1–7" on three boards is one line; the label is what `sprint:` takes.
      const rows = await tx
        .select({ label: schema.sprints.label, n })
        .from(T)
        .leftJoin(schema.sprints, eq(schema.sprints.id, T.sprintId))
        .where(where)
        .groupBy(schema.sprints.label);
      for (const r of rows) add(r.label ?? 'none', r.label ?? 'none (backlog)', Number(r.n));
    } else if (dim === 'board') {
      const rows = await tx.select({ tabId: T.homeTabId, n }).from(T).where(where).groupBy(T.homeTabId);
      for (const r of rows) add(r.tabId, ctx.name.get(r.tabId) ?? r.tabId, Number(r.n));
    } else {
      const rows = await tx.select({ p: T.priority, n }).from(T).where(where).groupBy(T.priority);
      for (const r of rows) add(r.p == null ? 'none' : String(r.p), r.p == null ? 'none' : String(r.p), Number(r.n));
    }
  });
  const counts = [...merged.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  return { total: counts.reduce((s, c) => s + c.n, 0), counts };
}

// ── One task ────────────────────────────────────────────────────────────────────────────────────

/** Most children GET /api/tasks/:id lists; past it, `childrenTotal` says how many there are. */
const MAX_CHILDREN = 100;
/** Comments GET /api/tasks/:id includes: the latest ones, oldest first. */
const RECENT_COMMENTS = 20;

export interface TaskDetail {
  ctx: BoardContext;
  row: SearchRow;
  path: { id: string; title: string; createdBy: string | null }[];
  children: SearchRow[];
  childrenTotal: number;
  comments: { c: typeof schema.taskComments.$inferSelect; email: string | null }[];
  commentsTotal: number;
}

/** One live task on board `tabId`, with its ancestors, its children and its latest comments; null
 *  when the task isn't there (or is trashed, or lives on another board). */
export async function getTaskDetail(tabId: string, id: string): Promise<TaskDetail | null> {
  const board = (await db.select({ id: schema.tabs.id, name: schema.tabs.name }).from(schema.tabs).where(eq(schema.tabs.id, tabId)).limit(1))[0];
  if (!board) return null;
  const ctx = await boardContext([board]);
  const live = and(eq(T.homeTabId, tabId), isNull(T.deletedAt));
  const row = (await loadRows(db, and(live, eq(T.id, id))!, [sql`${T.id}`], 1))[0];
  if (!row) return null;

  // Ancestors: walked up from the parent, answered root first.
  const path: TaskDetail['path'] = [];
  let nextId = row.t.parentTaskId;
  while (nextId && path.length < MAX_TASK_DEPTH) {
    const p = (
      await db.select({ id: T.id, text: T.text, lastTitle: T.lastTitle, createdBy: T.createdBy, parentId: T.parentTaskId }).from(T).where(eq(T.id, nextId)).limit(1)
    )[0];
    if (!p) break;
    path.unshift({ id: p.id, title: titleOf(p), createdBy: p.createdBy });
    nextId = p.parentId;
  }

  const children = await loadRows(db, and(live, eq(T.parentTaskId, id))!, [sql`${T.rank} is null`, sql`${T.rank} asc`, sql`${T.id} asc`], MAX_CHILDREN);
  const childrenTotal = row.subtasks;

  // Live comments only, the same set search counts. The full thread, deleted ones included, is
  // GET /api/tasks/:id/comments.
  const liveComments = and(eq(schema.taskComments.taskId, id), isNull(schema.taskComments.deletedAt));
  const latest = await db
    .select({ c: schema.taskComments, email: schema.users.email })
    .from(schema.taskComments)
    .leftJoin(schema.users, eq(schema.users.id, schema.taskComments.authorId))
    .where(liveComments)
    .orderBy(sql`${schema.taskComments.createdAt} desc`, sql`${schema.taskComments.id} desc`)
    .limit(RECENT_COMMENTS);
  const commentsTotal = Number((await db.select({ n: sql<number>`count(*)::int` }).from(schema.taskComments).where(liveComments))[0]?.n ?? 0);
  return { ctx, row, path, children, childrenTotal, comments: latest.reverse(), commentsTotal };
}

// ── Plain output (personal tokens and the web session) ─────────────────────────────────────────

/** A value worth sending: not null/undefined, not an empty string, not a zero count. */
const present = (v: unknown): boolean => v !== null && v !== undefined && v !== '' && v !== 0;
const compactObject = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => present(v)));

export function stateOf(ctx: BoardContext, t: TaskRow): { label: string; category: StatusCategory } {
  const states = ctx.states.get(t.homeTabId) ?? [];
  return { label: states.find((s) => s.key === t.status)?.label ?? t.status, category: categoryOf(states, t.status) };
}

/** A task's custom field values with their labels, in the board's field order. */
export function fieldList(ctx: BoardContext, t: TaskRow): { key: string; label: string; type: FieldType; value: FieldValue }[] {
  const values = valuesOf(t.fields);
  return (ctx.fields.get(t.homeTabId) ?? []).filter((f) => values[f.key] !== undefined).map((f) => ({ key: f.key, label: f.label, type: f.type, value: values[f.key] }));
}

/** About 50 tokens per task: what a list needs, plus the ids a write needs. */
export function compactTask(ctx: BoardContext, r: SearchRow): Record<string, unknown> {
  const { label, category } = stateOf(ctx, r.t);
  return compactObject({
    id: r.t.id,
    title: titleOf(r.t),
    board: ctx.name.get(r.t.homeTabId),
    status: label,
    category,
    assignee: r.assigneeName,
    due: r.t.date,
    priority: r.t.priority,
    sprint: r.sprintLabel,
    parent: r.parent ? { id: r.parent.id, title: r.parent.title } : null,
    subtasks: r.subtasks,
    comments: r.comments,
    updated: localDay(r.t.updatedAt),
    match: r.match?.text,
    assigneeId: r.t.assigneeId,
    sprintId: r.t.sprintId,
    homeTabId: r.t.homeTabId,
  });
}

/** Compact plus the description, the custom fields, and who made it when. */
export function fullTask(ctx: BoardContext, r: SearchRow): Record<string, unknown> {
  const fields = fieldList(ctx, r.t);
  return compactObject({
    ...compactTask(ctx, r),
    description: r.t.description,
    fields: fields.length ? fields : null,
    statusKey: r.t.status,
    created: localDay(r.t.createdAt),
    createdBy: r.creatorName,
  });
}

/** The search answer as the plain route sends it. Keys with no value are left out. */
export function plainSearch(result: SearchPage | SearchCounts, view: 'compact' | 'full'): Record<string, unknown> {
  if (result.kind === 'counts') return { understood: result.understood, total: result.total, counts: result.counts };
  const row = view === 'full' ? fullTask : compactTask;
  return {
    understood: result.understood,
    total: result.total,
    ...(result.totalCapped ? { totalCapped: true } : {}),
    showing: result.rows.length,
    ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    ...(result.hint ? { hint: result.hint } : {}),
    tasks: result.rows.map((r) => row(result.ctx, r)),
  };
}
