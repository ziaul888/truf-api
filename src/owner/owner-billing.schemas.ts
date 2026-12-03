import { z } from 'zod';

export const OwnerPlanQuoteSchema = z.strictObject({
  subscriptionId: z.uuid(),
  planId: z.uuid(),
  interval: z.enum(['monthly', 'yearly']),
});

export const OwnerPlanChangeSchema = OwnerPlanQuoteSchema.extend({
  requestId: z.uuid(),
  versionId: z.uuid(),
  price: z.number().int().positive().max(1_000_000_000),
  credit: z.number().int().min(0).max(2_147_483_647),
});

export type OwnerPlanQuote = z.infer<typeof OwnerPlanQuoteSchema>;
export type OwnerPlanChange = z.infer<typeof OwnerPlanChangeSchema>;

export const OwnerRenewalSchema = z.strictObject({
  subscriptionId: z.uuid(),
  periodIndex: z.number().int().positive().max(2_147_483_647),
});

export type OwnerRenewal = z.infer<typeof OwnerRenewalSchema>;
