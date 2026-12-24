import { useEffect, useMemo, useRef, useState } from 'react';
import { CAPABILITY_LABEL, COST_LABEL, SPEED_LABEL, type AgentModel, type Capability, type Catalog, type CostLevel, type ListenModelState, type ModelTags, type Speed } from '@agentchat/shared';
import { api } from './api.ts';
import { desktop } from './desktop.ts';
import { actions, useStore } from './store.ts';
import { Modal, modelSections } from './Modals.tsx';

// Model tags & listening triage settings for THIS computer:
//   - Desktop app (local OR remote Hub): talks directly to this computer over
//     Electron IPC (zero Hub round-trip), stored in ~/.agentchat/ and synced to
//     connected Hubs automatically.
//   - Plain browser on Hub owner: uses HTTP /api/agent-models & /api/listen-model.
//   - Plain browser on non-owner: read-only view of paired online node's models
//     with live refresh.

export type { ListenModelState };

export function TagChips({ t }: { t?: ModelTags }) {
  if (!t) return null;
  return (
    <span className="tag-chips">
      <span className={`tag cap-${t.capability}`}>能力{CAPABILITY_LABEL[t.capability]}</span>
      <span className={`tag cost-${t.cost}`}>{COST_LABEL[t.cost]}</span>
      <span className="tag">{SPEED_LABEL[t.speed]}</span>
      {t.context && <span className="tag">{t.context}</span>}
    </span>
  );
}

