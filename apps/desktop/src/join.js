// In-window server launcher: choose between this computer's local server
// (started lazily on demand) or any remote AgentChat server.
const q = new URLSearchParams(location.search);
const $ = id => document.getElementById(id);
const bridge = window.agentchat;

const showErr = msg => {
  $('err').hidden = !msg;
  $('err').textContent = msg || '';
};
showErr(q.get('error'));
if (q.get('hub')) $('url').value = q.get('hub');

let busy = false;
let state = null;

function setBusy(on, label) {
  busy = on;
  $('btn-local').disabled = on;
  $('btn-local').textContent = on && label === 'local' ? '启动中…' : '进入本机';
  $('go').disabled = on || !$('url').value.trim();
  $('go').textContent = on && label === 'join' ? '连接中…' : '连接';
  for (const b of document.querySelectorAll('#list button')) b.disabled = on;
}

$('url').addEventListener('input', () => {
  if (!busy) $('go').disabled = !$('url').value.trim();
});

$('btn-local').addEventListener('click', async () => {
  if (busy) return;
  showErr('');
  setBusy(true, 'local');
  const res = await bridge.servers.open(null);
  if (res?.error) {
    setBusy(false);
    showErr(res.error);
  }
});

$('f').addEventListener('submit', async e => {
  e.preventDefault();
  if (busy || !$('url').value.trim()) return;
  showErr('');
  setBusy(true, 'join');
  const err = await bridge.join($('url').value);
  if (err) {
    setBusy(false);
    showErr(err);
  }
});

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

function render(s) {
  if (!s) return;
  state = s;
  const tag = $('local-tag');
  if (s.localRunning) {
    tag.hidden = false;
    tag.className = 'tag ok';
    tag.textContent = '运行中';
    $('local-sub').textContent = '本机服务已在后台运行，点击直接进入';
  } else if (s.localInitialized) {
    tag.hidden = s.last !== null;
    tag.className = 'tag';
    tag.textContent = '上次使用';
    $('local-sub').textContent = '点击启动本机服务并进入（未退出会自动登录）';
  } else {
    tag.hidden = true;
    $('local-sub').textContent = '首次使用：启动本机服务并创建管理员账号';
  }

  const list = $('list');
  list.replaceChildren();
  $('saved-wrap').hidden = !s.spaces.length;
  for (const x of s.spaces) {
    const isLast = s.last === x.origin;
    const nodeText = x.paired ? (x.online ? ' · 本机节点在线' : ' · 本机节点未连接') : '';
    const title = el('b', {}, x.name);
    if (isLast) title.append(el('span', { className: 'tag', textContent: '上次使用' }));
    const openBtn = el('button', {
      textContent: '连接',
      onclick: async () => {
        if (busy) return;
        showErr('');
        setBusy(true, 'remote');
        openBtn.textContent = '连接中…';
        const res = await bridge.servers.open(x.origin);
        if (res?.error) {
          openBtn.textContent = '连接';
          setBusy(false);
          showErr(res.error);
        }
      },
    });
    const rmBtn = el('button', {
      className: 'x',
      textContent: '×',
      title: '从列表移除并断开这台服务器',
      onclick: async () => {
        if (busy) return;
        setBusy(true, 'leave');
        try {
          render(await bridge.servers.leave(x.origin));
        } catch {
          setBusy(false);
        }
      },
    });
    list.append(el('li', {},
      el('span', { className: `dot ${x.online ? 'on' : ''}`, title: x.online ? '本机节点在线' : '未连接节点' }),
      el('div', { className: 'meta', title: x.origin }, title, el('small', { textContent: `${x.origin}${nodeText}` })),
      openBtn,
      rmBtn,
    ));
  }
  setBusy(false);
}

bridge.servers.list().then(render);

// ---- local tool diagnostics right on the launcher (zero Hub needed) ----
let envOpen = false;
let envBusy = false;
let envLoaded = false;

function renderEnv(data) {
  const list = $('env-list');
  list.replaceChildren();
  const items = [...(data.agents || []), ...(data.tools || [])];
  const readyCount = (data.agents || []).filter(a => a.ok).length;
  const sum = $('env-summary');
  sum.hidden = false;
  sum.className = readyCount > 0 ? 'tag ok' : 'tag';
  sum.textContent = readyCount > 0 ? `${readyCount} 个 AI 可用` : '未检测到可用 AI';
  for (const t of items) {
    const cls = t.ok ? 'ok' : t.installed ? 'warn' : '';
    const title = el('b', {}, t.label);
    if (t.version) title.append(el('span', { className: 'tag', textContent: `v${String(t.version).replace(/^v/i, '')}` }));
    const meta = el('div', { className: 'env-meta' }, title, el('small', { textContent: t.detail || '' }));
    if (t.path) meta.append(el('code', { textContent: t.path, title: t.path }));
    list.append(el('div', { className: 'env-item' },
      el('span', { className: `env-dot ${cls}`, title: t.ok ? '可用' : t.installed ? '已安装但未就绪' : '未安装' }),
      meta,
    ));
  }
}

