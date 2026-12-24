// ===== Mock 数据 =====
// 设计选择：一个“模型”= 一个群成员；effort 是该成员在本群里的配置项，可随时调整，不单独成为个体。
// client = 运行方式：本地 CLI 优先，API 为补充（文件操作由后端内置工具执行）
const AGENTS = {
  'codex-6.2-astra':  { provider: 'OpenAI', client: 'Codex CLI',      color: '#10a37f', abbr: 'CA', efforts: ['low','medium','high','xhigh'] },
  'codex-6.2-sol':    { provider: 'OpenAI', client: 'Codex CLI',      color: '#0e8a6a', abbr: 'CS', efforts: ['low','medium','high','xhigh'] },
  'claude-opus-5.5':  { provider: 'Anthropic', client: 'Claude Code', color: '#d97757', abbr: 'OP', efforts: ['low','medium','high','xhigh','max'] },
  'claude-fable-5.2': { provider: 'Anthropic', client: 'Claude Code', color: '#c4683f', abbr: 'FB', efforts: ['low','medium','high','xhigh','max'] },
  'claude-sonnet-5.5':{ provider: 'Anthropic', client: 'Claude Code', color: '#b5835a', abbr: 'SN', efforts: ['low','medium','high'] },
  'kiro':             { provider: 'Kiro', client: 'Kiro CLI',         color: '#8b5cf6', abbr: 'KR', efforts: ['default'] },
  'grok':             { provider: 'xAI', client: 'API · 内置工具',     color: '#64748b', abbr: 'GK', efforts: ['default','think'] },
};
// 人类成员：通过邀请链接加入，可以被 @，不能审批
const HUMANS = {
  '策划-小王':   { color: '#e0567a', abbr: '王', client: '游戏策划', human: true },
  '客户端-阿杰': { color: '#2f9bd6', abbr: '杰', client: '客户端开发', human: true },
};
const who = id => AGENTS[id] || HUMANS[id];
const STATE_TXT = { running: '处理中', 'need-user': '需要你介入', done: '已完成', idle: '空闲' };
const PERM = {
  readonly: { label: '只读', desc: '只能读取与检索，任何写入和命令都会被拒绝' },
  default:  { label: '默认', desc: '普通编辑直接放行；删除、push、安装依赖、联网等危险操作需要你审批' },
  full:     { label: '完全授权', desc: '全部放行，不再弹审批；操作仍限定在工作区目录内' },
};
const LIMITS = { idleSec: 10, silentMin: 10, maxRounds: 20 };

