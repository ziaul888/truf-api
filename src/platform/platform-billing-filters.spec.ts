import { billingToday } from './platform-billing-dates.js';
import { subscriptionFilter } from './platform-billing-filters.js';

const today = billingToday();

function andClauses(filter: unknown) {
  return (filter as { AND: unknown[] }).AND;
}

describe('subscription list filters match subscriptionState', () => {
  it('files a trial cancelled at period end under cancelled once the trial ends', () => {
    // subscriptionState() returns 'cancelled' for an active row with
    // cancelAtPeriodEnd and trialEndsOn in the past; the directory list
    // must file that row the same way instead of under trial_ended.
    const or = andClauses(
      subscriptionFilter({ page: 1, limit: 20, status: 'cancelled' }),
    ).find((clause) => 'OR' in (clause as Record<string, unknown>)) as {
      OR: unknown[];
    };
    expect(or.OR).toContainEqual({
      status: 'active',
      cancelAtPeriodEnd: true,
      trialEndsOn: { lte: today },
    });
    expect(or.OR).toContainEqual({
      status: 'active',
      cancelAtPeriodEnd: true,
      paidThrough: { lte: today },
    });
  });

  it('excludes a cancelled trial from trial_ended', () => {
    const clauses = andClauses(
      subscriptionFilter({ page: 1, limit: 20, status: 'trial_ended' }),
    );
    expect(clauses).toContainEqual({
      status: 'active',
      cancelAtPeriodEnd: false,
      trialEndsOn: { lte: today },
    });
  });
});
