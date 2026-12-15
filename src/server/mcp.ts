import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { CALL_TYPES } from '../domain/call-types';
import { describeCommand } from '../domain/commands';
import { recommendUnits } from '../domain/triage';
import type { Command, Proposal } from '../domain/types';
import { boardSummary, incidentSummary, listIncidents, proposalView, unitSummary } from '../domain/views';
import { commandSchema, prioritySchema, reasonSchema, unitStatusSchema } from '../domain/schema';
import type { AgentBoardPort } from './port';

export const SERVER_NAME = 'cad-mcp';
export const SERVER_VERSION = '0.1.0';

const INSTRUCTIONS = `You are connected to a simulated computer-aided dispatch (CAD) board for a fictional town.
Read tools return the live board. Write tools never change the board: each one files a proposal that a human dispatcher approves, edits or denies.
A write tool returns a receipt (a proposal id), not a result. Check get_proposal later to see the decision and any denial reason.
Every write tool requires a "reason". The dispatcher reads it next to your proposal, and it is kept in the audit log.
Proposals expire if nobody decides in time, and go stale if the board changes so they can no longer apply (for example, the unit is no longer available).
Useful flow: get_board -> list_incidents -> recommend_units -> assign_unit.`;

export interface McpContext {
  board: AgentBoardPort;
  boardId: string;
  agent: string;
  now?: () => number;
}

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  const structured = Array.isArray(data) ? { items: data } : (data as Record<string, unknown>);
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: structured };
}

function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Write tools do not modify anything themselves; they only add an entry to the approval queue. */
const PROPOSE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const incidentId = z.string().describe('Incident id, e.g. INC-0003');
const unitId = z.string().describe('Unit id, e.g. M4, E21, P12');
const reason = reasonSchema.describe('Why you are proposing this. Shown to the dispatcher and kept in the audit log.');

export function receipt(proposal: Proposal) {
  return {
    proposalId: proposal.id,
    status: proposal.status,
    action: describeCommand(proposal.command),
    expiresAt: new Date(proposal.expiresAt).toISOString(),
    message:
      proposal.status === 'pending'
        ? 'Filed for dispatcher approval. Nothing on the board has changed yet. Call get_proposal to see the decision.'
        : `This proposal is ${proposal.status}.`,
  };
}

/**
 * Builds a fresh MCP server bound to one board and one calling agent. The
 * server is stateless; a new one is built for every HTTP request.
 */