const db = {
  activeWs: 'w1', activeGroup: 'g1', filter: 'all',
  workspaces: [
    { id: 'w1', name: '电商后台', abbr: '电', dirs: ['D:\\code\\shop-api', 'D:\\code\\shop-admin-web', 'D:\\docs\\shop-spec'] },
    { id: 'w2', name: '个人博客', abbr: '博', dirs: ['D:\\code\\blog'] },
    { id: 'w3', name: '数据管道', abbr: '数', dirs: ['D:\\data\\etl', 'E:\\warehouse\\dbt'] },
    { id: 'w4', name: '卡牌游戏', abbr: '游', dirs: ['D:\\game\\server', 'D:\\game\\client-unity', 'D:\\game\\design-docs'] },
  ],
  // 待审批的危险操作
  approvals: {
    a1: { g: 'g6', by: 'codex-6.2-sol', kind: '安装依赖', cmd: 'pip install dbt-postgres==1.8.2', state: 'pending' },
    a2: { g: 'g7', by: 'claude-opus-5.5', kind: 'git push', cmd: 'git push origin agentchat/g7/merge', state: 'pending' },
  },
  groups: [
    { id: 'g1', ws: 'w1', name: '订单导出功能', icon: '📦', state: 'running', unread: 0, time: '刚刚', owner: 'claude-opus-5.5',
      perm: 'default', cost: 3.42, budget: 20, rounds: 4,
      // worktree: [成员, 仓库, 分支, 状态 active|merged, 改动文件数]
      worktrees: [
        ['codex-6.2-sol', 'shop-api', 'agentchat/g1/codex-6.2-sol', 'merged', 6],
        ['claude-fable-5.2', 'shop-admin-web', 'agentchat/g1/claude-fable-5.2', 'active', 3],
      ],
      members: [['claude-opus-5.5','high','idle'], ['codex-6.2-sol','xhigh','idle'], ['claude-fable-5.2','medium','busy'], ['kiro','default','idle']],
      tasks: [
        ['done', '方案设计：异步导出 + S3 存储', 'claude-opus-5.5'],
        ['done', '后端 /export 接口与任务队列', 'codex-6.2-sol'],
        ['run',  '前端导出按钮与进度轮询', 'claude-fable-5.2'],
        ['todo', '集成测试与回归', 'kiro'],
      ] },
    { id: 'g2', ws: 'w1', name: '支付回调偶发 500', icon: '🐞', state: 'need-user', unread: 2, time: '3 分钟前', owner: 'codex-6.2-astra',
      perm: 'default', cost: 1.18, budget: 10, rounds: 3, worktrees: [],
      members: [['codex-6.2-astra','high','idle'], ['claude-opus-5.5','xhigh','idle'], ['grok','think','idle']],
      tasks: [['done','复现与日志定位','grok'], ['done','根因：幂等键竞争','claude-opus-5.5'], ['stuck','选择修复方案（等待用户决策）','你']] },
    { id: 'g3', ws: 'w1', name: '商品搜索改 ES', icon: '🔍', state: 'done', unread: 0, time: '昨天', owner: 'claude-opus-5.5',
      perm: 'full', cost: 8.90, budget: 30, rounds: 0, worktrees: [],
      members: [['claude-opus-5.5','high','idle'], ['codex-6.2-astra','high','idle'], ['kiro','default','idle']],
      tasks: [['done','索引设计','claude-opus-5.5'], ['done','同步任务','codex-6.2-astra'], ['done','压测','kiro']] },
    { id: 'g4', ws: 'w1', name: '新群聊', icon: '💬', state: 'idle', unread: 0, time: '周一', owner: 'claude-fable-5.2',
      perm: 'default', cost: 0, budget: 10, rounds: 0, worktrees: [],
      members: [['claude-fable-5.2','medium','idle'], ['codex-6.2-sol','high','idle']], tasks: [] },
    { id: 'g5', ws: 'w2', name: '暗色主题', icon: '🌙', state: 'running', unread: 1, time: '1 分钟前', owner: 'claude-sonnet-5.5',
      perm: 'full', cost: 0.64, budget: 5, rounds: 1, worktrees: [['claude-sonnet-5.5', 'blog', 'agentchat/g5/claude-sonnet-5.5', 'active', 4]],
      members: [['claude-sonnet-5.5','high','busy'], ['kiro','default','idle']], tasks: [['run','CSS 变量重构','claude-sonnet-5.5']] },
    { id: 'g6', ws: 'w3', name: '每日报表迁移', icon: '📊', state: 'need-user', unread: 1, time: '10 分钟前', owner: 'codex-6.2-sol',
      perm: 'default', cost: 0.37, budget: 10, rounds: 2, worktrees: [],
      members: [['codex-6.2-sol','high','idle'], ['claude-opus-5.5','high','idle']], tasks: [['stuck','安装 dbt-postgres（等待审批）','你']] },
    { id: 'g7', ws: 'w4', name: '公会战掉线重连', icon: '⚔', state: 'need-user', unread: 3, time: '5 分钟前', owner: 'claude-opus-5.5',
      perm: 'default', cost: 5.12, budget: 20, rounds: 6,
      worktrees: [
        ['codex-6.2-sol', 'server', 'agentchat/g7/codex-6.2-sol', 'merged', 5],
        ['claude-fable-5.2', 'client-unity', 'agentchat/g7/claude-fable-5.2', 'merged', 7],
      ],
      members: [['claude-opus-5.5','high','idle'], ['codex-6.2-sol','high','idle'], ['claude-fable-5.2','high','idle'],
                ['策划-小王','','idle'], ['客户端-阿杰','','idle']],
      tasks: [['done','确认重连规则（策划）','策划-小王'], ['done','服务端会话保持 60s','codex-6.2-sol'], ['done','客户端断线重连 UI','claude-fable-5.2'],
              ['done','合并两个 worktree','claude-opus-5.5'], ['stuck','推送合并分支（等待审批）','你']] },
  ],
  // 消息: [from, text, extra]   from = 'me' | 'sys' | agentId
  messages: {
    g1: [
      ['sys', '你创建了群聊，群主为 @claude-opus-5.5'],
      ['me', '后台需要一个订单导出功能：按筛选条件导出 CSV，数据量可能到 50 万行，不能卡住页面。'],
      ['claude-opus-5.5', '收到。50 万行同步导出会超时，方案定为：\n1. 后端异步任务生成 CSV，存对象存储，返回 taskId\n2. 前端轮询进度，完成后下载\n\n分工：\n@codex-6.2-sol 负责 shop-api 的 /export 接口与任务队列\n@claude-fable-5.2 负责 shop-admin-web 的导出按钮与进度条（等接口定好再开工）\n@kiro 最后做集成测试', { tools: ['读取 D:\\docs\\shop-spec\\order.md', '读取 D:\\code\\shop-api\\src\\order\\*.ts'] }],
      ['codex-6.2-sol', '接口已完成：\n`POST /api/orders/export` → `{ taskId }`\n`GET /api/orders/export/:taskId` → `{ progress, url }`\n单测 12 个全部通过。', { tools: ['编辑 shop-api/src/order/export.controller.ts', '新建 shop-api/src/jobs/export.job.ts', '运行 npm test — 12 passed'] }],
      ['sys', '⚠ 群主检测到：@codex-6.2-sol 交付结果后未指定下一位处理者，10 秒无人认领，已唤起群主', { kind: 'alert' }],
      ['claude-opus-5.5', '接口已就绪，按计划进入前端阶段。\n@claude-fable-5.2 请基于上面两个接口开始实现，轮询间隔 2 秒，失败时给出重试按钮。', { owner: true }],
      ['claude-fable-5.2', '好的，开始实现。', {}],
    ],
    g2: [
      ['me', '线上支付回调偶尔 500，帮我查一下。'],
      ['codex-6.2-astra', '@grok 先拉最近 24 小时的错误日志定位；@claude-opus-5.5 看代码层面的可能原因。'],
      ['grok', '500 都集中在同一订单的并发回调上，间隔 < 50ms。', { tools: ['读取 logs/payment-2026-*.log'] }],
      ['claude-opus-5.5', '根因：幂等检查与写入不在同一事务里，并发回调同时通过检查后，第二次插入撞唯一索引。\n两种修法：\nA. 数据库唯一约束 + 捕获冲突返回 200（改动小）\nB. Redis 分布式锁（需要新增依赖）'],
      ['codex-6.2-astra', '两种方案都可行，但 B 引入新基础设施，属于架构决策，需要用户确认。\n@你 请选择修复方案：', { owner: true, action: ['采用方案 A', '采用方案 B'] }],
    ],
    g3: [
      ['me', '商品搜索改成 Elasticsearch。'],
      ['claude-opus-5.5', '已全部完成：索引、增量同步、压测（P99 38ms）。\n@你 需求已解决，请验收。', { owner: true }],
      ['sys', '✓ 群主已将本群标记为完成', { kind: 'ok' }],
    ],
    g4: [['sys', '你创建了群聊，群主为 @claude-fable-5.2。发布你的需求吧']],
    g5: [['me', '博客加一个暗色主题切换。'], ['claude-sonnet-5.5', '先把颜色抽成 CSS 变量，再加切换。正在处理…']],
    g6: [
      ['me', '把每日报表从 cron 脚本迁到 dbt。'],
      ['codex-6.2-sol', '迁移需要 dbt 的 Postgres 适配器，本机未安装，准备安装。', { owner: true, tools: ['读取 D:\\data\\etl\\daily_report.py'] }],
      ['approval', 'a1'],
    ],
    g7: [
      ['sys', '你邀请 @策划-小王 @客户端-阿杰 加入了群聊'],
      ['me', '公会战中途掉线后回不来，玩家投诉很多。@策划-小王 你说下期望的规则。'],
      ['策划-小王', '掉线 60 秒内重连要回到原战场，血量和技能 CD 保持；超过 60 秒判负。'],
      ['claude-opus-5.5', '明白。服务端和客户端可以并行，各自在独立 worktree 里写：\n@codex-6.2-sol 服务端：战斗会话保留 60 秒，重连时下发完整快照（写任务）\n@claude-fable-5.2 客户端：断线检测、重连倒计时 UI、快照恢复（写任务）\n@客户端-阿杰 客户端的网络层封装你最熟，麻烦帮忙看一下 @claude-fable-5.2 的改动', { owner: true }],
      ['codex-6.2-sol', '服务端完成，会话保持与快照接口已加，单测 9 个通过。', { tools: ['worktree agentchat/g7/codex-6.2-sol · 改动 5 个文件', '运行 go test ./battle/... — 9 passed'] }],
      ['claude-fable-5.2', '客户端完成：断线 3 秒弹出重连倒计时，重连后按快照恢复。', { tools: ['worktree agentchat/g7/claude-fable-5.2 · 改动 7 个文件'] }],
      ['客户端-阿杰', '看过了，重连时要先清掉旧的心跳协程，否则会双发。已经在群里说了，其他没问题。'],
      ['claude-fable-5.2', '已修复心跳协程重复的问题。', { tools: ['编辑 client-unity/Assets/Net/Heartbeat.cs'] }],
      ['claude-opus-5.5', '两个 worktree 已合并到 `agentchat/g7/merge`，无冲突。准备推送到远端供 CI 跑全量测试。', { owner: true, tools: ['git merge agentchat/g7/codex-6.2-sol — OK', 'git merge agentchat/g7/claude-fable-5.2 — OK'] }],
      ['approval', 'a2'],
    ],
  },
  notifs: [
    { g: 'g2', ico: '🙋', txt: '「支付回调偶发 500」需要你选择修复方案', time: '3 分钟前', unread: true },
    { g: 'g7', ico: '🛡', txt: '「公会战掉线重连」待审批：git push', time: '5 分钟前', unread: true },
    { g: 'g6', ico: '🛡', txt: '「每日报表迁移」待审批：安装依赖', time: '10 分钟前', unread: true },
    { g: 'g1', ico: '👑', txt: '「订单导出功能」群主接管了无人认领的消息', time: '1 分钟前', unread: false },
    { g: 'g3', ico: '✅', txt: '「商品搜索改 ES」已完成，等待验收', time: '昨天', unread: false },
  ],
};

