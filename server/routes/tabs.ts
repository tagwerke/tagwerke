import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { requireAuth } from '../auth/guard.ts';
import { patAddBoard, patReaches } from '../auth/pat.ts';
import { boardRole, requireBoardRole, paramTabId } from '../auth/boards.ts';
import { auditEdit, diffChanges, recordAudit } from '../lib/audit.ts';
import { storageKeysForBoard, purgeObjects } from '../lib/documentGc.ts';
import { publish, userChannel } from '../lib/bus.ts';
import { dlog, sid } from '../lib/dlog.ts';
import { applyBoardAccessChange } from '../realtime/connections.ts';
import { destroyRoom } from '../realtime/ydoc.ts';
import { ensureCurrentSprint } from '../lib/sprints.ts';
import { insertBoardStates, planStates, seedBoardStates } from '../lib/boardStates.ts';
import { insertBoardFields, planFields } from '../lib/boardFields.ts';
import { WALLPAPERS } from '../../shared/wallpaper.ts';
import { mentionedTaskIds, notesToMarkdown } from '../lib/notesMarkdown.ts';

// Opt-in per-board guardrails (AUDIT_IMPLEMENTATION_PLAN §F4). Admin-only to change.
const settingsBody = z.object({
  restrictDelete: z.union([z.literal('admin'), z.null()]).optional(),
});
type BoardSettings = { restrictDelete?: 'admin' };

/** Merge a settings patch onto the stored bag; a null clears that key. */
function mergeSettings(existing: BoardSettings, patch: z.infer<typeof settingsBody>): BoardSettings {
  const out: BoardSettings = { ...existing };
  if (patch.restrictDelete !== undefined) {
    if (patch.restrictDelete === null) delete out.restrictDelete;
    else out.restrictDelete = patch.restrictDelete;
  }
  return out;
}

const createBody = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1).max(200),
  position: z.number().int().nonnegative(),
  starred: z.boolean().optional(),
  type: z.enum(['normal']).optional(),
  // A template (CUSTOM_FIELDS_PLAN P3): the board's starting states, in place of the six defaults,
  // and its custom fields. Checked in full before anything is written, so a bad one creates nothing.
  // The only time a token can set either: afterwards they are board settings (D9).
  states: z
    .array(z.object({
      key: z.string().optional(),
      label: z.string(),
      category: z.string(),
      color: z.string().optional(),
      description: z.string().nullable().optional(),
    }))
    .optional(),
  fields: z.array(z.object({ key: z.string().optional(), label: z.string(), type: z.string() })).optional(),
});

const patchBody = z.object({
  // Content (lives on the shared tab). NOTE: the rich-text document is NOT here — it syncs as a
  // Yjs CRDT over the socket and is persisted by server/realtime/ydoc.ts, never via this PATCH.
  name: z.string().min(1).max(200).optional(),
  dateKey: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  // Board guardrails (admin-only; lives on the shared tab):
  settings: settingsBody.optional(),
  // Per-user view state (lives on this caller's board_members row):
  projectId: z.string().min(1).optional(), // = the caller's category
  starred: z.boolean().optional(),
  starredPosition: z.number().int().nonnegative().nullable().optional(),
  wallpaper: z.enum(WALLPAPERS).nullable().optional(),
});

const reorderBody = z.object({ order: z.array(z.string().min(1)) });

// Rate limit (IP-keyed, like the auth routes — see server/auth/routes.ts) on board creation: caps
// mass-create abuse (storage exhaustion) from one client. Generous enough that no human hits it.
const CREATE_BOARD_RL = { max: 30, timeWindow: '1 minute' } as const;

