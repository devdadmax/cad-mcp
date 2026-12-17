import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { BoardObject } from '../../src/server/board-object';
import { PROPOSAL_TOOLS, READ_TOOLS } from '../../src/server/mcp';
import { api, boardStub, connectAgent, errorText, newBoard, operational, structured, workerFetch } from './helpers';

interface Receipt {
  proposalId: string;
  status: string;
  action: string;
}

/** A board with one known incident at 300 Cedar St (1 km from Station 1), so tests are deterministic. */
async function preparedBoard() {
  const boardId = await newBoard();
  const stub = boardStub(boardId);
  const agent = await connectAgent(boardId);
  const filed = structured<Receipt>(
    await agent.callTool({
      name: 'create_incident',
      arguments: { call_type: 'CARDIAC', address: '300 Cedar St', reason: 'caller on the line' },
    }),
  );
  const approved = await api(boardId, `/proposals/${filed.proposalId}/approve`, { dispatcher: 'D1' });
  expect(approved.status).toBe(200);
  const state = await stub.snapshot();
  const incidentId = state.incidents.find((i) => i.address === '300 Cedar St')!.id;
  return { boardId, stub, agent, incidentId };
}

describe('MCP tool surface', () => {
  it('exposes read tools as read-only and nothing that can approve', async () => {
    const agent = await connectAgent(await newBoard());
    const { tools } = await agent.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([...READ_TOOLS, ...PROPOSAL_TOOLS].sort());
    expect(names.some((n) => /approve|deny|decide|apply|reset|scenario/.test(n))).toBe(false);
    for (const tool of tools) {
      const readOnly = (READ_TOOLS as readonly string[]).includes(tool.name);
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(readOnly);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
    for (const name of PROPOSAL_TOOLS) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.inputSchema.required, name).toContain('reason');
      expect(tool.description, name).toMatch(/does not change the board/);
    }
  });

  it('returns server instructions that explain the approval model', async () => {
    const agent = await connectAgent(await newBoard());
    expect(agent.getInstructions()).toMatch(/never change the board/);
  });

  it('reads the board without filing anything', async () => {
    const { stub, agent, incidentId } = await preparedBoard();
    const before = await stub.snapshot();

    const board = structured<{ openIncidents: number; units: { AVL: string[] } }>(
      await agent.callTool({ name: 'get_board', arguments: {} }),
    );
    expect(board.units.AVL).toContain('M4');
    expect(board.openIncidents).toBeGreaterThanOrEqual(1);

    const rec = structured<{ recommendations: { unitId: string }[] }>(
      await agent.callTool({ name: 'recommend_units', arguments: { incident_id: incidentId } }),
    );
    expect(rec.recommendations.map((r) => r.unitId)).toEqual(['M4', 'E21']);

    const incident = structured<{ narrative: unknown[]; needs: string[] }>(
      await agent.callTool({ name: 'get_incident', arguments: { incident_id: incidentId.toLowerCase() } }),
    );
    expect(incident.needs).toEqual(['medic', 'engine']);
    expect(incident.narrative.length).toBeGreaterThan(0);

    for (const name of ['list_incidents', 'list_units', 'list_call_types', 'list_proposals', 'get_audit_log']) {
      const result = await agent.callTool({ name, arguments: {} });
      expect(result.isError, name).toBeFalsy();
    }
    const after = await stub.snapshot();
    expect(operational(after)).toBe(operational(before));
    expect(after.proposals.filter((p) => p.status === 'pending')).toHaveLength(0);
  });
});

