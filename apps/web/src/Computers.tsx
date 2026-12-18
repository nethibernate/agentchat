import { useEffect, useState } from 'react';
import { PERMISSION_TIERS, type NodeInfo, type PermissionTier } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { ago } from './parts.tsx';
import { desktop, type DesktopNodeStatus } from './desktop.ts';
import { Modal, useSubmit } from './Modals.tsx';

// "My computers": pair computers to run AIs locally on their own folders and
// CLI logins, manage allowed folders, and set per-computer default guardrails
// (permission ceiling, diff sharing, per-group budget cap — overridable when
// pulling an AI into a group).

// Remote nodes enforce allowedDirs isolation and default local ceiling='full',
// so 'bypass' has no meaning there unless an older node already stored it.
const REMOTE_TIERS: PermissionTier[] = ['readonly', 'default', 'full'];

export function ComputersModal({ onClose }: { onClose: () => void }) {
  const nodes = useStore(s => s.nodes);
  const here = useThisComputer();
  const [name, setName] = useState('');
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    void actions.loadNodes().catch(() => {});
  }, []);

  const pair = useSubmit(async () => {
    setCode(await api<{ code: string; expiresAt: number }>('POST', '/api/nodes/pairing', { name: name.trim() }));
  });
  const remove = async (id: string, n: string) => {
    if (!confirm(`移除「${n}」？它马上断开，跑在它上面的 AI 会停用。`)) return;
    try { await api('DELETE', `/api/nodes/${id}`); await actions.loadNodes(); } catch (e) { setError((e as Error).message); }
  };
  const hub = location.origin;
  const hereNode = here?.nodeId ? nodes.find(n => n.id === here.nodeId) : undefined;
  const otherNodes = nodes.filter(n => n.id !== here?.nodeId);

  return (
    <Modal title="我的电脑" wide onClose={onClose}
      sub="配对你的电脑后，拉进群的 AI 会在你自己的电脑上运行、改你本地代码、用你的 CLI 额度；下方可为每台电脑设置默认安全防护（拉进群时也可单独覆盖）。">
      <section className="computers">
        {here && <ThisComputer here={here} node={hereNode} />}

        {otherNodes.map(n => (
          <div key={n.id} className="def-card computer-card">
            <span className={`node-dot ${n.online ? 'on' : ''}`} />
            <div className="def-info">
              <b>{n.name}<small>{n.online ? '在线' : n.lastSeenAt ? `离线 · ${ago(n.lastSeenAt)}在线过` : '还没连上过'}</small></b>
              <NodeGuardrailsEditor node={n} />
            </div>
            <div className="def-act">
              <button className="btn ghost sm danger" onClick={() => remove(n.id, n.name)}>移除</button>
            </div>
          </div>
        ))}

        {!here && !otherNodes.length && (
          <div className="empty-note">还没有配对其他电脑。若要用另一台电脑（或命令行节点）跑 AI，可在下方生成配对码；在本机直接运行 AgentChat 时无需配对。</div>
        )}

        {error && <div className="error">{error}</div>}

        <h4 className="plan-h">配对其他电脑 <small>适用于命令行节点或无桌面环境的开发机</small></h4>
        {code ? (
          <div className="pair-box">
            <div>在那台电脑上，进入 AgentChat 代码目录运行（10 分钟内有效，只能用一次）：</div>
            <pre className="ap-cmd">npm run node -w @agentchat/server -- pair {hub} {code.code}</pre>
            <div>再放行 AI 能用的目录，然后保持运行：</div>
            <pre className="ap-cmd">{String.raw`npm run node -w @agentchat/server -- allow D:\game\client`}{'\n'}npm run node -w @agentchat/server</pre>
            <button className="btn ghost sm" onClick={() => { setCode(null); setName(''); }}>完成</button>
          </div>
        ) : (
          <div className="dir-row">
            <input value={name} placeholder="给这台电脑起个名字，例如「小王的笔记本」" maxLength={60} onChange={e => setName(e.target.value)} />
            <button className="btn sm" disabled={pair.busy || !name.trim()} onClick={pair.run}>生成配对码</button>
          </div>
        )}
        {pair.error && <div className="error">{pair.error}</div>}
      </section>
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}

