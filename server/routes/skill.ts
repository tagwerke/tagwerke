import type { FastifyInstance } from 'fastify';
import { servedSkill } from '../lib/skill.ts';

/**
 * `GET /api/skill.md` — the Claude Code skill for this instance (AGENT_DX_PLAN.md item g). No auth:
 * the same text is public in the repo, and a person installs it before they have a token.
 */
export async function skillRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/skill.md', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    req.auditHandled = true;
    const text = servedSkill(req);
    if (text == null) return reply.code(404).send({ error: 'not found' });
    return reply.type('text/markdown; charset=utf-8').header('cache-control', 'no-cache').send(text);
  });
}
