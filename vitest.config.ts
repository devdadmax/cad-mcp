import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        // The domain is plain TypeScript, so its tests run in Node.
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'], environment: 'node' },
      },
      {
        // Worker, Durable Object and MCP tests run inside workerd via Miniflare.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              bindings: { MCP_RATE_LIMIT_PER_MINUTE: '1000', SCENARIO_INTERVAL_SECONDS: '45' },
            },
          }),
        ],
        test: { name: 'integration', include: ['test/integration/**/*.test.ts'] },
      },
    ],
  },
});
