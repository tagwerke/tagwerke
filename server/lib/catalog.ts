// GET /api/catalog (AGENT_SEARCH_PLAN S3): what exists, without the tasks or the Notes. An agent
// reads it once per session to learn the names search takes: boards, sprints, states, fields and
// people. Built from the same tables as assembleState, narrowed the same way by token reach.

import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { statesOf } from './boardStates.ts';
import { fieldsOf } from './boardFields.ts';
import { anyOf, localDay } from './taskSearch.ts';
import { RESERVED_FIELD_KEYS } from '../../shared/fields.ts';
import { BUILTIN_QUALIFIERS } from '../../shared/taskQuery.ts';

/** Sprints listed on each side of the current one. Older ones still resolve by label or id. */
const SPRINTS_AROUND = 2;

export async function buildCatalog(userId: string, reaches: (tabId: string) => boolean) {
  const me = (await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId)).limit(1))[0];

  const boards = (
    await db
      .select({ id: schema.tabs.id, name: schema.tabs.name, role: schema.boardMembers.role, project: schema.projects.name })
      .from(schema.boardMembers)
      .innerJoin(schema.tabs, eq(schema.tabs.id, schema.boardMembers.tabId))
      .leftJoin(schema.projects, eq(schema.projects.id, schema.boardMembers.categoryId))
      .where(eq(schema.boardMembers.userId, userId))
      .orderBy(asc(schema.boardMembers.position))
  ).filter((b) => reaches(b.id));
  const tabIds = boards.map((b) => b.id);

  const [counts, sprints, members] = tabIds.length
    ? await Promise.all([
        db
          .select({ tabId: schema.tasks.homeTabId, n: sql<number>`count(*)::int` })
          .from(schema.tasks)
          .where(and(anyOf(schema.tasks.homeTabId, tabIds), isNull(schema.tasks.deletedAt)))
          .groupBy(schema.tasks.homeTabId),
        db.select().from(schema.sprints).where(anyOf(schema.sprints.tabId, tabIds)).orderBy(asc(schema.sprints.startsAt)),
        db
          .select({ tabId: schema.boardMembers.tabId, id: schema.users.id, email: schema.users.email })
          .from(schema.boardMembers)
          .innerJoin(schema.users, eq(schema.users.id, schema.boardMembers.userId))
          .where(anyOf(schema.boardMembers.tabId, tabIds)),
      ])
    : [[], [], []];

  return {
    you: { id: userId, name: me ? me.email.split('@')[0] : '' },
    today: localDay(new Date()),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    qualifiers: BUILTIN_QUALIFIERS,
    boards: await Promise.all(
      boards.map(async (b) => {
        const own = sprints.filter((s) => s.tabId === b.id);
        const cur = own.findIndex((s) => s.isCurrent);
        // The current sprint and two on each side; with none current, the latest few.
        const shown = cur >= 0 ? own.slice(Math.max(0, cur - SPRINTS_AROUND), cur + SPRINTS_AROUND + 1) : own.slice(-(SPRINTS_AROUND * 2 + 1));
        return {
          id: b.id,
          name: b.name,
          role: b.role,
          ...(b.project ? { project: b.project } : {}),
          taskCount: counts.find((c) => c.tabId === b.id)?.n ?? 0,
          sprints: shown.map((s) => ({ id: s.id, label: s.label, startsAt: s.startsAt, endsAt: s.endsAt, isCurrent: s.isCurrent })),
          states: (await statesOf(b.id)).filter((s) => !s.deletedAt).map((s) => ({ key: s.key, label: s.label, category: s.category, hidden: s.hidden, ...(s.description ? { description: s.description } : {}) })),
          fields: (await fieldsOf(b.id))
            .filter((f) => !f.deletedAt)
            .map((f) => ({ key: f.key, label: f.label, type: f.type, searchable: !RESERVED_FIELD_KEYS.has(f.key) })),
          members: members.filter((m) => m.tabId === b.id).map((m) => ({ id: m.id, name: m.email.split('@')[0], email: m.email })),
        };
      }),
    ),
  };
}
