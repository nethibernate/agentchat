import { useEffect, useState } from 'react';
import type { Group, Member, Message } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, clientOf, modelOf } from './store.ts';
import { Icon } from './Icon.tsx';
import { AvatarArt, libraryAvatar } from './avatars.tsx';

// Small pieces every layout uses: avatars, times, member actions.

// Avatar colors come from the theme: --ac-av-0 … --ac-av-7, picked by name,
// for faces that are text (people's initials, an emoji someone wrote).
const hue = (s: string) => [...s].reduce((n, c) => n + c.charCodeAt(0), 0) % 8;
const ABBR = (name: string) => {
  const m = name.match(/^claude-([a-z])[a-z]*-/);
  if (m) return m[1]!.toUpperCase() + (name.match(/(\d)/)?.[1] ?? '');
  const parts = name.split(/[-_ ·]/).filter(Boolean);
  // "前端开发" → 前, "策划-小王" → 王, "codex-6.2-sol" → c
  if (parts.length > 1 && /^\p{Script=Han}/u.test(parts[parts.length - 1]!)) return parts[parts.length - 1]!.slice(-1);
  return name.slice(0, 1);
};

// avatar: what the server says the member shows (a library face id, or text); def.avatar for definitions not in a group.
type AvatarMember = Pick<Member, 'name'> & { kind?: Member['kind']; avatar?: string; def?: { avatar?: string } | null };

// AI members show a drawn library face when they have one (see avatars.tsx);
// otherwise their text or emoji, or their initials.
export function Avatar({ m, size, online, owner }: { m: AvatarMember; size?: 'xs' | 'sm' | 'lg'; online?: boolean; owner?: boolean }) {
  const glyph = m.avatar || m.def?.avatar || '';
  const art = m.kind === 'human' ? null : libraryAvatar(glyph);
  return (
    <span className={`avatar ${art ? 'art' : `av-${hue(m.name)}`} ${m.kind === 'human' ? 'human' : 'ai'} ${size ?? ''}`} title={owner ? `${m.name}（群主）` : m.name}>
      {art ? <span className="av-frame"><AvatarArt id={art} seed={m.name} /></span>
        : glyph || ABBR(m.name)}
      {owner && <span className="crown"><Icon name="crown" /></span>}
      {online !== undefined && <span className={`presence ${online ? 'on' : ''}`} />}
    </span>
  );
}

// Up to four member faces in a square: a group's picture.
export function Mosaic({ g }: { g: Group }) {
  const faces = [...g.members].sort((a, b) => (a.id === g.ownerId ? -1 : b.id === g.ownerId ? 1 : 0)).slice(0, 4);
  return (
    <span className={`mosaic n${faces.length}`}>
      {faces.map(m => <Avatar key={m.id} m={m} size="xs" />)}
    </span>
  );
}

export const time = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
export const ago = (ts: number) => {
  const s = Math.round((Date.now() - ts) / 1000);
  return s < 60 ? '刚刚' : s < 3600 ? `${Math.round(s / 60)} 分钟前` : s < 86400 ? `${Math.round(s / 3600)} 小时前` : new Date(ts).toLocaleDateString('zh-CN');
};
// For lists: today's time, else the date.
export const when = (ts: number) => {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return time(ts);
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天';
  return `${d.getMonth() + 1}/${d.getDate()}`;
};
export const repoName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
export const kTokens = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`);

export const stopAgent = (gid: string, mid: string) => api('POST', `/api/groups/${gid}/members/${mid}/stop`).catch(e => alert(e.message));
export const setEffort = (gid: string, mid: string, effort: string) => api('PATCH', `/api/groups/${gid}/members/${mid}`, { effort }).catch(e => alert(e.message));
export const setOwner = (gid: string, ownerId: string) => api('PATCH', `/api/groups/${gid}`, { ownerId }).catch(e => alert(e.message));

// A working AI's reply in progress (its steps so far).
export const working = (messages: Message[] | undefined, id: string) =>
  messages?.slice().reverse().find(x => x.senderId === id && x.status === 'streaming');

// "codex-6.2-sol · high · 只读"
export function modelLine(m: Member): string {
  if (m.kind !== 'agent') return '';
  return [clientOf(m), m.effort].filter(Boolean).join(' · ');
}
export const hasEfforts = (m: Member) => (modelOf(m)?.efforts.length ?? 0) > 0;

// How full an AI member's session was after its last turn, with the two fixes.
export function ContextLine({ g, m, canEdit, compact }: { g: Group; m: Member; canEdit: boolean; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const c = m.context;
  if (!c && !canEdit) return null;
  const pct = c ? (c.window === 100 ? c.used : Math.round((c.used / c.window) * 100)) : 0;
  const run = async (what: 'compact' | 'reset') => {
    if (what === 'reset' && !confirm(`让 ${m.name} 重新开始会话？它会忘掉之前的对话，下一轮从最近的群消息和任务看板开始。`)) return;
    setBusy(true);
    try { await api('POST', `/api/groups/${g.id}/members/${m.id}/${what}`); } catch (e) { alert((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="ctx" title={c ? `上一轮结束时（${new Date(c.at).toLocaleString('zh-CN')}）` : '还没有记录'}>
      {c
        ? <><span className={`ctx-bar ${pct >= 80 ? 'high' : pct >= 60 ? 'mid' : ''}`}><i style={{ width: `${Math.min(100, pct)}%` }} /></span>
            <span className="ctx-text">上下文 {pct}%{!compact && c.window !== 100 && `（${kTokens(c.used)} / ${kTokens(c.window)}）`}</span></>
        : <span className="ctx-text">上下文 —</span>}
      {canEdit && !compact && m.state !== 'busy' && <>
        <button className="link-btn" disabled={busy} title="把之前的对话压缩成摘要，腾出上下文" onClick={() => run('compact')}>{busy ? '处理中…' : '压缩'}</button>
        <button className="link-btn" disabled={busy} title="丢掉它的会话，下一轮从最近的群消息和任务看板重新开始" onClick={() => run('reset')}>重开</button>
      </>}
    </div>
  );
}

// Close a popover when clicking elsewhere.
export function useOutside(ref: React.RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    addEventListener('mousedown', h);
    return () => removeEventListener('mousedown', h);
  }, [open]);
}

export async function deleteGroup(g: Group) {
  if (!confirm(`删除群聊「${g.name}」？\n\n聊天记录、任务看板、AI 成员的会话都会删除；正在工作的 AI 会被停止。AI 的工作副本会移除，已经合并到主目录的改动不受影响。\n\n删除后不能恢复。`)) return;
  try {
    const r = await api<{ keptBranches: string[] }>('DELETE', `/api/groups/${g.id}`);
    actions.removeGroup(g.id);
    if (r.keptBranches.length) alert(`这些分支上还有没合并的提交，已保留：\n${r.keptBranches.join('\n')}`);
  } catch (e) { alert((e as Error).message); }
}
