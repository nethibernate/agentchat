import { useEffect, useState } from 'react';
import { canManageGroup, PERMISSION_TIERS, type AuditEntry, type Group, type OwnerPolicy, type PermissionTier } from '@agentchat/shared';
import type { ListenModelState } from './Models.tsx';
import { api } from './api.ts';
import { desktop } from './desktop.ts';
import { useStore } from './store.ts';
import { Icon } from './Icon.tsx';
import { Modal } from './Modals.tsx';

const TIERS: PermissionTier[] = ['readonly', 'default', 'full', 'bypass'];
const POLICY: Record<OwnerPolicy, string> = { allow: '允许', approve: '需要我批准', deny: '不允许' };


const DECISION: Record<AuditEntry['decision'], string> = {
  'auto-allow': '自动放行', 'auto-deny': '自动拒绝', rule: '按规则放行', pending: '等待批准', allowed: '已允许', denied: '已拒绝', expired: '已失效',
};

function PolicySelect({ value, disabled, onChange }: { value: OwnerPolicy; disabled: boolean; onChange: (v: OwnerPolicy) => void }) {
  return (
    <select className="pol" value={value} disabled={disabled} onChange={e => onChange(e.target.value as OwnerPolicy)}>
      {(Object.keys(POLICY) as OwnerPolicy[]).map(p => <option key={p} value={p}>{POLICY[p]}</option>)}
    </select>
  );
}

