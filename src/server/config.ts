import type { BoardSettings } from '../domain/types';

/** Secrets are not in wrangler.jsonc, so they are declared here. */
export interface Secrets {
  /** When set, approving, denying and board controls require `Authorization: Bearer <token>`. */
  DISPATCHER_TOKEN?: string;
}

export type AppEnv = Env & Secrets;

function positive(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function settingsFromEnv(env: Partial<Record<string, string | undefined>>): Partial<BoardSettings> {
  const settings: Partial<BoardSettings> = {};
  if (env.PROPOSAL_TTL_SECONDS) settings.proposalTtlMs = positive(env.PROPOSAL_TTL_SECONDS, 300) * 1000;
  if (env.SIM_MS_PER_MINUTE) settings.msPerSimMinute = positive(env.SIM_MS_PER_MINUTE, 4000);
  if (env.SCENARIO_INTERVAL_SECONDS) settings.scenarioIntervalMs = positive(env.SCENARIO_INTERVAL_SECONDS, 45) * 1000;
  return settings;
}

export function rateLimitPerMinute(env: Partial<Record<string, string | undefined>>): number {
  return positive(env.MCP_RATE_LIMIT_PER_MINUTE, 120);
}

export const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const DEFAULT_BOARD = 'demo';
