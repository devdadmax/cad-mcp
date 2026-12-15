import { z } from 'zod';
import { MAX_NARRATIVE_LENGTH } from './commands';
import type { Command } from './types';

export const prioritySchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const unitStatusSchema = z.enum(['AVL', 'ENR', 'ONS', 'OOS']);

const id = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((s) => s.toUpperCase());

/** Runtime shape of every command. Used for MCP input, dispatcher edits and storage. */
export const commandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('create_incident'),
    callType: z.string().trim().min(1).max(40),
    address: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).optional(),
    priority: prioritySchema.optional(),
  }),
  z.object({ type: z.literal('assign_unit'), incidentId: id, unitId: id }),
  z.object({ type: z.literal('change_priority'), incidentId: id, priority: prioritySchema }),
  z.object({
    type: z.literal('add_narrative'),
    incidentId: id,
    text: z.string().trim().min(1).max(MAX_NARRATIVE_LENGTH),
  }),
  z.object({ type: z.literal('set_unit_status'), unitId: id, status: unitStatusSchema }),
  z.object({ type: z.literal('close_incident'), incidentId: id, disposition: z.string().trim().max(120).optional() }),
]) satisfies z.ZodType<Command, unknown>;

export const reasonSchema = z
  .string()
  .trim()
  .min(3, 'Give a short reason; the dispatcher sees it next to the proposal.')
  .max(500);

export const agentNameSchema = z
  .string()
  .trim()
  .max(40)
  .transform((s) => s.replace(/[^\w .@:-]/g, '').trim() || 'unnamed-agent');