describe('write tools file proposals and never change the board', () => {
  it('every write tool returns a pending receipt and leaves units and incidents untouched', async () => {
    const { stub, agent, incidentId } = await preparedBoard();
    const calls: Record<(typeof PROPOSAL_TOOLS)[number], Record<string, unknown>> = {
      create_incident: { call_type: 'FALL', address: '450 Elm St', reason: 'second caller' },
      assign_unit: { incident_id: incidentId, unit_id: 'M4', reason: 'closest available medic' },
      change_priority: { incident_id: incidentId, priority: 2, reason: 'patient now breathing' },
      add_narrative: { incident_id: incidentId, text: 'Caller says side door is open.', reason: 'access info' },
      set_unit_status: { unit_id: 'E22', status: 'OOS', reason: 'mechanical issue reported' },
      close_incident: { incident_id: incidentId, disposition: 'Cancelled', reason: 'caller cancelled' },
    };
    const before = operational(await stub.snapshot());

    for (const name of PROPOSAL_TOOLS) {
      const receipt = structured<Receipt>(await agent.callTool({ name, arguments: calls[name] }));
      expect(receipt.status, name).toBe('pending');
      expect(receipt.proposalId, name).toMatch(/^PR-\d{4}$/);
      expect(operational(await stub.snapshot()), `${name} changed the board`).toBe(before);
    }

    const pending = (await stub.snapshot()).proposals.filter((p) => p.status === 'pending');
    expect(pending).toHaveLength(PROPOSAL_TOOLS.length);
    expect(new Set(pending.map((p) => p.agent))).toEqual(new Set(['test-agent']));
  });

  it('refuses commands that could not apply and logs the attempt', async () => {
    const { stub, agent, incidentId } = await preparedBoard();
    const result = await agent.callTool({
      name: 'assign_unit',
      arguments: { incident_id: incidentId, unit_id: 'Z99', reason: 'guessing' },
    });
    expect(errorText(result)).toMatch(/Not filed: Unit Z99 does not exist/);

    const audit = await stub.audit({ limit: 1 });
    expect(audit[0]).toMatchObject({ action: 'proposal.rejected', actor: { kind: 'agent', name: 'test-agent' } });
  });

  it('requires a reason', async () => {
    const { agent, incidentId } = await preparedBoard();
    const result = await agent.callTool({
      name: 'assign_unit',
      arguments: { incident_id: incidentId, unit_id: 'M4', reason: '' },
    });
    expect(result.isError).toBe(true);
  });
});

