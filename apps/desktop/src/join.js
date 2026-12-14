// The join window: paste an invite link; errors from a Hub that would not load land here too.
const q = new URLSearchParams(location.search);
const $ = id => document.getElementById(id);
const err = msg => { $('err').hidden = !msg; $('err').textContent = msg || ''; };
err(q.get('error'));
if (q.get('hub')) { $('url').value = q.get('hub'); $('retry').hidden = false; }
const sync = () => { $('go').disabled = !$('url').value.trim(); };
$('url').addEventListener('input', sync);
sync();
const go = async () => {
  $('go').disabled = true;
  const r = await window.agentchat.join($('url').value);
  if (r) err(r);
  sync();
};
$('f').addEventListener('submit', e => { e.preventDefault(); go(); });
$('retry').addEventListener('click', go);
