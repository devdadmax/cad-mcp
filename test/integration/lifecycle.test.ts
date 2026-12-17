import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { BoardState } from '../../src/domain/types';
import { createBoard } from '../../src/server/api';
import {
  CLOSE_BOARD_GONE,
  CLOSE_TOO_MANY_VIEWS,
  type BoardObject,
  type ServerMessage,
} from '../../src/server/board-object';
import { BOARD_ID_PATTERN, MAX_SOCKETS_PER_BOARD, type AppEnv } from '../../src/server/config';
import { quotaStub } from '../../src/server/stubs';
import { ORIGIN, api, boardStub, newBoard, unusedBoardId, workerFetch } from './helpers';

const DAY = 86_400_000;
const RETENTION = 7 * DAY;

/** Opens a dispatcher feed and collects what it receives. */
async function openFeed(boardId: string) {
  const response = await workerFetch(`${ORIGIN}/api/boards/${boardId}/ws`, { headers: { Upgrade: 'websocket' } });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  const messages: (ServerMessage | string)[] = [];
  let closed: number | null = null;
  ws.addEventListener('message', (event) => {
    const data = event.data as string;
    messages.push(data.startsWith('{') ? (JSON.parse(data) as ServerMessage) : data);
  });
  ws.addEventListener('close', (event) => {
    closed = event.code;
  });
  ws.accept();
  const until = async <T>(check: () => T | null | undefined): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const value = check();
      if (value !== null && value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('timed out waiting on the feed');
  };
  return {
    ws,
    messages,
    closeCode: () => until(() => closed),
    message: (predicate: (m: ServerMessage | string) => boolean) => until(() => messages.find(predicate)),
  };
}

/** Reads the stored board without going through the object's methods, which would tick it. */
async function stored(boardId: string) {
  return runInDurableObject(boardStub(boardId), async (_instance: BoardObject, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((t) => t.name)
      .filter((name) => !name.startsWith('_cf_'));
    const row = tables.includes('board')
      ? state.storage.sql.exec<{ state: string }>('SELECT state FROM board').toArray()[0]
      : undefined;
    const active = tables.includes('meta')
      ? state.storage.sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'active_at'").toArray()[0]
      : undefined;
    return {
      tables,
      board: row ? (JSON.parse(row.state) as BoardState) : null,
      activeAt: active?.value ?? null,
      alarm: await state.storage.getAlarm(),
    };
  });
}

function setClock(boardId: string, at: number) {
  return runInDurableObject(boardStub(boardId), (instance: BoardObject) => {
    instance.clock = () => at;
  });
}

function postCreate(ip: string) {
  return new Request(`${ORIGIN}/api/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: '{}',
  });
}

describe('private boards', () => {
  it('are created by the server with an unguessable id', async () => {
    const response = await workerFetch(postCreate('198.51.100.1'));
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string; dispatcherUrl: string; mcpUrl: string };
    expect(body.id).toMatch(BOARD_ID_PATTERN);
    expect(body.id).toMatch(/^b-[0-9a-f]{32}$/);
    expect(body.dispatcherUrl).toBe(`${ORIGIN}/boards/${body.id}`);
    expect(body.mcpUrl).toBe(`${ORIGIN}/boards/${body.id}/mcp`);
    expect((await api(body.id, '')).status).toBe(200);
  });

  it('cannot be created by a plain form post or a GET', async () => {
    const form = await workerFetch(`${ORIGIN}/api/boards`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'x=1',
    });
    expect(form.status).toBe(415);
    expect((await workerFetch(`${ORIGIN}/api/boards`)).status).toBe(404);
  });

  it('do not exist until created, and looking one up writes nothing', async () => {
    const boardId = unusedBoardId();
    expect((await api(boardId, '')).status).toBe(404);
    expect((await api(boardId, '/audit')).status).toBe(404);
    expect((await api(boardId, '/scenario', { running: true })).status).toBe(404);
    const mcp = await workerFetch(`${ORIGIN}/boards/${boardId}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcp.status).toBe(404);
    expect(((await mcp.json()) as { message: string }).message).toMatch(/No such board/);
    const feed = await openFeed(boardId);
    expect(await feed.closeCode()).toBe(CLOSE_BOARD_GONE);

    expect(await stored(boardId)).toEqual({ tables: [], board: null, activeAt: null, alarm: null });
  });

  it('have no shared or hand-picked ids, and the old shared endpoint is gone', async () => {
    for (const id of ['demo', 'b-1234', `b-${'g'.repeat(32)}`]) {
      expect((await workerFetch(`${ORIGIN}/api/boards/${id}`)).status).toBe(404);
      expect((await workerFetch(`${ORIGIN}/boards/${id}/mcp`, { method: 'POST' })).status).toBe(404);
    }
    const legacy = await workerFetch(`${ORIGIN}/mcp`, { method: 'POST' });
    expect(legacy.status).toBe(404);
    expect(((await legacy.json()) as { message: string }).message).toMatch(/board of your own/);
  });
});

