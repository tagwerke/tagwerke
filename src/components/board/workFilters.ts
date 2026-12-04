// What a board's work view is filtered to (BOARD_FILTERS_PLAN §2, reworked for hide rules).
//
// Pure functions plus one small hook. The filters are applied to the board's outline BEFORE
// grouping and sorting, so every grouping sees the same tasks, and the rules that say
// what a new task starts as live next to the rules that say what is shown — a task added under a
// filter should be one the filter would show.
//
// A filter is a set of RULES, one per dimension (status, sprint, assignee, priority, due date, or a
// custom field). Each rule either shows only its values or hides them. One mode per dimension,
// because both at once say nothing more: "only Doing" already hides every other state. Rules on
// different dimensions all have to pass. A rule can be held with no values, so the mode you picked
// outlives the values you untick; it filters nothing until a value is added.
//
// The search box takes `-word` too: a task whose title or description contains `word` is hidden.

import { useCallback, useEffect, useState } from 'react';
import { ancestorsOf } from '../../store';
import type { DraftFields } from '../../tasks/createTask';
import type { ID, Task } from '../../types';

/** Stand-ins for "no sprint" / "no assignee" inside a filter list. */
export const BACKLOG = 'backlog';
export const UNASSIGNED = 'none';
/** "No priority" inside a priority filter; the others are '1' | '2' | '3'. */
export const NO_PRIORITY = 'none';
/** "No value" for a due date or a custom field. Not a value either can hold. */
export const NO_VALUE = '~none';

/** A dimension a rule filters on: a built-in, or `f:<key>` for a custom field. */
export type FilterDim = 'status' | 'sprint' | 'assignee' | 'priority' | 'due' | `f:${string}`;
export type FilterMode = 'only' | 'hide';
export interface FilterRule {
  mode: FilterMode;
  values: string[];
}
export type FilterRules = Partial<Record<FilterDim, FilterRule>>;
/** A value under a right-click in the table, which the menu offers to show only or hide. */
export interface FilterAt { dim: FilterDim; value: string }

export interface WorkFilters {
  rules: FilterRules;
  /** Search over titles and descriptions; `-word` hides. Remembered for the browser tab only. */
  query: string;
}

export const NO_FILTERS: WorkFilters = { rules: {}, query: '' };

const BUILTIN_DIMS: readonly FilterDim[] = ['status', 'sprint', 'assignee', 'priority', 'due'];
const isDim = (k: string): k is FilterDim => (BUILTIN_DIMS as readonly string[]).includes(k) || /^f:[a-z][a-z0-9_]*$/.test(k);

/** The rules, as entries, skipping empty ones — those hold a mode and nothing else. */
export function activeRules(f: WorkFilters): [FilterDim, FilterRule][] {
  return (Object.entries(f.rules) as [FilterDim, FilterRule | undefined][])
    .filter((e): e is [FilterDim, FilterRule] => !!e[1] && e[1].values.length > 0);
}

export function hasActiveFilters(f: WorkFilters): boolean {
  return activeRules(f).length > 0 || f.query.trim() !== '';
}

/** The value a task has on a dimension, as a filter compares it. */
export function valueOf(t: Task, dim: FilterDim): string {
  switch (dim) {
    case 'status': return t.status;
    case 'sprint': return t.sprintId ?? BACKLOG;
    case 'assignee': return t.assigneeId ?? UNASSIGNED;
    case 'priority': return t.priority ? String(t.priority) : NO_PRIORITY;
    case 'due': return t.date ?? NO_VALUE;
    default: {
      const v = t.fields?.[dim.slice(2)];
      return v == null || v === '' ? NO_VALUE : String(v);
    }
  }
}

/** Lower-case and strip accents, so "cafe" finds "Café". */
function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Split a search into what to find and what to hide. A word starting with `-` hides; the rest is
 * one phrase, found as typed (so "fix login" still means those two words together).
 */