export async function tabRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // Fetch just one board's document + its version. Used by live updates (C2/C3): a peer's
  // 'doc' broadcast carries the version only, so the client pulls the fresh blob from here.
  app.get(
    '/api/tabs/:id/doc',
    { preHandler: requireBoardRole('viewer', paramTabId), config: { pat: 'read' } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = (
        await db
          .select({ docJSON: schema.tabs.docJSON, docVersion: schema.tabs.docVersion })
          .from(schema.tabs)
          .where(eq(schema.tabs.id, id))
          .limit(1)
      )[0];
      if (!row) return reply.code(404).send({ error: 'not found' });
      // `?format=markdown` (AGENT_DX_PLAN.md item f): the same document as Markdown, for an agent.
      // A mentioned task shows its title only when the caller could read that task anyway.
      if ((req.query as { format?: string }).format === 'markdown') {
        const ids = mentionedTaskIds(row.docJSON);
        const titles = new Map<string, string>();
        if (ids.length) {
          const rows = await db
            .select({ id: schema.tasks.id, text: schema.tasks.text, tabId: schema.tasks.homeTabId })
            .from(schema.tasks)
            .innerJoin(
              schema.boardMembers,
              and(eq(schema.boardMembers.tabId, schema.tasks.homeTabId), eq(schema.boardMembers.userId, req.user!.id)),
            )
            .where(and(inArray(schema.tasks.id, ids), isNull(schema.tasks.deletedAt)));
          for (const t of rows) if (patReaches(req, t.tabId)) titles.set(t.id, t.text);
        }
        return reply.send({ markdown: notesToMarkdown(row.docJSON, titles), docVersion: row.docVersion });
      }
      return reply.send({ docJSON: row.docJSON ?? null, docVersion: row.docVersion });
    },
  );

  app.post('/api/tabs', { config: { rateLimit: CREATE_BOARD_RL, pat: 'boards' } }, async (req, reply) => {
    const b = createBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid tab' });
    const userId = req.user!.id;
    const starred = b.data.starred ?? false;
    const states = b.data.states ? planStates(b.data.states) : null;
    if (states && !states.ok) return reply.code(400).send(states.body);
    const fields = b.data.fields ? planFields([], b.data.fields) : null;
    if (fields && !fields.ok) return reply.code(400).send(fields.body);
    dlog('tabs', `POST /api/tabs board=${sid(b.data.id)} user=${sid(userId)} → inserting tab + admin membership`);
    await db.transaction(async (tx) => {
      // Shared content only; created_by is attribution. Per-user view state
      // (category/order/starred) lives on the membership row below.
      await tx.insert(schema.tabs).values({
        id: b.data.id,
        createdBy: userId,
        name: b.data.name,
        type: b.data.type ?? 'normal',
      });
      // The creator's membership = admin. Carries this user's view state.
      await tx.insert(schema.boardMembers).values({
        tabId: b.data.id,
        userId,
        role: 'admin',
        categoryId: b.data.projectId,
        position: b.data.position,
        starred,
      });
      // SPRINTS_PLAN: a new board starts with its current-week sprint already seeded, so
      // tasks have somewhere to land without waiting for the next daily rollout tick.
      await ensureCurrentSprint(tx, b.data.id, new Date());
      // BOARD_STATES_PLAN D4: every board has its own states from the start — the template's, or
      // the six defaults.
      if (states) await insertBoardStates(tx, b.data.id, states.states);
      else await seedBoardStates(tx, b.data.id);
      if (fields) await insertBoardFields(tx, b.data.id, fields.fields);
    });
    // A board a token creates joins that token's list, so it can keep working on what it made.
    await patAddBoard(req, b.data.id);
    dlog('tabs', `POST /api/tabs board=${sid(b.data.id)} COMMITTED (membership now exists → ydoc-join will pass)`);
    // The creator's client made this board optimistically and knows nothing the server added:
    // the seeded sprint and states, the member list. The same nudge a share sends makes it re-pull them.
    publish(userChannel(userId), { v: 1, type: 'board-list', action: 'added', tabId: b.data.id });
    return reply.code(201).send({ ok: true });
  });

  app.patch('/api/tabs/:id', { config: { pat: 'boards' } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = patchBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid patch' });
    const userId = req.user!.id;
    // This route checks access itself rather than through requireBoardRole, so the token's board
    // list is enforced here. Board guardrails are never a token's to change.
    if (!patReaches(req, id)) return reply.code(404).send({ error: 'not found' });
    if (req.pat && b.data.settings !== undefined) return reply.code(403).send({ error: 'not available to tokens' });

    // Split three ways: shared content (name/dateKey/location), admin guardrails (settings), and
    // this caller's personal view state (category/starred/wallpaper). The document is NOT handled here.
    const { projectId, starred, starredPosition, wallpaper, settings, ...contentRest } = b.data;
    const editingContent = Object.keys(contentRest).length > 0;

    // Authorize: must be a member; content requires editor+; settings require admin.
    const role = await boardRole(userId, id);
    if (!role) return reply.code(404).send({ error: 'not found' });
    if (editingContent && role === 'viewer')
      return reply.code(403).send({ error: 'insufficient permission' });
    if (settings !== undefined && role !== 'admin')
      return reply.code(403).send({ error: 'only admins may change board settings' });

    // Prior row: for content diffs + settings merge.
    const before = (await db.select().from(schema.tabs).where(eq(schema.tabs.id, id)).limit(1))[0];
    if (!before) return reply.code(404).send({ error: 'not found' });

    const contentToWrite: Record<string, unknown> = { ...contentRest };
    const mergedSettings =
      settings !== undefined ? mergeSettings((before.settings as BoardSettings) ?? {}, settings) : undefined;

    const memberPatch: Record<string, unknown> = {};
    if (projectId !== undefined) memberPatch.categoryId = projectId;
    if (starred !== undefined) memberPatch.starred = starred;
    if (starredPosition !== undefined) memberPatch.starredPosition = starredPosition;
    if (wallpaper !== undefined) memberPatch.wallpaper = wallpaper;

    await db.transaction(async (tx) => {
      if (Object.keys(contentToWrite).length) {
        await tx.update(schema.tabs).set(contentToWrite).where(eq(schema.tabs.id, id));
      }
      if (mergedSettings) {
        await tx.update(schema.tabs).set({ settings: mergedSettings }).where(eq(schema.tabs.id, id));
      }
      if (Object.keys(memberPatch).length) {
        await tx
          .update(schema.boardMembers)
          .set(memberPatch)
          .where(and(eq(schema.boardMembers.tabId, id), eq(schema.boardMembers.userId, userId)));
      }
    });

    // Attribution: diff scalar content. Settings changes get an explicit structural row.
    const changes = diffChanges(before as Record<string, unknown>, contentRest, ['name', 'dateKey', 'location']);
    auditEdit(req, { action: 'PATCH /api/tabs/:id', targetType: 'tab', targetId: id, scopeId: id, changes });
    if (mergedSettings) {
      recordAudit({
        actorId: userId, action: 'board_settings_change', targetType: 'tab', targetId: id,
        scopeId: id, method: 'PATCH', status: 200, payload: { settings: mergedSettings },
      });
    }

    return reply.send({ ok: true });
  });

  app.post('/api/tabs/reorder', async (req, reply) => {
    const b = reorderBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid order' });
    const userId = req.user!.id;
    await db.transaction(async (tx) => {
      for (let i = 0; i < b.data.order.length; i++) {
        await tx
          .update(schema.boardMembers)
          .set({ position: i })
          .where(and(eq(schema.boardMembers.tabId, b.data.order[i]), eq(schema.boardMembers.userId, userId)));
      }
    });
    return reply.send({ ok: true });
  });

  app.post('/api/tabs/reorder-starred', async (req, reply) => {
    const b = reorderBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid order' });
    const userId = req.user!.id;
    await db.transaction(async (tx) => {
      for (let i = 0; i < b.data.order.length; i++) {
        await tx
          .update(schema.boardMembers)
          .set({ starredPosition: i })
          .where(and(eq(schema.boardMembers.tabId, b.data.order[i]), eq(schema.boardMembers.userId, userId)));
      }
    });
    return reply.send({ ok: true });
  });

  // Deleting a board removes it for EVERYONE (admin action). To drop only your own
  // access, leave the board via DELETE /api/tabs/:id/members/:me (members route).
  app.delete(
    '/api/tabs/:id',
    { preHandler: requireBoardRole('admin', paramTabId) },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const before = (await db.select({ name: schema.tabs.name }).from(schema.tabs).where(eq(schema.tabs.id, id)).limit(1))[0];
      // Capture the roster BEFORE the delete cascades board_members away — we need it to tell
      // every member's other open sessions to drop the board live (see the publish loop below).
      const members = await db
        .select({ userId: schema.boardMembers.userId })
        .from(schema.boardMembers)
        .where(eq(schema.boardMembers.tabId, id));
      // Uploaded files live in a bucket, which no FK cascade can reach, so their keys have to be
      // read BEFORE the rows vanish. The objects themselves are deleted after the row delete
      // commits — see lib/documentGc.ts for why that order is the safe one.
      const docKeys = await storageKeysForBoard(id);
      // Deleting the tab cascades its tasks, memberships, events, documents, and the time_blocks
      // that reference it (all FK on delete cascade). (Delete requires admin via preHandler,
      // so the per-board restrictDelete guardrail is already satisfied.)
      await db.delete(schema.tabs).where(eq(schema.tabs.id, id));
      // Awaited, but it cannot throw (purgeObjects reports failures instead): the board IS gone, so
      // a storage hiccup must never turn a completed delete into an error the user would retry.
      // Waiting rather than firing-and-forgetting means the bytes are actually gone by the time the
      // client refreshes, and any failure is logged inside this request rather than orphaned.
      await purgeObjects(docKeys, req.log);
      // A deleted board is NOT broadcast by the ws onResponse hook (it skips tab entities), so
      // without this every other open session keeps showing the board until a manual refresh.
      // Notify each member's personal feed — their client repulls state and drops it live, the
      // same mechanism the members route uses for share/unshare (server/routes/members.ts).
      for (const { userId } of members) {
        publish(userChannel(userId), { v: 1, type: 'board-list', action: 'removed', tabId: id });
        // Evict any live socket from the now-deleted board (doc room + entity channel), matching the
        // members route's revocation — the board is gone, so no session should keep streaming it.
        await applyBoardAccessChange(userId, id, null);
      }
      // Free the in-memory Yjs room: its tabs row is gone, so persistence would only retry-fail.
      await destroyRoom(id);
      req.auditHandled = true;
      recordAudit({
        actorId: req.user!.id, action: 'DELETE /api/tabs/:id', targetType: 'tab', targetId: id,
        scopeId: id, method: 'DELETE', status: 200, payload: before ? { snapshot: { name: before.name } } : null,
      });
      return reply.send({ ok: true });
    },
  );
}
