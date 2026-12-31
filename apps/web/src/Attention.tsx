import { useEffect, useState } from 'react';
import { PERMISSION_TIERS, type Approval, type Group, type MemberSpec, type PendingQuestion } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { QuestionCard, canAnswerQuestion } from './Collab.tsx';
import { Avatar, time, when } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { Modal } from './Modals.tsx';

// What waits on a person: approvals (the AI's owner decides, else the creator) and questions
// AIs asked. Kept out of the chat. The theme picks where it shows: a deck above
// the composer, a bottom panel, on the asking AI's card in the crew bar, a tab
// in the side panel, and/or a "待处理" view across all groups. The buttons,
// their words and what they send are the same everywhere; a theme only
// changes how they look.

export type Item = { kind: 'approval'; a: Approval; g: Group } | { kind: 'question'; q: PendingQuestion; g: Group };

export function itemsOf(g: Group): Item[] {
  return [
    ...(g.approvals ?? []).map(a => ({ kind: 'approval' as const, a, g })),
    ...(g.questions ?? []).map(q => ({ kind: 'question' as const, q, g })),
  ];
}

export function canActOnItem(
  item: Item,
  me: { id: string; role: string } | null | undefined,
  users: { id: string; disabled?: boolean }[],
): boolean {
  if (!me) return false;
  if (item.kind === 'approval') {
    return item.a.approvers ? item.a.approvers.includes(me.id) : me.role === 'owner';
  }
  return canAnswerQuestion(item.q, item.g, me, users);
}

export function mineItemsOf(
  g: Group,
  me: { id: string; role: string } | null | undefined,
  users: { id: string; disabled?: boolean }[],
): Item[] {
  return itemsOf(g).filter(item => canActOnItem(item, me, users));
}

// Whether a `need-user` group actually needs action from `me` (rather than only
// waiting on another member's approval, ask_human answer, or plain-text @mention).
export function needsMe(
  g: Group,
  me: { id: string; role: string } | null | undefined,
  users: { id: string; disabled?: boolean }[],
): boolean {
  if (g.state !== 'need-user') return false;
  if (!me) return true;
  if (mineItemsOf(g, me, users).length > 0) return true;
  const myMember = g.members.find(m => m.userId === me.id);
  if (itemsOf(g).length > 0) {
    return !!myMember && !!g.lastMessage?.mentions.includes(myMember.id);
  }
  if (myMember && g.lastMessage?.mentions.length) {
    const humanMentions = g.lastMessage.mentions.filter(id => g.members.some(m => m.id === id && m.kind === 'human'));
    if (humanMentions.length > 0) return humanMentions.includes(myMember.id);
  }
  return true;
}

export function useMineItems(g: Group): Item[] {
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  return mineItemsOf(g, me, users);
}

export function useAllItems(): Item[] {
  const groups = useStore(s => s.groups);
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  return groups.flatMap(g => mineItemsOf(g, me, users)).sort((x, y) => at(y) - at(x));
}
const at = (i: Item) => (i.kind === 'approval' ? i.a.createdAt ?? 0 : 0);
const key = (i: Item) => (i.kind === 'approval' ? i.a.id : `q${i.q.id}`);

const KIND_LABEL: Record<NonNullable<Approval['kind']>, string> = { command: '运行命令', web: '访问网络', outside: '工作区外的文件', tool: '使用工具', member: '成员' };

async function decide(a: Approval, allow: boolean, always = false, edits?: Partial<MemberSpec>) {
  try { await api('POST', `/api/approvals/${a.id}`, { allow, always, ...(edits && Object.keys(edits).length ? { edits } : {}) }); }
  catch (e) { alert((e as Error).message); }
}

function bypassGroup(g: Group) {
  if (!confirm(`把「${g.name}」改为「全部放行」？\n\n${PERMISSION_TIERS.bypass.desc}。`)) return;
  api('PATCH', `/api/groups/${g.id}`, { permission: 'bypass' }).catch(e => alert(e.message));
}

