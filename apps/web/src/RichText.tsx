import { memo, useMemo } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';

// Messages are Markdown (AI replies especially): headings, lists, tables,
// code, links. react-markdown builds React elements and never renders raw
// HTML, so message text cannot inject markup. @mentions of group members
// (and @all) are highlighted.

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };

// A remark plugin: split text nodes around @name and mark those parts.
function remarkMentions(names: string[]) {
  const sorted = [...names].sort((a, b) => b.length - a.length).map(escapeRe);
  const re = new RegExp(`(${[...(sorted.length ? [`@(?:${sorted.join('|')})`] : []), '@(?:all|所有人)(?![\\w.\\-])'].join('|')})`, 'u');
  const walk = (node: MdNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type !== 'text' || !child.value || !re.test(child.value)) { walk(child); return [child]; }
      // split() with one capture group: odd positions are the mentions.
      return child.value.split(re)
        .map((part, i): MdNode => i % 2
          ? { type: 'mention', children: [{ type: 'text', value: part }], data: { hName: 'span', hProperties: { className: ['mention'] } } }
          : { type: 'text', value: part })
        .filter(n => n.type !== 'text' || n.value);
    });
  };
  return () => (tree: MdNode) => walk(tree);
}

const components: Components = {
  // Links open in a new tab and send no referrer.
  a: ({ node: _n, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
  pre: ({ node: _n, ...props }) => <pre className="md-pre" {...props} />,
  table: ({ node: _n, ...props }) => <div className="md-table"><table {...props} /></div>,
};

// Codex writes directives its own desktop app renders, e.g.
//   :codex-file-citation{path="C:/a/b.xlsx" sheet="服务端" range="D23:J74"}
// Here they would show as raw text: turn each into a short inline-code chip
// (file name plus sheet/range or lines), and drop ones that carry nothing to show.
const DIRECTIVE = /:{1,2}codex-[\w-]+\{([^{}\n]*)\}/g;
function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w-]+)="([^"]*)"/g)) out[m[1]!] = m[2]!;
  return out;
}
export function cleanDirectives(md: string): string {
  return md.replace(DIRECTIVE, (_m, inner: string) => {
    const a = attrs(inner);
    const file = (a.path ?? a.file ?? '').split(/[\\/]/).pop() ?? '';
    const where = [a.sheet && a.range ? `${a.sheet}!${a.range}` : a.range || a.sheet,
      a.line_range ?? a.lines ?? (a.start && a.end ? `${a.start}–${a.end}` : a.line)].filter(Boolean).join(' ');
    const label = [file, where].filter(Boolean).join(' · ').replace(/`/g, '');
    return label ? ` \`📎 ${label}\`` : '';
  }).replace(/[ \t]+$/gm, '');
}

export const RichText = memo(function RichText({ text, mentions }: { text: string; mentions: string[] }) {
  const mentionsKey = mentions.join('\0');
  const plugins = useMemo(() => [remarkGfm, remarkBreaks, remarkMentions(mentions)], [mentionsKey]);
  const cleaned = useMemo(() => cleanDirectives(text), [text]);
  return (
    <div className="md">
      <Markdown remarkPlugins={plugins} components={components}>{cleaned}</Markdown>
    </div>
  );
}, (a, b) => a.text === b.text && a.mentions.length === b.mentions.length && a.mentions.every((v, i) => v === b.mentions[i]));

// The first line of a Markdown message without its markup (group list, work record).
export function plainLine(md: string): string {
  const line = cleanDirectives(md).split('\n').map(l => l.trim()).find(l => l && !/^(```|---+$|\|?[-:| ]+\|?$)/.test(l)) ?? '';
  return line
    .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '');
}
