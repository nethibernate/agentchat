import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { BranchOpResult, DefLibrary, Group, GroupBranch, Member, Message, RecentDir, Task, WorktreeInfo, WorktreeRemoval, WorktreeUsage } from '@agentchat/shared';
import { canManageGroup, collectDefGroups, DEF_GROUP_MAX, DEF_SCOPE_LABEL, isReservedName, memberDescription, NAME_RULE, normalizeDefGroup, UNGROUPED_DEF_LABEL } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, modelOf, useStore } from './store.ts';
import { GoalSection, PhaseSection, memberStatus } from './Collab.tsx';
import { DocsPane } from './Docs.tsx';
import { liveStep } from './Process.tsx';
import { DrawerList, itemsOf, useMineItems } from './Attention.tsx';
import { Avatar, ContextLine, ago, hasEfforts, modelLine, repoName, setEffort, stopAgent, working } from './parts.tsx';
import { cleanOneLineDesc } from './member-draft.ts';
import { ROLE_DESC_PRESETS } from './Team.tsx';
import { DirListEditor, GuardrailsEditor, Modal, serializeDirDrafts, toDirDrafts, useSubmit, type DirDraft, type GuardrailDraft } from './Modals.tsx';
import { desktop } from './desktop.ts';
import { Icon } from './Icon.tsx';
import { useLayout } from './theme/ThemeProvider.tsx';

// Beside the chat: the goal, tasks, members and working copies, as tabs or
// as folding sections (the theme picks). Tasks show as a list with a
// progress bar, or in lanes (stuck / doing / to do / done).

type Tab = 'todo' | 'tasks' | 'docs' | 'members';

export function Inspector({ g, messages, tab, onTab }: { g: Group; messages: Message[] | undefined; tab: Tab | null; onTab: (t: Tab) => void }) {
  const { inspector, attention } = useLayout();
  const open = useStore(s => s.inspectorOpen);
  const drawer = attention.includes('drawer');
  const waiting = itemsOf(g).length;
  const mineWaiting = useMineItems(g).length;
  const done = g.tasks.filter(t => t.status === 'done').length;
  const docs = g.docs ?? [];
  const files = g.files ?? [];
  const docsTotal = docs.length + files.length;
  // A confirmed document that changed after it was confirmed wants a look.
  const drift = docs.some(d => d.confirmedRev && d.confirmedRev < d.rev);
  const tabs: { id: Tab; label: string; count?: string; hot?: boolean }[] = [
    ...(drawer ? [{ id: 'todo' as const, label: '待处理', count: waiting ? String(waiting) : undefined, hot: mineWaiting > 0 }] : []),
    { id: 'tasks', label: '任务与目标', count: g.tasks.length ? `${done}/${g.tasks.length}` : undefined },
    { id: 'docs', label: '资料', count: docsTotal ? String(docsTotal) : undefined, hot: drift },
    { id: 'members', label: '成员', count: String(g.members.length) },
  ];
  const hasBranchDirs = g.members.some(m => m.kind === 'agent' && (m.dirs ?? []).some(d => d.mode === 'branch'));
  const current = tabs.find(t => t.id === tab)?.id ?? (drawer && mineWaiting ? 'todo' : 'tasks');
  const body = (t: Tab) => t === 'todo' ? <DrawerList g={g} />
    : t === 'tasks' ? <Plan g={g} />
    : t === 'docs' ? <DocsPane g={g} />
    : <><Members g={g} messages={messages} />{hasBranchDirs && <GroupBranches g={g} />}{g.worktrees.length > 0 && <section className="plan-copies"><h4 className="plan-h">工作副本 <small>每轮结束自动合并</small></h4><Worktrees g={g} /></section>}</>;

  if (inspector === 'sections') {
    const parts: { id: string; label: string; aux?: string; node: React.ReactNode }[] = [
      ...(drawer && waiting ? [{ id: 'todo', label: '待处理', aux: String(waiting), node: <DrawerList g={g} /> }] : []),
      { id: 'tasks', label: '任务与目标', aux: g.tasks.length ? `${done}/${g.tasks.length}` : undefined, node: <Plan g={g} /> },
      { id: 'docs', label: '资料', aux: docsTotal ? String(docsTotal) : undefined, node: <DocsPane g={g} /> },
      { id: 'members', label: '成员', aux: String(g.members.length), node: <Members g={g} messages={messages} /> },
      ...(hasBranchDirs ? [{ id: 'branches', label: '本群分支', node: <GroupBranches g={g} bare /> }] : []),
      ...(g.worktrees.length ? [{ id: 'copies', label: '工作副本', aux: '自动合并', node: <Worktrees g={g} /> }] : []),
    ];
    return (
      <aside className={`inspector sections ${open ? 'open' : ''}`}>
        <button className="icon-btn insp-close narrow-only" title="关闭" onClick={() => actions.toggleInspector(false)}><Icon name="x" /></button>
        {parts.map(p => (
          <details key={p.id} className="insp-sec" open>
            <summary><Icon name="right" />{p.label}{p.aux && <span className="aux">{p.aux}</span>}</summary>
            <div className="insp-body">{p.node}</div>
          </details>
        ))}
      </aside>
    );
  }
  return (
    <aside className={`inspector tabs ${open ? 'open' : ''}`}>
      <nav className="insp-tabs" role="tablist">
        <button className="icon-btn insp-close narrow-only" title="关闭" onClick={() => actions.toggleInspector(false)}><Icon name="x" /></button>
        {tabs.map(t => (
          <button key={t.id} role="tab" aria-selected={current === t.id} className={`${current === t.id ? 'on' : ''} ${t.hot ? 'hot' : ''}`} onClick={() => onTab(t.id)}>
            {t.label}{t.count && <span className="cnt">{t.count}</span>}
          </button>
        ))}
      </nav>
      <div className={`insp-pane pane-${current}`}>{body(current)}</div>
    </aside>
  );
}

// ---- tasks, with the goal they serve and what has been decided ----