describe('decisions flow back to the agent', () => {
  it('approval applies the command and the agent can see it', async () => {
    const { boardId, stub, agent, incidentId } = await preparedBoard();
    const receipt = structured<Receipt>(
      await agent.callTool({
        name: 'assign_unit',
        arguments: { incident_id: incidentId, unit_id: 'M4', reason: 'closest available medic' },
      }),
    );

    const response = await api(boardId, `/proposals/${receipt.proposalId}/approve`, { dispatcher: 'D1' });
    expect(response.status).toBe(200);

    const proposal = structured<{ status: string; decidedBy: string }>(
      await agent.callTool({ name: 'get_proposal', arguments: { proposal_id: receipt.proposalId } }),
    );
    expect(proposal).toMatchObject({ status: 'approved', decidedBy: 'D1' });
    const m4 = (await stub.snapshot()).units.find((u) => u.id === 'M4')!;
    expect(m4).toMatchObject({ status: 'ENR', incidentId });
  });

  it('a denial reason reaches the agent', async () => {
    const { boardId, agent, incidentId } = await preparedBoard();
    const receipt = structured<Receipt>(
      await agent.callTool({
        name: 'change_priority',
        arguments: { incident_id: incidentId, priority: 3, reason: 'sounds minor' },
      }),
    );
    await api(boardId, `/proposals/${receipt.proposalId}/deny`, {
      dispatcher: 'D1',
      note: 'Cardiac arrest stays P1.',
    });

    const proposal = structured<{ status: string; note: string }>(
      await agent.callTool({ name: 'get_proposal', arguments: { proposal_id: receipt.proposalId } }),
    );
    expect(proposal).toMatchObject({ status: 'denied', note: 'Cardiac arrest stays P1.' });

    const audit = structured<{ items: { action: string; reason: string }[] }>(
      await agent.callTool({ name: 'get_audit_log', arguments: { proposal_id: receipt.proposalId } }),
    ).items;
    expect(audit.map((e) => e.action)).toEqual(['proposal.filed', 'proposal.denied']);
    expect(audit[0]!.reason).toBe('sounds minor');
    expect(audit[1]!.reason).toBe('Cardiac arrest stays P1.');
  });

  it('an approval with edits shows what was actually applied', async () => {
    const { boardId, agent, incidentId } = await preparedBoard();
    const receipt = structured<Receipt>(
      await agent.callTool({
        name: 'assign_unit',
        arguments: { incident_id: incidentId, unit_id: 'M4', reason: 'closest medic' },
      }),
    );
    const response = await api(boardId, `/proposals/${receipt.proposalId}/approve`, {
      dispatcher: 'D1',
      edits: { unitId: 'M9' },
    });
    expect(response.status).toBe(200);

    const proposal = structured<{ command: { unitId: string }; appliedCommand: { unitId: string } }>(
      await agent.callTool({ name: 'get_proposal', arguments: { proposal_id: receipt.proposalId } }),
    );
    expect(proposal.command.unitId).toBe('M4');
    expect(proposal.appliedCommand.unitId).toBe('M9');
  });

  it('a competing proposal goes stale when another is approved', async () => {
    const { boardId, agent, incidentId } = await preparedBoard();
    const other = await connectAgent(boardId, 'second-agent');
    const created = structured<Receipt>(
      await other.callTool({
        name: 'create_incident',
        arguments: { call_type: 'FALL', address: '320 Cedar St', reason: 'new call' },
      }),
    );
    await api(boardId, `/proposals/${created.proposalId}/approve`, { dispatcher: 'D1' });
    const fallId = structured<{ items: { id: string; callType: string }[] }>(
      await agent.callTool({ name: 'list_incidents', arguments: {} }),
    ).items.find((i) => i.callType === 'FALL')!.id;

    const a = structured<Receipt>(
      await agent.callTool({
        name: 'assign_unit',
        arguments: { incident_id: incidentId, unit_id: 'M4', reason: 'closest medic' },
      }),
    );
    const b = structured<Receipt>(
      await other.callTool({
        name: 'assign_unit',
        arguments: { incident_id: fallId, unit_id: 'M4', reason: 'also closest' },
      }),
    );
    await api(boardId, `/proposals/${a.proposalId}/approve`, { dispatcher: 'D1' });

    const stale = structured<{ status: string; note: string }>(
      await other.callTool({ name: 'get_proposal', arguments: { proposal_id: b.proposalId } }),
    );
    expect(stale.status).toBe('stale');
    expect(stale.note).toMatch(/M4 is not available/);

    const late = await api(boardId, `/proposals/${b.proposalId}/approve`, { dispatcher: 'D1' });
    expect(late.status).toBe(409);
  });

  it('an undecided proposal expires when its alarm fires', async () => {
    const { stub, agent, incidentId } = await preparedBoard();
    const receipt = structured<Receipt>(
      await agent.callTool({
        name: 'assign_unit',
        arguments: { incident_id: incidentId, unit_id: 'M4', reason: 'closest medic' },
      }),
    );

    await runInDurableObject(stub, (instance: BoardObject) => {
      instance.clock = () => Date.now() + 10 * 60_000;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const proposal = structured<{ status: string; note: string }>(
      await agent.callTool({ name: 'get_proposal', arguments: { proposal_id: receipt.proposalId } }),
    );
    expect(proposal.status).toBe('expired');
    expect((await stub.snapshot()).units.find((u) => u.id === 'M4')!.status).toBe('AVL');
  });
});

describe('MCP transport', () => {
  it('serves 2025-era stateless JSON-RPC as well as the current client', async () => {
    const response = await workerFetch(`http://localhost/boards/${await newBoard()}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('recommend_units');
  });

  it('rate limits per client address', async () => {
    const boardId = await newBoard();
    await runInDurableObject(boardStub(boardId), (instance: BoardObject) => {
      // Shrink the bucket so the test does not need a thousand requests.
      (instance as unknown as { limiter: { take: () => number } }).limiter.take = () => 2_500;
    });
    const response = await workerFetch(`http://localhost/boards/${boardId}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('3');
  });
});