// One approval: who asks, what, why, and the buttons. `compact` for the crew card.
export function ApprovalCard({ a, g, compact, editing, onDone }: { a: Approval; g: Group; compact?: boolean; editing?: boolean; onDone?: () => void }) {
  const me = useStore(s => s.me)!;
  const agent = g.members.find(x => x.id === a.memberId);
  // The server names who may decide: the AI's owner, else the app's creators.
  const canApprove = a.approvers ? a.approvers.includes(me.id) : me.role === 'owner';
  const users = useStore(s => s.users);
  const waitText = a.approvers?.length
    ? `等待 ${a.approvers.map(id => users.find(u => u.id === id)?.name ?? '它的主人').join('、')} 批准`
    : '等待创建者批准';
  const member = a.kind === 'member';
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<MemberSpec | null>(editing && a.spec ? { ...a.spec } : null);
  const run = async (allow: boolean, always = false) => {
    const edits = allow && edit && a.spec
      ? Object.fromEntries((['model', 'effort', 'access', 'description', 'instructions'] as const).filter(k => edit[k] !== a.spec![k]).map(k => [k, edit[k]]))
      : undefined;
    setBusy(true);
    await decide(a, allow, always, edits);
    setBusy(false);
    onDone?.();
  };
  const what = member ? a.tool : `${KIND_LABEL[a.kind ?? 'command'] ?? '执行'}`;
  // On a small crew card the editor opens as a dialog over everything.
  if (compact && edit) {
    return (
      <>
        <pre className={`ap-cmd ${a.kind ?? 'command'}`} title={a.detail}>{a.detail}</pre>
        <Modal title={`${agent?.name ?? 'AI'} 想${a.tool}`} sub="改模型、effort、只读或指令，再同意。" onClose={() => setEdit(null)}>
          <ApprovalCard a={a} g={g} editing onDone={() => setEdit(null)} />
        </Modal>
      </>
    );
  }
  return (
    <div className={`approval ${a.kind ?? 'command'} ${compact ? 'compact' : ''}`}>
      {!compact && (
        <div className="ap-head">
          {agent && <Avatar m={agent} size="sm" owner={agent.id === g.ownerId} />}
          <span><b>{agent?.name ?? 'AI'}</b> {member ? <>想<span className="ap-what">{a.tool}</span></> : <>请求<span className="ap-what">{what}</span></>}</span>
          <span className="ap-time">{time(a.createdAt ?? Date.now())}</span>
        </div>
      )}
      {edit ? <MemberSpecEditor spec={edit} nodeId={agent?.nodeId} onChange={setEdit} />
        : <pre className={`ap-cmd ${a.kind ?? 'command'}`} title={a.detail}>{a.detail || '（无参数）'}</pre>}
      {a.reason && !member && !compact && <div className={`ap-reason ${a.kind ?? ''}`}>{a.reason}</div>}
      {canApprove ? (
        <div className="ap-btns">
          <button className="btn primary" disabled={busy} onClick={() => run(true)}><Icon name="check" />{member ? (edit ? '按修改后的同意' : '同意') : '允许一次'}</button>
          {a.spec && !edit && <button className="btn" disabled={busy} title="改模型、effort、只读或指令，再同意" onClick={() => setEdit({ ...a.spec! })}>修改后同意</button>}
          {edit && <button className="btn" disabled={busy} onClick={() => { setEdit(null); onDone?.(); }}>不改了</button>}
          {a.rule && <button className="btn" disabled={busy} title={`之后本群里「${a.rule}」不再询问，可在群权限里取消`} onClick={() => run(true, true)}>始终允许{compact ? '' : `「${a.rule}」`}</button>}
          <button className="btn danger" disabled={busy} title="拒绝" onClick={() => run(false)}>{compact ? <Icon name="x" label="拒绝" /> : '拒绝'}</button>
          {!compact && a.kind === 'outside' && g.permission !== 'bypass' && <button className="link-btn" disabled={busy} title={PERMISSION_TIERS.bypass.desc} onClick={() => bypassGroup(g)}>以后都不问：本群改为「全部放行」</button>}
        </div>
      ) : <div className="ap-wait">{waitText}</div>}
    </div>
  );
}

