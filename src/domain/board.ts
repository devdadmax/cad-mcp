import { findCallType, getCallType } from './call-types';
import { describeCommand, editCommand, validateCommand } from './commands';
import { geocode, travelMinutes } from './geo';
import { Rng } from './rng';
import { DEFAULT_SETTINGS, generateCall, nextCallDelay, seedUnits } from './scenario';
import { commandSchema } from './schema';
import type {
  Actor,
  ScenarioPause,
  AuditAction,
  AuditEntry,
  BoardSettings,
  BoardState,
  Command,
  Incident,
  Proposal,
  Unit,
} from './types';

export type BoardErrorCode = 'not_found' | 'invalid' | 'conflict' | 'limit';

export class BoardError extends Error {
  constructor(
    readonly code: BoardErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BoardError';
  }
}

const SYSTEM_FIELD: Actor = { kind: 'system', name: 'field' };
const SYSTEM_SCENARIO: Actor = { kind: 'system', name: 'scenario' };
const SYSTEM_CLOCK: Actor = { kind: 'system', name: 'clock' };

/** Old, finished records are trimmed from live state; the audit log keeps the history. */
const KEEP_CLOSED_INCIDENTS = 30;
const KEEP_DECIDED_PROPOSALS = 50;

const pad = (n: number) => String(n).padStart(4, '0');

export interface CreateBoardOptions {
  seed: number;
  now: number;
  settings?: Partial<BoardSettings>;
  /** Calls on the board when it opens, so an agent has something to work on. */
  initialCalls?: number;
  /** Counters carried over from a previous shift, so ids and audit sequence never repeat. */
  counters?: BoardState['counters'];
  /** When set, the new board starts by logging a reset by this actor. */
  resetBy?: Actor;
}

/**
 * One dispatch board: units, incidents, the approval queue and the clock-driven
 * simulation. Pure and synchronous; the Durable Object owns persistence and I/O.
 *
 * Every mutation goes through a command, and every command, proposal and
 * decision produces audit entries, collected until the caller drains them.
 */
export class Board {
  private outbox: AuditEntry[] = [];

  constructor(readonly state: BoardState) {}

  static create({ seed, now, settings, initialCalls = 2, counters, resetBy }: CreateBoardOptions): Board {
    const board = new Board({
      version: 0,
      createdAt: now,
      seed,
      counters: counters ? { ...counters } : { incident: 0, proposal: 0, audit: 0 },
      units: seedUnits(now),
      incidents: [],
      proposals: [],
      scenario: { running: false, nextCallAt: null, rngState: seed, pausedFor: null },
      settings: { ...DEFAULT_SETTINGS, ...settings },
    });
    if (resetBy) board.log(now, resetBy, 'board.reset', 'board reset for a new shift', {});
    const rng = new Rng(seed);
    for (let i = 0; i < initialCalls; i++) board.apply(generateCall(rng), SYSTEM_SCENARIO, now);
    board.state.scenario.rngState = rng.state;
    return board;
  }

  /** Audit entries produced since the last drain, oldest first. */
  drainAudit(): AuditEntry[] {
    const entries = this.outbox;
    this.outbox = [];
    return entries;
  }

  incident(id: string): Incident {
    const incident = this.state.incidents.find((i) => i.id === id.toUpperCase());
    if (!incident) throw new BoardError('not_found', `Incident ${id} does not exist.`);
    return incident;
  }

  unit(id: string): Unit {
    const unit = this.state.units.find((u) => u.id === id.toUpperCase());
    if (!unit) throw new BoardError('not_found', `Unit ${id} does not exist.`);
    return unit;
  }

  proposal(id: string): Proposal {
    const proposal = this.state.proposals.find((p) => p.id === id.toUpperCase());
    if (!proposal) throw new BoardError('not_found', `Proposal ${id} does not exist.`);
    return proposal;
  }

  pendingProposals(): Proposal[] {
    return this.state.proposals.filter((p) => p.status === 'pending');
  }

  // ---------------------------------------------------------------- proposals

