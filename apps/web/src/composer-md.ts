import type { JSONContent } from '@tiptap/core';

// Pure Markdown serialization, paste detection, and @mention matching helpers
// for the live-rendered chat composer. Keeping these free of DOM globals lets
// them run directly under Node unit tests.

type Mark = { type: string; attrs?: Record<string, unknown> };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Match an active `@query` immediately before the cursor.
export function findMentionQuery(textBefore: string): { query: string; rawLength: number } | null {
  const m = textBefore.match(/@([^\s@]*)$/);
  return m ? { query: m[1]!, rawLength: m[0].length } : null;
}

// Find character ranges [from, to) of valid @mentions inside a text node,
// using longest-first matching identical to RichText's remarkMentions plugin.
export function findMentionRanges(text: string, names: string[]): { from: number; to: number }[] {
  if (!text.includes('@')) return [];
  const sorted = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length).map(escapeRe);
  const parts = [
    ...(sorted.length ? [`@(?:${sorted.join('|')})`] : []),
    '@(?:all|所有人)(?![\\w.\\-])',
  ];
  const re = new RegExp(`(${parts.join('|')})`, 'gu');
  const out: { from: number; to: number }[] = [];
  for (const m of text.matchAll(re)) {
    const start = m.index ?? -1;
    if (start < 0) continue;
    // Avoid matching emails like `foo@all.com` or mid-word `@`.
    if (start > 0 && /[\w.]/.test(text[start - 1]!)) continue;
    out.push({ from: start, to: start + m[0].length });
  }
  return out;
}

// Heuristic: whether pasted plain text contains real Markdown structure or
// inline formatting worth rendering live (while leaving plain prose, Windows
// paths, URLs, and raw logs untouched).
export function looksLikeMarkdown(raw: string): boolean {
  const text = raw.replace(/\r\n/g, '\n');
  if (!text.trim()) return false;
  if (/^```/m.test(text)) return true;
  if (/^#{1,6}\s+\S/m.test(text)) return true;
  if (/^>\s+\S/m.test(text)) return true;
  if (/^[-*+]\s+(?:\[[ xX]\]\s+)?\S/m.test(text)) return true;
  if (/^\d+\.\s+\S/m.test(text)) return true;
  if (/^\|.+\|\s*\n\|[\s:|-]+\|/m.test(text)) return true;
  if (text.includes('\n') && /^(?:---+|___+|\*\*\*+)\s*$/m.test(text)) return true;
  if (/\*\*[^*\s](?:[^*\n]*?[^*\s])?\*\*/.test(text)) return true;
  if (/~~[^~\s](?:[^~\n]*?[^~\s])?~~/.test(text)) return true;
  if (/`[^`\n]+`/.test(text)) return true;
  if (/\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\)/i.test(text)) return true;
  return false;
}

// Whether clipboard HTML carries genuine rich-text structure (Feishu, Notion,
// web pages, chat bubbles) rather than plain code-editor syntax spans (VS Code).
export function hasSemanticRichHtml(html: string): boolean {
  return /<(?:h[1-6]|ul|ol|li|blockquote|table|pre|code|strong|b|em|i|del|s|a|hr)\b/i.test(html);
}

function wrapInlineCode(text: string): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && text.trim().length > 0);
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function wrapCodeBlock(code: string, language?: string | null): string {
  let maxRun = 2;
  for (const m of code.matchAll(/`{3,}/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const lang = (language ?? '').trim();
  const body = code.replace(/\n$/, '');
  return `${fence}${lang}\n${body}\n${fence}`;
}

const MARK_ORDER: Record<string, number> = { link: 0, strike: 1, bold: 2, italic: 3 };

function sameMark(a: Mark, b: Mark): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'link') {
    return String(a.attrs?.href ?? '').trim() === String(b.attrs?.href ?? '').trim()
      && String(a.attrs?.title ?? '').trim() === String(b.attrs?.title ?? '').trim();
  }
  return true;
}

function linkClose(mark: Mark): string {
  const href = String(mark.attrs?.href ?? '').trim();
  const title = typeof mark.attrs?.title === 'string' && mark.attrs.title.trim() ? mark.attrs.title.trim() : '';
  const escapedHref = href.replace(/\)/g, '%29');
  return title ? `](${escapedHref} "${title.replace(/"/g, '\\"')}")` : `](${escapedHref})`;
}