// ===== 工具 =====
const $ = s => document.querySelector(s);
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ws = () => db.workspaces.find(w => w.id === db.activeWs);
const grp = () => db.groups.find(g => g.id === db.activeGroup);
const avatar = (id, cls = '', g = null) => {
  if (id === 'me') return `<span class="avatar ${cls}" style="background:var(--pri)">我</span>`;
  const a = who(id);
  const crown = g && g.owner === id ? '<span class="crown">👑</span>' : '';
  return `<span class="avatar ${cls}" style="background:${a.color}" title="${id}">${a.abbr}${crown}</span>`;
};
const fmt = text => esc(text)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/@([\w.\-一-龥]+?)(?=[\s，。、：:；;,()（）]|$)/g, '<span class="mention">@$1</span>');
const stateIcon = s => s === 'running' ? '<span class="spin"></span>' : s === 'need-user' ? '🙋' : s === 'done' ? '✓' : '○';

// ===== 渲染：工作区与群列表 =====
function renderRail() {
  const html = db.workspaces.map(w => {
    const alert = db.groups.some(g => g.ws === w.id && g.state === 'need-user');
    return `<button class="ws-item ${w.id === db.activeWs ? 'on' : ''}" data-ws="${w.id}" title="${w.name}">${w.abbr}${alert ? '<span class="dot"></span>' : ''}</button>`;
  }).join('');
  $('#wsRail').innerHTML = html + '<div class="ws-sep"></div><button class="ws-item add" id="addWs" title="新建工作区">＋</button>';
}

function renderGroups() {
  const w = ws();
  $('#wsName').textContent = w.name;
  $('#wsDirs').textContent = `${w.dirs.length} 个工作目录`;
  const order = { 'need-user': 0, running: 1, idle: 2, done: 3 };
  const list = db.groups.filter(g => g.ws === w.id && (db.filter === 'all' || g.state === db.filter))
    .sort((a, b) => order[a.state] - order[b.state]);
  $('#groupList').innerHTML = list.map(g => {
    const msgs = db.messages[g.id] || [];
    const last = msgs[msgs.length - 1];
    const lastTxt = !last ? '' : last[0] === 'approval' ? '🛡 待审批：' + db.approvals[last[1]].kind
      : (last[0] === 'me' ? '我: ' : last[0] === 'sys' ? '' : last[0] + ': ') + last[1].split('\n')[0];
    const cls = { running: 'c-run', 'need-user': 'c-warn', done: 'c-ok', idle: 'c-mute' }[g.state];
    return `<li class="g-item ${g.state} ${g.id === db.activeGroup ? 'on' : ''}" data-g="${g.id}">
      <div class="g-icon">${g.icon}</div>
      <div class="g-body">
        <div class="g-top"><span class="g-name">${esc(g.name)}</span><span class="g-time">${g.time}</span></div>
        <div class="g-last">${esc(lastTxt)}</div>
        <div class="g-state ${cls}">${stateIcon(g.state)} ${STATE_TXT[g.state]}
          ${g.unread ? `<span class="unread" style="margin-left:auto">${g.unread}</span>` : ''}</div>
      </div></li>`;
  }).join('') || '<li class="c-mute" style="padding:20px;text-align:center">没有群聊</li>';
}