export function parseQuery(query: string): { text: string; exclude: string[] } {
  const words = query.trim().split(/\s+/).filter(Boolean);
  const exclude: string[] = [];
  const keep: string[] = [];
  for (const w of words) {
    if (w.length > 1 && w.startsWith('-')) exclude.push(fold(w.slice(1)));
    else keep.push(w);
  }
  return { text: fold(keep.join(' ')), exclude };
}

const mentions = (t: Task, folded: string): boolean =>
  fold(t.text).includes(folded) || fold(t.description ?? '').includes(folded);

export function matchesFilters(t: Task, f: WorkFilters): boolean {
  for (const [dim, rule] of activeRules(f)) {
    const has = rule.values.includes(valueOf(t, dim));
    if (rule.mode === 'only' ? !has : has) return false;
  }
  const { text, exclude } = parseQuery(f.query);
  if (text && !mentions(t, text)) return false;
  if (exclude.some((w) => mentions(t, w))) return false;
  return true;
}

/** The same filters without one dimension's rule — what a status pill counts against. */
export function without(f: WorkFilters, dim: FilterDim): WorkFilters {
  if (!f.rules[dim]) return f;
  const rules = { ...f.rules };
  delete rules[dim];
  return { ...f, rules };
}

/**
 * The boards page filters by lists that mean "only these" (the store's Filter). Read as rules so
 * both pages share one matcher.
 */
export function filtersFromLists(lists: { assignees?: string[]; statuses?: string[]; priorities?: string[]; sprints?: string[] }): WorkFilters {
  const rules: FilterRules = {};
  const put = (dim: FilterDim, values: string[] | undefined) => { if (values?.length) rules[dim] = { mode: 'only', values }; };
  put('assignee', lists.assignees);
  put('status', lists.statuses);
  put('priority', lists.priorities);
  put('sprint', lists.sprints);
  return { rules, query: '' };
}

// ── editing rules ───────────────────────────────────────────────────────────────────────────────

function withRule(f: WorkFilters, dim: FilterDim, rule: FilterRule | null): WorkFilters {
  const rules = { ...f.rules };
  if (rule) rules[dim] = rule;
  else delete rules[dim];
  return { ...f, rules };
}

/** Show only this value on its dimension: whatever that dimension was filtered to before is replaced. */
export function showOnly(f: WorkFilters, dim: FilterDim, value: string): WorkFilters {
  return withRule(f, dim, { mode: 'only', values: [value] });
}

/**
 * Hide this value. Under a hide rule it joins the hidden ones; under a show-only rule it leaves the
 * shown ones — and when it was the only one shown, the rule turns into hiding it, because a rule
 * that dropped its last value would bring the value straight back.
 */
export function hideValue(f: WorkFilters, dim: FilterDim, value: string): WorkFilters {
  const rule = f.rules[dim];
  if (!rule || rule.mode === 'hide') {
    const values = rule?.values ?? [];
    return values.includes(value) ? f : withRule(f, dim, { mode: 'hide', values: [...values, value] });
  }
  const rest = rule.values.filter((v) => v !== value);
  return withRule(f, dim, rest.length ? { mode: 'only', values: rest } : { mode: 'hide', values: [value] });
}

/** Tick or untick a value in the dimension's current mode; a dimension with no rule starts as show-only. */
export function toggleValue(f: WorkFilters, dim: FilterDim, value: string): WorkFilters {
  const rule = f.rules[dim] ?? { mode: 'only' as const, values: [] };
  const values = rule.values.includes(value) ? rule.values.filter((v) => v !== value) : [...rule.values, value];
  return withRule(f, dim, { mode: rule.mode, values });
}

/** Replace a dimension's values, keeping its mode. */
export function setValues(f: WorkFilters, dim: FilterDim, values: string[]): WorkFilters {
  return withRule(f, dim, { mode: f.rules[dim]?.mode ?? 'only', values });
}

/** Flip a dimension between showing only and hiding its values. The values stay. */
export function setMode(f: WorkFilters, dim: FilterDim, mode: FilterMode): WorkFilters {
  const rule = f.rules[dim];
  if (rule?.mode === mode) return f;
  return withRule(f, dim, { mode, values: rule?.values ?? [] });
}

