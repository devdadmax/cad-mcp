import { CALL_TYPES, findCallType } from '../domain/call-types';
import { describeCommand } from '../domain/commands';
import { distanceKm, travelMinutes } from '../domain/geo';
import { recommendUnits } from '../domain/triage';
import type { AuditEntry, BoardState, Command, Incident, Proposal, Unit } from '../domain/types';
import {
  boardFromPath,
  boardPath,
  createBoard,
  forgetBoard,
  mcpUrlFor,
  rememberBoard,
  rememberedBoard,
} from './boards';
import { el, clear, fmtClock, fmtAge } from './dom';

type ServerMessage = { type: 'hello' | 'update'; state: BoardState; audit: AuditEntry[] };

const AUDIT_LIMIT = 200;
const DECIDED_SHOWN = 6;
/** A tab hidden this long drops its feed, so a forgotten tab does not keep the board's scenario running. */
const HIDDEN_DISCONNECT_MS = 5 * 60_000;
/** Close codes from the board's Durable Object (src/server/board-object.ts). */
const CLOSE_BOARD_GONE = 4404;
const CLOSE_TOO_MANY_VIEWS = 4429;

const $ = <T extends Element>(selector: string) => {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`missing ${selector}`);
  return node;
};

let boardId = '';
let apiBase = '';
let mcpUrl = '';
/** True when the board came from localStorage rather than the address bar. */
let openedFromMemory = false;

const ui = {
  boardName: $<HTMLElement>('[data-board-name]'),
  conn: $<HTMLElement>('[data-conn]'),
  dispatcher: $<HTMLInputElement>('[data-dispatcher]'),
  scenario: $<HTMLButtonElement>('[data-scenario]'),
  reset: $<HTMLButtonElement>('[data-reset]'),
  queue: $<HTMLOListElement>('[data-queue]'),
  queueCount: $('[data-queue-count]'),
  queueEmpty: $<HTMLElement>('[data-queue-empty]'),
  decided: $<HTMLOListElement>('[data-decided]'),
  decidedHeading: $<HTMLElement>('[data-decided-heading]'),
  incidents: $<HTMLOListElement>('[data-incidents]'),
  incidentCount: $('[data-incident-count]'),
  incidentsEmpty: $<HTMLElement>('[data-incidents-empty]'),
  units: $<HTMLUListElement>('[data-units]'),
  audit: $<HTMLOListElement>('[data-audit]'),
  mcpUrl: $('[data-mcp-url]'),
  copy: $<HTMLButtonElement>('[data-copy-mcp]'),
  tryLink: $<HTMLAnchorElement>('[data-try-link]'),
  newBoard: $<HTMLButtonElement>('[data-new-board]'),
  notice: $<HTMLElement>('[data-notice]'),
  noticeText: $<HTMLElement>('[data-notice-text]'),
  noticeAction: $<HTMLButtonElement>('[data-notice-action]'),
  status: $('[data-status]'),
};

let state: BoardState | null = null;
let audit: AuditEntry[] = [];
/** Cards for pending proposals, kept across renders so open edit and deny forms survive updates. */
const cards = new Map<string, HTMLLIElement>();

// ------------------------------------------------------------------- setup

ui.dispatcher.value = localStorage.getItem('cad-mcp:dispatcher') ?? 'Dispatcher';
ui.dispatcher.addEventListener('change', () => {
  ui.dispatcher.value = ui.dispatcher.value.trim() || 'Dispatcher';
  localStorage.setItem('cad-mcp:dispatcher', ui.dispatcher.value);
});
ui.copy.addEventListener('click', () => {
  void navigator.clipboard?.writeText(mcpUrl).then(() => announce('MCP endpoint copied.'));
});
ui.scenario.addEventListener('click', () => {
  const running = !state?.scenario.running;
  void post('/scenario', { running }).then(
    (r) => r.ok && announce(running ? 'Scenario started.' : 'Scenario stopped.'),
  );
});
ui.reset.addEventListener('click', () => {
  if (!confirm('Start a new shift? Units return to quarters and open incidents are cleared. The audit log is kept.'))
    return;
  void post('/reset', { dispatcher: dispatcherName() });
});

ui.newBoard.addEventListener('click', () => {
  if (!confirm('Open a new, empty board? This one stays at its current address until it expires.')) return;
  void switchToNewBoard();
});
ui.noticeAction.addEventListener('click', () => void switchToNewBoard());