// ===== 渲染：聊天区 =====
function renderChat() {
  const g = grp();
  if (!g) {
    $('#permBtn').innerHTML = ''; $('#permBtn').className = 'perm-btn';
    $('#groupTitle').value = ''; $('#groupStatus').className = 'status-pill'; $('#groupStatus').innerHTML = '';
    $('#memberStack').innerHTML = ''; $('#ownerBar').innerHTML = '本工作区还没有群聊';
    $('#messages').innerHTML = '<div class="sys">点击左侧「＋ 新建群聊」开始</div>';
    return;
  }
  $('#groupTitle').value = g.name;
  $('#groupStatus').className = 'status-pill ' + g.state;
  $('#groupStatus').innerHTML = stateIcon(g.state) + ' ' + STATE_TXT[g.state];
  $('#memberStack').innerHTML = g.members.slice(0, 5).map(m => avatar(m[0], 'sm', g)).join('');
  $('#hintOwner').textContent = '@' + g.owner;
  const busy = g.members.filter(m => m[2] === 'busy').map(m => m[0]);
  $('#ownerBar').innerHTML = `👑 群主 <b>${g.owner}</b> 正在监控本群 · ` +
    (busy.length ? `<span class="c-run">${busy.join('、')} 处理中</span>` : '当前无成员在处理') +
    ` · 无人认领 ${LIMITS.idleSec}s 后介入 · <span title="无人类发言时 AI 连续轮次，达到上限自动暂停">自主轮次 ${g.rounds}/${LIMITS.maxRounds}</span>` +
    ` · <span title="达到预算自动暂停">花费 $${g.cost.toFixed(2)} / $${g.budget}</span>`;
  $('#permBtn').innerHTML = `🛡 ${PERM[g.perm].label}`;
  $('#permBtn').className = 'perm-btn ' + g.perm;

  const box = $('#messages');
  box.innerHTML = (db.messages[g.id] || []).map(([from, text, ex = {}]) => {
    if (from === 'sys') return `<div class="sys ${ex.kind || ''}">${fmt(text)}</div>`;
    if (from === 'approval') return approvalCard(text, g);
    const mine = from === 'me';
    const m = g.members.find(x => x[0] === from);
    const isOwner = g.owner === from;
    const meta = mine ? '<b>你</b>' :
      `<b>${from}</b>${isOwner ? '<span class="tag owner">群主</span>' : ''}${m && m[1] ? `<span class="tag">${m[1]}</span>` : ''}${who(from).human ? '<span class="tag human">人类</span>' : ''}<span>${who(from).client}</span>`;
    const tools = (ex.tools || []).map(t => `<div class="tool"><span class="c-ok">✓</span>${esc(t)}</div>`).join('');
    const action = ex.action && g.state === 'need-user' ? `<div class="action-card"><p>等待你的决定</p><div class="btns">${
      ex.action.map((a, i) => `<button class="btn ${i ? 'ghost' : 'primary'}" data-act="${esc(a)}">${esc(a)}</button>`).join('')}</div></div>` : '';
    return `<div class="msg ${mine ? 'mine' : ''} ${ex.owner ? 'owner-msg' : ''}">
      ${avatar(from, '', g)}
      <div class="msg-main"><div class="msg-meta">${meta}</div><div class="bubble">${fmt(text)}</div>${tools}${action}</div></div>`;
  }).join('') + busy.map(b => `<div class="typing">${avatar(b, 'sm', g)} ${b} 正在工作 <i></i><i></i><i></i></div>`).join('');
  box.scrollTop = box.scrollHeight;
}

// 审批卡片：只有创建者能操作；完全授权档位下不会产生
function approvalCard(aid, g) {
  const a = db.approvals[aid];
  const head = `<div class="ap-head">🛡 <b>${a.by}</b> 请求执行危险操作 <span class="tag warn">${a.kind}</span></div><pre class="ap-cmd">${esc(a.cmd)}</pre>`;
  const body = a.state === 'pending'
    ? `<div class="btns"><button class="btn primary" data-ap="${aid}" data-v="once">允许一次</button>
       <button class="btn ghost" data-ap="${aid}" data-v="always">本群始终允许「${a.kind}」</button>
       <button class="btn ghost danger" data-ap="${aid}" data-v="deny">拒绝</button></div>
       <small>仅创建者可审批 · 当前档位：${PERM[g.perm].label}</small>`
    : `<div class="ap-res ${a.state}">${{ once: '✓ 你已允许一次', always: `✓ 你已设为本群始终允许「${a.kind}」`, deny: '✕ 你已拒绝' }[a.state]}</div>`;
  return `<div class="approval ${a.state}">${head}${body}</div>`;
}

function permModal() {
  const g = grp();
  if (!g) return;
  modal(`<h3>群权限档位</h3><div class="sub">「${esc(g.name)}」· 仅创建者可修改，立即生效</div>
    ${Object.entries(PERM).map(([k, p]) => `<label class="perm-opt ${g.perm === k ? 'on' : ''}" data-perm="${k}">
      <input type="radio" name="perm" ${g.perm === k ? 'checked' : ''}><div><b>${p.label}</b><small>${p.desc}</small></div></label>`).join('')}
    <div class="perm-warn">危险操作：删除文件、git push / 强制推送、改写历史（reset --hard 等）、安装依赖、联网下载、白名单外的命令</div>
    <div class="modal-foot"><button class="btn ghost" data-close>关闭</button></div>`);
  $('#modal').onclick = e => {
    const o = e.target.closest('[data-perm]');
    if (o && o.dataset.perm !== g.perm) {
      g.perm = o.dataset.perm;
      push(g.id, ['sys', `你将本群权限调整为「${PERM[g.perm].label}」`, g.perm === 'full' ? { kind: 'alert' } : {}]);
      if (g.perm === 'full') Object.entries(db.approvals).forEach(([id, a]) => { if (a.g === g.id && a.state === 'pending') decide(id, 'once'); });
      closeModal(); render();
    }
    if (e.target.hasAttribute('data-close')) closeModal();
  };
}

