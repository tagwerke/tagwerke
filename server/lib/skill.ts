// The Claude Code skill, served by the instance it describes (AGENT_DX_PLAN.md D5, item g).
//
// docs/claude-code/SKILL.md is the source. Served copies differ from it in two places only: the
// example instance URL becomes this instance's own, and a version line goes under the title. The
// version is a hash of the source file, so it moves only when the skill does; `/api/me` reports the
// same value, which is how an agent notices its installed copy is out of date.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyRequest } from 'fastify';

const SOURCE = new URL('../../docs/claude-code/SKILL.md', import.meta.url);
/** The instance the source file uses in its examples. */
const EXAMPLE_URL = 'https://tagwerke.example.com';
const TITLE = '# Tagwerke from Claude Code';

let cached: { text: string; version: string } | null | undefined;

function source(): { text: string; version: string } | null {
  if (cached !== undefined) return cached;
  try {
    const text = readFileSync(SOURCE, 'utf8').replace(/\r\n/g, '\n');
    cached = { text, version: createHash('sha256').update(text).digest('hex').slice(0, 12) };
  } catch {
    cached = null; // an image built without docs/claude-code: /api/skill.md answers 404
  }
  return cached;
}

/** The skill's version, or null when the file isn't in this build. */
export function skillVersion(): string | null {
  return source()?.version ?? null;
}

/** This instance's base URL: APP_URL when set, else what the request came in on. */
export function instanceUrl(req: FastifyRequest): string {
  const env = process.env.APP_URL?.replace(/\/+$/, '');
  return env || `${req.protocol}://${req.host}`;
}

/** The skill as this instance serves it, or null when the file isn't in this build. */
export function servedSkill(req: FastifyRequest): string | null {
  const s = source();
  if (!s) return null;
  const base = instanceUrl(req);
  return s.text
    .split(EXAMPLE_URL).join(base)
    .replace(TITLE, `${TITLE}\n\nSkill version: \`${s.version}\` (served by ${base}/api/skill.md)`);
}
