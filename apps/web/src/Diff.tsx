import { useEffect, useState, type MouseEvent } from 'react';
import type { FileDiff, Group, MergeInfo, Message } from '@agentchat/shared';
import { api } from './api.ts';
import { actions } from './store.ts';
import { Icon } from './Icon.tsx';

// What an AI turn changed, from its "🔀 merged" notice: a card in the chat,
// and in the side panel the files with their unified diffs. A line number
// puts that line (Shift: a range) into the composer as a quote for its author.

export type DiffView = { kind: 'diff'; id: number; file?: string };

const repoName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const totals = (m: MergeInfo) => m.files.reduce((t, f) => ({ added: t.added + f.added, deleted: t.deleted + f.deleted }), { added: 0, deleted: 0 });

export function MergeCard({ m, g, onOpen }: { m: Message; g: Group; onOpen: (file?: string) => void }) {
  const merge = m.meta.merge!;
  const who = g.members.find(x => x.id === merge.memberId)?.name ?? '已退出成员';
  const t = totals(merge);
  const shown = merge.files.slice(0, 6);
  return (
    <div className="merge-card">
      <button className="mc-head" onClick={() => onOpen()} title="查看这次合并的改动">
        <Icon name="merge" />
        <span className="mc-title"><b>{who}</b> 的改动已合并到 <b>{repoName(merge.repo)}</b></span>
        <span className="mc-sum">{merge.files.length} 个文件 <span className="n-add">+{t.added}</span> <span className="n-del">−{t.deleted}</span> <span className="mc-sha">{merge.tip.slice(0, 7)}</span></span>
      </button>
      <ul className="mc-files">
        {shown.map(f => (
          <li key={f.path}>
            <button onClick={() => onOpen(f.path)} title={f.path}>
              <Icon name="file" /><span className="mc-path">{f.path}</span>
              {f.binary ? <span className="muted">二进制</span> : <><span className="n-add">+{f.added}</span><span className="n-del">−{f.deleted}</span></>}
            </button>
          </li>
        ))}
        {merge.files.length > shown.length && <li><button className="mc-more" onClick={() => onOpen()}>还有 {merge.files.length - shown.length} 个文件<Icon name="right" /></button></li>}
      </ul>
    </div>
  );
}

export interface DiffLine { kind: 'hunk' | 'add' | 'del' | 'ctx' | 'note'; text: string; old?: number; new?: number }

// A unified diff (one file) as lines with their old and new line numbers.
// File headers before the first hunk are dropped.
export function parseDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 0, n = 0, inHunk = false;
  for (const line of diff.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) { o = Number(h[1]); n = Number(h[2]); inHunk = true; out.push({ kind: 'hunk', text: line }); continue; }
    if (!inHunk) continue;
    if (line.startsWith('+')) out.push({ kind: 'add', text: line.slice(1), new: n++ });
    else if (line.startsWith('-')) out.push({ kind: 'del', text: line.slice(1), old: o++ });
    else if (line.startsWith(' ')) out.push({ kind: 'ctx', text: line.slice(1), old: o++, new: n++ });
    else if (line.startsWith('\\')) out.push({ kind: 'note', text: line.slice(2) });   // "\ No newline at end of file"
  }
  return out;
}

// The quote put into the composer for lines `from`..`to` (indexes into `lines`).
export function quoteLines(path: string, tip: string, lines: DiffLine[], from: number, to: number): string {
  const picked = lines.slice(Math.min(from, to), Math.max(from, to) + 1).filter(l => l.kind === 'add' || l.kind === 'del' || l.kind === 'ctx');
  if (!picked.length) return '';
  const nums = picked.map(l => l.new).filter((x): x is number => x !== undefined);
  const where = nums.length
    ? `\`${path}:${nums[0]}${nums.length > 1 && nums.at(-1) !== nums[0] ? `-${nums.at(-1)}` : ''}\``
    : `\`${path}\` 旧版第 ${picked[0]!.old}${picked.length > 1 ? `-${picked.at(-1)!.old}` : ''} 行（已删除）`;
  const body = picked.map(l => `> ${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} ${l.text}`.trimEnd()).join('\n');
  return `${where}（${tip.slice(0, 7)}）\n${body}`;
}