function decide(aid, v) {
  const a = db.approvals[aid], g = db.groups.find(x => x.id === a.g);
  a.state = v;
  db.notifs.forEach(n => { if (n.g === g.id) n.unread = false; });
  const stuck = g.tasks.find(t => t[0] === 'stuck');
  if (v === 'deny') {
    if (stuck) stuck[2] = g.owner;
    push(g.id, ['sys', `已拒绝，群主 @${g.owner} 将调整方案`]);
    return simulate(g, '危险操作被拒绝，请换一种方案');
  }
  if (stuck) { stuck[0] = 'done'; stuck[2] = '你'; }
  g.members.find(m => m[0] === a.by)[2] = 'busy'; g.state = 'running'; render();
  setTimeout(() => {
    const done = { 'git push': '已推送，CI 全量测试 214/214 通过。需求已解决，@你 请验收。', '安装依赖': '依赖已安装，dbt 模型迁移完成，3 张报表与旧脚本结果逐行一致。@你 请验收。' }[a.kind];
    push(g.id, [a.by, done, { owner: a.by === g.owner, tools: [a.cmd + ' — OK'] }]);
    push(g.id, ['sys', '✓ 群主已将本群标记为完成', { kind: 'ok' }]);
    g.members.forEach(m => m[2] = 'idle'); g.state = 'done'; g.worktrees.forEach(w => w[3] = 'merged');
    if (db.activeGroup !== g.id) g.unread++;
    toast('✅ ' + g.name, '需求已解决，请验收', 'ok', g.id);
    render();
  }, 1800);
}

// ===== 渲染：右侧面板 =====
function renderPanel() {
  const g = grp();
  $('#dirList').innerHTML = ws().dirs.map(d => `<li>📁 ${esc(d)}</li>`).join('');
  if (!g) { $('#taskList').innerHTML = $('#memberList').innerHTML = $('#memberCount').textContent = ''; return; }
  const ico = { done: '<span class="c-ok">✓</span>', run: '<span class="spin"></span>', todo: '<span class="c-mute">○</span>', stuck: '<span class="c-warn">!</span>' };
  $('#taskList').innerHTML = g.tasks.map(([s, t, who]) =>
    `<li class="${s}"><span class="t-ico">${ico[s]}</span><div class="t-body">${esc(t)}<div class="t-who">${s === 'stuck' ? '阻塞 · 等待 ' : ''}${who}</div></div></li>`
  ).join('') || '<li class="c-mute">群主将在你发布需求后拆解任务</li>';
  $('#memberCount').textContent = g.members.length + 1 + ' 人';
  $('#memberList').innerHTML = `<li>${avatar('me')}<div class="m-info"><div class="m-name">你</div><div class="m-sub">创建者 · 审批与权限</div></div></li>` +
    g.members.map(([id, effort, st]) => {
      if (HUMANS[id]) return `<li>${avatar(id)}<div class="m-info"><div class="m-name">${id}</div><div class="m-sub">${HUMANS[id].client} · 成员 · 在线</div></div></li>`;
      const a = AGENTS[id];
      const opts = a.efforts.map(e => `<option ${e === effort ? 'selected' : ''}>${e}</option>`).join('');
      return `<li>${avatar(id, '', g)}<div class="m-info"><div class="m-name">${id}</div>
        <div class="m-sub">${a.client} · effort <select class="eff" data-id="${id}">${opts}</select> · ${st === 'busy' ? '<span class="c-run">工作中</span>' : '空闲'}</div></div>
        ${g.owner === id ? '' : `<button class="m-act" data-owner="${id}">设为群主</button>`}</li>`;
    }).join('');
  $('#wtList').innerHTML = g.worktrees.map(([m, repo, br, st, n]) =>
    `<li><div class="wt-top">${avatar(m, 'sm', g)}<b>${repo}</b><span class="wt-st ${st}">${st === 'active' ? '写入中' : '已合并'}</span></div>
     <div class="wt-br">${esc(br)} · ${n} 个文件</div></li>`
  ).join('') || '<li class="c-mute">暂无写任务；只读任务直接在主目录运行</li>';
}

function renderNotifs() {
  const n = db.notifs.filter(x => x.unread).length;
  $('#bellBadge').textContent = n || '';
  $('#notifPanel').innerHTML = `<h5>通知 <button class="c-mute" id="readAll">全部已读</button></h5>` +
    db.notifs.map((x, i) => `<div class="n-item ${x.unread ? 'unread' : ''}" data-n="${i}"><span class="n-ico">${x.ico}</span><div><p>${esc(x.txt)}</p><small>${x.time}</small></div></div>`).join('');
}

function render() { renderRail(); renderGroups(); renderChat(); renderPanel(); renderNotifs(); }

