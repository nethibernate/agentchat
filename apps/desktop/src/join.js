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
