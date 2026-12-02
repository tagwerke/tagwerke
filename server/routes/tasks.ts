import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { requireAuth } from '../auth/guard.ts';
import { patReaches, tokenStamp } from '../auth/pat.ts';
import { requireBoardRole, boardRole, hasBoardRole, restrictsDeleteToAdmin, paramTabId } from '../auth/boards.ts';
import { auditEdit, diffChanges, recordAudit } from '../lib/audit.ts';
import { nextCursor, olderThan, pageLimit } from '../lib/cursor.ts';
import { lastKnownTitle, stateAsOf } from '../lib/taskHistory.ts';
import { notify } from '../lib/notify.ts';
import { boardChannel, publish } from '../lib/bus.ts';
import { taskDTO } from '../lib/assembleState.ts';
import { isValidRank, rankAfter } from '../../shared/rank.ts';
import { MAX_TASK_DEPTH } from '../../shared/tree.ts';
import { categoryOf, startKey, visible } from '../../shared/status.ts';
import { labelOf, liveStates, resolveStatus, statesOf, unknownStatusBody, withStatusLabels } from '../lib/boardStates.ts';
import { carryFields, fieldChanges, liveFields, mergeFieldsSql, resolveFieldWrite, valuesOf } from '../lib/boardFields.ts';
import { normalizeValue, type FieldValues } from '../../shared/fields.ts';
import type { FieldChange } from '../lib/audit.ts';
import { compactTask, fullTask, getTaskDetail, plainSearch, reachableBoards, searchTasks } from '../lib/taskSearch.ts';
import { commentDTO, liveTaskBoard } from './comments.ts';

/** Sibling order key. Validated on the way in — a malformed rank would corrupt every view's order
 *  silently, and it costs nothing to reject it at the edge. See shared/rank.ts. */
const rankField = z.string().refine(isValidRank, 'malformed rank').nullable().optional();

/** Short, single-line label of a task for a notification body. */
export function taskLabel(text: string | null | undefined): string {
  const s = (text ?? '').trim();
  if (!s) return 'A task';
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

/** Fire an "assigned to you" notification when assignment changed to a real, different user.
 *  Shared by PUT and PATCH — the two paths that ever set assigneeId (see NOTIFICATIONS.md §2). */
export function notifyAssigneeChange(
  nextAssignee: string | null | undefined,
  prevAssignee: string | null | undefined,
  actorId: string,
  tabId: string,
  taskId: string,
  text: string | null | undefined,
): void {
  if (!nextAssignee || nextAssignee === prevAssignee || nextAssignee === actorId) return;
  notify(nextAssignee, { type: 'task_assigned', title: 'Assigned to you', body: taskLabel(text), tabId, taskId, actorId });
}

// Fields whose changes are worth an accountability trail. `rank` is excluded (reorder
// noise); `owner` is legacy. `parentTaskId` IS audited — re-parenting moves a task
// between deliverables, which is a structural change, not reorder noise (SUBTASKS_PLAN P1.3).
// `sprintId` IS audited for the same reason (SPRINTS_PLAN): which sprint a task is scoped to is a
// planning decision worth a trail, unlike rank. See AUDIT_IMPLEMENTATION_PLAN §B2.
export const AUDITED_FIELDS = ['text', 'description', 'status', 'assigneeId', 'date', 'priority', 'parentTaskId', 'sprintId'] as const;

// What a point-in-time restore puts back: the audited set MINUS the structural fields. Where a
// task sits in the tree, and which sprint it's scoped to, are facts about the board as it is
// NOW — its parent may have been re-organised since, and last week's sprint means nothing today.
// Restoring a title and its metadata is recovery; silently re-parenting or re-sprinting a task on
// top of that is a second edit nobody asked for. The task stays where it is and gets its old
// values back.
const REVERTABLE_FIELDS = ['text', 'description', 'status', 'assigneeId', 'date', 'priority'] as const;
type RevertableField = (typeof REVERTABLE_FIELDS)[number];

/** Resolve a task's home board (for routes whose body doesn't carry it). */
async function taskBoard(req: FastifyRequest): Promise<string | null> {
  const { id } = req.params as { id: string };
  const rows = await db
    .select({ homeTabId: schema.tasks.homeTabId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, id))
    .limit(1);
  return rows[0]?.homeTabId ?? null;
}

export const priority = z.union([z.literal(1), z.literal(2), z.literal(3)]);
/** A state key. Which keys a board has is checked by resolveStatus, not here. */
export const statusEnum = z.string().min(1).max(64);
/** Custom field values by key; null removes one. Which keys and values a board takes is checked by
 *  resolveFieldWrite, not here. */
const fieldsBody = z.record(z.string(), z.unknown()).optional();

const upsertBody = z.object({
  homeTabId: z.string().min(1),
  text: z.string(),
  description: z.string().nullable().optional(),
  status: statusEnum.optional(),
  assigneeId: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  priority: priority.nullable().optional(),
  rank: rankField,
  parentTaskId: z.string().nullable().optional(),
  sprintId: z.string().nullable().optional(),
  owner: z.string().nullable().optional(),
  fields: fieldsBody,
});

/** A create-only write (P1): the upsert body plus the id, which the caller chooses. */
const createBody = upsertBody.extend({ id: z.string().min(1).max(64) });

const patchBody = z.object({
  text: z.string().optional(),
  description: z.string().nullable().optional(),
  status: statusEnum.optional(),
  assigneeId: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  priority: priority.nullable().optional(),
  rank: rankField,
  parentTaskId: z.string().nullable().optional(),
  sprintId: z.string().nullable().optional(),
  owner: z.string().nullable().optional(),
  fields: fieldsBody,
});

/** Shape-check for a value coming back out of the audit trail (JSON, so nothing is guaranteed). */
const revertShape: Record<RevertableField, z.ZodTypeAny> = {
  text: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  assigneeId: z.string().min(1).nullable(),
  date: z.string().min(1).nullable(),
  priority: priority.nullable(),
};

const revertBody = z.object({ entryId: z.string().min(1) });

const orphanBody = z.object({
  homeTabId: z.string().min(1),
  keepIds: z.array(z.string().min(1)),
});

// `owner` is the legacy free-text display fallback; `assigneeId` is the real assignment and,
// when set, is constrained to a member of the task's home board (SPEC §5).

/** True when `assigneeId` is null/undefined or names a member of `homeTabId`. */
export async function assigneeAllowed(homeTabId: string, assigneeId: string | null | undefined): Promise<boolean> {
  if (assigneeId == null) return true;
  return (await boardRole(assigneeId, homeTabId)) != null;
}

/** True when `sprintId` is null/undefined (backlog) or names a sprint on `homeTabId`. The DB's
 *  tasks_sprint_same_board FK would reject a mismatch too, but this turns it into a friendly 400
 *  instead of a 500 (same reasoning as parentRefusal). */
export async function sprintAllowed(homeTabId: string, sprintId: string | null | undefined): Promise<boolean> {
  if (sprintId == null) return true;
  const rows = await db
    .select({ id: schema.sprints.id })
    .from(schema.sprints)
    .where(and(eq(schema.sprints.id, sprintId), eq(schema.sprints.tabId, homeTabId)))
    .limit(1);
  return rows.length > 0;
}

/**
 * The rank a new task should get when the client didn't supply one: after the current last sibling.
 * Keeps the invariant "every row has a rank" true without a repair pass, so an older client, the
 * server-side doc backfill, or an import can all create tasks that still land in a sensible place.
 * The ORDER BY is safe because the column is COLLATE "C" — the DB's string order is byte order,
 * the same order shared/rank.ts assumes.
 */
export async function nextSiblingRank(homeTabId: string, parentTaskId: string | null): Promise<string> {
  const rows = await db
    .select({ rank: schema.tasks.rank })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.homeTabId, homeTabId),
        parentTaskId == null ? isNull(schema.tasks.parentTaskId) : eq(schema.tasks.parentTaskId, parentTaskId),
        isNotNull(schema.tasks.rank),
      ),
    )
    .orderBy(desc(schema.tasks.rank))
    .limit(1);
  return rankAfter(rows[0]?.rank ?? null);
}

