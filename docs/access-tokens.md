# Access tokens

Tagwerke has two kinds of API token. Both are created in the app, shown once, and stored only as a
hash. Send them as `Authorization: Bearer <token>`.

| | Personal access token | Board API token |
|---|---|---|
| Prefix | `tgw_pat_` | `tgw_agent_` |
| Acts as | **You** (writes are attributed to you) | A bot user bound to one board |
| Where | Security → Personal access tokens | Board settings → People → Agents (board admins) |
| API | The normal `/api/*` routes | `/api/agent/*` |
| Reaches | The boards you tick, or all your boards including future ones | That one board |

A token can never reach board secrets, your account security (password, 2FA, passkeys, sessions),
token management, member management, board settings or the admin console, whatever is ticked.
Creating a token needs a fresh sign-in: your password and 2FA code if you have them, or a passkey. An
account that signs in through SSO has no password, so add a passkey (or enable two-factor) under
Security first. Revoking never does.
Tokens expire after 30, 90 or 365 days; there is no "never".

## Personal access tokens

You choose what the token may **write**; reading the boards you tick is always allowed.

| Permission | Lets it |
|---|---|
| `tasks` | Create, edit, delete, restore and move tasks (assignee, sprint, status, priority, parent, custom field values) |
| `comments` | Post comments, and edit or delete **its own** |
| `boards` | Create boards (optionally with their own states and fields), rename them, rename sprints and set the current one |

For a script that feeds tasks in from elsewhere (an importer, a lead finder), create with
`POST /api/tasks`: it creates the task or, if the id already exists, does nothing. A task someone has
since worked on, trashed or moved to a "do not contact" state is never overwritten or brought back,
however often the script sends it. A board's states and fields can be set by a token only when it
creates the board; after that they are admin settings in the app. Deleting a task forever is never a
token's to do.

Nothing is ticked by default, and a new token reaches **no boards** until you tick some. A board the
token creates is added to its list automatically. Your own role on each board is checked on every
request, so a token never does more than you could (a token on a board you only view can't edit it). Every write is recorded in the audit log with the token's name (`via: pat`), and you
get a notification when a token is created.

Reading includes your notification feed (`GET /api/notifications`) for the boards the token reaches,
so an agent can ask what's new since it last looked. A token never marks anything read: your bell
stays yours.

Reading also includes a board's documents (attachments): `GET /api/boards/{id}/documents` lists them
(`?taskId=` narrows to one task's), `GET /api/documents/{id}?includeText=1` returns the extracted text
when there is any (`textStatus: "ok"`), and `GET /api/documents/{id}/content` downloads the file. A
token can't upload, delete or restore documents.

```sh
export TAGWERKE_TOKEN=tgw_pat_...
curl -H "Authorization: Bearer $TAGWERKE_TOKEN" https://your-tagwerke/api/catalog
```

Three calls cover reading:

- `GET /api/catalog`: the boards the token reaches, with their sprints, states, fields and members.
- `GET /api/tasks?q=…`: search, e.g. `q=board:"Leads Bristol" is:active assignee:me` (25 per page).
- `GET /api/tasks/{id}`: one task in full, with its sub-tasks and latest comments.

`/api/state` still returns everything at once. Board creation needs one of your category ids from its
`projects` map.

## Using a token from Claude Code

[`docs/claude-code/SKILL.md`](claude-code/SKILL.md) is a ready-made Claude Code skill: drop it in
`~/.claude/skills/tagwerke/SKILL.md`, set `TAGWERKE_URL` and `TAGWERKE_TOKEN`, and Claude can read and
write your boards directly (tasks, sub-tasks, comments, sprints) with the right guard rails.

## Board API tokens

For a project's agent. Pick **comment** and/or **create and edit tasks** when you create it. The agent
reads its board and works through `/api/agent/*` (see the Agent API notes), including the same search
at `GET /api/agent/tasks?q=…` and `GET /api/agent/tasks/{id}`. It cannot mark a task
done, delete anything, or touch members, settings, documents or secrets. It appears under Agents in
Board settings → People; revoking the token removes it from the board.

## Self-hosting notes

Nothing to configure. Migration `0035` adds the table on boot. Tokens use the same session secret
and database as the rest of the app; there is no extra service.