  /**
   * Files an agent's command for human approval. The command is checked now so
   * the agent gets an immediate, specific error instead of a proposal that can
   * never be approved. Filing never changes units or incidents.
   */
  propose(command: Command, meta: { agent: string; reason: string; now: number }): Proposal {
    const { agent, reason, now } = meta;
    const actor: Actor = { kind: 'agent', name: agent };
    this.expireDue(now);

    const problem = validateCommand(this.state, command);
    if (problem) {
      this.log(now, actor, 'proposal.rejected', `rejected: ${describeCommand(command)}. ${problem}`, {
        reason,
        command,
      });
      throw new BoardError('invalid', problem);
    }

    const duplicate = this.pendingProposals().find(
      (p) => p.agent === agent && JSON.stringify(p.command) === JSON.stringify(command),
    );
    if (duplicate) return duplicate;

    const pending = this.pendingProposals();
    if (pending.length >= this.state.settings.maxPending) {
      throw new BoardError('limit', `The approval queue is full (${pending.length} pending). Wait for the dispatcher.`);
    }
    if (pending.filter((p) => p.agent === agent).length >= this.state.settings.maxPendingPerAgent) {
      throw new BoardError(
        'limit',
        `You already have ${this.state.settings.maxPendingPerAgent} proposals waiting. Wait for decisions before filing more.`,
      );
    }

    const proposal: Proposal = {
      id: `PR-${pad(++this.state.counters.proposal)}`,
      command,
      appliedCommand: null,
      agent,
      reason,
      status: 'pending',
      createdAt: now,
      expiresAt: now + this.state.settings.proposalTtlMs,
      decidedAt: null,
      decidedBy: null,
      note: null,
    };
    this.state.proposals.push(proposal);
    this.log(now, actor, 'proposal.filed', `proposed: ${describeCommand(command)}`, {
      proposalId: proposal.id,
      reason,
      command,
    });
    this.touch();
    return proposal;
  }

  /**
   * Approves a pending proposal, optionally with dispatcher edits, and applies it.
   * If the board has moved on since the proposal was filed (the unit is no longer
   * free, the incident closed) the proposal becomes stale and nothing is applied.
   */
  approve(
    id: string,
    meta: { dispatcher: string; now: number; edits?: Record<string, unknown> | undefined },
  ): Proposal {
    const { dispatcher, now, edits } = meta;
    const proposal = this.decidable(id, now);
    const actor: Actor = { kind: 'dispatcher', name: dispatcher };

    let command = proposal.command;
    const edited = edits !== undefined && Object.keys(edits).length > 0;
    if (edited) {
      try {
        command = commandSchema.parse(editCommand(proposal.command, edits));
      } catch (error) {
        throw new BoardError('invalid', `Edit rejected: ${errorMessage(error)}`);
      }
      const problem = validateCommand(this.state, command);
      // A bad edit is the dispatcher's to fix; the proposal stays pending.
      if (problem) throw new BoardError('invalid', `Edit rejected: ${problem}`);
    } else {
      const problem = validateCommand(this.state, command);
      if (problem) {
        this.markStale(proposal, problem, now);
        this.revalidatePending(now);
        this.touch();
        return proposal;
      }
    }

    this.applyCommand(command, actor, now);
    proposal.status = 'approved';
    proposal.decidedAt = now;
    proposal.decidedBy = dispatcher;
    proposal.appliedCommand = edited ? command : null;
    this.log(
      now,
      actor,
      'proposal.approved',
      edited
        ? `approved with edits: ${describeCommand(command)} (filed as: ${describeCommand(proposal.command)})`
        : `approved: ${describeCommand(command)}`,
      { proposalId: proposal.id, command, reason: proposal.reason },
    );
    this.revalidatePending(now);
    this.prune();
    this.touch();
    return proposal;
  }

  deny(id: string, meta: { dispatcher: string; now: number; note?: string | undefined }): Proposal {
    const { dispatcher, now } = meta;
    const proposal = this.decidable(id, now);
    const note = meta.note?.trim() || null;
    proposal.status = 'denied';
    proposal.decidedAt = now;
    proposal.decidedBy = dispatcher;
    proposal.note = note;
    this.log(
      now,
      { kind: 'dispatcher', name: dispatcher },
      'proposal.denied',
      `denied: ${describeCommand(proposal.command)}`,
      { proposalId: proposal.id, reason: note, command: proposal.command },
    );
    this.prune();
    this.touch();
    return proposal;
  }

