// "What is this part of?" for a sub-task shown outside the board's tree (SUBTASKS_PLAN P5/D10).
//
// Every view except the doc and List's outline mode groups by something that cuts ACROSS a family —
// status columns, assignee, due date — so a parent and its child routinely land in different
// sections. Indentation cannot survive that: there is nothing above the child to indent from. The
// parent's name can, and it works in any grouping, any filter, and even when the parent is
// off-screen.
//
// Shown inline on the title line: `Draft Q3 landing page › Write copy`.

import { useStore } from '../../store';
import { boardTaskPath, navigate } from '../../util/router';
import type { ID } from '../../types';

export function TaskParentPath({ taskId }: { taskId: ID }) {
  const parent = useStore((s) => {
    const parentId = s.tasks[taskId]?.parentTaskId;
    return parentId ? s.tasks[parentId] : undefined;
  });
  if (!parent) return null;

  const label = parent.text || 'Untitled task';
  const open = (e: React.MouseEvent) => {
    // Open the parent itself — a crumb that names a task and lands on its board instead reads as
    // a broken link. Stops propagation so clicking the crumb doesn't also fire the row's own
    // "open this task" handler.
    e.stopPropagation();
    navigate(boardTaskPath(parent.homeTabId, parent.id));
  };

  return (
    <button type="button" className="task-parent-inline" onClick={open} title={`Part of: ${label}`}>
      <span className="task-parent-name">{label}</span>
      <span className="task-parent-sep" aria-hidden>›</span>
    </button>
  );
}
