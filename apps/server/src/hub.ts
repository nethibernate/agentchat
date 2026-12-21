import type { WebSocket } from 'ws';
import type { ServerEvent } from '@agentchat/shared';
import type { DB } from './db.ts';
import type { Store } from './store.ts';

// Tracks open sockets per user and fans out events to group members.
export class Hub {
  private sockets = new Map<string, Set<WebSocket>>();
  private tokens = new WeakMap<WebSocket, string>();   // which session opened each socket

  constructor(private db: DB, private store: Store) {}

  add(userId: string, ws: WebSocket, token = ''): void {
    const set = this.sockets.get(userId) ?? new Set<WebSocket>();
    this.sockets.set(userId, set);
    set.add(ws);
    this.tokens.set(ws, token);
    ws.on('close', () => {
      set.delete(ws);
      if (!set.size) this.sockets.delete(userId);
    });
  }

  online(): string[] {
    return [...this.sockets.keys()];
  }

  // End a user's live connections (account disabled, password changed or
  // reset, signed out elsewhere), except those of the session `keepToken`.
  kick(userId: string, keepToken?: string): void {
    for (const ws of this.sockets.get(userId) ?? []) {
      if (keepToken && this.tokens.get(ws) === keepToken) continue;
      ws.close(4401, 'signed out');
    }
  }

  send(userId: string, ev: ServerEvent): void {
    const data = JSON.stringify(ev);
    for (const ws of this.sockets.get(userId) ?? []) if (ws.readyState === ws.OPEN) ws.send(data);
  }

  private groupUserIds(groupId: string): string[] {
    return (this.db.prepare('SELECT user_id FROM members WHERE group_id = ? AND user_id IS NOT NULL').all(groupId) as { user_id: string }[])
      .map(r => r.user_id);
  }

  // Push the group (with each viewer's own unread count) plus any new messages.
  // Computes the shared group snapshot once per broadcast instead of per viewer.
  groupChanged(groupId: string, messages: import('@agentchat/shared').Message[] = []): void {
    const chat = messages.filter(m => !m.meta.approval);   // approvals arrive with the group
    const onlineUids = this.groupUserIds(groupId).filter(uid => this.sockets.has(uid));
    if (onlineUids.length) {
      const base = this.store.getGroupBase(groupId);
      for (const uid of onlineUids) {
        for (const m of chat) this.send(uid, { type: 'message.created', message: m });
        this.send(uid, { type: 'group.upserted', group: { ...base, folderId: this.store.folderFor(groupId, uid), unread: this.store.unreadFor(groupId, uid) } });
      }
    }
    for (const m of messages) this.notify(m);
  }

  // Every finished message that @-mentions people becomes a notification for
  // them. Messages pass through here more than once; the store ignores repeats.
  private notify(message: import('@agentchat/shared').Message): void {
    for (const { userId, notification } of this.store.notifyFromMessage(message)) {
      this.send(userId, { type: 'notification.created', notification });
    }
  }

  notificationsRead(byUser: Map<string, number[]>): void {
    for (const [userId, ids] of byUser) this.send(userId, { type: 'notifications.read', ids, unread: this.store.unreadNotifications(userId) });
  }

  broadcast(ev: ServerEvent): void {
    for (const uid of this.sockets.keys()) this.send(uid, ev);
  }

  // A message changed in place (streaming text, tool progress, approval state).
  messageChanged(message: import('@agentchat/shared').Message): void {
    if (!message.meta.approval) for (const uid of this.groupUserIds(message.groupId)) this.send(uid, { type: 'message.updated', message });
    this.notify(message);
  }

  // A group was deleted: tell the people who were in it.
  groupDeleted(groupId: string, userIds: string[]): void {
    for (const uid of userIds) this.send(uid, { type: 'group.deleted', groupId });
  }

  // A message went away (the owner listened in and passed).
  messageDeleted(groupId: string, id: number): void {
    for (const uid of this.groupUserIds(groupId)) this.send(uid, { type: 'message.deleted', groupId, id });
  }
}
