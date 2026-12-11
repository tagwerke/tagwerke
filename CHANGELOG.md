# Changelog

All notable changes to Tagwerke are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (0.x: minor bumps may include breaking
changes, called out explicitly). Database migrations are forward-only and apply
automatically on boot — always take a backup before upgrading.

## [Unreleased]

### Changed

- **Field keys** — a new custom field can no longer take a key that search reads as a built-in
  qualifier (`board`, `status`, `is`, `assignee`, `sprint`, `due`, `created`, `updated`, `priority`,
  `parent`, `under`, `has`, `no`, `in`, `sort`). A label that would produce one gets `_field` appended
  ("Status" → `status_field`); an explicit one is refused. Existing fields keep their keys; the catalog
  marks such a field `searchable: false`.
- **Task change feed** — `GET /api/state/changes` applies the token's board reach in the query, so a
  token that reaches few boards gets full pages instead of short or empty ones.

- **Boards page** — spaces are now a row of pills (All, then each space with its board count); pick
  several to see their boards together, or none for all. Boards are ordered by when they last changed,
  newest first, and notes edits and renames count (migration `0043` adds `tabs.updated_at`; existing
  boards start from their newest task). The search box is the board's own, with a filter button that
  opens Status, Assignee and Priority; the old priority, has-date and due-soon pills, the mobile
  filter sheet and the grouped-by-space view are gone, and the strip now shows on phones too.

### Added

- **Hide filters on a board** — every filter (status, sprint, assignee, priority, and due date or a
  custom field from the table) can now hide its values instead of showing only them; flip it with the
  Only / Hide switch in the filter menu, the toggle before the status pills, or the "is / is not" on a
  filter's chip. Alt+click a status pill hides it. In the search, `-word` hides tasks that mention it.
