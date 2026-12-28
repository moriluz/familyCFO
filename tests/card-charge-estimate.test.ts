import { describe, expect, it } from 'vitest';
import { listScheduled, suggestScheduledItems } from '../src/analytics/scheduled.js';
import { addDays, today } from '../src/analytics/common.js';
import { addAccount, addTx, testDb } from './helpers.js';

describe('card charge estimate', () => {
  it('ignores future statements the card has only partly reported', () => {
    const db = testDb();
    addAccount(db, 'visaCal:1234', 'card');
    const now = today();
    // three charged statements of 3 × 7,000, then next month's: only two installments so far
    for (const back of [-75, -45, -15]) {
      for (let i = 0; i < 3; i++) addTx(db, { account: 'visaCal:1234', date: addDays(now, back - 20 + i), processedDate: addDays(now, back), description: `קנייה ${i}`, amount: -7000, kind: 'expense' });
    }
    for (let i = 0; i < 3; i++) addTx(db, { account: 'visaCal:1234', date: addDays(now, -30 + i), processedDate: addDays(now, 15), description: `תשלום ${i}`, amount: -100, kind: 'expense' });

    // and a few immediate charges on another day of the last month
    for (let i = 0; i < 3; i++) addTx(db, { account: 'visaCal:1234', date: addDays(now, -12), processedDate: addDays(now, -10), description: `מיידי ${i}`, amount: -50, kind: 'expense' });

    suggestScheduledItems(db);
    const item = listScheduled(db).find(s => s.kind === 'card_charge');
    expect(item?.amount).toBe(-21_000);
  });
});
