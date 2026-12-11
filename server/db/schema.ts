// Drizzle schema for Tagwerke. Normalized, multi-user. Access derives from
// `board_members` (a tab/board is shared content; per-user view state + role live on
// the membership row); `tasks` are scoped via their `home_tab_id`. The legacy
// per-row `user_id`/`project_id`/`starred`/`position` columns on `tabs`/`tasks` were
// dropped in migration 0003 — `projects`, `sessions`, `today_blocks`, `snapshots`
// still carry `user_id` as they remain per-user. Client-generated string ids are text
// PKs (ids vary: nanoid(8), `t_${nanoid(8)}`, `t_${random}`), so no length/format
// constraints. `order` is a SQL reserved word -> column is `position`.

import { sql } from 'drizzle-orm';
import {
  pgTable,
  text,
  integer,
  bigint,
  real,
  smallint,
  boolean,
  jsonb,
  timestamp,
  primaryKey,
  foreignKey,
  unique,
  uniqueIndex,
  index,
  inet,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// Singleton workspace/org record — ONE row per self-hosted instance: the org IS the
// deployment (if you have an account, you're in the org). Holds the workspace name and
// a `config` blob that is the future home for SSO/SCIM settings. Seeded on boot with a
// fixed id. See AUTH_IMPLEMENTATION_PLAN.md (Slice 1).
export const org = pgTable('org', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  config: jsonb('config'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  // Nullable: SSO-provisioned (OIDC) users have no password. Password login is rejected
  // when this is null. See AUTH_IMPLEMENTATION_PLAN.md (Slice 6 / SSO).
  passwordHash: text('password_hash'),
  // OIDC subject (`sub` claim) — the stable identity for a returning SSO user (email can
  // change). Set on first SSO login (JIT or account-link).
  oidcSubject: text('oidc_subject'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // Brute-force protection: failed login counter + temporary lock.
  failedAttempts: integer('failed_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  // Platform role. 'admin' may mint signup invites and access the admin dashboard.
  // The extra admin auth layer (Tailscale-style) is infra, not modeled here.
  role: text('role').notNull().default('member'),
  // MFA (TOTP). `totpSecret` is the base32 shared secret; `totpEnabled` flips on only
  // after the first code is verified; `backupCodes` is a jsonb array of HASHED one-time
  // codes (Argon2). See AUTH_IMPLEMENTATION_PLAN.md (Slice 5).
  totpSecret: text('totp_secret'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  backupCodes: jsonb('backup_codes'),
  // The 30-second TOTP time step of the last code accepted (auth/secondFactor.ts). A code is only
  // accepted for a LATER step, so one seen over a shoulder or in transit cannot be replayed within
  // its ±1-step window. Null: no code accepted since this secret was enrolled.
  totpLastStep: integer('totp_last_step'),
  // Account deactivation (suspend without deleting). A non-null timestamp blocks login and
  // invalidates sessions. The hook SCIM deprovisioning will set. See AUTH_IMPLEMENTATION_PLAN.md (Slice 7).
  deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
  // 'human' | 'agent'. An agent user has no password and can never hold a session cookie
  // (resolveUser refuses it); its only way in is an `agent_tokens` bearer token. See AGENT_API.md.
  kind: text('kind').notNull().default('human'),
});

// Bearer tokens for agent users (AGENT_API.md). ONE agent = ONE board = ONE live token: the board
// is carried by the token, never by the request, so a caller cannot point an agent elsewhere.
// Only the SHA-256 of the secret is stored; the secret is shown once at issue time.
export const agentTokens = pgTable(
  'agent_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    // Subset of 'board:read' | 'task:comment'. The effective permission is the LOWER of this and
    // the agent user's board role.
    scopes: jsonb('scopes').notNull().default([]),
    label: text('label'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    // At most one live token per agent user (rotate = revoke, then issue).
    uniqueIndex('agent_tokens_one_live_per_user').on(t.userId).where(sql`${t.revokedAt} is null`),
  ],
);

// Personal access tokens (PAT_PLAN.md). Unlike an agent token, a PAT acts AS ITS OWNER on the normal
// /api/* routes, limited to `scopes` and to the boards it reaches (`all_boards`, or `tab_ids`).
// The owner's board role is still checked live on every request, so a PAT can never reach more
// than its owner can. `tab_ids` is a plain array: tokens are never edited, and an id for a deleted
// board is harmless. Only the SHA-256 of the secret is stored; it is shown once at creation.
export const personalAccessTokens = pgTable('personal_access_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  scopes: jsonb('scopes').notNull().default([]),
  allBoards: boolean('all_boards').notNull().default(false),
  tabIds: text('tab_ids').array().notNull().default(sql`'{}'::text[]`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastUsedIp: text('last_used_ip'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

// Signup invites. A code may allow multiple uses and/or expire. Later this can
// carry team_id/role to become a team invite.
export const invites = pgTable('invites', {
  code: text('code').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  maxUses: integer('max_uses').notNull().default(1),
  usedCount: integer('used_count').notNull().default(0),
  note: text('note'),
});

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    // Step-up ("sudo") grant: set when an admin re-authenticates; admin actions require it
    // to be recent (short TTL). Per-session. See AUTH_IMPLEMENTATION_PLAN.md (admin page).
    sudoAt: timestamp('sudo_at', { withTimezone: true }),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull(),
    position: integer('position').notNull(),
  },
  (t) => [index('projects_user_idx').on(t.userId)],
);

// v2: a tab IS a board. It holds only SHARED content + attribution. Per-user view
// state (category/order/starred) lives on board_members; access derives from there.
export const tabs = pgTable(
  'tabs',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    // 'normal' | 'today'
    type: text('type').notNull().default('normal'),
    dateKey: text('date_key'),
    // Derived render snapshot of the document (ProseMirror JSON). Under CRDT the Yjs state
    // (ydocState) is authoritative; docJSON is a denormalized copy the editing client posts
    // for non-editing reads: board previews, offline snapshot, exports. See CRDT_SEAMS.md.
    docJSON: jsonb('doc_json'),
    // Authoritative CRDT state: base64 of Y.encodeStateAsUpdate(doc). Held opaquely — the
    // server never needs the ProseMirror schema, it just persists/loads Yjs bytes. Null until
    // a board's document is first opened under CRDT (then seeded from docJSON, once).
    ydocState: text('ydoc_state'),
    // Optimistic-concurrency counter for the pre-CRDT document model. Retained (harmless) so
    // existing reads don't break; no longer written now that the doc merges via Yjs.
    docVersion: integer('doc_version').notNull().default(0),
    // Board facets / attribution.
    location: text('location'),
    createdBy: text('created_by'), // attribution; access derives from board_members
    // Opt-in per-board guardrails (accountability model, AUDIT_IMPLEMENTATION_PLAN §F).
    // Migration-free growth: a jsonb bag, e.g. { restrictDelete?: 'admin' }.
    // Default {} = flat/fast (today's behavior). A stored legacy `requireReview` key is ignored.
    settings: jsonb('settings').notNull().default({}),
    // The table's columns, in order, the same for everyone on the board (shared/fields.ts):
    // built-in ids and `f:<field key>`. The default is DEFAULT_COLUMNS there.
    tableColumns: jsonb('table_columns').$type<string[]>().notNull()
      .default(['status', 'assignee', 'due', 'priority', 'sprint', 'parent']),
    // When anything on the board last changed (a write to it, or its notes saving). Orders the
    // boards page, latest first.
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
);

// SPRINTS_PLAN.md: one row per week per board. `is_current` is DB-enforced unique per
// board (partial unique index below), so "the current sprint" can never be ambiguous —
// no app-level race is possible even if it were ever checked from two places. Rows are
// never deleted on rollover, so switching between sprints is just changing which one is
// current or which one a task's sprint_id points at; nothing is locked or hidden.
// Auto-created (server/lib/sprints.ts): synchronously on board creation, and weekly by
// server/jobs/sprints.ts. There is no client-facing "create sprint" endpoint.
export const sprints = pgTable(
  'sprints',
  {
    id: text('id').primaryKey(),
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    startsAt: text('starts_at').notNull(), // 'YYYY-MM-DD', see shared/sprintWeek.ts
    endsAt: text('ends_at').notNull(),
    isCurrent: boolean('is_current').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Target for tasks' composite same-board FK below (mirrors tasks_id_home_uniq).
    unique('sprints_tab_id_id_uniq').on(t.tabId, t.id),
    // Makes the weekly rollout idempotent: a second insert for a week already seeded is
    // just a conflict, not a duplicate row.
    unique('sprints_tab_starts_uniq').on(t.tabId, t.startsAt),
    uniqueIndex('sprints_one_current_per_tab').on(t.tabId).where(sql`${t.isCurrent}`),
  ],
);

// BOARD_STATES_PLAN.md: each board's task states. A task stores the state's KEY, which never
// changes; the label, color, order and description are editable by the board's admins. Seeded
// with the six defaults (shared/status.ts DEFAULT_STATES) by migration 0039 and at every board
// creation — there is no fallback list on the server. A deleted state stays as a tombstone
// (`deleted_at`) so history and stale writes still resolve; `hidden` keeps a state valid but
// out of the pickers.
export const boardStates = pgTable(
  'board_states',
  {
    id: text('id').primaryKey(),
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    label: text('label').notNull(),
    description: text('description'),
    // open | active | waiting | done | closed (shared/status.ts STATUS_CATEGORIES)
    category: text('category').notNull(),
    // A palette token (shared/status.ts STATE_COLORS), never a hex.
    color: text('color').notNull(),
    position: integer('position').notNull(),
    hidden: boolean('hidden').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('board_states_tab_key_uniq').on(t.tabId, t.key)],
);

// A board's custom fields (CUSTOM_FIELDS_PLAN.md), defined the way states are: an immutable `key`
// (a readable slug; what tasks.fields is keyed by and what an API writer sends), an editable
// `label`, and a `type` fixed at creation (shared/fields.ts FIELD_TYPES). Admins edit them; a token
// only ever sets them when it creates the board. A deleted field stays as a tombstone so history
// still resolves its label and its key is never reused on the board.
export const boardFields = pgTable(
  'board_fields',
  {
    id: text('id').primaryKey(),
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    label: text('label').notNull(),
    // url | email | phone | number | text
    type: text('type').notNull(),
    position: integer('position').notNull(),
    hidden: boolean('hidden').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('board_fields_tab_key_uniq').on(t.tabId, t.key)],
);

export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    homeTabId: text('home_tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    // Sprints (SPRINTS_PLAN.md): null = backlog. A plain FK, deliberately NOT part of the
    // Yjs document — sprint assignment is one scalar field with no concurrent-edit problem,
    // unlike prose. Same-board enforced by the composite FK below, like parentTaskId.
    sprintId: text('sprint_id').references((): AnyPgColumn => sprints.id, { onDelete: 'set null' }),
    // Sub-task nesting (SUBTASKS_PLAN D1): the parent task, or null for a top-level task. The ROW
    // is authoritative for the tree — this is NOT derived from the document. Under D2 the doc
    // references root tasks only; a child has no node in the document at all, and the parent's
    // node view renders its subtree from these rows. Same-board nesting is enforced by the
    // composite FK below, cycles + depth by parentAllowed() in routes/tasks.ts.
    // Self-FK set-null so hard-deleting a parent (retention prune) orphans children to top-level
    // rather than cascading them away.
    parentTaskId: text('parent_task_id').references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    text: text('text').notNull().default(''),
    // The task page's body (SPRINTS_PLAN follow-up: task detail page). Distinct from the comment
    // thread — this is the task's own write-up, not conversation.
    description: text('description'),
    // The key of one of the home board's states (board_states). Validated by resolveStatus.
    status: text('status').notNull().default('todo'),
    // P0: real user id of the assignee, constrained in app logic to a member of the home board.
    assigneeId: text('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    // approvedBy/approvedAt are LEGACY: the approval gate was removed, nothing writes them any
    // more; old values stay so history is intact. (The reviewer column went with the review feature.)
    approvedBy: text('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    date: text('date'),
    priority: smallint('priority'),
    // Sibling order within `parent_task_id` — a fractional index key (see shared/rank.ts), compared
    // lexicographically. ONE order for every view (SUBTASKS_PLAN D4): the doc, the outline, and each
    // Kanban column all read it, the last via a materialized path built client-side from the
    // ancestors' ranks. Declared COLLATE "C" in the migration so the DB's idea of string order
    // matches the client's exactly — a locale collation folds case and would disagree.
    // Nullable only until the backfill has run; treat a missing rank as "sorts last".
    rank: text('rank'),
    // owner: legacy free-text display fallback ([Name] token); superseded by assigneeId.
    owner: text('owner'),
    createdBy: text('created_by'), // attribution; access derives from the home tab's board
    // Soft delete (AUDIT_IMPLEMENTATION_PLAN §G): a set deleted_at trashes the row instead of
    // destroying it — recoverable, and the metadata/history survive. Reads filter it out; the
    // PUT upsert clears it (re-adding a task resurrects it). Retention prune hard-deletes later.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedBy: text('deleted_by'),
    // Last non-empty title, retained so a task deleted by backspacing its text still shows a
    // recognizable label in Trash. Set on any write with non-empty text; never cleared by
    // emptying — makes a soft-deleted row self-describing at rest. See AUDIT_IMPLEMENTATION_PLAN §G.
    lastTitle: text('last_title'),
    // Custom field values, keyed by the home board's field keys (board_fields). Only set values are
    // stored; an absent key is an empty field. Writes merge per key (routes/tasks.ts).
    fields: jsonb('fields').$type<Record<string, string | number>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Auto-bumped by a BEFORE UPDATE trigger (see migration) so every write path is covered.
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('tasks_home_tab_idx').on(t.homeTabId),
    index('tasks_assignee_idx').on(t.assigneeId),
    // "does this task have children" / "children of X" — asked once per task by every tree render,
    // and by the subtree walks in delete/restore. Was a seq scan before SUBTASKS_PLAN.
    index('tasks_parent_idx').on(t.parentTaskId),
    // The ordered sibling read: children of X on board B, in rank order, straight off the index.
    index('tasks_tree_idx').on(t.homeTabId, t.parentTaskId, t.rank),
    // The sprint-filtered board read (current sprint / backlog / a past sprint), in rank order.
    index('tasks_sprint_idx').on(t.homeTabId, t.sprintId, t.rank),
    // Search (AGENT_SEARCH_PLAN S1.1). Text terms are `ILIKE '%term%'` on exactly this expression
    // (lib/taskSearch.ts SEARCH_TEXT); pg_trgm makes that an index scan and matches fragments.
    index('tasks_search_trgm_idx')
      .using('gin', sql`(coalesce(${t.text}, '') || ' ' || coalesce(${t.description}, '')) gin_trgm_ops`)
      .where(sql`${t.deletedAt} IS NULL`),
    // Search's `due:` and its default sort, newest change first, within the boards in scope.
    index('tasks_home_due_idx').on(t.homeTabId, t.date).where(sql`${t.deletedAt} IS NULL`),
    index('tasks_home_updated_idx').on(t.homeTabId, t.updatedAt.desc(), t.id.desc()).where(sql`${t.deletedAt} IS NULL`),
    // Target for the composite FK below. Trivially satisfied (id is already the PK) — it exists
    // only so Postgres will accept (parent_task_id, home_tab_id) as a foreign key.
    unique('tasks_id_home_uniq').on(t.id, t.homeTabId),
    // SUBTASKS_PLAN D8: a parent must live on the SAME board. Under MATCH SIMPLE (the default) a
    // composite FK is not enforced when any of its columns is null, so a root task — with a null
    // parent_task_id — passes freely. That is exactly the semantics we want, and it moves the
    // same-board rule out of app logic and into the database.
    foreignKey({
      name: 'tasks_parent_same_board',
      columns: [t.parentTaskId, t.homeTabId],
      foreignColumns: [t.id, t.homeTabId],
    }),
    // A sprint must live on the SAME board as the task — same MATCH SIMPLE reasoning as
    // tasks_parent_same_board: a null sprint_id (backlog) passes freely. Column order must
    // match sprints_tab_id_id_uniq's declared order (tab_id, id).
    foreignKey({
      name: 'tasks_sprint_same_board',
      columns: [t.homeTabId, t.sprintId],
      foreignColumns: [sprints.tabId, sprints.id],
    }),
  ],
);

// Discussion on a task (COMMENTS_PLAN.md). Deliberately NOT part of the Yjs document (D1): the
// doc holds prose plus id-only refs to root task nodes, whereas a comment is an append-only,
// identity-stamped, per-task record — structurally the same animal as `notifications` and
// `audit_log`. Consequence: no CRDT format change, and comments survive doc reconcile untouched.
//
// `body` is PLAIN TEXT carrying `@[name](userId)` mention tokens (shared/mentions.ts). `mentions`
// is DERIVED from it server-side and filtered to members of `tab_id` — a client-supplied recipient
// list would be a notification-spam primitive (D5).
export const taskComments = pgTable(
  'task_comments',
  {
    // Client-generated (nanoid), so a POST replayed from the offline outbox inserts once
    // instead of duplicating the comment (D8).
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    // Denormalized board scope. Authorization and the realtime channel both need the board, and
    // every read would otherwise join `tasks` for it. Set from the task's home_tab_id at insert;
    // never client-supplied. Hard-deleting the task (retention prune) cascades the thread away;
    // SOFT-deleting it leaves the thread, so a restore from Trash brings the conversation back.
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    // A real FK, unlike audit_log.actorId: a comment is user-facing content, not a forensic
    // record. Erasing a user blanks the byline ("deleted user") and the audit log keeps the trail.
    authorId: text('author_id').references(() => users.id, { onDelete: 'set null' }),
    // One level of replies is what the UI renders (D4); the column is here from the first
    // migration so going deeper later needs no schema change. SET NULL, not cascade: deleting a
    // parent comment must not silently take its replies with it.
    parentCommentId: text('parent_comment_id').references((): AnyPgColumn => taskComments.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    mentions: jsonb('mentions').notNull().default([]), // string[] of user ids, server-derived
    editedAt: timestamp('edited_at', { withTimezone: true }),
    // Soft delete + tombstone (D7), mirroring `tasks`. A thread with a hole in it reads as a
    // non-sequitur, so a deleted comment keeps its place and its "deleted" label.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedBy: text('deleted_by'),
    lastBody: text('last_body'),
    // The personal access token's name when it was posted through one (a snapshot; tokens aren't renamed).
    viaLabel: text('via_label'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('task_comments_task_idx').on(t.taskId, t.createdAt), // the thread read
    index('task_comments_tab_idx').on(t.tabId, t.createdAt), // board-wide counts / activity
    // Search's `in:comments` (AGENT_SEARCH_PLAN S1.1).
    index('task_comments_body_trgm_idx').using('gin', t.body.op('gin_trgm_ops')).where(sql`${t.deletedAt} IS NULL`),
  ],
);

// v2 collaboration: a board's access list AND each member's personal view of it.
// PK (tab_id, user_id). A "private" board is just a board with one admin member.
// role: 'viewer' | 'editor' | 'admin'. category_id is the member's personal filing
// (-> projects.id, now used as personal categories). starred/position are per-member.
export const boardMembers = pgTable(
  'board_members',
  {
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('viewer'),
    categoryId: text('category_id'), // -> projects.id (personal category); nullable
    position: integer('position').notNull().default(0),
    starred: boolean('starred').notNull().default(false),
    starredPosition: integer('starred_position'),
    // This member's own wallpaper for the board (shared/wallpaper.ts). Null = plain paper.
    wallpaper: text('wallpaper'),
  },
  (t) => [
    primaryKey({ columns: [t.tabId, t.userId] }),
    index('board_members_user_idx').on(t.userId),
  ],
);

// v2 calendar facet. Recurrence stored as an iCal RRULE (RFC 5545); occurrences are
// expanded on read (no row-per-occurrence). uid = portable iCal identity. external_*
// / sync_token are inert hooks for future Google Calendar / iCal sync.
export const events = pgTable(
  'events',
  {
    id: text('id').primaryKey(),
    // Nullable: null = a 1:1 / no-board meeting (owner-only, see CALENDAR_UI_PLAN.md);
    // set = a project meeting scoped to that board.
    tabId: text('tab_id').references(() => tabs.id, { onDelete: 'cascade' }),
    title: text('title'), // meeting title/summary
    start: text('start'), // ISO datetime (single instance tz — see CALENDAR_UI_PLAN.md)
    end: text('end'),
    allDay: boolean('all_day').notNull().default(false),
    filter: jsonb('filter'), // optional BlockFilter narrowing the board-agenda projection
    rrule: text('rrule'),
    uid: text('uid'),
    externalEventId: text('external_event_id'),
    externalCalId: text('external_cal_id'),
    syncToken: text('sync_token'),
    // Attribution (AUDIT_IMPLEMENTATION_PLAN §B4): events were previously untracked.
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('events_tab_idx').on(t.tabId)],
);

// v2 attendance roster, members-only. (event_id, occurrence_date, user_id) maps to
// iCal ATTENDEE + RECURRENCE-ID + PARTSTAT. status:
// 'accepted' | 'declined' | 'tentative' | 'needs-action' (= going / not / maybe / no-reply).
export const eventAttendance = pgTable(
  'event_attendance',
  {
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    occurrenceDate: text('occurrence_date').notNull(), // 'YYYY-MM-DD' of the instance
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('needs-action'),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.occurrenceDate, t.userId] })],
);

// DORMANT (retired): the Planner's personal time-blocking layer, superseded by the
// calendar on `events` (see CALENDAR_UI_PLAN.md). The UI, routes, store slice, and client
// are gone; this table is kept — NOT dropped — so existing rows stay exportable/erasable
// (server/scripts/export-user.ts, erase-user.ts) and to avoid a destructive migration. No
// live code writes it. A block is OWNED by `user_id` and REFERENCES a tab/board; `filter`
// narrowed a live task projection; `assignee_id` optionally scoped it to one member.
export const timeBlocks = pgTable(
  'time_blocks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    date: text('date').notNull(), // 'YYYY-MM-DD' — the day the block sits on
    start: text('start'), // 'HH:MM' (nullable = all-day / unscheduled)
    end: text('end'),
    label: text('label'),
    filter: jsonb('filter'), // optional saved Filter projection
    assigneeId: text('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('time_blocks_user_date_idx').on(t.userId, t.date),
    index('time_blocks_tab_idx').on(t.tabId),
  ],
);

// (Retired) The Today aggregation tab's blocks/snapshots were dropped in migration
// 0006 when the Planner (time_blocks) replaced them.

// Passkeys (WebAuthn). One row per registered credential; a user may have several.
// `publicKey` is the COSE key stored base64url; `counter` is the signature counter (clone
// detection); `credentialId` is the base64url credential id (unique). Discoverable/resident
// keys enable usernameless "Sign in with passkey". See AUTH_IMPLEMENTATION_PLAN.md (Slice 8).
export const webauthnCredentials = pgTable(
  'webauthn_credentials',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull().unique(),
    publicKey: text('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: jsonb('transports'),
    deviceType: text('device_type'),
    backedUp: boolean('backed_up').notNull().default(false),
    nickname: text('nickname').notNull().default('Passkey'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [index('webauthn_user_idx').on(t.userId)],
);

// Self-serve password reset tokens. Short-lived, single-use (usedAt set on redemption).
// Cascade-deleted with the user. See AUTH_IMPLEMENTATION_PLAN.md (Slice 4).
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    token: text('token').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [index('password_reset_user_idx').on(t.userId)],
);

// Per-member board presence — ONE row per (board, member). Powers the "seen by / edited
// by + time" activity strip next to a board. `lastSeenAt` is bumped by a lightweight
// client beacon when a member opens the board; `lastEditedAt` is bumped (fire-and-forget)
// whenever a member makes a successful write to it. NOT the audit log: this is a compact,
// upsert-in-place presence layer, not an append-only trail. See AUTH_IMPLEMENTATION_PLAN.md.
export const boardActivity = pgTable(
  'board_activity',
  {
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    lastEditedAt: timestamp('last_edited_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tabId, t.userId] }),
    index('board_activity_tab_idx').on(t.tabId),
  ],
);

// Append-only audit trail. `actorId` is intentionally NOT a foreign key: erasing a user
// must PSEUDONYMIZE (not cascade-delete) their trail, and unauthenticated attempts log a
// null actor. Routine content edits write a COARSE row (payload null, high volume from the
// persist path); security/structural events write FULL (redacted) detail. Only the
// retention prune deletes rows. See AUTH_IMPLEMENTATION_PLAN.md (Slice 2).
export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id'), // NO fk — see note above
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    // The board/tab the action happened on (from req.boardScope). Lets a row say "task X
    // ON tab Y" and powers per-board activity queries. See AUDIT_IMPLEMENTATION_PLAN §A.
    scopeId: text('scope_id'),
    method: text('method'),
    payload: jsonb('payload'), // null for coarse rows
    status: integer('status'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_log_created_idx').on(t.createdAt),
    index('audit_log_target_idx').on(t.targetType, t.targetId),
    index('audit_log_scope_idx').on(t.scopeId, t.createdAt),
    // Support the admin audit board's is/is-not filtering on actor + action (composite with
    // createdAt so a filtered query still walks the keyset order cheaply).
    index('audit_log_actor_idx').on(t.actorId, t.createdAt),
    index('audit_log_action_idx').on(t.action, t.createdAt),
  ],
);

// Per-user notification feed (NOTIFICATIONS.md). One row per delivered notification — the
// in-app bell/list AND the read state. Distinct from `audit_log` (which is the org-wide
// forensic trail): this is a small, recipient-scoped, user-facing feed. Every row is emitted
// through the single `notify()` spine (server/lib/notify.ts), which also fans it live over the
// user's realtime channel and, when the user is offline, pushes it to their devices.
// `actorId`/`tabId` are NOT FKs (like audit_log's actorId): a notification is a point-in-time
// record that must survive the actor or board being erased/pruned.
export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Event kind: 'task_assigned' | 'review_requested' (legacy) | 'task_approved' | 'board_added' |
    // 'comment_mention' | 'comment_added'.
    // Kept as free text (not an enum) so new kinds don't need a migration.
    type: text('type').notNull(),
    title: text('title').notNull(), // the one-line headline shown in the feed
    body: text('body'), // optional second line
    // The board to open when the notification is clicked (null for account-level events later).
    // Not an FK: a pruned/left board should leave the historical notification intact.
    tabId: text('tab_id'),
    // The task / comment it is about, so a click lands on the thing itself, not just the board.
    // Also not FKs: a deleted task leaves the historical notification (the link just opens the board).
    taskId: text('task_id'),
    commentId: text('comment_id'),
    actorId: text('actor_id'), // who caused it (for an avatar/initials); no FK — see note above
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('notifications_user_idx').on(t.userId, t.createdAt)],
);

// Web-push endpoints (NOTIFICATIONS.md, Phase 4). One row per browser/device a user opted in
// from. `endpoint` is the push service URL (unique); `p256dh`/`auth` are the client's keys the
// server encrypts each payload to. A dead endpoint (410/404 on send) is deleted by the sender.
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('push_subs_user_idx').on(t.userId)],
);

// Uploaded files (DOCUMENTS_PLAN.md). The BYTES live in S3-compatible object storage, never here —
// only this row does. That is the 2026-09-13 revision: storing them as chunked bytea kept pg_dump
// complete but cost a chunk table, content-addressed keys and refcount races, which is too much
// engineering for an upload layer. Consequence to remember: a restored dump brings back rows whose
// objects live in whatever bucket the instance was configured for.
//
// Shape mirrors `task_comments` deliberately — denormalized board scope for authorization and the
// realtime channel, soft-delete tombstone so Trash/restore works, and an author FK that survives
// user erasure.
export const documents = pgTable(
  'documents',
  {
    // Server-generated (nanoid). Unlike task_comments, this does NOT need to be client-generated
    // for replay safety: uploads deliberately bypass the offline outbox (DOCUMENTS_PLAN D1), so
    // there is no queued POST that could be replayed twice.
    id: text('id').primaryKey(),
    // Board scope. Authorization and the realtime channel both need it, and it is what makes a
    // document reachable at all; never client-supplied on write, it comes from the URL (D7).
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    // Optional attachment point. SET NULL, not cascade: deleting a task must not silently destroy
    // the file someone uploaded to it — it falls back to being a board-level document.
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    // Opaque random object key. NOT derived from the content: nothing about the bytes leaks through
    // the key, and two identical uploads stay independent objects, so deleting one can never strand
    // the other. Unique because it is what we hand the bucket.
    storageKey: text('storage_key').notNull().unique(),
    filename: text('filename').notNull(),
    // Sniffed server-side, never the client's declared type — it decides the download's
    // Content-Type, and a lie there is how an upload becomes stored XSS.
    mime: text('mime').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    // Integrity only, not identity (see storageKey). Null if hashing was skipped.
    sha256: text('sha256'),
    // Plain text pulled out of the file on upload (CONTRACT_TO_PROJECT_PLAN D2). Everything the
    // commitment extraction does reads this, never the bytes — the bytes are in a bucket and the
    // model needs text anyway.
    textContent: text('text_content'),
    // 'pending' | 'ok' | 'no_text_layer' | 'unsupported' | 'too_large' | 'failed'.
    // `no_text_layer` is the important one: a PDF that is almost certainly a SCAN. Saying so beats
    // extracting a handful of garbage characters and then confidently finding commitments in them.
    textStatus: text('text_status').notNull().default('pending'),
    textChars: integer('text_chars'),
    extractedAt: timestamp('extracted_at', { withTimezone: true }),
    // Real FK, like task_comments.authorId: a document is user-facing content, not a forensic
    // record. Erasing a user blanks the byline; audit_log keeps the trail.
    uploadedBy: text('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    // Soft delete: the row is tombstoned and the OBJECT IS KEPT, because Trash must restore. The
    // retention prune is what finally deletes the object, then the row (DOCUMENTS_PLAN §6).
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedBy: text('deleted_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('documents_tab_idx').on(t.tabId, t.createdAt), // the board's file list
    index('documents_task_idx').on(t.taskId), // a task's attachments
  ],
);

// One commitment pulled out of a document — a deliverable, an exclusion, a date, a payment trigger
// or a limit (CONTRACT_TO_PROJECT_PLAN D11). The valuable kinds are `exclusion` and `limit`: every
// tool can list deliverables, almost none surface what you agreed NOT to do, or that you promised
// two rounds of revisions and are on round four.
//
// Nothing here is authoritative (D8). Rows land as `proposed` and a human accepts them. The
// document stays the source of truth; this table is a derived, reviewable view of it.
export const documentItems = pgTable(
  'document_items',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    // Denormalized board scope, like task_comments and documents: authorization and the realtime
    // channel both need it, and every read would otherwise join documents to get it.
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // deliverable | exclusion | date | payment | limit
    text: text('text').notNull(), // the commitment, in plain language
    // VERBATIM from the document, and verified to actually appear in text_content before this row
    // is written (D6). This is the anti-hallucination gate and the reason a reader can believe the
    // row: an invented commitment in a contract is worse than no feature, because someone acts on
    // it. A model that cannot quote gets its output dropped, so weak models yield FEWER items
    // rather than wrong ones.
    sourceQuote: text('source_quote').notNull(),
    sourceOffset: integer('source_offset'), // into text_content, so the UI can jump to context
    dueDate: text('due_date'), // 'YYYY-MM-DD', when kind='date' and the contract stated one
    confidence: real('confidence'), // the model's own; advisory, never a gate
    status: text('status').notNull().default('proposed'), // proposed | accepted | rejected
    // Non-null means a person touched this row, and re-running extraction must leave it alone
    // (D7). Silently overwriting someone's correction is how this feature would lose trust.
    editedAt: timestamp('edited_at', { withTimezone: true }),
    editedBy: text('edited_by').references(() => users.id, { onDelete: 'set null' }),
    runId: text('run_id'), // which extraction run produced it, for debugging a bad prompt
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('document_items_doc_idx').on(t.documentId, t.kind),
    index('document_items_tab_idx').on(t.tabId),
  ],
);

// ── Board secrets (SECRET_LINKS_PLAN.md, reshaped to "boards with secrets") ─────────────────────
//
// A board's credential vault. Encrypted SERVER-SIDE under VAULT_KEY (D5) — deliberately not
// zero-knowledge, so SSO/passkey users can have one. Every `*_enc` column is a sealed string from
// server/lib/vault.ts whose AAD binds it to (tab_id, id, field): a ciphertext copied onto another
// entry or another board fails to open rather than leaking there. Only `name` is plaintext, because
// the list has to render without decrypting secrets.
//
// Access is board ADMINS ONLY, plus the board's network policy below, plus a fresh step-up for
// anything that reveals or changes a value. Entries never enter the Yjs doc, /api/state, the
// offline snapshot or the agent API — the only way to a value is POST /api/secrets/:id/reveal.
// Hard delete, no Trash: a deleted credential lingering in a tombstone is the opposite of the point.
export const secretEntries = pgTable(
  'secret_entries',
  {
    id: text('id').primaryKey(),
    tabId: text('tab_id')
      .notNull()
      .references(() => tabs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    usernameEnc: text('username_enc'),
    secretEnc: text('secret_enc').notNull(),
    urlEnc: text('url_enc'),
    notesEnc: text('notes_enc'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('secret_entries_tab_idx').on(t.tabId)],
);

// A board's network policy for its secrets: when `allowed_cidrs` is non-empty, every secrets
// request for that board must come from inside one of them. Its own table rather than a key in
// `tabs.settings`, because settings travel to every member in /api/state and are writable through
// the generic tab PATCH, which does not demand a step-up.
export const secretPolicies = pgTable('secret_policies', {
  tabId: text('tab_id')
    .primaryKey()
    .references(() => tabs.id, { onDelete: 'cascade' }),
  allowedCidrs: jsonb('allowed_cidrs').notNull().default([]),
  updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// One-time secret links (D1–D4). Server-opaque: `ciphertext` is AES-GCM output from the browser and
// the key lives in the URL fragment, which never reaches us. There is deliberately no plaintext path
// anywhere in the app. The burn (POST /api/public/secret-links/:id/reveal) is one atomic update that
// also blanks `ciphertext`, so a read link holds nothing worth stealing afterwards.
export const secretLinks = pgTable(
  'secret_links',
  {
    id: text('id').primaryKey(), // URL id; the key is the fragment, not this
    ciphertext: text('ciphertext').notNull(), // base64url(iv ‖ AES-GCM output); '' once burned
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    // The board the link was shared from, if any — only so its Secrets view can list it.
    tabId: text('tab_id').references(() => tabs.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    viewedAt: timestamp('viewed_at', { withTimezone: true }), // non-null = burned
    viewedIp: inet('viewed_ip'), // trust-on-first-use pin (D4)
    pinPrefix: integer('pin_prefix').notNull().default(32), // IPv4 width; IPv6 maps 32→128, 24→64
    // Last attempt to open the link AFTER it was read, from outside the pinned range — the signal
    // that a link leaked in transit. Shown to the sender; the attempt itself is always refused.
    foreignAttemptAt: timestamp('foreign_attempt_at', { withTimezone: true }),
    label: text('label'), // sender-side only; NEVER returned by the public route
  },
  (t) => [
    index('secret_links_expiry_idx').on(t.expiresAt),
    index('secret_links_creator_idx').on(t.createdBy, t.createdAt),
  ],
);