// ------------------------------------------------------------------ boards

/** Shows `id` in this page, puts it in the address bar and remembers it. */
function openBoard(id: string, fromMemory: boolean): void {
  boardId = id;
  apiBase = `/api/boards/${id}`;
  mcpUrl = mcpUrlFor(id);
  openedFromMemory = fromMemory;
  rememberBoard(id);
  if (location.pathname !== boardPath(id)) history.replaceState(null, '', boardPath(id));
  ui.boardName.textContent = `${id.slice(0, 8)}…`;
  ui.boardName.title = id;
  ui.mcpUrl.textContent = mcpUrl;
  ui.tryLink.href = `/try?board=${id}`;
  document.title = `CAD-MCP dispatcher: board ${id.slice(0, 8)}`;
  connect();
}

async function openNewBoardHere(): Promise<void> {
  setConn('connecting', 'Opening a board');
  const created = await createBoard();
  if (created.ok) openBoard(created.id, true);
  else showNotice(created.message, false);
}

async function switchToNewBoard(): Promise<void> {
  const created = await createBoard();
  if (created.ok) location.assign(boardPath(created.id));
  else showNotice(created.message, false);
}

function showNotice(text: string, offerNewBoard: boolean): void {
  ui.noticeText.textContent = text;
  ui.noticeAction.hidden = !offerNewBoard;
  ui.notice.hidden = false;
  setConn('offline', 'Offline');
  announce(text);
}

function start(): void {
  const fromPath = boardFromPath(location.pathname);
  if (fromPath) return openBoard(fromPath, false);
  const remembered = rememberedBoard();
  if (remembered) return openBoard(remembered, true);
  void openNewBoardHere();
}

function dispatcherName(): string {
  return ui.dispatcher.value.trim() || 'Dispatcher';
}

function announce(text: string): void {
  ui.status.textContent = '';
  // A fresh text node after a tick so screen readers announce repeats.
  setTimeout(() => (ui.status.textContent = text), 50);
}

// --------------------------------------------------------------------- api

async function post(path: string, body: unknown, retry = true): Promise<Response> {
  const token = sessionStorage.getItem('cad-mcp:token');
  const response = await fetch(`${apiBase}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (response.status === 401 && retry) {
    const entered = prompt('This board needs a dispatcher token.');
    if (entered) {
      sessionStorage.setItem('cad-mcp:token', entered.trim());
      return post(path, body, false);
    }
  }
  return response;
}

async function decide(proposal: Proposal, decision: 'approve' | 'deny', extra: Record<string, unknown> = {}) {
  const response = await post(`/proposals/${proposal.id}/${decision}`, { dispatcher: dispatcherName(), ...extra });
  const body = (await response.json().catch(() => ({}))) as Partial<Proposal> & { message?: string };
  if (!response.ok) {
    showCardError(proposal.id, body.message ?? `Request failed (${response.status}).`);
    announce(body.message ?? 'That did not work.');
    return;
  }
  const word = body.status === 'stale' ? 'went stale; nothing was applied' : body.status;
  announce(`${proposal.id} ${word}.`);
}

// --------------------------------------------------------------- live feed

let socket: WebSocket | null = null;
let backoff = 500;
/** Set while the feed is closed on purpose (hidden tab, gone board); stops the reconnect loop. */
let parked = false;
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

function connect(): void {
  parked = false;
  setConn('connecting', 'Connecting');
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${scheme}://${location.host}${apiBase}/ws`);
  socket = ws;
  ws.addEventListener('open', () => {
    backoff = 500;
    setConn('live', 'Live');
  });
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string' || event.data === 'pong') return;
    receive(JSON.parse(event.data) as ServerMessage);
  });
  ws.addEventListener('close', (event) => {
    if (socket !== ws) return;
    socket = null;
    if (event.code === CLOSE_BOARD_GONE) {
      parked = true;
      forgetBoard(boardId);
      // Arrived without a board in the address: quietly start a new one instead of a dead end.
      if (openedFromMemory && !state) return void openNewBoardHere();
      showNotice(
        'This board no longer exists. Unused boards are deleted after 7 days without activity, and new ones start empty.',
        true,
      );
      return;
    }
    if (event.code === CLOSE_TOO_MANY_VIEWS) {
      parked = true;
      showNotice('Too many dispatcher views are open on this board. Close one of them, then reload this page.', false);
      return;
    }
    if (parked) return;
    setConn('offline', 'Reconnecting');
    setTimeout(() => !parked && !socket && connect(), backoff);
    backoff = Math.min(backoff * 2, 10_000);
  });
}

