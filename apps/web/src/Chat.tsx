import { useEffect, useState } from 'react';
import type { Group } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Modal, useSubmit } from './Modals.tsx';
import { ProcessPanel } from './Process.tsx';
import { DiffPanel } from './Diff.tsx';
import { Deck, Panel } from './Attention.tsx';
import { GroupHeader } from './GroupHeader.tsx';
import { Messages, Composer } from './Messages.tsx';
import { Inspector } from './Inspector.tsx';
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
  useEffect(() => setTab(null), [groupId]);
  const showDeck = layout.attention.includes('deck');
  const showPanel = layout.attention.includes('panel');
  // The crew cards show approvals; questions still need a place.
  const crewOnly = layout.attention.includes('crew') && !showDeck && !showPanel && !layout.attention.includes('drawer');

  return (
    <>
      <main className={`chat head-${layout.groupHeader}`}>
        <GroupHeader g={g} messages={messages} onDrawer={() => setTab('todo')} />
        <div className="chat-body">
          <div className="chat-col">
            <Messages g={g} messages={messages} />
            {showDeck && <Deck g={g} />}
            {crewOnly && <Deck g={g} skip={['approval']} />}
            {showPanel && <Panel g={g} />}
            <Composer group={g} />
          </div>
          {side?.kind === 'diff' && messages ? (
            <aside className="side-panel wide">
              <DiffPanel g={g} message={messages.find(x => x.id === side.id)} file={side.file}
                onFile={file => actions.showSide({ ...side, file })} onClose={() => actions.showSide(null)} />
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
      {modal === 'budget' && <BudgetModal g={g} onClose={actions.closeModal} />}
    </>
  );
}

// Budget for the whole group, and how much one AI turn may spend.
function BudgetModal({ g, onClose }: { g: Group; onClose: () => void }) {
  const [budget, setBudget] = useState(String(g.budgetUsd));
  const [turn, setTurn] = useState(String(g.turnBudgetUsd));
  const { busy, error, run } = useSubmit(async () => {
    const b = Number(budget), t = Number(turn);
    if (!(b >= 0)) throw new Error('群预算不能小于 0');
    if (!(t >= 0)) throw new Error('单轮上限不能小于 0');
    await api('PATCH', `/api/groups/${g.id}`, { ...(b !== g.budgetUsd ? { budgetUsd: b } : {}), ...(t !== g.turnBudgetUsd ? { turnBudgetUsd: t } : {}) });
    onClose();
  });
  return (
    <Modal title="预算" sub={`「${g.name}」已花费 $${g.spentUsd.toFixed(2)}。花完群预算后 AI 暂停，提高后发一条消息即可继续。填 0 表示不设上限。`} onClose={onClose}>
      <div className="field"><label>群预算（美元，0 = 不限）</label>
        <input value={budget} inputMode="decimal" onChange={e => setBudget(e.target.value)} autoFocus /></div>
      <div className="field"><label>单轮上限（美元，0 = 不限，只受群预算限制）</label>
        <input value={turn} inputMode="decimal" onChange={e => setTurn(e.target.value)} />
        <small className="muted">一个 AI 一轮最多花多少。Claude Code 会把剩余额度告诉模型，额度快用完时它会主动收尾；要让它深挖，就调高这里。</small></div>
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy} onClick={run}>保存</button></div>
    </Modal>
  );
}