export function ModelsModal({ onClose }: { onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const hubCatalog = useStore(s => s.catalog);
  const nodes = useStore(s => s.nodes);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const isOwner = me.role === 'owner';
  const useDesktopLocal = !!desktop?.local;
  const canEdit = useDesktopLocal || isOwner;

  const [localCat, setLocalCat] = useState<(Catalog & { loaded: boolean })>({ models: [], runtimes: [], loaded: false });
  const [editing, setEditing] = useState<string | null>(null);
  const [listen, setListen] = useState<ListenModelState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string>('');
  const [nodesLoaded, setNodesLoaded] = useState(useDesktopLocal || isOwner);
  const [hereContext, setHereContext] = useState<{ isLocal: boolean; nodeId?: string }>({ isLocal: false });
  const hereRef = useRef(hereContext);
  hereRef.current = hereContext;

  const onlineNodes = useMemo(() => nodes.filter(n => n.online), [nodes]);

  // Sync a fresh local catalog back into the web store so Add Member / Library see it immediately.
  const syncStoreCatalog = (cat: Catalog, ctx = hereContext) => {
    if (ctx.isLocal) actions.setCatalog(cat);
    else if (ctx.nodeId) actions.setNodeCatalog(ctx.nodeId, cat);
  };

  // Mode 1: Desktop direct local IPC (works identically on local Hub and remote Hubs).
  useEffect(() => {
    if (!useDesktopLocal) return;
    let live = true;
    (async () => {
      const [info, nodeSt] = await Promise.all([
        desktop!.serverInfo?.().catch(() => null),
        desktop!.node.status().catch(() => null),
      ]);
      const ctx = {
        isLocal: !!info?.isLocal,
        nodeId: nodeSt?.paired && nodeSt.nodeId && (!nodeSt.userId || nodeSt.userId === me.id) ? nodeSt.nodeId : undefined,
      };
      if (live) { setHereContext(ctx); hereRef.current = ctx; }
      const res = await desktop!.local!.models(false);
      if (!live) return;
      setLocalCat({ ...res.catalog, loaded: true });
      setListen(res.listen);
      syncStoreCatalog(res.catalog, ctx);
    })().catch(e => { if (live) setError((e as Error).message); });
    const unsub = desktop!.local!.onModelsChanged?.(() => {
      desktop!.local!.models(false, true).then(res => {
        if (!live) return;
        setLocalCat({ ...res.catalog, loaded: true });
        setListen(res.listen);
        syncStoreCatalog(res.catalog, hereRef.current);
      }).catch(() => {});
    });
    return () => { live = false; unsub?.(); };
  }, [useDesktopLocal, me.id]);

  // Mode 2: Plain browser on Hub owner account.
  const loadHubListen = (refresh = false) =>
    api<ListenModelState>('GET', refresh ? '/api/listen-model?refresh=1' : '/api/listen-model').then(setListen).catch(() => {});
  useEffect(() => {
    if (useDesktopLocal || !isOwner) return;
    void actions.loadCatalog();
    void loadHubListen();
  }, [useDesktopLocal, isOwner]);
  useEffect(() => {
    if (!useDesktopLocal && isOwner && hubCatalog.checkedAt) void loadHubListen();
  }, [useDesktopLocal, isOwner, hubCatalog.checkedAt]);

  // Mode 3: Plain browser on non-owner account (view paired online nodes).
  useEffect(() => {
    if (useDesktopLocal || isOwner) return;
    let live = true;
    actions.loadNodes().catch(() => {}).finally(() => { if (live) setNodesLoaded(true); });
    return () => { live = false; };
  }, [useDesktopLocal, isOwner]);
  useEffect(() => {
    if (useDesktopLocal || isOwner) return;
    if (!selectedNodeId || !onlineNodes.some(n => n.id === selectedNodeId)) {
      setSelectedNodeId(onlineNodes[0]?.id ?? '');
    }
  }, [useDesktopLocal, isOwner, onlineNodes, selectedNodeId]);
  useEffect(() => {
    if (useDesktopLocal || isOwner || !selectedNodeId) return;
    void actions.loadNodeCatalog(selectedNodeId);
  }, [useDesktopLocal, isOwner, selectedNodeId]);

  const hasNodeCatalog = !!selectedNodeId && Object.prototype.hasOwnProperty.call(nodeCatalogs, selectedNodeId);
  const nodeCatalogFailed = hasNodeCatalog && nodeCatalogs[selectedNodeId] === null;
  const activeCatalog: Catalog & { loaded: boolean } = useDesktopLocal
    ? localCat
    : isOwner
      ? hubCatalog
      : selectedNodeId && nodeCatalogs[selectedNodeId]
        ? { ...nodeCatalogs[selectedNodeId]!, loaded: true }
        : { models: [], runtimes: [], loaded: !selectedNodeId || hasNodeCatalog };

  const refreshNow = async () => {
    setRefreshing(true); setError('');
    try {
      if (useDesktopLocal) {
        const res = await desktop!.local!.models(true);
        setLocalCat({ ...res.catalog, loaded: true });
        setListen(res.listen);
        syncStoreCatalog(res.catalog);
      } else if (isOwner) {
        await actions.loadCatalog(true);
        await loadHubListen(false);
      } else if (selectedNodeId) {
        await actions.loadNodeCatalog(selectedNodeId, true);
      }
    } catch (e) { setError((e as Error).message); } finally { setRefreshing(false); }
  };

  const save = async (id: string, body: Record<string, unknown>) => {
    setError('');
    try {
      if (useDesktopLocal) {
        const res = await desktop!.local!.setModelTags(id, body);
        setLocalCat({ ...res.catalog, loaded: true });
        setListen(res.listen);
        syncStoreCatalog(res.catalog);
      } else {
        actions.setCatalog(await api<Catalog>('PUT', `/api/agent-models/${encodeURIComponent(id)}/tags`, body));
        void loadHubListen(false);
      }
      return true;
    } catch (e) { setError((e as Error).message); return false; }
  };

  const setListenModel = async (value: string) => {
    setError('');
    try {
      if (useDesktopLocal) {
        setListen(await desktop!.local!.setListenModel(value));
      } else {
        setListen(await api<ListenModelState>('PUT', '/api/listen-model', { value }));
      }
    } catch (e) { setError((e as Error).message); }
  };

  const checkedText = activeCatalog.checkedAt
    ? `模型列表来自${canEdit ? '本机' : '电脑节点'} CLI 实时探测（上次检测：${new Date(activeCatalog.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}）`
    : `模型列表来自${canEdit ? '本机' : '电脑节点'}已安装的 CLI 与 API 配置`;

  return (
    <Modal title="模型标签" sub="管理当前电脑的可用模型、能力标签与旁听判断（存在本机 ~/.agentchat，只影响你电脑上运行的 AI 和群主）。" onClose={onClose} wide>
      <div className="models-bar">
        <span className="muted small">{checkedText}</span>
        <span className="models-bar-acts">
          {!canEdit && onlineNodes.length > 1 && (
            <select className="btn ghost sm" value={selectedNodeId} onChange={e => setSelectedNodeId(e.target.value)}>
              {onlineNodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          )}
          {(canEdit || !!selectedNodeId) && (
            <button className="btn ghost sm" disabled={refreshing} onClick={() => void refreshNow()}>{refreshing ? '检测中…' : '重新检测模型'}</button>
          )}
          <button className="btn ghost sm" onClick={() => actions.openModal('env')}>本机工具检测</button>
        </span>
      </div>

      {!canEdit && nodesLoaded && (
        <div className="warn-box">
          {onlineNodes.length
            ? '当前在网页浏览器中查看你在线电脑节点的实时模型；在 AgentChat 桌面客户端中打开可直接编辑本机模型标签和旁听判断模型。'
            : '当前没有在线的电脑节点。请使用 AgentChat 桌面客户端打开，或在「我的电脑」配对你的电脑节点。'}
        </div>
      )}
      {!canEdit && nodeCatalogFailed && (
        <div className="error">未能读取该电脑节点的模型列表，请点右上角「重新检测模型」重试。</div>
      )}

      {canEdit && (
        <section className="lib-sec">
          <h4>旁听判断 <small>当你的电脑上跑着群主 AI、且群里有两个及以上人类时，没有 @ 任何人的消息先交给你本机的这个模型判断要不要叫群主</small></h4>
          {listen && (
            <div className="row">
              <select value={listen.value} onChange={e => void setListenModel(e.target.value)}>
                <option value="">自动（{listen.value === '' && listen.effective ? listen.effective : '按标签优先挑便宜且快的可用模型'}）</option>
                {listen.options.map(o => <option key={o.id} value={o.id}>{o.id}（{o.client}）</option>)}
                <option value="none">不用判断模型，群主自己判断（每条都会叫醒群主）</option>
              </select>
              <span className="muted small">{listen.effective ? `当前使用 ${listen.effective}` : '当前由群主自己判断'}</span>
            </div>
          )}
          <div className="muted small sec-note">每个群可以在 🛡 群权限里关掉旁听。判断模型的花费计入群预算，使用群主所在电脑的模型与额度。</div>
        </section>
      )}

      {error && <div className="error">{error}</div>}
      {modelSections(activeCatalog).map(s => (
        <section key={s.runtime} className="lib-sec">
          <h4>{s.label}{s.version && <small>v{s.version.replace(/^v/i, '')}</small>}{!s.available && <small> · {s.reason ?? '不可用'}</small>}</h4>
          {s.models.map(m => canEdit && editing === m.id
            ? <TagEditor key={m.id} m={m} onCancel={() => setEditing(null)} onSave={async body => { if (await save(m.id, body)) setEditing(null); }} />
            : <ModelRow key={m.id} m={m} available={s.available} canEdit={canEdit} onEdit={() => setEditing(m.id)}
                onOwnerUse={v => save(m.id, { ownerUse: v })} onReset={() => save(m.id, { reset: true })} />)}
        </section>
      ))}
      {!activeCatalog.loaded && <div className="muted small">正在检测本机的 Claude Code、Codex、Kiro、Antigravity……</div>}
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}

function ModelRow({ m, available, canEdit, onEdit, onOwnerUse, onReset }: {
  m: AgentModel; available: boolean; canEdit: boolean; onEdit: () => void; onOwnerUse: (v: boolean) => void; onReset: () => void;
}) {
  const t = m.tags;
  return (
    <div className={`def-card ${available ? '' : 'shadowed'}`}>
      <div className="def-info">
        <b>{m.id}<small>{m.note ?? m.provider}</small></b>
        <div className="def-sub"><TagChips t={t} />{m.price && <span className="muted"> · 输入 ${m.price.inputPerM} / 缓存 ${m.price.cachedPerM} / 输出 ${m.price.outputPerM} 每百万 token{m.price.offPeak ? '，闲时半价' : ''}</span>}</div>
        {t && t.strengths.length > 0 && <div className="def-desc">擅长：{t.strengths.join('、')}</div>}
        {t?.note && <div className="def-desc muted">{t.note}</div>}
      </div>
      {canEdit && (
        <div className="def-act">
          <label className="owner-use" title="群主新建 AI 成员时可以选这个模型">
            <button className={`switch ${m.ownerUse ? 'on' : ''}`} onClick={() => onOwnerUse(!m.ownerUse)}><i /></button>群主可用
          </label>
          <button className="btn ghost sm" onClick={onEdit}>编辑标签</button>
          <button className="btn ghost sm" title="恢复默认标签" onClick={onReset}>恢复默认</button>
        </div>
      )}
    </div>
  );
}

function TagEditor({ m, onCancel, onSave }: { m: AgentModel; onCancel: () => void; onSave: (body: Partial<ModelTags>) => void }) {
  const t = m.tags!;
  const [capability, setCapability] = useState<Capability>(t.capability);
  const [cost, setCost] = useState<CostLevel>(t.cost);
  const [speed, setSpeed] = useState<Speed>(t.speed);
  const [context, setContext] = useState(t.context);
  const [strengths, setStrengths] = useState(t.strengths.join('、'));
  const [note, setNote] = useState(t.note);
  const opts = <K extends string>(labels: Record<K, string>) => (Object.keys(labels) as K[]).map(k => <option key={k} value={k}>{labels[k]}</option>);
  return (
    <div className="def-card def-card-edit">
      <div className="def-info">
        <b>{m.id}</b>
        <div className="def-form tags-form">
          <label>能力<select value={capability} onChange={e => setCapability(e.target.value as Capability)}>{opts(CAPABILITY_LABEL)}</select></label>
          <label>价格<select value={cost} onChange={e => setCost(e.target.value as CostLevel)}>{opts(COST_LABEL)}</select></label>
          <label>速度<select value={speed} onChange={e => setSpeed(e.target.value as Speed)}>{opts(SPEED_LABEL)}</select></label>
          <label>上下文<input value={context} placeholder="例如 1M" maxLength={20} onChange={e => setContext(e.target.value)} /></label>
          <label className="wide">擅长（用顿号或逗号分隔）<input value={strengths} onChange={e => setStrengths(e.target.value)} /></label>
          <label className="wide">备注（群主也会看到）<input value={note} maxLength={200} onChange={e => setNote(e.target.value)} /></label>
        </div>
      </div>
      <div className="def-act">
        <button className="btn ghost sm" onClick={onCancel}>取消</button>
        <button className="btn primary sm" onClick={() => onSave({
          capability, cost, speed, context: context.trim(), note: note.trim(),
          strengths: strengths.split(/[、,，\s]+/).map(s => s.trim()).filter(Boolean).slice(0, 12),
        })}>保存</button>
      </div>
    </div>
  );
}
