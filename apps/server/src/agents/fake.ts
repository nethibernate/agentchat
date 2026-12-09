import type { AgentAdapter, AgentEvent, CompactRequest, CompactResult, TurnRequest } from './adapter.ts';

// Scripted adapter for tests: each turn's behaviour comes from `script`,
// which sees the request and returns the events to emit.
export type Script = (req: TurnRequest, turn: number) => AsyncIterable<AgentEvent> | AgentEvent[];

export class FakeAdapter implements AgentAdapter {
  turns: TurnRequest[] = [];
  compacted: CompactRequest[] = [];
  compactResult: CompactResult = { ok: true, message: '', used: 20_000, window: 200_000, costUsd: 0.05 };
  compactWait: Promise<void> | null = null;   // tests hold a compaction open with this
  constructor(public script: Script) {}

  async *run(req: TurnRequest): AsyncIterable<AgentEvent> {
    this.turns.push(req);
    for await (const ev of this.script(req, this.turns.length)) {
      if (req.signal.aborted) { yield { type: 'error', message: '已被停止' }; return; }
      yield ev;
    }
  }

  async compact(req: CompactRequest): Promise<CompactResult> {
    this.compacted.push(req);
    if (this.compactWait) {
      const stopped = new Promise<void>(r => req.signal?.addEventListener('abort', () => r(), { once: true }));
      await Promise.race([this.compactWait, stopped]);
      if (req.signal?.aborted) return { ok: false, message: '已被停止' };
    }
    return this.compactResult;
  }
}

// A turn that just replies with text.
export const reply = (text: string, sessionId = 's1'): AgentEvent[] => [
  { type: 'session', id: sessionId },
  { type: 'segment' },
  { type: 'text_delta', text },
  { type: 'result', text, isError: false, costUsd: 0.01, durationMs: 5 },
];

// Call one of the group tools the runner offered this turn, like a model would.
export async function callTool(req: TurnRequest, name: string, input: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const t = req.tools.find(x => x.name === name);
  if (!t) return { ok: false, text: `no tool ${name}` };
  try { return { ok: true, text: await t.run(input) }; } catch (e) { return { ok: false, text: String((e as Error).message) }; }
}