export function buildMcpServer({ board, boardId, agent, now = Date.now }: McpContext): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  // -------------------------------------------------------------------- reads

  server.registerTool(
    'get_board',
    {
      title: 'Board overview',
      description: `Overview of board "${boardId}": units by status, open incidents, pending proposals, and the top of the worklist in triage order.`,
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => ok(boardSummary(await board.snapshot(), now())),
  );

  server.registerTool(
    'list_incidents',
    {
      title: 'List incidents',
      description:
        'Incidents on the board. Open incidents come back in triage order: priority, then unfilled response, then age. "needs" lists unit kinds the response plan still lacks.',
      inputSchema: z.object({ status: z.enum(['open', 'closed', 'all']).default('open') }),
      annotations: READ,
    },
    async ({ status }) => ok(listIncidents(await board.snapshot(), now(), status)),
  );

  server.registerTool(
    'get_incident',
    {
      title: 'Incident detail',
      description: 'One incident with its location, assigned units, narrative history and pending proposals.',
      inputSchema: z.object({ incident_id: incidentId }),
      annotations: READ,
    },
    async ({ incident_id }) => {
      const state = await board.snapshot();
      const incident = state.incidents.find((i) => i.id === incident_id.trim().toUpperCase());
      if (!incident) return fail(`Incident ${incident_id} does not exist. Use list_incidents.`);
      return ok({
        ...incidentSummary(state, incident, now()),
        description: incident.description,
        location: incident.location,
        unitHistory: incident.unitHistory,
        narrative: incident.narrative.map((n) => ({ ...n, at: new Date(n.at).toISOString() })),
        disposition: incident.disposition,
      });
    },
  );

  server.registerTool(
    'list_units',
    {
      title: 'List units',
      description: 'Units and their status. AVL available, ENR en route, ONS on scene, OOS out of service.',
      inputSchema: z.object({
        status: unitStatusSchema.optional(),
        kind: z.enum(['medic', 'engine', 'ladder', 'patrol']).optional(),
      }),
      annotations: READ,
    },
    async ({ status, kind }) => {
      const state = await board.snapshot();
      const units = state.units.filter((u) => (!status || u.status === status) && (!kind || u.kind === kind));
      return ok(units.map((u) => unitSummary(u, now())));
    },
  );

  server.registerTool(
    'recommend_units',
    {
      title: 'Recommend units',
      description:
        'For an open incident, the closest available unit for each slot its response plan still needs, with distance and ETA. "gaps" lists kinds no available unit can fill. Read-only: use assign_unit to propose a dispatch.',
      inputSchema: z.object({ incident_id: incidentId }),
      annotations: READ,
    },
    async ({ incident_id }) => {
      const state = await board.snapshot();
      const id = incident_id.trim().toUpperCase();
      if (!state.incidents.some((i) => i.id === id)) return fail(`Incident ${incident_id} does not exist.`);
      return ok(recommendUnits(state, id));
    },
  );

  server.registerTool(
    'list_call_types',
    {
      title: 'Call types',
      description: 'Call types this board knows, with default priority and the response plan (unit kinds) for each.',
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => ok(CALL_TYPES.map((t) => ({ ...t, priority: `P${t.priority}` }))),
  );

  server.registerTool(
    'list_proposals',
    {
      title: 'List proposals',
      description:
        'Proposals in the approval queue and recent decisions. Set mine_only to see just the ones you filed.',
      inputSchema: z.object({
        status: z.enum(['pending', 'approved', 'denied', 'expired', 'stale', 'all']).default('all'),
        mine_only: z.boolean().default(false),
      }),
      annotations: READ,
    },
    async ({ status, mine_only }) => {
      const state = await board.snapshot();
      const proposals = state.proposals
        .filter((p) => (status === 'all' || p.status === status) && (!mine_only || p.agent === agent))
        .slice(-50)
        .reverse();
      return ok(proposals.map(proposalView));
    },
  );

  server.registerTool(
    'get_proposal',
    {
      title: 'Proposal status',
      description:
        'The current status of a proposal: pending, approved, denied, expired or stale, with the dispatcher note or the reason it could not apply. If the dispatcher edited it, appliedCommand shows what was actually done.',
      inputSchema: z.object({ proposal_id: z.string().describe('Proposal id from a receipt, e.g. PR-0007') }),
      annotations: READ,
    },
    async ({ proposal_id }) => {
      const state = await board.snapshot();
      const proposal = state.proposals.find((p) => p.id === proposal_id.trim().toUpperCase());
      if (!proposal)
        return fail(`Proposal ${proposal_id} does not exist (old decided proposals are trimmed; see get_audit_log).`);
      return ok(proposalView(proposal));
    },
  );

  server.registerTool(
    'get_audit_log',
    {
      title: 'Audit log',
      description:
        'The append-only audit log, newest last: every proposal, decision and board change, with who did it and why.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20),
        proposal_id: z.string().optional().describe('Only entries for this proposal'),
      }),
      annotations: READ,
    },
    async ({ limit, proposal_id }) => {
      const entries = await board.audit({ limit, ...(proposal_id ? { proposalId: proposal_id } : {}) });
      return ok(entries.map((e) => ({ ...e, at: new Date(e.at).toISOString() })));
    },
  );

  // ------------------------------------------------------- writes (proposals)

  const propose = async (command: unknown, why: string): Promise<ToolResult> => {
    const parsed = commandSchema.safeParse(command);
    if (!parsed.success) return fail(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const result = await board.propose(parsed.data as Command, { agent, reason: why });
    if (!result.ok) return fail(`Not filed: ${result.message}`);
    return ok(receipt(result.value));
  };

  const proposalNote = 'Files a proposal for the dispatcher; does not change the board. Returns a receipt.';

  server.registerTool(
    'create_incident',
    {
      title: 'Propose a new incident',
      description: `Propose creating an incident. ${proposalNote} Addresses are on the town grid: "<number> <Street> St" (Alder through Linden) or "<number> <1st-12th> Ave".`,
      inputSchema: z.object({
        call_type: z.string().describe('A code from list_call_types, e.g. FALL'),
        address: z.string().describe('e.g. "450 Cedar St" or "820 3rd Ave"'),
        description: z.string().max(500).optional(),
        priority: prioritySchema.optional().describe('Override the call type default (1 highest)'),
        reason,
      }),
      annotations: PROPOSE,
    },
    async ({ call_type, address, description, priority, reason: why }) =>
      propose({ type: 'create_incident', callType: call_type, address, description, priority }, why),
  );

  server.registerTool(
    'assign_unit',
    {
      title: 'Propose a dispatch',
      description: `Propose sending an available unit to an open incident. ${proposalNote}`,
      inputSchema: z.object({ incident_id: incidentId, unit_id: unitId, reason }),
      annotations: PROPOSE,
    },
    async ({ incident_id, unit_id, reason: why }) =>
      propose({ type: 'assign_unit', incidentId: incident_id, unitId: unit_id }, why),
  );

  server.registerTool(
    'change_priority',
    {
      title: 'Propose a priority change',
      description: `Propose changing an open incident's priority (1 highest, 3 lowest). ${proposalNote}`,
      inputSchema: z.object({ incident_id: incidentId, priority: prioritySchema, reason }),
      annotations: PROPOSE,
    },
    async ({ incident_id, priority, reason: why }) =>
      propose({ type: 'change_priority', incidentId: incident_id, priority }, why),
  );

  server.registerTool(
    'add_narrative',
    {
      title: 'Propose a narrative note',
      description: `Propose adding a note to an incident's narrative. ${proposalNote}`,
      inputSchema: z.object({ incident_id: incidentId, text: z.string().min(1).max(1000), reason }),
      annotations: PROPOSE,
    },
    async ({ incident_id, text, reason: why }) =>
      propose({ type: 'add_narrative', incidentId: incident_id, text }, why),
  );

  server.registerTool(
    'set_unit_status',
    {
      title: 'Propose a unit status change',
      description: `Propose a unit status change: ENR to ONS (arrived), ENR/ONS to AVL (clear), AVL and OOS either way. Use assign_unit to send a unit. ${proposalNote}`,
      inputSchema: z.object({ unit_id: unitId, status: unitStatusSchema, reason }),
      annotations: PROPOSE,
    },
    async ({ unit_id, status, reason: why }) => propose({ type: 'set_unit_status', unitId: unit_id, status }, why),
  );

  server.registerTool(
    'close_incident',
    {
      title: 'Propose closing an incident',
      description: `Propose closing an open incident that has no units assigned. ${proposalNote}`,
      inputSchema: z.object({ incident_id: incidentId, disposition: z.string().max(120).optional(), reason }),
      annotations: PROPOSE,
    },
    async ({ incident_id, disposition, reason: why }) =>
      propose({ type: 'close_incident', incidentId: incident_id, disposition }, why),
  );

  return server;
}

/** Tool names an agent can call, split by effect. Tests assert this split. */
export const READ_TOOLS = [
  'get_board',
  'list_incidents',
  'get_incident',
  'list_units',
  'recommend_units',
  'list_call_types',
  'list_proposals',
  'get_proposal',
  'get_audit_log',
] as const;

export const PROPOSAL_TOOLS = [
  'create_incident',
  'assign_unit',
  'change_priority',
  'add_narrative',
  'set_unit_status',
  'close_incident',
] as const;