function toast(title, body, kind = '', gid = null) {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.innerHTML = `<b>${esc(title)}</b><span>${esc(body)}</span>`;
  el.onclick = () => { if (gid) openGroup(gid); el.remove(); };
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function openGroup(id) {
  const g = db.groups.find(x => x.id === id);
  db.activeWs = g.ws; db.activeGroup = id; g.unread = 0;
  db.notifs.forEach(n => { if (n.g === id) n.unread = false; });
  render();
}

function push(gid, msg) { (db.messages[gid] ||= []).push(msg); }

// 模拟 AI 回复：未 @ 时由群主接手；被 @ 的个体按需回答
// @ 了人类：只发通知，不模拟回复
function simulate(g, text) {
  const all = g.members.map(m => m[0]);
  const humans = all.filter(id => HUMANS[id] && text.includes('@' + id));
  humans.forEach(h => push(g.id, ['sys', `已通知 @${h}（对方会在浏览器收到提醒）`]));
  const mentioned = all.filter(id => AGENTS[id] && text.includes('@' + id));
  const targets = mentioned.length ? mentioned : humans.length ? [] : [g.owner];
  if (!targets.length) return render();
  g.state = 'running';
  targets.forEach(t => { g.members.find(m => m[0] === t)[2] = 'busy'; });
  render();
  targets.forEach((t, i) => setTimeout(() => {
    const isOwner = t === g.owner && !mentioned.length;
    const others = all.filter(x => x !== g.owner && AGENTS[x]);
    g.rounds = Math.min(g.rounds + 1, LIMITS.maxRounds); g.cost += 0.08 + Math.random() * 0.2;
    const reply = isOwner && g.tasks.length
      ? `收到你的决定，继续推进。\n${others[0] ? '@' + others[0] + ' 请按该方案实施，完成后回报。' : '我来实施。'}`
      : isOwner
      ? `收到需求，我来统筹。\n初步拆分：\n1. ${others[0] ? '@' + others[0] + ' 负责方案与实现' : '我自己先做方案'}\n${others[1] ? '2. @' + others[1] + ' 负责评审与测试' : ''}\n有不确定的地方我会 @你 确认。`
      : `收到，这部分我来处理。完成后会同步给 @${g.owner}。`;
    push(g.id, [t, reply, { owner: isOwner }]);
    g.members.find(m => m[0] === t)[2] = 'idle';
    if (isOwner && !g.tasks.length) {
      g.tasks = others.slice(0, 2).map((o, k) => [k ? 'todo' : 'run', k ? '评审与测试' : '方案与实现', o]);
      if (others[0]) g.members.find(m => m[0] === others[0])[2] = 'busy';
    }
    if (db.activeGroup !== g.id) { g.unread++; toast(g.name, `${t} 回复了`, '', g.id); }
    render();
  }, 1400 + i * 900));
}

function send() {
  const ta = $('#input');
  const text = ta.value.trim();
  const g = grp();
  if (!text || !g) return;
  push(g.id, ['me', text]);
  g.rounds = 0; // 人类发言重置自主轮次
  ta.value = ''; closeMention();
  simulate(g, text);
}

// ===== @ 提及 =====
let mIdx = 0, mList = [];
function openMention(q) {
  const g = grp();
  if (!g) return;
  mList = g.members.map(m => m[0]).filter(id => id.toLowerCase().includes(q.toLowerCase()));
  if (!mList.length) return closeMention();
  mIdx = Math.min(mIdx, mList.length - 1);
  $('#mentionPop').innerHTML = '<h6>本群成员 · ↑↓ 选择 · Enter 确认</h6>' + mList.map((id, i) => {
    const m = g.members.find(x => x[0] === id);
    return `<div class="m-opt ${i === mIdx ? 'on' : ''}" data-m="${id}">${avatar(id, 'sm', g)}<div><b>${id}</b><small>${who(id).client}${m[1] ? ' · ' + m[1] : ''}${HUMANS[id] ? ' · 人类' : ''}${g.owner === id ? ' · 群主' : ''}</small></div>${m[2] === 'busy' ? '<span class="spin"></span>' : ''}</div>`;
  }).join('');
  $('#mentionPop').classList.add('open');
}
function closeMention() { $('#mentionPop').classList.remove('open'); mList = []; mIdx = 0; }
function pickMention(id) {
  const ta = $('#input');
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos).replace(/@[^\s@]*$/, '@' + id + ' ');
  ta.value = before + ta.value.slice(pos);
  ta.selectionStart = ta.selectionEnd = before.length;
  ta.focus(); closeMention();
}

// ===== 弹窗 =====
function modal(html) { $('#modal').innerHTML = html; $('#modalMask').classList.add('open'); }
function closeModal() { $('#modalMask').classList.remove('open'); }

function agentPicker(selected, owner, excluded = []) {
  const byProv = {};
  Object.entries(AGENTS).filter(([id]) => !excluded.includes(id)).forEach(([id, a]) => (byProv[a.provider] ||= []).push(id));
  return Object.entries(byProv).map(([p, ids]) => `<div class="provider">${p}</div><div class="agent-grid">${
    ids.map(id => `<div class="agent-card ${selected.includes(id) ? 'on' : ''}" data-pick="${id}">${avatar(id, 'sm')}
      <div><b>${id}</b><small>${AGENTS[id].client}</small></div>
      ${owner !== null ? `<span class="own ${owner === id ? 'on' : ''}" data-own="${id}">👑</span>` : ''}</div>`).join('')}</div>`).join('');
}