// A hidden tab lets go of the board after a while; the scenario pauses when nobody is watching.
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.hidden) {
    hiddenTimer = setTimeout(() => {
      if (!socket) return;
      parked = true;
      socket.close(1000, 'tab hidden');
      setConn('offline', 'Paused');
    }, HIDDEN_DISCONNECT_MS);
  } else if (parked && boardId && ui.notice.hidden) {
    connect();
  }
});

function setConn(kind: string, text: string): void {
  ui.conn.dataset.state = kind;
  ui.conn.textContent = text;
}

function receive(message: ServerMessage): void {
  if (message.type === 'hello') {
    audit = message.audit;
  } else {
    if (state && message.state.version < state.version) return;
    const known = new Set(audit.map((e) => e.seq));
    audit.push(...message.audit.filter((e) => !known.has(e.seq)));
    audit = audit.slice(-AUDIT_LIMIT);
    for (const e of message.audit) {
      if (e.action === 'proposal.filed')
        announce(`New proposal from ${e.actor.name}: ${e.summary.replace(/^proposed: /, '')}`);
    }
  }
  state = message.state;
  render();
}

// ------------------------------------------------------------------ render

function render(): void {
  if (!state) return;
  renderQueue(state);
  renderDecided(state);
  renderIncidents(state);
  renderUnits(state);
  renderAudit();
  ui.scenario.textContent = state.scenario.running ? 'Stop scenario' : 'Start scenario';
  ui.scenario.setAttribute('aria-pressed', String(state.scenario.running));
  ui.scenario.title =
    state.scenario.pausedFor === 'idle'
      ? 'The scenario paused after a stretch without activity. Start it again to continue.'
      : 'Generated calls pause while no dispatcher view is open.';
}

function renderQueue(s: BoardState): void {
  const pending = s.proposals.filter((p) => p.status === 'pending');
  const ids = new Set(pending.map((p) => p.id));
  for (const [id, card] of cards) {
    if (!ids.has(id)) {
      card.remove();
      cards.delete(id);
    }
  }
  pending.forEach((proposal, index) => {
    let card = cards.get(proposal.id);
    if (!card) {
      card = buildCard(proposal);
      cards.set(proposal.id, card);
    }
    refreshCardContext(card, proposal, s);
    // Only move a card when it is out of place: moving a node drops focus from a form inside it.
    if (ui.queue.children[index] !== card) ui.queue.insertBefore(card, ui.queue.children[index] ?? null);
  });
  ui.queueCount.textContent = String(pending.length);
  ui.queueEmpty.hidden = pending.length > 0;
}

function targetIncident(command: Command, s: BoardState): Incident | undefined {
  if ('incidentId' in command) return s.incidents.find((i) => i.id === command.incidentId);
  if (command.type === 'set_unit_status') {
    const unit = s.units.find((u) => u.id === command.unitId);
    return s.incidents.find((i) => i.id === unit?.incidentId);
  }
  return undefined;
}

function buildCard(proposal: Proposal): HTMLLIElement {
  const card = el('li', { class: 'prop', 'data-proposal': proposal.id });
  const title = el('div', { class: 'prop__top' });
  const ask = el('p', { class: 'prop__ask' }, [
    el('span', { class: 'agent' }, proposal.agent),
    ' proposes ',
    el('b', {}, describeCommand(proposal.command)),
  ]);
  const reason = el('blockquote', { class: 'prop__reason' }, proposal.reason);
  const context = el('p', { class: 'prop__context' });
  const meta = el('p', { class: 'prop__meta' });
  const error = el('p', { class: 'prop__error', role: 'alert', hidden: '' });

  const approve = el('button', { class: 'btn btn--primary btn--small', type: 'button' }, 'Approve');
  const edit = el('button', { class: 'btn btn--small', type: 'button', 'aria-expanded': 'false' }, 'Edit');
  const deny = el('button', { class: 'btn btn--small btn--danger', type: 'button', 'aria-expanded': 'false' }, 'Deny');
  const label = describeCommand(proposal.command);
  approve.setAttribute('aria-label', `Approve ${proposal.id}: ${label}`);
  edit.setAttribute('aria-label', `Edit ${proposal.id} before approving`);
  deny.setAttribute('aria-label', `Deny ${proposal.id}: ${label}`);
  const actions = el('div', { class: 'prop__acts' }, [approve, edit, deny]);

  const editForm = buildEditForm(proposal);
  const denyForm = buildDenyForm(proposal);

  approve.addEventListener('click', () => void decide(proposal, 'approve'));
  edit.addEventListener('click', () => toggle(editForm, edit, denyForm, deny));
  deny.addEventListener('click', () => toggle(denyForm, deny, editForm, edit));

  card.append(title, ask, reason, context, meta, error, actions, editForm, denyForm);
  return card;
}

