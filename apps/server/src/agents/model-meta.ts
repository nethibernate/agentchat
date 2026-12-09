import type { AgentModel, ModelPrice, ModelTags } from '@agentchat/shared';

// ---- prices ----

// DeepSeek, USD per 1M tokens at peak; off-peak is half
// (https://api-docs.deepseek.com/quick_start/pricing).
export const DEEPSEEK_PRICES: Record<string, ModelPrice> = {
  'deepseek-flash': { inputPerM: 0.3, cachedPerM: 0.006, outputPerM: 1.2, offPeak: 'deepseek' },
  'deepseek-v4-pro': { inputPerM: 1.32, cachedPerM: 0.044, outputPerM: 3.96, offPeak: 'deepseek' },
};

// DeepSeek's peak hours: 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday.
export function deepseekPeak(at: Date): boolean {
  const day = at.getUTCDay(), h = at.getUTCHours();
  return day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

export interface TokenUse { input: number; cached: number; output: number }

export function costOf(p: ModelPrice, u: TokenUse, at = new Date()): number {
  const k = p.offPeak === 'deepseek' && !deepseekPeak(at) ? 0.5 : 1;
  return k * (u.input * p.inputPerM + u.cached * p.cachedPerM + u.output * p.outputPerM) / 1_000_000;
}

// The price for a model name as an endpoint reports it ("deepseek-flash[1m]" → deepseek-flash).
export const priceFor = (model: string): ModelPrice | undefined => DEEPSEEK_PRICES[model.replace(/\[[^\]]*\]$/, '')];

// ---- tags ----

const T = (capability: ModelTags['capability'], cost: ModelTags['cost'], speed: ModelTags['speed'], context: string, strengths: string[], note = ''): ModelTags =>
  ({ capability, cost, speed, context, strengths, note });

// What is known about each family, used until you change it.
export function defaultTags(m: AgentModel): ModelTags {
  const id = m.id.toLowerCase();
  if (id.includes('opus')) return T('top', 'high', 'slow', '1M', ['架构设计', '疑难问题', '关键代码', '方案']);
  if (id.includes('fable')) return T('top', 'high', 'medium', '1M', ['复杂任务', '长链路推理']);
  if (id.includes('sonnet')) return T('strong', 'medium', 'medium', '1M', ['日常开发', '前端', '测试', '重构']);
  if (id.includes('haiku')) return T('standard', 'low', 'fast', '200k', ['文档', '简单修改', '整理']);
  if (id.includes('deepseek-v4-pro')) return T('strong', 'low', 'medium', '1M', ['日常开发', '推理', '第二意见']);
  if (id.includes('deepseek')) return T('standard', 'very-low', 'fast', '1M', ['大批量简单活', '文档', '测试']);
  if (m.runtime === 'codex') return T(id.includes('image') ? 'standard' : 'strong', 'subscription', 'medium', '', ['代码审查', '交叉验证', '另一家模型的视角']);
  if (m.runtime.startsWith('acp:')) {
    const credits = Number((m.note ?? '').match(/([\d.]+)x/)?.[1] ?? 1);
    const cost = credits >= 2 ? 'high' : credits >= 1 ? 'medium' : credits >= 0.3 ? 'low' : 'very-low';
    return T(credits >= 2 ? 'strong' : credits >= 1 ? 'strong' : 'standard', cost, 'medium', '', ['另一家模型的视角'], m.note ?? '');
  }
  return T('standard', 'medium', 'medium', '', []);
}

// Edits are stored per model id and only for fields you changed.
export type TagOverrides = Record<string, Partial<ModelTags> & { ownerUse?: boolean }>;

// Models the owner may use for new members when you have not chosen: the
// main Claude models and one cheap and one cross-check option.
const DEFAULT_OWNER_USE = /^(claude-(opus|sonnet|haiku)-|deepseek-flash$|codex-6\.2-sol$)/;

export function withTags(m: AgentModel, o: TagOverrides): AgentModel {
  const own = o[m.id] ?? {};
  const { ownerUse, ...tagEdits } = own;
  return { ...m, tags: { ...defaultTags(m), ...tagEdits }, ownerUse: ownerUse ?? DEFAULT_OWNER_USE.test(m.id) };
}

// One line per model for the owner's prompt.
export function describeModel(m: AgentModel): string {
  const t = m.tags!;
  const parts = [
    `能力${({ top: '顶级', strong: '强', standard: '中', light: '轻量' })[t.capability]}`,
    ({ high: '价格高', medium: '价格中', low: '价格低', 'very-low': '很便宜', subscription: '订阅制（不按次计费）' })[t.cost],
    ({ fast: '快', medium: '中速', slow: '慢' })[t.speed],
    ...(t.context ? [`上下文 ${t.context}`] : []),
  ];
  const efforts = m.efforts.length ? `；effort 可选 ${m.efforts.join('/')}（默认 ${m.defaultEffort}）` : '';
  return `- ${m.id}（${m.client}）：${parts.join('，')}${t.strengths.length ? `；擅长 ${t.strengths.join('、')}` : ''}${t.note ? `；${t.note}` : ''}${efforts}`;
}