  private decidable(id: string, now: number): Proposal {
    const proposal = this.proposal(id);
    if (proposal.status === 'pending' && now >= proposal.expiresAt) {
      this.expire(proposal, now);
      this.touch();
    }
    if (proposal.status !== 'pending') {
      throw new BoardError('conflict', `Proposal ${proposal.id} is already ${proposal.status}.`);
    }
    return proposal;
  }

  private expire(proposal: Proposal, now: number): void {
    proposal.status = 'expired';
    proposal.decidedAt = now;
    proposal.note = 'No dispatcher decision before the proposal expired.';
    this.log(now, SYSTEM_CLOCK, 'proposal.expired', `expired: ${describeCommand(proposal.command)}`, {
      proposalId: proposal.id,
      command: proposal.command,
    });
  }

  private markStale(proposal: Proposal, problem: string, now: number): void {
    proposal.status = 'stale';
    proposal.decidedAt = now;
    proposal.note = `The board changed after this was filed: ${problem}`;
    this.log(now, SYSTEM_CLOCK, 'proposal.stale', `stale: ${describeCommand(proposal.command)}. ${problem}`, {
      proposalId: proposal.id,
      command: proposal.command,
    });
  }

  private expireDue(now: number): boolean {
    let changed = false;
    for (const p of this.pendingProposals()) {
      if (now >= p.expiresAt) {
        this.expire(p, now);
        changed = true;
      }
    }
    return changed;
  }

  /** The stale rule: a pending proposal that could no longer be applied as filed is retired. */
  private revalidatePending(now: number): boolean {
    let changed = false;
    for (const p of this.pendingProposals()) {
      const problem = validateCommand(this.state, p.command);
      if (problem) {
        this.markStale(p, problem, now);
        changed = true;
      }
    }
    return changed;
  }

  // ------------------------------------------------------------ direct changes

  /**
   * Applies a command immediately. Only the simulation and approved proposals
   * reach this; there is no path from an agent to here.
   */
  apply(command: Command, actor: Actor, now: number): string {
    const summary = this.applyCommand(command, actor, now);
    this.log(now, actor, 'board.changed', summary, { command });
    this.revalidatePending(now);
    this.prune();
    this.touch();
    return summary;
  }

  private applyCommand(command: Command, actor: Actor, now: number): string {
    const problem = validateCommand(this.state, command);
    if (problem) throw new BoardError('invalid', problem);

    switch (command.type) {
      case 'create_incident': {
        const type = getCallType(command.callType);
        const incident: Incident = {
          id: `INC-${pad(++this.state.counters.incident)}`,
          callType: type.code,
          priority: command.priority ?? type.priority,
          description: command.description?.trim() || type.label,
          address: command.address.trim(),
          location: geocode(command.address)!,
          status: 'open',
          units: [],
          unitHistory: [],
          narrative: [],
          createdAt: now,
          closedAt: null,
          disposition: null,
        };
        this.state.incidents.push(incident);
        this.note(incident, now, 'CAD', `Created by ${actor.name}: ${type.label}, P${incident.priority}.`);
        return `${incident.id} created: ${type.label} at ${incident.address}`;
      }
      case 'assign_unit': {
        const incident = this.incident(command.incidentId);
        const unit = this.unit(command.unitId);
        unit.status = 'ENR';
        unit.incidentId = incident.id;
        unit.statusSince = now;
        incident.units.push(unit.id);
        incident.unitHistory.push(unit.id);
        this.note(incident, now, 'CAD', `${unit.id} dispatched by ${actor.name}.`);
        return `${unit.id} en route to ${incident.id}`;
      }
      case 'change_priority': {
        const incident = this.incident(command.incidentId);
        const from = incident.priority;
        incident.priority = command.priority;
        this.note(incident, now, 'CAD', `Priority P${from} to P${command.priority} by ${actor.name}.`);
        return `${incident.id} priority P${from} to P${command.priority}`;
      }
      case 'add_narrative': {
        const incident = this.incident(command.incidentId);
        this.note(incident, now, actor.name, command.text.trim());
        return `note added to ${incident.id}`;
      }
      case 'set_unit_status': {
        const unit = this.unit(command.unitId);
        return this.setUnitStatus(unit, command.status, now, actor);
      }
      case 'close_incident': {
        const incident = this.incident(command.incidentId);
        incident.status = 'closed';
        incident.closedAt = now;
        incident.disposition = command.disposition?.trim() || 'Closed';
        this.note(incident, now, 'CAD', `Closed by ${actor.name}: ${incident.disposition}.`);
        return `${incident.id} closed (${incident.disposition})`;
      }
    }
  }