export function clearDim(f: WorkFilters, dim: FilterDim): WorkFilters {
  return f.rules[dim] ? withRule(f, dim, null) : f;
}

export const modeOf = (f: WorkFilters, dim: FilterDim): FilterMode => f.rules[dim]?.mode ?? 'only';

/**
 * The part of a task's description that a search matched, when its title did not — so a row that
 * matched on text you cannot see says why it is there. Null when the title matched, or nothing did.
 */
export function descriptionMatch(t: Task, query: string): string | null {
  const q = parseQuery(query).text;
  if (!q || fold(t.text).includes(q) || !t.description) return null;
  const at = fold(t.description).indexOf(q);
  if (at < 0) return null;
  const start = Math.max(0, at - 30);
  const text = t.description.slice(start, at + q.length + 50).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${text}${at + q.length + 50 < t.description.length ? '…' : ''}`;
}

/**
 * Apply the filters to the outline.
 *
 * `context` is the set of tasks shown only because a descendant matched. It is filled only when
 * `withContext` is true — an outline, where a sub-task whose parent was filtered out would be drawn
 * indented under nothing. Grouped or sorted views draw no nesting (the Parent column names it), so
 * there is nothing to repair. `pinned` are tasks the user just added: shown whether they match or
 * not, because a task that vanishes the moment you create it reads as a lost write.
 */
export function applyFilters(
  outline: Task[],
  f: WorkFilters,
  tasksById: Record<ID, Task>,
  withContext: boolean,
  pinned: ReadonlySet<ID>,
): { tasks: Task[]; context: Set<ID> } {
  const context = new Set<ID>();
  if (!hasActiveFilters(f) && pinned.size === 0) return { tasks: outline, context };

  const keep = new Set<ID>();
  for (const t of outline) if (pinned.has(t.id) || matchesFilters(t, f)) keep.add(t.id);

  if (withContext) {
    for (const id of [...keep]) {
      for (const a of ancestorsOf(tasksById, id)) {
        if (!keep.has(a.id)) context.add(a.id);
      }
    }
  }
  return { tasks: outline.filter((t) => keep.has(t.id) || context.has(t.id)), context };
}

/**
 * What a task added under these filters starts as, or null when a show-only rule names more than
 * one value (two sprints shown: which one?). Null means the add line is not offered at all, rather
 * than one that would put the task somewhere the user did not choose. Hide rules preset nothing:
 * a new task is pinned on screen whatever it starts as.
 */
export function presetFromFilters(f: WorkFilters): DraftFields | null {
  const only = (dim: FilterDim): string | null | undefined => {
    const r = f.rules[dim];
    if (!r || r.mode !== 'only' || r.values.length === 0) return undefined;
    return r.values.length === 1 ? r.values[0] : null;
  };
  const status = only('status');
  const sprint = only('sprint');
  const priority = only('priority');
  const assignee = only('assignee');
  const due = only('due');
  if (status === null || sprint === null || priority === null || assignee === null || due === null) return null;
  const fields: DraftFields = {};
  if (status !== undefined) fields.status = status;
  if (sprint !== undefined) fields.sprintId = sprint === BACKLOG ? null : sprint;
  if (priority !== undefined) fields.priority = priority === NO_PRIORITY ? null : (Number(priority) as 1 | 2 | 3);
  if (assignee !== undefined) fields.assigneeId = assignee === UNASSIGNED ? null : assignee;
  if (due !== undefined) fields.date = due === NO_VALUE ? null : due;
  return fields;
}

/**
 * Drop values that no longer name anything (a deleted sprint, a removed member, a deleted field).
 * A filter on something that is gone shows an empty board with no control that can be unticked.
 */
export function pruneFilters(
  f: WorkFilters,
  sprintIds: ReadonlySet<ID>,
  memberIds: ReadonlySet<ID>,
  fieldKeys: ReadonlySet<string>,
): WorkFilters {
  let rules: FilterRules | null = null;
  const edit = (): FilterRules => (rules ??= { ...f.rules });
  const keep = (dim: FilterDim, ok: (v: string) => boolean) => {
    const r = f.rules[dim];
    if (!r) return;
    const values = r.values.filter(ok);
    if (values.length !== r.values.length) edit()[dim] = { mode: r.mode, values };
  };
  keep('sprint', (s) => s === BACKLOG || sprintIds.has(s));
  keep('assignee', (a) => a === UNASSIGNED || memberIds.has(a));
  for (const dim of Object.keys(f.rules) as FilterDim[]) {
    if (dim.startsWith('f:') && !fieldKeys.has(dim.slice(2))) delete edit()[dim];
  }
  return rules ? { ...f, rules } : f;
}

// ── persistence ─────────────────────────────────────────────────────────────────────────────────

const KEY = (tabId: ID) => `tw:work-filters:${tabId}`;
/** The search: kept for the browser tab, so it survives going to a task and back, or to another
 *  board, but a query left over from last week does not greet you as an empty board. */
const QUERY_KEY = (tabId: ID) => `tw:work-query:${tabId}`;

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function readRules(raw: unknown): FilterRules {
  const rules: FilterRules = {};
  if (!raw || typeof raw !== 'object') return rules;
  for (const [dim, r] of Object.entries(raw as Record<string, unknown>)) {
    if (!isDim(dim) || !r || typeof r !== 'object') continue;
    const { mode, values } = r as { mode?: unknown; values?: unknown };
    if (mode !== 'only' && mode !== 'hide') continue;
    rules[dim] = { mode, values: strings(values) };
  }
  return rules;
}

function load(tabId: ID): WorkFilters {
  let query = '';
  try { query = sessionStorage.getItem(QUERY_KEY(tabId)) ?? ''; } catch { /* no session storage */ }
  try {
    const raw = localStorage.getItem(KEY(tabId));
    if (!raw) return { rules: {}, query };
    const p = JSON.parse(raw) as { rules?: unknown; sprints?: unknown; assignees?: unknown; statuses?: unknown; priorities?: unknown };
    // Before rules, the four lists were all show-only.
    if (!p.rules) {
      const legacy = filtersFromLists({ sprints: strings(p.sprints), assignees: strings(p.assignees), statuses: strings(p.statuses), priorities: strings(p.priorities) });
      return { ...legacy, query };
    }
    return { rules: readRules(p.rules), query };
  } catch {
    return { rules: {}, query }; // storage refused, or the value is not ours — start unfiltered
  }
}

function save(tabId: ID, f: WorkFilters): void {
  try {
    if (Object.keys(f.rules).length === 0) localStorage.removeItem(KEY(tabId));
    else localStorage.setItem(KEY(tabId), JSON.stringify({ rules: f.rules }));
  } catch { /* a per-viewer convenience; a browser that refuses it just doesn't remember */ }
  try {
    if (f.query) sessionStorage.setItem(QUERY_KEY(tabId), f.query);
    else sessionStorage.removeItem(QUERY_KEY(tabId));
  } catch { /* likewise */ }
}

/**
 * The filters for one board, remembered per board. State carries the board it belongs to, so
 * switching boards reads the new board's filters in the same render rather than flashing the
 * previous board's for one frame.
 */
export function useWorkFilters(tabId: ID): [WorkFilters, (update: (f: WorkFilters) => WorkFilters) => void] {
  const [state, setState] = useState(() => ({ tabId, filters: load(tabId) }));
  if (state.tabId !== tabId) setState({ tabId, filters: load(tabId) });
  const current = state.tabId === tabId ? state.filters : load(tabId);

  useEffect(() => {
    save(state.tabId, state.filters);
  }, [state]);

  const update = useCallback((fn: (f: WorkFilters) => WorkFilters) => {
    setState((s) => {
      const next = fn(s.filters);
      return next === s.filters ? s : { tabId: s.tabId, filters: next };
    });
  }, []);

  return [current, update];
}
