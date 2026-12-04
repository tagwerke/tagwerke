import { create } from 'zustand';
import { useMemo } from 'react';
import { nanoid } from 'nanoid';
import type { BlockFilter, BoardField, BoardSettings, BoardSettingsSection, BoardState, BoardView, CalendarEvent, DocumentDTO, Filter, ID, PlannerMode, Project, RootState, RsvpStatus, Tab, Task } from './types';
import { DEFAULT_COLUMNS, type FieldValue } from '../shared/fields';
import { nextColor } from './util/color';
import { todayISO } from './util/dates';
import { dlog, sid } from './util/dlog';
import { api, ApiError, enqueue } from './api/client';
import { compareRank, rankAfter, rankBetween } from '../shared/rank';
import { MAX_TASK_DEPTH } from '../shared/tree';
import { DEFAULT_STATES, firstDoneKey, isDone, isTerminal, startKey } from '../shared/status';
import type { Wallpaper } from '../shared/wallpaper';
import { readBoardView, writeBoardView } from './util/boardPrefs';

export function nextPosition(orders: number[]): number {
  return orders.length ? Math.max(...orders) + 1 : 0;
}

/** A task's siblings — same board, same parent — in rank order. The unit every reorder works over. */
export function siblingsOf(tasks: Record<ID, Task>, homeTabId: ID, parentTaskId: ID | undefined): Task[] {
  const key = parentTaskId ?? null;
  return Object.values(tasks)
    .filter((t) => t.homeTabId === homeTabId && (t.parentTaskId ?? null) === key)
    .sort(compareRank);
}

/** Append-position rank for a new task among its siblings (SUBTASKS_PLAN D4). */
function nextRank(tasks: Record<ID, Task>, homeTabId: ID, parentTaskId: ID | undefined): string {
  const ranked = siblingsOf(tasks, homeTabId, parentTaskId).filter((t) => t.rank);
  return rankAfter(ranked.length ? ranked[ranked.length - 1].rank : null);
}

/**
 * A board's tasks in depth-first OUTLINE order: parents before their children, siblings by rank.
 *
 * This is the board's one true order (SUBTASKS_PLAN D4). The doc renders it, List's outline mode
 * renders it, and each Kanban column sorts its own subset by it — which is what makes a family
 * cluster inside a column instead of scattering, without the column needing to know anything about
 * the tree. Returns an index map alongside the list so a filtered view can sort by `order.get(id)`.
 *
 * A child whose parent is missing from the board (trashed, or a dropped write) is treated as a
 * root rather than dropped — an orphan must still render somewhere. Genuine cycles are caught by
 * the `seen` guard and appended at the end.
 */