describe('creation limits', () => {
  it('caps boards per client address per day', async () => {
    const strict = { ...env, BOARDS_PER_CLIENT_PER_DAY: '2' } as unknown as AppEnv;
    const ip = '203.0.113.50';
    expect((await createBoard(postCreate(ip), strict)).status).toBe(201);
    expect((await createBoard(postCreate(ip), strict)).status).toBe(201);
    const refused = await createBoard(postCreate(ip), strict);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await refused.json()) as { message: string }).message).toMatch(/daily limit/);
    expect((await createBoard(postCreate('203.0.113.51'), strict)).status).toBe(201);
  });

  it('caps boards per day in total, and keeps hashes rather than addresses', async () => {
    const quota = quotaStub(env as unknown as AppEnv);
    const limits = { perClient: 10, total: 2 };
    expect(await quota.take('aa', '2000-01-01', limits)).toEqual({ ok: true });
    expect(await quota.take('bb', '2000-01-01', limits)).toEqual({ ok: true });
    expect(await quota.take('cc', '2000-01-01', limits)).toEqual({ ok: false, scope: 'total' });
    // A new day starts from zero and drops the old day's rows.
    expect(await quota.take('aa', '2000-01-02', limits)).toEqual({ ok: true });

    await workerFetch(postCreate('192.0.2.77'));
    const clients = await runInDurableObject(quota, (_instance, state) =>
      state.storage.sql
        .exec<{ day: string; client: string }>('SELECT day, client FROM created')
        .toArray()
        .map((r) => r.client),
    );
    expect(clients.length).toBeGreaterThan(0);
    for (const client of clients) {
      expect(client).not.toContain('192.0.2');
      expect(client).toMatch(/^([0-9a-f]{32}|\*)$/);
    }
  });

  it(`accepts at most ${MAX_SOCKETS_PER_BOARD} dispatcher views per board`, async () => {
    const boardId = await newBoard();
    const feeds = [];
    for (let i = 0; i < MAX_SOCKETS_PER_BOARD; i++) {
      const feed = await openFeed(boardId);
      await feed.message((m) => typeof m !== 'string' && m.type === 'hello');
      feeds.push(feed);
    }
    const extra = await openFeed(boardId);
    expect(await extra.closeCode()).toBe(CLOSE_TOO_MANY_VIEWS);
    for (const feed of feeds) feed.ws.close();
  });

  it('answers keep-alive pings', async () => {
    const feed = await openFeed(await newBoard());
    feed.ws.send('ping');
    expect(await feed.message((m) => m === 'pong')).toBe('pong');
    feed.ws.close();
  });
});

