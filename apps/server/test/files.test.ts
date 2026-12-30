import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { openDb } from '../src/db.ts';
import { pruneOrphanGroupFiles, rmDirWritable } from '../src/file-routes.ts';
import { NodeAgent } from '../src/node/client.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { Store } from '../src/store.ts';
import { agentHarness } from './harness.ts';

// Valid 1×1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

let h: Awaited<ReturnType<typeof agentHarness>>;

before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => h.reset());

async function uploadRaw(client: typeof h.owner, gid: string, name: string, body: Buffer | string) {
  const res = await fetch(`${h.srv.base}/api/groups/${gid}/files?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: {
      cookie: client.cookie,
      'content-type': 'application/octet-stream',
    },
    body: typeof body === 'string' ? body : new Uint8Array(body),
  });
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, data };
}

test('chat files: lossless upload/download, magic-byte image detection, XSS headers, permissions, and Hub-local AI mirroring', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);

  // Create an outsider user who is NOT in group g.
  const inv = (await h.owner.req('POST', '/api/invites')).data.code as string;
  const outsider = h.srv.client();
  await outsider.req('POST', `/api/invites/${inv}/redeem`, { name: 'outsider', password: 'password123' });

  // 1. Upload genuine PNG, arbitrary binary (.xlsx bytes), and spoofed SVG pretending to be .png.
  const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  const svgSpoof = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

  const upPng = await uploadRaw(h.owner, g.id, '原型截图.png', TINY_PNG);
  assert.equal(upPng.status, 200, JSON.stringify(upPng.data));
  assert.equal(upPng.data.file.isImage, true);
  assert.equal(upPng.data.file.mime, 'image/png');
  assert.equal(upPng.data.file.size, TINY_PNG.length);

  const upXlsx = await uploadRaw(h.owner, g.id, '战斗数值表.xlsx', xlsxBytes);
  assert.equal(upXlsx.status, 200, JSON.stringify(upXlsx.data));
  assert.equal(upXlsx.data.file.isImage, false);

  const upSvg = await uploadRaw(h.owner, g.id, 'evil.png', svgSpoof);
  assert.equal(upSvg.status, 200);
  assert.equal(upSvg.data.file.isImage, false, 'SVG must NEVER be classified as a safe inline raster image');

  // Outsider cannot upload to or download from group g.
  assert.equal((await uploadRaw(outsider, g.id, 'a.txt', 'hi')).status, 403);
  const outDl = await fetch(`${h.srv.base}/api/groups/${g.id}/files/${upPng.data.file.id}`, {
    headers: { cookie: outsider.cookie },
  });
  assert.equal(outDl.status, 403);

  // Download headers: genuine PNG supports ?inline=1; spoofed SVG always forces attachment + nosniff.
  const dlPngInline = await fetch(`${h.srv.base}/api/groups/${g.id}/files/${upPng.data.file.id}?inline=1`, {
    headers: { cookie: h.owner.cookie },
  });
  assert.equal(dlPngInline.status, 200);
  assert.equal(dlPngInline.headers.get('content-type'), 'image/png');
  assert.equal(dlPngInline.headers.get('x-content-type-options'), 'nosniff');
  assert.match(dlPngInline.headers.get('content-disposition') ?? '', /^inline;/);
  assert.deepEqual(Buffer.from(await dlPngInline.arrayBuffer()), TINY_PNG);

  const dlSvgInline = await fetch(`${h.srv.base}/api/groups/${g.id}/files/${upSvg.data.file.id}?inline=1`, {
    headers: { cookie: h.owner.cookie },
  });
  assert.equal(dlSvgInline.status, 200);
  assert.equal(dlSvgInline.headers.get('content-type'), 'application/octet-stream');
  assert.match(dlSvgInline.headers.get('content-disposition') ?? '', /^attachment;/);

  // 2. Post an attachment-only message (empty body!) and verify Hub-local AI sees mirrored paths + native image + read-only guard.
  const checks: Record<string, unknown> = {};
  h.setScript(async function* (req) {
    checks.prompt = req.prompt;
    checks.images = req.images;
    checks.cwds = req.cwds;
    const imgPath = req.images?.[0]?.path;
    if (imgPath) {
      checks.readAllow = (await req.approve({ tool: 'Read', input: { file_path: imgPath }, signal: req.signal })).allow;
      checks.writeDeny = (await req.approve({ tool: 'Write', input: { file_path: imgPath }, signal: req.signal })).allow;
      checks.bashRmDeny = (await req.approve({ tool: 'Bash', input: { command: `rm -f "${imgPath}"` }, signal: req.signal })).allow;
      // Under full permission tier, inline python -c reading an attachment must be allowed (e.g. openpyxl on .xlsx),
      // while direct shell deletion targeting filesDir remains auto-denied.
      checks.pythonReadAllow = (await req.approve({
        tool: 'Bash',
        input: { command: `python -c "print(open(r'${imgPath}','rb').read(4))"` },
        signal: req.signal,
      })).allow;
    }
    const rawBlob = join(h.srv.dir, 'group-files-store', g.id, upXlsx.data.file.id);
    checks.rawStoreDeny = (await req.approve({ tool: 'Read', input: { file_path: rawBlob }, signal: req.signal })).allow;
    const readTool = req.tools.find(t => t.name === 'read_message');
    if (readTool) {
      const midMatch = req.prompt.match(/\[#(\d+)\s+[^\]]+\]:\s*\[图片附件:/);
      if (midMatch?.[1]) checks.readMessage = await readTool.run({ id: Number(midMatch[1]) });
    }
    yield* reply('收到附件');
  });

  // Switch group to `full` tier so we verify both:
  //   - `filesDir` write/delete is STILL hard-denied even in `full` tier
  //   - `python -c` reading a mirrored attachment is allowed (not blocked by strictRoRoots)
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission: 'full' })).status, 200);

  const postRes = await h.owner.req('POST', `/api/groups/${g.id}/messages`, {
    body: '',
    attachmentIds: [upPng.data.file.id, upXlsx.data.file.id, upSvg.data.file.id],
  });
  assert.equal(postRes.status, 200, JSON.stringify(postRes.data));
  assert.equal(postRes.data.message.meta.attachments.length, 3);
  await h.idle(g.id);

  // Re-attaching an already-sent fileId must fail with 400.
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/messages`, {
    body: 'reuse', attachmentIds: [upPng.data.file.id],
  })).status, 400);

  // Empty body + no attachments must fail with 400.
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/messages`, { body: '   ', attachmentIds: [] })).status, 400);

  // AI received lossless mirrored files, native PNG image (only 1 — NOT the spoofed SVG!), and read-only enforcement.
  const prompt = String(checks.prompt ?? '');
  assert.match(prompt, /图片附件: 原型截图\.png/);
  assert.match(prompt, /文件附件: 战斗数值表\.xlsx/);
  const imgs = checks.images as { path: string; mime: string; name: string }[];
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0]!.mime, 'image/png');
  assert.deepEqual(readFileSync(imgs[0]!.path), TINY_PNG);
  assert.equal(checks.readAllow, true, 'Read in mirrored group-files dir must auto-allow');
  assert.equal(checks.writeDeny, false, 'Write in mirrored group-files dir must be denied');
  assert.equal(checks.bashRmDeny, false, 'Shell delete in mirrored group-files dir must be denied');
  assert.equal(checks.pythonReadAllow, true, 'Inline python -c reading mirrored attachment must not be blocked by autoDecide');
  assert.equal(checks.rawStoreDeny, false, 'Direct access to group-files-store must be denied');

  // read_message tool includes attachment local read-only paths even on empty-body messages.
  assert.match(String(checks.readMessage ?? ''), /文件附件: 战斗数值表\.xlsx.*本机只读路径:/);

  // Verify exact xlsx bytes on mirrored disk AND that it is an isolated read-only copy (not a hardlink).
  const m = prompt.match(/战斗数值表\.xlsx[^·]*· 本机只读路径: ([^\]]+)/);
  assert.ok(m?.[1], `expected mirrored xlsx path in prompt: ${prompt}`);
  const mirrorXlsxPath = m[1]!.trim();
  assert.deepEqual(readFileSync(mirrorXlsxPath), xlsxBytes);
  const mirrorStat = statSync(mirrorXlsxPath);
  const storeStat = statSync(join(h.srv.dir, 'group-files-store', g.id, upXlsx.data.file.id));
  if (mirrorStat.ino !== 0 && storeStat.ino !== 0) {
    assert.notEqual(mirrorStat.ino, storeStat.ino, 'mirror copy must not hardlink canonical store inode');
  }
  assert.equal(mirrorStat.mode & 0o222, 0, 'mirrored file must be read-only (0o444)');

  // Search finds attachment-only messages by committed attachment filename.
  const searchRes = await h.owner.req('GET', `/api/groups/${g.id}/messages/search?q=${encodeURIComponent('战斗数值表')}`);
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.data.messages.length, 1);
  assert.equal(searchRes.data.messages[0].id, postRes.data.message.id);

  // @-mention notification includes attachment summary when mentioning another human.
  const inv2 = (await h.owner.req('POST', '/api/invites')).data.code as string;
  const colleague = h.srv.client();
  const colRes = await colleague.req('POST', `/api/invites/${inv2}/redeem`, { name: '策划同事', password: 'password123' });
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [colRes.data.user.id] });
  const upNotice = await uploadRaw(h.owner, g.id, '配表说明.txt', 'hello');
  assert.equal(upNotice.status, 200);
  await h.owner.req('POST', `/api/groups/${g.id}/messages`, {
    body: '@策划同事',
    attachmentIds: [upNotice.data.file.id],
  });
  const notes = await colleague.req('GET', '/api/notifications');
  assert.equal(notes.status, 200);
  const hitNote = notes.data.notifications.find((n: any) => String(n.body).includes('配表说明.txt'));
  assert.ok(hitNote, `expected notification body to include attachment summary, got: ${JSON.stringify(notes.data.notifications)}`);

  // Orphan draft GC prunes stale unattached drafts without touching committed files.
  const upOrphan = await uploadRaw(h.owner, g.id, '草稿未发.txt', 'orphan');
  assert.equal(upOrphan.status, 200);
  const orphanBlob = join(h.srv.dir, 'group-files-store', g.id, upOrphan.data.file.id);
  assert.ok(existsSync(orphanBlob));
  const gcDb = openDb(join(h.srv.dir, 'test.db'));
  try {
    const gcStore = new Store(gcDb);
    gcDb.prepare('UPDATE group_files SET created_at = created_at - 100000 WHERE id = ?').run(upOrphan.data.file.id);
    assert.equal(pruneOrphanGroupFiles(h.srv.dir, gcStore, 60_000), 1);
    assert.equal(existsSync(orphanBlob), false);
    assert.equal(gcStore.getGroupFile(g.id, upOrphan.data.file.id), null);
    assert.ok(gcStore.getGroupFile(g.id, upXlsx.data.file.id), 'committed file must remain intact');
  } finally {
    gcDb.close();
  }

  // Subsequent text-only turn does NOT re-send the old PNG in req.images.
  h.fake.turns = [];
  h.setScript(() => reply('好的'));
  await h.say(g.id, '继续处理刚才的需求');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1);
  assert.equal(h.fake.turns[0]!.images, undefined, 'old images must not be re-sent in req.images on later turns');

  // `?draft=1` cleanup NEVER deletes an already-committed message attachment,
  // while deleting an unattached draft succeeds normally.
  const draftSkip = await h.owner.req('DELETE', `/api/groups/${g.id}/files/${upXlsx.data.file.id}?draft=1`);
  assert.equal(draftSkip.status, 200);
  assert.equal(draftSkip.data.skipped, true);
  assert.equal((await fetch(`${h.srv.base}/api/groups/${g.id}/files/${upXlsx.data.file.id}`, { headers: { cookie: h.owner.cookie } })).status, 200);
  const upTempDraft = await uploadRaw(h.owner, g.id, 'cancel-me.txt', 'bye');
  assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/files/${upTempDraft.data.file.id}?draft=1`)).status, 200);
  assert.equal((await fetch(`${h.srv.base}/api/groups/${g.id}/files/${upTempDraft.data.file.id}`, { headers: { cookie: h.owner.cookie } })).status, 404);

  // Group snapshot includes committed files list; deleting one removes it from list & disk immediately.
  const gSnap = await h.group(g.id);
  assert.equal(gSnap.files.length, 4);
  const delRes = await h.owner.req('DELETE', `/api/groups/${g.id}/files/${upSvg.data.file.id}`);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.group.files.length, 3);
  const dlGone = await fetch(`${h.srv.base}/api/groups/${g.id}/files/${upSvg.data.file.id}`, {
    headers: { cookie: h.owner.cookie },
  });
  assert.equal(dlGone.status, 404);

  // Deleting ALL remaining files sweeps Hub's mirror dir cleanly (no stale last-file residue).
  const storeDir = join(h.srv.dir, 'group-files-store', g.id);
  const mirrorDir = join(h.srv.dir, 'group-files', g.id);
  assert.ok(existsSync(storeDir));
  assert.ok(existsSync(mirrorDir));
  for (const f of delRes.data.group.files as { id: string }[]) {
    assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/files/${f.id}`)).status, 200);
  }
  assert.equal(existsSync(mirrorDir), false, 'mirror dir must be removed once last group file is deleted');

  // Deleting group cleans up storage cleanly (even with read-only mirrored files present).
  const upFinal = await uploadRaw(h.owner, g.id, 'final.txt', 'bye');
  await h.owner.req('POST', `/api/groups/${g.id}/messages`, { body: '', attachmentIds: [upFinal.data.file.id] });
  await h.idle(g.id);
  assert.ok(existsSync(mirrorDir));
  assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}`)).status, 200);
  assert.equal(existsSync(storeDir), false);
  assert.equal(existsSync(mirrorDir), false);
});

