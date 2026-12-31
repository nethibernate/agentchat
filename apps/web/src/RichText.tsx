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

const DOC_PLUGINS = [remarkGfm, remarkBreaks];
export const slugifyHeading = (s: string) => s
  .trim()
  .toLowerCase()
  .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
  .replace(/[\s-]+/g, '-')
  .replace(/^-+|-+$/g, '');

const docComponents: Components = {
  ...components,
  a: ({ node: _n, href, onClick, className, title, children, ...props }) => {
    const raw = (href ?? '').trim();
    if (/^(?:https?:|mailto:)/i.test(raw)) {
      return <a {...props} href={raw} title={title} className={className} target="_blank" rel="noreferrer noopener" onClick={onClick}>{children}</a>;
    }
    if (raw.startsWith('#')) {
      return (
        <a
          {...props}
          href={raw}
          title={title}
          className={className}
          onClick={e => {
            onClick?.(e);
            e.preventDefault();
            let target = raw.slice(1);
            try { target = decodeURIComponent(target); } catch { /* keep raw */ }
            const want = slugifyHeading(target);
            const root = e.currentTarget.closest('.doc-md');
            if (!root || !want) return;
            for (const h of root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
              const txt = h.textContent ?? '';
              if (txt.trim() === target.trim() || slugifyHeading(txt) === want) {
                h.scrollIntoView({ behavior: 'smooth', block: 'start' });
                break;
              }
            }
          }}
        >
          {children}
        </a>
      );
    }
    // Relative local path inside a standalone Markdown document: render without href
    // so left-click, middle-click, or Ctrl+click never opens a blank SPA or external tab.
    return (
      <span
        title={title ?? (raw || undefined)}
        className={[className, 'doc-rel-link'].filter(Boolean).join(' ')}
      >
        {children}
      </span>
    );
  },
};

// Document Markdown viewer (no chat @mention highlighting, strips UTF-8 BOM
// so Windows-saved files starting with `# Heading` parse cleanly, and handles
// `#anchor` jumps inside the modal instead of opening blank tabs).
export const MarkdownDoc = memo(function MarkdownDoc({ text }: { text: string }) {
  const cleaned = useMemo(() => cleanDirectives(text.replace(/^\uFEFF/, '')), [text]);
  return (
    <div className="md doc-md">
      <Markdown remarkPlugins={DOC_PLUGINS} components={docComponents}>{cleaned}</Markdown>
    </div>
  );
});

// The first line of a Markdown message without its markup (group list, work record).
export function plainLine(md: string): string {
  const line = cleanDirectives(md).split('\n').map(l => l.trim()).find(l => l && !/^(```|---+$|\|?[-:| ]+\|?$)/.test(l)) ?? '';
  return line
    .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '');
}
