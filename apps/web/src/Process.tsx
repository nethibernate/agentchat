import { useEffect, useState } from 'react';
import type { Approval, Group, Message, ToolCall } from '@agentchat/shared';
import { api } from './api.ts';
import { plainLine } from './RichText.tsx';
import { Icon } from './Icon.tsx';

// What an AI did during a turn (its tool calls) stays out of the chat: a reply
// shows one faint line, the steps open in the side panel, and the member list
// shows what a working AI is doing right now.

type Kind = 'read' | 'edit' | 'cmd' | 'group' | 'agent' | 'other';
const KIND_LABEL: Record<Kind, string> = { read: '读', edit: '改', cmd: '命令', group: '群工具', agent: '子任务', other: '其他' };
const GROUP_LABELS = new Set(['建任务', '更新任务', '标记完成', '停止成员', '拉入成员', '创建成员', '读消息', '向人提问', '改群目标', '记下决定']);

export function stepKind(name: string): Kind {
  if (GROUP_LABELS.has(name)) return 'group';
  if (/^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/.test(name)) return 'edit';
  if (/^(Bash|PowerShell|shell|BashOutput)$/.test(name)) return 'cmd';
  if (/^(Agent|Task)$/.test(name)) return 'agent';
  if (/^(Read|Grep|Glob|LS|NotebookRead|WebFetch|WebSearch)$/.test(name)) return 'read';
  // MCP tools that only look things up (e.g. the IDE's search_text, read_file, get_*).
  if (/(^mcp__|\.)/.test(name) && /(read|search|find|get|list|query|status|problems)/i.test(name.split(/__|\./).pop() ?? '')) return 'read';
  return 'other';
}

const short = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + '…' : t);

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

// "9 步 · 读 4 · 改 2 · 命令 3 · 1 失败"
export function stepsSummary(tools: ToolCall[]): string {
  const counts = new Map<Kind, number>();
  for (const t of tools) counts.set(stepKind(t.name), (counts.get(stepKind(t.name)) ?? 0) + 1);
  const parts = (Object.keys(KIND_LABEL) as Kind[]).filter(k => counts.get(k)).map(k => `${KIND_LABEL[k]} ${counts.get(k)}`);
  const failed = tools.filter(t => t.status === 'error').length;
  return [`${tools.length} 步`, ...parts, ...(failed ? [`${failed} 失败`] : [])].join(' · ');
}

// What a working AI is doing right now, from its reply in progress.
export function liveStep(m: Message | undefined, waiting?: Approval): string | null {
  if (!m || m.status !== 'streaming') return null;
  if (waiting) return `等待批准：${waiting.tool} ${short(waiting.detail.split('\n')[0]!, 36)}`;
  const tools = m.meta.tools ?? [];
  const running = [...tools].reverse().find(t => t.status === 'running');
  if (running) return `${running.name} ${short(running.summary, 36)} · 第 ${tools.length} 步`;
  return tools.length ? `思考中 · 已 ${tools.length} 步` : '思考中';
}

// The one line under a reply.
export function StepsLine({ m, onOpen }: { m: Message; onOpen: () => void }) {
  const tools = m.meta.tools ?? [];
  if (!tools.length) return null;
  const failed = tools.some(t => t.status === 'error');
  return (
    <button className={`steps-line ${failed ? 'has-error' : ''} ${m.status === 'streaming' ? 'live' : ''}`} onClick={onOpen} title="查看这一轮的过程">
      <Icon name="wrench" /><span>{stepsSummary(tools)}</span><Icon name="right" />
    </button>
  );
}

export type ProcessView = { kind: 'reply'; id: number; back?: string } | { kind: 'member'; id: string };

const STATUS_TEXT: Record<Message['status'], string> = { streaming: '工作中', done: '完成', error: '出错' };
const APPROVAL_TEXT: Record<Approval['state'], string> = { pending: '等待批准', allowed: '已允许', denied: '已拒绝', expired: '已失效' };
const time = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