// One place for "what are we doing": the goal on top (it says what the tasks
// are for), the tasks, then the decisions made along the way.
function Plan({ g }: { g: Group }) {
  return (
    <div className="plan-pane">
      {g.collabFlow && <section className="plan-phase"><h4 className="plan-h">阶段 <small>每个阶段在人确认资料后结束</small></h4><PhaseSection g={g} /></section>}
      <section className="plan-goal"><GoalSection g={g} part="goal" /></section>
      <section className="plan-tasks"><h4 className="plan-h">任务</h4><TaskBoard g={g} /></section>
      <section className="plan-decisions"><h4 className="plan-h">已定的事 <small>新加入或重新开始的 AI 会看到</small></h4><GoalSection g={g} part="decisions" /></section>
    </div>
  );
}

// ---- tasks ----

const TASK_TEXT: Record<Task['status'], string> = { todo: '待办', doing: '进行中', blocked: '卡住了', done: '完成' };
const LANES: Task['status'][] = ['blocked', 'doing', 'todo', 'done'];

function TaskBoard({ g }: { g: Group }) {
  const { tasks: style } = useLayout();
  const owner = g.members.find(m => m.id === g.ownerId);
  if (!g.tasks.length) return <div className="empty-note">群主拆解需求后，任务会出现在这里</div>;
  const done = g.tasks.filter(t => t.status === 'done').length;
  const counts = LANES.map(s => [s, g.tasks.filter(t => t.status === s).length] as const);
  return (
    <div className={`task-board tasks-${style}`}>
      <div className="task-sum">
        <span>{counts.filter(([, n]) => n).map(([s, n]) => `${n} ${TASK_TEXT[s]}`).join(' · ')}</span>
        <small>{owner ? `${owner.name} 维护` : '群主维护'}</small>
      </div>
      {style === 'lanes' ? LANES.map(s => {
        const list = g.tasks.filter(t => t.status === s);
        if (!list.length) return null;
        return (
          <section key={s} className={`lane ${s}`}>
            <h5 className="lane-h"><i />{TASK_TEXT[s]}<span className="cnt">{list.length}</span></h5>
            {list.map(t => <TaskCard key={t.id} t={t} g={g} />)}
          </section>
        );
      }) : <>
        <div className="progress" title={`${done} / ${g.tasks.length} 完成`}>
          {g.tasks.map(t => <i key={t.id} className={t.status} />)}
        </div>
        <ul className="task-list">{g.tasks.map(t => <li key={t.id}><TaskCard t={t} g={g} /></li>)}</ul>
      </>}
    </div>
  );
}

function TaskCard({ t, g }: { t: Task; g: Group }) {
  const [open, setOpen] = useState(false);
  const who = g.members.find(m => m.id === t.assigneeId);
  const waiting = who && (g.approvals ?? []).find(a => a.memberId === who.id);
  return (
    <div className={`task ${t.status}`}>
      <span className="t-ico">{t.status === 'done' && <Icon name="check" />}</span>
      <div className="t-body">
        <button className="t-title" aria-expanded={t.detail ? open : undefined} disabled={!t.detail} title={t.detail ? '点击看说明' : undefined} onClick={() => setOpen(!open)}>
          <span className="t-id">#{t.id}</span>{t.title}
        </button>
        <div className="t-who">
          {t.status === 'blocked' && waiting ? `等你批准 ${waiting.detail.split('\n')[0]!.slice(0, 40)}` : <>{TASK_TEXT[t.status]} · {who?.name ?? '未指定'}</>}
          {t.mode === 'read' && ' · 只读'}{g.collabFlow && t.phase > 0 && ` · 阶段 ${t.phase}`}{t.note && <> · {t.note}</>}
        </div>
        {(t.files ?? []).length > 0 && <div className="t-files" title="这个任务负责的文件或目录">{t.files.join('、')}</div>}
        {open && t.detail && <div className="t-detail">{t.detail}</div>}
      </div>
      {who && <Avatar m={who} size="sm" />}
    </div>
  );
}

// ---- members ----