- **Filter from the table** — right-click a value (a sprint, an assignee, a status, a field's value…)
  and choose *Show only* or *Hide*, or clear that column's filter. Filters the filter menu has no
  picker for show as chips in the bar, each removable in place.
- **Boards remember how you left them** — the view (Table, Notes, Files), which sub-task lists are
  folded, and the search text now survive going to a task, another board or the calendar and back.
  The view and folds are kept per board in the browser; the search for the browser tab.
- **Session journal convention** (`docs/claude-code/journal/`) — a documented way to use one board as an
  agent's durable memory across machines and sessions, so work started on one machine can be continued
  from another. Four states (Handoff, In session, Absorbed, Stale), sprint rollups to bound how much an
  agent reads, a CLAUDE.md read contract, and an installable `tagwerke-handoff` skill that writes one
  record per coding session. Documentation only: no API, schema or behaviour change.

- **Task search for agents** — `GET /api/tasks?q=…` searches every board the caller reaches with a
  GitHub-style query: `board:"Leads Bristol" is:active assignee:me sprint:current`, `is:overdue sort:due`,
  `under:<id>`, custom fields by key (`fit:>=7`, `website:*`), words in titles and descriptions (and
  comments with `in:comments`). Every state is searched unless the query names one, and the answer
  says so. Answers are compact (`view=full` for more), 25 per page with a stable cursor, with totals
  counted up to 1,000 (`totalCapped` past that); they repeat back how the query was read, and say what
  to change when a name or task id is unknown or ambiguous. `count=status` (or `assignee`, `sprint`,
  `board`, `priority`) answers exact totals instead.
  `GET /api/tasks/{id}` returns one task with its ancestors, sub-tasks and latest live comments, and
  `GET /api/catalog` lists the boards, sprints, states, fields and members, without tasks or Notes.
  Board tokens get the same search on their board at `/api/agent/tasks`, and `/api/agent/board` now
  says when it cut its list at 500 tasks. The Claude Code skill searches instead of downloading
  `/api/state`. Migration `0044` enables `pg_trgm` and adds the search indexes.

- **Custom fields** — each board can define up to 20 fields of its own (Board settings → Fields): a
  link, email, phone, number or short text. They show on every task's page, links and emails as
  something you can click, and a field can be renamed, hidden, reordered or deleted (its values stay
  in each task's history). A field's type is fixed when it's made. Edits change one field at a time,
  so two people filling in different fields of the same task both land. History records each change
  under the field's name at the time, and a task restored to an earlier point gets its field values
  back. Moving a task keeps the values the new board has a matching field for and says how many it
  dropped. API writers use `fields` on task writes and read `fieldsByBoard` from `/api/state`; agents
  can read every field but write only text and number fields.
- **Table columns** — each board picks which columns its table shows and in what order (Board settings →
  Table), the same for everyone on the board; Status, Assignee, Due, Priority, Sprint and Parent can each be
  hidden, and any custom field can be shown as a column and sorted by. Board admins can also add a column
  straight from the table: the + at the end of the header asks for a name and a type and makes it a new
  field. A field column's header lets admins rename the field, hide the column, or delete the field.
  Migration `0042` gives every existing board the columns it shows today.
- **Create-only task writes** — `POST /api/tasks` creates a task, or does nothing if the id already
  exists, for importers and other scripts that may send the same task twice: a task someone has since
  worked on, trashed or set to a "do not contact" state is never overwritten or brought back.
- **Board templates** — a new board created through the API can bring its own states and fields
  (`POST /api/tabs` with `states` and `fields`), checked whole before anything is created.
- **Delete forever** — board admins can delete a task from the Trash for good, with its trashed
  sub-tasks, comments and the notifications that quote it, for when someone asks to be erased. Its
  history keeps that it happened and which fields changed, but not the title or any value. Files
  attached to it stay on the board and are listed so they can be deleted too.
- **Per-board task states** — each board can name, color, order, describe and hide its own task
  states (Board settings → Task states; admins edit, everyone can read what each one means). Every state
  picks a category — Not started, In progress, Waiting, Done or Closed — and the app goes by the
  category, not the name: the checkmark, the overdue flag, sprint carry-over and the sub-task bar
  all work the same on a board whose done state is called "Won". A board always keeps at least one
  Not started and one Done state. Deleting a state that tasks use moves them to a state you pick
  (Trash included), or you can hide it instead. Moving a task to a board that lacks some of its
  states asks where they go. History shows each status under the name it had at the time. Agents
  and API tokens read a board's states from `statesByBoard` in `/api/state` (and `states` on the
  agent board read); an unknown status is refused with the valid list.
- **API tokens** — personal access tokens (Security) let your own scripts and agents act as you on
  the boards you tick, with separate permissions for tasks, comments and boards; board admins can
  also mint a token for a project's agent (Board settings → People → Agents) that reads the board and can comment
  and create or edit tasks. Tokens are shown once, expire (30/90/365 days), can be revoked any time,
  and never reach secrets, members, board settings or account security. See `docs/access-tokens.md`.
- **Board filters and search** — the board's Sprint, Assignee, Status and Priority filters are multi-select, with
  a search box at the right (matches titles, Esc clears) and a Clear filters button. Your sprint and
  assignee choices are remembered per board. When a sub-task matches but its parent doesn't, the
  parent stays in the outline, dimmed, so the nesting still reads.
- **Group from the table headers** — click Status, Assignee or Sprint to group by it (A→Z, then
  Z→A, then back to the outline); one column at a time. This replaces the Group dropdown and the
  "Top level only" toggle, and the group label rows are gone. The Kanban stays grouped by Status.
- **New tasks start where the filters are** — the add line presets the sprint and assignee you're
  filtered to, and is hidden when several are selected.

- **Point-in-time restore for a task** — every row in a task's History drawer is now a point you
  can put the task back to. Its title, status, assignee, due date and priority are
  reconstructed from the audit trail and rewritten; where the task sits on the board is left
  alone. Values today's board would refuse (an assignee who has since left) are kept as they are
  and reported rather than forced, and the restore is itself recorded — so it can be walked back
  from the same list.

### Fixed

- **Task page breadcrumbs** end on the task you are viewing, so the crumb before it is its parent —
  the parent used to be last, which made the board crumb look like one step back when it was two.
  A sub-task's inline "Parent ›" crumb now opens the parent task rather than just its board.

### Security

- **Adding a passkey needs a fresh sign-in** (the ten-minute step-up), and the account's owner is
  emailed whenever one is added. Before, any signed-in session could add one, and a passkey
  outlives sessions — so a borrowed or stolen session could leave a lasting way in. An account that
  signs in only through SSO (no password, two-factor or passkey) gets the step-up from the SSO
  login itself, so it can still add its first passkey.
- **A password reset removes every passkey**, along with every session, so it really does close
  every way in. The reset screen says so when it happens.
- **Passkey challenges are single-use and expire on the server.** They used to live only in a
  signed cookie, which the server could neither expire nor spend; with synced passkeys (whose
  signature counter is always 0) a captured sign-in could be replayed. Each challenge is now also
  bound to its purpose (sign-in, adding a passkey, step-up) and user.
- **Passkeys must verify the user** (biometric or PIN) to sign in, to add one, and to step up.
  A security key without a PIN, accepted on a single touch before, now asks the browser to set
  a PIN. Phones and laptops already verify, so nothing changes there.

### Removed

- **The board's Events tab** and the board location field it held. Use the Calendar for events.
- **"Require review before Done"** — the board setting, the approval gate and the "Task approved"
  notification are gone. `in_review` is now an ordinary status that nothing gates on. Old approval
  stamps stay in the database but are no longer shown or written.
- **Reviewer** — the field, its picker, the "review requested" notification and the reviewer's copy of
  new-comment notifications are gone. Assign the task to whoever should look. Existing reviewer
  values are dropped by the migration; past history entries that mention one still read as before.

### Changed

- **The board toolbar is built around search.** The search box now searches task descriptions as well as
  titles; a row found by its description shows the matching words under its title. The button at the
  search box's right edge opens the Sprint, Assignee and Priority filters, and shows how many of them are
  on. Status is a row of pills next to the search, one per state with a count. The table's rows now run
  the full width of the board.
- **Board settings, in one place** — the panel on the right of every board is gone, and the table
  gets its full width. Everything about a board that isn't its work now lives in one Board settings
  modal, grouped as Board (General, People, Permissions), Work (Task states, Sprints), Records
  (History, Trash) and Admin (Secrets access, Danger zone). Every way in opens it at the right
  section: Share and the live avatars open People; the ⋯ next to the star opens settings, History,
  Trash, or Leave/Delete; the Status, Sprint and Assignee lists, in the toolbar filters and in the
  table cells, end in "Edit states…", "Manage sprints…" and "Invite someone…"; and search (Ctrl+K)
  finds settings by the words people use ("trash", "bin", "invite", "workflow"). Each section has its
  own URL (`/b/:id/settings/people`); the old `/b/:id/sprints` still lands on Sprints. A board can
  now be deleted from inside it (Danger zone, admins), not only from its card on the grid. People
  shows when each member last edited or opened the board, and the board's API tokens appear there
  as its Agents. The current sprint is tagged "current" instead of starred. Help (?) is in the top
  bar on every page. Pressing Escape in search or help no longer also leaves the board.
- **Migration `0039`** gives every existing board the six default states (Todo, In progress,
  Blocked, In review, Done, Cancelled — the keys tasks already store, so no task changes) and drops
  the unused `tasks.done` column. Take a backup before upgrading.
- **Only a comment's author can delete it.** Board admins can no longer remove other people's
  comments.

### Fixed

- **Restoring from Trash brings the title back.** A task whose text was empty when it was deleted
  used to return as a blank line, even though the Trash listed it under its old name. Restore now
  recovers the last non-empty title (from the retained title, else the audit trail) for the whole
  restored subtree, and publishes the restored rows to everyone on the board instead of leaving
  peers with an empty placeholder until their next resync.

## [0.2.0] — 2026-07-20

Second public release. The headline is **collaboration**: Tagwerke is now real-time and
no longer reads as a single-player tool. Database migrations (through `0024`) apply
automatically on boot — **take a backup before upgrading** (the built-in daily backup or
`scripts/backup.sh`).

### Added

- **Keystroke-level co-editing (Yjs CRDT)** — two people edit the same board's text at
  once with character-granular merge and live cursors; no locks, no last-write-wins loss.
  One authoritative `Y.Doc` per board over the app WebSocket; `docJSON` is now a derived
  snapshot.
- **Live updates** — task/entity changes and **board-membership changes** (add/remove/role)
  fan out over the socket, so peers and the affected user's sidebar update without a refresh.
- **Notifications** — presence-routed: a live in-app bell when you're connected, and **web
  push** to your phone/desktop when you're away (task assigned, review requested, approved,
  added to a board). Opt-in per device; in-app is always on. The `get.sh` installer
  auto-generates the required VAPID keypair.
