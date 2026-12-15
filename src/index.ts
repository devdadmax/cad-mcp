import { createMcpHandler } from 'agents/mcp/server';
import { agentNameSchema } from './domain/schema';
import { handleApi, json } from './server/api';
import { BoardObject } from './server/board-object';
import { BOARD_ID_PATTERN, DEFAULT_BOARD, type AppEnv } from './server/config';
import { buildMcpServer } from './server/mcp';

export { BoardObject };

function boardStub(env: AppEnv, boardId: string): DurableObjectStub<BoardObject> {
  const namespace = env.BOARDS as DurableObjectNamespace<BoardObject>;
  return namespace.get(namespace.idFromName(boardId));
}

/** Agents name themselves with an X-Agent-Name header or ?agent= on the MCP URL. */
function agentName(request: Request, url: URL): string {
  const raw = request.headers.get('x-agent-name') ?? url.searchParams.get('agent') ?? '';
  return agentNameSchema.parse(raw);
}

async function handleMcp(request: Request, env: AppEnv, ctx: ExecutionContext, url: URL, boardId: string) {
  const stub = boardStub(env, boardId);

  if (request.method === 'POST') {
    const client = request.headers.get('cf-connecting-ip') ?? 'local';
    const waitMs = await stub.rateLimit(client);
    if (waitMs > 0) {
      return json({ error: 'rate_limited', message: 'Too many MCP requests. Slow down.' }, 429, {
        'retry-after': String(Math.ceil(waitMs / 1000)),
      });
    }
  }

  const agent = agentName(request, url);
  // Stateless: a fresh server per request, bound to this board and this agent.
  const handler = createMcpHandler(() => buildMcpServer({ board: stub, boardId, agent }), {
    route: url.pathname,
  });
  return handler(request, env, ctx);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/mcp') return handleMcp(request, env, ctx, url, DEFAULT_BOARD);

    if (parts[0] === 'boards' && parts[1]) {
      const boardId = parts[1];
      if (!BOARD_ID_PATTERN.test(boardId)) return json({ error: 'not_found', message: 'Invalid board id.' }, 404);
      if (parts[2] === 'mcp' && parts.length === 3) return handleMcp(request, env, ctx, url, boardId);
      if (parts.length === 2 && request.method === 'GET') {
        // The dispatcher page is one static file; it reads the board id from the path.
        return env.ASSETS.fetch(new Request(new URL('/', url), request));
      }
    }

    if (parts[0] === 'api' && parts[1] === 'boards' && parts[2]) {
      const boardId = parts[2];
      if (!BOARD_ID_PATTERN.test(boardId)) return json({ error: 'not_found', message: 'Invalid board id.' }, 404);
      return handleApi(request, env, boardStub(env, boardId), parts.slice(3));
    }

    if (parts[0] === 'api' || parts[0] === 'boards')
      return json({ error: 'not_found', message: 'No such route.' }, 404);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<AppEnv>;