function newGroupModal() {
  let sel = ['claude-opus-5.5', 'codex-6.2-sol'], owner = 'claude-opus-5.5', perm = 'default';
  const draw = () => modal(`<h3>新建群聊</h3><div class="sub">工作区：${esc(ws().name)} · 成员可操作该工作区全部 ${ws().dirs.length} 个目录</div>
    <div class="field"><label>群名称（可随时修改，可重名）</label><input type="text" id="ngName" value="${esc($('#ngName')?.value || '')}" placeholder="例如：用户登录改造"></div>
    <div class="field"><label>选择 AI 成员 · 点 👑 指定群主（不指定则默认第一个）</label>${agentPicker(sel, owner)}</div>
    <div class="field"><label>权限档位（之后可在群顶部随时修改）</label><div class="seg">${Object.entries(PERM).map(([k, p]) =>
      `<button class="${perm === k ? 'on' : ''}" data-np="${k}" title="${p.desc}">${p.label}</button>`).join('')}</div><small>${PERM[perm].desc}</small></div>
    <div class="modal-foot"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="ngOk">创建</button></div>`);
  draw();
  $('#modal').onclick = e => {
    const own = e.target.closest('[data-own]'), pick = e.target.closest('[data-pick]');
    const np = e.target.closest('[data-np]');
    if (np) { perm = np.dataset.np; return draw(); }
    if (own) { owner = own.dataset.own; if (!sel.includes(owner)) sel.push(owner); return draw(); }
    if (pick) { const id = pick.dataset.pick; sel = sel.includes(id) ? sel.filter(x => x !== id) : [...sel, id]; if (!sel.includes(owner)) owner = sel[0] || ''; return draw(); }
    if (e.target.id === 'ngOk') {
      if (!sel.length) return toast('至少选择一个 AI 成员', '群主需要从成员中产生', 'warn');
      const id = 'g' + Date.now();
      const name = $('#ngName').value.trim() || '新群聊';
      db.groups.push({ id, ws: db.activeWs, name, icon: '💬', state: 'idle', unread: 0, time: '刚刚', owner,
        perm, cost: 0, budget: 10, rounds: 0, worktrees: [],
        members: sel.map(a => [a, AGENTS[a].efforts.includes('high') ? 'high' : AGENTS[a].efforts[0], 'idle']), tasks: [] });
      db.messages[id] = [['sys', `你创建了群聊，群主为 @${owner}。发布你的需求吧`]];
      closeModal(); openGroup(id); $('#input').focus();
    }
    if (e.target.hasAttribute('data-close')) closeModal();
  };
}

function addMemberModal() {
  const g = grp();
  if (!g) return toast('请先选择或新建群聊', '成员需要加入具体群聊', 'warn');
  let sel = [];
  const inGroup = g.members.map(m => m[0]);
  const humans = Object.keys(HUMANS).filter(h => !inGroup.includes(h));
  const draw = () => modal(`<h3>添加成员</h3><div class="sub">「${esc(g.name)}」· 入群后可读取完整群聊上下文</div>
    ${agentPicker(sel, null, inGroup) || '<p class="c-mute">所有模型都已在群里</p>'}
    <div class="provider">同事（人类成员）</div>
    <div class="agent-grid">${humans.map(h => `<div class="agent-card ${sel.includes(h) ? 'on' : ''}" data-pick="${h}">${avatar(h, 'sm')}<div><b>${h}</b><small>${HUMANS[h].client}</small></div></div>`).join('')}</div>
    <div class="invite"><span>邀请新同事：</span><code>http://192.168.1.20:5173/join/7f3k-q9xa</code><button class="btn ghost" id="copyInv">复制链接</button></div>
    <small>链接 24 小时内有效、仅可使用一次；同事无需安装任何 CLI，AI 都在你的电脑上运行</small>
    <div class="modal-foot"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="amOk">添加</button></div>`);
  draw();
  $('#modal').onclick = e => {
    const pick = e.target.closest('[data-pick]');
    if (pick) { const id = pick.dataset.pick; sel = sel.includes(id) ? sel.filter(x => x !== id) : [...sel, id]; return draw(); }
    if (e.target.id === 'copyInv') return toast('已复制邀请链接', '发给同事，对方在浏览器打开即可加入');
    if (e.target.id === 'amOk') {
      sel.forEach(a => { g.members.push([a, AGENTS[a] ? AGENTS[a].efforts[0] : '', 'idle']); push(g.id, ['sys', `你邀请 @${a} 加入了群聊`]); });
      closeModal(); render();
    }
    if (e.target.hasAttribute('data-close')) closeModal();
  };
}

function wsModal(isNew) {
  const w = isNew ? { name: '', dirs: [''] } : ws();
  let dirs = [...w.dirs];
  const draw = () => modal(`<h3>${isNew ? '新建工作区' : '工作区设置'}</h3><div class="sub">工作区下所有群聊里的 AI 都可以操作这些目录</div>
    <div class="field"><label>名称</label><input type="text" id="wsN" value="${esc(w.name)}"></div>
    <div class="field"><label>工作目录（至少一个）</label>${dirs.map((d, i) => `<div class="dir-row field"><input type="text" data-dir="${i}" value="${esc(d)}" placeholder="D:\\code\\project"><button class="btn ghost" data-rm="${i}">✕</button></div>`).join('')}
      <button class="btn ghost" id="addDir">＋ 添加目录</button></div>
    <div class="modal-foot"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="wsOk">保存</button></div>`);
  draw();
  const sync = () => document.querySelectorAll('[data-dir]').forEach(i => dirs[i.dataset.dir] = i.value);
  $('#modal').onclick = e => {
    if (e.target.id === 'addDir') { sync(); dirs.push(''); return draw(); }
    if (e.target.dataset.rm) { sync(); dirs.splice(+e.target.dataset.rm, 1); return draw(); }
    if (e.target.id === 'wsOk') {
      sync(); dirs = dirs.map(d => d.trim()).filter(Boolean);
      const name = $('#wsN').value.trim();
      if (!name || !dirs.length) return toast('名称和工作目录必填', '每个工作区至少一个目录', 'warn');
      if (isNew) {
        const id = 'w' + Date.now();
        db.workspaces.push({ id, name, abbr: name[0], dirs });
        db.activeWs = id; db.activeGroup = null;
      } else { w.name = name; w.dirs = dirs; }
      closeModal(); render();
      if (isNew) newGroupModal();
    }
    if (e.target.hasAttribute('data-close')) closeModal();
  };
}