function toggle(form: HTMLElement, button: HTMLElement, other: HTMLElement, otherButton: HTMLElement): void {
  const open = form.hidden;
  form.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  other.hidden = true;
  otherButton.setAttribute('aria-expanded', 'false');
  if (open) {
    if (state) refreshUnitPickers(state);
    form.querySelector<HTMLElement>('select, input, textarea')?.focus();
  }
}

function showCardError(id: string, message: string): void {
  const error = cards.get(id)?.querySelector<HTMLElement>('.prop__error');
  if (!error) return;
  error.textContent = message;
  error.hidden = false;
}

function refreshCardContext(card: HTMLLIElement, proposal: Proposal, s: BoardState): void {
  const incident = targetIncident(proposal.command, s);
  const top = card.querySelector('.prop__top')!;
  clear(top);
  if (incident) {
    top.append(
      el('span', { class: `prio prio--${incident.priority}` }, `P${incident.priority}`),
      el('span', {}, findCallType(incident.callType)?.label ?? incident.callType),
      el('span', { class: 'muted' }, `${incident.id} · ${incident.address}`),
    );
  } else if (proposal.command.type === 'create_incident') {
    const type = findCallType(proposal.command.callType);
    const priority = proposal.command.priority ?? type?.priority ?? 3;
    top.append(
      el('span', { class: `prio prio--${priority}` }, `P${priority}`),
      el('span', {}, `New call: ${type?.label ?? proposal.command.callType}`),
    );
  } else {
    top.append(el('span', {}, proposal.id));
  }

  const context = card.querySelector('.prop__context')!;
  context.textContent = contextLine(proposal.command, s, incident);

  const meta = card.querySelector('.prop__meta')!;
  const left = Math.max(0, Math.round((proposal.expiresAt - Date.now()) / 1000));
  meta.textContent = `${proposal.id} · filed ${fmtClock(proposal.createdAt)} · expires in ${fmtAge(left)}`;
}

function contextLine(command: Command, s: BoardState, incident: Incident | undefined): string {
  if (command.type === 'assign_unit' && incident) {
    const unit = s.units.find((u) => u.id === command.unitId);
    if (!unit) return '';
    const km = distanceKm(unit.position, incident.location).toFixed(1);
    const eta = travelMinutes(unit.position, incident.location).toFixed(1);
    const rec = recommendUnits(s, incident.id).recommendations.map((r) => r.unitId);
    const matches = rec.includes(unit.id)
      ? 'Matches the recommendation.'
      : `Recommended: ${rec.join(', ') || 'none free'}.`;
    return `${unit.id} is ${unit.status}, ${km} km away, ETA ${eta} min. ${matches}`;
  }
  if (command.type === 'change_priority' && incident) return `Currently P${incident.priority}.`;
  if (command.type === 'close_incident' && incident)
    return `Open ${fmtAge(Math.round((Date.now() - incident.createdAt) / 1000))}.`;
  if (command.type === 'set_unit_status') {
    const unit = s.units.find((u) => u.id === command.unitId);
    return unit ? `${unit.id} is currently ${unit.status}.` : '';
  }
  if (command.type === 'add_narrative') return `Note: "${command.text}"`;
  if (command.type === 'create_incident') return command.description ? `Details: ${command.description}` : '';
  return '';
}