/**
 * Every LIVE descendant of `id`, deepest-last. The unit that delete and restore operate on
 * (SUBTASKS_PLAN D7): a parent is a commitment and its sub-tasks are the work under it, so
 * trashing the commitment has to take the work with it — otherwise the children survive pointing
 * at a row that no longer renders, which is how you get tasks nobody can reach.
 * Bounded by the depth limit so a pre-existing cycle can't spin.
 */
async function liveDescendantIds(id: string): Promise<string[]> {
  const res = await db.execute(sql`
    WITH RECURSIVE descn AS (
      SELECT id, 0 AS d FROM tasks WHERE id = ${id}
      UNION ALL
      SELECT t.id, descn.d + 1
        FROM tasks t JOIN descn ON t.parent_task_id = descn.id
       WHERE descn.d < ${MAX_TASK_DEPTH + 1} AND t.deleted_at IS NULL
    )
    SELECT id FROM descn WHERE d > 0
  `);
  return ((res.rows ?? res) as { id: string }[]).map((r) => r.id);
}

/**
 * Descendants of `id` that were trashed in the SAME sweep — i.e. share its `deleted_at`. Restore
 * uses this rather than "all trashed descendants" so it undoes exactly the delete it is reversing:
 * a child trashed separately, earlier, stays in the Trash where its owner put it.
 */
async function coDeletedDescendantIds(id: string, deletedAt: Date): Promise<string[]> {
  const res = await db.execute(sql`
    WITH RECURSIVE descn AS (
      SELECT id, 0 AS d FROM tasks WHERE id = ${id}
      UNION ALL
      SELECT t.id, descn.d + 1
        FROM tasks t JOIN descn ON t.parent_task_id = descn.id
       WHERE descn.d < ${MAX_TASK_DEPTH + 1} AND t.deleted_at = ${deletedAt}
    )
    SELECT id FROM descn WHERE d > 0
  `);
  return ((res.rows ?? res) as { id: string }[]).map((r) => r.id);
}

/**
 * Every TRASHED descendant of `id`, whichever delete put it there. Delete forever takes these with
 * the task: once the parent is gone they would sit in the Trash as orphans of a task nobody can
 * restore.
 */
async function trashedDescendantIds(id: string): Promise<string[]> {
  const res = await db.execute(sql`
    WITH RECURSIVE descn AS (
      SELECT id, 0 AS d FROM tasks WHERE id = ${id}
      UNION ALL
      SELECT t.id, descn.d + 1
        FROM tasks t JOIN descn ON t.parent_task_id = descn.id
       WHERE descn.d < ${MAX_TASK_DEPTH + 1} AND t.deleted_at IS NOT NULL
    )
    SELECT id FROM descn WHERE d > 0
  `);
  return ((res.rows ?? res) as { id: string }[]).map((r) => r.id);
}

// What survives of an audit payload once its task is deleted forever (D18). Kept: which fields
// changed, by name and label, and the bookkeeping that says nothing about the task's content (where
// it moved, how many sub-tasks, which token wrote it). Everything else — titles, values, comment
// text — goes.
const SCRUB_KEEP = ['fromTabId', 'toTabId', 'subtaskCount', 'via', 'tokenId', 'tokenLabel', 'taskId'] as const;

function scrubPayload(payload: unknown): Record<string, unknown> {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { purged: true };
  for (const k of SCRUB_KEEP) if (p[k] !== undefined) out[k] = p[k];
  if (Array.isArray(p.changes)) {
    out.changes = (p.changes as FieldChange[]).map((c) => ({ field: c.field, ...(c.label ? { label: c.label } : {}) }));
  }
  return out;
}

/** Why a proposed re-parent was refused — turned into a specific 400 so the client can say which. */
type ParentRefusal = 'not-found' | 'other-board' | 'cycle' | 'too-deep';

export const PARENT_REFUSAL_MESSAGE: Record<ParentRefusal, string> = {
  'not-found': 'parent task does not exist',
  'other-board': 'parent task is not on the home board',
  cycle: 'a task cannot be nested under its own descendant',
  'too-deep': `sub-tasks may not nest more than ${MAX_TASK_DEPTH} levels deep`,
};

/**
 * Validate a proposed parent for task `id`, in ONE round trip (SUBTASKS_PLAN D9).
 *
 * Three things have to hold and all three are answered by the same pair of recursive walks:
 *   - the parent is on the same board (also a DB constraint since 0026, but a friendly 400 beats
 *     a constraint violation surfacing as a 500);
 *   - the parent is not `id` itself nor any of `id`'s own descendants — otherwise the two form a
 *     cycle that no tree walk can terminate on. The previous check only caught direct
 *     self-parenting, so A→B→A was reachable in two PATCHes;
 *   - the deepest leaf of the moved subtree still fits under MAX_TASK_DEPTH. Checking the moved
 *     task alone is not enough: nesting a task that already has two levels beneath it is what
 *     actually busts the limit.
 *
 * Both walks are bounded by the depth limit, so they terminate even on data that is already
 * cyclic (an old row written before this check existed).
 */
export async function parentRefusal(
  homeTabId: string,
  id: string,
  parentTaskId: string | null | undefined,
): Promise<ParentRefusal | null> {
  if (parentTaskId == null) return null;
  if (parentTaskId === id) return 'cycle';

  // `anc`   — the parent and its ancestors, nearest first (d = 1 is the parent itself).
  // `descn` — the moved task and everything under it (d = 0 is the task itself).
  const bound = MAX_TASK_DEPTH + 2; // walk one past the limit so "too deep" is detectable
  const res = await db.execute(sql`
    WITH RECURSIVE anc AS (
      SELECT id, parent_task_id, home_tab_id, 1 AS d
        FROM tasks WHERE id = ${parentTaskId}
      UNION ALL
      SELECT t.id, t.parent_task_id, t.home_tab_id, anc.d + 1
        FROM tasks t JOIN anc ON t.id = anc.parent_task_id
       WHERE anc.d < ${bound}
    ),
    descn AS (
      SELECT id, 0 AS d FROM tasks WHERE id = ${id}
      UNION ALL
      SELECT t.id, descn.d + 1
        FROM tasks t JOIN descn ON t.parent_task_id = descn.id
       WHERE descn.d < ${bound} AND t.deleted_at IS NULL
    )
    SELECT
      (SELECT home_tab_id FROM anc WHERE d = 1)        AS parent_board,
      (SELECT max(d) FROM anc)                          AS parent_chain,
      (SELECT bool_or(id = ${id}) FROM anc)             AS creates_cycle,
      (SELECT coalesce(max(d), 0) FROM descn)           AS subtree_height
  `);
  const row = (res.rows ?? res)[0] as
    | { parent_board: string | null; parent_chain: number | null; creates_cycle: boolean | null; subtree_height: number | null }
    | undefined;

  if (!row || row.parent_board == null) return 'not-found';
  if (row.parent_board !== homeTabId) return 'other-board';
  if (row.creates_cycle) return 'cycle';
  // parent_chain is the parent's own 1-based chain length, which is exactly the depth the child
  // would land at; add the height of the subtree travelling with it.
  const deepest = Number(row.parent_chain ?? 1) + Number(row.subtree_height ?? 0);
  if (deepest > MAX_TASK_DEPTH) return 'too-deep';
  return null;
}