// The side panel: one reply's steps, or one member's recent turns.
export function ProcessPanel({ g, messages, view, onView, onClose }: {
  g: Group; messages: Message[]; view: ProcessView; onView: (v: ProcessView) => void; onClose: () => void;
}) {
  const [approvals, setApprovals] = useState<Approval[]>([]);
  // Approval requests are not chat messages: they come from their own list.
  useEffect(() => {
    api<{ approvals: Approval[] }>('GET', `/api/groups/${g.id}/approvals`).then(r => setApprovals(r.approvals)).catch(() => {});
  }, [g.id, (g.approvals ?? []).map(a => a.id).join(','), view.kind === 'reply' ? view.id : view.id]);

  const name = (id: string | null) => g.members.find(m => m.id === id)?.name ?? '已退出成员';
  const head = (title: string, back?: () => void) => (
    <div className="proc-head">
      {back && <button className="link-btn" onClick={back}><Icon name="left" />返回</button>}
      <h4>{title}</h4>
      <button className="icon-btn" title="关闭" onClick={onClose}><Icon name="x" /></button>
    </div>
  );

  if (view.kind === 'member') {
    const replies = messages.filter(m => m.senderId === view.id && m.kind === 'text').reverse();
    return (
      <div className="proc">
        {head(`${name(view.id)} 的工作记录`)}
        <div className="muted small proc-note">最近加载的消息里，它的每一轮回复和做过的步骤。</div>
        {!replies.length && <div className="muted small">还没有回复</div>}
        {replies.map(m => (
          <button key={m.id} className={`proc-turn ${m.status}`} onClick={() => onView({ kind: 'reply', id: m.id, back: view.id })}>
            <div className="proc-turn-top"><span>{time(m.createdAt)}</span><span className={`proc-st ${m.status}`}>{STATUS_TEXT[m.status]}</span>
              {m.meta.durationMs !== undefined && <span>{fmtDuration(m.meta.durationMs)}</span>}</div>
            <div className="proc-turn-text">{plainLine(m.body) || (m.status === 'streaming' ? '思考中…' : '（没有文字）')}</div>
            <div className="proc-turn-steps">{(m.meta.tools ?? []).length ? stepsSummary(m.meta.tools!) : '没有调用工具'}</div>
          </button>
        ))}
      </div>
    );
  }

  const m = messages.find(x => x.id === view.id);
  const back = view.back ? () => onView({ kind: 'member', id: view.back! }) : undefined;
  if (!m) return <div className="proc">{head('过程', back)}<div className="muted small">这条回复已经不在了</div></div>;
  const tools = m.meta.tools ?? [];
  // Tool calls in time order. An approval shows inside the step it held up
  // (same tool, same command or path, asked while the step ran); others stand alone.
  type Entry = { at: number; tool?: ToolCall; approval?: Approval; waited?: Approval[] };
  const mine = approvals.filter(a => a.replyId === m.id);
  const used = new Set<string>();
  const toolEntries: Entry[] = tools.map((t, i) => {
    const waited = mine.filter(a => !used.has(a.id) && a.tool === t.name && (!t.summary || a.detail.startsWith(t.summary.replace(/…$/, '')))
      && (a.createdAt ?? 0) >= (t.startedAt ?? 0) - 1000 && (!t.endedAt || (a.createdAt ?? 0) <= t.endedAt));
    for (const a of waited) used.add(a.id);
    return { at: t.startedAt ?? m.createdAt + i, tool: t, waited };
  });
  const entries: Entry[] = [
    ...toolEntries,
    ...mine.filter(a => !used.has(a.id)).map(a => ({ at: a.createdAt ?? m.createdAt, approval: a })),
  ].sort((a, b) => a.at - b.at);
  return (
    <div className="proc">
      {head(`${name(m.senderId)} · ${time(m.createdAt)}`, back)}
      <div className="proc-meta">
        <span className={`proc-st ${m.status}`}>{STATUS_TEXT[m.status]}</span>
        {tools.length > 0 && <span>{stepsSummary(tools)}</span>}
        {m.meta.durationMs !== undefined && <span>{fmtDuration(m.meta.durationMs)}</span>}
        {m.meta.costUsd !== undefined && m.meta.costUsd > 0 && <span>${m.meta.costUsd.toFixed(3)}</span>}
        {m.meta.usageText && <span>{m.meta.usageText}</span>}
      </div>
      {m.meta.error && <div className="proc-error"><Icon name="alert" />{m.meta.error}</div>}
      {!entries.length && <div className="muted small">这一轮没有调用工具。</div>}
      <ol className="steps">
        {entries.map((e, i) => e.tool ? (
          <li key={e.tool.id} className={`step ${e.tool.status}`}>
            <div className="step-top">
              <span className="step-ico">{e.tool.status === 'running' ? <span className="spin" /> : <Icon name={e.tool.status === 'ok' ? 'check' : 'x'} />}</span>
              <b>{e.tool.name}</b>
              {e.tool.endedAt && e.tool.startedAt ? <span className="step-dur">{fmtDuration(e.tool.endedAt - e.tool.startedAt)}</span>
                : e.tool.status === 'running' ? <span className="step-dur">进行中</span> : null}
            </div>
            {e.tool.summary && <div className="step-sum">{e.tool.summary}</div>}
            {e.waited?.map(a => (
              <div key={a.id} className={`step-wait ${a.state}`}><Icon name="shield" />需要批准 · {APPROVAL_TEXT[a.state]}{a.decidedBy ? ` · ${a.decidedBy}` : ''}{a.reason ? `（${a.reason}）` : ''}</div>
            ))}
            {e.tool.result && (
              <details className="step-out" open={e.tool.status === 'error'}>
                <summary>{e.tool.status === 'error' ? '失败原因' : '输出'}</summary>
                <pre>{e.tool.result}</pre>
              </details>
            )}
          </li>
        ) : (
          <li key={`a${i}`} className={`step approval-step ${e.approval!.state}`}>
            <div className="step-top"><span className="step-ico"><Icon name="shield" /></span><b>需要批准</b>
              <span className="step-dur">{APPROVAL_TEXT[e.approval!.state]}{e.approval!.decidedBy ? ` · ${e.approval!.decidedBy}` : ''}</span></div>
            <div className="step-sum">{e.approval!.tool}：{e.approval!.detail.split('\n')[0]}</div>
          </li>
        ))}
      </ol>
    </div>
  );
}