function buildEditForm(proposal: Proposal): HTMLFormElement {
  const form = el('form', { class: 'prop__form', hidden: '' });
  const fields = editFields(proposal.command);
  form.append(...fields.map((f) => f.element));
  form.append(
    el('div', { class: 'prop__acts' }, [
      el('button', { class: 'btn btn--primary btn--small', type: 'submit' }, 'Approve with edits'),
    ]),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const edits: Record<string, unknown> = {};
    for (const f of fields) {
      const value = f.read();
      if (value !== undefined) edits[f.name] = value;
    }
    void decide(proposal, 'approve', { edits });
  });
  return form;
}

interface EditField {
  name: string;
  element: HTMLElement;
  read: () => unknown;
}

function selectField(name: string, labelText: string, options: [string, string][], current: string): EditField {
  const select = el('select', { name }) as HTMLSelectElement;
  for (const [value, text] of options) {
    const option = el('option', { value }, text) as HTMLOptionElement;
    option.selected = value === current;
    select.append(option);
  }
  const element = el('label', { class: 'field' }, [el('span', {}, labelText), select]);
  return { name, element, read: () => select.value };
}

function textField(name: string, labelText: string, current: string, multiline = false): EditField {
  const input = (multiline ? el('textarea', { name, rows: '2' }) : el('input', { name, type: 'text' })) as
    HTMLInputElement | HTMLTextAreaElement;
  input.value = current;
  const element = el('label', { class: 'field' }, [el('span', {}, labelText), input]);
  return { name, element, read: () => input.value.trim() || undefined };
}

const priorities: [string, string][] = [
  ['1', 'P1'],
  ['2', 'P2'],
  ['3', 'P3'],
];

function editFields(command: Command): EditField[] {
  const asNumber = (f: EditField): EditField => ({ ...f, read: () => Number(f.read()) });
  switch (command.type) {
    case 'assign_unit': {
      // Options are filled from live state when the form opens; see unitOptions.
      const field = selectField('unitId', 'Send instead', [[command.unitId, command.unitId]], command.unitId);
      field.element.dataset.unitPicker = command.incidentId;
      return [field];
    }
    case 'change_priority':
      return [asNumber(selectField('priority', 'Priority', priorities, String(command.priority)))];
    case 'add_narrative':
      return [textField('text', 'Note', command.text, true)];
    case 'set_unit_status':
      return [
        selectField(
          'status',
          'Status',
          ['AVL', 'ENR', 'ONS', 'OOS'].map((s) => [s, s]),
          command.status,
        ),
      ];
    case 'close_incident':
      return [textField('disposition', 'Disposition', command.disposition ?? '')];
    case 'create_incident':
      return [
        selectField(
          'callType',
          'Call type',
          CALL_TYPES.map((t) => [t.code, t.label]),
          command.callType.toUpperCase(),
        ),
        textField('address', 'Address', command.address),
        asNumber(
          selectField(
            'priority',
            'Priority',
            priorities,
            String(command.priority ?? findCallType(command.callType)?.priority ?? 3),
          ),
        ),
      ];
  }
}

/** Keeps the unit picker in assign_unit edit forms in step with who is free. */
function refreshUnitPickers(s: BoardState): void {
  for (const label of document.querySelectorAll<HTMLElement>('[data-unit-picker]')) {
    const select = label.querySelector('select')!;
    if (document.activeElement === select) continue;
    const incident = s.incidents.find((i) => i.id === label.dataset.unitPicker);
    if (!incident) continue;
    const current = select.value;
    const free = s.units
      .filter((u) => u.status === 'AVL' || u.id === current)
      .sort((a, b) => distanceKm(a.position, incident.location) - distanceKm(b.position, incident.location));
    clear(select);
    for (const u of free) {
      const option = el(
        'option',
        { value: u.id },
        `${u.id} (${u.kind}, ${distanceKm(u.position, incident.location).toFixed(1)} km${u.status === 'AVL' ? '' : `, ${u.status}`})`,
      ) as HTMLOptionElement;
      option.selected = u.id === current;
      select.append(option);
    }
  }
}

function buildDenyForm(proposal: Proposal): HTMLFormElement {
  const form = el('form', { class: 'prop__form', hidden: '' });
  const note = el('textarea', { name: 'note', rows: '2', maxlength: '500' }) as HTMLTextAreaElement;
  form.append(
    el('label', { class: 'field' }, [el('span', {}, 'Reason (sent back to the agent)'), note]),
    el('div', { class: 'prop__acts' }, [
      el('button', { class: 'btn btn--danger btn--small', type: 'submit' }, 'Confirm deny'),
    ]),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void decide(proposal, 'deny', note.value.trim() ? { note: note.value.trim() } : {});
  });
  return form;
}

