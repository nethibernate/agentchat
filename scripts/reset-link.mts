// Print a one-time password-reset link for an account — the way back in for
// the creator who forgot their password (members can also get one from the
// creator in the app).   npm run reset-link -- <user name>
// Uses AGENTCHAT_DB like the server (default data/agentchat.db).
import { resolve } from 'node:path';
import { openDb } from '../apps/server/src/db.ts';
import { Auth } from '../apps/server/src/auth.ts';

const name = process.argv[2];
const db = openDb(resolve(process.env.AGENTCHAT_DB ?? 'data/agentchat.db'));
const auth = new Auth(db);
const users = auth.listUsersInfo([]);
const user = users.find(u => u.name === name);
if (!user) {
  console.error(name ? `No user named "${name}".` : 'Usage: npm run reset-link -- <user name>');
  console.error(`Users: ${users.map(u => u.name).join(', ') || '(none)'}`);
  process.exit(1);
}
if (user.disabled) auth.setDisabled(user.id, false);
const { code, expiresAt } = auth.createResetLink(user.id, user.id);
const port = process.env.PORT ?? 8787;
console.log(`Reset link for ${user.name} (valid until ${new Date(expiresAt).toLocaleString()}):`);
console.log(`  http://localhost:${port}/reset/${code}`);
console.log(`  (in \`npm run dev\` use http://localhost:5173/reset/${code})`);
db.close();
