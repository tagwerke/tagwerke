# Changelog

All notable changes to Tagwerke are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/) (0.x: minor bumps may include breaking
changes, called out explicitly). Database migrations are forward-only and apply
automatically on boot — always take a backup before upgrading.

## [Unreleased]

## [0.2.0] — 2026-12-11

Second public release, and a big one: everything since 0.1.0 in July. Tagwerke is now
multi-user in real time; a board is a **Table** of tasks plus **Notes** that mention them;
tasks nest, carry comments, sprints, per-board states and custom fields; and scripts and AI
agents can work your boards through scoped tokens. Files, AI commitment extraction and board
secrets arrive as opt-in features that stay off until you configure them.

### Upgrading from 0.1.0

- **Take a backup first** (the built-in daily backup, or `scripts/backup.sh`). Migrations `0019`
  through `0045` apply automatically on boot and are forward-only; going back to 0.1.0 means
  restoring that backup.
- **Upgrade by re-running the installer with the new version**, rather than only editing
  `TAGWERKE_VERSION`:

  ```bash
  curl -fsSL https://get.tagwerke.com | sudo TAGWERKE_VERSION=0.2.0 sh
  ```

  This keeps your `.env`, secrets and data, and fetches the 0.2.0 compose bundle. The 0.1.0
  bundle doesn't pass the new settings (push keys, file storage, AI, vault key, SES) into the
  container, so with the old bundle those features can't be turned on. The installer also
  generates the web-push keys if you don't have them yet.
- **On first boot, existing data is converted in place:** every task gets a sibling order
  (`rank`), and every board document becomes Notes, with each task it held turned into a
  mention of that task (see *Changed*). Both steps are idempotent; later boots do nothing.
- **Things that are gone:** the time-block Planner, the Kanban view, the review-before-Done gate
  and the Reviewer field (see *Removed*). Time-block rows stay in the database but are no longer
  shown; Reviewer values are dropped.
- **New optional settings** (all off when unset, see `install/compose.app.yml`):
  `S3_*` for Files, `AI_ENDPOINT`/`AI_MODEL`/`AI_API_KEY` for commitment extraction,
  `VAULT_KEY` for board secrets, `AWS_SES_REGION` as an alternative to SMTP, and `APP_BIND` to
  publish the port on one address only.
- **Check `TRUST_PROXY` if your proxy is unusual.** The client address is now taken from
  `X-Forwarded-For` only when the request comes through a trusted proxy (see *Security*). The
  default trusts proxies on private networks, so the bundled Caddy setup and Traefik/Dokploy work
  unchanged, and the installer's plain-HTTP mode sets `false`. A proxy on another host must be
  listed (`TRUST_PROXY=203.0.113.10`). An invalid value stops the server at boot.

### Added

**Working together**

- **Keystroke-level co-editing (Yjs CRDT)**: two people edit the same board's Notes at once with
  character-level merge and live cursors; no locks, no last-write-wins loss.
- **Live updates**: task changes, comments and **board-membership changes** (add, remove, role)
  reach everyone on the board without a refresh.
- **Comments on tasks**: a thread on every task, shown with the task's history as one Activity
  timeline (changes and comments in order). Comments are rows, not document text, so they
  survive any edit to the board.
- **Notifications**: a live in-app bell, and **web push** to your phone or desktop when you're
  away (assigned to you, a comment or an @mention, added to a board). Opt-in per device. A notification opens
  the task, and for a comment, scrolls to it.
- **Calendar**: a `/calendar` page with day and week grids; drag to move, drag an edge to
  resize, drag across days, an inline event editor, and meeting RSVP.

**Boards and tasks**

- **Sub-tasks**: tasks nest (by drag, or Alt+→ / Alt+← in the table), carry a progress strip,
  and completing a parent with open sub-tasks offers to close them too. Sub-tasks always live
  on their parent's board.
- **A page for every task** (`/b/:board/task/:id`): fields, description, sub-tasks and activity
  in one place, with a real back button.
- **Sprints**: weekly sprints per board, created and rolled over automatically; unfinished tasks
  carry into the next one, and a Backlog holds the rest.
- **Per-board task states**: each board can name, color, order, describe and hide its own
  states (Board settings → Task states). Every state picks a category (Not started, In
  progress, Waiting, Done or Closed) and the app goes by the category, not the name: the
  checkmark, the overdue flag, sprint carry-over and the sub-task bar all work the same on a
  board whose done state is called "Won". Deleting a state that tasks use moves them to one you
  pick, or you can hide it instead. Moving a task to a board that lacks some of its states asks
  where they go.
