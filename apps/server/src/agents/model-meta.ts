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

// Reference prices (USD per 1M tokens) for runtimes that report tokens instead
// of dollars (Codex, Antigravity, custom OpenAI-compatible APIs), so group and
// personal AI budgets still enforce a spend gate across all runtimes.
const REFERENCE_PRICES: [RegExp, ModelPrice][] = [
  [/^deepseek-chat/i, { inputPerM: 0.27, cachedPerM: 0.07, outputPerM: 1.1, offPeak: 'deepseek' }],
  [/^deepseek-reasoner/i, { inputPerM: 0.55, cachedPerM: 0.14, outputPerM: 2.19, offPeak: 'deepseek' }],
  [/claude.*opus/i, { inputPerM: 15, cachedPerM: 1.5, outputPerM: 75 }],
  [/claude.*sonnet/i, { inputPerM: 3, cachedPerM: 0.3, outputPerM: 15 }],
  [/claude.*haiku/i, { inputPerM: 0.8, cachedPerM: 0.08, outputPerM: 4 }],
  [/gemini.*flash/i, { inputPerM: 0.3, cachedPerM: 0.075, outputPerM: 2.5 }],
  [/gemini.*pro/i, { inputPerM: 1.25, cachedPerM: 0.31, outputPerM: 10 }],
  [/(?:^|[-_])mini(?:$|[-_\d])/i, { inputPerM: 0.4, cachedPerM: 0.1, outputPerM: 1.6 }],
  [/gpt-5|codex|^o[134](?:$|-)/i, { inputPerM: 2.5, cachedPerM: 0.625, outputPerM: 10 }],
  [/gpt-4/i, { inputPerM: 2.5, cachedPerM: 1.25, outputPerM: 10 }],
  [/grok/i, { inputPerM: 3, cachedPerM: 0.75, outputPerM: 15 }],
  [/qwen/i, { inputPerM: 0.4, cachedPerM: 0.1, outputPerM: 1.2 }],
];

// Reference USD equivalent per Kiro credit (~$20 / 1,000 credits) for budget gating.
export const CREDIT_USD = 0.02;
export const creditCostUsd = (credits: number): number => (credits > 0 ? credits * CREDIT_USD : 0);

// The price for a model name as an endpoint reports it ("deepseek-flash[1m]" → deepseek-flash).
export function priceFor(model: string): ModelPrice | undefined {
  const clean = model.replace(/\[[^\]]*\]$/, '').trim();
  if (!clean) return undefined;
  const exact = DEEPSEEK_PRICES[clean];
  if (exact) return exact;
  for (const [re, price] of REFERENCE_PRICES) if (re.test(clean)) return price;
  return undefined;
}

// ---- tags ----

const T = (capability: ModelTags['capability'], cost: ModelTags['cost'], speed: ModelTags['speed'], context: string, strengths: string[], note = ''): ModelTags =>
  ({ capability, cost, speed, context, strengths, note });

