import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Group, Member, Message } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, clientOf, useStore } from './store.ts';
import { RichText } from './RichText.tsx';
import { StepsLine } from './Process.tsx';
import { MergeCard } from './Diff.tsx';
import { QuestionCard, memberStatus } from './Collab.tsx';
import { Avatar, modelLine, time } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { useLayout } from './theme/ThemeProvider.tsx';

// The chat: messages laid out the way the theme picks (document, columns,
// bubbles), the button to quote a selection, and the composer.

// System notices that start with these marks get a colour.
const sysKind = (body: string) => /^[⚠⏸⏳⏰]/u.test(body) ? 'alert' : body.startsWith('✅') ? 'ok' : body.startsWith('🔀') ? 'merge' : body.startsWith('📌') ? 'decision' : '';
// The mark itself is replaced by an icon.
const SYS_ICON: Record<string, string> = { alert: 'alert', ok: 'check', merge: 'merge', decision: 'pin' };
const stripMark = (body: string) => body.replace(/^(?:[⚠⏸⏳⏰✅🔀📌👑🎯]️?\s*)/u, '');

function Body({ m, g, text }: { m: Message; g: Group; text?: string }) {
  const names = g.members.filter(x => m.mentions.includes(x.id)).map(x => x.name);
  return <RichText text={text ?? m.body} mentions={names} />;
}

export function Messages({ g, messages }: { g: Group; messages: Message[] | undefined }) {
  const me = useStore(s => s.me)!;
  const { messages: style } = useLayout();
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastLen = messages?.[messages.length - 1]?.body.length ?? 0;
  useLayoutEffect(() => { if (stick.current) box.current?.scrollTo(0, box.current.scrollHeight); }, [messages?.length, lastLen, g.id]);
  useEffect(() => { stick.current = true; }, [g.id]);
  const onScroll = () => { const b = box.current!; stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 60; };
  const shown = messages?.filter(m => !m.meta.approval) ?? [];
  return (
    <>
      <section className={`messages layout-${style}`} ref={box} onScroll={onScroll}>
        {!messages && <div className="sys">加载中…</div>}
        {shown.map((m, i) => {
          const prev = shown[i - 1];
          // In columns: a follow-up from the same sender within 3 minutes hides the name and time.
          const cont = !!prev && prev.kind === 'text' && m.kind === 'text' && prev.senderId === m.senderId && m.createdAt - prev.createdAt < 180_000;
          return <MessageView key={m.id} m={m} g={g} cont={cont} mine={g.members.find(x => x.id === m.senderId)?.userId === me.id} />;
        })}
      </section>
      <QuoteButton g={g} messages={messages} box={box} />
    </>
  );
}

