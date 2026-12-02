// The task search grammar (AGENT_SEARCH_PLAN.md), GitHub style. Pure: no database, so the server
// parses with it now and the in-app filter bar can later parse the same text the same way.
//
//   board:"Leads Bristol" is:active assignee:me sprint:current invoice -status:done sort:due
//
// Qualifiers AND together. A comma ORs inside one qualifier (`status:todo,blocked`). A leading `-`
// negates a qualifier or a word. Bare words are text terms, ANDed. Double quotes make a phrase one
// term or one value, and keep a comma inside them literal.
//
// This file checks the shape of each value (dates, numbers, the fixed word lists). Which boards,
// people, sprints, states and custom fields exist is the server's business: any key that is not a
// built-in qualifier comes back as a field filter for the server to check.

/** The built-in qualifiers. A custom field may not use one of these as its key (shared/fields.ts). */
export const BUILTIN_QUALIFIERS = [
  'board', 'status', 'is', 'assignee', 'sprint', 'due', 'created', 'updated', 'priority', 'parent', 'under', 'has', 'no', 'in', 'sort',
] as const;
export type BuiltinQualifier = (typeof BUILTIN_QUALIFIERS)[number];

export const IS_VALUES = ['open', 'active', 'waiting', 'done', 'closed', 'overdue'] as const;
export type IsValue = (typeof IS_VALUES)[number];

export const HAS_VALUES = ['due', 'assignee', 'sprint', 'priority', 'description', 'subtasks'] as const;
export type HasValue = (typeof HAS_VALUES)[number];

