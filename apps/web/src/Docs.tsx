import { useEffect, useState } from 'react';
import type { Group, GroupDoc, GroupDocInfo, GroupDocRev, GroupFileInfo } from '@agentchat/shared';
import { canManageGroup, DOC_LIMITS, DOC_PATH, formatBytes } from '@agentchat/shared';
import { api } from './api.ts';
import { desktop } from './desktop.ts';
import { actions, useStore } from './store.ts';
import { ago } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { Modal, useSubmit } from './Modals.tsx';
import { fileDownloadUrl, fileExtLabel, ImageLightbox } from './Messages.tsx';

// The group's shared documents: requirements, protocols, config table layouts,
// integration-test notes. Everyone in the group, people and AIs, reads and
// writes the same text; each change is a version. A confirmed document is
// what both sides build to: an AI asks a person before it changes one.

const upsert = (g: Group) => actions.onEvent({ type: 'group.upserted', group: g });
const q = (path: string, rev?: number) => `path=${encodeURIComponent(path)}${rev ? `&rev=${rev}` : ''}`;
const cleanPath = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');

export function DocsPane({ g }: { g: Group }) {
  const me = useStore(s => s.me)!;
  const [open, setOpen] = useState<string | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  const [zoomFile, setZoomFile] = useState<GroupFileInfo | null>(null);
  const lark = useLark();
  const docs = g.docs ?? [];
  const files = g.files ?? [];
  const myMember = g.members.find(m => m.userId === me.id);
  const canManage = canManageGroup(g, me);
  const deleteFile = (f: GroupFileInfo) => {
    if (!confirm(`删除文件「${f.name}」？删除后群里将无法再下载该文件。`)) return;
    api<{ group?: Group }>('DELETE', `/api/groups/${g.id}/files/${f.id}`)
      .then(r => { if (r.group) upsert(r.group); })
      .catch(e => alert((e as Error).message));
  };
  // Folders first by name, so protocol/* sits together.
  return (
    <div className="docs-pane">
      <div className="docs-bar">
        <button className="btn sm" onClick={() => setOpen('new')}><Icon name="plus" />新建资料</button>
        {lark && <button className="btn sm ghost" title="用这台电脑上的 lark-cli 读一份飞书文档，存成资料" onClick={() => setImporting(true)}><Icon name="upload" />从飞书导入</button>}
        <small className="muted">AI 用 read_doc / write_doc 读写；每次修改留一个版本</small>
      </div>
      {!docs.length ? <div className="empty-note">还没有资料。把需求、协议、配置表结构写在这里，各方的 AI 都按同一份来做。</div> : (
        <ul className="docs">
          {docs.map(d => (
            <li key={d.path} className={`doc ${d.confirmedRev ? (d.confirmedRev === d.rev ? 'confirmed' : 'drift') : ''}`}>
              <button className="doc-open" onClick={() => setOpen(d.path)} title={d.path}>
                <Icon name="file" /><span className="doc-path">{d.path}</span>
                <span className="doc-rev">v{d.rev}</span>
              </button>
              <div className="doc-sub">{d.by} · {ago(d.updatedAt)}{d.note && <> · {d.note}</>}</div>
              {d.confirmedRev && <div className="doc-st">{d.confirmedRev === d.rev
                ? <>已确认 · {d.confirmedBy}</>
                : <>{d.confirmedBy} 确认的是 v{d.confirmedRev}，之后又改过</>}</div>}
            </li>
          ))}
        </ul>
      )}
      <section className="group-files-sec">
        <h4 className="plan-h">本群文件 {files.length > 0 && <span className="cnt">{files.length}</span>} <small>聊天框直接发送，AI 原生只读访问</small></h4>
        {!files.length ? (
          <div className="empty-note">还没有聊天文件。在输入框点回形针、拖拽文件或直接 Ctrl+V 粘贴截图即可发送。</div>
        ) : (
          <ul className="gfile-list">
            {files.map(f => {
              const dlUrl = fileDownloadUrl(g.id, f.id, false);
              const inlineUrl = fileDownloadUrl(g.id, f.id, true);
              const canDel = canManage || (f.uploadedByUserId ? f.uploadedByUserId === me.id : f.uploadedBy === (myMember?.name ?? me.name));
              return (
                <li key={f.id} className="gfile-row">
                  {f.isImage ? (
                    <button type="button" className="gfile-thumb-btn" title={`查看原图：${f.name}`} onClick={() => setZoomFile(f)}>
                      <img className="gfile-thumb" src={inlineUrl} alt={f.name} loading="lazy" />
                    </button>
                  ) : (
                    <span className="att-ext sm">{fileExtLabel(f.name)}</span>
                  )}
                  <div className="gfile-info">
                    <a className="gfile-name" href={dlUrl} download={f.name} title={f.name}>{f.name}</a>
                    <small>{formatBytes(f.size)} · {f.uploadedBy} · {ago(f.createdAt)}</small>
                  </div>
                  <a className="icon-btn" href={dlUrl} download={f.name} title="下载"><Icon name="download" /></a>
                  {canDel && <button type="button" className="icon-btn gfile-del" title="删除文件" onClick={() => deleteFile(f)}><Icon name="trash" /></button>}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      {open && <DocModal g={g} path={open === 'new' ? null : open} onClose={() => setOpen(null)} onPath={setOpen} />}
      {importing && <ImportModal g={g} onClose={() => setImporting(false)} onDone={p => { setImporting(false); setOpen(p); }} />}
      {zoomFile && (
        <ImageLightbox
          src={fileDownloadUrl(g.id, zoomFile.id, true)}
          name={zoomFile.name}
          size={zoomFile.size}
          downloadHref={fileDownloadUrl(g.id, zoomFile.id, false)}
          onClose={() => setZoomFile(null)}
        />
      )}
    </div>
  );
}

// Whether lark-cli is on THIS computer (desktop IPC) or Hub (owner in plain browser).
// Keyed by user role in plain browser mode so switching accounts does not reuse stale results.
const larkCache = new Map<string, Promise<boolean>>();
function useLark() {
  const role = useStore(s => s.me?.role ?? '');
  const [ok, setOk] = useState(false);
  useEffect(() => {
    const key = desktop?.local?.larkAvailable ? 'desktop' : `web:${role}`;
    let p = larkCache.get(key);
    if (!p) {
      p = desktop?.local?.larkAvailable
        ? desktop.local.larkAvailable().then(r => r.available).catch(() => false)
        : api<{ available: boolean }>('GET', '/api/lark').then(r => r.available).catch(() => false);
      larkCache.set(key, p);
    }
    let live = true;
    p.then(v => live && setOk(v));
    return () => { live = false; };
  }, [role]);
  return ok;
}

function ImportModal({ g, onClose, onDone }: { g: Group; onClose: () => void; onDone: (path: string) => void }) {
  const [url, setUrl] = useState('');
  const [path, setPath] = useState('');
  const p = cleanPath(path);
  const pathOk = !p || (DOC_PATH.test(p) && p.length <= DOC_LIMITS.path);
  const urlOk = /^https:\/\/\S+$/i.test(url.trim());
  const { busy, error, run } = useSubmit(async () => {
    const cleanUrl = url.trim();
    if (desktop?.local?.larkFetchDoc) {
      // Node-first: run THIS computer's own lark-cli & Feishu login, then save the
      // resulting Markdown doc into the shared group.
      const got = await desktop.local.larkFetchDoc(cleanUrl);
      const fromTitle = got.title
        .replace(/[^\p{L}\p{N} _.\-]+/gu, ' ')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .replace(/\.{2,}/g, '.')
        .trim()
        .slice(0, 80);
      const candidate = fromTitle ? `${fromTitle}.md` : '';
      const target = p || (candidate && DOC_PATH.test(candidate) ? candidate : '需求.md');
      const r = await api<{ doc: GroupDoc; group: Group }>('PUT', `/api/groups/${g.id}/doc`, {
        path: target,
        body: got.body,
        note: `从飞书导入 ${cleanUrl}`.slice(0, 300),
      });
      upsert(r.group);
      onDone(r.doc.path);
      return;
    }
    const r = await api<{ doc: GroupDoc; group: Group }>('POST', `/api/groups/${g.id}/doc/import`, { url: cleanUrl, ...(p ? { path: p } : {}) });
    upsert(r.group);
    onDone(r.doc.path);
  });
  return (
    <Modal title="从飞书导入" onClose={onClose}
      sub="用这台电脑上登录过的 lark-cli 读取文档，存成一份资料（Markdown）。同一路径已有资料时，存成它的新版本。">
      <div className="field"><label>飞书文档链接</label>
        <input value={url} autoFocus placeholder="https://xxx.feishu.cn/docx/…" maxLength={2000} onChange={e => setUrl(e.target.value)} /></div>
      <div className="field"><label>存成（可不填，用文档标题）</label>
        <input value={path} placeholder="例如 需求.md" maxLength={DOC_LIMITS.path} onChange={e => setPath(e.target.value)} />
        {!pathOk && <small className="error">用字母、数字、中文、空格、- _ . 和 /，不能有 ..</small>}</div>
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !urlOk || !pathOk} onClick={run}>{busy ? '读取中…' : '导入'}</button></div>
    </Modal>
  );
}

function DocModal({ g, path, onClose, onPath }: { g: Group; path: string | null; onClose: () => void; onPath: (p: string) => void }) {
  const me = useStore(s => s.me)!;
  const info: GroupDocInfo | undefined = path ? g.docs.find(d => d.path === path) : undefined;
  const [doc, setDoc] = useState<GroupDoc | null>(null);
  const [revs, setRevs] = useState<GroupDocRev[]>([]);
  const [rev, setRev] = useState<number | null>(null);   // an older version being looked at
  const [edit, setEdit] = useState<{ path: string; body: string; note: string; base: number } | null>(path ? null : { path: '', body: '', note: '', base: 0 });
  const [loadError, setLoadError] = useState('');
  // Reload when the document changes under us (someone else, or an AI, wrote it).
  useEffect(() => {
    if (!path || !info) return;   // no info: just deleted, the dialog is closing
    api<{ doc: GroupDoc; revs: GroupDocRev[] }>('GET', `/api/groups/${g.id}/doc?${q(path, rev ?? undefined)}`)
      .then(r => { setDoc(r.doc); setRevs(r.revs); setLoadError(''); })
      .catch(e => setLoadError((e as Error).message));
  }, [g.id, path, rev, info?.rev, info?.confirmedRev]);

  const save = useSubmit(async () => {
    const p = cleanPath(edit!.path);
    const r = await api<{ doc: GroupDoc; group: Group }>('PUT', `/api/groups/${g.id}/doc`, { path: p, body: edit!.body, note: edit!.note.trim() });
    upsert(r.group);
    setEdit(null); setRev(null);
    if (p !== path) onPath(p);
  });
  const confirmDoc = (confirm: boolean) => api<{ group: Group }>('POST', `/api/groups/${g.id}/doc/confirm`, { path, confirm })
    .then(r => upsert(r.group)).catch(e => alert((e as Error).message));
  const remove = () => {
    if (!confirm(`删除资料 ${path}？它的所有版本都会删掉。`)) return;
    api<{ group: Group }>('DELETE', `/api/groups/${g.id}/doc?${q(path!)}`)
      .then(r => { upsert(r.group); onClose(); }).catch(e => alert((e as Error).message));
  };

  if (edit) {
    const p = cleanPath(edit.path);
    const pathOk = DOC_PATH.test(p) && p.length <= DOC_LIMITS.path;
    const taken = !path && g.docs.some(d => d.path === p);
    const drifted = !!(path && info && edit.base && info.rev !== edit.base);
    return (
      <Modal title={path ? `编辑 ${path}` : '新建资料'} wide onClose={onClose}
        sub={info?.confirmedRev ? `这份资料 ${info.confirmedBy} 确认过（v${info.confirmedRev}）。改了之后要重新确认，读过旧版本的 AI 会收到通知。` : '保存后群里会有一条通知；读过旧版本的 AI 会被提醒去看改了什么。'}>
        {!path && <div className="field"><label>路径（可以带文件夹）</label>
          <input value={edit.path} autoFocus placeholder="例如 protocol/login.proto、需求.md、config/item.md" maxLength={DOC_LIMITS.path}
            onChange={e => setEdit({ ...edit, path: e.target.value })} />
          {edit.path.trim() && !pathOk && <small className="error">用字母、数字、中文、空格、- _ . 和 /，不能有 ..</small>}
          {taken && <small className="error">已经有这份资料了，打开它再编辑</small>}</div>}
        <div className="field"><label>内容</label>
          <textarea className="doc-edit" rows={18} value={edit.body} maxLength={DOC_LIMITS.body} autoFocus={!!path}
            onChange={e => setEdit({ ...edit, body: e.target.value })} spellCheck={false} />
          <small className="muted">{edit.body.length} / {DOC_LIMITS.body} 字</small></div>
        <div className="field"><label>这次改了什么（可不填，会写进通知和版本记录）</label>
          <input value={edit.note} maxLength={300} placeholder="例如 加了 token 字段" onChange={e => setEdit({ ...edit, note: e.target.value })} /></div>
        {drifted && <div className="error">你编辑时，{info!.by} 把它改成了 v{info!.rev}。保存会盖掉那次修改。</div>}
        {save.error && <div className="error">{save.error}</div>}
        <div className="modal-foot">
          <button className="btn ghost" onClick={() => (path ? setEdit(null) : onClose())}>取消</button>
          <button className="btn primary" disabled={save.busy || !pathOk || taken} onClick={save.run}>保存</button>
        </div>
      </Modal>
    );
  }

  const latest = !rev || rev === info?.rev;
  const myMember = g.members.find(m => m.userId === me.id);
  const canManage = canManageGroup(g, me);
  const mine = info?.confirmedBy === (myMember?.name ?? me.name) || canManage;
  return (
    <Modal title={path!} wide onClose={onClose}
      sub={info ? `v${info.rev} · ${info.by} · ${ago(info.updatedAt)}${info.confirmedRev ? ` · ${info.confirmedBy} 确认了 v${info.confirmedRev}` : ''}` : undefined}>
      {loadError && <div className="error">{loadError}</div>}
      <div className="doc-view">
        <pre className="doc-body">{doc ? doc.body || '（空）' : '读取中…'}</pre>
        {revs.length > 1 && (
          <ul className="doc-revs" aria-label="版本">
            {revs.map(v => (
              <li key={v.rev} className={(rev ?? info?.rev) === v.rev ? 'on' : ''}>
                <button onClick={() => setRev(v.rev === info?.rev ? null : v.rev)}>
                  <span className="doc-rev-top"><b>v{v.rev}</b>{v.rev === info?.confirmedRev && <span className="tag owner">已确认</span>}</span>
                  <small>{v.by} · {ago(v.createdAt)}</small>
                  {v.note && <small className="note">{v.note}</small>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {!latest && <div className="warn-box">你在看旧版本 v{rev}。「按这个版本恢复」会把它另存成一个新版本。</div>}
      <div className="modal-foot">
        <button className="btn ghost danger" disabled={!!info?.confirmedRev && !canManage}
          title={info?.confirmedRev && !canManage ? '已确认的资料只有群管理员能删除，可以先取消确认' : undefined} onClick={remove}>删除</button>
        <span className="grow" />
        {latest && info && (info.confirmedRev === info.rev
          ? <button className="btn" disabled={!mine} title={mine ? undefined : `${info.confirmedBy} 确认的，只有他们或群管理员能取消`} onClick={() => confirmDoc(false)}>取消确认</button>
          : <button className="btn" title="确认后，AI 要改它得先问过人" onClick={() => confirmDoc(true)}><Icon name="pin" />确认 v{info.rev}</button>)}
        {latest
          ? <button className="btn primary" disabled={!doc} onClick={() => setEdit({ path: path!, body: doc!.body, note: '', base: info!.rev })}>编辑</button>
          : <button className="btn primary" disabled={!doc} onClick={() => setEdit({ path: path!, body: doc!.body, note: `恢复 v${rev}`, base: info!.rev })}>按这个版本恢复</button>}
      </div>
    </Modal>
  );
}