// ===== 事件 =====
document.addEventListener('click', e => {
  const t = e.target;
  const wsBtn = t.closest('[data-ws]');
  if (wsBtn) { db.activeWs = wsBtn.dataset.ws; db.activeGroup = db.groups.find(g => g.ws === db.activeWs)?.id || null; return render(); }
  if (t.closest('#addWs')) return wsModal(true);
  if (t.closest('#wsSettings')) return wsModal(false);
  const gi = t.closest('[data-g]'); if (gi) return openGroup(gi.dataset.g);
  const f = t.closest('[data-f]');
  if (f) { db.filter = f.dataset.f; document.querySelectorAll('#filterTabs button').forEach(b => b.classList.toggle('on', b === f)); return renderGroups(); }
  if (t.closest('#newGroupBtn')) return newGroupModal();
  if (t.closest('#addMemberBtn')) return addMemberModal();
  if (t.closest('#permBtn')) return permModal();
  const ap = t.closest('[data-ap]'); if (ap) return decide(ap.dataset.ap, ap.dataset.v);
  if (t.closest('#bellBtn')) return $('#notifPanel').classList.toggle('open');
  if (t.id === 'readAll') { db.notifs.forEach(n => n.unread = false); return renderNotifs(); }
  const ni = t.closest('[data-n]');
  if (ni) { $('#notifPanel').classList.remove('open'); return openGroup(db.notifs[ni.dataset.n].g); }
  if (!t.closest('.bell-wrap')) $('#notifPanel').classList.remove('open');
  const mo = t.closest('[data-m]'); if (mo) return pickMention(mo.dataset.m);
  if (t.dataset.owner) {
    const g = grp(); g.owner = t.dataset.owner;
    push(g.id, ['sys', `你将 @${g.owner} 设为群主`]); return render();
  }
  if (t.dataset.act) {
    const g = grp(); push(g.id, ['me', t.dataset.act]);
    g.tasks.forEach(x => { if (x[0] === 'stuck') { x[0] = 'done'; x[2] = '你'; } });
    g.tasks.push(['run', '按决定继续执行', g.owner]);
    db.notifs.forEach(n => { if (n.g === g.id) n.unread = false; });
    return simulate(g, t.dataset.act);
  }
  if (t.closest('#sendBtn')) return send();
  if (t === $('#modalMask')) closeModal();
});

document.addEventListener('change', e => {
  if (e.target.classList.contains('eff')) {
    const g = grp(), m = g.members.find(x => x[0] === e.target.dataset.id);
    m[1] = e.target.value; push(g.id, ['sys', `@${m[0]} 的 effort 调整为 ${m[1]}`]); renderChat();
  }
});

$('#groupTitle').addEventListener('change', e => {
  const g = grp(), v = e.target.value.trim();
  if (!v) return (e.target.value = g.name);
  push(g.id, ['sys', `你将群名修改为「${v}」`]); g.name = v; render();
});
$('#groupTitle').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });

const mQuery = ta => (ta.value.slice(0, ta.selectionStart).match(/@([^\s@]*)$/) || [])[1];
$('#input').addEventListener('input', e => { const q = mQuery(e.target); q !== undefined ? openMention(q) : closeMention(); });
$('#input').addEventListener('keydown', e => {
  if (mList.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); mIdx = (mIdx + 1) % mList.length; return openMention(mQuery(e.target)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); mIdx = (mIdx - 1 + mList.length) % mList.length; return openMention(mQuery(e.target)); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return pickMention(mList[mIdx]); }
    if (e.key === 'Escape') return closeMention();
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});

// ===== 实时动态演示：g1 前端完成 → 无人认领 → 群主介入 → 测试 → 完成 =====
function liveDemo() {
  const g = db.groups.find(x => x.id === 'g1');
  const steps = [
    [6000, () => { push('g1', ['claude-fable-5.2', '前端已完成：导出按钮、进度条、失败重试。', { tools: ['编辑 shop-admin-web/src/pages/orders/ExportButton.tsx', '运行 npm run build — OK'] }]);
      g.members[2][2] = 'idle'; g.tasks[2][0] = 'done'; g.rounds++; g.cost += 0.41; }],
    [9000, () => push('g1', ['sys', `⚠ 群主检测到：@claude-fable-5.2 交付结果后未指定下一位处理者，${LIMITS.idleSec} 秒无人认领，已唤起群主`, { kind: 'alert' }])],
    [11000, () => { push('g1', ['claude-opus-5.5', '前后端都已交付。先把前端 worktree 合并回主分支，再进入测试。\n@kiro 请在主目录跑一遍导出全链路的集成测试，覆盖 50 万行场景（只读任务）。',
        { owner: true, tools: ['git merge agentchat/g1/claude-fable-5.2 — OK，无冲突', '已清理 worktree shop-admin-web'] }]);
      g.worktrees[1][3] = 'merged'; g.rounds++; g.cost += 0.22;
      g.members[3][2] = 'busy'; g.tasks[3][0] = 'run';
      db.notifs.unshift({ g: 'g1', ico: '👑', txt: '「订单导出功能」群主接管并分派给 kiro', time: '刚刚', unread: true }); }],
    [17000, () => { push('g1', ['kiro', '集成测试 8/8 通过，50 万行导出耗时 41 秒。', { tools: ['运行 npm run test:e2e — 8 passed'] }]);
      g.members[3][2] = 'idle'; g.tasks[3][0] = 'done'; }],
    [19000, () => { push('g1', ['claude-opus-5.5', '全部任务已完成，需求已解决。\n@你 请验收。', { owner: true }]);
      push('g1', ['sys', '✓ 群主已将本群标记为完成', { kind: 'ok' }]);
      g.state = 'done'; g.members.forEach(m => m[2] = 'idle');
      db.notifs.unshift({ g: 'g1', ico: '✅', txt: '「订单导出功能」已完成，等待验收', time: '刚刚', unread: true });
      toast('✅ 订单导出功能', '群主：需求已解决，请验收', 'ok', 'g1'); }],
  ];
  steps.forEach(([ms, fn]) => setTimeout(() => {
    fn();
    if (db.activeGroup !== 'g1') g.unread++;
    render();
  }, ms));
  setTimeout(() => toast('🙋 支付回调偶发 500', '群主需要你选择修复方案', 'warn', 'g2'), 2500);
}

render();
liveDemo();
