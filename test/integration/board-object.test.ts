import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { AuditEntry, BoardState } from '../../src/domain/types';
import { handleApi } from '../../src/server/api';
import type { BoardObject, ServerMessage } from '../../src/server/board-object';
import type { AppEnv } from '../../src/server/config';
import { ORIGIN, api, boardStub, newBoard, workerFetch } from './helpers';

describe('board persistence', () => {
  it('survives eviction with state and audit intact', async () => {
    const boardId = await newBoard();
    const stub = boardStub(boardId);
    const filed = await stub.propose(
      { type: 'add_narrative', incidentId: 'INC-0001', text: 'Caller hung up.' },
      { agent: 'a', reason: 'note it' },
    );
    expect(filed.ok).toBe(true);
    const before = await stub.snapshot();

    await evictDurableObject(stub);

    const after = await stub.snapshot();
    expect(after.version).toBe(before.version);
    expect(after.proposals).toEqual(before.proposals);
    expect((await stub.audit({ limit: 1 }))[0]?.action).toBe('proposal.filed');
  });

  it('keeps the audit log append-only at the storage layer', async () => {
    const stub = boardStub(await newBoard());
    await stub.snapshot();
    await runInDurableObject(stub, (_instance: BoardObject, state) => {
      expect(() => state.storage.sql.exec("UPDATE audit SET summary = 'edited'")).toThrow(/append-only/);
      expect(() => state.storage.sql.exec('DELETE FROM audit')).toThrow(/append-only/);
    });
  });

  it('reset starts a new shift without rewriting history', async () => {
    const boardId = await newBoard();
    const stub = boardStub(boardId);
    const original = await stub.snapshot();
    const response = await api(boardId, '/reset', { dispatcher: 'D2' });
    expect(response.status).toBe(200);
    const fresh = (await response.json()) as BoardState;

    expect(fresh.version).toBeGreaterThan(original.version);
    expect(fresh.incidents.map((i) => i.id)).toEqual(['INC-0003', 'INC-0004']);
    const audit = await stub.audit({ limit: 100 });
    expect(audit.map((e) => e.seq)).toEqual(audit.map((_, i) => i + 1));
    expect(audit.find((e) => e.action === 'board.reset')?.actor).toEqual({ kind: 'dispatcher', name: 'D2' });
  });
});

describe('dispatcher API', () => {
  it('returns state and recent audit', async () => {
    const boardId = await newBoard();
    const response = await api(boardId, '');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { state: BoardState; audit: AuditEntry[] };
    expect(body.state.units).toHaveLength(10);
    expect(body.audit.length).toBeGreaterThan(0);
  });

  it('maps domain errors to HTTP status codes', async () => {
    const boardId = await newBoard();
    expect((await api(boardId, '/proposals/PR-9999/approve', { dispatcher: 'D1' })).status).toBe(404);
    const stub = boardStub(boardId);
    const filed = await stub.propose(
      { type: 'assign_unit', incidentId: 'INC-0001', unitId: 'M4' },
      { agent: 'a', reason: 'closest' },
    );
    if (!filed.ok) throw new Error(filed.message);
    const badEdit = await api(boardId, `/proposals/${filed.value.id}/approve`, {
      dispatcher: 'D1',
      edits: { incidentId: 'INC-0002' },
    });
    expect(badEdit.status).toBe(422);
    expect((await stub.snapshot()).proposals[0]?.status).toBe('pending');
  });

  it('only accepts JSON bodies on decision endpoints', async () => {
    const response = await workerFetch(`${ORIGIN}/api/boards/${await newBoard()}/proposals/PR-0001/deny`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'note=x',
    });
    expect(response.status).toBe(415);
  });

  it('requires the dispatcher token when one is configured', async () => {
    const boardId = await newBoard();
    const stub = boardStub(boardId);
    const secured = { ...env, DISPATCHER_TOKEN: 'shift-secret' } as AppEnv;
    const post = (auth?: string) =>
      new Request(`${ORIGIN}/api/boards/${boardId}/scenario`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify({ running: false }),
      });

    expect((await handleApi(post(), secured, stub, ['scenario'])).status).toBe(401);
    expect((await handleApi(post('Bearer wrong'), secured, stub, ['scenario'])).status).toBe(401);
    expect((await handleApi(post('Bearer shift-secret'), secured, stub, ['scenario'])).status).toBe(200);
    // Reads stay open.
    const read = new Request(`${ORIGIN}/api/boards/${boardId}`);
    expect((await handleApi(read, secured, stub, [])).status).toBe(200);
  });

  it('rejects malformed board ids', async () => {
    expect((await workerFetch(`${ORIGIN}/api/boards/Not_Valid!`)).status).toBe(404);
    expect((await workerFetch(`${ORIGIN}/boards/${'x'.repeat(60)}/mcp`, { method: 'POST' })).status).toBe(404);
  });

  it('serves the dispatcher page for any board path', async () => {
    const response = await workerFetch(`${ORIGIN}/boards/some-board`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/text\/html/);
  });
});

describe('live updates', () => {
  it('sends a snapshot on connect and an update when a proposal is filed', async () => {
    const boardId = await newBoard();
    const response = await workerFetch(`${ORIGIN}/api/boards/${boardId}/ws`, { headers: { Upgrade: 'websocket' } });
    expect(response.status).toBe(101);
    const ws = response.webSocket!;
    const messages: ServerMessage[] = [];
    const nextMessage = () =>
      new Promise<ServerMessage>((resolve) => {
        const check = () => (messages.length ? resolve(messages.shift()!) : setTimeout(check, 5));
        check();
      });
    ws.addEventListener('message', (event) => {
      messages.push(JSON.parse(event.data as string) as ServerMessage);
    });
    ws.accept();

    const hello = await nextMessage();
    expect(hello.type).toBe('hello');
    expect(hello.state.units).toHaveLength(10);

    await boardStub(boardId).propose(
      { type: 'assign_unit', incidentId: 'INC-0001', unitId: 'M4' },
      { agent: 'watcher-test', reason: 'closest' },
    );
    const update = await nextMessage();
    expect(update.type).toBe('update');
    expect(update.state.proposals.at(-1)).toMatchObject({ status: 'pending', agent: 'watcher-test' });
    expect(update.audit.map((e) => e.action)).toEqual(['proposal.filed']);
    ws.close();
  });
});
