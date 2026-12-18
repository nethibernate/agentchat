import { useEffect, useState } from 'react';
import { CAPABILITY_LABEL, COST_LABEL, SPEED_LABEL, type AgentModel, type Capability, type Catalog, type CostLevel, type ModelTags, type Speed } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Modal, modelSections } from './Modals.tsx';

// Model tags (creator): what each model is good at and what it costs, shown
// to the owner when it creates a member, and which models it may pick.
// Also: which cheap model decides whether the owner listens in.

export interface ListenModelState { value: string; effective: string | null; options: { id: string; client: string; tags?: ModelTags }[] }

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
  const catalog = useStore(s => s.catalog);
  const [editing, setEditing] = useState<string | null>(null);
  const [listen, setListen] = useState<ListenModelState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const loadListen = (refresh = false) =>
    api<ListenModelState>('GET', refresh ? '/api/listen-model?refresh=1' : '/api/listen-model').then(setListen).catch(() => {});
  useEffect(() => {
    void actions.loadCatalog();
    void loadListen();
  }, []);
  // Keep the triage dropdown synchronized whenever background model detection finishes.
  useEffect(() => {
    if (catalog.checkedAt) void loadListen();
  }, [catalog.checkedAt]);
  const refreshNow = async () => {
    setRefreshing(true); setError('');
    try {
      await actions.loadCatalog(true);
      await loadListen(false);
    } catch (e) { setError((e as Error).message); } finally { setRefreshing(false); }
  };
  const save = async (id: string, body: object) => {
    setError('');
    try { actions.setCatalog(await api<Catalog>('PUT', `/api/agent-models/${encodeURIComponent(id)}/tags`, body)); return true; }
    catch (e) { setError((e as Error).message); return false; }
  };
  const setListenModel = async (value: string) => {
    setError('');
    try { setListen(await api<ListenModelState>('PUT', '/api/listen-model', { value })); } catch (e) { setError((e as Error).message); }
  };
  const checkedText = catalog.checkedAt
    ? `模型列表来自本机 CLI 实时探测（上次检测：${new Date(catalog.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}）`
    : '模型列表来自本机已安装的 CLI 与 API 配置';

  return (
    <Modal title="模型标签" sub="群主新建 AI 成员时，按这些标签挑模型：能力、价格、速度、擅长什么。打开「群主可用」的模型才会给群主选。" onClose={onClose} wide>
      <div className="models-bar">
        <span className="muted small">{checkedText}</span>
        <span className="models-bar-acts">
          <button className="btn ghost sm" disabled={refreshing} onClick={() => void refreshNow()}>{refreshing ? '检测中…' : '重新检测模型'}</button>
          <button className="btn ghost sm" onClick={() => actions.openModal('env')}>本机工具检测</button>
        </span>
      </div>
      <section className="lib-sec">
        <h4>旁听判断 <small>群里有两个及以上的人类时，没有 @ 任何人的消息先交给这个模型判断要不要叫群主（所有本机可用模型均可选择）</small></h4>
        {listen && (
          <div className="row">
            <select value={listen.value} onChange={e => setListenModel(e.target.value)}>
              <option value="">自动（{listen.value === '' && listen.effective ? listen.effective : '按标签优先挑便宜且快的可用模型'}）</option>
              {listen.options.map(o => <option key={o.id} value={o.id}>{o.id}（{o.client}）</option>)}
              <option value="none">不用判断模型，群主自己判断（每条都会叫醒群主）</option>
            </select>
            <span className="muted small">{listen.effective ? `当前使用 ${listen.effective}` : '当前由群主自己判断'}</span>
          </div>
        )}
        <div className="muted small sec-note">每个群可以在 🛡 群权限里关掉旁听。判断模型的花费计入群预算。</div>
      </section>
      {error && <div className="error">{error}</div>}
      {modelSections(catalog).map(s => (
        <section key={s.runtime} className="lib-sec">
          <h4>{s.label}{s.version && <small>v{s.version.replace(/^v/i, '')}</small>}{!s.available && <small> · {s.reason ?? '不可用'}</small>}</h4>
          {s.models.map(m => editing === m.id
            ? <TagEditor key={m.id} m={m} onCancel={() => setEditing(null)} onSave={async body => { if (await save(m.id, body)) setEditing(null); }} />
            : <ModelRow key={m.id} m={m} available={s.available} onEdit={() => setEditing(m.id)}
                onOwnerUse={v => save(m.id, { ownerUse: v })} onReset={() => save(m.id, { reset: true })} />)}
        </section>
      ))}
      {!catalog.loaded && <div className="muted small">正在检测本机的 Claude Code、Codex、Kiro、Antigravity……</div>}
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}

function ModelRow({ m, available, onEdit, onOwnerUse, onReset }: {
  m: AgentModel; available: boolean; onEdit: () => void; onOwnerUse: (v: boolean) => void; onReset: () => void;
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
      <div className="def-act">
        <label className="owner-use" title="群主新建 AI 成员时可以选这个模型">
          <button className={`switch ${m.ownerUse ? 'on' : ''}`} onClick={() => onOwnerUse(!m.ownerUse)}><i /></button>群主可用
        </label>
        <button className="btn ghost sm" onClick={onEdit}>编辑标签</button>
        <button className="btn ghost sm" title="恢复默认标签" onClick={onReset}>恢复默认</button>
      </div>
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