function MessageView({ m, g, mine, cont }: { m: Message; g: Group; mine: boolean; cont: boolean }) {
  const { messages: style } = useLayout();
  if (m.kind === 'system') {
    if (m.meta.merge?.files.length) {
      return <div className="sys-merge"><MergeCard m={m} g={g} onOpen={file => actions.showSide({ kind: 'diff', id: m.id, file })} /></div>;
    }
    const kind = sysKind(m.body);
    return (
      <div className={`sys ${kind}`}>
        {style === 'columns' && <><span className="t">{time(m.createdAt)}</span><span className="who">—</span></>}
        <span className="sys-body">{SYS_ICON[kind] && <Icon name={SYS_ICON[kind]!} />}<Body m={m} g={g} text={stripMark(m.body)} /></span>
      </div>
    );
  }
  const sender: Member = g.members.find(x => x.id === m.senderId)
    ?? { id: '', name: '已退出成员', kind: 'human', effort: null, userId: null, myAgentId: null, model: null, runtime: null, state: 'idle', def: null, context: null, duty: '', avatar: '' };
  const isAgent = sender.kind === 'agent';
  const isOwnerMsg = !!sender.id && sender.id === g.ownerId;
  const streaming = m.status === 'streaming';
  // The owner listening in is about to pass: that reply never stays, so don't flash it.
  if (streaming && isOwnerMsg && m.body.trim() && '[[PASS]]'.startsWith(m.body.trim())) return null;

  const meta = (
    <>
      {m.meta.costUsd !== undefined && (m.meta.costUsd > 0 || !m.meta.usageText) && <span className="cost" title="本轮花费">${m.meta.costUsd.toFixed(3)}</span>}
      {m.meta.usageText && <span className="cost" title="本轮用量（这个运行方式不按美元计费）">{m.meta.usageText}</span>}
      {m.meta.durationMs !== undefined && <span className="cost">{Math.round(m.meta.durationMs / 1000)}s</span>}
    </>
  );
  const content = (
    <>
      {(m.body || !streaming) && (
        <div className="bubble" data-quote={m.status === 'done' ? m.id : undefined}>
          <Body m={m} g={g} />{streaming && <span className="caret" />}
        </div>
      )}
      {streaming && !m.body && <div className="typing"><i /><i /><i /> 思考中</div>}
      {m.meta.question && m.status === 'done' && <QuestionCard q={m.meta.question} messageId={m.id} g={g} />}
      <StepsLine m={m} onOpen={() => actions.showSide({ kind: 'reply', id: m.id })} />
      {m.status === 'error' && <div className="msg-error"><Icon name="alert" />{m.meta.error ?? '出错了'}</div>}
    </>
  );
  const cls = `msg ${mine ? 'mine' : ''} ${isAgent ? 'agent' : 'human'} ${m.status} ${isOwnerMsg ? 'owner-msg' : ''} ${cont ? 'cont' : ''}`;

  if (style === 'columns') {
    return (
      <div className={cls}>
        <span className="t">{time(m.createdAt)}</span>
        <span className={`who av-ink-${avatarHue(sender.name)}`}>
          <Avatar m={sender} size="sm" />
          <span className="who-text">{mine ? me(sender) : sender.name}{isAgent && <small>{isOwnerMsg ? '群主' : shortModel(sender)}</small>}</span>
        </span>
        <div className="msg-main">{content}{(m.meta.costUsd !== undefined || m.meta.usageText) && <div className="msg-foot">{meta}</div>}</div>
      </div>
    );
  }
  return (
    <div className={cls}>
      <Avatar m={sender} owner={isOwnerMsg} />
      <div className="msg-main">
        <div className="msg-meta">
          <b className="name">{mine ? '你' : sender.name}</b>
          {isOwnerMsg && <span className="tag owner">群主</span>}
          {isAgent && sender.effort && style === 'document' && <span className="tag">{clientOf(sender)} · {sender.effort}</span>}
          {isAgent && sender.effort && style !== 'document' && <span className="tag">{sender.effort}</span>}
          <span className="when">{time(m.createdAt)}</span>
          {meta}
        </div>
        {content}
      </div>
    </div>
  );
}

const me = (_: Member) => '你';
const avatarHue = (s: string) => [...s].reduce((n, c) => n + c.charCodeAt(0), 0) % 8;
const shortModel = (m: Member) => (m.def?.modelId ?? m.model ?? m.name).replace(/^claude-/, '').replace(/-\d.*$/, '') + (m.effort ? ` · ${m.effort}` : '');

