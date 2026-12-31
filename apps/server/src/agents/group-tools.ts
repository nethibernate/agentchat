import { z } from 'zod';
import type { GroupDoc, GroupDocInfo, Member, Question, Task } from '@agentchat/shared';
import { COLLAB_PHASES, DOC_LIMITS, formatAttachmentLines, phaseName } from '@agentchat/shared';
import type { Store } from '../store.ts';
import type { Hub } from '../hub.ts';
import type { GroupTool } from './adapter.ts';
import { larkTool, type LarkContext } from './lark.ts';

// Some Claude Code builds show MCP tools to the model under rewritten names
// (e.g. "transform_mcp16"), keeping only the description. The model finds
// group tools by this tag instead; prompts refer to tools the same way.
export const tag = (name: string) => `【群工具 ${name}】`;

// Bump when a group tool is added. Codex fixes a thread's tool list when the
// thread starts, so older threads do not have the newer tools.
//   1: read_message   2: ask_human, set_goal, record_decision   3: set_duty   4: lark_cli
//   5: list_docs, read_doc, write_doc, confirm_doc
export const TOOLS_REV = 5;

// " · 已确认 v2（小王）", or that it changed since.
export const confirmText = (d: GroupDocInfo) => !d.confirmedRev ? ''
  : d.confirmedRev === d.rev ? ` · 已确认（${d.confirmedBy}）` : ` · ${d.confirmedBy} 确认的是 v${d.confirmedRev}，之后改过`;

// An answer that says yes: a picked option or a written reply that is not a refusal.
const REFUSAL = /不同意|不行|不可以|拒绝|不要|先别|暂不|^\s*(?:不|否|no)(?![a-z])/i;
export function agrees(q: Question): boolean {
  const a = q.answer;
  if (!a) return false;
  const said = [...a.choices.map(i => q.options[i]?.label ?? ''), a.text].filter(Boolean);
  return said.length > 0 && !said.some(x => REFUSAL.test(x));
}

// A question for people (ask_human), attached to the asking AI's reply when its turn ends.
export interface AskSpec { question: string; options: { label: string; description?: string }[]; multi: boolean; toIds: string[] }

export interface ToolContext {
  store: Store;
  hub: Hub;
  groupId: string;
  me: Member;
  isOwner: boolean;
  // Runtimes that fix their tool list when a session starts (Codex, ACP)
  // always get all tools; owner-only ones then refuse non-owners when called.
  fixedSet?: boolean;
  stopMember(memberId: string): boolean;
  onMarkedDone(): void;
  onDocChanged?(doc: GroupDoc, created: boolean): void;  // a document got a new revision (notice, wake its readers)
  ask?(q: AskSpec): string;      // absent: this turn cannot carry a question
  owner?: OwnerActions;
  lark?: LarkContext;            // run lark-cli as the user (absent: no Feishu tool)
  filePaths?: Record<string, string>; // chat attachment id → local read-only mirror path for this turn
}

// What the owner may do to the group's membership (M9). Each returns text for the model.
export interface NewMemberSpec {
  name: string; description: string; instructions: string; model: string; effort?: string; access?: 'read' | 'write';
}
export interface OwnerActions {
  invite(member: string, reason: string): Promise<string>;
  create(spec: NewMemberSpec, reason: string): Promise<string>;
}