- **Calendar** — a `/calendar` route with a day/week grid: drag to move, drag-edge to
  resize, cross-day drag, an inline event editor, a sidebar agenda, and meeting RSVP.

### Changed

- **Tasks are now first-class entities** — the database row is the single source of truth
  for a task's text, status, and existence; the board document holds prose plus id-only
  references, and the server reconciles the two on every change. This structurally removes
  a class of bugs where a restored or dropped task failed to reappear on the board.
- **The time-block Planner was retired**, replaced by the calendar as the time-oriented view.

### Fixed

- New-board text/tasks could be lost on the first refresh due to a membership race on the
  document-join; the client now retries a rejected join, and first-session state persists
  durably.

### Known limitations

- No comments on tasks yet, and no importers (CSV/Jira) — both are planned next.
- No SAML, no SCIM, no public API tokens/webhooks.
- Audit retention pruning is still a manual command (schedule it via cron).

## [0.1.0] — 2026-07-07 (first public release)

First public, versioned release.

### Core

- Text-first boards: tasks are typed as text in a document editor, with inline
  `/due`, `/status`, `/p1` slash commands and `@mention` assignment from real board
  members.
- Reference-not-copy data model: one canonical task record; the **Planner** shows live
  views (time blocks) of your boards via references and filters — never copies.