export function PermissionModal({ groupId, onClose }: { groupId: string; onClose: () => void }) {
  const g = useStore(s => s.groups.find(x => x.id === groupId))!;
  const me = useStore(s => s.me)!;
  const isOwner = me.role === 'owner';
  const canEdit = canManageGroup(g, me);
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState('');
  const [listenModel, setListenModel] = useState<ListenModelState | null>(null);
  const [listenHere, setListenHere] = useState(false);
  const owner = g.members.find(m => m.id === g.ownerId);

  // Listening triage runs on whichever computer hosts the group's owner AI:
  // read THIS computer's local setting via IPC when our computer hosts it,
  // instead of querying Hub's /api/listen-model.
  useEffect(() => {
    if (!canEdit) return;
    let live = true;
    (async () => {
      if (desktop?.local) {
        const [info, nodeSt] = await Promise.all([
          desktop.serverInfo?.().catch(() => null),
          desktop.node.status().catch(() => null),
        ]);
        const myLocalNodeId = nodeSt?.paired && (!nodeSt.userId || nodeSt.userId === me.id) ? nodeSt.nodeId : undefined;
        const ownerIsHere = owner
          ? (owner.nodeId ? owner.nodeId === myLocalNodeId : !!info?.isLocal)
          : !!info?.isLocal;
        if (!live) return;
        setListenHere(ownerIsHere);
        if (ownerIsHere) {
          const r = await desktop.local.models(false, true).catch(() => null);
          if (live && r) setListenModel(r.listen);
        } else {
          setListenModel(null);
        }
        return;
      }
      if (!owner?.nodeId && isOwner) {
        const r = await api<ListenModelState>('GET', '/api/listen-model').catch(() => null);
        if (live && r) { setListenHere(true); setListenModel(r); }
      }
    })();
    return () => { live = false; };
  }, [canEdit, isOwner, me.id, owner?.id, owner?.nodeId]);

  const load = () => { if (canEdit) api<{ entries: AuditEntry[] }>('GET', `/api/groups/${groupId}/audit`).then(r => setEntries(r.entries)).catch(() => setEntries([])); };
  useEffect(load, [groupId, g.rules.length, g.permission]);

  const setTier = async (permission: PermissionTier) => {
    if (permission === g.permission || !canEdit) return;
    if (permission === 'full' && !confirm('完全授权后，AI 执行任何命令（包括删除文件、git push、安装依赖）都不再询问你。确定吗？')) return;
    if (permission === 'bypass' && !confirm('全部放行后，AI 的任何操作都不再询问你：执行任何命令，读写工作区以外的任何文件（包括你电脑上的其他项目和个人文件）。确定吗？')) return;
    setError('');
    try { await api('PATCH', `/api/groups/${groupId}`, { permission }); } catch (e) { setError((e as Error).message); }
  };
  const patch = async (body: Partial<Pick<Group, 'ownerInvite' | 'ownerCreate' | 'listen'>>) => {
    setError('');
    try { await api('PATCH', `/api/groups/${groupId}`, body); } catch (e) { setError((e as Error).message); }
  };
  const people = g.members.filter(m => m.kind === 'human').length;
  const removeRule = async (rule: string) => {
    try { await api('DELETE', `/api/groups/${groupId}/rules?rule=${encodeURIComponent(rule)}`); } catch (e) { setError((e as Error).message); }
  };
  const who = (id: string | null) => g.members.find(m => m.id === id)?.name ?? '—';

  return (
    <Modal title="群权限" wide onClose={onClose} sub={`「${g.name}」· ${canEdit ? '你可以修改本群权限，立即生效' : '只有群管理员或创建者可以修改'}`}>
        {TIERS.map(t => {
          const allowed = canEdit && (t !== 'bypass' || isOwner);
          return (
            <label key={t} className={`perm-opt ${g.permission === t ? 'on' : ''} ${allowed ? '' : 'disabled'}`}
              title={t === 'bypass' && !isOwner ? '只有创建者可以开启「全部放行」' : undefined}
              onClick={() => allowed && setTier(t)}>
              <input type="radio" checked={g.permission === t} readOnly disabled={!allowed} />
              <div><b>{PERMISSION_TIERS[t].label}</b><small>{PERMISSION_TIERS[t].desc}</small></div>
            </label>
          );
        })}
        <div className="perm-warn">危险操作：删除文件、git push / 强制推送、改写 git 历史、安装依赖、联网下载、系统级命令。不认识的命令在「默认」下也会询问。「全部放行」下所有操作都不再询问，只在信任这些 AI 和任务时使用。</div>

        <h4 className="modal-h">始终允许 <small>在审批卡片上点「本群始终允许」添加</small></h4>
        {g.rules.length
          ? <div className="rules">{g.rules.map(r => (
              <span key={r} className="rule">{r}{isOwner && <button title="取消" aria-label={`取消「${r}」`} onClick={() => removeRule(r)}><Icon name="x" /></button>}</span>
            ))}</div>
          : <div className="muted small">暂无</div>}

        <h4 className="modal-h">群主 <small>{owner ? `${owner.name} 不用问人就能做的事` : '还没有群主'}</small></h4>
        <div className="owner-pol">
          <span>拉入已有 AI 成员</span>
          <div><PolicySelect value={g.ownerInvite} disabled={!isOwner} onChange={v => patch({ ownerInvite: v })} /> <small>从 AI 成员库里挑合适的拉进群</small></div>
          <span>创建新的 AI 成员</span>
          <div><PolicySelect value={g.ownerCreate} disabled={!isOwner} onChange={v => patch({ ownerCreate: v })} /> <small>没有合适的成员时自己写一个（只在本群，可以保存）</small></div>
          <span>旁听人类对话</span>
          <label className="owner-use">
            <button className={`switch ${g.listen ? 'on' : ''}`} disabled={!canEdit} onClick={() => patch({ listen: !g.listen })}><i /></button>
            <small>{g.listen
              ? <>群里有两个及以上的人类时，没有 @ 的消息先由{listenHere
                  ? (listenModel?.effective ? `本机 ${listenModel.effective} ` : '群主')
                  : owner?.node
                    ? `群主所在电脑（${owner.node.name}）的旁听模型`
                    : '群主所在电脑的旁听模型'}判断要不要群主参与{people < 2 ? '（现在只有一个人类，消息都交给群主）' : ''}</>
              : '关闭：人类之间没有 @ 的消息不叫群主，需要时 @ 它'}</small>
          </label>
        </div>

        {canEdit && (
          <>
            <h4 className="modal-h">操作记录 <small>最近 200 条需要判断权限的操作</small></h4>
            <div className="audit">
              {entries === null && <div className="empty-note">加载中…</div>}
              {entries?.length === 0 && <div className="empty-note">还没有记录</div>}
              {entries?.map(e => (
                <div key={e.id} className={`audit-row ${e.decision}`}>
                  <span className="a-time">{new Date(e.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                  <span className="a-who">{who(e.memberId)}</span>
                  <span className="a-what" title={e.detail}><b>{e.tool}</b> {e.detail}{e.reason && <em> · {e.reason}</em>}</span>
                  <span className="a-dec">{DECISION[e.decision]}{e.decidedBy ? ` · ${e.decidedBy}` : ''}</span>
                </div>
              ))}
            </div>
          </>
        )}
        {error && <div className="error">{error}</div>}
        <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}