- **Custom fields**: up to 20 per board (Board settings → Fields): a link, email, phone, number
  or short text, clickable where it makes sense. Fields can be renamed, hidden, reordered or
  deleted (values stay in each task's history). History records each change under the field's
  name at the time.
- **Table columns**: each board picks which columns its table shows and in what order, the same
  for everyone; any custom field can be a column and sorted by. Admins can add a column straight
  from the table header.
- **Quick-add line**: type a task anywhere in the table, with the same `/due`, `/p1`, `@name`
  commands as before. New tasks start in the sprint and assignee you're filtered to.
- **Work the table from the keyboard**: arrows move between cells, Enter or typing edits, Escape
  reverts, Alt+↑ / Alt+↓ reorders among siblings.
- **Move tasks**: to another board by command (the sub-tree travels with it, and assignments the
  destination can't hold are cleared and reported), or around a board by drag, including with a
  finger.
- **Search and filters**: the board's search covers titles and descriptions (matching words
  shown under the title); Status, Sprint, Assignee, Priority and custom-field filters are
  multi-select, and every filter can **hide** values instead of showing only them (Only / Hide
  switch, Alt+click a status pill, `-word` in the search). Right-click a value in the table to
  show only it or hide it. Click a Status, Assignee or Sprint header to group by it.
- **Boards remember how you left them**: the view, folded sub-task lists and the search text
  survive going to a task, another board or the calendar and back.
- **Make a task from a note**: select words in Notes, press *Make a task*, and the words become
  a task with a link left in their place.
- **Point-in-time restore for a task**: every row in a task's history is a point you can put the
  task back to (title, status, assignee, due date, priority, custom fields). The restore is
  itself recorded, so it can be walked back.
- **Delete forever**: board admins can delete a task from the Trash for good, with its sub-tasks,
  comments and the notifications that quote it, for when someone asks to be erased. History
  keeps that it happened, but not the title or any value.
- **CSV import**: create a new board from a CSV export, including a parent column that names
  parents by title, so a hierarchy comes across.
- **Tabs for open boards**: every board you open gets a tab (closable, reorderable by drag, kept
  across a refresh); Settings → Layout picks whether tabs or the header go on top.
- **Board wallpapers**: a personal color or pattern per board, only for you.

**Files, AI and secrets (opt-in)**

- **Files**: attach documents to a board or a task. Bytes go to any S3-compatible store (MinIO,
  Garage, Cloudflare R2, S3), never Postgres; per-file and per-board limits; downloads are
  always served as attachments with a sniffed type. Off until `S3_*` is set.
- **Commitment extraction**: for an uploaded contract, an AI pass proposes the commitments in
  it, each with a quote that the server checks word for word against the document before
  showing it. Nothing becomes a task until a person accepts it. Works with any
  OpenAI-compatible endpoint, including a local one (Ollama, llama.cpp, vLLM), so nothing has
  to leave your network. Off until `AI_ENDPOINT` and `AI_MODEL` are set.
- **Board secrets**: an admin-only vault per board, encrypted with `VAULT_KEY` (AES-256-GCM),
  behind a fresh step-up and an optional IP allowlist, plus **one-time secret links** that are
  encrypted in the browser and burn on first read. Values never reach the audit log, the
  offline cache or the API. Off until `VAULT_KEY` is set; rotate with `VAULT_KEY_PREVIOUS`.

**API and agents**

- **API tokens**: personal access tokens (Settings → Security) let your own scripts and agents
  act as you on the boards you tick, with separate permissions for tasks, comments and boards.
  Board admins can mint a board token for a project's agent (Board settings → People →
  Agents). Tokens are shown once, expire (30/90/365 days), can be revoked, and never reach
  secrets, members, board settings or account security. Anything done with a token shows the
  token's name next to the person. See `docs/access-tokens.md`.
- **Task search API**: `GET /api/tasks?q=…` searches every board you reach with a GitHub-style
  query (`board:"Leads" is:active assignee:me sprint:current`, `is:overdue sort:due`,
  `fit:>=7`), with stable paging and `count=status` totals. `GET /api/tasks/{id}` returns one
  task with its ancestors, sub-tasks and comments; `GET /api/catalog` lists boards, sprints,
  states, fields and members.
- **Writes for importers and agents**: `POST /api/tasks` creates a task or does nothing if the
  id exists (never overwrites work someone has done); `POST /api/tabs` can bring its own
  states and fields as a template.
- **Catch-up feeds**: tokens can read the notification feed and a task change feed with
  cursors, and read Notes as Markdown.
- **Claude Code skill**: served by your own instance, so an agent can search, update and comment
  on your boards with a token. `docs/claude-code/` also documents a session-journal convention
  for using a board as an agent's memory across machines.

**Operations**

- **`APP_BIND`**: publish the app's port on one address (e.g. `127.0.0.1` behind a reverse
  proxy) instead of every interface. Defaults to `0.0.0.0`, so nothing changes unless you set it.