export const SORT_KEYS = ['updated', 'due', 'priority', 'created', 'rank'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortDir = 'asc' | 'desc';

/** The direction a sort key takes when the query gives none: newest, soonest, highest, board order. */
export const DEFAULT_DIR: Record<SortKey, SortDir> = { updated: 'desc', created: 'desc', due: 'asc', priority: 'desc', rank: 'asc' };

export const MAX_QUERY_LENGTH = 1000;
export const MAX_QUERY_TOKENS = 30;

/** One comparison: `2026-12-01`, `>3`, `<=today`, `1..3`. */
export type Cmp<T> = { op: 'eq' | 'gt' | 'gte' | 'lt' | 'lte'; v: T } | { op: 'range'; from: T; to: T };

/** A custom field value: `*` (has any value), or the raw text, which the server reads by the field's
 *  type (a substring for text, a comparison for a number). */
export type FieldCond = { any: true } | { any: false; raw: string };

/** One qualifier as written. `values` are ORed; `not` negates the whole qualifier. */
export type Filter =
  | { q: 'board' | 'status' | 'assignee' | 'sprint' | 'parent' | 'under'; not: boolean; values: string[] }
  | { q: 'is'; not: boolean; values: IsValue[] }
  | { q: 'has'; not: boolean; values: HasValue[] }
  | { q: 'due' | 'created' | 'updated'; not: boolean; values: Cmp<string>[] }
  | { q: 'priority'; not: boolean; values: Cmp<number>[] }
  | { q: 'field'; key: string; not: boolean; values: FieldCond[] };

export interface TextTerm {
  text: string;
  not: boolean;
}

export interface TaskQuery {
  terms: TextTerm[];
  filters: Filter[];
  /** null: the query named no sort. */
  sort: { key: SortKey; dir: SortDir } | null;
  /** `in:comments`: text terms also match comment bodies. */
  inComments: boolean;
}

export type ParseResult = { ok: true; query: TaskQuery } | { ok: false; error: 'bad_query'; message: string; at?: string };

/** One character of a token, and whether it sat inside double quotes. */
type Ch = { c: string; quoted: boolean };

/** Split on whitespace outside quotes. Each token keeps which characters were quoted. */
function tokenize(q: string): Ch[][] | { error: string } {
  const tokens: Ch[][] = [];
  let cur: Ch[] = [];
  let quoted = false;
  let started = false; // a token can be just `""`, which is still a token
  for (const c of q) {
    if (c === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(c)) {
      if (started) tokens.push(cur);
      cur = [];
      started = false;
      continue;
    }
    cur.push({ c, quoted });
    started = true;
  }
  if (quoted) return { error: 'a double quote is not closed' };
  if (started) tokens.push(cur);
  return tokens;
}

const text = (chs: Ch[]): string => chs.map((x) => x.c).join('');

/** Split on commas that were not inside quotes. */
function splitValues(chs: Ch[]): string[] {
  const out: string[] = [];
  let cur: Ch[] = [];
  for (const ch of chs) {
    if (ch.c === ',' && !ch.quoted) {
      out.push(text(cur));
      cur = [];
    } else cur.push(ch);
  }
  out.push(text(cur));
  return out;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isDate(s: string): boolean {
  if (s === 'today') return true;
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** `>x` `>=x` `<x` `<=x` `a..b` or a plain value, each side read by `read` (undefined: not valid). */
export function parseCmp<T>(raw: string, read: (s: string) => T | undefined): Cmp<T> | undefined {
  const range = raw.split('..');
  if (range.length === 2) {
    const from = read(range[0]);
    const to = read(range[1]);
    return from !== undefined && to !== undefined ? { op: 'range', from, to } : undefined;
  }
  const m = /^(>=|<=|>|<|=)?(.*)$/.exec(raw)!;
  const v = read(m[2]);
  if (v === undefined) return undefined;
  const op = m[1] === '>' ? 'gt' : m[1] === '>=' ? 'gte' : m[1] === '<' ? 'lt' : m[1] === '<=' ? 'lte' : 'eq';
  return { op, v };
}

const readDate = (s: string): string | undefined => (isDate(s.toLowerCase()) ? s.toLowerCase() : undefined);
const readPriority = (s: string): number | undefined => (/^[1-3]$/.test(s) ? Number(s) : undefined);

const QUALIFIER_TOKEN = /^(-?)([A-Za-z][A-Za-z0-9_.]*):/;

/** Parse a query string. Every failure names the token at fault and what would be accepted. */
export function parseTaskQuery(q: string): ParseResult {
  const bad = (message: string, at?: string): ParseResult => ({ ok: false, error: 'bad_query', message, ...(at !== undefined ? { at } : {}) });
  if (q.length > MAX_QUERY_LENGTH) return bad(`the query is longer than ${MAX_QUERY_LENGTH} characters`);
  const tokens = tokenize(q);
  if ('error' in tokens) return bad(tokens.error);
  if (tokens.length > MAX_QUERY_TOKENS) return bad(`the query has more than ${MAX_QUERY_TOKENS} terms`);

  const query: TaskQuery = { terms: [], filters: [], sort: null, inComments: false };
  for (const tok of tokens) {
    const raw = text(tok);
    const m = QUALIFIER_TOKEN.exec(raw);
    // A qualifier's key must be written outside quotes: `"note: call back"` is a phrase.
    if (!m || tok.slice(0, m[0].length).some((ch) => ch.quoted)) {
      const not = raw.length > 1 && raw.startsWith('-') && !tok[0].quoted;
      const term = not ? raw.slice(1) : raw;
      if (term.trim()) query.terms.push({ text: term, not });
      continue;
    }
    const not = m[1] === '-';
    const key = m[2].toLowerCase();
    const values = splitValues(tok.slice(m[0].length));
    if (values.some((v) => !v.trim())) return bad(`${key}: needs a value (a comma separates values; don't leave one empty)`, raw);

    switch (key) {
      case 'board':
      case 'status':
      case 'assignee':
      case 'sprint':
      case 'parent':
      case 'under':
        query.filters.push({ q: key, not, values });
        break;
      case 'is': {
        const vs = values.map((v) => v.toLowerCase());
        const wrong = vs.find((v) => !(IS_VALUES as readonly string[]).includes(v));
        if (wrong) return bad(`is: takes ${IS_VALUES.join(', ')}`, raw);
        query.filters.push({ q: 'is', not, values: vs as IsValue[] });
        break;
      }
      case 'has':
      case 'no': {
        const vs = values.map((v) => v.toLowerCase());
        const wrong = vs.find((v) => !(HAS_VALUES as readonly string[]).includes(v));
        if (wrong) return bad(`${key}: takes ${HAS_VALUES.join(', ')}`, raw);
        query.filters.push({ q: 'has', not: key === 'no' ? !not : not, values: vs as HasValue[] });
        break;
      }
      case 'due':
      case 'created':
      case 'updated': {
        const cmps = values.map((v) => parseCmp(v, readDate));
        if (cmps.some((c) => !c)) return bad(`${key}: takes YYYY-MM-DD or today, with >, >=, <, <= or a..b`, raw);
        query.filters.push({ q: key, not, values: cmps as Cmp<string>[] });
        break;
      }
      case 'priority': {
        const cmps = values.map((v) => parseCmp(v, readPriority));
        if (cmps.some((c) => !c)) return bad('priority: takes 1, 2 or 3 (3 is highest), with >, >=, <, <= or a..b', raw);
        query.filters.push({ q: 'priority', not, values: cmps as Cmp<number>[] });
        break;
      }
      case 'in': {
        if (not || values.some((v) => v.toLowerCase() !== 'comments')) return bad('in: takes only comments', raw);
        query.inComments = true;
        break;
      }
      case 'sort': {
        if (not || values.length !== 1) return bad('sort: takes one key', raw);
        if (query.sort) return bad('give sort: once', raw);
        const sm = /^([a-z]+)(?:-(asc|desc))?$/.exec(values[0].toLowerCase());
        if (!sm || !(SORT_KEYS as readonly string[]).includes(sm[1])) {
          return bad(`sort: takes ${SORT_KEYS.join(', ')}, optionally with -asc or -desc`, raw);
        }
        const sortKey = sm[1] as SortKey;
        query.sort = { key: sortKey, dir: (sm[2] as SortDir | undefined) ?? DEFAULT_DIR[sortKey] };
        break;
      }
      default:
        query.filters.push({ q: 'field', key, not, values: values.map((v) => (v === '*' ? { any: true } : { any: false, raw: v })) });
    }
  }
  return { ok: true, query };
}
