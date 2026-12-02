---
name: tagwerke-handoff
description: Write the end-of-session handoff record to the Tagwerke session journal. Use when a work session is ending, when the user says "hand off", "write the handoff", "log this session" or "I'm done for now", and before stopping work on any project whose CLAUDE.md names a journal board. Also use when the user asks what a previous session concluded or left unfinished.
---

# Writing a handoff

One record per session, written at the end, on the journal board named by the
project's CLAUDE.md. It is the only thing that survives this session, so write it
for a reader who has none of your context — including yourself, on another machine,
three weeks from now.

Use the `tagwerke` skill for the actual requests (`POST /api/tasks`, field names,
auth). This skill owns the policy and the template; that one owns the mechanics.
Do not invent endpoints. If it is not installed, say so and stop rather than
guessing.

## The record

- **Title**: `YYYY-MM-DD <machine> — <subject>`, subject five words at most.
- **Parent**: the current sprint's rollup (`sprint:current parent:none`). If the
  board uses sprints and there is no rollup yet, create it first, named for the
  sprint, state Handoff.
- **State**: Handoff.
- **Sprint**: current, if the board uses sprints.
- **Fields**: `machine`, `branch`, `commit`, `repo`, where the board has them.
- **Id**: your own stable string. `POST /api/tasks` is create-or-nothing, so a
  retry with the same id is safe and never overwrites.

## The template

Every heading, every time, in this order. A heading with nothing under it is
information — write `none` rather than dropping it.

```markdown
## Goal
One sentence: what this session set out to do.

## Done
What actually landed. Commit shas, PR links, file paths. Facts, not narrative.

## Not done
What was in scope and didn't happen, and why. Distinguish "ran out of time" from
"turned out to be the wrong idea".

## Dead ends
What was tried and ruled out, each with the reason it failed. This is the most
valuable section: it is what a fresh session would otherwise pay to rediscover.
Be specific — "X doesn't work because Y", not "tried X".

## Next action
The single next concrete step, imperative, small enough to start cold. One line.
If the next step is a decision rather than work, write `none` here and put the
decision under Open questions.

## Open questions
Anything needing the user's decision, each phrased as a question with its options.

## State of the tree
Branch. Uncommitted or stashed work. Migrations applied, and to which database.
Services left running. Anything another machine would be surprised by.
```

## What not to put in it

- Transcripts, diffs, file contents, command output. Reference them — sha, path,
  task id — and let the next session fetch what it needs.
- Anything `git log` already says. The log records what landed; the record records
  *why*, and what was deliberately not done.
- Secrets, tokens, connection strings, customer data. The journal is a board other
  people may read, and every write is in the audit log.
- Praise, self-assessment, or the goal restated as an achievement. Twenty useful
  lines beat a hundred polite ones.

## Worked example

```markdown
## Goal
Make image uploads survive a failed thumbnail job instead of losing the original.

## Done
Upload now writes the original to object storage before enqueueing the thumbnail
job (a1b4c7e). Thumbnail failures retry three times and then leave the record with
`thumb_status: failed` rather than deleting it. Backfill script in
scripts/rethumb.mjs, not yet run anywhere.

## Not done
The admin view still shows a broken image icon for `thumb_status: failed` instead
of the original. Left out deliberately — it needs a design decision about what the
fallback looks like.

## Dead ends
Tried doing the thumbnail inline in the request to avoid the queue entirely. Won't
work: the 30s proxy timeout kills uploads over about 8MB, which is most phone
photos. Don't revisit without raising that timeout first.

Also tried reusing the existing retry helper in lib/jobs.ts — it swallows the error
and marks the job complete, so failures looked like successes. Needs fixing
separately; filed as its own task.

## Next action
Run scripts/rethumb.mjs against staging and check the count of `thumb_status:
failed` records drops to zero.

## Open questions
What should the admin view show for a failed thumbnail — the full-size original
scaled down in the browser, or a placeholder with a retry button?

## State of the tree
On `fix/upload-durability`, clean, at a1b4c7e. No migrations. The staging worker is
still running with the old code; it needs a redeploy before the backfill means
anything.
```

## After writing

Tell the user the record's id and title in one line. Do not paste the body back —
they can open it.

If you could not write it (instance unreachable, token rejected, no write scope),
say so plainly and put the full record in your final message so it can be pasted in
by hand. A handoff that exists only in a failed API call is a lost session.