// Select text in a finished message: a "引用" button puts it into the
// composer as a quote, with @author in front when the author is an AI.
function QuoteButton({ g, messages, box }: { g: Group; messages: Message[] | undefined; box: React.RefObject<HTMLDivElement | null> }) {
  const [at, setAt] = useState<{ x: number; y: number; id: number; text: string } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return setAt(null);
      const range = sel.getRangeAt(0);
      const owner = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>('[data-quote]');
      const a = owner(range.startContainer), b = owner(range.endContainer);
      const text = sel.toString().trim();
      if (!a || a !== b || !text) return setAt(null);
      const r = range.getBoundingClientRect();
      setAt({ x: r.left + r.width / 2, y: r.top, id: Number(a.dataset.quote), text });
    }, 0);
    const hide = () => setAt(null);
    el.addEventListener('mouseup', read);
    el.addEventListener('keyup', read);
    el.addEventListener('scroll', hide);
    return () => { el.removeEventListener('mouseup', read); el.removeEventListener('keyup', read); el.removeEventListener('scroll', hide); };
  }, [box, g.id]);
  useEffect(() => setAt(null), [g.id]);
  if (!at) return null;
  const m = messages?.find(x => x.id === at.id);
  const sender = m && g.members.find(x => x.id === m.senderId);
  const quote = () => {
    const who = sender?.name ?? '已退出成员';
    const lines = at.text.slice(0, 4000).split('\n').map(l => `> ${l}`.trimEnd()).join('\n');
    actions.quote(g.id, `引用 #${at.id} ${who} 的${sender?.kind === 'agent' ? '回复' : '消息'}：\n${lines}`, sender?.kind === 'agent' ? sender.name : undefined);
    window.getSelection()?.removeAllRanges();
    setAt(null);
  };
  return (
    <button className="quote-btn" style={{ left: at.x, top: Math.max(8, at.y - 36) }}
      onMouseDown={e => e.preventDefault()} onClick={quote}><Icon name="quote" />引用到输入框</button>
  );
}

const ALL_OPTION = { id: '@all', name: 'all' } as const;
const isAll = (m: Member | typeof ALL_OPTION): m is typeof ALL_OPTION => m === ALL_OPTION;
const MAX_BODY = 20_000;  // the server refuses longer messages