function openDelim(mark: Mark): string {
  switch (mark.type) {
    case 'link': return '[';
    case 'strike': return '~~';
    case 'bold': return '**';
    case 'italic': return '*';
    default: return '';
  }
}

function closeDelim(mark: Mark): string {
  switch (mark.type) {
    case 'link': return linkClose(mark);
    case 'strike': return '~~';
    case 'bold': return '**';
    case 'italic': return '*';
    default: return '';
  }
}

function orderedSpanMarks(marks?: Mark[]): Mark[] {
  if (!marks?.length) return [];
  return marks
    .filter(m => m.type in MARK_ORDER && (m.type !== 'link' || String(m.attrs?.href ?? '').trim().length > 0))
    .sort((a, b) => (MARK_ORDER[a.type] ?? 99) - (MARK_ORDER[b.type] ?? 99));
}

function serializeInline(nodes?: JSONContent[]): string {
  if (!nodes?.length) return '';
  let out = '';
  const active: Mark[] = [];

  const closeFrom = (idx: number) => {
    while (active.length > idx) {
      const m = active.pop()!;
      const delim = closeDelim(m);
      if (m.type !== 'link') {
        // Move trailing whitespace outside closing emphasis delimiter so CommonMark parses cleanly.
        const trail = /(\s+)$/.exec(out);
        if (trail) {
          out = out.slice(0, out.length - trail[1]!.length) + delim + trail[1]!;
          continue;
        }
      }
      out += delim;
    }
  };

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.type === 'hardBreak') {
      closeFrom(0);
      out += '\n';
      continue;
    }
    if (node.type !== 'text') {
      closeFrom(0);
      if (node.content) out += serializeInline(node.content);
      continue;
    }

    const rawText = node.text ?? '';
    const marks = (node.marks as Mark[] | undefined) ?? [];
    const hasCode = marks.some(m => m.type === 'code');

    // Keep bare autolinks clean (`https://...`) instead of verbose `[url](url)` when
    // the entire link span is a single unmarked text node whose text equals its href.
    if (!hasCode && marks.length === 1 && marks[0]!.type === 'link') {
      const lm = marks[0]!;
      const href = String(lm.attrs?.href ?? '').trim();
      const title = typeof lm.attrs?.title === 'string' && lm.attrs.title.trim() ? lm.attrs.title.trim() : '';
      const prevSame = active.some(m => sameMark(m, lm));
      const nextNode = nodes[i + 1];
      const nextSame = nextNode?.type === 'text' && ((nextNode.marks as Mark[] | undefined) ?? []).some(m => sameMark(m, lm));
      if (!prevSame && !nextSame && href && !title && rawText.trim() === href) {
        closeFrom(0);
        out += rawText;
        continue;
      }
    }

    // Inside inline code, only outer links (if any) stay open; emphasis markers are not emitted around/inside code unless explicitly wrapped outside.
    const desired = orderedSpanMarks(hasCode ? marks.filter(m => m.type !== 'code') : marks);

    // Find longest shared prefix between currently open stack and desired marks.
    let shared = 0;
    while (shared < active.length && shared < desired.length && sameMark(active[shared]!, desired[shared]!)) {
      shared++;
    }
    closeFrom(shared);

    const toOpen = desired.slice(shared);
    let body = hasCode ? wrapInlineCode(rawText) : rawText;

    if (toOpen.length) {
      // If opening emphasis (not link) on text with leading spaces, place spaces before delimiters.
      const onlyNonLink = toOpen.every(m => m.type !== 'link');
      if (onlyNonLink && !hasCode) {
        const lead = /^(\s+)/.exec(body);
        if (lead && body.trim()) {
          out += lead[1]!;
          body = body.slice(lead[1]!.length);
        }
      }
      for (const m of toOpen) {
        out += openDelim(m);
        active.push(m);
      }
    }
    out += body;
  }

  closeFrom(0);
  return out;
}