// What is known about each family, used until you change it. Every runtime
// (Claude Code, Codex, Kiro, Antigravity, API) is evaluated with the same scale.
export function defaultTags(m: AgentModel): ModelTags {
  const id = m.id.toLowerCase();
  const credits = m.runtime.startsWith('acp:') ? Number((m.note ?? '').match(/([\d.]+)x/)?.[1] ?? 0) : 0;
  const acpCost = (fallback: ModelTags['cost']): ModelTags['cost'] =>
    !credits ? fallback : credits >= 2 ? 'high' : credits >= 1 ? 'medium' : credits >= 0.3 ? 'low' : 'very-low';

  if (id.includes('opus')) return T('top', acpCost('high'), 'slow', '1M', ['架构设计', '疑难问题', '关键代码', '方案'], m.note ?? '');
  if (id.includes('fable')) return T('top', acpCost('high'), 'medium', '1M', ['复杂任务', '长链路推理'], m.note ?? '');
  if (id.includes('sonnet')) return T('strong', acpCost('medium'), 'medium', '1M', ['日常开发', '前端', '测试', '重构'], m.note ?? '');
  if (id.includes('haiku')) return T('standard', acpCost('low'), 'fast', '200k', ['文档', '简单修改', '整理'], m.note ?? '');
  if (id.includes('deepseek-v4-pro') || id.includes('deepseek-reasoner')) return T('strong', 'low', 'medium', '1M', ['日常开发', '推理', '第二意见']);
  if (id.includes('deepseek')) return T('standard', 'very-low', 'fast', '1M', ['大批量简单活', '文档', '测试']);
  if (m.runtime === 'codex') {
    const isLight = /(?:^|[-_])(mini|nano|image)(?:$|[-_\d])/i.test(id);
    const isTop = !isLight && /(?:5\.|pro|max|codex)/i.test(id);
    return T(isTop ? 'top' : isLight ? 'standard' : 'strong', 'subscription', isLight ? 'fast' : 'medium', '', isLight ? ['快速修改', '测试', '文档'] : ['架构设计', '代码编写', '代码审查', '交叉验证']);
  }
  if (id.includes('gemini') || m.runtime === 'acp:antigravity') {
    const isLite = /flash-lite|lite|nano/i.test(id);
    const isFlash = /flash|mini/i.test(id);
    const isPro = /pro|ultra/i.test(id);
    return T(
      isPro ? 'top' : isLite ? 'light' : isFlash ? 'standard' : 'strong',
      acpCost(isLite || isFlash ? 'low' : 'medium'),
      isLite || isFlash ? 'fast' : 'medium',
      '1M',
      isLite || isFlash ? ['快速响应', '文档', '日常修改'] : ['架构设计', '复杂推理', '全栈开发'],
      m.note ?? '',
    );
  }
  if (/(?:^|[-_])(nano|lite)(?:$|[-_\d])/i.test(id)) return T('light', acpCost('very-low'), 'fast', '', ['快速响应', '文档', '简单修改'], m.note ?? '');
  if (/(?:^|[-_])mini(?:$|[-_\d])/i.test(id)) return T('standard', acpCost('low'), 'fast', '', ['日常修改', '文档', '测试'], m.note ?? '');
  if (/\bgpt-5|\bo[13](?:$|-)|\bgrok-4/i.test(id)) return T('top', acpCost('medium'), 'medium', '', ['架构设计', '复杂推理', '关键代码'], m.note ?? '');
  if (/\bgpt-4|\bo4-mini|\bgrok|\bqwen.*(coder|max)/i.test(id)) return T('strong', acpCost('medium'), 'medium', '', ['日常开发', '代码编写', '审查'], m.note ?? '');
  if (m.runtime.startsWith('acp:')) {
    const cap: ModelTags['capability'] = credits >= 2 ? 'top' : credits >= 1 ? 'strong' : 'standard';
    return T(cap, acpCost('medium'), 'medium', '', ['日常开发', '代码审查'], m.note ?? '');
  }
  return T('standard', 'medium', 'medium', '', []);
}

// Edits are stored per model id and only for fields you changed.
export type TagOverrides = Record<string, Partial<ModelTags> & { ownerUse?: boolean }>;

// All runtimes and models are equal by default: every available model is allowed
// for the owner unless the user explicitly switches it off in Model Tags.
export function withTags(m: AgentModel, o: TagOverrides): AgentModel {
  const own = o[m.id] ?? {};
  const { ownerUse, ...tagEdits } = own;
  return { ...m, tags: { ...defaultTags(m), ...tagEdits }, ownerUse: ownerUse ?? true };
}

const COST_RANK: Record<ModelTags['cost'], number> = { 'very-low': 0, low: 1, subscription: 2, medium: 3, high: 4 };
const SPEED_RANK: Record<ModelTags['speed'], number> = { fast: 0, medium: 1, slow: 2 };
const TRIAGE_CAP_RANK: Record<ModelTags['capability'], number> = { light: 0, standard: 1, strong: 2, top: 3 };

// Pick the cheapest & fastest model across all available runtimes for listening triage.
export function pickAutoTriageModel(models: AgentModel[]): AgentModel | null {
  if (!models.length) return null;
  let best = models[0]!;
  let bestKey = triageScore(best);
  for (let i = 1; i < models.length; i++) {
    const m = models[i]!;
    const k = triageScore(m);
    if (k < bestKey) { best = m; bestKey = k; }
  }
  return best;
}

function triageScore(m: AgentModel): number {
  const t = m.tags ?? defaultTags(m);
  return COST_RANK[t.cost] * 100 + SPEED_RANK[t.speed] * 10 + TRIAGE_CAP_RANK[t.capability];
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
