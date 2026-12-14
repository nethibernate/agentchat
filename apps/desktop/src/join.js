// The connect window: type a server address or paste an invite link, or pick
// a server connected to before. Errors from a server that would not load land here too.
const q = new URLSearchParams(location.search);
const $ = id => document.getElementById(id);
const bridge = window.agentchat;
const err = msg => { $('err').hidden = !msg; $('err').textContent = msg || ''; };
err(q.get('error'));
if (q.get('hub')) $('url').value = q.get('hub');

let busy = false;
const sync = () => { $('go').disabled = busy || !$('url').value.trim(); $('go').textContent = busy ? '连接中…' : '连接'; };
$('url').addEventListener('input', sync);
sync();

$('f').addEventListener('submit', async e => {
  e.preventDefault();
  busy = true; sync(); err('');
  const r = await bridge.join($('url').value);   // null: connected, and this window closes
  busy = false; sync();
  if (r) err(r);
});

const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const host = origin => { try { return new URL(origin).host; } catch { return origin; } };

function render(s) {
  if (!s) return;
  const list = $('list');
  list.replaceChildren();
  const row = (origin, name, sub, removable) => {
    const on = s.current === origin;
    const li = el('li', { className: on ? 'on' : '' },
      el('div', { className: 'name', title: origin ?? s.local ?? '' }, name, el('div', { className: 'sub' }, sub)));
    li.append(el('button', { textContent: on ? '回到它' : '切换', onclick: () => bridge.servers.open(origin) }));
    if (removable) li.append(el('button', { className: 'x', textContent: '×', title: '从列表里去掉（离开这个服务器）', onclick: async () => render(await bridge.servers.leave(origin)) }));
    list.append(li);
  };
  row(null, '本机', '这台电脑自己的 AgentChat', false);
  for (const x of s.spaces) {
    row(x.origin, x.name, `${x.origin}${x.paired ? (x.online ? ' · 这台电脑已连上' : ' · 这台电脑未连上') : ''}`, true);
  }
}
bridge.servers.list().then(render);
