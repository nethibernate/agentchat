// Upgrade a COPY of a database with the current migrations and report the result.
//   npx tsx scripts/check-migration.ts <path-to-db>
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../apps/server/src/db.ts';
import { Store } from '../apps/server/src/store.ts';

const src = process.argv[2]!;
const copy = join(mkdtempSync(join(tmpdir(), 'agentchat-mig-')), 'copy.db');
copyFileSync(src, copy);
if (existsSync(src + '-wal')) copyFileSync(src + '-wal', copy + '-wal');

const before = new DatabaseSync(copy);
const v0 = (before.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const counts = (d: DatabaseSync) => ['users', 'workspaces', 'groups', 'members', 'messages']
  .map(t => `${t}=${(d.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n}`).join(' ');
const c0 = counts(before);
before.close();

const db = openDb(copy);
const v1 = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const store = new Store(db);
const groups = store.allGroupIds().map(id => store.getGroup(id, ''));
console.log(`version ${v0} → ${v1}`);
console.log(`before: ${c0}`);
console.log(`after:  ${counts(db)}`);
for (const g of groups) console.log(`group "${g.name}": state=${g.state} owner=${g.members.find(m => m.id === g.ownerId)?.name ?? '-'} tasks=${g.tasks.length} budget=$${g.budgetUsd} spent=$${g.spentUsd.toFixed(2)}`);
db.close();