- Boards, projects, calendar events (with recurrence), per-board sharing with
  viewer/editor/admin roles.
- Search palette (Ctrl/Cmd+K).
- Installable **PWA with offline support**: durable IndexedDB write outbox that replays
  on reconnect, offline snapshot so a fully offline reload keeps your work.

### Security & compliance

- Invite-only registration; Argon2id password hashing; signed HttpOnly session cookies;
  rate-limited auth with lockout.
- **OIDC SSO** (Authorization Code + PKCE), configured in-app: invite-gated account creation
  with an optional allowed-domain filter, enforced-SSO mode with lockout-proof fallback.
- **TOTP 2FA** and **WebAuthn passkeys**; password reset via branded email (SMTP).
- **Append-only audit log** with field-level diffs for content edits; admin view +
  export; per-object task/board history; retention prune command.
- **Soft-delete** for tasks with trash + restore (30-day default purge).
- Admin console (users, invites, 2FA/passkey resets, roles) behind a sudo step-up.
- GDPR operator tooling: full per-user JSON export and erasure commands.

### Deployment

- Two-container `docker compose` stack (app + Postgres): named volume, healthchecks,
  `restart: unless-stopped`, `/health` endpoint, migrations auto-apply on boot.
- No telemetry, no phone-home; air-gap-clean in the default configuration.
- **Automatic daily backups, on by default**: the server dumps its whole database
  (full `pg_dump -Fc`, every table, with a row-count manifest and optional age
  encryption) to a host-mounted `./backups/` folder — separate from the database
  volume — and prunes past `BACKUP_KEEP`. No setup, no cron; opt out with
  `BACKUP_DISABLED=true`. Nothing is ever uploaded anywhere.
- Backup tooling: `scripts/backup.sh` takes the same backup on demand;
  `scripts/restore-drill.sh` restores any dump into a throwaway container and
  verifies completeness (tables, migrations journal, row counts) — cron-friendly,
  exits non-zero on a bad backup; `scripts/selftest.sh` proves the whole loop
  (fresh install → automatic backup → verified restore) in one command on an
  isolated throwaway stack.
- Docs: self-hosting guide (backup/restore, upgrades) and data-residency statement.

### Known limitations

- No real-time multi-user sync: other users' edits appear on refresh; concurrent editing
  of the same board text is last-write-wins.
- No SAML, no SCIM, no importers, no public API tokens/webhooks, no notifications yet.
- Audit retention pruning is a manual command (schedule it via cron).
