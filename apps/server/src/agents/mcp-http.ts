import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { GroupTool } from './adapter.ts';

// Serves a turn's group tools over MCP (streamable HTTP, stateless) for
// runtimes that take MCP servers by URL — ACP agents such as Kiro. Each turn
// registers its tools under a random token and releases it when it ends.
export class GroupToolServer {
  private turns = new Map<string, GroupTool[]>();
  private base = '';

  setBaseUrl(url: string): void { this.base = url; }

  register(tools: GroupTool[]): { url: string; release: () => void } {
    const token = randomBytes(18).toString('base64url');
    this.turns.set(token, tools);
    return { url: `${this.base}/mcp/${token}`, release: () => this.turns.delete(token) };
  }

  async handle(token: string, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const tools = this.turns.get(token);
    if (!tools) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'unknown or finished turn' }, id: null }));
      return;
    }
    const server = new McpServer({ name: 'agentchat', version: '0.1.0' });
    for (const t of tools) {
      server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, async (args: Record<string, unknown>) => {
        try {
          return { content: [{ type: 'text' as const, text: await t.run(args) }] };
        } catch (err) {
          return { content: [{ type: 'text' as const, text: String((err as Error)?.message ?? err) }], isError: true };
        }
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
