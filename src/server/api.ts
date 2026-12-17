import { z } from 'zod';
import type { BoardErrorCode } from '../domain/board';
import type { BoardObject } from './board-object';
import { newBoardId, quotaFromEnv, type AppEnv } from './config';
import type { Result } from './port';
import { boardStub, quotaStub } from './stubs';

const STATUS: Record<BoardErrorCode, number> = { not_found: 404, invalid: 422, conflict: 409, limit: 429 };

const dispatcherName = z.string().trim().min(1).max(40).catch('Dispatcher');

const approveBody = z.object({
  dispatcher: dispatcherName,
  edits: z.record(z.string(), z.unknown()).optional(),
});
const denyBody = z.object({ dispatcher: dispatcherName, note: z.string().trim().max(500).optional() });
const scenarioBody = z.object({ running: z.boolean() });
const resetBody = z.object({ dispatcher: dispatcherName });

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

function fromResult<T>(result: Result<T>): Response {
  return result.ok ? json(result.value) : json({ error: result.code, message: result.message }, STATUS[result.code]);
}

// Requiring a JSON content type keeps plain cross-site form posts away from every POST route: a
// cross-origin JSON request needs a CORS preflight, which this API never grants.
function notJson(request: Request): Response | null {
  if (request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null;
  return json({ error: 'invalid', message: 'Send a JSON body with Content-Type: application/json.' }, 415);
}

async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
  const refused = notJson(request);
  if (refused) return refused;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid', message: 'Body is not valid JSON.' }, 400);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return json(
      { error: 'invalid', message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') },
      400,
    );
  }
  return parsed.data;
}

function authorized(request: Request, env: AppEnv): boolean {
  if (!env.DISPATCHER_TOKEN) return true;
  const header = request.headers.get('authorization') ?? '';
  return timingSafeEqual(header, `Bearer ${env.DISPATCHER_TOKEN}`);
}

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i]! ^ eb[i]!;
  return diff === 0;
}

/** Clients are counted by a hash of their address and the day, never the address itself. */
async function clientKey(address: string, day: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${day}|${address}`));
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * POST /api/boards: creates a private board with a server-generated id and
 * returns its addresses. This is the only way a board comes to exist, and it is
 * capped per client address per UTC day and in total per day.
 */
export async function createBoard(request: Request, env: AppEnv): Promise<Response> {
  const refused = notJson(request);
  if (refused) return refused;
  const quota = quotaFromEnv(env as unknown as Record<string, string>);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const client = await clientKey(request.headers.get('cf-connecting-ip') ?? 'local', day);
  const verdict = await quotaStub(env).take(client, day, quota);
  if (!verdict.ok) {
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    const message =
      verdict.scope === 'client'
        ? `This address has opened ${quota.perClient} boards today, the daily limit. Keep using one you have, or come back after midnight UTC.`
        : 'The demo has opened as many boards as it will today. Please come back after midnight UTC.';
    return json({ error: 'limit', message }, 429, {
      'retry-after': String(Math.ceil((midnight - now.getTime()) / 1000)),
    });
  }

  // 128 random bits do not collide in practice; create() reporting an existing board is the backstop.
  let id = newBoardId();
  while (!(await boardStub(env, id).create())) id = newBoardId();
  const origin = new URL(request.url).origin;
  return json({ id, dispatcherUrl: `${origin}/boards/${id}`, mcpUrl: `${origin}/boards/${id}/mcp` }, 201);
}

/**
 * The dispatcher API. Routes below /api/boards/:board/:
 *   GET  .                      board state and recent audit
 *   GET  ws                     WebSocket feed of board updates
 *   GET  audit?after=&limit=    audit entries
 *   POST proposals/:id/approve  { dispatcher, edits? }
 *   POST proposals/:id/deny     { dispatcher, note? }
 *   POST scenario               { running }
 *   POST reset                  { dispatcher }
 */
export async function handleApi(
  request: Request,
  env: AppEnv,
  stub: DurableObjectStub<BoardObject>,
  rest: string[],
): Promise<Response> {
  const method = request.method;
  const [first, second, third] = rest;

  if (method === 'GET' && rest.length === 0) {
    return fromResult(await stub.view({ limit: 100 }));
  }
  if (method === 'GET' && first === 'ws' && rest.length === 1) {
    return stub.fetch(request);
  }
  if (method === 'GET' && first === 'audit' && rest.length === 1) {
    const url = new URL(request.url);
    const afterSeq = Number(url.searchParams.get('after') ?? 0) || 0;
    const limit = Number(url.searchParams.get('limit') ?? 100) || 100;
    const view = await stub.view({ afterSeq, limit });
    return view.ok ? json(view.value.audit) : fromResult(view);
  }

  if (method !== 'POST') return json({ error: 'not_found', message: 'No such route.' }, 404);
  if (!authorized(request, env)) {
    return json({ error: 'unauthorized', message: 'Dispatcher token required.' }, 401, {
      'www-authenticate': 'Bearer',
    });
  }

  if (first === 'proposals' && second && (third === 'approve' || third === 'deny') && rest.length === 3) {
    if (third === 'approve') {
      const body = await readJson(request, approveBody);
      if (body instanceof Response) return body;
      return fromResult(await stub.approve(second, { dispatcher: body.dispatcher, edits: body.edits }));
    }
    const body = await readJson(request, denyBody);
    if (body instanceof Response) return body;
    return fromResult(await stub.deny(second, { dispatcher: body.dispatcher, note: body.note }));
  }
  if (first === 'scenario' && rest.length === 1) {
    const body = await readJson(request, scenarioBody);
    if (body instanceof Response) return body;
    return fromResult(await stub.setScenario(body.running));
  }
  if (first === 'reset' && rest.length === 1) {
    const body = await readJson(request, resetBody);
    if (body instanceof Response) return body;
    return fromResult(await stub.reset(body.dispatcher));
  }
  return json({ error: 'not_found', message: 'No such route.' }, 404);
}