test('chat files on remote node: HTTP Bearer fetch + sha256 cache reuse + least-privilege 403 + chunked RPC fallback', async () => {
  const nodeData1 = mkdtempSync(join(tmpdir(), 'agentchat-node-files-1-'));
  const nodeData2 = mkdtempSync(join(tmpdir(), 'agentchat-node-files-2-'));
  const nodeModel = { id: 'node-file-m', model: 'node-file-m', runtime: 'claude-code' as const, provider: 'Anthropic', client: 'Claude Code', efforts: [], defaultEffort: '' };

  let script1: Script = () => reply('node1 ok');
  const fake1 = new FakeAdapter((req, i) => script1(req, i));
  const fake2 = new FakeAdapter(() => reply('node2 ok'));

  // Pair two nodes: node1 uses HTTP fetchFile (real production path) and joins group g;
  // node2 uses pure-WS chunked fallback and does NOT join group g first.
  const pairNode = async (name: string) => {
    const pr = await h.owner.req('POST', '/api/nodes/pairing', { name });
    const cl = await fetch(`${h.srv.base}/api/nodes/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
    }).then(r => r.json() as Promise<any>);
    return { nodeId: cl.node.id as string, token: cl.token as string };
  };

  const n1 = await pairNode('pc-http');
  const n2 = await pairNode('pc-ws');
  let httpDownloads = 0;

  const ws1 = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${n1.token}` } });
  const ws2 = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${n2.token}` } });
  await Promise.all([
    new Promise((res, rej) => { ws1.once('open', res); ws1.once('error', rej); }),
    new Promise((res, rej) => { ws2.once('open', res); ws2.once('error', rej); }),
  ]);

  const agent1 = new NodeAgent({
    adapters: { 'claude-code': fake1 },
    dataDir: nodeData1,
    worktreeRoot: join(nodeData1, 'wt'),
    allowedDirs: () => [],
    catalog: new ModelCatalog({ detect: false, extra: [nodeModel] }),
    fetchFile: async (groupId, fileId, destTmp) => {
      httpDownloads++;
      const res = await fetch(`${h.srv.base}/api/node/groups/${groupId}/files/${fileId}`, {
        headers: { authorization: `Bearer ${n1.token}` },
      });
      assert.equal(res.status, 200);
      const ws = createWriteStream(destTmp);
      const buf = Buffer.from(await res.arrayBuffer());
      await new Promise<void>((r, rej) => { ws.on('error', rej); ws.on('finish', r); ws.end(buf); });
    },
  });
  const agent2 = new NodeAgent({
    adapters: { 'claude-code': fake2 },
    dataDir: nodeData2,
    worktreeRoot: join(nodeData2, 'wt'),
    allowedDirs: () => [],
    catalog: new ModelCatalog({ detect: false, extra: [nodeModel] }),
    // Intentionally omit fetchFile to exercise chunked WS `turn.fileChunk` fallback.
  });

  try {
    await agent1.attach(new Peer(ws1 as unknown as Wire), 'pc-http');
    await agent2.attach(new Peer(ws2 as unknown as Wire), 'pc-ws');

    const g = await h.newGroup([], []);
    const add1 = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
      agents: [{ id: 'node-file-m', name: '远程AI1', nodeId: n1.nodeId, dirs: [] }],
    });
    assert.equal(add1.status, 200, JSON.stringify(add1.data));

    const payload = Buffer.from('策划配置表原文：HP=100, ATK=25\n');
    const upDoc = await uploadRaw(h.owner, g.id, '配置说明.txt', payload);
    const upImg = await uploadRaw(h.owner, g.id, 'ui.png', TINY_PNG);
    assert.equal(upDoc.status, 200);
    assert.equal(upImg.status, 200);

    // Send message mentioning 远程AI1 with both files.
    const post = await h.owner.req('POST', `/api/groups/${g.id}/messages`, {
      body: '@远程AI1 看下这两个文件',
      attachmentIds: [upDoc.data.file.id, upImg.data.file.id],
    });
    assert.equal(post.status, 200);
    await h.idle(g.id);

    // Node 1 downloaded both files once over HTTP and passed remote-local paths & image to fake1.
    assert.equal(httpDownloads, 2);
    assert.equal(fake1.turns.length, 1);
    const turn1 = fake1.turns[0]!;
    assert.equal(turn1.images?.length, 1);
    assert.ok(turn1.images![0]!.path.startsWith(join(nodeData1, 'group-files', g.id)));
    assert.deepEqual(readFileSync(turn1.images![0]!.path), TINY_PNG);
    const m1 = turn1.prompt.match(/配置说明\.txt[^·]*· 本机只读路径: ([^\]]+)/);
    assert.ok(m1?.[1]);
    assert.ok(m1[1]!.trim().startsWith(join(nodeData1, 'group-files', g.id)));
    assert.deepEqual(readFileSync(m1[1]!.trim()), payload);
    assert.equal(statSync(m1[1]!.trim()).mode & 0o222, 0, 'remote mirrored file must be read-only (0o444)');

    // Second turn on Node 1 hits sha256 cache → ZERO additional HTTP downloads!
    await h.say(g.id, '@远程AI1 再核对一下');
    await h.idle(g.id);
    assert.equal(httpDownloads, 2, 'subsequent turn must hit local sha256 cache with 0 downloads');

    // Node 2 is NOT in group g yet → least-privilege HTTP endpoint must return 403.
    const forbid = await fetch(`${h.srv.base}/api/node/groups/${g.id}/files/${upDoc.data.file.id}`, {
      headers: { authorization: `Bearer ${n2.token}` },
    });
    assert.equal(forbid.status, 403);

    // Now add Node 2 into group g and trigger it with a text-only message:
    // - chunked WS fallback mirrors exact files to nodeData2 (paths appear in text history);
    // - fresh-join turn does NOT flood req.images with older historical screenshots from earlier turns.
    const add2 = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
      agents: [{ id: 'node-file-m', name: '远程AI2', nodeId: n2.nodeId, dirs: [] }],
    });
    assert.equal(add2.status, 200);
    await h.say(g.id, '@远程AI2 也看下文件');
    await h.idle(g.id);
    assert.equal(fake2.turns.length, 1);
    assert.equal(fake2.turns[0]!.images, undefined, 'fresh-join text-only turn must not inject older historical screenshots into req.images');
    const m2 = fake2.turns[0]!.prompt.match(/配置说明\.txt[^·]*· 本机只读路径: ([^\]]+)/);
    assert.ok(m2?.[1]);
    assert.ok(m2[1]!.trim().startsWith(join(nodeData2, 'group-files', g.id)));
    assert.deepEqual(readFileSync(m2[1]!.trim()), payload);

    // Deleting ALL files sweeps Node 1's mirror cache on its next turn (no stale last-file residue).
    assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/files/${upDoc.data.file.id}`)).status, 200);
    assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/files/${upImg.data.file.id}`)).status, 200);
    await h.say(g.id, '@远程AI1 附件都删除了');
    await h.idle(g.id);
    assert.equal(existsSync(join(nodeData1, 'group-files', g.id)), false, 'remote node must sweep mirror dir when last group file is deleted');

    // Re-upload a file so both direct-mode (0-worktree) remote nodes cache it,
    // then delete the group and verify BOTH remote nodes clean up `group-files/<gid>`.
    const upFresh = await uploadRaw(h.owner, g.id, '清理测试.txt', 'cleanup');
    assert.equal(upFresh.status, 200);
    await h.owner.req('POST', `/api/groups/${g.id}/messages`, {
      body: '@远程AI1 @远程AI2 看下这个',
      attachmentIds: [upFresh.data.file.id],
    });
    await h.idle(g.id);
    assert.ok(existsSync(join(nodeData1, 'group-files', g.id)));
    assert.ok(existsSync(join(nodeData2, 'group-files', g.id)));
    assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}`)).status, 200);
    assert.equal(existsSync(join(nodeData1, 'group-files', g.id)), false, 'direct-mode node 1 must remove group-files on group delete');
    assert.equal(existsSync(join(nodeData2, 'group-files', g.id)), false, 'direct-mode node 2 must remove group-files on group delete');
  } finally {
    ws1.close();
    ws2.close();
    rmDirWritable(nodeData1);
    rmDirWritable(nodeData2);
  }
});
