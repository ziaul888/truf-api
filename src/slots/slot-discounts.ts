import { ConflictException } from '@nestjs/common';
import { AppError } from '../common/app-error.js';
import type { Prisma, Slot, SlotDiscount } from '../generated/prisma/client.js';
import { fromDbDate, hasStarted, venueNow } from './venue-time.js';
import { slotHour } from './slot-time.js';

type Occurrence = Omit<SlotDiscount, 'percent'>;

function occurrenceOf({
  groundId,
  date,
  startHour,
  startMinute,
  durationMinutes,
}: Occurrence): Occurrence {
  return { groundId, date, startHour, startMinute, durationMinutes };
}

function occurrenceKey({
  groundId,
  date,
  startHour,
  startMinute,
  durationMinutes,
}: Occurrence) {
  return [
    groundId,
    fromDbDate(date),
    startHour,
    startMinute,
    durationMinutes,
  ].join(':');
}

export function discountedPrice(basePrice: number, percent: number) {
  return Math.round((basePrice * (100 - percent)) / 100);
}

export async function priceSlots<T extends Occurrence & { price: number }>(
  db: Pick<Prisma.TransactionClient, 'slotDiscount'>,
  slots: T[],
) {
  if (!slots.length) return [];
  const rules = await db.slotDiscount.findMany({
    where: { OR: slots.map(occurrenceOf) },
  });
  const byOccurrence = new Map(
    rules.map((rule) => [occurrenceKey(rule), rule]),
  );
  return slots.map((slot) => {
    const rule = byOccurrence.get(occurrenceKey(slot));
    const percent = rule?.percent;
    const price =
      percent == null ? slot.price : discountedPrice(slot.price, percent);
    return {
      ...slot,
      price: percent == null ? price : Math.max(1, price),
      basePrice: slot.price,
      discountPercent: percent ?? null,
      hasDiscountHistory: rule !== undefined,
    };
  });
}

export function displaySlotPrice(slot: {
  price: number;
  basePrice: number;
  discountPercent: number | null;
}) {
  return {
    price: slot.price,
    ...(slot.discountPercent !== null && {
      basePrice: slot.basePrice,
      discountPercent: slot.discountPercent,
    }),
  };
}

/** Lock available rows in a stable order while leaving their booking status unchanged. */
export async function lockAvailableSlots(
  tx: Prisma.TransactionClient,
  ids: string[],
) {
  const slots: Slot[] = [];
  for (const id of [...ids].sort()) {
    const [slot] = await tx.slot.updateManyAndReturn({
      where: { id, status: 'available' },
      data: { status: 'available' },
    });
    if (!slot)
      throw new AppError(
        'A selected slot is no longer available. Refresh and try again.',
        409,
        'SLOT_NOT_AVAILABLE',
      );
    slots.push(slot);
  }
  return slots;
}

export async function updateSlotDiscounts(
  tx: Prisma.TransactionClient,
  ids: string[],
  percent: number | null,
) {
  const slots = await lockAvailableSlots(tx, ids);
  const now = venueNow();
  for (const slot of slots) {
    if (hasStarted(now, fromDbDate(slot.date), slotHour(slot))) {
      throw new AppError(
        'Discounts can only be changed before the slot starts.',
        409,
        'SLOT_IN_PAST',
      );
    }
    if (percent !== null && discountedPrice(slot.price, percent) < 1) {
      throw new AppError(
        'Choose a smaller discount so every selected slot has a positive price.',
        400,
        'INVALID_SLOT_DISCOUNT',
      );
    }
    const occurrence = occurrenceOf(slot);
    if (percent === null) {
      await tx.slotDiscount.updateMany({
        where: occurrence,
        data: { percent: null },
      });
    } else {
      await tx.slotDiscount.upsert({
        where: {
          groundId_date_startHour_startMinute_durationMinutes: occurrence,
        },
        update: { percent },
        create: { ...occurrence, percent },
      });
    }
  }
  return { updated: slots.length };
}

export async function retireMissingDiscounts(
  tx: Prisma.TransactionClient,
  groundId: string,
  dates: Date[],
) {
  if (!dates.length) return;
  const scope = { groundId, date: { in: dates } };
  const discounts = await tx.slotDiscount.findMany({
    where: { ...scope, percent: { not: null } },
  });
  if (!discounts.length) return;
  const slots = await tx.slot.findMany({ where: scope });
  const retained = new Set(slots.map(occurrenceKey));
  const retired = discounts.filter(
    (rule) => !retained.has(occurrenceKey(rule)),
  );
  if (retired.length) {
    await tx.slotDiscount.updateMany({
      where: { OR: retired.map(occurrenceOf) },
      data: { percent: null },
    });
  }
}

export type AcceptedPrice = {
  slots: { id: string; price: number }[];
  total: number;
};

export function assertAcceptedPrice(
  slots: (Pick<Slot, 'id' | 'price'> & { hasDiscountHistory: boolean })[],
  total: number,
  accepted?: AcceptedPrice,
) {
  if (!accepted && !slots.some((slot) => slot.hasDiscountHistory)) return;
  const reviewed = new Map(
    accepted?.slots.map((slot) => [slot.id, slot.price]),
  );
  if (
    accepted?.total === total &&
    accepted.slots.length === slots.length &&
    reviewed.size === slots.length &&
    slots.every((slot) => reviewed.get(slot.id) === slot.price)
  )
    return;
  throw new ConflictException({
    message: 'Slot prices changed. Review the updated charges before booking.',
    code: 'SLOT_PRICE_CHANGED',
    details: [
      ...slots.map((slot) => ({ field: slot.id, message: String(slot.price) })),
      { field: 'total', message: String(total) },
    ],
  });
}
