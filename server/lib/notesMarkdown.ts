// A board's Notes (ProseMirror JSON, as tabs.docJSON stores it) as Markdown, for agents
// (AGENT_DX_PLAN.md item f). Read-only and lossy on purpose: it keeps what a reader needs (structure,
// emphasis, links, which task is mentioned) and drops what only the editor needs.
//
// Covers the editor's schema (src/editor/Editor.tsx: StarterKit minus lists and code blocks,
// headings 1–3, `taskMention`) plus the list and code nodes older documents may still hold. An
// unknown node renders its children, so a new editor node degrades to its text instead of failing.

interface PMMark {
  type: string;
  attrs?: Record<string, unknown>;
}
export interface PMNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: PMMark[];
  content?: PMNode[];
}

const INLINE = new Set(['text', 'hardBreak', 'taskMention', 'mention', 'image']);

/** Every task id a document mentions, so the caller can look the titles up in one query. */
export function mentionedTaskIds(doc: unknown): string[] {
  const ids = new Set<string>();
  const walk = (n: PMNode | undefined): void => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'taskMention' && typeof n.attrs?.id === 'string') ids.add(n.attrs.id);
    n.content?.forEach(walk);
  };
  walk(doc as PMNode);
  return [...ids];
}

/**
 * `titles` maps a mentioned task id to its title; a mention the caller may not see (or of a deleted
 * task) is left out and renders as `[task](task:ID)`, never with a title it shouldn't learn.
 */
export function notesToMarkdown(doc: unknown, titles: ReadonlyMap<string, string>): string {
  const inline = (nodes: PMNode[] = []): string => nodes.map(inlineNode).join('');

  const inlineNode = (n: PMNode): string => {
    switch (n.type) {
      case 'text':
        return withMarks(n.text ?? '', n.marks ?? []);
      case 'hardBreak':
        return '\n';
      case 'taskMention': {
        const id = typeof n.attrs?.id === 'string' ? n.attrs.id : '';
        return `[${titles.get(id) ?? 'task'}](task:${id})`;
      }
      default:
        return n.content ? inline(n.content) : (n.text ?? '');
    }
  };

  const withMarks = (text: string, marks: PMMark[]): string => {
    if (!text) return text;
    let out = text;
    // Code first: other marks wrap it, never the other way round.
    if (marks.some((m) => m.type === 'code')) out = `\`${out}\``;
    for (const m of marks) {
      if (m.type === 'bold') out = `**${out}**`;
      else if (m.type === 'italic') out = `_${out}_`;
      else if (m.type === 'strike') out = `~~${out}~~`;
    }
    const link = marks.find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
    if (link) out = `[${out}](${link.attrs!.href as string})`;
    return out;
  };

  const indent = (text: string, prefix: string): string =>
    text.split('\n').map((l, i) => (i === 0 ? l : l ? prefix + l : l)).join('\n');

  const listItems = (n: PMNode, marker: (i: number, item: PMNode) => string): string =>
    (n.content ?? [])
      .map((item, i) => {
        const m = marker(i, item);
        return m + indent(blocks(item.content ?? []), ' '.repeat(m.length));
      })
      .join('\n');

  const block = (n: PMNode): string => {
    switch (n.type) {
      case 'paragraph':
        return inline(n.content);
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number(n.attrs?.level) || 1));
        return `${'#'.repeat(level)} ${inline(n.content)}`;
      }
      case 'blockquote':
        return blocks(n.content ?? []).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
      case 'horizontalRule':
        return '---';
      case 'codeBlock':
        return `\`\`\`\n${(n.content ?? []).map((c) => c.text ?? '').join('')}\n\`\`\``;
      case 'bulletList':
        return listItems(n, () => '- ');
      case 'orderedList': {
        const start = Number(n.attrs?.start) || 1;
        return listItems(n, (i) => `${start + i}. `);
      }
      case 'taskList':
        return listItems(n, (_i, item) => (item.attrs?.checked ? '- [x] ' : '- [ ] '));
      default: {
        const kids = n.content ?? [];
        if (!kids.length) return n.text ?? '';
        return kids.every((k) => INLINE.has(k.type ?? '')) ? inline(kids) : blocks(kids);
      }
    }
  };

  const blocks = (nodes: PMNode[]): string =>
    nodes
      .map(block)
      .filter((s) => s.trim() !== '')
      .join('\n\n');

  const root = doc as PMNode | null;
  if (!root || typeof root !== 'object') return '';
  return blocks(root.content ?? []).trim() + '\n';
}
