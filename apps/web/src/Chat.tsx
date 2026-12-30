import { useEffect, useRef, useState, type DragEvent } from 'react';
import { canManageGroup, MAX_AGENT_ROUNDS, MAX_ROUNDS_LIMIT, type Group, type GroupLimitDefaults, type Message } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Modal, useSubmit } from './Modals.tsx';
import { ProcessPanel } from './Process.tsx';
import { DiffPanel } from './Diff.tsx';
import { Deck, Panel } from './Attention.tsx';
import { GroupHeader } from './GroupHeader.tsx';
import { Messages, Composer } from './Messages.tsx';
import { Inspector } from './Inspector.tsx';
import { Icon } from './Icon.tsx';
import { time } from './parts.tsx';
import { useLayout } from './theme/ThemeProvider.tsx';

// One group: its header, the chat, where waiting things show, and the side panel.
export { STATE_TEXT } from './GroupHeader.tsx';
export { Avatar } from './parts.tsx';

export function Chat({ groupId }: { groupId: string }) {
  const g = useStore(s => s.groups.find(x => x.id === groupId))!;
  const messages = useStore(s => s.messages[groupId]);
  const side = useStore(s => s.side);
  const modal = useStore(s => s.modal);
  useStore(s => s.catalog); // re-render when the model list arrives
  const layout = useLayout();
  const [tab, setTab] = useState<Parameters<typeof Inspector>[0]['tab']>(null);
  const [jumpId, setJumpId] = useState<{ id: number; seq: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const dropHandlerRef = useRef<((files: File[]) => void) | null>(null);
  useEffect(() => { setTab(null); setJumpId(null); setDragging(false); dragDepth.current = 0; }, [groupId]);
  const showDeck = layout.attention.includes('deck');
  const showPanel = layout.attention.includes('panel');
  // Themes with a crew bar keep compact approval buttons on the AI card, and also
  // surface full approvals & questions in the composer deck right in the chat eye-line.
  const crewDeck = layout.attention.includes('crew') && !showDeck && !showPanel && !layout.attention.includes('drawer');

  const hasDragFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onDragEnter = (e: DragEvent) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    dragDepth.current++;
    setDragging(true);
  };
  const onDragOver = (e: DragEvent) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (e: DragEvent) => {
    if (!dragging) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const list = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (list.length) dropHandlerRef.current?.(list);
  };

  return (
    <>
      <main className={`chat head-${layout.groupHeader}`}>
        <GroupHeader g={g} messages={messages} onDrawer={() => setTab('todo')} />
        <div className="chat-body">
          <div className={`chat-col ${dragging ? 'drag-over' : ''}`}
            onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
            <Messages g={g} messages={messages} jumpId={jumpId} />
            {(showDeck || crewDeck) && <Deck g={g} />}
            {showPanel && <Panel g={g} />}
            <Composer group={g} dropHandlerRef={dropHandlerRef} />
            {dragging && (
              <div className="chat-drop-overlay" aria-hidden="true">
                <div className="chat-drop-box">
                  <Icon name="upload" />
                  <b>松开鼠标添加到聊天框</b>
                  <small>文件原样发到群里，群成员可下载，AI 自动获得本机只读路径</small>
                </div>
              </div>
            )}
          </div>
          {side?.kind === 'diff' && messages ? (
            <aside className="side-panel wide">
              <DiffPanel g={g} message={messages.find(x => x.id === side.id)} file={side.file}
                onFile={file => actions.showSide({ ...side, file })} onClose={() => actions.showSide(null)} />
            </aside>
          ) : side?.kind === 'search' ? (
            <aside className="side-panel">
              <SearchPanel g={g} loadedIds={new Set((messages ?? []).map(m => m.id))}
                onJump={id => setJumpId(prev => ({ id, seq: (prev?.seq ?? 0) + 1 }))}
                onClose={() => actions.showSide(null)} />
            </aside>
          ) : side && side.kind !== 'diff' && messages ? (
            <aside className="side-panel">
              <ProcessPanel g={g} messages={messages} view={side} onView={actions.showSide} onClose={() => actions.showSide(null)} />
            </aside>
          ) : (
            <Inspector g={g} messages={messages} tab={tab} onTab={setTab} />
          )}
        </div>
      </main>
      {modal === 'budget' && <BudgetModal key={g.id} g={g} onClose={actions.closeModal} />}
      {modal === 'move-folder' && <MoveFolderModal key={g.id} g={g} onClose={actions.closeModal} />}
    </>
  );
}

