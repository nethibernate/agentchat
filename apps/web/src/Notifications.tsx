import { useEffect, useRef, useState } from 'react';
import type { AppNotification } from '@agentchat/shared';
import { actions, useStore } from './store.ts';
import { Icon } from './Icon.tsx';
import { ago } from './parts.tsx';


// Bell with an unread badge; the panel lists recent notifications.
export function NotificationBell() {
  const notes = useStore(s => s.notifications);
  const unread = useStore(s => s.unreadNotes);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener('mousedown', close);
    return () => removeEventListener('mousedown', close);
  }, [open]);

  const go = (n: AppNotification) => {
    setOpen(false);
    if (!n.read) actions.readNotifications([n.id]).catch(() => {});
    actions.openGroup(n.groupId);
  };

  return (
    <div className="bell-wrap" ref={box}>
      <button className="icon-btn" title="通知" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="bell" />{unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel">
          <h5>通知 {unread > 0 && <button className="link-btn" onClick={() => actions.readNotifications()}>全部已读</button>}</h5>
          {!notes.length && <div className="muted small empty">没有通知。AI 需要你决定、请求审批、或群聊完成时，会出现在这里。</div>}
          {notes.map(n => (
            <div key={n.id} className={`n-item ${n.read ? '' : 'unread'} ${n.kind}`} onClick={() => go(n)}>
              <div>
                <p>{n.title}</p>
                {n.body && <small className="n-body">{n.body}</small>}
                <small>{ago(n.createdAt)}</small>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