function indentLines(text: string, prefix: string): string {
  return text.split('\n').map(l => (l ? `${prefix}${l}` : '')).join('\n');
}

function serializeListItem(item: JSONContent, marker: string): string {
  const children = item.content ?? [];
  if (!children.length) return marker.trimEnd();
  const indent = ' '.repeat(marker.length);
  const parts: string[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const rendered = serializeBlock(child);
    if (i === 0) {
      const lines = rendered.split('\n');
      parts.push(marker + lines[0]! + (lines.length > 1 ? '\n' + indentLines(lines.slice(1).join('\n'), indent) : ''));
    } else {
      parts.push(indentLines(rendered, indent));
    }
  }
  // Keep nested lists tight under their parent item; separate multiple paragraphs.
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    const prevType = children[i - 1]?.type;
    const curType = children[i]?.type;
    const isNestedList = curType === 'bulletList' || curType === 'orderedList' || curType === 'taskList';
    const prevWasPara = prevType === 'paragraph';
    out += (isNestedList && prevWasPara ? '\n' : '\n\n') + parts[i]!;
  }
  return out;
}

function serializeTable(node: JSONContent): string {
  const rows = (node.content ?? []).filter(r => r.type === 'tableRow');
  if (!rows.length) return '';
  const grid = rows.map(row =>
    (row.content ?? []).map(cell => {
      const inner = (cell.content ?? []).map(serializeBlock).join('\n').trim();
      return inner.replace(/\|/g, '\\|').replace(/\n+/g, '<br>');
    }),
  );
  const cols = Math.max(...grid.map(r => r.length), 1);
  const padRow = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] ?? '');
  const head = padRow(grid[0]!);
  const sep = Array.from({ length: cols }, () => '---');
  const body = grid.slice(1).map(padRow);
  const fmt = (r: string[]) => `| ${r.join(' | ')} |`;
  return [fmt(head), fmt(sep), ...body.map(fmt)].join('\n');
}

function serializeBlock(node: JSONContent): string {
  switch (node.type) {
    case 'paragraph':
      return serializeInline(node.content);
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));
      return `${'#'.repeat(level)} ${serializeInline(node.content)}`;
    }
    case 'blockquote': {
      const inner = serializeBlocks(node.content ?? []);
      return inner.split('\n').map(l => (l ? `> ${l}` : '>')).join('\n');
    }
    case 'bulletList':
      return (node.content ?? []).map(item => serializeListItem(item, '- ')).join('\n');
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1);
      return (node.content ?? []).map((item, i) => serializeListItem(item, `${start + i}. `)).join('\n');
    }
    case 'taskList':
      return (node.content ?? []).map(item => {
        const checked = !!item.attrs?.checked;
        return serializeListItem(item, checked ? '- [x] ' : '- [ ] ');
      }).join('\n');
    case 'codeBlock': {
      const code = (node.content ?? []).map(n => n.text ?? '').join('');
      return wrapCodeBlock(code, node.attrs?.language as string | undefined);
    }
    case 'horizontalRule':
      return '---';
    case 'table':
      return serializeTable(node);
    default:
      if (node.content) return serializeBlocks(node.content);
      return node.text ?? '';
  }
}

function serializeBlocks(blocks: JSONContent[]): string {
  if (!blocks.length) return '';
  if (blocks.length === 1 && blocks[0]?.type === 'paragraph' && !blocks[0].content?.length) return '';
  return blocks.map(serializeBlock).join('\n\n');
}

// Lossless, developer-friendly serializer from Tiptap JSON to standard GFM Markdown.
// Unlike @tiptap/markdown's default serializer, plain text is never backslash-escaped
// so Windows paths (`D:\workspace\...`), underscores (`user_id`, `@AI_胖虫`), and
// bare URLs stay completely intact.
export function serializeMarkdown(doc: JSONContent | null | undefined): string {
  if (!doc || !doc.content?.length) return '';
  if (doc.content.every(n => n.type === 'text' || n.type === 'hardBreak')) {
    return serializeInline(doc.content);
  }
  return serializeBlocks(doc.content);
}