// Per-node default guardrails: ceiling, diff privacy, per-group AI spend cap.
function NodeGuardrailsEditor({ node }: { node: NodeInfo }) {
  const [ceiling, setCeiling] = useState<PermissionTier>(node.ceiling);
  const [shareDiff, setShareDiff] = useState(node.shareDiff);
  const [budget, setBudget] = useState(String(node.groupBudgetUsd));
  const [savedTip, setSavedTip] = useState(false);

  useEffect(() => {
    setCeiling(node.ceiling);
    setShareDiff(node.shareDiff);
    setBudget(String(node.groupBudgetUsd));
  }, [node.ceiling, node.shareDiff, node.groupBudgetUsd]);

  const parsedBudget = Math.max(0, Number(budget) || 0);
  const dirty = ceiling !== node.ceiling || shareDiff !== node.shareDiff || parsedBudget !== node.groupBudgetUsd;

  const { busy, error, run } = useSubmit(async () => {
    await api<{ node: NodeInfo }>('PATCH', `/api/nodes/${node.id}`, {
      ceiling,
      shareDiff,
      groupBudgetUsd: parsedBudget,
    });
    await actions.loadNodes();
    setSavedTip(true);
    setTimeout(() => setSavedTip(false), 1800);
  });

  const tiers = ceiling === 'bypass' || node.ceiling === 'bypass' ? [...REMOTE_TIERS, 'bypass' as const] : REMOTE_TIERS;

  return (
    <div className="node-guard">
      <div className="node-guard-row">
        <span className="muted small">默认权限上限</span>
        <div className="seg sm">{tiers.map(t => (
          <button key={t} type="button" className={ceiling === t ? 'on' : ''} onClick={() => setCeiling(t)}>{PERMISSION_TIERS[t].label}</button>
        ))}</div>
      </div>
      <div className="node-guard-row">
        <label className="node-check">
          <input type="checkbox" checked={shareDiff} onChange={e => setShareDiff(e.target.checked)} />
          <span>默认把合并 diff 发到群里（不勾则源码仅自己可见）</span>
        </label>
      </div>
      <div className="node-guard-row">
        <label className="node-budget">
          <span className="muted small">每群单 AI 默认花费上限（美元，0 = 不限）</span>
          <input type="number" min={0} max={10000} step={1} value={budget} onChange={e => setBudget(e.target.value)} />
        </label>
        {dirty && <button type="button" className="btn primary sm" disabled={busy} onClick={run}>{busy ? '保存中…' : '保存默认设置'}</button>}
        {!dirty && savedTip && <span className="c-ok small">已保存</span>}
      </div>
      {error && <div className="error">{error}</div>}
    </div>
  );
}

// This computer's node for the Hub this page came from; null in a plain
// browser and on this computer's own AgentChat (its AIs run here anyway).
export function useThisComputer(): DesktopNodeStatus | null {
  const me = useStore(s => s.me);
  const nodes = useStore(s => s.nodes);
  const [st, setSt] = useState<DesktopNodeStatus | null>(null);
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    desktop.node.status().then(s => { if (live) setSt(s); }).catch(() => {});
    return () => { live = false; };
  }, [nodes, me?.id]);
  return st;
}

function ThisComputer({ here, node }: { here: DesktopNodeStatus; node: NodeInfo | undefined }) {
  const me = useStore(s => s.me)!;
  const nodes = useStore(s => s.nodes);
  const [name, setName] = useState(here.suggestedName);
  const [st, setSt] = useState(here);
  useEffect(() => setSt(here), [here]);
  const connect = useSubmit(async () => {
    const { code } = await api<{ code: string }>('POST', '/api/nodes/pairing', { name: name.trim() });
    setSt(await desktop!.node.pair(code, me.id));
    await actions.loadNodes();
  });
  const disconnect = async () => {
    if (!confirm('断开这台电脑？跑在它上面的 AI 会停用，直到你再连上。')) return;
    const n = st.nodeId;
    setSt(await desktop!.node.unpair());
    if (n && (!st.userId || st.userId === me.id)) await api('DELETE', `/api/nodes/${n}`).catch(() => {});
    await actions.loadNodes();
  };
  const otherAccount = st.paired && !!st.userId && st.userId !== me.id;
  const online = !otherAccount && !!nodes.find(n => n.id === st.nodeId)?.online;
  if (!st.paired) {
    return (
      <div className="pair-box">
        <div><b>这台电脑</b>：连上之后，拉进群的 AI 在这台电脑上运行，改你这里的代码，用你这里登录的 Claude / Codex / Kiro。</div>
        <div className="dir-row">
          <input value={name} maxLength={60} onChange={e => setName(e.target.value)} aria-label="电脑名字" />
          <button className="btn primary sm" disabled={connect.busy || !name.trim()} onClick={connect.run}>连上这台电脑</button>
        </div>
        {connect.error && <div className="error">{connect.error}</div>}
      </div>
    );
  }
  if (otherAccount) {
    return (
      <div className="pair-box">
        <div><b>这台电脑</b>：本机节点「{st.name}」当前绑定在同机另一账号下，因此未出现在你的节点列表中。如需改绑到当前账号「{me.name}」，可重新配对（原账号在本机的节点将断开）。</div>
        <div className="dir-row">
          <input value={name} maxLength={60} onChange={e => setName(e.target.value)} aria-label="电脑名字" />
          <button className="btn primary sm" disabled={connect.busy || !name.trim()} onClick={connect.run}>改绑到当前账号</button>
        </div>
        {connect.error && <div className="error">{connect.error}</div>}
      </div>
    );
  }
  const text = online ? '在线' : st.state === 'refused' ? `连不上：${st.error ?? ''}` : st.state === 'connecting' ? '连接中…' : '离线';
  return (
    <div className="def-card this-computer computer-card">
      <span className={`node-dot ${online ? 'on' : ''}`} />
      <div className="def-info">
        <b>{st.name}<small>这台电脑 · {text}</small></b>
        <div className="def-sub">{st.allowedDirs?.length
          ? <>放行的目录：{st.allowedDirs.map(d => (
              <span key={d} className="allowed-dir">{d}<button className="link-btn" title="不再放行" onClick={async () => setSt(await desktop!.node.disallow(d))}>×</button></span>))}</>
          : '还没放行目录。拉 AI 进群时点「浏览…」选目录，会自动放行。'}</div>
        {node && <NodeGuardrailsEditor node={node} />}
      </div>
      <div className="def-act"><button className="btn ghost sm danger" onClick={disconnect}>断开</button></div>
    </div>
  );
}
