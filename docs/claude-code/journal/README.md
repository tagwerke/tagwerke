# The session journal

A convention for using one Tagwerke board as an agent's durable memory, so that a
coding session started on one machine can be continued from another — or by a
fresh agent weeks later.

It needs no features beyond what the API already has. It is a board, four states
and a discipline.

## The problem it solves

Three kinds of state get confused with one another:

1. **Code** — versioned in git. Solved.
2. **Durable decisions** — why an approach was chosen, what is half-done, what was
   already ruled out. This looks like scratch, and it is the thing that gets lost.
3. **Genuinely ephemeral** — transcripts, tool output, intermediate files. Cheap to
   regenerate, worthless in a week.

Agent scratchpads are not in git, for good reasons, and that is correct for (3) and
wrong for (2). The journal gives (2) a home that every machine can reach, that
survives a laptop being closed, and that an agent can query instead of reading a
transcript.

The practice is older than agents: on-call handoffs, incident scribes, architecture
decision records. The discipline is not "take good notes" — it is that **the end of
a session has a required output**, in a fixed shape, written while the context is
still in hand.

## Set up the board

Make a board for it, separate from your project boards. Its records are finished
work, not work to do; mixing them corrupts both the Planner view and the agent's
filters.

### States

Each board defines its own state labels, while logic keys off the five fixed
categories. A journal board needs four — create them in the board's settings and
delete the defaults you don't want:

| Label      | Category | Meaning                                                  |
|------------|----------|----------------------------------------------------------|
| In session | `active` | a session is running right now                           |
| Handoff    | `open`   | written, nobody has picked it up — **agents read these**  |
| Absorbed   | `done`   | its content was carried forward into later work           |
| Stale      | `closed` | wrong or superseded — **agents must not read**            |

Every board needs at least one `open` and one `done` state, so this is a valid set.
Note the keys the board gives these (visible in `GET /api/catalog`); agents filter
on **category**, not label, because labels are editable and categories are not.

A journal board has no `waiting` state, which is why the read contract asks for
`is:open,active` rather than the `is:open,active,waiting` that SKILL.md suggests
for ordinary work.

### Custom fields

Field types are `url`, `email`, `phone`, `number` and `text`, so most structure
belongs in the record body. Use fields only for what you filter or sort on:

| Key       | Type | Example                        |
|-----------|------|--------------------------------|
| `machine` | text | which machine the session ran on |
| `branch`  | text | the branch it worked on          |
| `commit`  | text | the sha it ended on              |
| `repo`    | url  | the repository                   |

None of these collide with the reserved qualifier keys.

### Sprints and rollups

If you use sprints, they bound the read budget. Per sprint:

- **One rollup task**, top level, named for the sprint, left in **Handoff** so it
  stays readable.
- **Session records as its children** — one per session.

The current sprint is read in full; older sprints collapse to their rollup, which
`parent:none` distinguishes without a dedicated field. Write the rollup at the
sprint boundary by reading the children: it is a compaction step, so let the agent
do it, and regenerate it if it comes out badly.

Without sprints, cap the read by recency instead (`sort:created-desc` and a
`limit`), and the rest of the convention is unchanged.

### Staleness

Mark a record **Stale** when the code it describes was rewritten, a decision in it
was reversed, or its next action was done differently.

A board API token (`tgw_agent_`) cannot move a task to a terminal category, so an
agent using one cannot mark its own records Stale or Absorbed. That is a good
default: let the agent comment on what looks stale and why, and close it yourself.
It keeps a human on the decision to forget something. A personal access token can
do it unattended, if you decide you want that.

## Give it to your agents

Two pieces, with different jobs:

- **[CLAUDE.md.template](CLAUDE.md.template)** — the read contract. Copy it into the
  CLAUDE.md of each project that uses the journal and fill in the board id. It has
  to be in CLAUDE.md rather than a skill: it must fire unconditionally at session
  start, and a read contract that fires *usually* is worse than none, because you
  cannot tell from the output when it didn't.
- **[handoff-SKILL.md](handoff-SKILL.md)** — the write procedure: the template, the
  prohibitions and a worked example. Install it as a skill, since it is only needed
  at the end of a session and is too long to sit in every prompt:

  ```sh
  mkdir -p ~/.claude/skills/tagwerke-handoff
  cp docs/claude-code/journal/handoff-SKILL.md ~/.claude/skills/tagwerke-handoff/SKILL.md
  ```

Both assume the main skill is installed, since that is what documents the actual
requests. Install it from your own instance so it matches the server:

```sh
mkdir -p ~/.claude/skills/tagwerke
curl -sS "$TAGWERKE_URL/api/skill.md" -o ~/.claude/skills/tagwerke/SKILL.md
```

## What to expect

The failure mode is not an agent forgetting to write a record. It is records that
are complete and tell you nothing, written in the register of a model demonstrating
productivity. That is why the template forbids self-summary and makes **Dead ends**
mandatory with reasons attached.

Read your own records at the end of the first week. If you learn nothing from them,
tighten the template rather than adding enforcement.