// The settings of a new member, as the creator changes them on the approval card.
// For an owner AI running on a remote node, read that computer's model catalog first.
function MemberSpecEditor({ spec, nodeId, onChange }: { spec: MemberSpec; nodeId?: string | null; onChange: (s: MemberSpec) => void }) {
  const hubCatalog = useStore(s => s.catalog);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  useEffect(() => {
    if (nodeId && !(nodeId in nodeCatalogs)) void actions.loadNodeCatalog(nodeId);
  }, [nodeId, nodeCatalogs]);
  const catalog = nodeId ? (nodeCatalogs[nodeId] ?? { models: [], runtimes: [] }) : hubCatalog;
  const usable = catalog.models.filter(m => catalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false);
  const model = usable.find(m => m.id === spec.model);
  const set = (patch: Partial<MemberSpec>) => onChange({ ...spec, ...patch });
  return (
    <div className="ap-edit">
      <div className="ap-edit-row">
        <label>模型
          <select value={spec.model} onChange={e => {
            const next = usable.find(m => m.id === e.target.value);
            set({ model: e.target.value, effort: next?.efforts.includes(spec.effort) ? spec.effort : next?.defaultEffort ?? '' });
          }}>
            {!model && <option value={spec.model}>{spec.model}（不可用）</option>}
            {usable.map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
          </select>
        </label>
        {(model?.efforts.length ?? 0) > 0 && (
          <label>effort
            <select value={spec.effort} onChange={e => set({ effort: e.target.value })}>{model!.efforts.map(x => <option key={x}>{x}</option>)}</select>
          </label>
        )}
        <label>权限
          <select value={spec.access} onChange={e => set({ access: e.target.value as MemberSpec['access'] })}>
            <option value="write">可写</option><option value="read">只读</option>
          </select>
        </label>
      </div>
      <label>说明<input value={spec.description} maxLength={200} onChange={e => set({ description: e.target.value })} /></label>
      <label>指令<textarea rows={5} value={spec.instructions} maxLength={8000} onChange={e => set({ instructions: e.target.value })} /></label>
      <div className="muted small">名字（{spec.name}）不能改。同意后按这里的设定创建。</div>
    </div>
  );
}

function ItemView({ item, showGroup }: { item: Item; showGroup?: boolean }) {
  return (
    <div className={`att-item is-${item.kind}`}>
      {showGroup && <button className="att-group" onClick={() => actions.openGroup(item.g.id)}><Icon name="chat" />{item.g.name}<Icon name="right" /></button>}
      {item.kind === 'approval' ? <ApprovalCard a={item.a} g={item.g} />
        : <QuestionCard q={item.q} messageId={item.q.messageId} g={item.g} compact />}
    </div>
  );
}

function Pager({ i, n, set }: { i: number; n: number; set: (i: number) => void }) {
  if (n < 2) return null;
  return (
    <span className="pager">
      <button aria-label="上一件" onClick={() => set((i - 1 + n) % n)}><Icon name="left" /></button>
      <span>{i + 1} / {n}</span>
      <button aria-label="下一件" onClick={() => set((i + 1) % n)}><Icon name="right" /></button>
    </span>
  );
}

const counts = (items: Item[]) => {
  const a = items.filter(i => i.kind === 'approval').length, q = items.length - a;
  return [a && `${a} 个请求等批准`, q && `${q} 个问题等回答`].filter(Boolean).join(' · ');
};

// deck: above the composer, one at a time (only items waiting on the signed-in user).
export function Deck({ g, skip = [] }: { g: Group; skip?: Item['kind'][] }) {
  const items = useMineItems(g).filter(i => !skip.includes(i.kind));
  const [i, setI] = useState(0);
  const [open, setOpen] = useState(true);
  useEffect(() => { if (i >= items.length) setI(0); }, [items.length]);
  if (!items.length) return null;
  const item = items[Math.min(i, items.length - 1)]!;
  return (
    <div className={`att-deck ${items.length > 1 ? 'stacked' : ''} ${open ? '' : 'folded'}`}>
      <div className="att-deck-card">
        <div className="att-bar">
          <Icon name={item.kind === 'approval' ? 'shield' : 'help'} />
          <b>{counts(items)}</b><span className="att-note">不在聊天记录里</span>
          <Pager i={i} n={items.length} set={setI} />
          <button className="att-fold" aria-label={open ? '收起' : '展开'} onClick={() => setOpen(!open)}><Icon name={open ? 'down' : 'up'} /></button>
        </div>
        {open && <ItemView key={key(item)} item={item} />}
      </div>
    </div>
  );
}

// panel: a bottom panel like an IDE's Problems view (only items waiting on the signed-in user).
export function Panel({ g }: { g: Group }) {
  const items = useMineItems(g);
  const [open, setOpen] = useState(true);
  if (!items.length) return null;
  return (
    <div className={`att-panel ${open ? '' : 'folded'}`}>
      <div className="att-panel-tabs">
        <span className="att-panel-tab on">等你处理 <span className="cnt">{items.length}</span></span>
        <button className="att-fold" aria-label={open ? '收起' : '展开'} onClick={() => setOpen(!open)}><Icon name={open ? 'down' : 'up'} /></button>
      </div>
      {open && <div className="att-panel-list">{items.map(it => <ItemView key={key(it)} item={it} />)}</div>}
    </div>
  );
}

// drawer: the side panel's "待处理" tab (shows all group items so colleagues see why a group is paused, actionable first).
export function DrawerList({ g }: { g: Group }) {
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const all = itemsOf(g);
  const items = [...all.filter(it => canActOnItem(it, me, users)), ...all.filter(it => !canActOnItem(it, me, users))];
  if (!items.length) return <div className="empty-note">没有待处理的事</div>;
  return <div className="att-drawer">{items.map(it => <ItemView key={key(it)} item={it} />)}<div className="empty-note">处理过的请求在「群权限 › 操作记录」</div></div>;
}

// A one-line notice that things are waiting on the signed-in user (the IM header shows it).
export function PinBar({ g, onOpen }: { g: Group; onOpen: () => void }) {
  const items = useMineItems(g);
  if (!items.length) return null;
  const names = items.slice(0, 2).map(i => i.kind === 'approval'
    ? `${g.members.find(m => m.id === i.a.memberId)?.name ?? 'AI'} ${i.a.kind === 'member' ? i.a.tool : `想运行 ${i.a.detail.split('\n')[0]!.slice(0, 40)}`}`
    : `${g.members.find(m => m.id === i.q.askerId)?.name ?? 'AI'} 问：${i.q.question.slice(0, 30)}`);
  return (
    <div className="pinbar">
      <Icon name="pin" /><b>{items.length} 件事等你处理</b><span className="pin-text">{names.join(' · ')}</span>
      <button onClick={onOpen}>去处理<Icon name="right" /></button>
    </div>
  );
}

// inbox: everything waiting, across all groups.
export function Inbox() {
  const items = useAllItems();
  return (
    <main className="chat inbox-view">
      <header className="inbox-head">
        <span className="inbox-ico"><Icon name="inbox" /></span>
        <div><h2>待处理</h2><small>所有群里等你批准和回答的事 · {items.length} 件</small></div>
      </header>
      <section className="inbox-list">
        {!items.length && <div className="empty-note big">都处理完了。AI 请求批准或向你提问时，会出现在这里。</div>}
        {items.map(it => <ItemView key={key(it)} item={it} showGroup />)}
      </section>
    </main>
  );
}

// The inbox row at the top of the conversation list.
export function InboxRow() {
  const items = useAllItems();
  const on = useStore(s => s.inbox);
  const last = items[0];
  return (
    <li className={`cv inbox-row ${on ? 'on' : ''}`} onClick={() => actions.openInbox()}>
      <span className="inbox-ico"><Icon name="inbox" /></span>
      <span className="cv-name">待处理</span>
      <span className="cv-time">{last?.kind === 'approval' && last.a.createdAt ? when(last.a.createdAt) : ''}</span>
      <span className="cv-last">{items.length ? `所有群的审批和提问 · ${items.length} 件` : '没有等你处理的事'}</span>
      {items.length > 0 && <span className="badge">{items.length}</span>}
    </li>
  );
}
