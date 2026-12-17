import { test as base } from '@playwright/test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export const BASE = 'http://localhost:8801';
export const BOARD_PATH = /\/boards\/(b-[0-9a-f]{32})$/;

/** Opens a new private board the way the site does, through POST /api/boards. */
export async function freshBoard(): Promise<string> {
  const response = await fetch(`${BASE}/api/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (response.status !== 201) throw new Error(`board creation failed: ${response.status}`);
  return ((await response.json()) as { id: string }).id;
}

/** An MCP agent connected the way a real client would be, over HTTP. */
export async function agent(boardId: string, name = 'e2e-agent') {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/boards/${boardId}/mcp`), {
      requestInit: { headers: { 'x-agent-name': name } },
    }),
  );
  return {
    client,
    async call<T = Record<string, unknown>>(tool: string, args: Record<string, unknown>): Promise<T> {
      const result = await client.callTool({ name: tool, arguments: args });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return result.structuredContent as T;
    },
    close: () => client.close(),
  };
}

/** Puts a known cardiac arrest at 300 Cedar St on the board (1 km from Station 1) and returns its id. */
export async function seedIncident(boardId: string): Promise<string> {
  const a = await agent(boardId, 'seeder');
  const { proposalId } = await a.call<{ proposalId: string }>('create_incident', {
    call_type: 'CARDIAC',
    address: '300 Cedar St',
    reason: 'test setup',
  });
  const response = await fetch(`${BASE}/api/boards/${boardId}/proposals/${proposalId}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dispatcher: 'setup' }),
  });
  if (!response.ok) throw new Error(`seed failed: ${response.status}`);
  const incidents = await a.call<{ items: { id: string; address: string }[] }>('list_incidents', {});
  await a.close();
  return incidents.items.find((i) => i.address === '300 Cedar St')!.id;
}

type Agent = Awaited<ReturnType<typeof agent>>;

/** `agents(boardId, name)` opens an MCP agent that is closed when the test ends, pass or fail. */
export const test = base.extend<{ agents: (boardId: string, name?: string) => Promise<Agent> }>({
  // eslint-disable-next-line no-empty-pattern
  agents: async ({}, use) => {
    const opened: Agent[] = [];
    await use(async (boardId, name) => {
      const a = await agent(boardId, name);
      opened.push(a);
      return a;
    });
    await Promise.all(opened.map((a) => a.close().catch(() => undefined)));
  },
});