  private setUnitStatus(unit: Unit, status: Unit['status'], at: number, actor: Actor): string {
    const incident = unit.incidentId ? this.state.incidents.find((i) => i.id === unit.incidentId) : undefined;
    unit.status = status;
    unit.statusSince = at;
    if (status === 'ONS' && incident) {
      unit.position = { ...incident.location };
      this.note(incident, at, 'CAD', `${unit.id} on scene.`);
      return `${unit.id} on scene at ${incident.id}`;
    }
    if (status === 'AVL' && incident) {
      incident.units = incident.units.filter((id) => id !== unit.id);
      unit.incidentId = null;
      unit.position = { ...unit.home };
      this.note(incident, at, 'CAD', `${unit.id} cleared by ${actor.name}.`);
      return `${unit.id} cleared ${incident.id}, available`;
    }
    return `${unit.id} ${status === 'OOS' ? 'out of service' : 'available'}`;
  }

  private note(incident: Incident, at: number, author: string, text: string): void {
    incident.narrative.push({ at, author, text });
  }

  // --------------------------------------------------------------- simulation

  startScenario(now: number): void {
    const scenario = this.state.scenario;
    if (scenario.running) return;
    const resumed = scenario.pausedFor === 'no-dispatcher';
    scenario.running = true;
    scenario.pausedFor = null;
    scenario.nextCallAt = now + Math.min(5_000, this.state.settings.scenarioIntervalMs);
    this.log(
      now,
      SYSTEM_SCENARIO,
      'scenario.started',
      resumed ? 'scenario resumed: a dispatcher is connected' : 'scenario started',
      {},
    );
    this.touch();
  }

  stopScenario(now: number): void {
    const scenario = this.state.scenario;
    if (!scenario.running) {
      // Stopping by hand clears a pause, so the generator stays off until someone starts it.
      if (scenario.pausedFor) {
        scenario.pausedFor = null;
        this.touch();
      }
      return;
    }
    scenario.running = false;
    scenario.nextCallAt = null;
    this.log(now, SYSTEM_SCENARIO, 'scenario.stopped', 'scenario stopped', {});
    this.touch();
  }

  /**
   * Stops the generator on the board's own initiative. A pause for want of a
   * dispatcher ends by itself when one connects; an idle pause needs a person
   * to press start again.
   */
  pauseScenario(now: number, why: ScenarioPause): void {
    const scenario = this.state.scenario;
    if (!scenario.running) return;
    scenario.running = false;
    scenario.nextCallAt = null;
    scenario.pausedFor = why;
    this.log(
      now,
      SYSTEM_SCENARIO,
      'scenario.paused',
      why === 'idle' ? 'scenario paused: no dispatcher or agent activity' : 'scenario paused: no dispatcher connected',
      {},
    );
    this.touch();
  }

  /**
   * Advances the board to `now`: expires proposals, moves field units through
   * their status cycle, and lets the scenario generator place new calls.
   * Field units report their own status here, the way an MDT would.
   */
  tick(now: number): void {
    let changed = this.expireDue(now);

    for (const unit of this.state.units) {
      changed = this.advanceUnit(unit, now) || changed;
    }

    for (const incident of this.state.incidents) {
      if (incident.status === 'open' && incident.units.length === 0 && incident.unitHistory.length > 0) {
        this.apply(
          { type: 'close_incident', incidentId: incident.id, disposition: 'All units cleared' },
          SYSTEM_FIELD,
          now,
        );
        changed = true;
      }
    }

    const scenario = this.state.scenario;
    if (scenario.running && scenario.nextCallAt !== null && now >= scenario.nextCallAt) {
      const rng = new Rng(scenario.rngState);
      const open = this.state.incidents.filter((i) => i.status === 'open');
      const unstaffed = open.filter((i) => i.units.length === 0).length;
      if (unstaffed < this.state.settings.maxUnstaffedIncidents && open.length < this.state.settings.maxOpenIncidents) {
        this.apply(generateCall(rng), SYSTEM_SCENARIO, now);
      }
      scenario.nextCallAt = now + nextCallDelay(rng, this.state.settings.scenarioIntervalMs);
      scenario.rngState = rng.state;
      changed = true;
    }

    changed = this.revalidatePending(now) || changed;
    if (changed) this.touch();
  }

