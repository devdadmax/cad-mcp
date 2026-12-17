import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8801;
// Fresh local state per run, kept off the project disk: local Durable Object storage and traces fsync often.
// Set once in the runner process; test workers inherit it instead of creating their own.
const STATE_DIR = (process.env.CAD_MCP_E2E_STATE ??= mkdtempSync(join(tmpdir(), 'cad-mcp-e2e-')));

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // wrangler runs the UI build (build.command in wrangler.jsonc) before serving.
    // Every test opens boards from the same address, so lift the per-address daily cap for the run.
    command: `npx wrangler dev --port ${PORT} --inspector-port ${PORT + 1} --persist-to ${STATE_DIR} --var BOARDS_PER_CLIENT_PER_DAY:10000`,
    url: `http://localhost:${PORT}/try`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
