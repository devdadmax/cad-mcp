import { expect, test, type Page } from '@playwright/test';
import { BASE, BOARD_PATH, freshBoard } from './support';

/** Records CSP violations so a test can assert the page runs under its policy without any. */
async function watchCsp(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = seen;
    document.addEventListener('securitypolicyviolation', (event) => {
      seen.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return () => page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
}

function boardIn(page: Page): string {
  const id = new URL(page.url()).pathname.match(BOARD_PATH)?.[1];
  if (!id) throw new Error(`not on a board page: ${page.url()}`);
  return id;
}

test('a visitor lands on a private board of their own, and keeps it', async ({ page }) => {
  const violations = await watchCsp(page);
  const response = await page.goto('/');
  expect(response?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(response?.headers()['x-content-type-options']).toBe('nosniff');
  expect(response?.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin');

  await expect(page).toHaveURL(BOARD_PATH);
  await expect(page.locator('[data-conn]')).toHaveText('Live');
  const boardId = boardIn(page);
  await expect(page.locator('[data-mcp-url]')).toHaveText(`${BASE}/boards/${boardId}/mcp`);
  await expect(page.locator('[data-units] .unit')).toHaveCount(10);

  // Coming back to the front page finds the same board.
  await page.goto('/');
  await expect(page).toHaveURL(`/boards/${boardId}`);
  await expect(page.locator('[data-conn]')).toHaveText('Live');
  expect(await violations()).toEqual([]);

  // The connect page builds config for that board.
  await page.getByRole('link', { name: 'Connect an agent' }).click();
  await expect(page.locator('[data-snippet="claude"]')).toContainText(
    `claude mcp add --transport http cad-mcp ${BASE}/boards/${boardId}/mcp`,
  );
  await expect(page.locator('[data-snippet="json"]')).toContainText(`"url": "${BASE}/boards/${boardId}/mcp"`);
  await expect(page.getByRole('link', { name: 'Open its dispatcher view' })).toHaveAttribute(
    'href',
    `/boards/${boardId}`,
  );
  expect(await violations()).toEqual([]);
});

test('the connect page opens a board when the visitor has none, and can start another', async ({ page }) => {
  await page.goto('/try');
  const snippet = page.locator('[data-snippet="json"]');
  await expect(snippet).toContainText(/\/boards\/b-[0-9a-f]{32}\/mcp/);
  const first = (await snippet.textContent())!.match(/b-[0-9a-f]{32}/)![0];

  await page.getByRole('button', { name: 'Start a new board' }).click();
  await expect(snippet).not.toContainText(first);
  const second = (await snippet.textContent())!.match(/b-[0-9a-f]{32}/)![0];
  expect(second).not.toBe(first);

  // The new board is now the remembered one.
  await page.goto('/');
  await expect(page).toHaveURL(`/boards/${second}`);
});

test('a board that does not exist says so and offers a new one', async ({ page }) => {
  await page.goto(`/boards/b-${'0'.repeat(32)}`);
  const notice = page.locator('[data-notice]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('This board no longer exists.');
  await notice.getByRole('button', { name: 'Open a new board' }).click();
  await expect(page).toHaveURL(BOARD_PATH);
  await expect(page.locator('[data-conn]')).toHaveText('Live');
  expect(boardIn(page)).not.toBe(`b-${'0'.repeat(32)}`);
});

test('a remembered board that has gone is replaced without fuss', async ({ page }) => {
  await page.goto('/try');
  await page.evaluate(() => localStorage.setItem('cad-mcp:board', `b-${'f'.repeat(32)}`));
  await page.goto('/');
  await expect(page).toHaveURL(BOARD_PATH);
  await expect(page.locator('[data-conn]')).toHaveText('Live');
  expect(boardIn(page)).not.toBe(`b-${'f'.repeat(32)}`);
  await expect(page.locator('[data-notice]')).toBeHidden();
});

test('one visitor cannot reach another visitor’s board without its id', async ({ browser }) => {
  const mine = await freshBoard();
  const stranger = await browser.newPage();
  await stranger.goto('/');
  await expect(stranger).toHaveURL(BOARD_PATH);
  expect(boardIn(stranger)).not.toBe(mine);
  // Neither a guessable name nor the old shared endpoints lead anywhere.
  for (const path of ['/api/boards/demo', `/api/boards/${mine.slice(0, 10)}`]) {
    expect((await stranger.request.get(path)).status()).toBe(404);
  }
  expect((await stranger.request.post('/mcp', { data: {} })).status()).toBe(404);
  await stranger.close();
});
