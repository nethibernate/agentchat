import { useState } from 'react';
import type { ThemeChoice, ThemeInfo, ThemeList, ThemeManifest } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Modal } from './Modals.tsx';
import { toBase64 } from './Library.tsx';
import { Icon } from './Icon.tsx';
import { resolveTheme, schemeFor, useSystemScheme } from './theme/ThemeProvider.tsx';
import type { ColorMode, Scheme } from '@agentchat/shared';

// Settings › 外观: pick a theme (and its options) for myself. The creator also
// sets everyone's default and installs or removes themes.

const MODES: { id: ColorMode; label: string; icon: string }[] = [
  { id: 'system', label: '跟随系统', icon: 'monitor' },
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'dark', label: '深色', icon: 'moon' },
];

const LAYOUT_WORDS: Record<string, Record<string, string>> = {
  groupList: { grouped: '按状态分组', tree: '资源树', cards: '卡片', conversations: '会话列表' },
  groupHeader: { title: '标题栏', tabs: '标签页', crew: 'AI 工位卡', im: 'IM 头部' },
  messages: { document: '文档排版', columns: '名字对齐', bubbles: '气泡' },
};

function Swatch({ t, scheme }: { t: ThemeInfo; scheme: Scheme }) {
  // A tiny sketch of the layout, drawn with neutral boxes; the real look is the theme's own preview image.
  if (t.preview) return <img className="theme-shot" src={`/themes/${t.id}/${t.preview}`} alt="" />;
  const l = t.layout;
  const sw = t.swatches?.[scheme] ?? (scheme === t.scheme ? t.swatch : undefined) ?? t.swatch;
  const [canvas, chat, accent, head, list] = sw ?? [];
  const vars = sw ? { '--sk-canvas': canvas, '--sk-chat': chat, '--sk-accent': accent, '--sk-head': head, '--sk-list': list } as React.CSSProperties : undefined;
  return (
    <span className={`theme-sketch sk-${scheme} sk-list-${l.groupList} sk-head-${l.groupHeader} sk-msg-${l.messages} ${sw ? 'has-swatch' : ''}`} style={vars} aria-hidden="true">
      <i className="sk-rail" /><i className="sk-list" />
      <span className="sk-main"><i className="sk-head" /><i className="sk-m1" /><i className="sk-m2" /><i className="sk-m3" /></span>
      <i className="sk-side" />
    </span>
  );
}

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const themes = useStore(s => s.themes);
  const picked = useStore(s => s.myTheme);
  const def = useStore(s => s.defaultTheme);
  const isOwner = me.role === 'owner';
  const { choice } = resolveTheme(themes, picked, def);
  const mode = useStore(s => s.colorMode);
  const system = useSystemScheme();
  const setMode = async (m: ColorMode) => { setError(''); try { await actions.setColorMode(m); } catch (e) { setError((e as Error).message); } };
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const pick = async (c: ThemeChoice | null) => {
    setError(''); setNote('');
    try { await actions.setMyTheme(c); } catch (e) { setError((e as Error).message); }
  };
  const choose = (t: ThemeInfo) => pick({ id: t.id, options: t.id === choice.id ? choice.options : Object.fromEntries(t.options.map(o => [o.id, def.id === t.id ? def.options[o.id] ?? o.default : o.default])) });
  const setOption = (t: ThemeInfo, id: string, v: string) => pick({ id: t.id, options: { ...choice.options, [id]: v } });
  const makeDefault = async () => {
    setError('');
    try { await actions.setDefaultTheme(choice); setNote('已设为所有人的默认主题。自己选过主题的人不受影响。'); } catch (e) { setError((e as Error).message); }
  };

  const install = async (f: File) => {
    setError(''); setNote(''); setBusy(true);
    try {
      const data = await toBase64(f);
      const dry = await api<{ theme: ThemeManifest; exists: ThemeInfo['source'] | null }>('POST', '/api/themes/install', { name: f.name, data, dryRun: true });
      const t = dry.theme;
      const what = `「${t.name}」${t.version}${t.author ? `，作者 ${t.author}` : ''}`;
      const ask = dry.exists === 'installed' ? `已经安装过 ${t.id}，用 ${what} 覆盖？`
        : dry.exists === 'builtin' ? `${what} 会替代内置主题「${t.id}」（删除它后内置的会回来）。安装？`
        : `安装主题 ${what}？\n\n主题只能改样式和布局，不能运行代码；它的样式已经检查过，不会从别的网站加载东西。安装后所有成员都能选用。`;
      if (!confirm(ask)) return;
      const r = await api<{ theme: ThemeInfo; themes: ThemeInfo[] }>('POST', '/api/themes/install', { name: f.name, data, overwrite: !!dry.exists });
      actions.setThemes(r.themes);
      setNote(`已安装「${r.theme.name}」。`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const remove = async (t: ThemeInfo) => {
    if (!confirm(`删除主题「${t.name}」？正在用它的人会换回默认主题。`)) return;
    setError('');
    try {
      const r = await api<ThemeList>('DELETE', `/api/themes/${t.id}`);
      actions.setThemes(r.themes, r.default);
    } catch (e) { setError((e as Error).message); }
  };

  const current = themes.find(t => t.id === choice.id);
  return (
    <Modal title="设置" sub={`${me.name} · ${isOwner ? '创建者' : '成员'}`} onClose={onClose} wide>
      <nav className="settings-tabs"><span className="on"><Icon name="palette" />外观</span>
        <button onClick={() => actions.openModal('account')}><Icon name="key" />账号与密码</button></nav>

      <div className="mode-row">
        <h4>颜色模式</h4>
        <div className="seg mode-seg" role="radiogroup" aria-label="颜色模式">
          {MODES.map(m => (
            <button key={m.id} role="radio" aria-checked={mode === m.id} className={mode === m.id ? 'on' : ''} onClick={() => setMode(m.id)}>
              <Icon name={m.icon} />{m.label}
            </button>
          ))}
        </div>
        <small>{mode === 'system' ? `跟着电脑的设置，现在是${system === 'dark' ? '深色' : '浅色'}` : '对所有主题都有效'}</small>
      </div>

      <div className="theme-head">
        <h4>主题</h4>
        <label className="follow">
          <input type="checkbox" checked={!picked} onChange={e => pick(e.target.checked ? null : choice)} />
          跟随默认主题{def && themes.find(t => t.id === def.id) && `（${themes.find(t => t.id === def.id)!.name}）`}
        </label>
      </div>
      <ul className="theme-grid" role="radiogroup" aria-label="主题">
        {themes.map(t => (
          <li key={t.id} className={`theme-card ${t.id === choice.id ? 'on' : ''}`}>
            <button role="radio" aria-checked={t.id === choice.id} onClick={() => choose(t)}>
              <Swatch t={t} scheme={schemeFor(t, mode, system).scheme} />
              <span className="theme-meta">
                <b>{t.name}{t.id === def.id && <span className="tag">默认</span>}{t.source === 'installed' && <span className="tag">已安装</span>}</b>
                <small>{t.description}</small>
                <small className="theme-layout">{[LAYOUT_WORDS.groupList![t.layout.groupList], LAYOUT_WORDS.groupHeader![t.layout.groupHeader], LAYOUT_WORDS.messages![t.layout.messages]].join(' · ')}</small>
                {!schemeFor(t, mode, system).supported && <small className="theme-only">只有{t.scheme === 'dark' ? '深色' : '浅色'}</small>}
              </span>
            </button>
            {isOwner && t.source === 'installed' && <button className="link-btn danger theme-del" onClick={() => remove(t)}>删除</button>}
          </li>
        ))}
      </ul>

      {current && current.options.length > 0 && (
        <div className="theme-options">
          {current.options.map(o => (
            <div key={o.id} className="theme-option">
              <span>{o.label}</span>
              <div className="seg" role="radiogroup" aria-label={o.label}>
                {o.choices.map(c => (
                  <button key={c.value} role="radio" aria-checked={choice.options[o.id] === c.value} className={choice.options[o.id] === c.value ? 'on' : ''}
                    onClick={() => setOption(current, o.id, c.value)}>{c.label}</button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {isOwner && (
        <div className="theme-admin">
          <h4>创建者</h4>
          <div className="row">
            <button className="btn" disabled={choice.id === def.id && JSON.stringify(choice.options) === JSON.stringify(def.options)} onClick={makeDefault}>把当前主题设为所有人的默认</button>
            <label className="btn file-btn">
              <Icon name="upload" />{busy ? '安装中…' : '安装主题（.zip）'}
              <input type="file" accept=".zip" disabled={busy} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void install(f); }} />
            </label>
          </div>
          <p className="muted small">主题是一个文件夹：theme.json 加 theme.css，可以带字体和图片。它只能改样式、从 AgentChat 已有的布局里选，不能运行代码。怎么做主题见 docs/themes.md。</p>
        </div>
      )}
      {note && <div className="ok-box">{note}</div>}
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}