- **Email over the SES API**: set `AWS_SES_REGION` to send with a send-only AWS key instead of
  SMTP credentials. The server reports mail health at boot, and `npm run mail:test` checks it.

### Changed

- **A board's document is now Notes, and tasks live in the Table.** Tasks are first-class rows,
  and Notes can *mention* a task (showing its live title and linking to it) but no longer
  contains one; deleting a mention deletes a link, not a task. Existing documents are converted
  on first boot: each task list becomes a run of mentions, so no note loses its context. The
  `- ` gesture that turned a line into a task is gone; use the quick-add line or *Make a task*.
- **A board has three views: Table, Notes and Files** (plus Secrets for admins).
- **Board settings, in one place**: everything about a board that isn't its work lives in one
  modal (General, People, Permissions, Task states, Sprints, Fields, Table, History, Trash,
  Danger zone), each section with its own URL. The right-hand board panel is gone, so the table
  gets the full width.
- **Boards page**: spaces are a row of pills (pick several, or none for all), boards are ordered
  by when they last changed, and the board search has a filter menu.
- **Spaces moved into app Settings**, alongside Layout and Security. The sidebar agenda is gone;
  the calendar has its own tab.
- **Edits wait two seconds to settle before saving**, so a typed field no longer writes a change
  and an audit row at every pause. Leaving the page still saves at once.
- **Only a comment's author can delete it.**
- **Migration `0039`** gives every existing board the six default states (Todo, In progress,
  Blocked, In review, Done, Cancelled, matching what tasks already store, so no task changes) and
  drops the unused `tasks.done` column.

### Removed

- **The time-block Planner.** The calendar replaces it as the time view. Existing time-block rows
  are left in the database.
- **The Kanban view**, and the separate List, board Calendar and Sprints views. Group the table by
  Status for a per-status view; sprints are managed in Board settings.
- **"Require review before Done"**: the setting, the approval gate and the "Task approved"
  notification. `in_review` is now an ordinary status.
- **The Reviewer field**, its notification and its picker. Assign the task to whoever should look.
  Existing values are dropped; past history entries still read as before.
- **The board's Events tab** and its location field. Use the Calendar for events.

### Fixed

- **A password reset that said "a link is on its way" when no mail could be sent** (half-configured
  SMTP). It now refuses honestly while mail isn't configured, and a failed send is logged and
  audited.
- **Restoring from Trash brings the title back**, instead of returning a blank task.
- New boards could lose their first text on refresh because of a race joining the document.
- `npm run list-users` had been broken since migration `0003`.
- **The documented install variants (HTTPS with a domain, sslip.io, backup key) never reached the
  installer**: written as `TAGWERKE_DOMAIN=… curl … | sudo sh`, the variable went to `curl`, so the
  install silently came up on plain HTTP. The docs and the installer's own hint now put it after
  `sudo`: `curl -fsSL https://get.tagwerke.com | sudo TAGWERKE_DOMAIN=tw.example.com sh`.
  Run without root, the installer's re-run hint now repeats the settings you gave instead of
  dropping them.

### Security

- **Clients can no longer choose their own IP address.** The server trusted `X-Forwarded-For` from
  anyone, so a client could claim any address, which defeated the board-secrets IP allowlist, the
  secret-link "opened elsewhere" warning and every per-IP rate limit, including sign-in's.
  `TRUST_PROXY` now decides which hops are believed (see *Upgrading*).
- **Two-factor codes work once.** A TOTP code used to sign in, step up or turn off 2FA can't be
  replayed (migration `0045`), a backup code can't be spent twice by racing two requests, and a
  wrong password no longer burns your current code.
- **The step-up limit counts per user** (10 per 15 minutes), so a stolen session can't spread its
  guesses across addresses. Passkey step-ups require a PIN or biometric.
- **Security headers**: the app now sends a full Content-Security-Policy, `nosniff`,
  frame-ancestors and (in production) HSTS. It sent none before.
- **Adding a passkey needs a fresh sign-in**, and the account's owner is emailed when one is
  added. SSO-only accounts get the step-up from the SSO login.
- **A password reset removes every passkey**, along with every session.
- **Passkey challenges are single-use, expire on the server**, and are bound to their purpose and
  user, closing a replay with synced passkeys.
- **Passkeys must verify the user** (biometric or PIN). A security key without a PIN now asks the
  browser to set one.

### Known limitations

- **Uploaded files are not in the automatic backup**, which covers the database only. Back up your
  S3 bucket separately.
- No SAML, no SCIM, no webhooks.
- Import is CSV only (no Jira or other tools yet).
- Spaces are personal ways to group boards; they aren't shared yet.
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
