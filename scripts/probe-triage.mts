// Live check of the listening triage: one call to the cheap model on your own login.
// Run from apps/server: node --import tsx ../../scripts/probe-triage.mts
import { claudeTriage } from '../apps/server/src/agents/triage.ts';
import { AGENT_MODELS } from '@agentchat/shared';

const haiku = AGENT_MODELS.find(m => m.id === 'claude-haiku-5.5')!;
const base = {
  groupName: '订单导出', ownerName: '策划', people: ['alice', 'bob'],
  agents: [{ name: '后端开发', about: '接口、数据库' }], tasks: ['#1 导出 CSV 接口（后端开发，doing）'],
  earlier: [{ sender: '后端开发', ai: true, body: '#1 导出接口写好了，等测试' }],
};
const t = claudeTriage(haiku);
for (const fresh of [
  [{ sender: 'bob', body: '中午吃啥？' }, { sender: 'alice', body: '楼下面馆吧' }],
  [{ sender: 'bob', body: '导出的 CSV 还要加一列下单时间，客户刚提的' }],
]) {
  const t0 = Date.now();
  const r = await t({ ...base, fresh }, new AbortController().signal);
  console.log(JSON.stringify(fresh.map(m => m.body)), '→', r.join ? 'JOIN' : 'PASS', '|', r.reason, '|', `$${r.costUsd.toFixed(5)}`, `${Date.now() - t0}ms`);
}