export function DiffPanel({ g, message, file, onFile, onClose }: {
  g: Group; message: Message | undefined; file?: string; onFile: (path: string) => void; onClose: () => void;
}) {
  const merge = message?.meta.merge;
  const path = file ?? merge?.files[0]?.path;
  const [diffs, setDiffs] = useState<Record<string, FileDiff | { error: string }>>({});
  const [anchor, setAnchor] = useState<number | null>(null);   // last clicked line, for Shift+click ranges
  const key = `${message?.id}:${path}`;
  useEffect(() => setAnchor(null), [key]);
  useEffect(() => {
    if (!message || !path || diffs[key]) return;
    api<FileDiff>('GET', `/api/groups/${g.id}/diff?message=${message.id}&file=${encodeURIComponent(path)}`)
      .then(d => setDiffs(x => ({ ...x, [key]: d })))
      .catch(e => setDiffs(x => ({ ...x, [key]: { error: (e as Error).message } })));
  }, [key]);

  const head = (
    <div className="proc-head">
      <h4>{merge ? <><Icon name="merge" />{g.members.find(x => x.id === merge.memberId)?.name ?? '已退出成员'} 的改动 · {repoName(merge.repo)} <span className="muted">{merge.tip.slice(0, 7)}</span></> : '改动'}</h4>
      <button className="icon-btn" title="关闭" onClick={onClose}><Icon name="x" /></button>
    </div>
  );
  if (!message || !merge) return <div className="proc">{head}<div className="muted small">这条合并记录已经不在了</div></div>;

  const t = totals(merge);
  const author = g.members.find(x => x.id === merge.memberId);
  const d = path ? diffs[key] : undefined;
  const lines = d && 'diff' in d ? parseDiff(d.diff) : [];
  const created = d && 'diff' in d && /^new file mode/m.test(d.diff);
  const removed = d && 'diff' in d && /^deleted file mode/m.test(d.diff);

  const pick = (i: number, e: MouseEvent) => {
    const from = e.shiftKey && anchor !== null ? anchor : i;
    const text = quoteLines(path!, merge.tip, lines, from, i);
    if (!text) return;
    setAnchor(i);
    actions.quote(g.id, text, author?.kind === 'agent' ? author.name : undefined);
  };

  return (
    <div className="proc diff-panel">
      {head}
      <div className="proc-meta">
        <span>{merge.files.length} 个文件</span><span className="n-add">+{t.added}</span><span className="n-del">−{t.deleted}</span>
        <span>点行号引用到输入框，按住 Shift 点另一行引用一段</span>
      </div>
      <ul className="diff-files">
        {merge.files.map(f => (
          <li key={f.path}>
            <button className={f.path === path ? 'on' : ''} onClick={() => onFile(f.path)} title={f.path}>
              <span className="mc-path">{f.path}</span>
              {f.binary ? <span className="muted">二进制</span> : <><span className="n-add">+{f.added}</span><span className="n-del">−{f.deleted}</span></>}
            </button>
          </li>
        ))}
      </ul>
      {path && (
        <div className="diff-file">
          <div className="diff-file-head">{path}{created && <span className="tag">新文件</span>}{removed && <span className="tag">已删除</span>}</div>
          {!d && <div className="muted small">加载中…</div>}
          {d && 'error' in d && <div className="proc-error"><Icon name="alert" />{d.error}</div>}
          {d && 'diff' in d && d.binary && <div className="muted small">二进制文件，不显示内容。</div>}
          {d && 'diff' in d && !d.binary && !lines.length && <div className="muted small">没有文本改动（可能只改了文件权限）。</div>}
          {lines.length > 0 && (
            <div className="diff-scroll">
              <table className="diff-table">
                <tbody>
                  {lines.map((l, i) => l.kind === 'hunk' || l.kind === 'note' ? (
                    <tr key={i} className={`dl dl-${l.kind}`}><td className="ln" /><td className="ln" /><td className="code">{l.text}</td></tr>
                  ) : (
                    <tr key={i} className={`dl dl-${l.kind} ${anchor === i ? 'picked' : ''}`}>
                      <td className="ln" title="引用到输入框" onClick={e => pick(i, e)}>{l.old ?? ''}</td>
                      <td className="ln" title="引用到输入框" onClick={e => pick(i, e)}>{l.new ?? ''}</td>
                      <td className="code"><span className="sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>{l.text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {d && 'diff' in d && d.truncated && <div className="muted small">改动太长，只显示了前面一部分。</div>}
        </div>
      )}
    </div>
  );
}
