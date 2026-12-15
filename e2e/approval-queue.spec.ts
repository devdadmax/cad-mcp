import { expect, type Page } from '@playwright/test';
import { freshBoard, seedIncident, test } from './support';

async function openBoard(page: Page, boardId: string) {
  await page.goto(`/boards/${boardId}`);
  await expect(page.locator('[data-conn]')).toHaveText('Live');
}

const unitTile = (page: Page, id: string) => page.locator(`[data-unit="${id}"]`);
const card = (page: Page, proposalId: string) => page.locator(`.queue [data-proposal="${proposalId}"]`);
const decided = (page: Page, proposalId: string) => page.locator(`[data-decided] [data-proposal="${proposalId}"]`);

test('the board loads with the fleet and its MCP endpoint', async ({ page }) => {
  const boardId = freshBoard();
  await openBoard(page, boardId);
  await expect(page.locator('[data-units] .unit')).toHaveCount(10);
  await expect(page.locator('[data-mcp-url]')).toHaveText(`http://localhost:8801/boards/${boardId}/mcp`);
  await expect(page.getByText('Queue clear. Waiting for an agent.')).toBeVisible();
});

test('an agent proposal waits for approval, then applies', async ({ page, agents }) => {
  const boardId = freshBoard();
  const incidentId = await seedIncident(boardId);
  await openBoard(page, boardId);
  const a = await agents(boardId, 'triage-bot');

  const { proposalId } = await a.call<{ proposalId: string }>('assign_unit', {
    incident_id: incidentId,
    unit_id: 'M4',
    reason: 'Closest available medic, 1 km out',
  });

  const proposal = card(page, proposalId);
  await expect(proposal).toContainText('triage-bot');
  await expect(proposal).toContainText(`send M4 to ${incidentId}`);
  await expect(proposal).toContainText('Closest available medic, 1 km out');
  await expect(proposal).toContainText('Matches the recommendation.');
  // Filing changed nothing.
  await expect(unitTile(page, 'M4')).toHaveAttribute('data-state', 'AVL');

  await proposal.getByRole('button', { name: /^Approve PR-/ }).click();

  await expect(proposal).toHaveCount(0);
  await expect(unitTile(page, 'M4')).toHaveAttribute('data-state', 'ENR');
  await expect(decided(page, proposalId)).toHaveAttribute('data-status', 'approved');
  await expect(page.locator('[data-audit] [data-action="proposal.approved"]').first()).toContainText(
    `approved: send M4 to ${incidentId}`,
  );

  const status = await a.call<{ status: string; decidedBy: string }>('get_proposal', { proposal_id: proposalId });
  expect(status).toMatchObject({ status: 'approved', decidedBy: 'Dispatcher' });
});

test('a denial with a reason is visible to the agent and changes nothing', async ({ page, agents }) => {
  const boardId = freshBoard();
  const incidentId = await seedIncident(boardId);
  await openBoard(page, boardId);
  await page.getByLabel('Dispatcher').fill('HW');
  await page.getByLabel('Dispatcher').press('Tab');
  const a = await agents(boardId);

  const { proposalId } = await a.call<{ proposalId: string }>('change_priority', {
    incident_id: incidentId,
    priority: 3,
    reason: 'Sounds minor',
  });
  const proposal = card(page, proposalId);
  await proposal.getByRole('button', { name: /^Deny PR-/ }).click();
  await proposal.getByLabel('Reason (sent back to the agent)').fill('Cardiac arrest stays P1.');
  await proposal.getByRole('button', { name: 'Confirm deny' }).click();

  await expect(proposal).toHaveCount(0);
  await expect(page.locator(`[data-incident="${incidentId}"] .prio`)).toHaveText('P1');
  await expect(decided(page, proposalId)).toHaveAttribute('data-status', 'denied');
  await expect(decided(page, proposalId)).toContainText('Cardiac arrest stays P1.');

  const status = await a.call<{ status: string; note: string; decidedBy: string }>('get_proposal', {
    proposal_id: proposalId,
  });
  expect(status).toEqual(
    expect.objectContaining({ status: 'denied', note: 'Cardiac arrest stays P1.', decidedBy: 'HW' }),
  );
});