// The tools a group gives an agent for one turn. The owner gets all of them;
// other members can only update tasks assigned to them.
export function groupTools(ctx: ToolContext): GroupTool[] {
  const { store, hub, groupId, me } = ctx;
  const members = () => store.members(groupId);
  const resolve = (raw: string): Member => {
    const nm = raw.trim().replace(/^@/, '');
    const m = members().find(x => x.name === nm);
    if (!m) throw new Error(`没有名为「${nm}」的成员。群成员：${members().map(x => x.name).join('、')}`);
    return m;
  };
  const describe = (t: Task) => {
    const who = members().find(m => m.id === t.assigneeId)?.name ?? '未指定';
    return `#${t.id} ${t.title}（${who}，${t.status}）`;
  };

  const updateTask: GroupTool = {
    name: 'update_task',
    description: tag('update_task') + '更新任务看板上的一个任务：状态、进展备注；群主还可以改负责人、说明和负责的文件。',
    shape: {
      id: z.number().int().describe('任务编号，例如 3'),
      status: z.enum(['todo', 'doing', 'blocked', 'done']).optional().describe('todo 待办 / doing 进行中 / blocked 阻塞 / done 完成'),
      note: z.string().max(500).optional().describe('一句话进展或阻塞原因'),
      assignee: z.string().optional().describe('新的负责人（群成员名，仅群主可改）'),
      detail: z.string().max(2000).optional().describe('任务说明（仅群主可改）'),
      files: z.array(z.string().min(1).max(200)).max(20).optional().describe('负责的文件或目录（仅群主可改）'),
    },
    async run(input) {
      const { id, status, note, assignee, detail, files } = input as { id: number; status?: Task['status']; note?: string; assignee?: string; detail?: string; files?: string[] };
      const t = store.getTask(groupId, id);
      if (!ctx.isOwner && t.assigneeId !== me.id) throw new Error(`#${id} 不是分给你的任务；其他任务请群主更新。`);
      if ((assignee !== undefined || detail !== undefined || files !== undefined) && !ctx.isOwner) throw new Error('只有群主可以更改负责人、说明和负责的文件。');
      const updated = store.updateTask(groupId, id, {
        ...(status ? { status } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(assignee !== undefined ? { assigneeId: resolve(assignee).id } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(files !== undefined ? { files } : {}),
      });
      hub.groupChanged(groupId);
      return `已更新 ${describe(updated)}`;
    },
  };
  // Long and old messages reach agents shortened (see renderPrompt); this reads one whole.
  const readMessage: GroupTool = {
    name: 'read_message',
    description: tag('read_message') + '读取一条群消息的全文。提示里较早或较长的消息会被截短，消息开头的 #编号 就是这里要的编号。',
    shape: { id: z.number().int().describe('消息编号，例如 128') },
    async run(input) {
      const id = Number((input as { id: number }).id);
      const m = store.chatMessage(groupId, id);
      if (!m) throw new Error(`本群没有编号为 #${id} 的消息。`);
      const who = m.kind === 'system' ? '系统' : members().find(x => x.id === m.senderId)?.name ?? '已退出成员';
      const atts = m.meta.attachments?.length ? formatAttachmentLines(m.meta.attachments, ctx.filePaths) : '';
      const text = [m.body, atts].filter(Boolean).join('\n');
      return `[#${m.id} ${who}]: ${text}`;
    },
  };
  // A decision for people, with options to click. It does not wait: the question
  // hangs on this turn's reply, and the answer arrives later as a message.
  const askHumanShape = {
    question: z.string().min(1).max(500).describe('要人类决定的问题'),
    options: z.array(z.object({
      label: z.string().min(1).max(80).describe('选项，简短'),
      description: z.string().max(200).optional().describe('这个选项意味着什么'),
    })).max(6).optional().describe('选项列表，每项为 { label, description? }；不给就让人类自己写答案'),
    multi: z.boolean().optional().describe('可以选多个'),
    to: z.string().optional().describe('问哪位人类（群成员名）；不写就问创建者'),
  };
  const askHuman: GroupTool = {
    name: 'ask_human',
    description: tag('ask_human') + '请人类做一个决定：写清问题，给出 2–6 个选项（options 每项为 {"label": "...", "description": "..."}，也可以不给选项让人自己写）。问题会附在你这条回复下面，人类点选后，回答作为一条新消息 @ 你。每轮最多问一个；问完在回复里说明背景，然后结束本轮，不要替人类假设答案。',
    shape: askHumanShape,
    async run(input) {
      if (!ctx.ask) throw new Error('现在不能提问；需要人类决定时在回复里 @ 对方说明。');
      const parsed = z.object(askHumanShape).safeParse(normalizeGroupToolInput('ask_human', input));
      if (!parsed.success) throw new Error(`参数不对：${formatZodIssues(parsed.error.issues)}`);
      const { question, options, multi, to } = parsed.data;
      let toIds: string[];
      if (to) {
        const m = resolve(to);
        if (m.kind !== 'human') throw new Error(`${m.name} 不是人类成员；ask_human 只能问人类。`);
        toIds = [m.id];
      } else {
        toIds = store.creatorMembers(groupId).map(c => c.id);
      }
      if (!toIds.length) throw new Error('群里没有可以问的人类。');
      return ctx.ask({ question, options: options ?? [], multi: !!multi && (options?.length ?? 0) > 1, toIds });
    },
  };
  // ---- shared documents (M12e) ----
  // A confirmed document is the version people agreed on. An AI changes or
  // confirms one only with a person's answer to an ask_human question that
  // named the document, asked after its last change.
  const consent = (path: string, since: number) => store.answeredSince(groupId, me.id, since).find(q => q.question.includes(path) && agrees(q));
  const docLine = (d: GroupDocInfo) => `- ${d.path}  v${d.rev}，${d.size} 字，${d.by} ${d.note ? `：${d.note}` : ''}${confirmText(d)}`;
  const listDocs: GroupTool = {
    name: 'list_docs',
    description: tag('list_docs') + '列出本群的共享资料（需求、方案、协议、配置表结构、联调记录等）：路径、版本、谁改的、是否已确认。',
    shape: {},
    async run() {
      const docs = store.listDocs(groupId);
      return docs.length ? docs.map(docLine).join('\n') : '本群还没有资料。用 write_doc 新建，例如 需求.md、protocol/login.proto。';
    },
  };
  const readDoc: GroupTool = {
    name: 'read_doc',
    description: tag('read_doc') + '读取一份群资料的全文。读过的资料之后被改动，你会收到提醒。',
    shape: {
      path: z.string().min(1).max(200).describe('资料路径，例如 protocol/login.proto'),
      rev: z.number().int().positive().optional().describe('读某个旧版本；不写就读最新'),
    },
    async run(input) {
      const { path, rev } = input as { path: string; rev?: number };
      const doc = rev ? store.docRev(groupId, path, rev) : store.getDoc(groupId, path);
      if (!doc) throw new Error(`没有这份资料或这个版本：${path}${rev ? ` v${rev}` : ''}。现有资料：${store.listDocs(groupId).map(d => d.path).join('、') || '无'}`);
      if (!rev || rev === store.getDoc(groupId, path)?.rev) store.markDocRead(groupId, doc.path, me.id, doc.rev);
      return `${doc.path} v${doc.rev}（${doc.by}${doc.note ? `：${doc.note}` : ''}）${confirmText(doc)}\n\n${doc.body}`;
    },
  };
  const writeDoc: GroupTool = {
    name: 'write_doc',
    description: tag('write_doc') + '新建或改写一份群资料（整份替换，每次写入留一个版本，群里会出一条通知）。已确认的资料要先用 ask_human 请相关的人同意（问题里写出资料路径），同意后再写；写完会提醒读过它的 AI。',
    shape: {
      path: z.string().min(1).max(200).describe('资料路径，例如 方案.md、protocol/login.proto、config/item.md'),
      body: z.string().max(DOC_LIMITS.body).describe('完整内容（不是增量）'),
      note: z.string().min(1).max(300).describe('这次改了什么，一句话'),
    },
    async run(input) {
      const { path, body, note } = input as { path: string; body: string; note: string };
      const prev = store.getDoc(groupId, path);
      if (prev?.confirmedRev && !consent(prev.path, prev.updatedAt)) {
        throw new Error(`${prev.path} 已由 ${prev.confirmedBy} 确认（v${prev.confirmedRev}）。先用 ask_human 请相关的人同意这次修改，问题里写出「${prev.path}」和要改什么；对方同意后再调用 write_doc。`);
      }
      const r = store.writeDoc(groupId, path, body, note, me.name);
      if (!r.changed) return `${r.doc.path} 内容没有变化，仍是 v${r.doc.rev}。`;
      store.markDocRead(groupId, r.doc.path, me.id, r.doc.rev);
      ctx.onDocChanged?.(r.doc, r.created);
      return `已写入 ${r.doc.path} v${r.doc.rev}。${r.doc.confirmedRev ? `它此前确认的是 v${r.doc.confirmedRev}；改动已获同意，需要的话请群主或那位同事重新确认。` : ''}`;
    },
  };
  const lark = ctx.lark ? larkTool(ctx.lark, tag) : null;
  const common = [updateTask, readMessage, askHuman, listDocs, readDoc, writeDoc, ...(lark ? [lark] : [])];
  if (!ctx.isOwner && !ctx.fixedSet) return common;

  const ownerOnly = (t: GroupTool): GroupTool => ctx.isOwner ? t : {
    ...t, run: async () => { throw new Error(`${t.name} 只有群主可以使用；需要的话在回复里 @ 群主。`); },
  };
  const ownerTools: GroupTool[] = [
    {
      name: 'create_tasks',
      description: tag('create_tasks') + '在任务看板上创建任务（拆解需求后调用）。分派仍需在回复里 @ 负责人。mode：write 会修改文件，read 只读（评审、分析、跑测试）。写清说明（detail）；写任务写明负责的文件或目录（files），避免两个成员改同一处。',
      shape: {
        tasks: z.array(z.object({
          title: z.string().min(1).max(200).describe('任务标题'),
          assignee: z.string().describe('负责的群成员名'),
          mode: z.enum(['read', 'write']).optional().describe('默认 write'),
          detail: z.string().max(2000).optional().describe('要做什么、做到什么程度'),
          files: z.array(z.string().min(1).max(200)).max(20).optional().describe('负责的文件或目录，例如 src/api/'),
          phase: z.number().int().min(1).max(COLLAB_PHASES.length).optional().describe('开启四阶段流程的群：任务属于哪个阶段（1 需求澄清 2 方案对齐 3 各自实现 4 联调），默认当前阶段'),
        })).min(1).max(20),
      },
      async run(input) {
        const { tasks } = input as { tasks: { title: string; assignee: string; mode?: Task['mode']; detail?: string; files?: string[]; phase?: number }[] };
        const collab = store.isCollabFlow(groupId);
        const created = store.createTasks(groupId, tasks.map(t => ({ title: t.title, assigneeId: resolve(t.assignee).id, mode: t.mode ?? 'write', detail: t.detail, files: t.files, phase: collab ? t.phase : 0 })));
        hub.groupChanged(groupId);
        return `已创建：${created.map(describe).join('；')}`;
      },
    },
    {
      name: 'set_goal',
      description: tag('set_goal') + '设定或修改本群的目标：一两句话说明要做成什么、做到什么程度算完成。目标每轮都会给所有成员看。'
        + '开启四阶段流程的群还可以用 phase 推进阶段（1 需求澄清 2 方案对齐 3 各自实现 4 联调）：只改阶段时不用填 goal。',
      shape: {
        goal: z.string().max(1000).optional().describe('群目标；空字符串表示清空；不填表示不改'),
        phase: z.number().int().min(1).max(COLLAB_PHASES.length).optional().describe('开启四阶段流程的群：进入的阶段'),
      },
      async run(input) {
        const { goal, phase } = input as { goal?: string; phase?: number };
        if (goal === undefined && phase === undefined) throw new Error('goal 和 phase 至少填一个。');
        const notes = [
          ...(phase !== undefined ? [store.setPhase(groupId, phase, me.name)] : []),
          ...(goal !== undefined ? [store.setGoal(groupId, String(goal).trim(), me.name)] : []),
        ].filter(n => n !== null);
        hub.groupChanged(groupId, notes);
        if (!notes.length) return '没有变化。';
        return [phase !== undefined ? `本群现在在阶段 ${phaseName(phase)}；完成条件：${COLLAB_PHASES[phase - 1]!.exit}。` : '', goal !== undefined ? '已更新群目标。' : ''].filter(Boolean).join('');
      },
    },
    {
      name: 'set_duty',
      description: tag('set_duty') + '写下一个成员（AI 或人类）在本群负责什么，一句话。职责每轮都显示在群成员列表里，所有成员都能看到：你不用记着谁负责什么，大家也知道该找谁。分工变了就重写；空字符串表示清除。',
      shape: {
        member: z.string().describe('群成员名'),
        duty: z.string().max(200).describe('在本群负责什么，例如「订单导出接口和它的测试」「提需求、做验收」'),
      },
      async run(input) {
        const { member, duty } = input as { member: string; duty: string };
        const m = resolve(member);
        const text = duty.trim().replace(/\s+/g, ' ');
        store.setDuty(groupId, m.id, text);
        hub.groupChanged(groupId);
        return text ? `已记下：${m.name} 负责 ${text}` : `已清除 ${m.name} 的职责。`;
      },
    },
    {
      name: 'confirm_doc',
      description: tag('confirm_doc') + '把一份群资料的当前版本标为「已确认」（例如协议、配置表结构双方都认可后）。需要先用 ask_human 问过相关的人（问题里写出资料路径），对方同意后再标记。',
      shape: { path: z.string().min(1).max(200).describe('资料路径') },
      async run(input) {
        const doc = store.getDoc(groupId, String((input as { path: string }).path));
        if (!doc) throw new Error(`没有这份资料。现有资料：${store.listDocs(groupId).map(d => d.path).join('、') || '无'}`);
        if (doc.confirmedRev === doc.rev) return `${doc.path} v${doc.rev} 已经确认过了（${doc.confirmedBy}）。`;
        const q = consent(doc.path, doc.updatedAt);
        if (!q?.answer) throw new Error(`还没有人同意 ${doc.path} v${doc.rev}。先用 ask_human 请相关的人确认，问题里写出「${doc.path}」；对方同意后再调用 confirm_doc。`);
        const done = store.confirmDoc(groupId, doc.path, q.answer.by);
        hub.groupChanged(groupId, [store.systemNotice(groupId, `✅ ${q.answer.by} 确认了 ${done.path}（v${done.rev}），由群主 ${me.name} 标记`)]);
        return `已标记 ${done.path} v${done.rev} 为已确认（${q.answer.by}）。`;
      },
    },
    {
      name: 'record_decision',
      description: tag('record_decision') + '把一件已经定下来的事记下来（方案、口径、约定、人类的决定）。新加入或重新开始的成员会看到这些记录。只记结论，一条一件事。',
      shape: { text: z.string().min(1).max(500).describe('定下来的事，一句话') },
      async run(input) {
        const n = store.recordDecision(groupId, String((input as { text: string }).text).trim(), me.name);
        hub.groupChanged(groupId, [n]);
        return '已记下。';
      },
    },
    {
      name: 'mark_done',
      description: tag('mark_done') + '需求已全部完成并验证后调用，把本群标记为已完成并通知创建者验收。',
      shape: { summary: z.string().min(1).max(1000).describe('一两句话说明完成了什么') },
      async run(input) {
        const { summary } = input as { summary: string };
        const open = store.listTasks(groupId).filter(t => t.status !== 'done');
        const unmerged = store.listWorktrees(groupId).filter(w => w.state !== 'clean' && w.memberId !== me.id);
        store.setStoredState(groupId, 'done');
        const creators = store.creatorMembers(groupId);
        const n = store.systemNotice(groupId,
          `✅ 群主 ${me.name} 标记需求已完成：${summary} ${creators.map(c => '@' + c.name).join(' ')}`.trim(), creators.map(c => c.id));
        ctx.onMarkedDone();
        hub.groupChanged(groupId, [n]);
        return ['已标记完成，创建者会收到通知。现在在回复里简要说明结果并 @ 创建者请其验收，不要再分派任务。',
          open.length ? `注意：看板上还有未完成的任务 ${open.map(t => '#' + t.id).join(' ')}，如已完成请用 ${tag('update_task')} 更新。` : '',
          unmerged.length ? `注意：还有成员的改动没合并进主目录：${unmerged.map(w => `${members().find(m => m.id === w.memberId)?.name ?? '?'}（${w.note || w.state}）`).join('；')}。` : ''].filter(Boolean).join('\n');
      },
    },
    {
      name: 'stop_member',
      description: tag('stop_member') + '停止一个正在工作的 AI 成员（例如它卡住或方向错了）。之后可以重新 @ 它或分派给别人。',
      shape: { name: z.string().describe('要停止的成员名') },
      async run(input) {
        const m = resolve(String((input as { name: string }).name));
        if (m.kind !== 'agent') throw new Error(`${m.name} 不是 AI 成员。`);
        if (m.id === me.id) throw new Error('不能停止你自己；直接结束本轮即可。');
        return ctx.stopMember(m.id) ? `已停止 ${m.name}。` : `${m.name} 当前没有在工作。`;
      },
    },
    {
      name: 'invite_member',
      description: tag('invite_member') + '把一个已定义的 AI 成员拉进本群（见提示里「可以拉进群的 AI 成员」）。拉进来后在回复里 @ 它分派任务。可能需要创建者批准。',
      shape: {
        member: z.string().describe('AI 成员的名字或文件名，例如 测试 或 qa'),
        reason: z.string().min(1).max(300).describe('为什么需要它，一句话'),
      },
      async run(input) {
        if (!ctx.owner) throw new Error('现在不能拉人。');
        const { member, reason } = input as { member: string; reason: string };
        return ctx.owner.invite(member, reason);
      },
    },
    {
      name: 'create_member',
      description: tag('create_member') + '群里和可拉入的成员都不合适时，创建一个新的 AI 成员加入本群。写清名字、专长、指令，并从「新建成员可用的模型」里按任务挑选模型。可能需要创建者批准。',
      shape: {
        name: z.string().min(1).max(32).describe('成员名，例如 性能测试；不能有空格和 @'),
        description: z.string().min(1).max(200).describe('一句话专长，给群主和人类看'),
        instructions: z.string().min(1).max(8000).describe('给这个成员的指令：角色、工作方式、注意事项'),
        model: z.string().describe('模型 id，必须是「新建成员可用的模型」里的'),
        effort: z.string().optional().describe('该模型支持的 effort；不写用默认值'),
        access: z.enum(['read', 'write']).optional().describe('read 只读（审查、分析），write 可改代码；默认 write'),
        reason: z.string().min(1).max(300).describe('为什么需要新建，一句话'),
      },
      async run(input) {
        if (!ctx.owner) throw new Error('现在不能创建成员。');
        const { reason, ...spec } = input as unknown as NewMemberSpec & { reason: string };
        return ctx.owner.create(spec, reason);
      },
    },
  ];
  return [...common, ...ownerTools.map(ownerOnly)];
}

// Group tools that only read: a reply that used nothing else still counts as
// "did nothing" (e.g. the owner reading a message in full before passing).
export const READ_ONLY_TOOLS = new Set(['read_message', 'list_docs', 'read_doc']);

// ---- group tools as text, for agents that cannot reach them as tools ----
// (an ACP agent without MCP). The agent ends its reply with
//   ```agentchat
//   update_task {"id": 2, "status": "done"}
//   ```
// and the runner runs each line after the turn.

const TEXT_FENCE = 'agentchat';

const formatZodIssues = (issues: { path: PropertyKey[]; message: string }[]) =>
  issues.map(i => `${i.path.join('.') || '参数'} ${i.message}`).join('；');

// Tolerate common shorthand mistakes from models (especially text-mode ACP calls):
// e.g. ask_human options passed as string[] instead of { label, description? }[].
export function normalizeGroupToolInput(name: string, input: unknown): unknown {
  if (name !== 'ask_human' || !input || typeof input !== 'object' || Array.isArray(input)) return input;
  const rec = input as Record<string, unknown>;
  if (!Array.isArray(rec.options)) return input;
  const options = rec.options.map(item => {
    if (typeof item === 'string') {
      const text = item.trim();
      return text.length <= 80
        ? { label: text }
        : { label: `${text.slice(0, 79)}…`, description: text.slice(0, 200) };
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      return {
        ...obj,
        ...(typeof obj.label === 'string' ? { label: obj.label.trim() } : {}),
        ...(typeof obj.description === 'string' ? { description: obj.description.trim() || undefined } : {}),
      };
    }
    return item;
  });
  return { ...rec, options };
}

type JsonSchema = {
  type?: string;
  enum?: unknown[];
  const?: unknown;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
};

function fmtSchema(s: JsonSchema | undefined): string {
  if (!s) return 'any';
  if (s.enum?.length) return s.enum.map(v => JSON.stringify(v)).join('|');
  if (s.const !== undefined) return JSON.stringify(s.const);
  const alts = s.anyOf ?? s.oneOf;
  if (alts?.length) return alts.map(fmtSchema).join(' | ');
  if (s.type === 'array') return `[${fmtSchema(s.items)}]`;
  if (s.type === 'object' && s.properties) {
    const req = new Set(s.required ?? []);
    const fields = Object.entries(s.properties).map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${fmtSchema(v)}`);
    return `{${fields.join(', ')}}`;
  }
  return s.type ?? 'any';
}

export function textToolGuide(tools: GroupTool[]): string {
  const lines = tools.map(t => {
    const schema = z.toJSONSchema(z.object(t.shape)) as JsonSchema;
    return `- ${t.name} ${fmtSchema(schema)}：${t.description.replace(/^【[^】]*】/, '')}`;
  });
  return [
    '（AgentChat）这个会话里没有群工具可调用。需要用群工具时，在回复最后写一个语言标记为 agentchat 的代码块，每行一个调用：工具名、空格、JSON 参数。AgentChat 会在你回复后执行，结果显示在群里。例如：',
    '```agentchat',
    'update_task {"id": 2, "status": "done", "note": "已实现并通过测试"}',
    '```',
    '可用的群工具：',
    ...lines,
  ].join('\n');
}

export interface TextCall { name: string; input: Record<string, unknown>; error?: string }

// Pull ```agentchat blocks out of a reply; returns the reply without them.
export function parseTextTools(body: string): { rest: string; calls: TextCall[] } {
  const calls: TextCall[] = [];
  const re = new RegExp('```' + TEXT_FENCE + '[ \\t]*\\r?\\n([\\s\\S]*?)```', 'g');
  const rest = body.replace(re, (_m, inner: string) => { calls.push(...parseCalls(inner)); return ''; }).replace(/\n{3,}/g, '\n\n').trim();
  return { rest, calls };
}

function parseCalls(src: string): TextCall[] {
  const out: TextCall[] = [];
  let i = 0;
  while (i < src.length) {
    const m = /^\s*([A-Za-z_]\w*)/.exec(src.slice(i));
    if (!m) break;
    const name = m[1]!;
    i += m[0].length;
    while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
    if (src[i] !== '{') { out.push({ name, input: {} }); continue; }
    const end = jsonEnd(src, i);
    if (end < 0) { out.push({ name, input: {}, error: '参数不是完整的 JSON 对象' }); break; }
    try {
      out.push({ name, input: JSON.parse(src.slice(i, end)) as Record<string, unknown> });
    } catch (err) {
      out.push({ name, input: {}, error: `参数不是合法的 JSON：${(err as Error).message}` });
    }
    i = end;
  }
  return out;
}

// Index just past the JSON object starting at `start` (braces inside strings ignored), or -1.
function jsonEnd(s: string, start: number): number {
  let depth = 0, inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

// Run one text call against the tools this member was given this turn.
export async function runTextCall(tools: GroupTool[], c: TextCall): Promise<{ ok: boolean; text: string }> {
  if (c.error) return { ok: false, text: c.error };
  const t = tools.find(x => x.name === c.name);
  if (!t) return { ok: false, text: `没有这个群工具：${c.name}` };
  const parsed = z.object(t.shape).safeParse(normalizeGroupToolInput(t.name, c.input));
  if (!parsed.success) return { ok: false, text: `参数不对：${formatZodIssues(parsed.error.issues)}` };
  try {
    return { ok: true, text: await t.run(parsed.data as Record<string, unknown>) };
  } catch (err) {
    return { ok: false, text: String((err as Error)?.message ?? err) };
  }
}