describe('an unattended board', () => {
  it('pauses the scenario when no dispatcher is connected, and resumes when one connects', async () => {
    const boardId = await newBoard();
    const started = await api(boardId, '/scenario', { running: true });
    expect(((await started.json()) as BoardState).scenario.running).toBe(true);

    expect(await runDurableObjectAlarm(boardStub(boardId))).toBe(true);
    const paused = await stored(boardId);
    expect(paused.board!.scenario).toMatchObject({ running: false, nextCallAt: null, pausedFor: 'no-dispatcher' });
    // Nothing left to simulate: the only alarm is the cleanup deadline.
    expect(paused.alarm).toBe(paused.activeAt! + RETENTION);

    const feed = await openFeed(boardId);
    const hello = (await feed.message((m) => typeof m !== 'string' && m.type === 'hello')) as ServerMessage;
    expect(hello.state.scenario).toMatchObject({ running: true, pausedFor: null });
    expect(hello.audit.at(-1)?.summary).toBe('scenario resumed: a dispatcher is connected');
    feed.ws.close();
  });

  it('pauses the scenario after a stretch without activity, even with a dispatcher connected', async () => {
    const boardId = await newBoard();
    const feed = await openFeed(boardId);
    await feed.message((m) => typeof m !== 'string' && m.type === 'hello');
    await api(boardId, '/scenario', { running: true });

    await setClock(boardId, Date.now() + 31 * 60_000);
    expect(await runDurableObjectAlarm(boardStub(boardId))).toBe(true);
    const update = (await feed.message(
      (m) => typeof m !== 'string' && m.audit.some((e) => e.action === 'scenario.paused'),
    )) as ServerMessage;
    expect(update.state.scenario).toMatchObject({ running: false, pausedFor: 'idle' });

    // An idle pause needs a person: a new dispatcher view does not restart it.
    const second = await openFeed(boardId);
    const hello = (await second.message((m) => typeof m !== 'string' && m.type === 'hello')) as ServerMessage;
    expect(hello.state.scenario.running).toBe(false);
    feed.ws.close();
    second.ws.close();
  });

  it('schedules a single cleanup alarm and deletes all of its storage when it fires', async () => {
    const boardId = await newBoard();
    const fresh = await stored(boardId);
    expect(fresh.tables.sort()).toEqual(['audit', 'board', 'meta']);
    expect(fresh.alarm).toBe(fresh.activeAt! + RETENTION);

    // An early alarm (here: a day in) leaves the board alone.
    await setClock(boardId, fresh.activeAt! + DAY);
    expect(await runDurableObjectAlarm(boardStub(boardId))).toBe(true);
    expect((await stored(boardId)).tables).toContain('board');

    const feed = await openFeed(boardId);
    await feed.message((m) => typeof m !== 'string' && m.type === 'hello');
    await setClock(boardId, fresh.activeAt! + RETENTION + DAY);
    expect(await runDurableObjectAlarm(boardStub(boardId))).toBe(true);

    expect(await feed.closeCode()).toBe(CLOSE_BOARD_GONE);
    expect(await stored(boardId)).toEqual({ tables: [], board: null, activeAt: null, alarm: null });
    expect((await api(boardId, '')).status).toBe(404);
    expect(await runDurableObjectAlarm(boardStub(boardId))).toBe(false);
  });

  it('pushes the cleanup deadline back whenever someone uses it', async () => {
    const boardId = await newBoard();
    const { activeAt } = await stored(boardId);
    const later = activeAt! + 3 * DAY;
    await setClock(boardId, later);
    expect((await api(boardId, '')).status).toBe(200);
    const after = await stored(boardId);
    expect(after.activeAt).toBe(later);
    expect(after.alarm).toBe(later + RETENTION);
  });

  it('stops waking once proposals expire and units clear', async () => {
    const boardId = await newBoard();
    const stub = boardStub(boardId);
    const filed = await stub.propose(
      { type: 'assign_unit', incidentId: 'INC-0001', unitId: 'M4' },
      { agent: 'a', reason: 'closest' },
    );
    if (!filed.ok) throw new Error(filed.message);
    expect((await api(boardId, `/proposals/${filed.value.id}/approve`, { dispatcher: 'D1' })).status).toBe(200);
    const busy = await stored(boardId);
    expect(busy.alarm).toBeLessThan(busy.activeAt! + RETENTION);

    // Two hours on, M4 has long since arrived and cleared; let the alarm catch up.
    await setClock(boardId, Date.now() + 2 * 3_600_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const quiet = await stored(boardId);
    expect(quiet.board!.units.every((u) => u.status === 'AVL')).toBe(true);
    expect(quiet.alarm).toBe(quiet.activeAt! + RETENTION);
  });
});

describe('response headers', () => {
  it('secures API and MCP responses', async () => {
    const boardId = await newBoard();
    for (const response of [
      await api(boardId, ''),
      await workerFetch(`${ORIGIN}/boards/${boardId}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
    }
  });

  it('gives pages the page policy if one ever reaches the Worker', async () => {
    const response = await workerFetch(`${ORIGIN}/boards/${unusedBoardId()}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/text\/html/);
    expect(response.headers.get('content-security-policy')).toMatch(/script-src 'self'/);
    expect(response.headers.get('content-security-policy')).toMatch(/frame-ancestors 'none'/);
  });
});
