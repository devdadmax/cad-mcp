import { createMcpHandler } from 'agents/mcp/server';
import { agentNameSchema } from './domain/schema';
import { createBoard, handleApi, json } from './server/api';
import { BoardObject } from './server/board-object';
import { BOARD_ID_PATTERN, type AppEnv } from './server/config';
import { API_HEADERS, PAGE_HEADERS, withHeaders } from './server/headers';
import { buildMcpServer } from './server/mcp';
import { BoardQuota } from './server/quota';
import { boardStub } from './server/stubs';

export { BoardObject, BoardQuota };

/** Agents name themselves with an X-Agent-Name header or ?agent= on the MCP URL. */
function agentName(request: Request, url: URL): string {
  const raw = request.headers.get('x-agent-name') ?? url.searchParams.get('agent') ?? '';
  return agentNameSchema.parse(raw);
}

const NO_BOARD = {
  error: 'not_found',
  message:
    'No such board. Boards are private and are deleted after a stretch without activity. Open the site to get a board of your own; its MCP endpoint is /boards/<board-id>/mcp.',
};

async function handleMcp(request: Request, env: AppEnv, ctx: ExecutionContext, url: URL, boardId: string) {
  const stub = boardStub(env, boardId);

  if (request.method === 'POST') {
    const client = request.headers.get('cf-connecting-ip') ?? 'local';
    const admission = await stub.admit(client);
    if (!admission.ok && admission.code === 'not_found') return json(NO_BOARD, 404);
    if (!admission.ok) {
      return json({ error: 'rate_limited', message: 'Too many MCP requests. Slow down.' }, 429, {
        'retry-after': String(Math.ceil(admission.waitMs / 1000)),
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

async function route(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);

  // There is no shared board; every visitor gets their own (see README, "Private boards").
  if (url.pathname === '/mcp') return json(NO_BOARD, 404);

  if (parts[0] === 'boards' && parts[1] && parts[2] === 'mcp' && parts.length === 3) {
    if (!BOARD_ID_PATTERN.test(parts[1])) return json(NO_BOARD, 404);
    return handleMcp(request, env, ctx, url, parts[1]);
  }

  if (parts[0] === 'api' && parts[1] === 'boards') {
    if (parts.length === 2) {
      if (request.method === 'POST') return createBoard(request, env);
      return json({ error: 'not_found', message: 'No such route.' }, 404);
    }
    const boardId = parts[2]!;
    if (!BOARD_ID_PATTERN.test(boardId)) return json(NO_BOARD, 404);
    return handleApi(request, env, boardStub(env, boardId), parts.slice(3));
  }

  if (parts[0] === 'api') return json({ error: 'not_found', message: 'No such route.' }, 404);
  // Pages are static assets and normally never reach the Worker; this covers anything that does.
  return withHeaders(await env.ASSETS.fetch(request), PAGE_HEADERS);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    return withHeaders(await route(request, env, ctx), API_HEADERS);
  },
} satisfies ExportedHandler<AppEnv>;
