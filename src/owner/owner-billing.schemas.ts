import { z } from 'zod';

export const OwnerRenewalSchema = z.strictObject({
  subscriptionId: z.uuid(),
  periodIndex: z.number().int().positive().max(2_147_483_647),
});

export type OwnerRenewal = z.infer<typeof OwnerRenewalSchema>;