export function outlineOrder(tasks: Record<ID, Task>, tabId: ID): { list: Task[]; order: Map<ID, number> } {
  const mine = Object.values(tasks).filter((t) => t.homeTabId === tabId);
  const present = new Set(mine.map((t) => t.id));
  const byParent = new Map<ID | null, Task[]>();
  for (const t of mine) {
    // An unknown parent means "no parent here" — bucket the task as a root so it stays visible.
    const key = t.parentTaskId && present.has(t.parentTaskId) ? t.parentTaskId : null;
    const list = byParent.get(key) ?? [];
    list.push(t);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) list.sort(compareRank);

  const out: Task[] = [];
  const seen = new Set<ID>();
  const walk = (parent: ID | null, depth: number): void => {
    if (depth > MAX_TASK_DEPTH + 1) return; // corruption guard; the server bounds real depth
    for (const t of byParent.get(parent) ?? []) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
      walk(t.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const t of mine) if (!seen.has(t.id)) out.push(t); // cycle survivors

  const order = new Map<ID, number>();
  out.forEach((t, i) => order.set(t.id, i));
  return { list: out, order };
}

/** How deeply `id` is nested (0 = a root). Walks ancestors; bounded, so a cycle can't hang it. */
export function taskDepth(tasks: Record<ID, Task>, id: ID): number {
  let depth = 0;
  let cur = tasks[id]?.parentTaskId;
  const seen = new Set<ID>([id]);
  while (cur && !seen.has(cur) && depth <= MAX_TASK_DEPTH + 1) {
    seen.add(cur);
    depth++;
    cur = tasks[cur]?.parentTaskId;
  }
  return depth;
}

/** Ancestors of `id`, nearest parent first. Powers the `Parent › Child` breadcrumb. */
export function ancestorsOf(tasks: Record<ID, Task>, id: ID): Task[] {
  const out: Task[] = [];
  const seen = new Set<ID>([id]);
  let cur = tasks[id]?.parentTaskId;
  while (cur && !seen.has(cur) && out.length <= MAX_TASK_DEPTH + 1) {
    seen.add(cur);
    const parent = tasks[cur];
    if (!parent) break;
    out.push(parent);
    cur = parent.parentTaskId;
  }
  return out;
}

/** Direct children of `id`, in rank order. */
export function childrenOf(tasks: Record<ID, Task>, id: ID): Task[] {
  return Object.values(tasks)
    .filter((t) => t.parentTaskId === id)
    .sort(compareRank);
}

/** Roll-up of a task's sub-tasks, for the progress strip (SUBTASKS_PLAN D6 — derived, never stored).
 *  Counts EVERY descendant, not just direct children: the question a parent row answers is "is this
 *  deliverable moving", and work two levels down still counts as work on it. */
export interface SubtaskStats {
  total: number;
  /** Descendants in a `done`-category state. */
  done: number;
  /** Count per state key; a key with no tasks is absent. */
  byStatus: Record<string, number>;
}

export function subtaskStats(tasks: Record<ID, Task>, id: ID, states: readonly BoardState[]): SubtaskStats {
  const byStatus: Record<string, number> = {};
  const kids = descendantsOf(tasks, id);
  let done = 0;
  for (const k of kids) {
    byStatus[k.status] = (byStatus[k.status] ?? 0) + 1;
    if (isDone(states, k.status)) done++;
  }
  return { total: kids.length, done, byStatus };
}

/** Every descendant of `id` (children, grandchildren, …) in outline order. */
export function descendantsOf(tasks: Record<ID, Task>, id: ID): Task[] {
  const out: Task[] = [];
  const seen = new Set<ID>([id]);
  const walk = (parentId: ID, depth: number): void => {
    if (depth > MAX_TASK_DEPTH + 1) return;
    for (const child of childrenOf(tasks, parentId)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      out.push(child);
      walk(child.id, depth + 1);
    }
  };
  walk(id, 0);
  return out;
}

interface Actions {
  createProject(name: string, color?: string): Project;
  renameProject(id: ID, name: string): void;
  recolorProject(id: ID, color: string): void;
  deleteProject(id: ID): void;

  createTab(projectId: ID, name: string): Tab;
  renameTab(id: ID, name: string): void;
  setTabLocation(id: ID, location: string): void;
  /** Move a board to another project, from inside the board itself. */
  setTabProject(id: ID, projectId: ID): void;
  setTabSettings(id: ID, settings: BoardSettings): void;
  setTabStarred(id: ID, starred: boolean): void;
  /** Set (or with null, clear) the caller's own wallpaper for a board. */
  setTabWallpaper(id: ID, wallpaper: Wallpaper | null): void;
  setTabDoc(id: ID, doc: unknown): void;
  deleteTab(id: ID): void;
  /** Replace a board's state list (a `board-states` frame, or an admin's own edit). */
  setBoardStates(tabId: ID, states: BoardState[]): void;
  /** Replace a board's custom fields and table columns (a `board-fields` frame, or an admin's own edit). */
  setBoardFields(tabId: ID, fields: BoardField[], columns: string[]): void;
  setActiveTab(id: ID | null): void;
  setBoardView(view: BoardView): void;
  /** Open the open board's settings at a section, or close them with null. */
  setBoardSettings(section: BoardSettingsSection | null): void;
  /** Open a board's settings at a section from anywhere — another board, a task page, the
   *  calendar, a search result. Every "Edit states…" / "Invite someone…" link goes through this. */
  openBoardSettings(tabId: ID, section: BoardSettingsSection): void;

  // Sprints (SPRINTS_PLAN.md). Rename/delete/setCurrent, matching renameTab/deleteTab/
  // setTabStarred's shape: optimistic local mutate + durable-outbox persist.
  renameSprint(id: ID, label: string): void;
  /** true = make this the board's current sprint (server enforces the one-current invariant).
   *  false = un-set THIS one, possibly leaving the board with no current sprint at all —
   *  the "up to me to uncheck it" behavior the data model was built for. */
  setSprintCurrent(tabId: ID, id: ID, isCurrent: boolean): void;
  removeSprint(id: ID): void;

  /** Open/close the task page (`/b/:boardId/task/:taskId`). Independent of activeTabId. */
  setOpenTask(id: ID | null): void;

  upsertTask(t: Partial<Task> & { id: ID; homeTabId: ID; text: string }): Task;
  setTaskMeta(id: ID, meta: Partial<Pick<Task, 'date' | 'priority' | 'owner' | 'status' | 'assigneeId' | 'rank' | 'sprintId' | 'description'>>): void;
  setTaskText(id: ID, text: string): void;
  /** Set one custom field value, or clear it with null. persist.ts sends only the keys that changed. */
  setTaskField(id: ID, key: string, value: FieldValue | null): void;
  /** Re-parent a task. Always assigns a rank in the new sibling group (append unless given). */
  setTaskParent(id: ID, parentTaskId: ID | undefined, rank?: string): void;
  /**
   * Reorder and/or re-parent by dropping between two known neighbours. One row changes.
   * `parentTaskId`: an id nests it there, `null` makes it a top-level task, and OMITTING it keeps
   * the parent it has (a pure reorder). Root-ness is a real destination, so it needs a value of its
   * own — `undefined` already means "don't touch this".
   */
  moveTask(id: ID, to: { parentTaskId?: ID | null; before?: ID; after?: ID }): void;
  setTaskStatus(id: ID, status: string): void;
  /** Accept the offer to mark a completed parent's open sub-tasks done too (SUBTASKS_PLAN D5). */
  /** One cascade offer covering a whole selection (NOTES_SPLIT_PLAN §N3.1). */
  offerCascadeFor(ids: ID[]): void;
  applyCascadeDone(): void;
  /** Decline it — the parent stays done and its sub-tasks stay as they are. */
  dismissCascade(): void;
  setTaskAssignee(id: ID, assigneeId: ID | undefined): void;
  toggleTaskDone(id: ID): void;
  deleteTask(id: ID): void;
  deleteOrphanTasks(homeTabId: ID, keepIds: Set<ID>): void;

  // Calendar UI state (day/week cursor + open flag; the planner* names are retained).
  setPlannerOpen(open: boolean): void;
  setPlannerDate(date: string): void;
  setPlannerMode(mode: PlannerMode): void;

  // Calendar — events for the current window (own board-less + member boards). Reads via
  // setEvents; writes are optimistic + durable-outbox. See src/components/calendar.
  setEvents(events: CalendarEvent[]): void;
  createEvent(input: { tabId?: ID | null; title?: string | null; start: string | null; end: string | null; allDay?: boolean; filter?: BlockFilter | null; createdBy?: ID | null }): CalendarEvent;
  updateEvent(id: ID, patch: Partial<Omit<CalendarEvent, 'id' | 'createdBy' | 'occurrences'>>): void;
  deleteEvent(id: ID): void;
  rsvpEvent(id: ID, occurrenceDate: string, userId: ID, status: RsvpStatus): void;

  setFilter(patch: Partial<Filter>): void;
  resetFilter(): void;

  /** Nudge a task's comment-count badge (COMMENTS_PLAN.md D9). Called when a comment is posted
   *  or deleted, locally or by a peer, so the badge moves without a state re-pull. */
  bumpCommentCount(taskId: ID, delta: number): void;
  /** Set a task's comment count outright — used after loading a thread, which is authoritative. */
  setCommentCount(taskId: ID, count: number): void;

  cleanupEmptyTasks(): number;

  // `keepTaskIds` = tasks with an un-acked local write; their local value is preserved so a
  // resync/repull can't revert an optimistic edit the server hasn't seen yet.
  hydrate(state: RootState, keepTaskIds?: Set<ID>): void;

  reset(): void;
}

/**
 * Files attached to a board (CONTRACT_TO_PROJECT_PLAN §5a). Deliberately NOT part of RootState:
 * a board's file list is fetched on demand — only when its Files view or a task page on it opens —
 * and `hydrate()` replaces RootState wholesale, which has no business discarding a list that
 * nothing in /api/state carries. Same reasoning as the comment threads in useComments; it lives
 * here rather than in its own store only because there is no second surface that needs it.
 *
 * ONE list per board, holding the board's task-attached files too (the list route returns them —
 * `?taskId=` only narrows it). The task page filters client-side, so a task strip and a board
 * strip open in the same session cannot disagree, and a live frame updates both at once.
 */
interface DocumentsSlice {
  /** Loaded file lists, keyed by board id, newest first (the list route's own order). */
  documentsByBoard: Record<ID, DocumentDTO[]>;
  /** Boards whose list is being fetched right now. */
  documentsLoading: Record<ID, boolean>;
  /** Last load/delete error per board, shown inline on the strip. */
  documentsError: Record<ID, string | null>;

  /** Pull a board's files. Authoritative — it replaces whatever was held for that board. */
  loadDocuments(boardId: ID): Promise<void>;
  /** Put a freshly uploaded row in front. Called after the upload RESOLVES, never before (D1). */
  addDocument(doc: DocumentDTO): void;
  /** Delete a file: optimistic locally, durable-outbox on the wire, like any other small write. */
  removeDocument(boardId: ID, id: ID): Promise<void>;
  /** Set (or clear) a board's inline error — the strip's upload failures surface through here. */
  setDocumentsError(boardId: ID, error: string | null): void;
  /** Apply a live `document` frame from the socket. Idempotent; ignores boards never loaded. */
  receiveDocument(action: 'create' | 'delete' | 'extracted', doc?: DocumentDTO, documentId?: ID): void;
}

interface DocLike { type: string; text?: string; attrs?: Record<string, unknown>; content?: DocLike[] }

const initialFilter: Filter = {
  projectIds: [],
  assignees: [],
  statuses: [],
  priorities: [],
  query: '',
};

function makeInitial(): RootState {
  const defaultProjectId = nanoid();
  const personalProjectId = nanoid();
  const sampleTabId = nanoid();
  const personalTabId = nanoid();

  const projects: Record<ID, Project> = {
    [defaultProjectId]: { id: defaultProjectId, name: 'Work', color: '#7c3aed', order: 0 },
    [personalProjectId]: { id: personalProjectId, name: 'Personal', color: '#0ea5e9', order: 1 },
  };

  const sample: Tab = {
    id: sampleTabId,
    projectId: defaultProjectId,
    name: 'Inbox',
    order: 0,
    starred: true,
    type: 'normal',
    docJSON: undefined,
    tableColumns: DEFAULT_COLUMNS,
  };

  const personal: Tab = {
    id: personalTabId,
    projectId: personalProjectId,
    name: 'Errands',
    order: 1,
    starred: false,
    type: 'normal',
    docJSON: undefined,
    tableColumns: DEFAULT_COLUMNS,
  };

  return {
    projects,
    tabs: { [sampleTabId]: sample, [personalTabId]: personal },
    tasks: {},
    events: {},
    membersByBoard: {},
    sprintsByBoard: {},
    statesByBoard: {},
    fieldsByBoard: {},
    commentCounts: {},
    projectOrder: [defaultProjectId, personalProjectId],
    tabOrder: [sampleTabId, personalTabId],
    starredRowOrder: [sampleTabId],
    activeTabId: null,
    boardView: 'table',
    boardSettings: null,
    openTaskId: null,
    pendingCascade: null,
    plannerOpen: false,
    plannerDate: todayISO(),
    plannerMode: 'day',
    filter: initialFilter,
  };
}

export const useStore = create<RootState & Actions & DocumentsSlice>()((set, get) => {
  // Patch one task in place, no-op if it no longer exists.
  const patchTask = (id: ID, patch: Partial<Task>) =>
    set((s) => (s.tasks[id] ? { tasks: { ...s.tasks, [id]: { ...s.tasks[id], ...patch } } } : s));

  // A board's states, or the defaults while they haven't arrived (an optimistically created board
  // gets its seeded rows with the next re-pull; the seeds ARE the defaults, so this is exact).
  // src/tasks/states.ts is the UI's version of this; the store can't import it without a cycle.
  const statesFor = (tabId: ID): readonly BoardState[] => get().statesByBoard[tabId] ?? DEFAULT_STATES;
  const terminal = (t: Task): boolean => isTerminal(statesFor(t.homeTabId), t.status);

  /**
   * Completing a parent that still has open sub-tasks: warn, never block (SUBTASKS_PLAN D5).
   *
   * The parent's status is NOT derived from its children — a deliverable can legitimately be done
   * while a follow-up sits open beneath it. So the parent's own status is already applied by the time this
   * runs; all this does is offer to sweep the rest, which is the thing everyone wants and almost
   * nobody implements. Declining is a real answer, not a nag to be repeated.
   */
  const offerCascade = (id: ID, next: string): void => {
    const t = get().tasks[id];
    if (!t || !isDone(statesFor(t.homeTabId), next)) return;
    const open = descendantsOf(get().tasks, id).filter((d) => !terminal(d));
    if (open.length) set({ pendingCascade: { taskIds: [id], count: open.length } });
  };

  return {
      ...makeInitial(),
      documentsByBoard: {},
      documentsLoading: {},
      documentsError: {},

      createProject(name, color) {
        const id = nanoid();
        const used = Object.values(get().projects).map((p) => p.color);
        const position = nextPosition(Object.values(get().projects).map((p) => p.order));
        const project: Project = { id, name, color: color ?? nextColor(used), order: position };
        set((s) => ({
          projects: { ...s.projects, [id]: project },
          projectOrder: [...s.projectOrder, id],
        }));
        enqueue(() => api.projects.create({ id, name: project.name, color: project.color, position }));
        return project;
      },
      renameProject(id, name) {
        // Local only — the PATCH is emitted by the debounced differ (api/persist.ts). A name is
        // typed a character at a time, and one write per keystroke meant one audit row per
        // keystroke; the intermediate "" would also be rejected and repull over the edit.
        set((s) => ({ projects: { ...s.projects, [id]: { ...s.projects[id], name } } }));
      },
      recolorProject(id, color) {
        set((s) => ({ projects: { ...s.projects, [id]: { ...s.projects[id], color } } }));
        enqueue(() => api.projects.update(id, { color }));
      },
      deleteProject(id) {
        const canDelete = get().projectOrder.length > 1;
        set((s) => {
          if (s.projectOrder.length <= 1) return s;
          const fallbackProjectId = s.projectOrder.find((pid) => pid !== id);
          if (!fallbackProjectId) return s;

          const projects = { ...s.projects };
          delete projects[id];

          const tabs = { ...s.tabs };
          const tabsToDelete: ID[] = [];
          for (const t of Object.values(s.tabs)) {
            if (t.projectId !== id) continue;
            tabsToDelete.push(t.id);
            delete tabs[t.id];
          }

          const tasks = { ...s.tasks };
          for (const tid of tabsToDelete) {
            for (const task of Object.values(tasks)) {
              if (task.homeTabId === tid) delete tasks[task.id];
            }
          }
          return {
            projects,
            tabs,
            tasks,
            projectOrder: s.projectOrder.filter((pid) => pid !== id),
            tabOrder: s.tabOrder.filter((tid) => !tabsToDelete.includes(tid)),
            starredRowOrder: s.starredRowOrder.filter((tid) => !tabsToDelete.includes(tid)),
            activeTabId: s.activeTabId && tabsToDelete.includes(s.activeTabId) ? null : s.activeTabId,
          };
        });
        if (canDelete) enqueue(() => api.projects.remove(id));
      },

      createTab(projectId, name) {
        const id = nanoid();
        const position = nextPosition(Object.values(get().tabs).map((t) => t.order));
        // The creator is always the board's admin (routes/tabs.ts). Without the role here the board
        // read as view-only until the next full state pull — an empty table with no add line.
        const tab: Tab = {
          id, projectId, name, order: position, starred: false, type: 'normal', role: 'admin',
          tableColumns: DEFAULT_COLUMNS, // the server's default for a new board (migration 0042)
        };
        set((s) => ({
          tabs: { ...s.tabs, [id]: tab },
          tabOrder: [...s.tabOrder, id],
        }));
        dlog('store', `createTab board=${sid(id)} "${name}" → optimistic + enqueue POST /api/tabs (async outbox)`);
        enqueue(() => api.tabs.create({ id, projectId, name, position, starred: false, type: 'normal' }));
        return tab;
      },
      renameTab(id, name) {
        // Local only — the PATCH is emitted by the debounced differ (api/persist.ts). See
        // renameProject above for why.
        set((s) => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], name, updatedAt: Date.now() } } }));
      },
      setTabProject(id, projectId) {
        set((s) => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], projectId } } }));
        enqueue(() => api.tabs.update(id, { projectId }));
      },
      setTabLocation(id, location) {
        set((s) => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], location } } }));
        enqueue(() => api.tabs.update(id, { location }));
      },
      setTabSettings(id, settings) {
        set((s) => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], settings } } }));
        // Send explicit values so the server replaces (a null clears restrictDelete) rather
        // than partial-merging, keeping the persisted bag exactly what the UI shows.
        enqueue(() =>
          api.tabs.update(id, {
            settings: { restrictDelete: settings.restrictDelete ?? null },
          }),
        );
      },
      setTabStarred(id, starred) {
        set((s) => {
          const star = starred
            ? Array.from(new Set([...s.starredRowOrder, id]))
            : s.starredRowOrder.filter((tid) => tid !== id);
          return {
            tabs: { ...s.tabs, [id]: { ...s.tabs[id], starred } },
            starredRowOrder: star,
          };
        });
        const starredPosition = starred ? get().starredRowOrder.indexOf(id) : null;
        enqueue(() => api.tabs.update(id, { starred, starredPosition }));
      },
      setTabWallpaper(id, wallpaper) {
        set((s) => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], wallpaper: wallpaper ?? undefined } } }));
        enqueue(() => api.tabs.update(id, { wallpaper }));
      },
      setTabDoc(id, doc) {
        // docJSON is persisted by the subscription differ in src/api/persist.ts.
        set((s) => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], docJSON: doc, updatedAt: Date.now() } } }));
      },
      deleteTab(id) {
        set((s) => {
          const tabs = { ...s.tabs };
          delete tabs[id];
          const tasks = { ...s.tasks };
          let openTaskId = s.openTaskId;
          for (const task of Object.values(tasks)) {
            if (task.homeTabId === id) {
              if (task.id === openTaskId) openTaskId = null;
              delete tasks[task.id];
            }
          }
          const sprintsByBoard = { ...s.sprintsByBoard };
          delete sprintsByBoard[id];
          const statesByBoard = { ...s.statesByBoard };
          delete statesByBoard[id];
          const fieldsByBoard = { ...s.fieldsByBoard };
          delete fieldsByBoard[id];
          return {
            tabs,
            tasks,
            sprintsByBoard,
            statesByBoard,
            fieldsByBoard,
            openTaskId,
            tabOrder: s.tabOrder.filter((tid) => tid !== id),
            starredRowOrder: s.starredRowOrder.filter((tid) => tid !== id),
            activeTabId: s.activeTabId === id ? null : s.activeTabId,
          };
        });
        enqueue(() => api.tabs.remove(id));
      },
      setBoardStates(tabId, states) {
        set((s) => ({ statesByBoard: { ...s.statesByBoard, [tabId]: states } }));
      },
      setBoardFields(tabId, fields, columns) {
        set((s) => ({
          fieldsByBoard: { ...s.fieldsByBoard, [tabId]: fields },
          tabs: s.tabs[tabId] ? { ...s.tabs, [tabId]: { ...s.tabs[tabId], tableColumns: columns } } : s.tabs,
        }));
      },
      setActiveTab(id) {
        // Any board / space / home selection also leaves the calendar (they share the main content
        // area) and closes an open task page — it belonged to wherever we're navigating away from.
        // The view is the one this board was last left on (boardPrefs), so coming back from
        // another board or the calendar does not drop you on the table every time.
        set({ activeTabId: id, boardView: id ? readBoardView(id) : 'table', plannerOpen: false, openTaskId: null, boardSettings: null });
      },
      offerCascadeFor(ids) {
        // The bulk counterpart of offerCascade: ONE offer for the whole selection. Calling the
        // single-task version per id would overwrite this slot N-1 times and silently lose every
        // prompt but the last (NOTES_SPLIT_PLAN §N3.1).
        const tasks = get().tasks;
        const parents: ID[] = [];
        const seen = new Set<ID>();
        let count = 0;
        for (const id of ids) {
          const open = descendantsOf(tasks, id).filter((t) => {
            return !terminal(t) && !seen.has(t.id);
          });
          if (!open.length) continue;
          for (const t of open) seen.add(t.id);
          parents.push(id);
          count += open.length;
        }
        if (parents.length) set({ pendingCascade: { taskIds: parents, count } });
      },
      applyCascadeDone() {
        const pending = get().pendingCascade;
        if (!pending) return;
        // Only the OPEN ones — a cancelled sub-task was deliberately taken off the table, and
        // sweeping it to done would rewrite that decision.
        const swept = new Set<ID>();
        for (const parent of pending.taskIds) {
          for (const t of descendantsOf(get().tasks, parent)) {
            if (terminal(t)) continue;
            if (swept.has(t.id)) continue; // overlapping subtrees in a bulk sweep
            swept.add(t.id);
            patchTask(t.id, { status: firstDoneKey(statesFor(t.homeTabId)) });
          }
        }
        set({ pendingCascade: null });
      },
      dismissCascade() {
        set({ pendingCascade: null });
      },
      setBoardSettings(section) {
        set({ boardSettings: section });
      },
      openBoardSettings(tabId, section) {
        // Settings sit over the board, so the board has to be what's showing: a task page or the
        // calendar in front of it would hide them.
        if (get().activeTabId !== tabId) get().setActiveTab(tabId);
        set({ openTaskId: null, plannerOpen: false, boardSettings: section });
      },
      setBoardView(view) {
        const tabId = get().activeTabId;
        if (tabId) writeBoardView(tabId, view);
        set({ boardView: view });
      },

      renameSprint(id, label) {
        set((s) => {
          const tabId = Object.keys(s.sprintsByBoard).find((tid) => s.sprintsByBoard[tid].some((sp) => sp.id === id));
          if (!tabId) return s;
          return {
            sprintsByBoard: {
              ...s.sprintsByBoard,
              [tabId]: s.sprintsByBoard[tabId].map((sp) => (sp.id === id ? { ...sp, label } : sp)),
            },
          };
        });
        enqueue(() => api.sprints.rename(id, label));
      },
      setSprintCurrent(tabId, id, isCurrent) {
        set((s) => {
          const list = s.sprintsByBoard[tabId];
          if (!list) return s;
          return {
            sprintsByBoard: {
              ...s.sprintsByBoard,
              [tabId]: list.map((sp) => (sp.id === id ? { ...sp, isCurrent } : isCurrent ? { ...sp, isCurrent: false } : sp)),
            },
          };
        });
        enqueue(() => api.sprints.setCurrent(id, isCurrent));
      },
      removeSprint(id) {
        set((s) => {
          const tabId = Object.keys(s.sprintsByBoard).find((tid) => s.sprintsByBoard[tid].some((sp) => sp.id === id));
          const sprintsByBoard = tabId
            ? { ...s.sprintsByBoard, [tabId]: s.sprintsByBoard[tabId].filter((sp) => sp.id !== id) }
            : s.sprintsByBoard;
          // Match the server's ON DELETE SET NULL: any locally-held task pointing at this sprint
          // falls back to backlog, so the client's optimistic view doesn't lie until the next hydrate.
          const tasks = { ...s.tasks };
          for (const t of Object.values(tasks)) {
            if (t.sprintId === id) tasks[t.id] = { ...t, sprintId: undefined };
          }
          return { sprintsByBoard, tasks };
        });
        enqueue(() => api.sprints.remove(id));
      },

      setOpenTask(id) {
        set({ openTaskId: id });
      },

      upsertTask({ id, homeTabId, text, ...meta }) {
        const existing = get().tasks[id];
        // Spread existing first so entity-only fields (status/assigneeId/rank/timestamps)
        // are preserved — this is the intra-session clobber fix (SPEC §8).
        const status = meta.status ?? existing?.status ?? startKey(statesFor(homeTabId));
        const merged: Task = {
          ...existing,
          id,
          homeTabId,
          text,
          status,
          assigneeId: meta.assigneeId ?? existing?.assigneeId,
          date: meta.date ?? existing?.date,
          priority: meta.priority ?? existing?.priority,
          parentTaskId: meta.parentTaskId ?? existing?.parentTaskId,
          owner: meta.owner ?? existing?.owner,
          // Every task gets a sibling rank at birth, so nothing ever renders in an undefined
          // order. An explicit rank wins; an existing one is preserved; otherwise append.
          rank:
            meta.rank ??
            existing?.rank ??
            nextRank(get().tasks, homeTabId, meta.parentTaskId ?? existing?.parentTaskId),
        };
        set((s) => ({ tasks: { ...s.tasks, [id]: merged } }));
        return merged;
      },
      setTaskMeta(id, meta) {
        patchTask(id, meta);
      },
      setTaskText(id, text) {
        patchTask(id, { text });
      },
      setTaskField(id, key, value) {
        const t = get().tasks[id];
        if (!t) return;
        const fields = { ...t.fields };
        if (value === null) delete fields[key];
        else fields[key] = value;
        patchTask(id, { fields });
      },
      setTaskParent(id, parentTaskId, rank) {
        // Both fields move together: a rank is only meaningful against ONE set of siblings, so
        // carrying the old key across a re-parent would place the task arbitrarily under its new
        // parent. Caller may pass an explicit rank (a drop between two known neighbours); with none
        // we append. persist.ts diffs both and emits a single PATCH.
        const t = get().tasks[id];
        if (!t) return;
        patchTask(id, { parentTaskId, rank: rank ?? nextRank(get().tasks, t.homeTabId, parentTaskId) });
      },
      moveTask(id, { parentTaskId, before, after }) {
        // Reorder / re-parent in one write. `before`/`after` are the ids this task is being dropped
        // between; the new key is computed strictly between their ranks, so ONE row changes no
        // matter how long the list is — that is the whole point of fractional keys (D4).
        const tasks = get().tasks;
        const t = tasks[id];
        if (!t) return;
        // null → become a root; undefined → keep the current parent. See the interface.
        const parent = parentTaskId === undefined ? t.parentTaskId : parentTaskId ?? undefined;
        const lo = before ? tasks[before]?.rank ?? null : null;
        const hi = after ? tasks[after]?.rank ?? null : null;
        let rank: string;
        try {
          rank = rankBetween(lo, hi);
        } catch {
          // Neighbours out of order or unranked (a pre-backfill row) — fall back to appending
          // rather than writing a key that would sort somewhere unpredictable.
          rank = nextRank(tasks, t.homeTabId, parent);
        }
        patchTask(id, { parentTaskId: parent, rank });
      },
      setTaskStatus(id, status) {
        patchTask(id, { status });
        offerCascade(id, status);
      },
      setTaskAssignee(id, assigneeId) {
        patchTask(id, { assigneeId });
      },
      toggleTaskDone(id) {
        const t = get().tasks[id];
        if (!t) return;
        // D5: un-ticking returns to the start state; ticking sets the board's first done state.
        const states = statesFor(t.homeTabId);
        const target = isDone(states, t.status) ? startKey(states) : firstDoneKey(states);
        patchTask(id, { status: target });
        offerCascade(id, target);
      },
      deleteTask(id) {
        // The SUBTREE goes with it (SUBTASKS_PLAN D7) — a parent is a commitment and its sub-tasks
        // are the work under it. The server cascades the same way, so dropping only this row here
        // would leave the children rendering locally until the next full state pull.
        set((s) => {
          const doomed = new Set<ID>([id, ...descendantsOf(s.tasks, id).map((t) => t.id)]);
          const tasks: Record<ID, Task> = {};
          for (const t of Object.values(s.tasks)) if (!doomed.has(t.id)) tasks[t.id] = t;
          return { tasks };
        });
        // persist.ts sends ONE delete for the topmost removed task; the server walks the subtree.
      },
      deleteOrphanTasks(homeTabId, keepIds) {
        set((s) => {
          const tasks: Record<ID, Task> = {};
          for (const t of Object.values(s.tasks)) {
            if (t.homeTabId !== homeTabId || keepIds.has(t.id)) tasks[t.id] = t;
          }
          return { tasks };
        });
      },

      setPlannerOpen(open) {
        set(open ? { plannerOpen: true, activeTabId: null } : { plannerOpen: false });
      },
      setPlannerDate(date) {
        set({ plannerDate: date });
      },
      setPlannerMode(mode) {
        set({ plannerMode: mode });
      },
      setEvents(events) {
        const map: Record<ID, CalendarEvent> = {};
        for (const e of events) map[e.id] = e;
        set({ events: map });
      },
      createEvent(input) {
        const id = nanoid();
        const start = input.start;
        const event: CalendarEvent = {
          id,
          tabId: input.tabId ?? null,
          title: input.title ?? null,
          start,
          end: input.end,
          allDay: input.allDay ?? false,
          filter: input.filter ?? null,
          createdBy: input.createdBy ?? null,
          occurrences: start ? [{ date: start.slice(0, 10), attendance: [] }] : [],
        };
        set((s) => ({ events: { ...s.events, [id]: event } }));
        enqueue(() =>
          api.calendar.create({ id, tabId: event.tabId, title: event.title, start: event.start, end: event.end, allDay: event.allDay, filter: event.filter }),
        );
        return event;
      },
      updateEvent(id, patch) {
        set((s) => (s.events[id] ? { events: { ...s.events, [id]: { ...s.events[id], ...patch } } } : s));
        enqueue(() => api.calendar.update(id, patch));
      },
      deleteEvent(id) {
        set((s) => {
          const events = { ...s.events };
          delete events[id];
          return { events };
        });
        enqueue(() => api.calendar.remove(id));
      },
      rsvpEvent(id, occurrenceDate, userId, status) {
        set((s) => {
          const ev = s.events[id];
          if (!ev) return s;
          const occ = ev.occurrences ?? [];
          const found = occ.some((o) => o.date === occurrenceDate);
          const occurrences = found
            ? occ.map((o) =>
                o.date === occurrenceDate
                  ? { ...o, attendance: [...o.attendance.filter((a) => a.userId !== userId), { userId, status }] }
                  : o,
              )
            : [...occ, { date: occurrenceDate, attendance: [{ userId, status }] }];
          return { events: { ...s.events, [id]: { ...ev, occurrences } } };
        });
        enqueue(() => api.calendar.rsvp(id, occurrenceDate, status));
      },

      setFilter(patch) {
        set((s) => ({ filter: { ...s.filter, ...patch } }));
      },
      resetFilter() {
        set({ filter: initialFilter });
      },

      bumpCommentCount(taskId, delta) {
        set((s) => {
          const next = Math.max(0, (s.commentCounts[taskId] ?? 0) + delta);
          // A task back at zero drops out of the map rather than sitting there as a 0 — the
          // badge reads "absent means none", and this keeps the payload and the local map alike.
          const counts = { ...s.commentCounts };
          if (next) counts[taskId] = next;
          else delete counts[taskId];
          return { commentCounts: counts };
        });
      },

      setCommentCount(taskId, count) {
        set((s) => {
          const counts = { ...s.commentCounts };
          if (count > 0) counts[taskId] = count;
          else delete counts[taskId];
          return { commentCounts: counts };
        });
      },

      // ── Documents (CONTRACT_TO_PROJECT_PLAN §5a) ────────────────────────────
      async loadDocuments(boardId) {
        set((s) => ({
          documentsLoading: { ...s.documentsLoading, [boardId]: true },
          documentsError: { ...s.documentsError, [boardId]: null },
        }));
        try {
          const { documents } = await api.documents.list(boardId);
          set((s) => ({
            documentsByBoard: { ...s.documentsByBoard, [boardId]: documents },
            documentsLoading: { ...s.documentsLoading, [boardId]: false },
          }));
        } catch (e) {
          set((s) => ({
            documentsLoading: { ...s.documentsLoading, [boardId]: false },
            documentsError: {
              ...s.documentsError,
              [boardId]: e instanceof ApiError ? e.message.replace(/^.*-> \d+\s*/, '') || 'couldn’t load files' : 'couldn’t load files',
            },
          }));
        }
      },

      addDocument(doc) {
        set((s) => {
          const list = s.documentsByBoard[doc.tabId];
          // A board nobody has looked at has no list to add to; loadDocuments will fetch the
          // real one, which includes this row. Materializing a one-item list here would read as
          // "this board has exactly one file", which is a lie.
          if (!list) return s;
          if (list.some((d) => d.id === doc.id)) return s; // our own echo, or a duplicate frame
          return { documentsByBoard: { ...s.documentsByBoard, [doc.tabId]: [doc, ...list] } };
        });
      },

      async removeDocument(boardId, id) {
        set((s) => {
          const list = s.documentsByBoard[boardId];
          if (!list) return s;
          return {
            documentsByBoard: { ...s.documentsByBoard, [boardId]: list.filter((d) => d.id !== id) },
            documentsError: { ...s.documentsError, [boardId]: null },
          };
        });
        // The outbox owns delivery and retry. A server rejection drops the op and triggers the
        // session's authoritative re-pull — which does NOT carry documents, so the row reappears
        // only on the next loadDocuments. Acceptable: the delete is soft and restorable.
        await api.documents.remove(id);
      },

      setDocumentsError(boardId, error) {
        set((s) => ({ documentsError: { ...s.documentsError, [boardId]: error } }));
      },

      receiveDocument(action, doc, documentId) {
        if (action === 'delete') {
          const id = documentId;
          if (!id) return;
          set((s) => {
            // The frame carries no board, so find the list holding it. Only loaded boards are
            // searched, which is all that can be showing it.
            const boardId = Object.keys(s.documentsByBoard).find((b) => s.documentsByBoard[b].some((d) => d.id === id));
            if (!boardId) return s;
            return {
              documentsByBoard: {
                ...s.documentsByBoard,
                [boardId]: s.documentsByBoard[boardId].filter((d) => d.id !== id),
              },
            };
          });
          return;
        }
        if (!doc?.id) {
          // The two servers that publish 'extracted' do not agree on the payload: text extraction
          // sends the whole row, the commitment run sends only an id (its route answered 202
          // minutes earlier). Re-read the row in the second case rather than ignoring the frame —
          // itemCounts moving is the entire point of it. Only for a board we are already holding;
          // one nobody has open costs nothing.
          if (action === 'extracted' && documentId && Object.values(get().documentsByBoard).some((l) => l.some((d) => d.id === documentId))) {
            void api.documents
              .get(documentId)
              .then(({ document }) => get().receiveDocument('extracted', document))
              .catch(() => {
                /* transient — reopening the board re-reads the list anyway */
              });
          }
          return;
        }
        if (action === 'create') {
          get().addDocument(doc);
          return;
        }
        // 'extracted': a run finished and the row's textStatus/itemCounts moved. Replace in
        // place rather than re-sorting — the file did not change position in the list.
        set((s) => {
          const list = s.documentsByBoard[doc.tabId];
          if (!list) return s;
          const i = list.findIndex((d) => d.id === doc.id);
          if (i === -1) return s;
          const next = list.slice();
          next[i] = doc;
          return { documentsByBoard: { ...s.documentsByBoard, [doc.tabId]: next } };
        });
      },

      cleanupEmptyTasks() {
        const { tasks, tabs } = get();
        const emptyIds = new Set<ID>();
        for (const t of Object.values(tasks)) {
          if (!t.text || !t.text.trim()) emptyIds.add(t.id);
        }
        if (!emptyIds.size) return 0;

        const nextTasks: Record<ID, Task> = {};
        for (const t of Object.values(tasks)) {
          if (!emptyIds.has(t.id)) nextTasks[t.id] = t;
        }

        const nextTabs: Record<ID, Tab> = { ...tabs };
        for (const tab of Object.values(tabs)) {
          if (!tab.docJSON) continue;
          const cloned = JSON.parse(JSON.stringify(tab.docJSON)) as DocLike;
          let changed = false;
          const walk = (n: DocLike) => {
            if (!Array.isArray(n.content)) return;
            const filtered: DocLike[] = [];
            for (const child of n.content) {
              if (
                child.type === 'taskItem' &&
                typeof child.attrs?.id === 'string' &&
                emptyIds.has(child.attrs.id as ID)
              ) {
                changed = true;
                continue;
              }
              walk(child);
              filtered.push(child);
            }
            n.content = filtered;
          };
          walk(cloned);
          if (changed) nextTabs[tab.id] = { ...tab, docJSON: cloned };
        }

        set({ tasks: nextTasks, tabs: nextTabs });
        return emptyIds.size;
      },

      hydrate(state, keepTaskIds) {
        // The server's /api/state doesn't own local UI/navigation — it returns defaults for
        // these. Preserve the current values so a reconnect/repull (which re-hydrates) doesn't
        // close the open board, drop the active filter, or reset the Planner. The open board
        // lives in the URL (src/App.tsx), so on a fresh load `activeTabId` starts null here and
        // is restored from the path right after.
        const cur = get();
        // Same "preserve local truth" contract for task entities that still have an un-acked
        // write in flight: keep the local row (or keep it deleted, for a pending delete) so the
        // rehydrate never clobbers an optimistic edit the server hasn't caught up to yet.
        let tasks = state.tasks;
        if (keepTaskIds && keepTaskIds.size) {
          tasks = { ...state.tasks };
          for (const id of keepTaskIds) {
            const local = cur.tasks[id];
            if (local) tasks[id] = local;
            else delete tasks[id];
          }
        }
        set({
          ...state,
          tasks,
          events: state.events ?? {},
          commentCounts: state.commentCounts ?? {},
          statesByBoard: state.statesByBoard ?? {},
          fieldsByBoard: state.fieldsByBoard ?? {},
          plannerOpen: false,
          plannerDate: state.plannerDate ?? todayISO(),
          plannerMode: state.plannerMode ?? 'day',
          activeTabId: cur.activeTabId,
          boardView: cur.boardView,
          filter: cur.filter,
        });
      },

      reset() {
        // makeInitial() only covers RootState, and `set` merges — so the lazily-fetched file
        // lists have to be named explicitly or they would survive a reset into the next session.
        set({ ...makeInitial(), documentsByBoard: {}, documentsLoading: {}, documentsError: {} });
      },
  };
});

export function useTab(id: ID | null | undefined) {
  return useStore((s) => (id ? s.tabs[id] : undefined));
}

export function useProject(id: ID | undefined) {
  return useStore((s) => (id ? s.projects[id] : undefined));
}

export function useTasksForTab(tabId: ID): Task[] {
  // Select the stable tasks map, then derive — returning a fresh filtered array straight
  // from the selector makes useSyncExternalStore see a new snapshot every render (infinite
  // update loop).
  const tasks = useStore((s) => s.tasks);
  return useMemo(() => Object.values(tasks).filter((t) => t.homeTabId === tabId), [tasks, tabId]);
}

/**
 * A board's tasks in outline order (SUBTASKS_PLAN D4), plus the id→index map a filtered view sorts
 * its own subset by. Any view that shows a slice of a board — a Kanban column, a status section, a
 * filtered agenda — should read `order` rather than inventing an ordering of its own.
 */
export function useBoardOutline(tabId: ID): { list: Task[]; order: Map<ID, number> } {
  const tasks = useStore((s) => s.tasks);
  return useMemo(() => outlineOrder(tasks, tabId), [tasks, tabId]);
}

export function getTask(id: ID): Task | undefined {
  return useStore.getState().tasks[id];
}