export function Composer({ group }: { group: Group }) {
  const me = useStore(s => s.me)!;
  useStore(s => s.catalog);
  // The draft lives in the store, per group: it survives switching groups, and quotes land in it.
  const text = useStore(s => s.drafts[group.id] ?? '');
  const focusSeq = useStore(s => s.composerFocus);
  const { messages: style } = useLayout();
  const setText = (v: string) => actions.setDraft(group.id, v);
  const [query, setQuery] = useState<string | null>(null);
  const [idx, setIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!focusSeq || !el) return;
    el.focus();
    el.selectionStart = el.selectionEnd = el.value.length;
    el.scrollTop = el.scrollHeight;
  }, [focusSeq]);
  const others = group.members.filter(m => m.userId !== me.id);
  const showAll = query !== null && others.length > 1 && (['all', '所有人'].some(w => w.startsWith(query.toLowerCase())));
  const candidates: (Member | typeof ALL_OPTION)[] = query === null ? [] : [
    ...(showAll ? [ALL_OPTION] : []),
    ...others.filter(m => m.name.toLowerCase().includes(query.toLowerCase())),
  ];

  const updateQuery = (el: HTMLTextAreaElement) => {
    const q = el.value.slice(0, el.selectionStart).match(/@([^\s@]*)$/);
    setQuery(q ? q[1]! : null); setIdx(0);
  };
  const pick = (m: { name: string }) => {
    const el = ta.current!;
    const before = el.value.slice(0, el.selectionStart).replace(/@[^\s@]*$/, `@${m.name} `);
    const next = before + el.value.slice(el.selectionStart);
    setText(next); setQuery(null);
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = before.length; });
  };
  const startMention = () => {
    const el = ta.current!;
    const pos = el.selectionStart;
    const before = el.value.slice(0, pos);
    const insert = (before && !/\s$/.test(before) ? ' ' : '') + '@';
    setText(before + insert + el.value.slice(pos));
    setQuery('');
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = pos + insert.length; });
  };
  const send = async () => {
    const body = text.trim();
    if (!body || sending || body.length > MAX_BODY) return;
    setSending(true);
    try { await api('POST', `/api/groups/${group.id}/messages`, { body }); actions.setDraft(group.id, ''); }
    catch (e) { alert((e as Error).message); }
    finally { setSending(false); ta.current?.focus(); }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return; // let the IME finish Chinese input
    if (candidates.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); return setIdx((idx + 1) % candidates.length); }
      if (e.key === 'ArrowUp') { e.preventDefault(); return setIdx((idx - 1 + candidates.length) % candidates.length); }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return pick(candidates[idx]!); }
      if (e.key === 'Escape') return setQuery(null);
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  };
  const agents = group.members.filter(m => m.kind === 'agent');
  const owner = group.members.find(m => m.id === group.ownerId);
  // A collaboration group may have no owner: then a message nobody is @-ed in
  // reaches no AI, so say so loudly once the user has typed one.
  const noOneHears = !owner && agents.length > 0 && text.trim() !== '' && !/@\S/.test(text);
  const hint = !agents.length ? (group.mode === 'collab' ? '群里还没有 AI，打开「我的 AI」把你的 AI 拉进来' : '群里还没有 AI，点「添加成员」拉 AI 进来')
    : noOneHears ? <span className="warn">这条消息没有 @ 任何 AI，本群没有群主，发出后不会有 AI 回复</span>
    : !owner ? (group.mode === 'collab' ? '本群没有群主：只有被 @ 的 AI 会回复。可在成员列表里设一个群主' : '@ 一位 AI 让它处理')
    : group.members.filter(m => m.kind === 'human').length < 2 ? <>没有 @ 任何人时，消息交给群主 <b>@{owner.name}</b> 统筹分派</>
    : group.listen ? <>没有 @ 的消息由群主 <b>@{owner.name}</b> 旁听，需要时才参与</>
    : <>旁听已关：要群主处理请 @{owner.name}</>;

  return (
    <footer className={`composer layout-${style}`}>
      {candidates.length > 0 && (
        <div className="mention-pop">
          <h6>本群成员 · ↑↓ 选择 · Enter 确认</h6>
          {candidates.map((m, i) => isAll(m) ? (
            <div key={m.id} className={`m-opt ${i === idx ? 'on' : ''}`} onMouseDown={e => { e.preventDefault(); pick(m); }}>
              <span className="avatar sm all"><Icon name="users" /></span>
              <div><b>all</b><small>所有人 · {others.length} 位成员{agents.length ? `，${agents.length === 1 ? '1 个 AI 会回复' : `${agents.length} 个 AI 都会回复`}` : ''}</small></div>
            </div>
          ) : (
            <div key={m.id} className={`m-opt ${i === idx ? 'on' : ''}`} onMouseDown={e => { e.preventDefault(); pick(m); }}>
              <Avatar m={m} size="sm" />
              <div><b>{m.name}</b><small>{m.kind === 'agent' ? modelLine(m) : '人类'}</small></div>
              {m.kind === 'agent' && (() => {
                const st = memberStatus(m, group);
                return <span className={`m-opt-st ${st.cls}`}>{m.state === 'busy' && <span className="spin" />}{st.text}</span>;
              })()}
            </div>
          ))}
        </div>
      )}
      <div className="composer-box">
        <span className="prompt-mark" aria-hidden="true">›</span>
        <textarea ref={ta} rows={text.includes('\n') ? 5 : 2} value={text} placeholder={`发送给 ${group.name}，@ 指定成员`}
          aria-label="输入消息"
          onChange={e => { setText(e.target.value); updateQuery(e.target); }} onKeyDown={onKey} onClick={e => updateQuery(e.currentTarget)} />
        <div className="composer-foot">
          <button className="icon-btn" title="@ 成员" onClick={startMention}><Icon name="at" /></button>
          <span className="composer-hint">{hint}</span>
          <span className="composer-keys"><kbd>Enter</kbd> 发送 <kbd>Shift+Enter</kbd> 换行</span>
          <button className="btn primary send" onClick={send} disabled={!text.trim() || sending || text.trim().length > MAX_BODY}><Icon name="send" />发送</button>
        </div>
      </div>
      {text.length > MAX_BODY * 0.9 && (
        <div className={`composer-count ${text.trim().length > MAX_BODY ? 'over' : ''}`}>{text.trim().length} / {MAX_BODY} 字{text.trim().length > MAX_BODY && '，太长了，删掉一些再发'}</div>
      )}
    </footer>
  );
}
