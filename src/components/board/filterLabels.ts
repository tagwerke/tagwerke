// What a filter rule is called on screen: its dimension ("Sprint") and a value ("Aug 3–9"). One
// place, so the right-click menu, the chips in the bar and the filter menu all say the same thing.

import { useMemo } from 'react';
import { stateIn } from '../../tasks/states';
import { PRIORITY_LABELS } from '../../util/filter';
import { formatDateChip } from '../../util/dates';
import { BACKLOG, NO_PRIORITY, NO_VALUE, UNASSIGNED, type FilterDim } from './workFilters';
import type { BoardField } from '../../../shared/fields';
import type { BoardState, Member, Sprint } from '../../types';

export interface FilterLabels {
  dim(dim: FilterDim): string;
  value(dim: FilterDim, value: string): string;
}

export function useFilterLabels(
  states: readonly BoardState[],
  members: readonly Member[],
  sprints: readonly Sprint[],
  fields: readonly BoardField[],
): FilterLabels {
  return useMemo(() => {
    const memberName = new Map(members.map((m) => [m.id, m.name]));
    const sprintName = new Map(sprints.map((s) => [s.id, s.label]));
    const fieldOf = (dim: FilterDim) => fields.find((f) => `f:${f.key}` === dim);
    return {
      dim(dim) {
        switch (dim) {
          case 'status': return 'Status';
          case 'sprint': return 'Sprint';
          case 'assignee': return 'Assignee';
          case 'priority': return 'Priority';
          case 'due': return 'Due date';
          default: return fieldOf(dim)?.label ?? 'Field';
        }
      },
      value(dim, v) {
        switch (dim) {
          case 'status': return stateIn(states, v).label;
          case 'sprint': return v === BACKLOG ? 'Backlog' : sprintName.get(v) ?? 'a deleted sprint';
          case 'assignee': return v === UNASSIGNED ? 'Unassigned' : memberName.get(v) ?? 'a former member';
          case 'priority': return v === NO_PRIORITY ? 'No priority' : PRIORITY_LABELS[Number(v) as 1 | 2 | 3] ?? v;
          case 'due': return v === NO_VALUE ? 'No due date' : formatDateChip(v);
          default: return v === NO_VALUE ? `No ${fieldOf(dim)?.label ?? 'value'}` : v;
        }
      },
    };
  }, [states, members, sprints, fields]);
}