  private advanceUnit(unit: Unit, now: number): boolean {
    let changed = false;
    if (unit.status === 'ENR') {
      const arriveAt = this.arrivalTime(unit);
      if (arriveAt !== null && now >= arriveAt) {
        this.applyField(unit, 'ONS', arriveAt, now);
        changed = true;
      }
    }
    if (unit.status === 'ONS') {
      const clearAt = this.clearTime(unit);
      if (clearAt !== null && now >= clearAt) {
        this.applyField(unit, 'AVL', clearAt, now);
        changed = true;
      }
    }
    return changed;
  }

  private applyField(unit: Unit, status: Unit['status'], at: number, now: number): void {
    const summary = this.setUnitStatus(unit, status, at, SYSTEM_FIELD);
    this.log(now, SYSTEM_FIELD, 'board.changed', summary, {
      command: { type: 'set_unit_status', unitId: unit.id, status },
    });
  }

  private arrivalTime(unit: Unit): number | null {
    const incident = this.state.incidents.find((i) => i.id === unit.incidentId);
    if (!incident) return null;
    return (
      unit.statusSince +
      Math.round(travelMinutes(unit.position, incident.location) * this.state.settings.msPerSimMinute)
    );
  }

  private clearTime(unit: Unit): number | null {
    const incident = this.state.incidents.find((i) => i.id === unit.incidentId);
    if (!incident) return null;
    const sceneMinutes = findCallType(incident.callType)?.sceneMinutes ?? 15;
    return unit.statusSince + sceneMinutes * this.state.settings.msPerSimMinute;
  }

  /** The next time `tick` has something to do, or null if the board is idle. */
  nextWakeAt(): number | null {
    const times: number[] = [];
    for (const p of this.pendingProposals()) times.push(p.expiresAt);
    for (const u of this.state.units) {
      const t = u.status === 'ENR' ? this.arrivalTime(u) : u.status === 'ONS' ? this.clearTime(u) : null;
      if (t !== null) times.push(t);
    }
    if (this.state.scenario.running && this.state.scenario.nextCallAt !== null)
      times.push(this.state.scenario.nextCallAt);
    return times.length ? Math.min(...times) : null;
  }

  // ------------------------------------------------------------------ helpers

  private log(
    at: number,
    actor: Actor,
    action: AuditAction,
    summary: string,
    extra: { proposalId?: string; reason?: string | null; command?: Command },
  ): void {
    this.outbox.push({
      seq: ++this.state.counters.audit,
      at,
      actor,
      action,
      summary,
      proposalId: extra.proposalId ?? null,
      reason: extra.reason ?? null,
      command: extra.command ?? null,
    });
  }

  private touch(): void {
    this.state.version++;
  }

  private prune(): void {
    const closed = this.state.incidents.filter((i) => i.status === 'closed');
    if (closed.length > KEEP_CLOSED_INCIDENTS) {
      const drop = new Set(closed.slice(0, closed.length - KEEP_CLOSED_INCIDENTS).map((i) => i.id));
      this.state.incidents = this.state.incidents.filter((i) => !drop.has(i.id));
    }
    const decided = this.state.proposals.filter((p) => p.status !== 'pending');
    if (decided.length > KEEP_DECIDED_PROPOSALS) {
      const drop = new Set(decided.slice(0, decided.length - KEEP_DECIDED_PROPOSALS).map((p) => p.id));
      this.state.proposals = this.state.proposals.filter((p) => !drop.has(p.id));
    }
  }
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray(error.issues)) {
    return error.issues
      .map((i: { path: unknown[]; message: string }) => `${i.path.join('.') || 'value'}: ${i.message}`)
      .join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}