function Members({ g, messages }: { g: Group; messages: Message[] | undefined }) {
  const me = useStore(s => s.me)!;
  const users = useStore(s => s.users);
  useStore(s => s.catalog);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const isOwner = me.role === 'owner';
  const [saving, setSaving] = useState<Member | null>(null);
  const [editingDirs, setEditingDirs] = useState<Member | null>(null);
  const [editingHuman, setEditingHuman] = useState<Member | null>(null);
  // Load catalog for my own online remote nodes present in this group so their
  // remote-only models show effort controls in the member list.
  const myRemoteNodeIds = [...new Set(
    g.members
      .filter(m => m.kind === 'agent' && m.nodeId && m.node?.online && m.agentOwnerId === me.id)
      .map(m => m.nodeId!),
  )].join(',');
  useEffect(() => {
    if (!myRemoteNodeIds) return;
    for (const nid of myRemoteNodeIds.split(',')) {
      if (!(nid in nodeCatalogs)) void actions.loadNodeCatalog(nid);
    }
  }, [myRemoteNodeIds, nodeCatalogs]);
  const online = new Set(users.filter(u => u.online).map(u => u.id));
  const humans = g.members.filter(m => m.kind === 'human').length;
  const agents = g.members.filter(m => m.kind === 'agent');
  const owner = g.members.find(m => m.id === g.ownerId);
  const sole = !owner && agents.length === 1 && humans <= 1 ? agents[0]! : null;
  const canManage = canManageGroup(g, me);
  const canClear = canManage || g.ownerBy === me.id;
  const ownerApi = (method: 'POST' | 'DELETE', body?: object) =>
    api<{ group: Group }>(method, `/api/groups/${g.id}/owner`, body)
      .then(r => actions.onEvent({ type: 'group.upserted', group: r.group }))
      .catch(e => alert((e as Error).message));
  const ownerAct = (m: Member) => {
    if (m.id === g.ownerId) {
      return canClear ? <button className="m-act" onClick={() => confirm(`取消 ${m.name} 的群主？${agents.length === 1 && humans <= 1 ? '单 AI 群仍会自动回复。' : '之后只有被 @ 的 AI 会回复。'}`) && ownerApi('DELETE')}>撤销群主</button> : null;
    }
    // Someone else's AI becomes owner only with its owner's say (the server checks too).
    const theirs = !!m.agentOwnerId && m.agentOwnerId !== me.id;
    const why = owner ? `已经有群主 ${owner.name}，先撤销再设置` : theirs ? `${m.name} 属于别人，只有它的主人能把它设为群主` : '';
    return <button className="m-act" disabled={!!why} title={why || `让 ${m.name} 统筹本群`} onClick={() => ownerApi('POST', { memberId: m.id })}>设为群主</button>;
  };
  const removeAgent = (m: Member) => {
    if (!confirm(`确定把 ${m.name} 移出本群吗？未合并的工作副本分支会保留。`)) return;
    api<{ group: Group }>('DELETE', `/api/groups/${g.id}/members/${m.id}`)
      .then(r => actions.onEvent({ type: 'group.upserted', group: r.group }))
      .catch(e => alert((e as Error).message));
  };
  return (
    <>
      <ul className="members">
        {g.members.map(m => {
          const st = memberStatus(m, g);
          const live = m.kind === 'agent' && m.state === 'busy' ? liveStep(working(messages, m.id), (g.approvals ?? []).find(a => a.memberId === m.id)) : null;
          const canEditEffort = m.kind === 'agent' && (isOwner || m.agentOwnerId === me.id);
          const canEditDirs = m.kind === 'agent' && (m.nodeId ? m.agentOwnerId === me.id : isOwner);
          const canEditHuman = m.kind === 'human' && (m.userId === me.id || canManage);
          const canRemove = m.kind === 'agent' && m.state !== 'busy' && (canManage || m.agentOwnerId === me.id || (g.ownerBy === me.id && m.id === g.ownerId) || m.def?.addedBy === me.id);
          const dirs = m.dirs ?? [];
          const desc = memberDescription(m);
          return (
            <li key={m.id} className={`member ${m.kind}`}>
              <Avatar m={m} owner={m.id === g.ownerId} online={m.kind === 'human' ? !!m.userId && online.has(m.userId) : undefined} />
              <div className="m-info">
                <div className="m-name">
                  <b>{m.name}{m.userId === me.id && '（你）'}</b>
                  {m.id === g.ownerId && <span className="tag owner">群主</span>}
                  {m.def?.access === 'read' && <span className="tag">只读</span>}
                  {m.def?.scope === 'group' && <span className="tag temp" title="群主创建的成员，只在本群；保存后成为 AI 成员库里的定义文件">未保存</span>}
                  {m.def?.scope === 'group' && (m.nodeId ? m.agentOwnerId === me.id : isOwner) && <button className="link-btn" onClick={() => setSaving(m)}>保存…</button>}
                </div>
                {m.duty && <div className="m-duty" title={`本群职责（群主写下）：${m.duty}`}>{m.duty}</div>}
                {desc && desc !== m.duty && <div className="m-desc" title={`${m.kind === 'human' ? '本群职能说明' : '本群专长说明'}：${desc}`}>{desc}</div>}
                {m.kind === 'agent' ? (
                  <>
                    <div className="m-sub">
                      {modelLine(m).split(' · ')[0]}
                      {m.node && <span title={`在 ${m.node.name} 上运行，改那台电脑上的目录`}>{' · '}{m.node.name}</span>}
                      {hasEfforts(m) && <>{' · '}
                        {canEditEffort
                          ? <select className="eff" aria-label="effort" value={m.effort ?? ''} onChange={e => setEffort(g.id, m.id, e.target.value)}>
                              {modelOf(m)!.efforts.map(e => <option key={e}>{e}</option>)}
                            </select>
                          : m.effort}</>}
                      {' · '}<span className={st.cls}>{st.text}</span>
                      {' · '}<button className="link-btn" title="它每一轮做了什么" onClick={() => actions.showSide({ kind: 'member', id: m.id })}>记录</button>
                    </div>
                    <div className="m-dirs">
                      {dirs.length > 0 ? dirs.map(d => {
                        const badge = d.access === 'read' ? '只读参考'
                          : d.mode === 'worktree' ? 'worktree'
                          : d.mode === 'branch' ? '本群分支'
                          : '直接';
                        return (
                          <span key={d.path} className={`dir-chip ${d.access === 'read' ? 'ref' : d.mode}`} title={`${d.path}\n${d.access === 'read' ? '只读参考目录' : d.mode === 'direct' ? '直接修改主目录' : d.mode === 'worktree' ? '独立 worktree（每轮合回主目录）' : `本群分支：${d.branch}`}`}>
                            <Icon name={d.access === 'read' ? 'eye' : 'folder'} />{repoName(d.path)}<em>{badge}</em>
                          </span>
                        );
                      }) : <span className="muted small">未绑目录</span>}
                      {canEditEffort && (
                        <button className="link-btn" title={`编辑 ${m.name} 的专长说明${canEditDirs ? '、目录与个人防护' : ''}`} onClick={() => setEditingDirs(m)}>设置</button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="m-sub">
                    {users.find(u => u.id === m.userId)?.disabled ? '已停用' : m.userId && online.has(m.userId) ? '在线' : '离线'}
                    {canEditHuman && (
                      <>{' · '}<button className="link-btn" title={`修改 ${m.name} 的群内昵称和本群职能说明`} onClick={() => setEditingHuman(m)}>设置</button></>
                    )}
                  </div>
                )}
                {live && <div className={`m-live ${live.startsWith('等待批准') ? 'waiting' : ''}`} title={live}>{live}</div>}
                {m.kind === 'agent' && <ContextLine g={g} m={m} canEdit={canEditEffort} />}
              </div>
              <span className="m-acts">
                {m.state === 'busy'
                  ? <button className="m-act stop" onClick={() => stopAgent(g.id, m.id)}>停止</button>
                  : m.kind === 'agent' && ownerAct(m)}
                {canRemove && <button className="m-act danger" title={`把 ${m.name} 移出本群`} onClick={() => removeAgent(m)}>移出</button>}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="note">
        {owner
          ? humans >= 2
            ? g.listen ? `群主 ${owner.name} 会旁听人类对话，需要时参与。` : `旁听已关：人类之间没有 @ 的消息不叫群主 ${owner.name}。`
            : `没有 @ 任何人的消息交给群主 ${owner.name} 统筹分派。`
          : sole
            ? `单 AI 自动回复：没有 @ 任何人的消息直接发给 ${sole.name}。`
            : '本群没有群主：只有被 @ 的 AI 会回复。可随时把一个 AI 设为群主。'}
        {' '}每个 AI 仅读写自己绑定的目录，默认直接修改；危险命令交由各自的主人审批。
      </p>
      {saving && <SaveMemberModal g={g} m={saving} onClose={() => setSaving(null)} />}
      {editingDirs && <MemberSettingsModal key={`${g.id}:${editingDirs.id}`} g={g} m={editingDirs} onClose={() => setEditingDirs(null)} />}
      {editingHuman && <HumanSettingsModal key={`${g.id}:${editingHuman.id}`} g={g} m={editingHuman} onClose={() => setEditingHuman(null)} />}
    </>
  );
}

// Edit one human member's per-group display name (nickname) and per-group role/specialty description.
function HumanSettingsModal({ g, m, onClose }: { g: Group; m: Member; onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const users = useStore(s => s.users);
  const liveMember = g.members.find(x => x.id === m.id);
  const liveM = liveMember ?? m;
  const isSelf = liveM.userId === me.id;
  const accountUser = users.find(u => u.id === liveM.userId);
  const accountName = accountUser?.name ?? (isSelf ? me.name : '');
  const accountDefaultDesc = cleanOneLineDesc(liveM.userDescription ?? accountUser?.description ?? '');
  const [nick, setNick] = useState(m.name);
  const [customDesc, setCustomDesc] = useState<string | null>(() => m.description ?? null);

  useEffect(() => {
    if (!liveMember) onClose();
  }, [liveMember, onClose]);

  const shownDesc = customDesc !== null ? customDesc : accountDefaultDesc;
  const normShownDesc = cleanOneLineDesc(shownDesc);
  const trimmedNick = nick.trim();
  const nickErr = !trimmedNick ? '群内昵称不能为空'
    : !NAME_RULE.test(trimmedNick) ? '名称 1–32 个字符，不能包含空格或 @'
    : isReservedName(trimmedNick) ? '「all」和「所有人」用于 @所有人，不能作为名字'
    : g.members.some(x => x.id !== liveM.id && x.name === trimmedNick) ? `群里已经有叫「${trimmedNick}」的成员`
    : '';

  const { busy, error, run } = useSubmit(async () => {
    if (nickErr) throw new Error(nickErr);
    const cleaned = customDesc === null ? null : cleanOneLineDesc(customDesc);
    const nextDesc = cleaned === null
      ? null
      : accountDefaultDesc
        ? (cleaned === accountDefaultDesc ? null : cleaned)
        : (cleaned || null);
    const nameChanged = trimmedNick !== liveM.name;
    const descChanged = nextDesc !== (liveM.description ?? null);
    const patch: Record<string, unknown> = {
      ...(nameChanged ? { name: trimmedNick } : {}),
      ...(descChanged ? { description: nextDesc } : {}),
    };
    if (!Object.keys(patch).length) {
      onClose();
      return;
    }
    const r = await api<{ group: Group }>('PATCH', `/api/groups/${g.id}/members/${liveM.id}`, patch);
    actions.onEvent({ type: 'group.upserted', group: r.group });
    onClose();
  });

  if (!liveMember) return null;

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && !busy && !nickErr) {
      e.preventDefault();
      void run();
    }
  };

  return (
    <Modal title={`${liveM.name} · 群内资料`} size="md" onClose={onClose}
      sub="仅在当前群聊生效，不影响登录账号名与账号默认职能；群主和所有 AI 下一轮即可据此准确识别和 @ 对应角色。">
      <div className="field">
        <div className="field-label">
          <span>群内昵称</span>
          {accountName && trimmedNick !== accountName ? (
            <button type="button" className="link-btn" onClick={() => setNick(accountName)}>恢复账号名（{accountName}）</button>
          ) : (
            <span className="opt">例如：策划A、服务端-胖虫（改名会通知本群）</span>
          )}
        </div>
        <input type="text" maxLength={32} value={nick} placeholder={accountName || liveM.name}
          onChange={e => setNick(e.target.value)} onKeyDown={onInputKeyDown} />
        {nickErr && <small className="error">{nickErr}</small>}
      </div>
      <div className="field">
        <div className="field-label">
          <span>本群职能说明（群主据此分辨谁负责什么）</span>
          {accountDefaultDesc && normShownDesc !== accountDefaultDesc ? (
            <button type="button" className="link-btn" onClick={() => setCustomDesc(null)}>恢复账号默认</button>
          ) : !accountDefaultDesc && normShownDesc ? (
            <button type="button" className="link-btn" onClick={() => setCustomDesc(null)}>清空</button>
          ) : (
            <span className="opt">{accountDefaultDesc ? `当前跟随账号默认：${accountDefaultDesc}` : '选填，仅本群生效'}</span>
          )}
        </div>
        <input type="text" maxLength={200} value={shownDesc}
          placeholder={accountDefaultDesc || '例如：游戏策划，负责需求确认与配置表'}
          onChange={e => setCustomDesc(e.target.value)} onKeyDown={onInputKeyDown} />
        <div className="role-chips" style={{ marginTop: 7 }}>
          {ROLE_DESC_PRESETS.map(p => (
            <button key={p} type="button" className={`chip-btn ${normShownDesc === p ? 'primary-chip' : ''}`}
              onClick={() => setCustomDesc(p)}>{p}</button>
          ))}
        </div>
      </div>
      {isSelf && (
        <div className="muted small" style={{ marginBottom: 8 }}>
          想在所有群里都自动带上你的职能？
          <button type="button" className="link-btn" onClick={() => { onClose(); actions.openModal('account'); }}>去修改我的账号默认职能…</button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      <div className="modal-foot">
        <button type="button" className="btn ghost" onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={busy || !!nickErr} onClick={run}>保存</button>
      </div>
    </Modal>
  );
}

// Edit one AI member's per-group specialty description, bound directories, write mode, and personal guardrails.
function MemberSettingsModal({ g, m, onClose }: { g: Group; m: Member; onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const hubRecentDirs = useStore(s => s.recentDirs);
  const liveMember = g.members.find(x => x.id === m.id);
  const liveM = liveMember ?? m;
  const isBusy = liveM.state === 'busy';
  const canEditDirs = liveM.nodeId ? liveM.agentOwnerId === me.id : me.role === 'owner';
  const [nodeRecentDirs, setNodeRecentDirs] = useState<RecentDir[]>([]);
  const [allowFor, setAllowFor] = useState<string | undefined>(undefined);
  const roleDefaultDesc = liveM.def?.description ?? '';
  const initialCustomDesc = m.description ?? null;
  const [customDesc, setCustomDesc] = useState<string | null>(() => initialCustomDesc);
  const [dirs, setDirs] = useState<DirDraft[]>(() => toDirDrafts(m.dirs ?? []));
  const initialGuard: GuardrailDraft = {
    ceiling: m.ceiling ?? null,
    shareDiff: m.shareDiff ?? !m.nodeId,
    budget: String(m.groupBudgetUsd ?? 0),
  };
  const [guard, setGuard] = useState<GuardrailDraft>(() => initialGuard);
  const ownerMember = g.members.find(x => x.id === g.ownerId && x.id !== m.id);
  const ownerDirs = ownerMember && (ownerMember.nodeId ?? null) === (m.nodeId ?? null) ? (ownerMember.dirs ?? []) : [];
  const groupDirs = g.members.flatMap(x => (x.kind === 'agent' && (x.nodeId ?? null) === (m.nodeId ?? null) ? (x.dirs ?? []).map(d => d.path) : []));
  const recentList = m.nodeId ? nodeRecentDirs : hubRecentDirs;
  const quickDirs = [...new Set([...groupDirs, ...recentList.map(r => r.path)])];

  useEffect(() => {
    if (!liveMember) onClose();
  }, [liveMember, onClose]);

  useEffect(() => {
    if (!canEditDirs) return;
    if (!m.nodeId) {
      void actions.loadRecentDirs();
      return;
    }
    api<{ dirs: RecentDir[] }>('GET', `/api/recent-dirs?nodeId=${encodeURIComponent(m.nodeId)}`)
      .then(r => setNodeRecentDirs(r.dirs)).catch(() => {});
    if (desktop) {
      desktop.node.status().then(st => {
        if (st?.paired && st.nodeId === m.nodeId) setAllowFor(m.nodeId!);
      }).catch(() => {});
    }
  }, [m.nodeId, canEditDirs]);

  const initialDirs = serializeDirDrafts(toDirDrafts(m.dirs ?? []));
  const shownDesc = customDesc !== null ? customDesc : cleanOneLineDesc(roleDefaultDesc);
  const normShownDesc = cleanOneLineDesc(shownDesc);
  const normRoleDefault = cleanOneLineDesc(roleDefaultDesc);
  const { busy, error, run } = useSubmit(async () => {
    const cleaned = customDesc === null ? null : cleanOneLineDesc(customDesc);
    const nextDesc = cleaned === null
      ? null
      : liveM.def
        ? (cleaned === normRoleDefault ? null : cleaned)
        : (cleaned || null);
    const descChanged = nextDesc !== initialCustomDesc;
    const nextDirs = serializeDirDrafts(dirs);
    const dirsChanged = canEditDirs && !isBusy && JSON.stringify(nextDirs) !== JSON.stringify(initialDirs);
    const nextBudget = Math.max(0, Number(guard.budget) || 0);
    const initBudget = Math.max(0, Number(initialGuard.budget) || 0);
    const patch: Record<string, unknown> = {
      ...(descChanged ? { description: nextDesc } : {}),
      ...(dirsChanged ? { dirs: nextDirs } : {}),
      ...(canEditDirs && guard.ceiling !== initialGuard.ceiling ? { ceiling: guard.ceiling } : {}),
      ...(canEditDirs && guard.shareDiff !== initialGuard.shareDiff ? { shareDiff: guard.shareDiff } : {}),
      ...(canEditDirs && nextBudget !== initBudget ? { groupBudgetUsd: nextBudget } : {}),
    };
    if (!Object.keys(patch).length) {
      onClose();
      return;
    }
    const r = await api<{ group: Group }>('PATCH', `/api/groups/${g.id}/members/${m.id}`, patch);
    actions.onEvent({ type: 'group.upserted', group: r.group });
    if (dirsChanged && !m.nodeId) void actions.loadRecentDirs();
    onClose();
  });

  if (!liveMember) return null;

  return (
    <Modal title={`${liveM.name} 设置`} size="md" onClose={onClose}
      sub={!canEditDirs
        ? '可调整它在本群的专长说明（立即对下一轮生效）；目录与个人防护仅限该 AI 所属电脑的主人修改。'
        : liveM.node
          ? `改动立即对下一轮生效；目录将在「${liveM.node.name}」上校验，必须是该电脑已放行的路径。`
          : '改动立即对下一轮对话生效；支持调整本群专长说明、绑定目录与本群个人防护。'}>
      <div className="field">
        <div className="field-label">
          <span>本群专长说明（群主据此分派任务）</span>
          {liveM.def && normShownDesc !== normRoleDefault ? (
            <button type="button" className="link-btn" onClick={() => setCustomDesc(null)}>恢复角色默认</button>
          ) : !liveM.def && normShownDesc ? (
            <button type="button" className="link-btn" onClick={() => setCustomDesc(null)}>清空</button>
          ) : (
            <span className="opt">仅本群生效，不改原角色文件</span>
          )}
        </div>
        <input type="text" maxLength={500} value={shownDesc}
          placeholder={liveM.def ? (roleDefaultDesc || '写明它在这个群负责什么') : '写明它在这个群负责什么（如：负责拉取客户端 git 与策划配置表），群主据此派活'}
          onChange={e => setCustomDesc(e.target.value)} />
      </div>
      {canEditDirs && (
        <>
          <div className="field">
            <label className="field-label"><span>工作目录与只读参考目录</span>{isBusy && <span className="opt">AI 正在工作中，本轮结束后可改目录</span>}</label>
            {isBusy ? (
              <div className="muted small">当前目录：{(liveM.dirs ?? []).length ? (liveM.dirs ?? []).map(d => d.path).join('、') : '未绑目录'}</div>
            ) : (
              <DirListEditor dirs={dirs} onChange={setDirs} quickDirs={quickDirs}
                ownerDirs={ownerDirs} nodeId={m.nodeId} allowFor={allowFor}
                allowMode={liveM.def?.access !== 'read'}
                hint="默认「直接修改」：改动直接落在真实目录，不锁其他群聊；需要隔离时可选 worktree 或本群分支。" />
            )}
          </div>
          <GuardrailsEditor value={guard} onChange={setGuard} allowUnsetCeiling={!m.nodeId} isRemoteNode={!!m.nodeId}
            onNodeDefaults={m.nodeId ? () => { onClose(); actions.openModal('computers'); } : undefined} />
        </>
      )}
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button type="button" className="btn ghost" onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={busy} onClick={run}>保存</button></div>
    </Modal>
  );
}

const FILE_ID = /^[\p{L}\p{N}_.-]{1,64}$/u;

// A member the owner created lives only in its group until saved to a file.
function SaveMemberModal({ g, m, onClose }: { g: Group; m: Member; onClose: () => void }) {
  const [lib, setLib] = useState<DefLibrary | null>(null);
  const [loc, setLoc] = useState(0);
  const [fileId, setFileId] = useState(FILE_ID.test(m.name) ? m.name : '');
  const [group, setGroup] = useState('');
  useEffect(() => {
    const q = m.nodeId ? `groupId=${encodeURIComponent(g.id)}&nodeId=${encodeURIComponent(m.nodeId)}` : `groupId=${encodeURIComponent(g.id)}`;
    api<DefLibrary>('GET', `/api/defs?${q}`)
      .then(l => setLib({
        ...l,
        locations: l.locations.filter(x => (m.nodeId ? x.scope === 'personal' : (x.scope === 'project' || x.scope === 'global'))),
      }))
      .catch(() => setLib({ agents: [], skills: [], locations: [] }));
  }, [g.id, m.nodeId]);
  const groupSuggestions = collectDefGroups((lib?.agents ?? []).filter(a => !a.shadowedBy));
  const { busy, error, run } = useSubmit(async () => {
    const l = lib!.locations[loc]!;
    const cleanGroup = normalizeDefGroup(group);
    const body = { scope: l.scope, dir: l.dir, fileId: fileId.trim(), ...(cleanGroup ? { group: cleanGroup } : {}) };
    const url = `/api/groups/${g.id}/members/${m.id}/save`;
    try {
      await api('POST', url, body);
    } catch (e) {
      if (!String((e as Error).message).includes('已经有') || !confirm(`${(e as Error).message}，覆盖？`)) throw e;
      await api('POST', url, { ...body, overwrite: true });
    }
    onClose();
  });
  const label = (l: DefLibrary['locations'][number]) => (
    l.scope === 'project'
      ? `项目 · ${l.dir?.split(/[\\/]/).filter(Boolean).pop()}`
      : l.scope === 'personal' && l.nodeName
        ? `本机节点 · ${l.nodeName}`
        : DEF_SCOPE_LABEL[l.scope]
  );
  return (
    <Modal title={`保存 ${m.name}`} sub="写成 AI 成员库里的一个定义文件。保存后它按文件里的设定工作，之后可以在 AI 成员库里修改指令和模型。" onClose={onClose}>
      <div className="def-sub field-gap">
        {m.def?.modelId}{m.effort ? ` · ${m.effort}` : ''}{m.def?.access === 'read' ? ' · 只读' : ''}{memberDescription(m) && <> · {memberDescription(m)}</>}
      </div>
      {!lib ? <div className="muted small">读取中…</div> : !lib.locations.length ? (
        <div className="warn-box">
          {lib.nodeOffline || m.nodeId
            ? `「${m.node?.name ?? '该电脑节点'}」当前离线，请先让该电脑上线后再保存到其角色库。`
            : '当前没有可保存的目标目录。'}
        </div>
      ) : <>
        <div className="field"><label>保存到</label>
          <select className="loc-select" value={loc} onChange={e => setLoc(Number(e.target.value))}>
            {lib.locations.map((l, i) => <option key={l.path} value={i}>{label(l)} — {l.path}</option>)}
          </select>
          <small className="muted">
            {m.nodeId ? '保存在你自己的电脑节点（~/.agentchat/agents），之后可在 AI 成员库里修改和复用' : '项目目录里的文件可以提交到 git，和同事共用'}
          </small></div>
        <div className="field"><label>文件名（不含 .md）</label>
          <input value={fileId} placeholder="例如 perf-tester" maxLength={64} onChange={e => setFileId(e.target.value)} /></div>
        <div className="field"><label>归属分组（可选）</label>
          <input value={group} placeholder="例如 通用、游戏开发、产品设计（留空为未分组）" maxLength={DEF_GROUP_MAX} onChange={e => setGroup(e.target.value)} />
          <div className="lib-grp-chips">
            {groupSuggestions.map(gName => (
              <button key={gName} type="button" className={`lib-pill sm ${group.trim() === gName ? 'on' : ''}`} onClick={() => setGroup(gName)}>{gName}</button>
            ))}
            {group && <button type="button" className="lib-pill sm" onClick={() => setGroup('')}>{UNGROUPED_DEF_LABEL}</button>}
          </div>
        </div>
      </>}
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !lib?.locations.length || !FILE_ID.test(fileId.trim())} onClick={run}>保存</button></div>
    </Modal>
  );
}

// ---- the group's own branch, in each person's main checkout ----

// Shown in collaboration groups whose AIs work on a group branch. Only the
// person whose AI it is may switch their main checkout or merge there.
function GroupBranches({ g, bare }: { g: Group; bare?: boolean }) {
  const me = useStore(s => s.me)!;
  const [list, setList] = useState<GroupBranch[] | null>(null);
  const [into, setInto] = useState<Record<string, string>>({});
  const [remotePick, setRemotePick] = useState<Record<string, string>>({});
  const [prUrls, setPrUrls] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const curGroup = useRef(g.id);
  curGroup.current = g.id;
  const key = [
    ...g.worktrees.map(w => `wt:${w.memberId}:${w.lastMergeSha ?? ''}`),
    ...g.members.flatMap(m => (m.dirs ?? []).filter(d => d.mode === 'branch').map(d => `br:${m.id}:${d.path}:${d.branch}`)),
  ].join('|');
  useEffect(() => {
    setList(null); setBusy(''); setPrUrls({}); setNotes({}); setRemotePick({});
  }, [g.id]);
  useEffect(() => {
    const gid = g.id;
    api<{ branches: GroupBranch[] }>('GET', `/api/groups/${gid}/branches`)
      .then(r => { if (curGroup.current === gid) setList(r.branches); })
      .catch(() => { if (curGroup.current === gid) setList([]); });
  }, [g.id, key]);
  if (!list?.length) return null;
  const allDone = g.tasks.length > 0 && g.tasks.every(t => t.status === 'done');
  const clearFeedback = (k: string) => {
    setPrUrls(prev => { if (!(k in prev)) return prev; const { [k]: _x, ...rest } = prev; return rest; });
    setNotes(prev => { if (!(k in prev)) return prev; const { [k]: _x, ...rest } = prev; return rest; });
  };
  const act = async (b: GroupBranch, op: 'checkout' | 'merge' | 'push') => {
    const gid = g.id;
    const k = b.memberId + b.repo;
    const target = into[k] ?? b.into;
    const remote = remotePick[k] && b.remotes?.includes(remotePick[k]!) ? remotePick[k]! : (b.remotes?.[0] ?? 'origin');
    const ask = op === 'checkout'
      ? `把 ${repoName(b.repo)} 的主目录从 ${b.current ?? '当前位置'} 切到 ${b.branch}？\n之后每轮合并会直接更新你主目录里的文件。`
      : op === 'push'
        ? `把本群分支 ${b.branch} 推送到 ${repoName(b.repo)} 的远程 ${remote}？`
        : `把本群分支 ${b.branch} 合并到 ${repoName(b.repo)} 的 ${target}？\n有冲突就不合并，什么都不改。`;
    if (!confirm(ask)) return;
    setBusy(`${op}:${k}`);
    try {
      const r = await api<{ result: BranchOpResult; branches: GroupBranch[] }>('POST', `/api/groups/${gid}/branches/${op}`, {
        memberId: b.memberId, repo: b.repo,
        ...(op === 'merge' ? { into: target } : {}),
        ...(op === 'push' ? { remote, ...(target ? { into: target } : {}) } : {}),
      });
      if (curGroup.current !== gid) return;
      setList(r.branches);
      if (op === 'push' && r.result.ok) {
        if (r.result.prUrl && /^https?:\/\/[^\s()<>[\]"'`\\]+$/.test(r.result.prUrl)) {
          setPrUrls(prev => ({ ...prev, [k]: r.result.prUrl! }));
          setNotes(prev => { const { [k]: _x, ...rest } = prev; return rest; });
        } else {
          setPrUrls(prev => { const { [k]: _x, ...rest } = prev; return rest; });
          setNotes(prev => ({ ...prev, [k]: r.result.note }));
        }
      }
      if (!r.result.ok) alert(r.result.note + (r.result.conflictFiles?.length ? `\n${r.result.conflictFiles.join('\n')}` : ''));
    } catch (e) {
      if (curGroup.current === gid) alert((e as Error).message);
    } finally {
      if (curGroup.current === gid) setBusy('');
    }
  };
  const ul = (
      <ul className="worktrees">
        {list.map(b => {
          const m = g.members.find(x => x.id === b.memberId);
          const mine = m?.agentOwnerId === me.id || (me.role === 'owner' && !m?.agentOwnerId && !m?.nodeId);
          const k = b.memberId + b.repo;
          const target = into[k] ?? b.into;
          const remotes = b.remotes ?? [];
          const remote = remotePick[k] && remotes.includes(remotePick[k]!) ? remotePick[k]! : remotes[0];
          const on = b.current === b.branch;
          const why = !b.online ? '那台电脑不在线' : !b.exists ? '还没有改动' : '';
          const pr = prUrls[k];
          const note = notes[k];
          return (
            <li key={k} className="wt gb" title={b.repo}>
              <div className="wt-top">{m && <Avatar m={m} size="sm" />}<b>{repoName(b.repo)}</b>
                <span className="wt-st">{!b.online ? '不在线' : on ? '主目录在这个分支' : b.current ? `主目录在 ${b.current}` : ''}</span></div>
              <div className="wt-br"><Icon name="branch" />{b.branch}
                {b.exists && target && <small>{b.ahead ? ` · 比 ${target} 多 ${b.ahead} 个提交` : ` · 已全部在 ${target} 里`}{b.behind ? `，落后 ${b.behind} 个` : ''}</small>}</div>
              {b.dirty > 0 && <div className="wt-note pending">主目录有 {b.dirty} 个文件改了还没提交，先提交或收起才能切换</div>}
              {mine ? (
                <div className="gb-acts">
                  {!on && <button className="btn sm" disabled={!!why || !!busy || b.dirty > 0} title={why || `在主目录 git checkout ${b.branch}`} onClick={() => act(b, 'checkout')}>在主目录切到这个分支</button>}
                  {remote && (remotes.length > 1 ? (
                    <span className="gb-merge">
                      <button className="btn sm" disabled={!!why || !!busy} title={why || `git push -u ${remote} ${b.branch}`} onClick={() => act(b, 'push')}>{busy === `push:${k}` ? '推送中…' : '推送到'}</button>
                      <select aria-label="推送到哪个远程" value={remote} disabled={!b.online || !!busy} onChange={e => { setRemotePick({ ...remotePick, [k]: e.target.value }); clearFeedback(k); }}>
                        {remotes.map(r => <option key={r}>{r}</option>)}
                      </select>
                    </span>
                  ) : (
                    <button className="btn sm" disabled={!!why || !!busy} title={why || `git push -u ${remote} ${b.branch}`} onClick={() => act(b, 'push')}>{busy === `push:${k}` ? '推送中…' : `推送到 ${remote}`}</button>
                  ))}
                  <span className="gb-merge">
                    <button className="btn sm" disabled={!!why || !!busy || !target || !b.ahead} title={why || (!b.ahead ? '没有要合并的' : '')} onClick={() => act(b, 'merge')}>{busy === `merge:${k}` ? '合并中…' : '合并到'}</button>
                    <select aria-label="合并到哪个分支" value={target} disabled={!b.online} onChange={e => { setInto({ ...into, [k]: e.target.value }); clearFeedback(k); }}>
                      {!target && <option value="">选择分支</option>}
                      {[...new Set([b.into, ...b.branches].filter(x => x && x !== b.branch))].map(x => <option key={x}>{x}</option>)}
                    </select>
                  </span>
                </div>
              ) : <div className="wt-br muted">{m?.name} 的主人可以合并或推送</div>}
              {pr && <div className="wt-br"><a href={pr} target="_blank" rel="noreferrer noopener">创建 PR / MR ↗</a></div>}
              {!pr && note && <div className="wt-br muted">{note}</div>}
            </li>
          );
        })}
      </ul>
  );
  if (bare) return ul;
  return (
    <section className="plan-copies group-branches">
      <h4 className="plan-h">本群分支 <small>{allDone ? '任务都完成了，可以合并或推送发起 PR' : '在各自电脑的主目录里'}</small></h4>
      {ul}
    </section>
  );
}

// ---- working copies ----

const WT_TEXT: Record<WorktreeInfo['state'], string> = { clean: '已同步', pending: '有未合并改动', conflict: '冲突待解决', blocked: '合并受阻' };

export const fmtBytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(0)} KB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${(b / 1024 ** 3).toFixed(2)} GB`;

function Worktrees({ g }: { g: Group }) {
  const me = useStore(s => s.me)!;
  const [usage, setUsage] = useState<WorktreeUsage[] | null>(null);
  const [busy, setBusy] = useState(false);
  // Measure again whenever the set of worktrees or their merges change.
  const key = g.worktrees.map(w => `${w.memberId}${w.repo}${w.lastMergeSha ?? ''}${w.state}`).join('|');
  useEffect(() => {
    api<{ usage: WorktreeUsage[] }>('GET', `/api/groups/${g.id}/worktrees/usage`).then(r => setUsage(r.usage)).catch(() => setUsage([]));
  }, [g.id, key]);
  const size = (w: WorktreeInfo) => usage?.find(u => u.memberId === w.memberId && u.repo === w.repo)?.bytes;
  const mayClean = (w: WorktreeInfo) => me.role === 'owner' || g.members.find(m => m.id === w.memberId)?.agentOwnerId === me.id;
  const mine = g.worktrees.filter(w => mayClean(w) && (size(w) ?? 0) > 0);
  const total = (usage ?? []).reduce((s, u) => s + (u.bytes ?? 0), 0);
  const allDone = g.tasks.length > 0 && g.tasks.every(t => t.status === 'done');
  const clean = async (memberIds?: string[]) => {
    if (!confirm('清理后这些工作副本的文件夹会删掉，空间就释放了。\n没提交的改动会先提交到 AI 自己的分支上；分支上有没合并的改动就保留分支，下一轮重新检出。')) return;
    setBusy(true);
    try {
      const r = await api<{ results: WorktreeRemoval[] }>('POST', `/api/groups/${g.id}/worktrees/clean`, memberIds ? { memberIds } : {});
      const left = r.results.filter(x => !x.removed);
      if (left.length) alert(`有 ${left.length} 个没清理：\n${[...new Set(left.map(x => x.note))].join('\n')}`);
      setUsage(null);
      api<{ usage: WorktreeUsage[] }>('GET', `/api/groups/${g.id}/worktrees/usage`).then(u => setUsage(u.usage)).catch(() => {});
    } catch (e) { alert((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <>
      <div className={`wt-bar ${allDone && total ? 'hint' : ''}`}>
        <span>{usage === null ? '正在计算占用…' : total ? `共占 ${fmtBytes(total)}` : '没有占用空间'}
          {allDone && total > 0 && <small>任务都完成了，可以清理工作副本释放空间</small>}</span>
        {mine.length > 0 && <button className="btn sm" disabled={busy} onClick={() => clean(me.role === 'owner' ? undefined : [...new Set(mine.map(w => w.memberId))])}>
          {busy ? '清理中…' : me.role === 'owner' ? '全部清理' : '清理我拉入的'}</button>}
      </div>
      <ul className="worktrees">
        {g.worktrees.map(w => {
          const m = g.members.find(x => x.id === w.memberId);
          const busy = m?.state === 'busy';
          const b = size(w);
          return (
            <li key={w.memberId + w.repo} className={`wt ${busy ? 'busy' : w.state}`} title={`${w.path}\n分支 ${w.branch}`}>
              <div className="wt-top">{m && <Avatar m={m} size="sm" />}<b>{repoName(w.repo)}</b>
                {b === null ? <small className="wt-size" title="那台电脑不在线，量不到">—</small> : b ? <small className="wt-size">{fmtBytes(b)}</small> : null}
                <span className={`wt-st ${busy ? 'busy' : w.state}`}>{busy ? '工作中' : WT_TEXT[w.state]}</span>
                {!!b && mayClean(w) && !busy && <button className="link-btn" title="删掉这个工作副本，释放空间" onClick={() => clean([w.memberId])}>清理</button>}</div>
              <div className="wt-br"><Icon name="branch" />{w.branch}</div>
              {w.note && <div className={`wt-note ${w.state}`}>{w.note}</div>}
              {w.lastMergeSha && <div className="wt-br">上次合并 {w.lastMergeSha.slice(0, 7)} · {w.lastMergeFiles} 个文件 · {ago(w.lastMergeAt!)}</div>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
