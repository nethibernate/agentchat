import { homedir } from 'node:os';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DOC_LIMITS, type BranchOp, type FileDiff, type Member, type User } from '@agentchat/shared';
import { larkCli, larkFetchDoc } from './agents/lark.ts';
import type { AgentRunner } from './agents/runner.ts';
import { REQUIREMENT_DOC, starterDocs } from './agents/starter-docs.ts';
import { repoName } from './agents/workspace.ts';
import { safeBranch, safeRemote, samePath } from './git/worktree.ts';
import type { Hub } from './hub.ts';
import { HttpError, type Store } from './store.ts';

// Shared group documents, Feishu doc import, collab conversion, worktree cleanup,
// group branches (checkout / merge / push), and merged file diffs.

const DIFF_MAX_CHARS = 1_000_000;   // one file's diff sent to the browser at most

export interface DocRouteCtx {
  store: Store;
  hub: Hub;
  runner: AgentRunner;
  requireUser: (req: FastifyRequest) => User;
  requireOwner: (req: FastifyRequest) => User;
  requireMember: (groupId: string, user: User) => Member;
  isGroupAdmin: (groupId: string, user: User) => boolean;
}

export function registerDocRoutes(app: FastifyInstance, ctx: DocRouteCtx) {
  const { store, hub, runner, requireUser, requireOwner, requireMember, isGroupAdmin } = ctx;

  // ---- shared documents ----
  // Every member reads and writes them. A person's write needs no consent: the
  // consent rule is for AIs. Taking a confirmed document away needs a group admin.
  const docQuery = z.object({ path: z.string().min(1).max(400), rev: z.coerce.number().int().positive().optional() });
  app.get('/api/groups/:id/doc', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    const { path, rev } = docQuery.parse(req.query);
    const doc = rev ? store.docRev(id, path, rev) : store.getDoc(id, path);
    if (!doc) throw new HttpError(404, '没有这份资料或这个版本');
    return { doc, revs: store.docRevs(id, path) };
  });

  app.put('/api/groups/:id/doc', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { path, body, note } = z.object({ path: z.string().min(1).max(400), body: z.string().max(DOC_LIMITS.body), note: z.string().max(300).default('') }).parse(req.body);
    const r = store.writeDoc(id, path, body, note, me.name);
    if (r.changed) runner.docChanged(id, r.doc, { name: me.name, agent: false }, r.created);
    return { doc: r.doc, group: store.getGroup(id, user.id) };
  });

  // A solo group becomes a collaboration group (creators only: it changes who may bring AIs in).
  app.post('/api/groups/:id/collab', async req => {
    const user = requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const body = z.object({ featureBranch: z.string().trim().max(200).default(''), starterDocs: z.boolean().default(true) }).parse(req.body ?? {});
    const group = store.getGroup(id, user.id);
    if (group.mode === 'collab') throw new HttpError(400, '这个群已经是协作群');
    if (group.members.some(m => m.state === 'busy')) throw new HttpError(409, '有 AI 正在工作，等它们这一轮结束再转');
    for (const d of store.getWorkspace(group.workspaceId!).dirs) {
      const holder = store.followHolder(d.path, id, null);
      if (holder) throw new HttpError(409, `${d.path} 正被群「${holder.groupName}」直接修改。先让那个群改用自己的分支，再转协作群。`);
    }
    const msgs = [store.convertToCollab(id, body.featureBranch, actor)];
    if (body.starterDocs && !store.listDocs(id).length) {
      const docs = starterDocs('');
      for (const d of docs) store.writeDoc(id, d.path, d.body, '骨架', user.name);
      msgs.push(store.systemNotice(id, `📄 ${user.name} 建好了资料：${docs.map(d => d.path).join('、')}。各方按这几份资料对齐，确认后再实现`, []));
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  // A Feishu document, read on this computer with lark-cli, saved as a group document.
  app.get('/api/lark', async req => { requireUser(req); return { available: !!larkCli() }; });
  app.post('/api/groups/:id/doc/import', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { url, path } = z.object({
      url: z.string().trim().url().max(2000).refine(u => /^https:\/\//i.test(u), '只支持 https 链接'),
      path: z.string().trim().max(400).optional(),
    }).parse(req.body);
    let got: { title: string; body: string };
    try { got = await larkFetchDoc(url, homedir()); } catch (e) { throw new HttpError(502, (e as Error).message); }
    if (got.body.length > DOC_LIMITS.body) throw new HttpError(400, `这份飞书文档有 ${got.body.length} 字，超过了 ${DOC_LIMITS.body} 字的上限`);
    const fromTitle = got.title.replace(/[^\p{L}\p{N} _.\-]+/gu, ' ').trim().slice(0, 80);
    const target = path || (fromTitle ? `${fromTitle}.md` : REQUIREMENT_DOC);
    const r = store.writeDoc(id, target, got.body, `从飞书导入 ${url}`, me.name);
    if (r.changed) runner.docChanged(id, r.doc, { name: me.name, agent: false }, r.created);
    return { doc: r.doc, group: store.getGroup(id, user.id) };
  });

  app.post('/api/groups/:id/doc/confirm', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { path, confirm } = z.object({ path: z.string().min(1).max(400), confirm: z.boolean() }).parse(req.body);
    const before = store.getDoc(id, path);
    if (!before) throw new HttpError(404, '没有这份资料');
    if (!confirm && before.confirmedBy && before.confirmedBy !== me.name && !isGroupAdmin(id, user)) {
      throw new HttpError(403, `这份资料是 ${before.confirmedBy} 确认的，只有他们或群管理员能取消`);
    }
    const doc = store.confirmDoc(id, path, confirm ? me.name : null);
    const n = store.systemNotice(id, confirm ? `📌 ${me.name} 确认了资料 ${doc.path}（v${doc.rev}）。之后 AI 要改它，得先问过人` : `${me.name} 取消了资料 ${doc.path} 的确认`, []);
    hub.groupChanged(id, [n]);
    return { doc, group: store.getGroup(id, user.id) };
  });

  app.delete('/api/groups/:id/doc', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { path } = docQuery.parse(req.query);
    const doc = store.getDoc(id, path);
    if (!doc) throw new HttpError(404, '没有这份资料');
    if (doc.confirmedRev && !isGroupAdmin(id, user)) throw new HttpError(403, '已确认的资料只有群管理员能删除，可以先取消确认');
    store.deleteDoc(id, path);
    const n = store.systemNotice(id, `${me.name} 删除了资料 ${doc.path}`, []);
    hub.groupChanged(id, [n]);
    return { group: store.getGroup(id, user.id) };
  });

  // ---- worktrees: disk they take, and freeing it ----
  app.get('/api/groups/:id/worktrees/usage', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    return { usage: await runner.treeUsage(id) };
  });

  // The creator cleans anyone's; others only their own AIs'. Uncommitted
  // changes are committed onto the member's branch before its folder goes.
  app.post('/api/groups/:id/worktrees/clean', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { memberIds } = z.object({ memberIds: z.array(z.string()).max(200).optional() }).parse(req.body ?? {});
    requireMember(id, user);
    const mine = (m: Member) => user.role === 'owner' || m.agentOwnerId === user.id;
    const agents = store.members(id).filter(m => m.kind === 'agent' && (!memberIds || memberIds.includes(m.id)));
    const allowed = agents.filter(mine).map(m => m.id);
    if (memberIds && allowed.length < agents.length) throw new HttpError(403, '只能清理你自己的 AI 的工作副本');
    if (!allowed.length) return { results: [] };
    const results = await runner.cleanTrees(id, allowed, user.name);
    hub.groupChanged(id);
    return { results };
  });

  // ---- the group's own branch, in each person's main checkout ----
  app.get('/api/groups/:id/branches', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    return { branches: await runner.groupBranches(id) };
  });

  // The main checkout is its owner's: only the person whose AI it is may switch,
  // merge, or push the group branch there.
  const branchName = z.string().trim().min(1).max(200).refine(safeBranch, '分支名不对');
  const remoteName = z.string().trim().min(1).max(64).refine(safeRemote, '远程仓库名不对');
  app.post('/api/groups/:id/branches/:op', async req => {
    const user = requireUser(req);
    const { id, op } = z.object({ id: z.string(), op: z.enum(['checkout', 'merge', 'push']) }).parse(req.params);
    const body = z.object({
      memberId: z.string(), repo: z.string().min(1), to: branchName.optional(), into: branchName.optional(), remote: remoteName.optional(),
    }).parse(req.body);
    const actor = requireMember(id, user);
    const m = store.members(id).find(x => x.id === body.memberId);
    if (!m) throw new HttpError(404, '没有这个成员');
    if (m.agentOwnerId !== user.id) throw new HttpError(403, `只有 ${m.name} 的主人能操作那台电脑上的主目录`);
    const info = (await runner.groupBranches(id)).find(b => b.memberId === m.id && (b.repo === body.repo || samePath(b.repo, body.repo)));
    if (!info) throw new HttpError(404, '这个目录不在本群分支上');
    const branchOp: BranchOp = op === 'checkout'
      ? { op, to: body.to ?? info.branch }
      : op === 'push'
        ? { op, remote: body.remote ?? info.remotes?.[0] ?? 'origin', base: body.into ?? (info.into || undefined) }
        : { op, into: body.into ?? info.into };
    if (branchOp.op === 'merge' && !branchOp.into) throw new HttpError(400, '没找到要合并到的分支，请选一个');
    const raw = await runner.branchOp(id, m.id, info.repo, branchOp, user.name);
    const safePrUrl = raw.prUrl && /^https?:\/\/[^\s()<>[\]"'`\\]+$/.test(raw.prUrl) ? raw.prUrl : undefined;
    const r = raw.prUrl !== safePrUrl ? { ...raw, prUrl: safePrUrl } : raw;
    if (r.ok && !/已经/.test(r.note)) {
      const where = `${repoName(info.repo)}`;
      const text = branchOp.op === 'checkout'
        ? `${actor.name} 把 ${where} 的主目录切到了 ${branchOp.to}`
        : branchOp.op === 'push'
          ? `🚀 ${actor.name} 把本群分支 ${info.branch} 推送到了 ${where}（${branchOp.remote}）${safePrUrl ? ` · [创建 PR/MR](${safePrUrl})` : ''}`
          : `🔀 ${actor.name} 把本群分支 ${info.branch} 合并到了 ${where} 的 ${branchOp.into}${r.sha ? `（${r.sha.slice(0, 7)}）` : ''}`;
      hub.groupChanged(id, [store.systemNotice(id, text, [])]);
    }
    return { result: r, branches: await runner.groupBranches(id) };
  });

  // One file's changes in a merged turn (a "🔀" notice), for the diff view.
  // Only what the notice recorded: its repository (still one of the group's
  // dirs), its two commits, one of its files.
  app.get('/api/groups/:id/diff', async (req): Promise<FileDiff> => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ message: z.coerce.number().int().positive(), file: z.string().min(1).max(4096) }).parse(req.query);
    requireMember(id, user);
    const merge = store.chatMessage(id, q.message)?.meta.merge;
    if (!merge) throw new HttpError(404, '这条消息没有合并记录');
    const file = merge.files.find(f => f.path === q.file);
    if (!file) throw new HttpError(404, '这次合并没有改这个文件');
    const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
    if (!sha.test(merge.base) || !sha.test(merge.tip)) throw new HttpError(400, '合并记录不完整');
    const g = store.getGroup(id, user.id);
    // Personal AIs keep their code private unless their owner enabled shareDiff.
    const author = g.members.find(m => m.id === merge.memberId);
    const myAgent = author?.myAgentId ? store.myAgentOf(author.myAgentId) : null;
    if (myAgent && myAgent.userId !== user.id && !myAgent.shareDiff) {
      throw new HttpError(403, `${author?.name ?? myAgent.name} 的主人没有开启「合并后把 diff 发到群里」，只有主人可以查看具体代码改动`);
    }
    // The repository must still be one this group's members work in (a
    // workspace dir, or one of a member's bound folders).
    const known = g.workspaceId
      ? store.getWorkspace(g.workspaceId).dirs.some(d => samePath(d.path, merge.repo))
      : g.members.some(m => m.kind === 'agent' && store.memberDirs(m.id).some(d => d.path === merge.repo || samePath(d.path, merge.repo)));
    if (!known) throw new HttpError(410, '这个目录已经不在本群成员的目录里了');
    if (file.binary) return { path: file.path, diff: '', binary: true, truncated: false };
    const d = await runner.fileDiff({ memberId: merge.memberId, repo: merge.repo, base: merge.base, tip: merge.tip, path: file.path, maxChars: DIFF_MAX_CHARS });
    if (!d) throw new HttpError(410, '找不到这次合并的提交，主目录的历史可能被改写过');
    return { path: file.path, ...d, binary: false };
  });
}
