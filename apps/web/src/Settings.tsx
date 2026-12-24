import { useEffect, useState } from 'react';
import { DEFAULT_GROUP_BUDGET_USD, DEFAULT_THEME, DEFAULT_TURN_BUDGET_USD, MAX_AGENT_ROUNDS, MAX_ROUNDS_LIMIT, type ColorMode, type EnvStatus, type FolderNavMode, type Scheme, type ThemeChoice, type ThemeInfo, type ThemeList, type ThemeManifest, type ToolCheck, type UpdateStatus } from '@agentchat/shared';
import { api } from './api.ts';
import { desktop } from './desktop.ts';
import { actions, useStore } from './store.ts';
import { Modal, useSubmit } from './Modals.tsx';
import { toBase64 } from './Library.tsx';
import { AccountPane } from './Team.tsx';
import { Icon } from './Icon.tsx';
import { resolveTheme, schemeFor, useSystemScheme } from './theme/ThemeProvider.tsx';

// Settings › 外观: pick a theme (and its options) for myself. The creator also
// sets everyone's default and installs or removes themes.

const MODES: { id: ColorMode; label: string; icon: string }[] = [
  { id: 'system', label: '跟随系统', icon: 'monitor' },
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'dark', label: '深色', icon: 'moon' },
];

const FOLDER_NAVS: { id: FolderNavMode; label: string; icon: string; desc: string }[] = [
  { id: 'tree', label: '同屏树形分组', icon: 'folder', desc: '最左只留全局工具，群聊按分组折叠同屏展示，多项目并行一眼看完' },
  { id: 'rail', label: '可展开左侧栏', icon: 'sidebar', desc: '最左侧展示分组列表，支持一键展开显示完整名称或收起为差异缩写色标' },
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

const fmtClock = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function ToolList({ items }: { items: ToolCheck[] }) {
  return (
    <div className="env-card">
      {items.map(t => {
        const cls = t.ok ? 'ok' : t.installed ? 'warn' : 'off';
        return (
          <div key={t.id} className="env-row">
            <span className={`env-dot ${cls}`} title={t.ok ? '可用' : t.installed ? '已安装但未就绪' : '未安装'}>
              {t.ok ? <Icon name="check" /> : t.installed ? <Icon name="alert" /> : <span className="ring" />}
            </span>
            <div className="env-body">
              <div className="env-top">
                <b>{t.label}</b>
                {t.version && <span className="env-ver">v{t.version.replace(/^v/i, '')}</span>}
                {t.optional && !t.ok && <span className="tag">可选</span>}
              </div>
              <div className="env-detail">{t.detail}</div>
              {t.path && <div className="env-path" title={t.path}>{t.path}</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function LocalEnvPane({ isOwner, myId }: { isOwner: boolean; myId: string }) {
  const [env, setEnv] = useState<EnvStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canLocal = !!desktop?.local;
  const canProbe = canLocal || isOwner;
  const load = async (refresh = false) => {
    if (!canProbe) return;
    setBusy(true); setError('');
    try {
      const r = canLocal
        ? await desktop!.local!.checkEnv(refresh)
        : await api<EnvStatus>('GET', refresh ? '/api/env?refresh=1' : '/api/env');
      setEnv(r);
      if (refresh) {
        if (canLocal) {
          const info = await desktop!.serverInfo?.().catch(() => null);
          if (info?.isLocal) void actions.loadCatalog(false);
          else {
            const st = await desktop!.node.status().catch(() => null);
            if (st?.paired && st.nodeId && (!st.userId || st.userId === myId)) void actions.loadNodeCatalog(st.nodeId);
          }
        } else {
          void actions.loadCatalog(false);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load(false);
    if (!canLocal) return;
    let live = true;
    const unsub = desktop!.local!.onModelsChanged?.(() => {
      desktop!.local!.checkEnv(false, true).then(r => { if (live) setEnv(r); }).catch(() => {});
    });
    return () => { live = false; unsub?.(); };
  }, [canProbe, canLocal]);

  if (!canProbe) {
    return (
      <div className="empty-note">
        当前通过网页浏览器访问远程服务器，浏览器无法直接读取你电脑上的本地工具与 CLI。
        请在 AgentChat 桌面客户端中打开，即可直接检测本机的 Claude Code、Codex、Kiro、Antigravity、Git 与飞书 CLI（完全在本地检测，不经过服务器）。
      </div>
    );
  }

  return (
    <>
      <div className="env-head">
        <small>
          直接检测当前这台电脑上已安装的 AI 运行时与基础工具，复用你本机的登录状态（不经过远程服务器）。
          {env && ` 上次检测：${fmtClock(env.checkedAt)}`}
        </small>
        <button className="btn ghost sm" disabled={busy} onClick={() => void load(true)}>
          {busy ? '检测中…' : '重新检测'}
        </button>
      </div>
      {error && <div className="error">{error}</div>}
      {!env ? (
        <div className="muted small">正在检测本机工具与 AI 运行时…</div>
      ) : (
        <>
          <section className="env-group">
            <h4>AI 运行时 <small>装好并登录后点「重新检测」即可在群聊和模型标签里使用</small></h4>
            <ToolList items={env.agents} />
          </section>
          <section className="env-group">
            <h4>基础工具 <small>隔离工作副本（git worktree）与可选集成工具</small></h4>
            <ToolList items={env.tools} />
          </section>
          <div className="env-meta">
            <span>系统：<code>{env.platform} / {env.arch}</code></span>
            <span>数据目录：<code>{env.dataDir}</code></span>
          </div>
        </>
      )}
    </>
  );
}

const fmtSize = (n?: number) => (!n ? '' : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function UpdatePane() {
  const [st, setSt] = useState<UpdateStatus | null>(null);
  const [feedInput, setFeedInput] = useState('');
  const [feedDirty, setFeedDirty] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    const u = desktop?.updater;
    if (!u) return;
    let live = true;
    u.status().then(s => {
      if (!live) return;
      setSt(s);
      setFeedInput(s.feedUrl);
    }).catch(() => {});
    const unsub = u.onChanged(s => {
      if (!live) return;
      setSt(s);
      if (!feedDirty) setFeedInput(s.feedUrl);
    });
    return () => { live = false; unsub(); };
  }, [feedDirty]);

  const u = desktop?.updater;
  if (!u) return <div className="empty-note">当前在浏览器中运行，自动更新仅适用于 AgentChat 桌面客户端。</div>;
  if (!st) return <div className="muted small">读取版本信息中…</div>;

  const run = async (fn: () => Promise<unknown>) => {
    setError(''); setNote('');
    try { await fn(); } catch (e) { setError((e as Error).message); }
  };

  const saveFeed = (url: string) => run(async () => {
    const next = await u.setConfig({ feedUrl: url });
    setSt(next);
    setFeedInput(next.feedUrl);
    setFeedDirty(false);
    setNote(next.feedUrl ? '已保存自定义更新源，点「检查更新」立即测试。' : '已恢复默认 GitHub Releases 更新源。');
  });

  const toggleAuto = () => run(async () => {
    const next = await u.setConfig({ autoDownload: !st.autoDownload });
    setSt(next);
  });

  const checkNow = () => run(async () => {
    // Auto-save an edited feed URL before checking so the check immediately uses what the user typed.
    if (feedDirty) {
      const saved = await u.setConfig({ feedUrl: feedInput });
      setSt(saved);
      setFeedInput(saved.feedUrl);
      setFeedDirty(false);
    }
    await u.check();
  });

  return (
    <div className="upd-pane">
      <div className="upd-ver">
        <div>
          <b>AgentChat v{st.currentVersion}</b>
          <div className="upd-tags">
            <span className="tag">{st.usingOta ? '增量热更包' : '安装包内置'}</span>
            <span className="tag">{st.portable ? '绿色便携版' : '安装版'}</span>
            <span className="tag">外壳 v{st.shellVersion}</span>
            {st.checkedAt && <span className="muted small">上次检查：{fmtClock(st.checkedAt)}</span>}
          </div>
        </div>
        <button className="btn ghost sm" disabled={st.phase === 'checking' || st.phase === 'downloading'} onClick={() => void checkNow()}>
          {st.phase === 'checking' ? '检查中…' : '检查更新'}
        </button>
      </div>

      {!st.supported && (
        <div className="warn-box">当前为开发运行模式，打包后的桌面客户端会自动启用约 2 MB 增量包热更新。</div>
      )}
      {st.rolledBackFrom && (
        <div className="warn-box">此前尝试启动 v{st.rolledBackFrom} 时发生异常，已自动回退到当前稳定版本。</div>
      )}

      {st.phase === 'ready' && st.availableVersion && (
        <div className="upd-card ok">
          <div className="upd-card-head">
            <b>新版本 v{st.availableVersion} 已下载并校验通过</b>
            {st.totalBytes && <small>{fmtSize(st.totalBytes)}</small>}
          </div>
          <p className="muted small">已完成 SHA-256 校验，点击下方按钮将立即原地重启（约 1–2 秒）并切换到新版；你也可以继续当前对话，下次重启时会自动生效。</p>
          {st.notes && <pre className="upd-notes">{st.notes}</pre>}
          <div className="row">
            <button className="btn primary" onClick={() => void run(() => u.install())}>立即重新加载并更新到 v{st.availableVersion}</button>
            <button className="btn ghost" onClick={() => void run(() => u.skip(st.availableVersion))}>跳过此版本</button>
          </div>
        </div>
      )}

      {st.phase === 'downloading' && (
        <div className="upd-card">
          <div className="upd-card-head">
            <b>正在下载 v{st.availableVersion} 增量包…</b>
            <small>{st.progress ?? 0}%{st.totalBytes ? ` · ${fmtSize(st.downloadedBytes)} / ${fmtSize(st.totalBytes)}` : ''}</small>
          </div>
          <div className="upd-bar"><i style={{ width: `${Math.min(100, Math.max(2, st.progress ?? 0))}%` }} /></div>
          <div className="row">
            <button className="btn ghost sm" onClick={() => void run(() => u.cancel())}>取消下载</button>
          </div>
        </div>
      )}

      {st.phase === 'available' && st.availableVersion && (
        <div className="upd-card">
          <div className="upd-card-head">
            <b>发现新版本 v{st.availableVersion}</b>
            {st.totalBytes && <small>增量包约 {fmtSize(st.totalBytes)}</small>}
          </div>
          {st.notes && <pre className="upd-notes">{st.notes}</pre>}
          <div className="row">
            <button className="btn primary" onClick={() => void run(() => u.download())}>下载增量包</button>
            <button className="btn ghost" onClick={() => void run(() => u.skip(st.availableVersion))}>跳过此版本</button>
          </div>
        </div>
      )}

      {st.phase === 'shell-required' && st.availableVersion && (
        <div className="upd-card warn">
          <div className="upd-card-head">
            <b>发现新版本 v{st.availableVersion}（需更新底层安装包）</b>
          </div>
          <p className="muted small">该版本升级了 Electron 底层运行壳，无法通过增量包直接切换，请下载一次完整安装包覆盖安装（本地数据完全保留）。</p>
          {st.notes && <pre className="upd-notes">{st.notes}</pre>}
          <div className="row">
            <button className="btn primary" onClick={() => void run(() => u.openRelease())}>前往下载完整安装包</button>
            <button className="btn ghost" onClick={() => void run(() => u.skip(st.availableVersion))}>跳过此版本</button>
          </div>
        </div>
      )}

      {st.phase === 'up-to-date' && (
        <div className="ok-box">当前 v{st.currentVersion} 已是最新版本。</div>
      )}

      {(st.phase === 'error' || error) && (
        <div className="error">{error || st.error}</div>
      )}
      {note && <div className="ok-box">{note}</div>}

      <section className="upd-prefs">
        <h4>更新设置</h4>
        <label className="owner-use">
          <button type="button" className={`switch ${st.autoDownload ? 'on' : ''}`} onClick={toggleAuto}><i /></button>
          <span>发现新版本时后台自动静默下载增量包（约 2 MB，不打断当前对话）</span>
        </label>
        <div className="field">
          <label>自定义更新源（可选，留空默认 GitHub Releases）</label>
          <div className="row">
            <input
              value={feedInput}
              placeholder={st.defaultFeedUrl}
              maxLength={500}
              onChange={e => { setFeedInput(e.target.value); setFeedDirty(true); }}
            />
            <button type="button" className="btn" disabled={!feedDirty} onClick={() => void saveFeed(feedInput)}>保存</button>
            {st.feedUrl && <button type="button" className="btn ghost" onClick={() => void saveFeed('')}>恢复默认</button>}
          </div>
          <small className="muted">公司内网可指向自建静态目录的 <code>latest.json</code>，团队全员秒速增量更新。</small>
        </div>
      </section>
    </div>
  );
}

function parseLimitField(raw: string, label: string, max: number, int = false): number {
  const s = raw.trim();
  if (!s) throw new Error(`${label}不能为空`);
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${label}需在 0 到 ${max} 之间`);
  if (int && !Number.isInteger(n)) throw new Error(`${label}必须是整数`);
  return n;
}

function GroupLimitsPane({ isOwner }: { isOwner: boolean }) {
  const limits = useStore(s => s.groupLimits);
  const [budget, setBudget] = useState(String(limits.budgetUsd));
  const [turn, setTurn] = useState(String(limits.turnBudgetUsd));
  const [rounds, setRounds] = useState(String(limits.maxRounds));
  const [dirty, setDirty] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    void actions.loadGroupLimits();
  }, []);

  useEffect(() => {
    if (dirty) return;
    setBudget(String(limits.budgetUsd));
    setTurn(String(limits.turnBudgetUsd));
    setRounds(String(limits.maxRounds));
  }, [dirty, limits.budgetUsd, limits.turnBudgetUsd, limits.maxRounds]);

  const save = useSubmit(async () => {
    setNote('');
    const b = parseLimitField(budget, '默认群预算', 10_000);
    const t = parseLimitField(turn, '默认单轮上限', 10_000);
    const r = parseLimitField(rounds, '默认自主轮次', MAX_ROUNDS_LIMIT, true);
    const next = await actions.saveGroupLimits({ budgetUsd: b, turnBudgetUsd: t, maxRounds: r });
    setBudget(String(next.budgetUsd));
    setTurn(String(next.turnBudgetUsd));
    setRounds(String(next.maxRounds));
    setDirty(false);
    setNote('已保存全局默认配额，所有未单独覆盖的群聊与新建群聊均已生效。');
  });

  const resetFactory = () => {
    setBudget(String(DEFAULT_GROUP_BUDGET_USD));
    setTurn(String(DEFAULT_TURN_BUDGET_USD));
    setRounds(String(MAX_AGENT_ROUNDS));
    setDirty(true);
    setNote('');
  };

  const atFactory = budget.trim() === String(DEFAULT_GROUP_BUDGET_USD)
    && turn.trim() === String(DEFAULT_TURN_BUDGET_USD)
    && rounds.trim() === String(MAX_AGENT_ROUNDS);

  return (
    <form className="limits-pane" onSubmit={e => { e.preventDefault(); if (isOwner && dirty && !save.busy) void save.run(); }}>
      <p className="muted small limits-intro">
        统一设置新建群聊及所有「跟随全局」群聊的默认上限；修改后对未在单群里单独设置过的群立即生效，已单独覆盖的群保持不变。
        {!isOwner && '（当前为成员账号，仅服务器创建者可修改全局默认值；你可在自己创建的群顶部点「调整」覆盖单群设置。）'}
      </p>

      <div className="field">
        <label className="field-label">
          <span>默认群预算（美元）</span>
          <span className="opt">0 = 不限</span>
        </label>
        <input value={budget} inputMode="decimal" disabled={!isOwner}
          onChange={e => { setBudget(e.target.value); setDirty(true); setNote(''); }} />
        <small className="muted">单群累计花费达到此预算后 AI 自动暂停，提高后发消息即可继续。</small>
      </div>

      <div className="field">
        <label className="field-label">
          <span>默认单轮上限（美元）</span>
          <span className="opt">0 = 不限，仅受群预算限制</span>
        </label>
        <input value={turn} inputMode="decimal" disabled={!isOwner}
          onChange={e => { setTurn(e.target.value); setDirty(true); setNote(''); }} />
        <small className="muted">一个 AI 一轮最多花费多少；Claude Code 会在额度快用完时主动收尾。</small>
      </div>

      <div className="field">
        <label className="field-label">
          <span>默认自主轮次上限（轮）</span>
          <span className="opt">0 = 不限，整数 0–{MAX_ROUNDS_LIMIT}</span>
        </label>
        <input value={rounds} inputMode="numeric" disabled={!isOwner}
          onChange={e => { setRounds(e.target.value); setDirty(true); setNote(''); }} />
        <small className="muted">没有人类发言时 AI 之间连续协作的最大轮次，达到后自动暂停，发一条消息即可重置继续。</small>
      </div>

      {save.error && <div className="error">{save.error}</div>}
      {note && <div className="ok-box">{note}</div>}

      {isOwner && (
        <div className="row">
          <button type="submit" className="btn primary" disabled={save.busy || !dirty}>
            {save.busy ? '保存中…' : '保存全局默认'}
          </button>
          {!atFactory && (
            <button type="button" className="btn ghost" disabled={save.busy} onClick={resetFactory}>
              填入出厂默认（${DEFAULT_GROUP_BUDGET_USD} / ${DEFAULT_TURN_BUDGET_USD} / {MAX_AGENT_ROUNDS} 轮）
            </button>
          )}
        </div>
      )}
    </form>
  );
}

type SettingsTab = 'appearance' | 'limits' | 'env' | 'update' | 'account';

export function SettingsModal({ initialTab = 'appearance', onClose }: { initialTab?: SettingsTab; onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const themes = useStore(s => s.themes);
  const picked = useStore(s => s.myTheme);
  const def = useStore(s => s.defaultTheme);
  const isOwner = me.role === 'owner';
  const hasUpdater = !!desktop?.updater;
  const useLocalThemes = !!desktop?.local?.installTheme && !!desktop?.local?.removeTheme;
  const [isLocalServer, setIsLocalServer] = useState(!desktop);
  useEffect(() => {
    if (!desktop?.serverInfo) return;
    let live = true;
    desktop.serverInfo().then(info => { if (live) setIsLocalServer(!!info?.isLocal); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const canManageThemes = useLocalThemes || isOwner;
  const canSetHubDefault = isOwner && (!useLocalThemes || isLocalServer);
  const resolveTab = (t: SettingsTab): SettingsTab => (t === 'update' && !hasUpdater ? 'appearance' : t);
  const [tab, setTab] = useState<SettingsTab>(() => resolveTab(initialTab));
  useEffect(() => { setTab(resolveTab(initialTab)); }, [initialTab, hasUpdater]);
  const { choice } = resolveTheme(themes, picked, def);
  const mode = useStore(s => s.colorMode);
  const folderNav = useStore(s => s.folderNav);
  const system = useSystemScheme();
  const setMode = async (m: ColorMode) => { setError(''); try { await actions.setColorMode(m); } catch (e) { setError((e as Error).message); } };
  const setFolderNav = async (m: FolderNavMode) => { setError(''); try { await actions.setFolderNav(m); } catch (e) { setError((e as Error).message); } };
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
      const dry = (useLocalThemes
        ? await desktop!.local!.installTheme!({ name: f.name, data, dryRun: true })
        : await api<{ theme: ThemeManifest; exists: ThemeInfo['source'] | null }>('POST', '/api/themes/install', { name: f.name, data, dryRun: true })) as { theme: ThemeManifest; exists: ThemeInfo['source'] | null };
      const t = dry.theme;
      const what = `「${t.name}」${t.version}${t.author ? `，作者 ${t.author}` : ''}`;
      const ask = dry.exists === 'installed' ? `已经安装过 ${t.id}，用 ${what} 覆盖？`
        : dry.exists === 'builtin' ? `${what} 会替代内置主题「${t.id}」（删除它后内置的会回来）。安装？`
        : useLocalThemes
          ? `将主题 ${what} 安装到这台电脑？\n\n主题只能改样式和布局，不能运行代码；安装在你本机 ~/.agentchat/themes，只影响你自己的界面。`
          : `安装主题 ${what}？\n\n主题只能改样式和布局，不能运行代码；它的样式已经检查过，不会从别的网站加载东西。安装后所有成员都能选用。`;
      if (!confirm(ask)) return;
      const r = (useLocalThemes
        ? await desktop!.local!.installTheme!({ name: f.name, data, overwrite: !!dry.exists })
        : await api<{ theme: ThemeInfo; themes: ThemeInfo[] }>('POST', '/api/themes/install', { name: f.name, data, overwrite: !!dry.exists })) as { theme: ThemeInfo; themes: ThemeInfo[] };
      actions.setThemes(r.themes);
      setNote(`已安装「${r.theme.name}」。`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const remove = async (t: ThemeInfo) => {
    const promptText = useLocalThemes && !isLocalServer
      ? `从本机删除主题「${t.name}」？`
      : `删除主题「${t.name}」？正在用它的人会换回默认主题。`;
    if (!confirm(promptText)) return;
    setError('');
    try {
      if (useLocalThemes) {
        const r = await desktop!.local!.removeTheme!(t.id);
        actions.setThemes(r.themes, t.id === def.id ? DEFAULT_THEME : undefined);
        if (picked?.id === t.id) await actions.setMyTheme(null);
        // Clear stale DB settings.default_theme on the user's own local server too,
        // so reinstalling a theme with the same id later will not revive it as default.
        if (canSetHubDefault && t.id === def.id) {
          await actions.setDefaultTheme(DEFAULT_THEME).catch(() => {});
        }
      } else {
        const r = await api<ThemeList>('DELETE', `/api/themes/${t.id}`);
        actions.setThemes(r.themes, r.default);
      }
    } catch (e) { setError((e as Error).message); }
  };

  const current = themes.find(t => t.id === choice.id);
  return (
    <Modal title="设置" sub={`${me.name} · ${isOwner ? '创建者' : '成员'}`} onClose={onClose} wide>
      <nav className="settings-tabs">
        <button type="button" className={tab === 'appearance' ? 'on' : ''} onClick={() => setTab('appearance')}><Icon name="palette" />外观</button>
        <button type="button" className={tab === 'limits' ? 'on' : ''} onClick={() => setTab('limits')}><Icon name="coins" />预算与轮次</button>
        <button type="button" className={tab === 'env' ? 'on' : ''} onClick={() => setTab('env')}><Icon name="terminal" />本机工具</button>
        {hasUpdater && <button type="button" className={tab === 'update' ? 'on' : ''} onClick={() => setTab('update')}><Icon name="download" />检查更新</button>}
        <button type="button" className={tab === 'account' ? 'on' : ''} onClick={() => setTab('account')}><Icon name="key" />账号与密码</button>
      </nav>

      {tab === 'limits' ? <GroupLimitsPane isOwner={isOwner} /> : tab === 'env' ? <LocalEnvPane isOwner={isOwner} myId={me.id} /> : tab === 'update' ? <UpdatePane /> : tab === 'account' ? <AccountPane /> : <>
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

      <div className="mode-row">
        <h4>分组布局</h4>
        <div className="seg mode-seg" role="radiogroup" aria-label="分组布局">
          {FOLDER_NAVS.map(n => (
            <button key={n.id} role="radio" aria-checked={folderNav === n.id} className={folderNav === n.id ? 'on' : ''} onClick={() => setFolderNav(n.id)}>
              <Icon name={n.icon} />{n.label}
            </button>
          ))}
        </div>
        <small>{FOLDER_NAVS.find(n => n.id === folderNav)?.desc}</small>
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
            {canManageThemes && t.source === 'installed' && <button className="link-btn danger theme-del" onClick={() => remove(t)}>删除</button>}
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

      {canManageThemes && (
        <div className="theme-admin">
          <h4>{canSetHubDefault ? '主题管理' : '本机主题'}</h4>
          <div className="row">
            {canSetHubDefault && (
              <button className="btn" disabled={choice.id === def.id && JSON.stringify(choice.options) === JSON.stringify(def.options)} onClick={makeDefault}>把当前主题设为所有人的默认</button>
            )}
            <label className="btn file-btn">
              <Icon name="upload" />{busy ? '安装中…' : '安装主题（.zip）'}
              <input type="file" accept=".zip" disabled={busy} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void install(f); }} />
            </label>
          </div>
          <p className="muted small">
            {useLocalThemes
              ? '主题保存在你本机 ~/.agentchat/themes（theme.json + theme.css），连任何服务器都保持你自己的外观，不从远端服务器拉取样式。'
              : '主题是一个文件夹：theme.json 加 theme.css，可以带字体和图片。它只能改样式、从 AgentChat 已有的布局里选，不能运行代码。怎么做主题见 docs/themes.md。'}
          </p>
        </div>
      )}
      {note && <div className="ok-box">{note}</div>}
      {error && <div className="error">{error}</div>}
      </>}
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}
