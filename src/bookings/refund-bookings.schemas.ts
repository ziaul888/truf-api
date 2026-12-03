import { csvFilter } from '../common/filter-values.js';
import { z } from 'zod';
import { PaginationSchema } from '../common/schemas.js';
import { oneOf } from '../grounds/grounds.schemas.js';

export const REFUND_STATUSES = ['all', 'due', 'recorded'] as const;
const METHODS = ['card', 'cash', 'bank_transfer', 'bkash', 'nagad'] as const;

/** Refund history by booking. Only manual wallet refunds have a tracked "due" state. */
export const ListRefundBookingsQuerySchema = PaginationSchema.extend({
  status: oneOf(REFUND_STATUSES, 'Refund status').default('all'),
  method: csvFilter(oneOf(METHODS, 'Payment method')),
  groundId: csvFilter(z.uuid('Invalid ground id')),
  search: z.string().trim().max(100).optional(),
});
export type ListRefundBookingsQuery = z.infer<
  typeof ListRefundBookingsQuerySchema
>;