// Per-group overrides for group budget, per-turn cap, and autonomous round limit
// (each field either follows the server-wide global default or overrides it for this group).
function parseLimit(raw: string, label: string, max: number, int = false): number {
  const s = raw.trim();
  if (!s) throw new Error(`${label}不能为空`);
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${label}需在 0 到 ${max} 之间`);
  if (int && !Number.isInteger(n)) throw new Error(`${label}必须是整数`);
  return n;
}

function BudgetModal({ g, onClose }: { g: Group; onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const isOwner = me.role === 'owner';
  const canManage = canManageGroup(g, me);
  const storeGlobal = useStore(s => s.groupLimits);

  const origBudgetCustom = g.customLimits?.budgetUsd ?? false;
  const origTurnCustom = g.customLimits?.turnBudgetUsd ?? false;
  const origRoundsCustom = g.customLimits?.maxRounds ?? false;
  const origMaxRounds = g.maxRounds ?? MAX_AGENT_ROUNDS;
  const shownRounds = origMaxRounds > 0 ? Math.min(g.rounds, origMaxRounds) : g.rounds;

  const [budgetCustom, setBudgetCustom] = useState(origBudgetCustom);
  const [turnCustom, setTurnCustom] = useState(origTurnCustom);
  const [roundsCustom, setRoundsCustom] = useState(origRoundsCustom);
  // Seed inputs directly from `g`'s live server values so a failed/stale initial
  // groupLimits fetch never flashes outdated defaults over real group values.
  const [budget, setBudget] = useState(String(g.budgetUsd));
  const [turn, setTurn] = useState(String(g.turnBudgetUsd));
  const [rounds, setRounds] = useState(String(origMaxRounds));
  const [liveGlobal, setLiveGlobal] = useState<GroupLimitDefaults | null>(null);
  const prevStoreGlobal = useRef(storeGlobal);

  useEffect(() => {
    let live = true;
    void actions.loadGroupLimits().then(fresh => {
      if (live && fresh) setLiveGlobal(fresh);
    });
    return () => { live = false; };
  }, []);

  // Also absorb live WS `group-limits.updated` events while the dialog is open.
  useEffect(() => {
    const prev = prevStoreGlobal.current;
    prevStoreGlobal.current = storeGlobal;
    if (prev.budgetUsd !== storeGlobal.budgetUsd || prev.turnBudgetUsd !== storeGlobal.turnBudgetUsd || prev.maxRounds !== storeGlobal.maxRounds) {
      setLiveGlobal(storeGlobal);
    }
  }, [storeGlobal]);

  const effGlobal: GroupLimitDefaults = liveGlobal ?? {
    budgetUsd: origBudgetCustom ? storeGlobal.budgetUsd : g.budgetUsd,
    turnBudgetUsd: origTurnCustom ? storeGlobal.turnBudgetUsd : g.turnBudgetUsd,
    maxRounds: origRoundsCustom ? storeGlobal.maxRounds : origMaxRounds,
  };

  // Sync fields set to "跟随全局" only once live global defaults arrive or change.
  useEffect(() => {
    if (liveGlobal && !budgetCustom) setBudget(String(liveGlobal.budgetUsd));
  }, [budgetCustom, liveGlobal]);
  useEffect(() => {
    if (liveGlobal && !turnCustom) setTurn(String(liveGlobal.turnBudgetUsd));
  }, [turnCustom, liveGlobal]);
  useEffect(() => {
    if (liveGlobal && !roundsCustom) setRounds(String(liveGlobal.maxRounds));
  }, [roundsCustom, liveGlobal]);

  const canResetBudget = isOwner || effGlobal.budgetUsd > 0;
  const canResetRounds = isOwner || effGlobal.maxRounds > 0;
  const anyResettable = (budgetCustom && canResetBudget) || turnCustom || (roundsCustom && canResetRounds);

  const { busy, error, run } = useSubmit(async () => {
    if (!canManage) return onClose();
    const patch: { budgetUsd?: number | null; turnBudgetUsd?: number | null; maxRounds?: number | null } = {};
    if (budgetCustom) {
      const b = parseLimit(budget, '群预算', 10_000);
      if (!isOwner && b === 0) throw new Error('只有创建者可以取消群预算上限，请填大于 0 的数字');
      if (!origBudgetCustom || b !== g.budgetUsd) patch.budgetUsd = b;
    } else if (origBudgetCustom) {
      if (!canResetBudget) throw new Error('只有创建者可以取消群预算上限');
      patch.budgetUsd = null;
    }
    if (turnCustom) {
      const t = parseLimit(turn, '单轮上限', 10_000);
      if (!origTurnCustom || t !== g.turnBudgetUsd) patch.turnBudgetUsd = t;
    } else if (origTurnCustom) {
      patch.turnBudgetUsd = null;
    }
    if (roundsCustom) {
      const r = parseLimit(rounds, '自主轮次上限', MAX_ROUNDS_LIMIT, true);
      if (!isOwner && r === 0) throw new Error('只有创建者可以取消自主轮次上限，请填大于 0 的整数');
      if (!origRoundsCustom || r !== origMaxRounds) patch.maxRounds = r;
    } else if (origRoundsCustom) {
      if (!canResetRounds) throw new Error('只有创建者可以取消自主轮次上限');
      patch.maxRounds = null;
    }
    if (Object.keys(patch).length > 0) {
      await api('PATCH', `/api/groups/${g.id}`, patch);
    }
    onClose();
  });

  const fmtUsd = (v: number) => (v > 0 ? `$${v}` : '不限');
  const fmtRounds = (v: number) => (v > 0 ? `${v} 轮` : '不限');

  return (
    <Modal title="预算与轮次" sub={`「${g.name}」已花费 $${g.spentUsd.toFixed(2)}，当前自主轮次 ${shownRounds} 轮。未单独修改的项目自动跟随全局默认。`} onClose={onClose}>
      <form onSubmit={e => { e.preventDefault(); if (canManage && !busy) void run(); }}>
        <div className="field">
          <label className="field-label">
            <span>群预算（美元{isOwner ? '，0 = 不限' : ''}）</span>
            <span className="limit-head-right">
              <span className={`tag ${budgetCustom ? 'owner' : ''}`}>{budgetCustom ? '本群单独设置' : `跟随全局（${fmtUsd(effGlobal.budgetUsd)}）`}</span>
              {canManage && budgetCustom && canResetBudget && (
                <button type="button" className="link-btn" onClick={() => { setBudgetCustom(false); setBudget(String(effGlobal.budgetUsd)); }}>恢复全局</button>
              )}
            </span>
          </label>
          <input value={budget} inputMode="decimal" disabled={!canManage} autoFocus
            onChange={e => { setBudget(e.target.value); setBudgetCustom(true); }} />
          <small className="muted">花完群预算后 AI 暂停，提高后发一条消息即可继续。</small>
        </div>

        <div className="field">
          <label className="field-label">
            <span>单轮上限（美元，0 = 不限，只受群预算限制）</span>
            <span className="limit-head-right">
              <span className={`tag ${turnCustom ? 'owner' : ''}`}>{turnCustom ? '本群单独设置' : `跟随全局（${fmtUsd(effGlobal.turnBudgetUsd)}）`}</span>
              {canManage && turnCustom && (
                <button type="button" className="link-btn" onClick={() => { setTurnCustom(false); setTurn(String(effGlobal.turnBudgetUsd)); }}>恢复全局</button>
              )}
            </span>
          </label>
          <input value={turn} inputMode="decimal" disabled={!canManage}
            onChange={e => { setTurn(e.target.value); setTurnCustom(true); }} />
          <small className="muted">一个 AI 一轮最多花多少。Claude Code 会把剩余额度告诉模型，额度快用完时它会主动收尾；要让它深挖，就调高这里。</small>
        </div>

        <div className="field">
          <label className="field-label">
            <span>自主轮次上限（轮{isOwner ? '，0 = 不限' : ''}）</span>
            <span className="limit-head-right">
              <span className={`tag ${roundsCustom ? 'owner' : ''}`}>{roundsCustom ? '本群单独设置' : `跟随全局（${fmtRounds(effGlobal.maxRounds)}）`}</span>
              {canManage && roundsCustom && canResetRounds && (
                <button type="button" className="link-btn" onClick={() => { setRoundsCustom(false); setRounds(String(effGlobal.maxRounds)); }}>恢复全局</button>
              )}
            </span>
          </label>
          <input value={rounds} inputMode="numeric" disabled={!canManage}
            onChange={e => { setRounds(e.target.value); setRoundsCustom(true); }} />
          <small className="muted">没有人类发言时 AI 之间连续对话的最大轮次（0–{MAX_ROUNDS_LIMIT}），达到后自动暂停，发一条消息即可重置继续。</small>
        </div>

        {!canManage && <p className="muted small">只有群创建者或管理员可以修改本群的预算与轮次。</p>}
        {error && <div className="error">{error}</div>}
        <div className="modal-foot">
          {isOwner && (
            <button type="button" className="link-btn" style={{ marginLeft: 0 }} onClick={() => actions.openModal('limits')}>
              修改全局默认…
            </button>
          )}
          {canManage && anyResettable && (
            <button type="button" className="btn ghost sm" onClick={() => {
              if (canResetBudget) { setBudgetCustom(false); setBudget(String(effGlobal.budgetUsd)); }
              setTurnCustom(false); setTurn(String(effGlobal.turnBudgetUsd));
              if (canResetRounds) { setRoundsCustom(false); setRounds(String(effGlobal.maxRounds)); }
            }}>全部恢复全局</button>
          )}
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>{canManage ? '取消' : '关闭'}</button>
          {canManage && <button type="submit" className="btn primary" disabled={busy}>保存</button>}
        </div>
      </form>
    </Modal>
  );
}

// Move this group into a sidebar folder (or ungrouped).
function MoveFolderModal({ g, onClose }: { g: Group; onClose: () => void }) {
  const folders = useStore(s => s.folders);
  const [folderId, setFolderId] = useState<string>(g.folderId ?? '');
  const { busy, error, run } = useSubmit(async () => {
    const r = await api<{ group: Group }>('PATCH', `/api/groups/${g.id}`, { folderId: folderId || null });
    actions.onEvent({ type: 'group.upserted', group: r.group });
    onClose();
  });
  return (
    <Modal title="移动到分组" onClose={onClose} sub={`给「${g.name}」选择你的左侧分组（仅对你自己生效，不影响群里其他人，也不影响 AI 绑定的目录）。`}>
      <div className="field">
        <label>所属分组</label>
        <select value={folderId} onChange={e => setFolderId(e.target.value)}>
          <option value="">不分组（归入「未分组」/ 全部群聊）</option>
          {folders.map(f => <option key={f.id} value={f.id}>{f.icon ? `${f.icon} ${f.name}` : f.name}</option>)}
        </select>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy} onClick={run}>保存</button></div>
    </Modal>
  );
}

// Highlight matching substring(s) inside a search snippet without injecting HTML.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const parts = text.split(new RegExp(`(${escapeRe(q)})`, 'gi'));
  return <>{parts.map((part, i) => (i % 2 ? <mark key={i} className="hl">{part}</mark> : part))}</>;
}

function snippet(body: string, query: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length <= 160) return flat;
  const idx = flat.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return flat.slice(0, 160) + '…';
  const start = Math.max(0, idx - 50);
  const end = Math.min(flat.length, idx + query.length + 110);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function SearchPanel({ g, loadedIds, onJump, onClose }: {
  g: Group; loadedIds: Set<number>; onJump: (id: number) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState('');
  const [expanded, setExpanded] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, [g.id]);
  useEffect(() => { setHits([]); setSearched(''); setExpanded(null); }, [g.id]);

  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits([]); setSearched(''); setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(() => {
      api<{ messages: Message[] }>('GET', `/api/groups/${g.id}/messages/search?q=${encodeURIComponent(q)}&limit=50`)
        .then(r => { if (!cancelled) { setHits(r.messages); setSearched(q); setLoading(false); } })
        .catch(() => { if (!cancelled) setLoading(false); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [g.id, query]);

  const senderOf = (id: string | null) => g.members.find(m => m.id === id);
  const quoteHit = (m: Message) => {
    const sender = senderOf(m.senderId);
    const who = m.kind === 'system' ? '系统' : sender?.name ?? '已退出成员';
    const lines = m.body.slice(0, 4000).split('\n').map(l => `> ${l}`.trimEnd()).join('\n');
    actions.quote(g.id, `引用 #${m.id} ${who} 的消息：\n${lines}`, sender?.kind === 'agent' ? sender.name : undefined);
  };

  return (
    <div className="proc search-panel">
      <div className="proc-head">
        <h4>搜索消息</h4>
        <button className="icon-btn" title="关闭" onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="search-bar">
        <Icon name="search" />
        <input ref={inputRef} value={query} maxLength={200} placeholder="搜索本群聊天记录…"
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => e.key === 'Escape' && onClose()} />
        {query && <button className="icon-btn" title="清空" onClick={() => { setQuery(''); inputRef.current?.focus(); }}><Icon name="x" /></button>}
      </div>
      {loading && <div className="muted small proc-note">搜索中…</div>}
      {!loading && searched && !hits.length && <div className="muted small proc-note">没有找到包含「{searched}」的消息</div>}
      {!loading && hits.length > 0 && <div className="muted small proc-note">找到 {hits.length}{hits.length >= 50 ? '+' : ''} 条结果</div>}
      <div className="search-list">
        {hits.map(m => {
          const sender = senderOf(m.senderId);
          const who = m.kind === 'system' ? '系统' : sender?.name ?? '已退出成员';
          const inView = loadedIds.has(m.id);
          const isOpen = expanded === m.id;
          return (
            <div key={m.id} className="search-item">
              <div className="search-item-top">
                <b>{who}</b>
                <span className="muted">#{m.id} · {time(m.createdAt)}</span>
              </div>
              <div className="search-item-body">
                <Highlight text={isOpen ? m.body : snippet(m.body, searched)} query={searched} />
              </div>
              <div className="search-item-acts">
                {inView
                  ? <button className="link-btn" onClick={() => onJump(m.id)}>定位到消息</button>
                  : <button className="link-btn" onClick={() => setExpanded(isOpen ? null : m.id)}>{isOpen ? '收起' : '展开全文'}</button>}
                <button className="link-btn" onClick={() => quoteHit(m)}>引用</button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
