// The board's filter bar (BOARD_FILTERS_PLAN, reworked for hide rules).
//
// Search first, with the sprint, assignee and priority filters behind the button at its right
// edge; then the status pills; then one chip per other rule, so a filter made from a right-click
// on the table says it is there and can be undone where you see it; then Clear and whatever the
// caller puts at the end (the view switcher).
//
// Every dimension either shows only its values or hides them (workFilters). The status pills
// follow their dimension's mode: the toggle before them flips it, and Alt+click hides one state
// whatever the mode. In the menu each row has the same Only / Hide switch.

import { useMemo, type ReactNode } from 'react';
import { FilterSearch } from '../common/FilterSearch';
import { MultiSelect } from '../common/MultiSelect';
import { Segmented } from '../common/Segmented';
import { PRIORITY_LABELS } from '../../util/filter';
import { newestFirst } from '../../util/sprints';
import { stateStyle } from '../../tasks/states';
import { visible as visibleStates } from '../../../shared/status';
import type { FilterLabels } from './filterLabels';
import {
  activeRules, BACKLOG, clearDim, hasActiveFilters, hideValue, matchesFilters, modeOf, NO_FILTERS, setMode, setValues,
  toggleValue, UNASSIGNED, without, type FilterDim, type FilterMode, type WorkFilters,
} from './workFilters';
import type { BoardSettingsSection, BoardState, Member, Sprint, Task } from '../../types';

const PRIORITIES = ['1', '2', '3'] as const;
/** The dimensions the menu has a row of its own for; status has the pills. */
const MENU_DIMS: readonly FilterDim[] = ['sprint', 'assignee', 'priority'];
const MODES = [{ value: 'only', label: 'Only' }, { value: 'hide', label: 'Hide' }] as const;

