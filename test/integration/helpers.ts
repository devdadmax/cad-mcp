import { expect } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { env, exports } from 'cloudflare:workers';
import type { BoardObject } from '../../src/server/board-object';
import { newBoardId } from '../../src/server/config';
import type { BoardState } from '../../src/domain/types';

export const ORIGIN = 'http://localhost';

export function boardStub(boardId: string): DurableObjectStub<BoardObject> {
  const namespace = env.BOARDS as DurableObjectNamespace<BoardObject>;
  return namespace.get(namespace.idFromName(boardId));
}

/** A well-formed id that has no board behind it. */
export const unusedBoardId = newBoardId;

/** Creates a board directly on its Durable Object (skipping the per-client quota) and returns its id. */
export async function newBoard(): Promise<string> {
  const boardId = newBoardId();
  if (!(await boardStub(boardId).create())) throw new Error('board already existed');
  return boardId;
}

/** Calls the Worker in-process. A real network hop would add the Host header, which the MCP handler validates. */
export function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (!request.headers.has('host')) request.headers.set('host', new URL(request.url).host);
  return exports.default.fetch(request);
}

/** A real MCP client, speaking HTTP to the Worker's fetch handler. */
export async function connectAgent(boardId: string, agent = 'test-agent'): Promise<Client> {
  const client = new Client({ name: agent, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/boards/${boardId}/mcp`), {
    fetch: (url, init) => workerFetch(url, init),
    requestInit: { headers: { 'x-agent-name': agent } },
  });
  await client.connect(transport);
  return client;
}

export type ToolResult = Awaited<ReturnType<Client['callTool']>>;

export function structured<T = Record<string, unknown>>(result: ToolResult): T {
  if (result.isError) throw new Error(`tool error: ${JSON.stringify(result.content)}`);
  return result.structuredContent as T;
}

export function errorText(result: ToolResult): string {
  expect(result.isError).toBe(true);
  const first = (result.content as { type: string; text?: string }[])[0];
  return first?.text ?? '';
}

/** Units and incidents: the part of the board that only approved commands may change. */
export function operational(state: BoardState): string {
  return JSON.stringify({ units: state.units, incidents: state.incidents });
}

export async function api(
  boardId: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return workerFetch(`${ORIGIN}/api/boards/${boardId}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