function renderDecided(s: BoardState): void {
  clear(ui.decided);
  const decided = s.proposals
    .filter((p) => p.status !== 'pending')
    .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))
    .slice(0, DECIDED_SHOWN);
  ui.decidedHeading.hidden = decided.length === 0;
  for (const p of decided) {
    ui.decided.append(
      el('li', { class: 'decided__item', 'data-proposal': p.id, 'data-status': p.status }, [
        el('span', { class: `chip chip--${p.status}` }, p.status),
        el('span', {}, `${p.id} ${describeCommand(p.appliedCommand ?? p.command)}`),
        p.note ? el('span', { class: 'muted' }, ` · ${p.note}`) : '',
      ]),
    );
  }
}

function renderIncidents(s: BoardState): void {
  clear(ui.incidents);
  const open = s.incidents
    .filter((i) => i.status === 'open')
    .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  for (const incident of open) {
    const needs = recommendUnits(s, incident.id);
    ui.incidents.append(
      el('li', { class: 'inc', 'data-incident': incident.id }, [
        el('div', { class: 'inc__top' }, [
          el('span', { class: `prio prio--${incident.priority}` }, `P${incident.priority}`),
          el('b', {}, findCallType(incident.callType)?.label ?? incident.callType),
          el('span', { class: 'muted' }, incident.id),
        ]),
        el('p', { class: 'inc__addr' }, incident.address),
        el('p', { class: 'inc__desc' }, incident.description),
        el('p', { class: 'inc__units' }, [
          ...incident.units.map((id) => {
            const unit = s.units.find((u) => u.id === id);
            return el('span', { class: 'unit-chip', 'data-state': unit?.status ?? '' }, `${id} ${unit?.status ?? ''}`);
          }),
          needs.needed.length
            ? el('span', { class: 'muted' }, `needs ${needs.needed.join(', ')}`)
            : incident.units.length
              ? ''
              : el('span', { class: 'muted' }, 'no units'),
        ]),
        el('p', { class: 'inc__age muted', 'data-created': String(incident.createdAt) }, ''),
      ]),
    );
  }
  ui.incidentCount.textContent = String(open.length);
  ui.incidentsEmpty.hidden = open.length > 0;
  tickClocks();
}

function renderUnits(s: BoardState): void {
  clear(ui.units);
  for (const unit of s.units) ui.units.append(unitTile(unit));
}

function unitTile(unit: Unit): HTMLLIElement {
  const label = { AVL: 'available', ENR: 'en route', ONS: 'on scene', OOS: 'out of service' }[unit.status];
  return el(
    'li',
    {
      class: 'unit',
      'data-unit': unit.id,
      'data-state': unit.status,
      'aria-label': `${unit.id}, ${unit.kind}, ${label}${unit.incidentId ? `, ${unit.incidentId}` : ''}`,
    },
    [
      el('b', {}, unit.id),
      el('small', { class: 'unit__status' }, unit.status),
      el('small', { class: 'unit__inc' }, unit.incidentId ?? unit.kind),
    ],
  ) as HTMLLIElement;
}

function renderAudit(): void {
  clear(ui.audit);
  for (const entry of [...audit].reverse()) {
    ui.audit.append(
      el('li', { class: 'log', 'data-action': entry.action }, [
        el('time', { datetime: new Date(entry.at).toISOString() }, fmtClock(entry.at)),
        el('span', { class: `actor actor--${entry.actor.kind}` }, entry.actor.name),
        el('span', { class: 'log__summary' }, entry.summary),
        entry.reason ? el('q', { class: 'log__reason' }, entry.reason) : '',
      ]),
    );
  }
}

function tickClocks(): void {
  const now = Date.now();
  for (const node of document.querySelectorAll<HTMLElement>('[data-created]')) {
    node.textContent = `open ${fmtAge(Math.round((now - Number(node.dataset.created)) / 1000))}`;
  }
  if (state) {
    for (const [id, card] of cards) {
      const proposal = state.proposals.find((p) => p.id === id);
      if (proposal) refreshCardContext(card, proposal, state);
    }
    refreshUnitPickers(state);
  }
}

setInterval(tickClocks, 1000);
setInterval(() => socket?.readyState === WebSocket.OPEN && socket.send('ping'), 25_000);
start();