export function WorkFilterBar({
  filters, onFilters, outline, states, members, sprints, labels, isAdmin, onSettings, end,
}: {
  filters: WorkFilters;
  onFilters: (update: (f: WorkFilters) => WorkFilters) => void;
  /** Every task on the board, for the status pills' counts. */
  outline: readonly Task[];
  states: readonly BoardState[];
  members: readonly Member[];
  sprints: readonly Sprint[];
  labels: FilterLabels;
  isAdmin: boolean;
  /** Each list ends in a link to where that list is kept, in board settings. */
  onSettings: (section: BoardSettingsSection) => void;
  /** After Clear, at the far end of the bar. */
  end: ReactNode;
}) {
  const setQuery = (query: string) => onFilters((f) => (f.query === query ? f : { ...f, query }));
  const rules = activeRules(filters);
  // How many of the search box's menu filters are on shows on its button, open or not. Status has
  // its pills in the bar, so it is not one of them.
  const menuCount = rules.filter(([dim]) => dim !== 'status').length;
  const clearMenuFilters = () => onFilters((f) => ({ ...f, rules: f.rules.status ? { status: f.rules.status } : {} }));

  const sprintOptions = useMemo(() => [
    { value: BACKLOG, label: 'Backlog' },
    ...newestFirst([...sprints]).map((s) => ({ value: s.id, label: s.isCurrent ? `${s.label} · now` : s.label })),
  ], [sprints]);
  const assigneeOptions = useMemo(() => [
    ...members.map((m) => ({ value: m.id, label: m.name })),
    { value: UNASSIGNED, label: 'Unassigned' },
  ], [members]);

  // Each pill counts what the OTHER filters leave, so it says what pressing it would show.
  const statusCounts = useMemo(() => {
    const others = without(filters, 'status');
    const counts = new Map<string, number>();
    for (const t of outline) if (matchesFilters(t, others)) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
    return counts;
  }, [outline, filters]);

  const statusMode = modeOf(filters, 'status');
  const statusValues = filters.rules.status?.values ?? [];
  const otherRules = rules.filter(([dim]) => dim !== 'status');
  // Rules the menu has no picker for — a due date or a custom field, made from a right-click.
  const extraRules = otherRules.filter(([dim]) => !MENU_DIMS.includes(dim));

  return (
    <div className="work-toolbar">
      <FilterSearch
        query={filters.query}
        onQuery={setQuery}
        label="Search titles and descriptions"
        menuTitle="Sprint, assignee and priority filters"
        menuCount={menuCount}
        onClearMenu={clearMenuFilters}
      >
        {/* The sprint filter is always offered once a board has sprints: a filter you cannot
            reach is a bug, and a board whose work is all in the backlog reads as an empty board. */}
        {sprints.length > 0 && (
          <FilterRow label="Sprint" mode={modeOf(filters, 'sprint')} onMode={(m) => onFilters((f) => setMode(f, 'sprint', m))}>
            <MultiSelect
              label="Filter by sprint"
              noun="sprints"
              options={sprintOptions}
              selected={filters.rules.sprint?.values ?? []}
              onChange={(v) => onFilters((f) => setValues(f, 'sprint', v))}
              footer={{ label: 'Manage sprints…', onSelect: () => onSettings('sprints') }}
            />
          </FilterRow>
        )}
        {members.length > 0 && (
          <FilterRow label="Assignee" mode={modeOf(filters, 'assignee')} onMode={(m) => onFilters((f) => setMode(f, 'assignee', m))}>
            <MultiSelect
              label="Filter by assignee"
              noun="people"
              options={assigneeOptions}
              selected={filters.rules.assignee?.values ?? []}
              onChange={(v) => onFilters((f) => setValues(f, 'assignee', v))}
              footer={{ label: isAdmin ? 'Invite someone…' : 'See who’s on this board…', onSelect: () => onSettings('people') }}
            />
          </FilterRow>
        )}
        <FilterRow label="Priority" mode={modeOf(filters, 'priority')} onMode={(m) => onFilters((f) => setMode(f, 'priority', m))}>
          <div className={`work-filter-pills ${modeOf(filters, 'priority') === 'hide' ? 'is-hiding' : ''}`}>
            {PRIORITIES.map((p) => (
              <button
                key={p}
                type="button"
                className={`pill pill-priority p${p}`}
                aria-pressed={filters.rules.priority?.values.includes(p) ?? false}
                onClick={() => onFilters((f) => toggleValue(f, 'priority', p))}
                title={`${PRIORITY_LABELS[Number(p) as 1 | 2 | 3]} priority`}
              >
                {PRIORITY_LABELS[Number(p) as 1 | 2 | 3]}
              </button>
            ))}
          </div>
        </FilterRow>
        {extraRules.map(([dim, rule]) => (
          <FilterRow key={dim} label={labels.dim(dim)} mode={rule.mode} onMode={(m) => onFilters((f) => setMode(f, dim, m))}>
            <div className={`work-filter-tags ${rule.mode === 'hide' ? 'is-hiding' : ''}`}>
              {rule.values.map((v) => (
                <span key={v} className="work-filter-tag">
                  <span className="work-filter-tag-text">{labels.value(dim, v)}</span>
                  <button type="button" className="work-filter-tag-x" aria-label={`Remove ${labels.value(dim, v)}`} onClick={() => onFilters((f) => toggleValue(f, dim, v))}>×</button>
                </span>
              ))}
            </div>
          </FilterRow>
        ))}
        <p className="work-filter-hint">
          Right-click a cell in the table to show only its value or hide it. In the search, <kbd>-word</kbd> hides tasks that mention it.
        </p>
        <div className="work-filter-foot">
          <button type="button" className="btn tiny ghost" onClick={() => onSettings('table')}>
            Table columns…
          </button>
        </div>
      </FilterSearch>

      <div className={`work-status-pills ${statusMode === 'hide' ? 'is-hiding' : ''}`} role="group" aria-label={statusMode === 'hide' ? 'Hide statuses' : 'Show only statuses'}>
        <button
          type="button"
          className="work-status-mode"
          aria-label={statusMode === 'hide' ? 'Status pills hide. Switch to show only' : 'Status pills show only. Switch to hide'}
          title={statusMode === 'hide'
            ? 'A pressed status is hidden. Click to make the pills show only the pressed statuses instead.'
            : 'A pressed status is the only kind shown. Click to make the pills hide the pressed statuses instead. (Alt+click a status hides it either way.)'}
          onClick={() => onFilters((f) => setMode(f, 'status', statusMode === 'hide' ? 'only' : 'hide'))}
        >
          <EyeIcon off={statusMode === 'hide'} />
          {statusMode === 'hide' ? 'Hide' : 'Only'}
        </button>
        {visibleStates([...states]).map((st) => {
          const pressed = statusValues.includes(st.key);
          return (
            <button
              key={st.key}
              type="button"
              className="pill md work-status-pill"
              style={stateStyle(st)}
              aria-pressed={pressed}
              title={st.description ?? (statusMode === 'hide'
                ? `${pressed ? 'Show' : 'Hide'} ${st.label}`
                : `Show only ${st.label} — Alt+click to hide it`)}
              onClick={(e) => onFilters((f) => (e.altKey && statusMode === 'only' ? hideValue(f, 'status', st.key) : toggleValue(f, 'status', st.key)))}
            >
              <span className="list-dot" aria-hidden />
              {st.label}
              <span className="work-status-count">{statusCounts.get(st.key) ?? 0}</span>
            </button>
          );
        })}
      </div>

      {otherRules.length > 0 && (
        <div className="work-chips" role="group" aria-label="Other filters">
          {otherRules.map(([dim, rule]) => {
            const names = rule.values.map((v) => labels.value(dim, v));
            return (
              <span key={dim} className={`work-chip ${rule.mode === 'hide' ? 'is-hiding' : ''}`}>
                <span className="work-chip-dim">{labels.dim(dim)}</span>
                <button
                  type="button"
                  className="work-chip-mode"
                  title={rule.mode === 'hide' ? 'Show only these instead' : 'Hide these instead'}
                  onClick={() => onFilters((f) => setMode(f, dim, rule.mode === 'hide' ? 'only' : 'hide'))}
                >
                  {rule.mode === 'hide' ? 'is not' : 'is'}
                </button>
                <span className="work-chip-values" title={names.join(', ')}>
                  {names.length > 2 ? `${names[0]} +${names.length - 1}` : names.join(', ')}
                </span>
                <button type="button" className="work-chip-x" aria-label={`Clear the ${labels.dim(dim).toLowerCase()} filter`} onClick={() => onFilters((f) => clearDim(f, dim))}>
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="scope-right">
        {hasActiveFilters(filters) && <button type="button" className="scope-clear" onClick={() => onFilters(() => NO_FILTERS)}>Clear</button>}
        {end}
      </div>
    </div>
  );
}

function FilterRow({ label, mode, onMode, children }: {
  label: string;
  mode: FilterMode;
  onMode: (mode: FilterMode) => void;
  children: ReactNode;
}) {
  return (
    <div className="work-filter-row">
      <span>{label}</span>
      <div className="work-filter-ctl">
        <Segmented options={MODES} value={mode} onChange={onMode} label={`${label}: show only or hide`} className="work-filter-mode" />
        {children}
      </div>
    </div>
  );
}

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      {off && <path d="M2.5 13.5l11-11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />}
    </svg>
  );
}