test('the dispatcher can edit a proposal before approving it', async ({ page, agents }) => {
  const boardId = freshBoard();
  const incidentId = await seedIncident(boardId);
  await openBoard(page, boardId);
  const a = await agents(boardId);

  const { proposalId } = await a.call<{ proposalId: string }>('assign_unit', {
    incident_id: incidentId,
    unit_id: 'M9',
    reason: 'M9 is free',
  });
  const proposal = card(page, proposalId);
  await expect(proposal).toContainText('Recommended: M4, E21.');

  await proposal.getByRole('button', { name: /^Edit PR-/ }).click();
  await proposal.getByLabel('Send instead').selectOption('M4');
  await proposal.getByRole('button', { name: 'Approve with edits' }).click();

  await expect(proposal).toHaveCount(0);
  await expect(unitTile(page, 'M4')).toHaveAttribute('data-state', 'ENR');
  await expect(unitTile(page, 'M9')).toHaveAttribute('data-state', 'AVL');
  await expect(page.locator('[data-audit] [data-action="proposal.approved"]').first()).toContainText(
    'approved with edits: send M4',
  );

  const status = await a.call<{ command: { unitId: string }; appliedCommand: { unitId: string } }>('get_proposal', {
    proposal_id: proposalId,
  });
  expect(status.command.unitId).toBe('M9');
  expect(status.appliedCommand.unitId).toBe('M4');
});

test('approving one proposal retires a competing one as stale', async ({ page, agents }) => {
  const boardId = freshBoard();
  const incidentId = await seedIncident(boardId);
  await openBoard(page, boardId);
  const first = await agents(boardId, 'agent-one');
  const second = await agents(boardId, 'agent-two');

  const a = await first.call<{ proposalId: string }>('assign_unit', {
    incident_id: incidentId,
    unit_id: 'M4',
    reason: 'closest medic',
  });
  const b = await second.call<{ proposalId: string }>('assign_unit', {
    incident_id: incidentId,
    unit_id: 'M4',
    reason: 'also the closest medic',
  });
  await expect(page.locator('.queue .prop')).toHaveCount(2);

  await card(page, a.proposalId)
    .getByRole('button', { name: /^Approve PR-/ })
    .click();

  await expect(page.locator('.queue .prop')).toHaveCount(0);
  await expect(decided(page, b.proposalId)).toHaveAttribute('data-status', 'stale');
  const status = await second.call<{ status: string; note: string }>('get_proposal', { proposal_id: b.proposalId });
  expect(status.status).toBe('stale');
});

test('the scenario generator can be started and stopped', async ({ page }) => {
  const boardId = freshBoard();
  await openBoard(page, boardId);
  const toggle = page.locator('[data-scenario]');
  await expect(toggle).toHaveText('Start scenario');
  await toggle.click();
  await expect(toggle).toHaveText('Stop scenario');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-audit] [data-action="scenario.started"]')).toHaveCount(1);
  await toggle.click();
  await expect(toggle).toHaveText('Start scenario');
});

test('the connect page builds config for a private board', async ({ page }) => {
  await page.goto('/try');
  await expect(page.locator('[data-snippet="claude"]')).toContainText('http://localhost:8801/mcp');
  await page.getByRole('button', { name: 'Open a private board' }).click();
  const snippet = page.locator('[data-snippet="json"]');
  await expect(snippet).toContainText(/\/boards\/b-[0-9a-f]{12}\/mcp/);
  const href = await page.getByRole('link', { name: 'Open its dispatcher view' }).getAttribute('href');
  expect(href).toMatch(/^\/boards\/b-[0-9a-f]{12}$/);
});