async function loadEnv(refresh = false, immediate = false) {
  if (!bridge?.local?.checkEnv) return;
  if (envBusy && !immediate) return;
  if (!immediate) {
    envBusy = true;
    $('btn-env-refresh').disabled = true;
    $('btn-env-refresh').textContent = '检测中…';
    $('env-err').hidden = true;
    if (!envLoaded) {
      $('env-list').replaceChildren(el('p', { className: 'hint', textContent: '正在检测本机 Claude Code、Codex、Kiro、Antigravity、Git 与飞书 CLI…' }));
    }
  }
  try {
    const data = await bridge.local.checkEnv(refresh, immediate);
    envLoaded = true;
    renderEnv(data);
  } catch (e) {
    if (!immediate) {
      $('env-err').hidden = false;
      $('env-err').textContent = String(e?.message || e);
    }
  } finally {
    if (!immediate) {
      envBusy = false;
      $('btn-env-refresh').disabled = false;
      $('btn-env-refresh').textContent = '重新检测';
    }
  }
}

$('btn-env-toggle').addEventListener('click', () => {
  envOpen = !envOpen;
  $('env-panel').hidden = !envOpen;
  $('btn-env-refresh').hidden = !envOpen;
  $('btn-env-toggle').textContent = envOpen ? '收起' : '本机工具检测';
  if (envOpen && !envLoaded) void loadEnv(false);
});

$('btn-env-refresh').addEventListener('click', () => {
  void loadEnv(true);
});

if (bridge?.local?.onModelsChanged) {
  bridge.local.onModelsChanged(() => {
    if (envOpen || envLoaded) void loadEnv(false, true);
  });
}

// ---- incremental OTA update bar on launcher ----
let updState = null;

function renderUpdater(st) {
  if (!st) return;
  updState = st;
  $('upd-ver').textContent = `AgentChat v${st.currentVersion}${st.usingOta ? ' · 增量热更' : ''}`;
  const checkBtn = $('btn-upd-check');
  checkBtn.disabled = st.phase === 'checking' || st.phase === 'downloading';
  checkBtn.textContent = st.phase === 'checking' ? '检查中…' : st.phase === 'downloading' ? `下载中 ${st.progress || 0}%` : '检查更新';

  const banner = $('upd-banner');
  const text = $('upd-text');
  const actBtn = $('btn-upd-act');
  actBtn.disabled = false;
  banner.className = 'upd-bar-wrap';

  if (st.phase === 'ready' && st.availableVersion) {
    banner.hidden = false;
    banner.classList.add('ready');
    text.replaceChildren(el('b', { textContent: `v${st.availableVersion} 已就绪` }), '增量更新包已校验通过，点击重新加载即刻生效');
    actBtn.hidden = false;
    actBtn.disabled = false;
    actBtn.textContent = '重新加载更新';
    actBtn.onclick = () => {
      actBtn.disabled = true;
      actBtn.textContent = '正在重启…';
      void bridge.updater.install().catch(e => {
        actBtn.disabled = false;
        actBtn.textContent = '重新加载更新';
        showErr(String(e?.message || e));
      });
    };
  } else if (st.phase === 'downloading' && st.availableVersion) {
    banner.hidden = false;
    text.replaceChildren(el('b', { textContent: `正在下载 v${st.availableVersion}` }), `进度 ${st.progress || 0}%…`);
    actBtn.hidden = true;
  } else if (st.phase === 'available' && st.availableVersion) {
    banner.hidden = false;
    text.replaceChildren(el('b', { textContent: `发现新版本 v${st.availableVersion}` }), '可下载增量更新包');
    actBtn.hidden = false;
    actBtn.textContent = '下载更新';
    actBtn.onclick = () => { void bridge.updater.download(); };
  } else if (st.phase === 'shell-required' && st.availableVersion) {
    banner.hidden = false;
    text.replaceChildren(el('b', { textContent: `发现新版本 v${st.availableVersion}` }), '底层运行壳已升级，需下载完整安装包');
    actBtn.hidden = false;
    actBtn.textContent = '前往下载';
    actBtn.onclick = () => { void bridge.updater.openRelease(); };
  } else if (st.phase === 'error' && st.error) {
    banner.hidden = false;
    text.replaceChildren(el('b', { textContent: '更新失败' }), st.error);
    actBtn.hidden = true;
  } else if (st.phase === 'up-to-date') {
    banner.hidden = false;
    text.replaceChildren(el('b', { textContent: '已是最新版本' }), `当前 v${st.currentVersion}`);
    actBtn.hidden = true;
  } else {
    banner.hidden = true;
  }
}

$('btn-upd-check').addEventListener('click', () => {
  if (!bridge?.updater?.check) return;
  void bridge.updater.check().then(renderUpdater).catch(e => showErr(String(e?.message || e)));
});

if (bridge?.updater) {
  bridge.updater.status().then(renderUpdater).catch(() => {});
  bridge.updater.onChanged(renderUpdater);
}
