import { z } from 'zod';

/** Existing single filters also accept a comma-separated list from the admin UI. */
export function csvFilter<T extends string>(value: z.ZodType<T>) {
  return z
    .preprocess(
      (input) =>
        typeof input === 'string' && input.includes(',')
          ? input.split(',')
          : input,
      z.union([
        value,
        z
          .array(value)
          .min(1)
          .max(100)
          .transform((items) => [...new Set(items)]),
      ]),
    )
    .optional();
}

export function filterValues<T extends string>(filter: T | T[]) {
  return Array.isArray(filter) ? filter : [filter];
}

export function filterWhere<T extends string>(filter: T | T[] | undefined) {
  return Array.isArray(filter) ? { in: filter } : filter;
}