export async function taskRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // Search (AGENT_SEARCH_PLAN S1): `GET /api/tasks?q=…`, the grammar in shared/taskQuery.ts. Covers
  // every board the caller is a member of and the token reaches. `view=full` adds descriptions and
  // fields; `count=<dimension>` answers totals instead of tasks.
  app.get(
    '/api/tasks',
    { config: { pat: 'read', rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const qs = req.query as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const view = str(qs.view) ?? 'compact';
      if (view !== 'compact' && view !== 'full') return reply.code(400).send({ error: 'bad_query', message: 'view takes compact or full' });
      const boards = await reachableBoards(req.user!.id, (tabId) => patReaches(req, tabId));
      const res = await searchTasks(
        { userId: req.user!.id, boards },
        { q: str(qs.q), limit: str(qs.limit), cursor: str(qs.cursor), count: str(qs.count) },
      );
      if (!res.ok) return reply.code(res.status).send(res.body);
      return plainSearch(res.result, view);
    },
  );

  // One task in full (AGENT_SEARCH_PLAN S2): its fields, its ancestors, its children and its latest
  // comments. A trashed task, or one on a board the caller can't see, is 404 like an unknown id.
  app.get(
    '/api/tasks/:id',
    { preHandler: requireBoardRole('viewer', liveTaskBoard), config: { pat: 'read' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const d = await getTaskDetail(req.boardScope!, id);
      if (!d) return reply.code(404).send({ error: 'not found' });
      return {
        task: fullTask(d.ctx, d.row),
        path: d.path.map((p) => ({ id: p.id, title: p.title })),
        children: d.children.map((c) => compactTask(d.ctx, c)),
        ...(d.childrenTotal > d.children.length ? { childrenTotal: d.childrenTotal, hint: `more children: search parent:${id}` } : {}),
        comments: d.comments.map((c) => commentDTO(c.c, c.email)),
        commentsTotal: d.commentsTotal,
      };
    },
  );

  // Editor on the TARGET board (body.homeTabId): you can only place a task in a board
  // you can edit.
  app.put(
    '/api/tasks/:id',
    { preHandler: requireBoardRole('editor', (req) => (req.body as { homeTabId?: string })?.homeTabId), config: { pat: 'tasks' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = upsertBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid task' });
      if (!(await assigneeAllowed(b.data.homeTabId, b.data.assigneeId)))
        return reply.code(400).send({ error: 'assignee is not a member of the home board' });
      if (!(await sprintAllowed(b.data.homeTabId, b.data.sprintId)))
        return reply.code(400).send({ error: 'sprint is not on the home board' });
      const putRefusal = await parentRefusal(b.data.homeTabId, id, b.data.parentTaskId);
      if (putRefusal) return reply.code(400).send({ error: PARENT_REFUSAL_MESSAGE[putRefusal] });
      const userId = req.user!.id;
      // Prior row (if any): distinguishes create vs replace for the audit trail.
      const before = (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).limit(1))[0];
      const resolved = await resolveStatus(
        b.data.homeTabId,
        b.data.status ?? before?.status ?? startKey(await statesOf(b.data.homeTabId)),
      );
      if (!resolved) return reply.code(400).send(await unknownStatusBody(b.data.homeTabId));
      const status = resolved.key;
      // The generic broadcast hook (ws.ts) fans out req.body, so peers must see the stored key.
      if (resolved.remapped) (req.body as { status?: string }).status = status;
      // Cross-board hijack guard: this is an upsert on a client-supplied id, and the conflict path
      // rewrites homeTabId. The preHandler only proved editor on the TARGET board — so without this,
      // anyone with editor on any board could overwrite/steal any task by id (task ids are not
      // secret) by re-homing it to their own board. A legitimate cross-board move requires editor on
      // the board the task is LEAVING too; deny otherwise. 404 (not 403) keeps a board you can't see
      // non-probeable, matching auth/boards.ts.
      // A token adds one condition: the board the task is LEAVING must be one it reaches, or a token
      // ticked for board A could pull a task id from board B into A.
      if (before && before.homeTabId !== b.data.homeTabId
          && (!patReaches(req, before.homeTabId) || !(await hasBoardRole(userId, before.homeTabId, 'editor'))))
        return reply.code(404).send({ error: 'not found' });
      // Fields (D6). Omitted PRESERVES — PUT is also the doc-sync write path, which knows nothing
      // about fields — except that a re-homing PUT keeps only what the new board can hold (D7). An
      // explicit object replaces them whole.
      let fields: FieldValues;
      if (b.data.fields !== undefined) {
        const write = await resolveFieldWrite(b.data.homeTabId, b.data.fields);
        if (!write.ok) return reply.code(400).send(write.body);
        fields = write.set;
        (req.body as { fields?: unknown }).fields = fields; // peers see what was stored
      } else if (before && before.homeTabId !== b.data.homeTabId) {
        fields = carryFields(valuesOf(before.fields), await liveFields(before.homeTabId), await liveFields(b.data.homeTabId)).kept;
      } else {
        fields = valuesOf(before?.fields);
      }
      const hasTitle = b.data.text.trim().length > 0;
      // Sibling order: an explicit rank wins; otherwise KEEP the existing one (a PUT that omits it
      // must never wipe the ordering — the resurrect path and older clients both do that); and only
      // if there is none at all do we assign an append-position key.
      const rank = b.data.rank ?? before?.rank ?? (await nextSiblingRank(b.data.homeTabId, b.data.parentTaskId ?? null));
      const values = {
        id,
        createdBy: userId,
        homeTabId: b.data.homeTabId,
        text: b.data.text,
        // Unlike the other fields, PUT is also the doc-sync write path (SUBTASKS_PLAN), which has
        // no idea about description. Omitted must PRESERVE, not wipe — only an explicit null clears
        // it. (`??` alone can't tell "omitted" from "explicitly null", hence the `!== undefined`.)
        description: b.data.description !== undefined ? b.data.description : (before?.description ?? null),
        status,
        assigneeId: b.data.assigneeId ?? null,
        date: b.data.date ?? null,
        priority: b.data.priority ?? null,
        rank,
        parentTaskId: b.data.parentTaskId ?? null,
        // Omitted PRESERVES, the same as description: the client sends a sprint only when there is
        // one, so `?? null` here wiped every assignment on any re-PUT. A sprint belongs to one
        // board, so a PUT that re-homes the task drops it rather than tripping the same-board FK.
        sprintId: b.data.sprintId !== undefined
          ? b.data.sprintId
          : before && before.homeTabId === b.data.homeTabId ? before.sprintId : null,
        owner: b.data.owner ?? null,
        fields,
        // Retain a recognizable Trash label; null only when genuinely never titled (§G).
        lastTitle: hasTitle ? b.data.text : null,
      };
      const onConflictSet: Record<string, unknown> = {
        homeTabId: values.homeTabId,
        text: values.text,
        description: values.description,
        status: values.status,
        assigneeId: values.assigneeId,
        date: values.date,
        priority: values.priority,
        rank: values.rank,
        parentTaskId: values.parentTaskId,
        sprintId: values.sprintId,
        owner: values.owner,
        fields: values.fields,
        // Resurrect: re-adding a task (e.g. editor undo / re-typing a line) clears any
        // soft-delete, so Ctrl+Z restores it in place. See AUDIT_IMPLEMENTATION_PLAN §H.
        deletedAt: null,
        deletedBy: null,
      };
      // Only advance last_title on non-empty text; emptying must never erase it.
      if (hasTitle) onConflictSet.lastTitle = b.data.text;
      await db.insert(schema.tasks).values(values).onConflictDoUpdate({ target: schema.tasks.id, set: onConflictSet });
      // Attribution: diff a replace; record a create when the task is new.
      if (before) {
        const changes = [
          ...(await withStatusLabels(values.homeTabId, diffChanges(before as Record<string, unknown>, values, [...AUDITED_FIELDS, 'homeTabId']))),
          ...(await fieldChanges(values.homeTabId, valuesOf(before.fields), fields)),
        ];
        auditEdit(req, { action: 'PUT /api/tasks/:id', targetType: 'task', targetId: id, scopeId: values.homeTabId, changes });
      } else {
        req.auditHandled = true;
        recordAudit({
          actorId: userId, action: 'PUT /api/tasks/:id', targetType: 'task', targetId: id,
          scopeId: values.homeTabId, method: 'PUT', status: 200,
          payload: { created: { text: values.text, status: values.status }, ...tokenStamp(req) },
        });
      }
      // Notify a newly-assigned user — covers "create a task already assigned to someone" (which
      // lands here, not on PATCH) and a full-replace that changes the assignee.
      notifyAssigneeChange(values.assigneeId, before?.assigneeId, userId, values.homeTabId, id, values.text);
      return reply.send({ ok: true, ...(resolved.remapped ? { status } : {}) });
    },
  );

  /**
   * Create a task, or do nothing (P1). For a writer outside the app — an importer, a lead feed —
   * that may send the same task again: PUT would overwrite what a person has done to it since and
   * bring it back out of the Trash. This never does either (D13):
   *   - the id is new                       → 201, created
   *   - the id is on this board, live or not → 200 `{ created: false, deleted }`, nothing written
   *   - the id is on another board          → 409 `id_taken`
   * A task trashed or set to a "don't contact" state therefore stays that way however often it is
   * sent. Once it is deleted forever its id is free, and sending it again creates it anew.
   */
  app.post(
    '/api/tasks',
    {
      preHandler: requireBoardRole('editor', (req) => (req.body as { homeTabId?: string })?.homeTabId),
      config: { pat: 'tasks', rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const b = createBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid task' });
      const { id, homeTabId } = b.data;
      const userId = req.user!.id;

      const answerExisting = async () => {
        const existing = (await db
          .select({ homeTabId: schema.tasks.homeTabId, deletedAt: schema.tasks.deletedAt })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, id))
          .limit(1))[0];
        if (!existing) return null;
        req.auditHandled = true;
        if (existing.homeTabId !== homeTabId) return reply.code(409).send({ error: 'id_taken' });
        return reply.send({ ok: true, created: false, deleted: existing.deletedAt != null });
      };
      const answered = await answerExisting();
      if (answered) return answered;

      if (!(await assigneeAllowed(homeTabId, b.data.assigneeId)))
        return reply.code(400).send({ error: 'assignee is not a member of the home board' });
      if (!(await sprintAllowed(homeTabId, b.data.sprintId)))
        return reply.code(400).send({ error: 'sprint is not on the home board' });
      const refusal = await parentRefusal(homeTabId, id, b.data.parentTaskId);
      if (refusal) return reply.code(400).send({ error: PARENT_REFUSAL_MESSAGE[refusal] });
      const resolved = await resolveStatus(homeTabId, b.data.status ?? startKey(await statesOf(homeTabId)));
      if (!resolved) return reply.code(400).send(await unknownStatusBody(homeTabId));
      let fields: FieldValues = {};
      if (b.data.fields !== undefined) {
        const write = await resolveFieldWrite(homeTabId, b.data.fields);
        if (!write.ok) return reply.code(400).send(write.body);
        fields = write.set;
      }

      const hasTitle = b.data.text.trim().length > 0;
      const row = (await db
        .insert(schema.tasks)
        .values({
          id,
          createdBy: userId,
          homeTabId,
          text: b.data.text,
          description: b.data.description ?? null,
          status: resolved.key,
          assigneeId: b.data.assigneeId ?? null,
          date: b.data.date ?? null,
          priority: b.data.priority ?? null,
          rank: b.data.rank ?? (await nextSiblingRank(homeTabId, b.data.parentTaskId ?? null)),
          parentTaskId: b.data.parentTaskId ?? null,
          sprintId: b.data.sprintId ?? null,
          owner: b.data.owner ?? null,
          fields,
          lastTitle: hasTitle ? b.data.text : null,
        })
        .onConflictDoNothing({ target: schema.tasks.id })
        .returning())[0];
      // Lost a race with another create of the same id: answer as if it had been there first.
      if (!row) return (await answerExisting()) ?? reply.code(409).send({ error: 'id_taken' });

      req.auditHandled = true;
      recordAudit({
        actorId: userId, action: 'POST /api/tasks', targetType: 'task', targetId: id,
        scopeId: homeTabId, method: 'POST', status: 201,
        payload: { created: { text: row.text, status: row.status }, ...tokenStamp(req) },
      });
      // The generic broadcast hook can't carry this one: the route has no :id for peers to key on.
      publish(boardChannel(homeTabId), { v: 1, type: 'entity', entity: 'task', id, action: 'PUT', patch: taskDTO(row), actorId: userId });
      notifyAssigneeChange(row.assigneeId, null, userId, homeTabId, id, row.text);
      return reply.code(201).send({ ok: true, created: true, ...(resolved.remapped ? { status: row.status } : {}) });
    },
  );

  app.patch(
    '/api/tasks/:id',
    { preHandler: requireBoardRole('editor', taskBoard), config: { pat: 'tasks' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = patchBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid patch' });
      // Read the current row once: needed for membership scope, field diffs, and approval.
      const before = (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).limit(1))[0];
      if (!before) return reply.code(404).send({ error: 'not found' });
      const homeTabId = before.homeTabId;
      // Enforce assignee membership against the task's own home board.
      if (b.data.assigneeId != null && !(await assigneeAllowed(homeTabId, b.data.assigneeId)))
        return reply.code(400).send({ error: 'assignee is not a member of the home board' });
      if (b.data.sprintId != null && !(await sprintAllowed(homeTabId, b.data.sprintId)))
        return reply.code(400).send({ error: 'sprint is not on the home board' });
      if (b.data.parentTaskId !== undefined) {
        const refusal = await parentRefusal(homeTabId, id, b.data.parentTaskId);
        if (refusal) return reply.code(400).send({ error: PARENT_REFUSAL_MESSAGE[refusal] });
      }
      let remapped = false;
      if (b.data.status !== undefined) {
        const resolved = await resolveStatus(homeTabId, b.data.status);
        if (!resolved) return reply.code(400).send(await unknownStatusBody(homeTabId));
        remapped = resolved.remapped;
        b.data.status = resolved.key;
        // The generic broadcast hook (ws.ts) fans out req.body, so peers must see the stored key.
        if (remapped) (req.body as { status?: string }).status = resolved.key;
      }
      let fieldWrite: { set: FieldValues; removed: string[] } | null = null;
      if (b.data.fields !== undefined) {
        const write = await resolveFieldWrite(homeTabId, b.data.fields);
        if (!write.ok) return reply.code(400).send(write.body);
        fieldWrite = write;
      }
      const columns: Record<string, unknown> = { ...b.data };
      delete columns.fields; // written below, as one merge expression
      const set = { ...columns };
      if (fieldWrite) set.fields = mergeFieldsSql(fieldWrite);
      // Retain the last non-empty title for Trash; emptying the text never clears it (§G).
      if (typeof b.data.text === 'string' && b.data.text.trim().length > 0) set.lastTitle = b.data.text;
      // Re-parented without a new rank: the old key was ordered against a DIFFERENT set of
      // siblings, so it means nothing under the new parent. Give it an append position there.
      if (b.data.parentTaskId !== undefined && b.data.rank === undefined && b.data.parentTaskId !== before.parentTaskId) {
        set.rank = await nextSiblingRank(homeTabId, b.data.parentTaskId ?? null);
      }
      const after = (await db.update(schema.tasks).set(set).where(eq(schema.tasks.id, id)).returning({ fields: schema.tasks.fields }))[0];
      // D12: peers get the whole merged object, not the patch, so a client always replaces `fields`
      // wholesale and never has to repeat the server's merge.
      if (fieldWrite && after) (req.body as { fields?: unknown }).fields = after.fields;

      // Enriched audit: field diffs, custom fields one change per key.
      const changes = [
        ...(await withStatusLabels(homeTabId, diffChanges(before as Record<string, unknown>, columns as Record<string, unknown>, AUDITED_FIELDS))),
        ...(fieldWrite && after ? await fieldChanges(homeTabId, valuesOf(before.fields), valuesOf(after.fields)) : []),
      ];
      auditEdit(req, { action: 'PATCH /api/tasks/:id', targetType: 'task', targetId: id, scopeId: homeTabId, changes });

      // Notifications (NOTIFICATIONS.md §2). All key off before/after we already have in hand.
      const actor = req.user!.id;
      const text = typeof b.data.text === 'string' ? b.data.text : before.text;
      // Assigned to you — assignment changed to a real, different user.
      notifyAssigneeChange(b.data.assigneeId, before.assigneeId, actor, homeTabId, id, text);
      return reply.send({ ok: true, ...(remapped ? { status: b.data.status } : {}) });
    },
  );

  /**
   * Move a task — and the work under it — to a different board.
   *
   * This is a route rather than a `homeTabId` on PATCH because it is not a field write. Three
   * things have to happen together or the board is left inconsistent:
   *
   *   1. THE SUBTREE TRAVELS. `tasks_parent_same_board` (0026) is a composite FK on
   *      (parent_task_id, home_tab_id), so a task cannot sit on a different board from its parent.
   *      Moving a task with sub-tasks therefore has to move them too — which is also the semantics
   *      we want (a parent is a commitment and its sub-tasks are the work under it, D7), and the
   *      same unit delete and restore already operate on. The rewrite MUST be a single UPDATE: the
   *      constraint is ON UPDATE NO ACTION, which defers its check to the end of the statement, so
   *      parent and children land on the new board together. Two statements would fail whichever
   *      order they ran in.
   *   2. NOTHING FOLLOWS IN THE DOCUMENTS. This step used to reconcile refs on both boards,
   *      because a document owned a slot per root task. Since the notes split it does not: a note
   *      may mention a task, and a mention that now points at another board's task still resolves
   *      to the same task, which is what a reference is for.
   *   3. ASSIGNMENTS THAT NO LONGER HOLD ARE DROPPED. assignee is constrained to members
   *      of the task's home board (SPEC §5), and the destination has a different roster. Rather
   *      than refuse the move (the assignment is the incidental detail; the move is the intent) we
   *      clear the ones that don't survive and SAY SO — in the response, so the mover is told, and
   *      in the audit row, so it is on the record who lost the task.
   *
   *   4. EVERY STATE RESOLVES (BOARD_STATES_PLAN D9). States are per board, so each status in the
   *      moved subtree has to name a state the destination has: one whose key is live there too
   *      carries over as-is, any other needs the caller's choice in `states` (from key → to key).
   *      Without one the move is refused with 409 `states_unmapped`, listing what needs a choice
   *      and the options, so the client can ask and retry.
   *
   *   5. FIELD VALUES CARRY WHERE THEY FIT (CUSTOM_FIELDS_PLAN D7). A value stays when the
   *      destination has a field with the same key and type; the rest are dropped and counted. No
   *      mapping step, unlike states: a status is mandatory, a field value isn't.
   *
   * The task lands as a ROOT on the destination, appended: its old rank was ordered against a
   * different set of siblings and means nothing here.
   */
  app.post(
    '/api/tasks/:id/move',
    { preHandler: requireBoardRole('editor', taskBoard), config: { pat: 'tasks' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = z.object({ toTabId: z.string().min(1), states: z.record(z.string(), z.string()).optional() }).safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid move' });
      const userId = req.user!.id;
      const toTabId = b.data.toTabId;

      const before = (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).limit(1))[0];
      if (!before || before.deletedAt) return reply.code(404).send({ error: 'not found' });
      const fromTabId = before.homeTabId;
      // Already there: succeed without touching anything, so a retried op (the network dropped the
      // response) is not an error the client has to distinguish from a real failure.
      if (toTabId === fromTabId) {
        return reply.send({ ok: true, moved: [], subtaskCount: 0, clearedAssignees: 0, stateChanges: [], droppedFields: 0 });
      }
      // Editor on the destination too — the preHandler only proved it on the board being left.
      // 404 (not 403) keeps a board the caller can't see non-probeable, matching auth/boards.ts.
      if (!patReaches(req, toTabId) || !(await hasBoardRole(userId, toTabId, 'editor')))
        return reply.code(404).send({ error: 'not found' });
      // Opt-in preventive control (F4), mirrored from delete: a board that restricts deletion to
      // admins is trying to stop work disappearing off it, and moving a task to a board its admins
      // cannot see does exactly that. Without this the control has a hole shaped like this route.
      if ((await restrictsDeleteToAdmin(fromTabId)) && !(await hasBoardRole(userId, fromTabId, 'admin')))
        return reply.code(403).send({ error: 'only admins may move tasks off this board' });

      const kids = await liveDescendantIds(id);
      const ids = [id, ...kids];

      // Which assignments survive the move: everything pointing at a non-member of the destination
      // is cleared. Computed here (rather than in the UPDATE) so the counts below are exact.
      const rows = await db
        .select({ id: schema.tasks.id, assigneeId: schema.tasks.assigneeId, status: schema.tasks.status, fields: schema.tasks.fields })
        .from(schema.tasks)
        .where(and(inArray(schema.tasks.id, ids), isNull(schema.tasks.deletedAt)));
      const roster = new Set(
        (await db
          .select({ userId: schema.boardMembers.userId })
          .from(schema.boardMembers)
          .where(eq(schema.boardMembers.tabId, toTabId))).map((m) => m.userId),
      );
      const clearAssignee = rows.filter((r) => r.assigneeId && !roster.has(r.assigneeId)).map((r) => r.id);

      // (4) Where each status lands.
      const fromStates = await statesOf(fromTabId);
      const destStates = await liveStates(toTabId);
      const destKeys = new Set(destStates.map((s) => s.key));
      const counts = new Map<string, number>();
      for (const r of rows) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
      const mapTo = new Map<string, string>();
      const unmapped: string[] = [];
      for (const key of counts.keys()) {
        const chosen = b.data.states?.[key];
        if (chosen !== undefined) {
          if (!destKeys.has(chosen)) return reply.code(400).send({ error: `“${chosen}” is not a state on the destination board` });
          mapTo.set(key, chosen);
        } else if (destKeys.has(key)) mapTo.set(key, key);
        else unmapped.push(key);
      }
      if (unmapped.length) {
        return reply.code(409).send({
          error: 'states_unmapped',
          unmapped: await Promise.all(unmapped.map(async (key) => ({
            key, label: await labelOf(fromTabId, key), category: categoryOf(fromStates, key), color: fromStates.find((s) => s.key === key)?.color ?? 'grey', count: counts.get(key)!,
          }))),
          options: visible(destStates),
        });
      }
      const remap = [...mapTo].filter(([from, to]) => from !== to);
      const stateChanges = await Promise.all(remap.map(async ([from, to]) => ({
        from, fromLabel: await labelOf(fromTabId, from), to, toLabel: await labelOf(toTabId, to), count: counts.get(from)!,
      })));

      // (5) Field values carry over where the destination has a field with the same key and type
      // (D7); the rest are dropped, and the response and the audit row say which.
      const fromFields = await liveFields(fromTabId);
      const destFields = await liveFields(toTabId);
      const keptFields = new Map<string, FieldValues>();
      const droppedFields: { id: string; keys: string[] }[] = [];
      for (const r of rows) {
        const { kept, dropped } = carryFields(valuesOf(r.fields), fromFields, destFields);
        if (!dropped.length) continue;
        keptFields.set(r.id, kept);
        droppedFields.push({ id: r.id, keys: dropped });
      }

      const rank = await nextSiblingRank(toTabId, null);
      // ONE statement — see (1) above. Only the moved ROOT is re-parented and re-ranked; the
      // descendants keep the shape they had, they just live somewhere else now.
      await db
        .update(schema.tasks)
        .set({
          homeTabId: toTabId,
          // A sprint belongs to one board (tasks_sprint_same_board), so it cannot come along.
          sprintId: null,
          parentTaskId: sql`CASE WHEN ${schema.tasks.id} = ${id} THEN NULL ELSE ${schema.tasks.parentTaskId} END`,
          rank: sql`CASE WHEN ${schema.tasks.id} = ${id} THEN ${rank} ELSE ${schema.tasks.rank} END`,
          ...(clearAssignee.length
            ? { assigneeId: sql`CASE WHEN ${inArray(schema.tasks.id, clearAssignee)} THEN NULL ELSE ${schema.tasks.assigneeId} END` }
            : {}),
          ...(remap.length
            ? { status: sql`CASE ${schema.tasks.status} ${sql.join(remap.map(([from, to]) => sql`WHEN ${from} THEN ${to}`), sql` `)} ELSE ${schema.tasks.status} END` }
            : {}),
          ...(keptFields.size
            ? { fields: sql`CASE ${schema.tasks.id} ${sql.join([...keptFields].map(([taskId, kept]) => sql`WHEN ${taskId} THEN ${JSON.stringify(kept)}::jsonb`), sql` `)} ELSE ${schema.tasks.fields} END` }
            : {}),
          updatedAt: new Date(),
        })
        .where(and(inArray(schema.tasks.id, ids), isNull(schema.tasks.deletedAt)));

      const moved = await db.select().from(schema.tasks).where(inArray(schema.tasks.id, ids));
      const dtos = moved.map(taskDTO);

      // Live updates. The generic broadcast hook fans a write to req.boardScope only — which here
      // is the board the task LEFT, and it carries the request body ({toTabId}), not a task patch.
      // So publish the real rows explicitly, to BOTH boards: viewers of the source need the task to
      // leave, viewers of the destination need it to arrive, and every descendant changed board too.
      for (const dto of dtos) {
        const message = { v: 1, type: 'entity', entity: 'task', id: dto.id, action: 'PUT', patch: dto, actorId: userId };
        publish(boardChannel(fromTabId), message);
        publish(boardChannel(toTabId), message);
      }

      req.auditHandled = true;
      recordAudit({
        actorId: userId, action: 'task_move', targetType: 'task', targetId: id,
        scopeId: fromTabId, method: 'POST', status: 200,
        // Scoped to the board it LEFT; board history also matches `toTabId`, so the board it
        // arrived on sees it too without the task's own history showing the move twice.
        payload: {
          fromTabId,
          toTabId,
          ...tokenStamp(req),
          snapshot: { text: before.text },
          ...(kids.length ? { subtaskCount: kids.length } : {}),
          // Named, not just counted: "who lost this task" is the question the trail has to answer.
          ...(clearAssignee.length ? { clearedAssignees: rows.filter((r) => clearAssignee.includes(r.id)).map((r) => r.assigneeId) } : {}),
          ...(stateChanges.length ? { stateChanges } : {}),
          ...(droppedFields.length ? { droppedFields } : {}),
        },
      });

      return reply.send({
        ok: true,
        moved: dtos,
        subtaskCount: kids.length,
        clearedAssignees: clearAssignee.length,
        stateChanges,
        // How many field values the destination couldn't hold.
        droppedFields: droppedFields.reduce((n, d) => n + d.keys.length, 0),
      });
    },
  );

  app.delete(
    '/api/tasks/:id',
    { preHandler: requireBoardRole('editor', taskBoard), config: { pat: 'tasks' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const userId = req.user!.id;
      // Read before deleting: needed for the restrict-delete check and the audit snapshot.
      const t = (await db
        .select({ homeTabId: schema.tasks.homeTabId, text: schema.tasks.text, status: schema.tasks.status })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, id))
        .limit(1))[0];
      if (!t) return reply.send({ ok: true }); // already gone — nothing to audit
      // Opt-in preventive control (F4): some boards restrict deletion to admins.
      if ((await restrictsDeleteToAdmin(t.homeTabId)) && !(await hasBoardRole(userId, t.homeTabId, 'admin')))
        return reply.code(403).send({ error: 'only admins may delete on this board' });

      // Soft delete: trash the row (recoverable) instead of destroying it (§G). Idempotent.
      // The whole SUBTREE goes together (D7) and shares one deleted_at timestamp, which is what
      // lets restore put back exactly this delete and nothing else.
      const kids = await liveDescendantIds(id);
      const deletedAt = new Date();
      await db
        .update(schema.tasks)
        .set({ deletedAt, deletedBy: userId })
        .where(and(inArray(schema.tasks.id, [id, ...kids]), isNull(schema.tasks.deletedAt)));
      // Snapshot the title so the trail reads "deleted 'Buy milk'". One row for the whole subtree,
      // carrying the descendant count — deleting a deliverable is one act, not N.
      req.auditHandled = true;
      recordAudit({
        actorId: userId, action: 'DELETE /api/tasks/:id', targetType: 'task', targetId: id,
        scopeId: t.homeTabId, method: 'DELETE', status: 200,
        payload: { snapshot: { text: t.text, status: t.status }, ...(kids.length ? { subtaskCount: kids.length } : {}), ...tokenStamp(req) },
      });
      return reply.send({ ok: true, subtaskCount: kids.length });
    },
  );

  /**
   * Delete forever (P5): the one way a task's content leaves the database for good, for when someone
   * asks to be erased. Admin-only and only from the Trash (D17) — delete first, then this — and never
   * a token's to do, so no `config.pat`. Takes the task's trashed subtree with it.
   *
   * One transaction:
   *   1. every audit row about those tasks or their comments is cut to WHAT changed, not what it
   *      said (D18): history keeps "edited title, phone", without the title or the number;
   *   2. the notifications that quote the task go;
   *   3. the rows go — comments by cascade. Files attached to it are left as board documents by the
   *      existing set-null and listed in the response, so the admin can delete those too.
   * Then one `task_purge` row says it happened, with no title: the title may be what is being erased.
   */
  app.delete(
    '/api/tasks/:id/forever',
    { preHandler: requireBoardRole('admin', taskBoard) },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const t = (await db
        .select({ homeTabId: schema.tasks.homeTabId, deletedAt: schema.tasks.deletedAt })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, id))
        .limit(1))[0];
      if (!t) return reply.code(404).send({ error: 'not found' });
      if (!t.deletedAt) return reply.code(409).send({ error: 'not_in_trash' });

      const ids = [id, ...(await trashedDescendantIds(id))];
      const documents = await db.transaction(async (tx) => {
        const trail = await tx
          .select({ id: schema.auditLog.id, payload: schema.auditLog.payload })
          .from(schema.auditLog)
          .where(or(
            and(eq(schema.auditLog.targetType, 'task'), inArray(schema.auditLog.targetId, ids)),
            inArray(sql`${schema.auditLog.payload}->>'taskId'`, ids),
          ));
        for (const row of trail) {
          await tx.update(schema.auditLog).set({ payload: scrubPayload(row.payload) }).where(eq(schema.auditLog.id, row.id));
        }
        await tx.delete(schema.notifications).where(inArray(schema.notifications.taskId, ids));
        const attached = await tx
          .select({ id: schema.documents.id, name: schema.documents.filename })
          .from(schema.documents)
          .where(and(inArray(schema.documents.taskId, ids), isNull(schema.documents.deletedAt)));
        await tx.delete(schema.tasks).where(inArray(schema.tasks.id, ids));
        return attached;
      });

      req.auditHandled = true;
      recordAudit({
        actorId: req.user!.id, action: 'task_purge', targetType: 'task', targetId: id,
        scopeId: t.homeTabId, method: 'DELETE', status: 200,
        payload: { taskCount: ids.length },
      });
      return reply.send({ ok: true, deleted: ids, documents });
    },
  );

  app.post(
    '/api/tasks/delete-orphans',
    { preHandler: requireBoardRole('editor', (req) => (req.body as { homeTabId?: string })?.homeTabId) },
    async (req, reply) => {
      const b = orphanBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid request' });
      const userId = req.user!.id;
      // Opt-in preventive control (F4): mirror the single-delete guard so this bulk path can't be
      // used to mass-delete on a board that restricts deletion to admins.
      if ((await restrictsDeleteToAdmin(b.data.homeTabId)) && !(await hasBoardRole(userId, b.data.homeTabId, 'admin')))
        return reply.code(403).send({ error: 'only admins may delete on this board' });
      // Soft delete orphans (tasks no longer in the doc) — recoverable, not destroyed (§G).
      const conds = [eq(schema.tasks.homeTabId, b.data.homeTabId), isNull(schema.tasks.deletedAt)];
      if (b.data.keepIds.length) conds.push(notInArray(schema.tasks.id, b.data.keepIds));
      await db.update(schema.tasks).set({ deletedAt: new Date(), deletedBy: userId }).where(and(...conds));
      return reply.send({ ok: true });
    },
  );

  // Restore a trashed task (editor+ on its board). Idempotent. See §G/§H.
  app.post(
    '/api/tasks/:id/restore',
    { preHandler: requireBoardRole('editor', taskBoard), config: { pat: 'tasks' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const trashed = (await db
        .select({ deletedAt: schema.tasks.deletedAt, parentTaskId: schema.tasks.parentTaskId })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, id))
        .limit(1))[0];
      if (!trashed) return reply.code(404).send({ error: 'not found' });

      // Bring back the subtree this delete took, and nothing else: only descendants that share
      // this row's deleted_at were trashed by the same act (D7). A child someone trashed
      // separately, earlier, stays in the Trash where they left it.
      const kids = trashed.deletedAt ? await coDeletedDescendantIds(id, trashed.deletedAt) : [];

      // If the parent is itself still trashed, restoring under it would put the task somewhere
      // invisible. Promote it to a root instead, with an append rank among the existing roots —
      // the same rule the retention prune's ON DELETE SET NULL follows.
      const set: Record<string, unknown> = { deletedAt: null, deletedBy: null };
      if (trashed.parentTaskId) {
        const parent = (await db
          .select({ deletedAt: schema.tasks.deletedAt })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, trashed.parentTaskId))
          .limit(1))[0];
        if (!parent || parent.deletedAt) {
          set.parentTaskId = null;
          if (req.boardScope) set.rank = await nextSiblingRank(req.boardScope, null);
        }
      }
      await db.update(schema.tasks).set(set).where(eq(schema.tasks.id, id));
      if (kids.length) {
        await db.update(schema.tasks).set({ deletedAt: null, deletedBy: null }).where(inArray(schema.tasks.id, kids));
      }

      // Bring back a NAMED task, not a blank line. A title can be empty at the moment of deletion
      // for reasons that have nothing to do with intent — the line was cleared before it was
      // removed, or an editor emptied it on the way out — and until now restore put that emptiness
      // back verbatim. The Trash itself already shows the retained title (last_title), so restoring
      // less than the Trash promised is the one outcome that reads as data loss. Take the newest
      // non-empty value we still have: last_title, else the newest non-empty title in the audit
      // trail. A title that survived is never touched, and a task genuinely never named stays
      // untitled. The whole restored subtree is repaired, not just the row that was clicked.
      //
      // last_title stays FIRST on purpose. §G settled that a trashed row must be self-describing at
      // rest — the trail is pruned on a different clock (12 months vs the 30-day trash) and its
      // payload shape is not a contract. The trail is the fallback for the rows that predate
      // last_title, read once, on a restore, only for a row that came back blank.
      const restored = await db.select().from(schema.tasks).where(inArray(schema.tasks.id, [id, ...kids]));
      const recovered: string[] = [];
      for (const row of restored) {
        if (row.text.trim()) continue;
        const title = row.lastTitle?.trim() || (await lastKnownTitle(row.id));
        if (!title) continue;
        await db.update(schema.tasks).set({ text: title, lastTitle: title }).where(eq(schema.tasks.id, row.id));
        row.text = title;
        row.lastTitle = title;
        recovered.push(row.id);
      }

      // Tell the board. Peers hold no row for a task that was trashed, and the reconcile below
      // gives them back a doc ref — which, on its own, materializes as an EMPTY backing row
      // (SyncPlugin: a ref with no row gets one). Publishing the rows first means what reappears
      // on their screen is the task, not a blank line waiting for the next full resync.
      if (req.boardScope) {
        for (const row of restored) {
          publish(boardChannel(req.boardScope), {
            v: 1, type: 'entity', entity: 'task', id: row.id, action: 'PUT', patch: taskDTO(row), actorId: req.user!.id,
          });
        }
      }

      // A restored task needs nothing done to any document: the views read rows, and a note that
      // mentioned it resolves again the moment the row is back. This used to re-insert a doc ref,
      // which was the whole restore fix when the document owned a slot per task.
      req.auditHandled = true;
      recordAudit({
        actorId: req.user!.id, action: 'task_restore', targetType: 'task', targetId: id,
        scopeId: req.boardScope ?? null, method: 'POST', status: 200,
        payload: {
          ...tokenStamp(req),
          ...(kids.length ? { subtaskCount: kids.length } : {}),
          ...(set.parentTaskId === null ? { promotedToRoot: true } : {}),
          // On the record: restore put a title back that the row itself no longer carried.
          ...(recovered.length ? { recoveredTitles: recovered.length } : {}),
        },
      });
      return reply.send({ ok: true, subtaskCount: kids.length, recoveredTitles: recovered.length });
    },
  );

  /**
   * Point-in-time restore: put this task back the way it was at one entry of its history.
   *
   * The trail already holds everything needed — every audited edit records {field, from, to} — so
   * the state at any recorded moment is reconstructible by rewinding the changes made since
   * (lib/taskHistory.ts). Nothing new is stored; a capability that was latent in the log is simply
   * read back out.
   *
   * Three rules make it safe to apply a value from the past:
   *
   *   1. INCLUSIVE of the chosen entry. The target is the state that entry LEFT BEHIND, matching
   *      the timestamp and the "X → Y" the timeline shows on that row. Undoing a bad edit means
   *      picking the row below it — the state it replaced — which is right there on screen.
   *   2. TODAY'S RULES STILL APPLY. A past value is not a licence to write something the board
   *      would refuse now: an assignee who has since left, or `done` on a board that has since
   *      turned on review. Those fields are SKIPPED, not forced, and the skip is reported back and
   *      logged — restoring six fields and silently dropping the seventh is how you get a task
   *      everyone believes is assigned to someone who can no longer see it.
   *   3. IT IS ITSELF AN EDIT. One `task_revert` row, with the diff it made — the trail stays a
   *      complete account, and this restore can in turn be undone from the same drawer.
   */
  app.post(
    '/api/tasks/:id/revert',
    { preHandler: requireBoardRole('editor', taskBoard), config: { pat: 'tasks' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = revertBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid request' });
      const before = (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).limit(1))[0];
      if (!before) return reply.code(404).send({ error: 'not found' });

      const homeTabId = before.homeTabId;
      // Custom fields rewind per key, under the names their changes are recorded with (D8). Only the
      // board's live fields: a deleted field is not something a restore can write to.
      const liveDefs = await liveFields(homeTabId);
      const beforeFields = valuesOf(before.fields);
      const current: Record<string, unknown> = { ...before };
      for (const f of liveDefs) current[`fields.${f.key}`] = beforeFields[f.key] ?? null;
      const point = await stateAsOf(id, b.data.entryId, current, [...REVERTABLE_FIELDS, ...liveDefs.map((f) => `fields.${f.key}`)]);
      // The entry named isn't in this task's trail — a stale drawer, or the retention prune took it
      // while it was open. Either way the moment it pointed at is no longer reconstructible.
      if (!point) return reply.code(404).send({ error: 'that history entry is no longer available' });

      const set: Record<string, unknown> = {};
      const skipped: { field: string; reason: string }[] = [];
      for (const field of REVERTABLE_FIELDS) {
        const raw = point.values[field];
        // A blank title is never restored — for the same reason the Trash restore recovers one: an
        // empty title is far more often an artifact of how the task was edited than a state anyone
        // means to go back to. Checked before the shape, so "it had no name then" is reported as
        // itself rather than as a malformed value.
        if (field === 'text' && !(typeof raw === 'string' && raw.trim())) {
          skipped.push({ field, reason: 'the task had no title at that point' });
          continue;
        }
        const parsed = revertShape[field].safeParse(raw);
        if (!parsed.success) {
          skipped.push({ field, reason: 'that value is no longer valid' });
          continue;
        }
        const value = parsed.data as unknown;
        // States are per board and can be deleted since. A restore puts back what was there or
        // nothing — it does not remap to a neighbour the way a stale live write does (D8).
        if (field === 'status' && !(await statesOf(homeTabId)).some((s) => s.key === value && !s.deletedAt)) {
          skipped.push({ field, reason: 'that state no longer exists on this board' });
          continue;
        }
        // assignee is constrained to the board's roster (SPEC §5), and rosters change.
        if (field === 'assigneeId' && value != null && !(await assigneeAllowed(homeTabId, String(value)))) {
          skipped.push({ field, reason: 'that person is no longer a member of this board' });
          continue;
        }
        set[field] = value;
      }
      const restoredFields: FieldValues = { ...beforeFields };
      for (const f of liveDefs) {
        const value = normalizeValue(f.type, point.values[`fields.${f.key}`]);
        if (value === undefined) {
          skipped.push({ field: `fields.${f.key}`, reason: 'that value is no longer valid' });
          continue;
        }
        if (value === null) delete restoredFields[f.key];
        else restoredFields[f.key] = value;
      }
      const fieldDiff = await fieldChanges(homeTabId, beforeFields, restoredFields);
      if (fieldDiff.length) set.fields = restoredFields;

      const changes = [
        ...(await withStatusLabels(homeTabId, diffChanges(before as Record<string, unknown>, set, REVERTABLE_FIELDS))),
        ...fieldDiff,
      ];
      if (!changes.length) {
        // Already in that state (or everything that differed was skipped). Not an error, and not
        // worth an audit row — say so and let the UI report it.
        req.auditHandled = true;
        return reply.send({ ok: true, at: point.at, restored: [], skipped, task: taskDTO(before) });
      }

      if (typeof set.text === 'string' && set.text.trim()) set.lastTitle = set.text;
      await db.update(schema.tasks).set(set).where(eq(schema.tasks.id, id));
      const after = (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).limit(1))[0] ?? before;

      req.auditHandled = true;
      recordAudit({
        actorId: req.user!.id, action: 'task_revert', targetType: 'task', targetId: id,
        scopeId: homeTabId, method: 'POST', status: 200,
        payload: { entryId: b.data.entryId, at: point.at, changes, ...(skipped.length ? { skipped } : {}), ...tokenStamp(req) },
      });

      // A revert can hand a task to someone — same notification as any other assignment (§2).
      notifyAssigneeChange(after.assigneeId, before.assigneeId, req.user!.id, homeTabId, id, after.text);
      publish(boardChannel(homeTabId), {
        v: 1, type: 'entity', entity: 'task', id, action: 'PUT', patch: taskDTO(after), actorId: req.user!.id,
      });

      return reply.send({ ok: true, at: point.at, restored: changes.map((c) => c.field), skipped, task: taskDTO(after) });
    },
  );

  // Trash: a board's soft-deleted tasks (editor+), most recently deleted first, a page at a time.
  // Powers the Trash view / restore surface.
  app.get(
    '/api/tabs/:id/trash',
    { preHandler: requireBoardRole('editor', paramTabId), config: { pat: 'read' } },
    async (req) => {
      const { id } = req.params as { id: string };
      const q = req.query as { cursor?: string; limit?: string };
      const limit = pageLimit(q.limit, 50, 200);
      const rows = await db
        .select({
          id: schema.tasks.id,
          text: schema.tasks.text,
          lastTitle: schema.tasks.lastTitle,
          status: schema.tasks.status,
          assigneeId: schema.tasks.assigneeId,
          deletedAt: schema.tasks.deletedAt,
          deletedBy: schema.tasks.deletedBy,
          deleterEmail: schema.users.email,
        })
        .from(schema.tasks)
        .leftJoin(schema.users, eq(schema.users.id, schema.tasks.deletedBy))
        .where(and(
          eq(schema.tasks.homeTabId, id),
          isNotNull(schema.tasks.deletedAt),
          q.cursor ? olderThan(q.cursor, schema.tasks.deletedAt, schema.tasks.id) : undefined,
        ))
        .orderBy(desc(schema.tasks.deletedAt), desc(schema.tasks.id))
        .limit(limit);
      return {
        tasks: rows.map((r) => ({ ...r, deletedAt: r.deletedAt?.toISOString() ?? null })),
        nextCursor: nextCursor(rows, limit, (r) => ({ at: r.deletedAt, id: r.id })),
      };
    },
  );
}
